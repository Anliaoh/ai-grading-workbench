'use strict';
// Phase 1：评分池（offline / wbproxy / wbproxy-recheck）按会话解析。
// 旧单题会话继续落在 ~/.ai-grading-workbench/offline 等旧目录，路径与旧版逐字节一致；
// 周测父会话与每个题子会话各自落在 sessions/<id>/ 下，互不串卷。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { AsyncLocalStorage } = require('node:async_hooks');
const root = path.join(__dirname, '..', '02-旧软件-稳定版');
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
const OfflinePaths = require(path.join(root, 'src', 'grading', 'offline-paths.js'));
// POSIX 风格拼接器：断言路径结构不受运行平台分隔符影响
const P = { join: (...parts) => parts.join('/') };

test('旧单题会话沿用旧目录：路径与旧版逐字节一致', () => {
  const p = OfflinePaths.resolveOfflinePaths({ id: '20261201-数学-张老师' }, { userDir: '/u', sessionsDir: '/s', path: P });
  assert.equal(p.scope, 'legacy');
  assert.equal(p.isolated, false);
  assert.equal(p.root, '/u/offline');
  assert.equal(p.poolDir, '/u/offline/pool');
  assert.equal(p.indexFile, '/u/offline/pool/index.jsonl');
  assert.equal(p.rubricFile, '/u/offline/rubric.json');
  assert.equal(p.rulesFile, '/u/offline/rules.json');
  assert.equal(p.rulesHistoryFile, '/u/offline/rules.history.jsonl');
  assert.equal(p.classifyDir, '/u/offline/classify');
  assert.equal(p.annotateDir, '/u/offline/annotate');
  assert.equal(p.advisorDir, '/u/offline/advisor');
  assert.equal(p.advisorInstructionFile, '/u/offline/advisor/instruction.md');
  assert.equal(p.hardDir, '/u/offline/hard');
  assert.equal(p.roundFile, '/u/offline/round.json');
  assert.equal(p.laneAppliedCursorFile, '/u/offline/lane-apply-cursors.json');
  assert.equal(p.bindingRecheckFile, '/u/offline/classify/binding-recheck-requests.json');
  assert.equal(p.wbproxyDir, '/u/wbproxy');
  assert.equal(p.wbproxyTask, '/u/wbproxy/task.json');
  assert.equal(p.wbproxyResult, '/u/wbproxy/result.json');
  assert.equal(p.wbproxyCache, '/u/wbproxy/result-cache.json');
  assert.equal(p.wbproxyStart, '/u/wbproxy/start.flag');
  assert.equal(p.wbproxyHeartbeatToken, '/u/wbproxy/heartbeat.token');
  assert.equal(p.wbproxyFeedback, '/u/wbproxy/feedback.json');
  assert.equal(p.batch3Start, '/u/wbproxy/batch3-start.flag');
  assert.equal(p.apiRunFlag, '/u/wbproxy/api-run.flag');
  assert.equal(p.stuckFile, '/u/wbproxy/stuck.json');
  assert.equal(p.gradeResumeFile, '/u/wbproxy/grade-resume.flag');
  assert.equal(p.recheckDir, '/u/wbproxy-recheck');
  assert.equal(p.questionKey, '');
  assert.equal(p.parentId, '');
});

test('周测父会话与子会话各自落在 sessions/<id>/ 的独立目录', () => {
  const parentS = { id: 'p-1', config: { weekly: { enabled: true, questions: [] } } };
  const childS = { id: 'c-1', config: { weekly: { enabled: false, questions: [] } }, weeklyParent: { parentId: 'p-1', questionKey: '3', questionNo: '3' } };
  const pp = OfflinePaths.resolveOfflinePaths(parentS, { userDir: '/u', sessionsDir: '/s', path: P });
  const cp = OfflinePaths.resolveOfflinePaths(childS, { userDir: '/u', sessionsDir: '/s', path: P });
  assert.equal(pp.scope, 'weekly-parent'); assert.equal(pp.isolated, true);
  assert.equal(pp.root, '/s/p-1/offline');
  assert.equal(pp.wbproxyDir, '/s/p-1/wbproxy');
  assert.equal(pp.recheckDir, '/s/p-1/wbproxy-recheck');
  assert.equal(cp.scope, 'weekly-child'); assert.equal(cp.isolated, true);
  assert.equal(cp.root, '/s/c-1/offline');
  assert.equal(cp.poolDir, '/s/c-1/offline/pool');
  assert.equal(cp.wbproxyDir, '/s/c-1/wbproxy');
  assert.equal(cp.recheckDir, '/s/c-1/wbproxy-recheck');
  assert.equal(cp.questionKey, '3');
  assert.equal(cp.parentId, 'p-1');
  assert.equal(OfflinePaths.isWeeklyChild(childS), true);
  assert.equal(OfflinePaths.isWeeklyParent(childS), false);
  assert.equal(OfflinePaths.isWeeklyChild(parentS), false);
  assert.equal(OfflinePaths.isWeeklyParent(parentS), true);
  // 子会话 id 含非法路径字符时做与 safeName 一致的替换，不会越出 sessions 目录
  const weird = OfflinePaths.resolveOfflinePaths({ id: '../a:b*c?', weeklyParent: { parentId: 'p-1' } }, { userDir: '/u', sessionsDir: '/s', path: P });
  assert.equal(weird.root, '/s/.._a_b_c_/offline');
});

test('没有会话、没有 sessionsDir 或缺少 userDir 时的边界', () => {
  assert.equal(OfflinePaths.resolveOfflinePaths(null, { userDir: '/u', sessionsDir: '/s', path: P }).scope, 'legacy');
  const noSessions = OfflinePaths.resolveOfflinePaths({ id: 'c-1', weeklyParent: { parentId: 'p-1' } }, { userDir: '/u', path: P });
  assert.equal(noSessions.scope, 'legacy');
  assert.equal(noSessions.root, '/u/offline');
  const legacyParentShaped = OfflinePaths.resolveOfflinePaths({ id: 'x', config: { weekly: { enabled: false } } }, { userDir: '/u', sessionsDir: '/s', path: P });
  assert.equal(legacyParentShaped.scope, 'legacy');
  assert.throws(() => OfflinePaths.resolveOfflinePaths({ id: 'x' }, {}), /userDir/);
  // 模块级不再固化任何评分池路径：会话换了，路径就必须跟着换
  assert.equal(OfflinePaths.resolveOfflinePaths({ id: 'c-2', weeklyParent: { parentId: 'p-1' } }, { userDir: '/u', sessionsDir: '/s', path: P }).root, '/s/c-2/offline');
});

function accessorHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grading-offline-paths-'));
  const userDir = path.join(dir, 'user');
  const sessionsDir = path.join(userDir, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  const ctx = {
    fs, path, console, Buffer, JSON, Date, Number, String, Array, Object, Map, Set, Math,
    AsyncLocalStorage, OfflinePaths, USER_DIR: userDir, SESSIONS_DIR: sessionsDir,
    CURRENT_FILE: path.join(userDir, 'current-session.json'),
    readJson: (file, d) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return d; } },
    sessionPath: id => path.join(sessionsDir, OfflinePaths.safeName(id) + '.json'),
    // 这个切片现在也包含周测后台 worker 的 IPC 注册（只声明/登记，不在本测试触发）。
    __rawIpcMainHandle: () => {},
    sendToMainWindow: () => {},
    BrowserWindow: function BrowserWindow() {}
  };
  vm.createContext(ctx);
  const begin = main.indexOf('const _offlinePathScope = new AsyncLocalStorage();');
  const end = main.indexOf('const SHORTCUT_FLAG', begin);
  assert.ok(begin > 0 && end > begin);
  vm.runInContext(main.slice(begin, end), ctx);
  const put = s => fs.writeFileSync(ctx.sessionPath(s.id), JSON.stringify(s), 'utf8');
  const setCurrent = id => fs.writeFileSync(ctx.CURRENT_FILE, JSON.stringify({ id }), 'utf8');
  return { dir, userDir, sessionsDir, ctx, put, setCurrent };
}

test('offlinePaths 跟随当前会话；withOfflinePaths 作用域优先且可嵌套；会话文件变动后缓存刷新', () => {
  const h = accessorHarness();
  const parent = { id: 'week-parent', config: { weekly: { enabled: true, questions: [] } } };
  const childA = { id: 'week-child-1', config: { weekly: { enabled: false, questions: [] } }, weeklyParent: { parentId: 'week-parent', questionKey: '1' } };
  const childB = { id: 'week-child-2', config: { weekly: { enabled: false, questions: [] } }, weeklyParent: { parentId: 'week-parent', questionKey: '2' } };
  const legacy = { id: '20261201-数学-张老师', config: {} };
  for (const s of [parent, childA, childB, legacy]) h.put(s);
  const run = code => vm.runInContext(code, h.ctx);

  // 还没选会话 → 旧目录（兼容：无 current-session.json 的旧版本启动路径）
  assert.equal(run('offlinePaths().root'), path.join(h.userDir, 'offline'));
  // 当前会话=周测父 → 父目录
  h.setCurrent(parent.id);
  assert.equal(run('offlinePaths().root'), path.join(h.sessionsDir, 'week-parent', 'offline'));
  assert.equal(run('offlinePaths().wbproxyDir'), path.join(h.sessionsDir, 'week-parent', 'wbproxy'));
  assert.equal(run('offlinePaths().recheckDir'), path.join(h.sessionsDir, 'week-parent', 'wbproxy-recheck'));
  // 当前会话=子A → 子A自己的目录
  h.setCurrent(childA.id);
  assert.equal(run('offlinePaths().root'), path.join(h.sessionsDir, 'week-child-1', 'offline'));
  assert.equal(run('offlinePaths().poolDir'), path.join(h.sessionsDir, 'week-child-1', 'offline', 'pool'));
  // 当前会话=旧单题 → 旧目录
  h.setCurrent(legacy.id);
  assert.equal(run('offlinePaths().root'), path.join(h.userDir, 'offline'));
  assert.equal(run('offlinePaths().wbproxyDir'), path.join(h.userDir, 'wbproxy'));

  // 显式作用域：current 指向 legacy，但作用域里解析的是子B；嵌套返回父作用域；退出后恢复
  const seen = run(`withOfflinePaths(${JSON.stringify(childB)}, () => {
    const outer = offlinePaths().root;
    const innerParent = withOfflinePaths(${JSON.stringify(parent)}, () => offlinePaths().root);
    const innerChild = withOfflinePaths(${JSON.stringify(childA)}, () => offlinePaths().root);
    return { outer, innerParent, innerChild, after: offlinePaths().root };
  })`);
  assert.equal(seen.outer, path.join(h.sessionsDir, 'week-child-2', 'offline'));
  assert.equal(seen.innerParent, path.join(h.sessionsDir, 'week-parent', 'offline'));
  assert.equal(seen.innerChild, path.join(h.sessionsDir, 'week-child-1', 'offline'));
  assert.equal(seen.after, path.join(h.sessionsDir, 'week-child-2', 'offline'));
  assert.equal(run('offlinePaths().root'), path.join(h.userDir, 'offline'));

  // 直接传会话对象（不经 current）也按该会话解析
  assert.equal(run(`offlinePaths(${JSON.stringify(childB)}).root`), path.join(h.sessionsDir, 'week-child-2', 'offline'));

  // 会话文件内容变化（同一 id 被周测化）后，activeOfflinePaths 缓存必须失效
  h.setCurrent(parent.id);
  assert.equal(run('offlinePaths().root'), path.join(h.sessionsDir, 'week-parent', 'offline'));
  fs.writeFileSync(h.ctx.sessionPath(parent.id), JSON.stringify({ id: parent.id, config: {}, note: 'changed-size-and-mtime' }), 'utf8');
  assert.equal(run('offlinePaths().root'), path.join(h.userDir, 'offline'));

  // 真落盘隔离：父子各自写自己的规则文件，互不覆盖
  run(`withOfflinePaths(${JSON.stringify(childA)}, () => { fs.mkdirSync(offlinePaths().root, { recursive: true }); fs.writeFileSync(offlinePaths().rulesFile, 'A'); });
       withOfflinePaths(${JSON.stringify(childB)}, () => { fs.mkdirSync(offlinePaths().root, { recursive: true }); fs.writeFileSync(offlinePaths().rulesFile, 'B'); });`);
  assert.equal(fs.readFileSync(path.join(h.sessionsDir, 'week-child-1', 'offline', 'rules.json'), 'utf8'), 'A');
  assert.equal(fs.readFileSync(path.join(h.sessionsDir, 'week-child-2', 'offline', 'rules.json'), 'utf8'), 'B');
  assert.equal(fs.existsSync(path.join(h.userDir, 'offline', 'rules.json')), false);
});

test('main.js 不再有模块级固化评分池路径；buildView/saveSession 按会话作用域执行', () => {
  const moduleLevelConst = /^(?:const|let|var)\s+(?:OFFLINE_ROOT|OFFLINE_POOL_DIR|OFFLINE_INDEX|OFFLINE_RUBRIC_FILE|OFFLINE_RUBRIC_AI_FILE|OFFLINE_RUBRIC_ACCEPTED_FILE|OFFLINE_RUBRIC_ERROR_FILE|OFFLINE_RUBRIC_SOURCE_FILE|OFFLINE_RUBRIC_OCR_FILE|OFFLINE_RUBRIC_ASSETS_DIR|OFFLINE_ADVISOR_DIR|ADVISOR_INSTRUCTION_FILE|OFFLINE_ANNOTATE_DIR|OFFLINE_CLASSIFY_DIR|OFFLINE_RULES_FILE|OFFLINE_RULES_HISTORY|OFFLINE_HARD_DIR|OFFLINE_ROUND_FILE|WBPROXY_DIR|WBPROXY_TASK|WBPROXY_RESULT|WBPROXY_CACHE|WBPROXY_START|WBPROXY_HEARTBEAT_TOKEN|WBPROXY_FEEDBACK|RECHECK_DIR|BINDING_RECHECK_FILE|BINDING_RECHECK_RESULTS_FILE|LANE_APPLIED_CURSOR_FILE|BATCH3_START|API_RUN_FLAG|STUCK_FILE|GRADE_RESUME_FILE)\s*=/m;
  assert.equal(moduleLevelConst.test(main), false);
  assert.ok(!/const OFFLINE_ROOT = path\.join\(USER_DIR, 'offline'\)/.test(main));
  assert.ok(!/const WBPROXY_DIR = path\.join\(USER_DIR, 'wbproxy'\)/.test(main));
  assert.ok(main.includes('function offlinePathsForSession(session)'));
  assert.ok(main.includes('function offlinePaths(session)'));
  assert.ok(main.includes('function withOfflinePaths(session, fn)'));
  assert.match(main, /function buildView\(s\) \{\s*if \(!s\) return null;\s*return withOfflinePaths\(s, \(\) => buildViewScoped\(s\)\);/);
  assert.match(main, /function buildViewScoped\(s\) \{\s*try \{/);
  assert.match(main, /function saveSession\(s\) \{\s*const saved = withOfflinePaths\(s, \(\) => saveSessionScoped\(s\)\);\s*try \{ autoSyncParentWeeklyLedger\(s\); \} catch \(e\) \{\}\s*return saved;\s*\}/);
  assert.match(main, /function saveSessionScoped\(s\) \{\s*s\.updatedAt = new Date\(\)\.toISOString\(\);/);
  // 语义不变的路径字面量仍保留：游标/契约/审计文件按解析出的目录拼接
  assert.ok(main.includes("path.join(OFFLINE_ROOT, 'lane-apply-cursors.json')"));
  assert.ok(main.includes("path.join(OFFLINE_ROOT, 'grade-contract.jsonl')"));
  assert.ok(main.includes("const prev = readJson(OFFLINE_RULES_FILE, null);"));
});

test('周测父/子会话不合并旧单题记录；session-new 唯一 id 且清理/advisor 写在新会话成为当前之后', () => {
  assert.match(main, /function mergeAbandonedSameQuestionSessions\(s\) \{[\s\S]{0,220}s\.weeklyParent[\s\S]{0,160}s\.config\.weekly[\s\S]{0,80}return 0;/);
  const newStart = main.indexOf("ipcMain.handle('session-new'");
  assert.ok(newStart > 0);
  const newEnd = main.indexOf("ipcMain.handle('session-current'", newStart);
  const newBlock = main.slice(newStart, newEnd);
  const save = newBlock.indexOf('  saveSession(s);');
  assert.ok(save > 0);
  const beforeSave = newBlock.slice(0, save);
  assert.ok(!beforeSave.includes("clearRecheckTaskFiles('session-new')"), '清理二评批次必须在当前会话切换之后，否则清的是旧会话目录');
  assert.ok(!beforeSave.includes("writeAdvisorPhase('trial'"), 'advisor phase 必须在当前会话切换之后写');
  assert.ok(!beforeSave.includes('pause-state.json'), '暂停态清理必须在当前会话切换之后');
  const afterSave = newBlock.slice(save);
  assert.ok(afterSave.includes("clearRecheckTaskFiles('session-new')"));
  assert.ok(afterSave.includes("writeAdvisorPhase('trial'"));
  assert.ok(afterSave.includes("pause-state.json"));
  assert.ok(newBlock.includes("for (let n = 2; fs.existsSync(sessionPath(id)) || fs.existsSync(path.join(SESSIONS_DIR, safeName(id))); n++)"));
  assert.match(newBlock, /id = `\$\{stamp\}-\$\{safeName\(cfg\.subject \|\| '未分科'\)\}-\$\{safeName\(cfg\.teacher \|\| '未署名'\)\}-\$\{n\}`;/);
});

test('session-delete 先按被删会话解析自己的目录，隔离会话不误删旧单题的公共目录', () => {
  const st = main.indexOf("ipcMain.handle('session-delete'");
  assert.ok(st > 0);
  const handler = main.slice(st, main.indexOf('\n});', st));
  const parse = handler.indexOf('const sessionPaths = offlinePathsForSession(s);');
  const moveFile = handler.indexOf('move(file, path.basename(file));');
  assert.ok(parse > 0 && moveFile > parse);
  assert.ok(handler.includes('if (!sessionPaths.isolated) {'));
  assert.ok(handler.includes("move(sessionPaths.wbproxyDir, 'wbproxy');"));
  assert.ok(handler.indexOf('if (!sessionPaths.isolated) {') < handler.indexOf("move(sessionPaths.root, 'offline');"));
});
