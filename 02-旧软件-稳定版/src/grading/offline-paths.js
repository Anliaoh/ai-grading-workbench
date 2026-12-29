(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.OfflinePaths = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function safeName(value) {
    return String(value == null ? '' : value).replace(/[\\/:*?"<>|]/g, '_').trim() || '未命名';
  }

  // 单题旧会话继续使用 ~/.ai-grading-workbench/offline 等固定目录，路径与旧版逐字节一致。
  // 周测会话（父编排壳与每个子会话）各自落在 sessions/<id>/ 下，不再共享模块加载时固化的全局路径。
  // 子会话以自身 id 为键：同一父任务下的不同子会话、重新创建的子会话都不会互相串卷。
  // 子会话身份由 childConfigForQuestion 写在 session.config.weeklyParent（session-new 只保存 config），
  // 老数据/夹具也可能放在会话顶层 weeklyParent；两种位置都要认，否则真实子会话会被当成旧单题落回共享目录。
  function weeklyParentOf(session) {
    const pick = v => (v && typeof v === 'object' && String(v.parentId || '').trim()) ? v : null;
    return pick(session && session.weeklyParent) || pick(session && session.config && session.config.weeklyParent);
  }
  function isWeeklyChild(session) {
    return !!weeklyParentOf(session);
  }
  function isWeeklyParent(session) {
    const cfg = session && session.config;
    return !!(cfg && cfg.weekly && cfg.weekly.enabled === true);
  }

  function resolveOfflinePaths(session, options) {
    const opts = options && typeof options === 'object' ? options : {};
    const userDir = String(opts.userDir || '');
    const sessionsDir = String(opts.sessionsDir || '');
    if (!userDir) throw new Error('resolveOfflinePaths 需要 userDir');
    let pathMod = opts.path || null;
    if (!pathMod) { try { pathMod = require('path'); } catch (e) { pathMod = null; } }
    const join = pathMod ? function () { return pathMod.join.apply(pathMod, arguments); }
      : function () { return Array.prototype.slice.call(arguments).filter(Boolean).join('/'); };

    const s = session && typeof session === 'object' ? session : null;
    const sid = s && s.id != null ? String(s.id) : '';
    const child = isWeeklyChild(s);
    const parent = isWeeklyParent(s);
    let scope = 'legacy';
    let isolated = false;
    if (sid && sessionsDir && child) { scope = 'weekly-child'; isolated = true; }
    else if (sid && sessionsDir && parent) { scope = 'weekly-parent'; isolated = true; }

    const base = isolated ? join(sessionsDir, safeName(sid)) : '';
    const root = isolated ? join(base, 'offline') : join(userDir, 'offline');
    const wbproxyDir = isolated ? join(base, 'wbproxy') : join(userDir, 'wbproxy');
    const recheckDir = isolated ? join(base, 'wbproxy-recheck') : join(userDir, 'wbproxy-recheck');
    // 周测父任务的逐题结果账本固定落在 sessions/<parentId>/weekly/ledger.json；子会话与旧单题不用这个文件。
    const weeklyDir = scope === 'weekly-parent' ? join(base, 'weekly') : '';
    const weeklyLedgerFile = weeklyDir ? join(weeklyDir, 'ledger.json') : '';

    const poolDir = join(root, 'pool');
    const advisorDir = join(root, 'advisor');
    const annotateDir = join(root, 'annotate');
    const classifyDir = join(root, 'classify');
    const hardDir = join(root, 'hard');

    const wp = weeklyParentOf(s) || {};
    return {
      scope, isolated, sessionId: sid,
      parentId: child ? String(wp.parentId || '').trim() : '',
      questionKey: child ? String(wp.questionKey || wp.questionNo || '').trim() : '',
      root,
      poolDir,
      indexFile: join(poolDir, 'index.jsonl'),
      rubricFile: join(root, 'rubric.json'),
      rubricAiFile: join(root, 'rubric.ai.json'),
      rubricAcceptedFile: join(root, 'rubric-accepted.json'),
      rubricErrorFile: join(root, 'rubric-error.json'),
      rubricSourceFile: join(root, 'rubric-source.json'),
      rubricOcrFile: join(root, 'rubric-ocr.txt'),
      rubricAssetsDir: join(root, 'rubric-assets'),
      advisorDir,
      advisorInstructionFile: join(advisorDir, 'instruction.md'),
      annotateDir,
      classifyDir,
      rulesFile: join(root, 'rules.json'),
      rulesHistoryFile: join(root, 'rules.history.jsonl'),
      hardDir,
      roundFile: join(root, 'round.json'),
      laneAppliedCursorFile: join(root, 'lane-apply-cursors.json'),
      bindingRecheckFile: join(classifyDir, 'binding-recheck-requests.json'),
      bindingRecheckResultsFile: join(classifyDir, 'binding-recheck-results.jsonl'),
      wbproxyDir,
      weeklyDir,
      weeklyLedgerFile,
      wbproxyTask: join(wbproxyDir, 'task.json'),
      wbproxyResult: join(wbproxyDir, 'result.json'),
      wbproxyCache: join(wbproxyDir, 'result-cache.json'),
      wbproxyStart: join(wbproxyDir, 'start.flag'),
      wbproxyHeartbeatToken: join(wbproxyDir, 'heartbeat.token'),
      wbproxyFeedback: join(wbproxyDir, 'feedback.json'),
      batch3Start: join(wbproxyDir, 'batch3-start.flag'),
      apiRunFlag: join(wbproxyDir, 'api-run.flag'),
      stuckFile: join(wbproxyDir, 'stuck.json'),
      gradeResumeFile: join(wbproxyDir, 'grade-resume.flag'),
      recheckDir
    };
  }

  return { resolveOfflinePaths, isWeeklyChild, isWeeklyParent, weeklyParentOf, safeName };
});
