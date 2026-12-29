(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./weekly-mode.js'), require('./offline-paths.js'));
  else root.WeeklyWbproxyManifest = factory(root.WeeklyMode, root.OfflinePaths);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (WeeklyMode, OfflinePaths) {
  'use strict';

  // 周测 WB proxy 外部主控目录约定（只读投影，不碰 Electron、不读结果、不写账本）：
  // 旧单题的外部主控只认识 ~/.ai-grading-workbench/wbproxy 一个固定目录；周测隔离后每个子会话
  // 各自落在 sessions/<childId>/wbproxy，外部 WorkBuddy 主控没法靠猜。这里把「题 → 子会话 →
  // 该子会话独占的 wbproxy 目录与任务/结果/启动旗标文件」整理成一份固定清单：
  //   sessions/<parentId>/weekly/wbproxy-manifest.json
  // 清单只列本父任务当前版本、未归档的子会话；旧版本子会话单列 staleChildren、不给出可写的目录，
  // 避免外部主控把卷投进已经被改版门槛排除的旧子会话。没有任何路径会回落到旧共享 wbproxy 目录。
  const FILE_NAME = 'wbproxy-manifest.json';

  function buildWeeklyWbproxyManifest(options) {
    const o = options && typeof options === 'object' ? options : {};
    const cfg = WeeklyMode.normalizeWeeklyConfig(o.weekly != null ? o.weekly : o.raw);
    if (!cfg.ok) return cfg;
    if (!cfg.enabled) return { ok: true, enabled: false };
    const parentId = String(o.parentId == null ? '' : o.parentId).trim();
    if (!parentId) return { ok: false, code: 'parent-required', error: '周测外部主控目录清单需要父任务标识' };
    const userDir = String(o.userDir == null ? '' : o.userDir).trim();
    if (!userDir) return { ok: false, code: 'user-dir-required', error: '周测外部主控目录清单缺少用户目录' };
    const sessionsDir = String(o.sessionsDir == null ? '' : o.sessionsDir).trim();
    const sessions = Array.isArray(o.sessions) ? o.sessions : [];
    const now = typeof o.now === 'function' ? o.now : () => Date.now();
    let generatedAt;
    try { generatedAt = new Date(Number(now()) || Date.now()).toISOString(); } catch (e) { generatedAt = new Date().toISOString(); }

    const byKey = new Map(cfg.questions.map(q => [q.key, q]));
    const lanes = [];
    const staleChildren = [];
    for (const s of sessions) {
      if (!s || s.archived === true || s.id == null || String(s.id) === '') continue;
      const link = WeeklyMode.weeklyParentOf(s);
      if (!link || String(link.parentId || '').trim() !== parentId) continue;
      const key = WeeklyMode.questionKey(link.questionKey || link.questionNo || '');
      const q = byKey.get(key);
      if (!q) continue;
      const conflicts = WeeklyMode.weeklyVersionConflict(q, link);
      if (conflicts) {
        staleChildren.push({ childId: String(s.id), questionKey: q.key, questionNo: q.no, conflicts });
        continue;
      }
      let paths;
      try { paths = OfflinePaths.resolveOfflinePaths(s, { userDir, sessionsDir }); } catch (err) { continue; }
      // 只接受真正解析到 weekly-child 隔离目录的子会话；任何回落到共享目录的都不进清单。
      if (paths.scope !== 'weekly-child') continue;
      lanes.push({
        questionKey: q.key, questionNo: q.no, questionTitle: q.title,
        childId: String(s.id),
        wbproxyDir: paths.wbproxyDir,
        taskFile: paths.wbproxyTask, resultFile: paths.wbproxyResult, startFlag: paths.wbproxyStart,
        offlineDir: paths.root
      });
    }
    lanes.sort((a, b) => (Number(a.questionNo) || 0) - (Number(b.questionNo) || 0) || a.childId.localeCompare(b.childId));
    lanes.forEach((lane, i) => { lane.lane = i + 1; });
    const have = new Set(lanes.map(l => l.questionKey));
    const missingQuestions = cfg.questions.filter(q => !have.has(q.key))
      .map(q => ({ questionKey: q.key, questionNo: q.no, questionTitle: q.title }));
    return {
      ok: true, enabled: true, version: 1, parentId, generatedAt,
      manifestName: FILE_NAME, lanes, missingQuestions, staleChildren
    };
  }

  return { FILE_NAME, buildWeeklyWbproxyManifest };
});
