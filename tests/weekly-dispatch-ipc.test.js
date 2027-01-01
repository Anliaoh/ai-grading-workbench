'use strict';
// 周测主按钮→分发 N 路子代理：主进程/预加载/界面三处接线静态回归。
// 只读源码做结构与顺序断言（不启动 Electron、不碰真实数据）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..', '02-旧软件-稳定版');
const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
const preload = fs.readFileSync(path.join(ROOT, 'preload.js'), 'utf8');
const app = fs.readFileSync(path.join(ROOT, 'src', 'app.js'), 'utf8');

function section(src, start, end) {
  const i = src.indexOf(start);
  assert.ok(i >= 0, `找不到起点：${start}`);
  const j = end ? src.indexOf(end, i + start.length) : -1;
  assert.ok(j > i, `找不到终点：${end}`);
  return src.slice(i, j);
}

test('main.js：require WeeklyDispatch，weekly-dispatch 走 ledger 互斥，只对周测父任务放行', () => {
  assert.ok(main.includes("const WeeklyDispatch = require('./src/grading/weekly-dispatch.js');"));
  assert.ok(main.includes("ipcMain.handle('weekly-dispatch', (e, payload) => weeklyDispatchForCurrentSession(payload));"));
  const fn = section(main, 'async function weeklyDispatchForCurrentSession(payload) {', 'ipcMain.handle(\'weekly-dispatch\'');
  assert.ok(fn.includes("code: 'not-weekly-parent'"));
  assert.ok(fn.includes("code: 'weekly-not-collected'"));
  assert.ok(fn.includes("code: 'weekly-children-missing'"));
  assert.ok(fn.includes("code: 'weekly-rubric-prompt-failed'"));
  assert.ok(fn.includes('WeeklyDispatch.buildWeeklyRubricPrompt({'));
  assert.ok(fn.includes('rubricFirst: true, gradePrompt: res.prompt'));
  assert.ok(fn.includes('rubricFirst: out.rubricFirst'));
  assert.ok(fn.includes('WeeklyMode.aggregateWeeklyProgress(s.config.weekly, s.id, sessions)'));
  assert.ok(fn.includes('WeeklyDispatch.buildWeeklyDispatchInstruction({ parentId: s.id, file, lanes: items })'));
  assert.ok(fn.includes('fs.renameSync(tmp, file)'));
  // 不直接往 sessions 写 records/分数：函数体里不应出现 saveSession 或 records 赋值
  assert.ok(!/saveSession\s*\(/.test(fn), '周测分发函数不应调用 saveSession（会切走当前会话）');
});

test('main.js：子会话准备在自己的 offline 作用域里做，固定 1 路、不改 CURRENT_FILE', () => {
  const fn = section(main, 'function prepareWeeklyChildStaticBatch(child) {', 'async function weeklyDispatchForCurrentSession(payload) {');
  assert.ok(fn.includes('Number(off0.lanes) !== 1'));
  assert.ok(fn.includes('offline: { ...off0, lanes: 1 }'));
  assert.ok(fn.includes('collectPrepareDispatchForSession(child, { save: (c) => saveWeeklyChildScoped(c || child) })'));
  assert.ok(fn.includes('const bb = buildStaticGradeBatches(child);'));
  assert.ok(fn.includes('waitingRubric: true'));
  assert.ok(fn.includes('const prompt = buildStaticGradeInstruction(child.config, 1, child);'));
  assert.ok(fn.includes('prePrompt = buildStaticGradeInstruction(child.config, 1, child)'));
  const saveFn = section(main, 'function saveWeeklyChildScoped(child) {', '// 必须在 withOfflinePaths(child, ...) 里调用');
  assert.ok(saveFn.includes('writeJson(sessionPath(child.id), sessionForDisk(child));'));
  assert.ok(!saveFn.includes('CURRENT_FILE'), '子会话保存绝不能写 CURRENT_FILE');
  assert.ok(saveFn.includes('backupSessionBeforeSave(child)'));
  // 调用点必须在 withOfflinePaths(child, ...) 里
  const call = section(main, 'async function weeklyDispatchForCurrentSession(payload) {', "ipcMain.handle('weekly-dispatch'");
  assert.ok(call.includes('withOfflinePaths(child, () => prepareWeeklyChildStaticBatch(child))'));
  // collect-prepare-dispatch 保留旧行为并复用新函数
  assert.ok(main.includes('function collectPrepareDispatchForSession(s, opts) {'));
  assert.ok(main.includes("ipcMain.handle('collect-prepare-dispatch', () => collectPrepareDispatchForSession(currentSession()));"));
  assert.ok(main.includes('const persistSave = (opts && typeof opts.save === \'function\') ? opts.save : saveSession;'));
});

test('preload.js：暴露 weeklyDispatch → weekly-dispatch', () => {
  assert.ok(preload.includes("weeklyDispatch: (payload) => ipcRenderer.invoke('weekly-dispatch', payload),"));
});

test('app.js：周测父任务「总份数」显示各题卷数之和，六格沿用原版标签', () => {
  assert.ok(app.includes("const sumTotal = lanes.reduce((a, l) => a + Math.max(0, (Number(l.totalPapers) || 0) - Math.max(0, Math.floor(Number(l.dedupeDrops) || 0))), 0);"));
  for (const line of [
    "setT('mTotalLabel', '总份数');", "setT('mTotal', sumTotal);",
    "setT('mDoneLabel', '已批改');", "setT('mDone', entered);",
    "setT('mTodoLabel', '待批改');", "setT('mTodo', todo);",
    "setT('mAvgLabel', '五题总分均分');", "setT('mAvg', avgText);",
    "setT('mCheckLabel', '抽检');", "setT('mCheck', checkedNow);",
    "setT('mHardLabel', '需要老师判分');", "setT('mHard', hard);",
    "setT('dashItemsLabel', '本次题目');", "setT('dashAuditLabel', '抽检强度');"
  ]) assert.ok(app.includes(line), line);
  for (const id of ['mTotal', 'mDone', 'mTodo', 'mAvg', 'mCheck', 'mHard']) assert.ok(app.includes(`setT(id, badPlan ? '—' : '…')`) || app.includes(`setT('${id}',`), id);
  assert.ok(!app.includes("setT('mTotalLabel', '周测题数')"));
  assert.ok(!app.includes("setT('mDoneLabel', '已收齐题数')"));
});

test('app.js：周测父任务主按钮优先走 weekly 动作，点分发才调 weeklyDispatch 并复制口令', () => {
  for (const kind of ['weekly-loading', 'weekly-error', 'weekly-collecting', 'weekly-dispatch',
    'weekly-takeover', 'weekly-writing', 'weekly-writeback', 'weekly-reconcile', 'weekly-hard']) {
    assert.ok(app.includes(`'${kind}'`), kind);
  }
  const nextFn = section(app, 'function nextAction() {', '  // 网站记录已经超出本机可归属的范围');
  assert.ok(nextFn.includes('const wAct = weeklyParentAct();'));
  assert.ok(nextFn.includes('if (wAct) return wAct;'));
  const actFn = section(app, 'function weeklyParentAct() {', 'async function refreshWeeklyParentPlan() {');
  assert.ok(actFn.includes("return { kind: 'weekly-dispatch', n: lanes.length };"));
  assert.ok(actFn.includes('flowApi.chooseAction(p, { loggedIn: !!wsLoggedIn, phase: weeklyFlowState().phase })'));
  assert.ok(actFn.includes("return { kind: 'weekly-collecting', n: lanes.length, waiting: waiting.length, nos: waiting.map(l => l.no) };"));
  const nowFn = section(app, 'function weeklyParentNow() {', 'function weeklyParentAct() {');
  assert.ok(nowFn.includes('WeeklyMode.weeklyParentOf(currentSession)'));
  assert.ok(nowFn.includes("currentSession.config.weeklyParent && currentSession.config.weeklyParent.parentId"));
  // 文本与提示
  assert.ok(app.includes("case 'weekly-dispatch': return `分发 ${act.n} 路子代理改卷`;"));
  assert.ok(app.includes("case 'weekly-collecting': return `周测过卷中（已收齐 ${act.n - act.waiting}/${act.n} 题）`;"));
  assert.ok(app.includes("case 'weekly-dispatch': return `所有题都已收齐：点这里复制周测总控口令"));
  // 按钮可点
  assert.ok(app.includes('const collectAction = COLLECT_ACTION_KINDS.includes(act.kind) || WEEKLY_ACTION_KINDS.includes(act.kind);'));
  // mainAction 分支
  const dispatchBlock = section(app, "  if (act.kind === 'weekly-dispatch') {", "  // 核对/难卷只是打开本地已收到的卷");
  assert.ok(dispatchBlock.includes('await window.api.weeklyDispatch({ parentId: currentSession && currentSession.id })'));
  assert.ok(dispatchBlock.includes('window.api.copyText(r.clipboard)'));
  assert.ok(dispatchBlock.includes('r.laneCount'));
  assert.ok(dispatchBlock.includes('collectActionBusy = false;'));
  // 软件已收到过 rubric 也必须重新让老师在本次 WB 会话确认，不能直接退化成“已齐全”模板。
  const dispatchFn = section(main, 'async function weeklyDispatchForCurrentSession(payload) {', "ipcMain.handle('weekly-dispatch'");
  assert.ok(!dispatchFn.includes("items.push({ no: lane.no, title: lane.title || '', childId: child.id, prompt: res.prompt });"));
  assert.ok(dispatchFn.includes('const rpAccepted = WeeklyDispatch.buildWeeklyRubricPrompt'));
  assert.ok(dispatchFn.includes("rubricFirst: true, gradePrompt: res.prompt || ''"));
  // 即使软件原先已收到 rubric，核对指令也必须指向子会话自己的 offline，绝不能指向父会话目录。
  assert.ok(dispatchFn.includes("const childOfflineRoot = path.join(SESSIONS_DIR, childId, 'offline').replace(/\\\\/g, '/');"));
  assert.ok((dispatchFn.match(/root: childOfflineRoot/g) || []).length >= 2);
  const prepFn = section(main, 'function prepareWeeklyChildStaticBatch(child) {', '// 过卷收齐后立即');
  assert.ok(prepFn.includes("root: offlinePaths().root.replace("));
  // 计划缓存：summary 渲染时写 weeklyParentPlan 并刷新按钮
  const sumFn = section(app, 'async function renderWeeklyParentSummary() {', 'function renderWsFiles() {');
  assert.ok(sumFn.includes('weeklyParentPlan = res; _weeklyParentPlanFor = sid;'));
  assert.ok(sumFn.includes('updateStartButton();'));
});

test('main.js：周测父任务后台验收子会话 rubric.ai.json，验收后建 p1 清单并预生成评分指令，不切 CURRENT_FILE', () => {
  const handler = section(main, "ipcMain.handle('weekly-rubric-sync', (e, payload) => {", "ipcMain.handle('weekly-ledger',");
  assert.ok(handler.includes('const s = currentSession();'));
  assert.ok(handler.includes("code: 'parent-mismatch'"));
  assert.ok(handler.includes('return weeklyRubricSync(s);'));
  assert.ok(preload.includes("weeklyRubricSync: (payload) => ipcRenderer.invoke('weekly-rubric-sync', payload),"));
  const fn = section(main, 'function weeklyRubricSync(parent) {', "ipcMain.handle('weekly-dispatch'");
  assert.ok(fn.includes('const s = parent || currentSession();'));
  assert.ok(fn.includes('loadWeeklySessionsForDispatch()'));
  assert.ok(fn.includes('WeeklyMode.aggregateWeeklyProgress(s.config.weekly, s.id, sessions)'));
  assert.ok(fn.includes('r = withOfflinePaths(child, () => {'));
  assert.ok(fn.includes('if (!fs.existsSync(offlinePaths().rubricAiFile)) return { ok: false, pending: true };'));
  assert.ok(fn.includes('Number(off0.lanes) !== 1'));
  assert.ok(fn.includes('saveWeeklyChildScoped(child);'));
  assert.ok(fn.includes('const g = ingestAiRubric(child);'));
  assert.ok(fn.includes("path.join(offlinePaths().root, 'p1', 'instruction.md')"));
  assert.ok(fn.includes('buildStaticGradeInstruction(child.config, 1, child)'));
  assert.ok(!/saveSession\s*\(/.test(fn), '后台验收不得调 saveSession（会切走当前会话）');
  assert.ok(!/CURRENT_FILE/.test(fn));
  // 守护进程顺序：父任务周测验收分支必须在原单会话验收之前，并且只认父任务
  const daemon = section(main, 'function startRubricAiDaemon() {', 'function offlinePartDir(');
  const iWeekly = daemon.indexOf('weeklyRubricSync(s)');
  const iSelf = daemon.indexOf('const r = ingestAiRubric(s);');
  assert.ok(iWeekly > 0 && iSelf > iWeekly, '周测验收分支应在单会话验收之前');
  assert.ok(daemon.includes('s.config.weekly.enabled === true && !WeeklyMode.weeklyParentOf(s)'));
  assert.ok(daemon.includes('_weeklyRubricNotified'));
  assert.ok(daemon.includes("mainWindow.webContents.send('rubric-ai-updated', { weekly: true"));
  // 子会话加载时水合磁盘图（records 只有 imageFile 没有 image）
  const load = section(main, 'function loadWeeklySessionsForDispatch() {', 'function saveWeeklyChildScoped(child) {');
  assert.ok(load.includes('hydrateSessionImages(one)'));
  // 显式传子会话，不依赖 currentSession()：ensureOfflineRubric / buildStaticGradeInstruction / collectPrepare 都认 override
  assert.ok(main.includes('function ensureOfflineRubric(cfg, lanes, sessionOverride) {'));
  assert.ok(main.includes('const current = sessionOverride || currentSession();'));
  assert.ok(main.includes('function buildStaticGradeInstruction(cfg, lane, sessionOverride) {'));
  assert.ok(main.includes('ensureOfflineRubric(cfg, lanes, sessionOverride);'));
  assert.ok(main.includes('ensureOfflineRubric(cfg, lanes, s);'));
  // 界面收到 weekly 型 rubric-ai-updated：刷新周测计划与主按钮并走周测提示，不误报普通单题文案
  const listener = section(app, 'window.api.onRubricAiUpdated(async (p) => {', '      await loadFocusedRubric();');
  assert.ok(listener.includes('p.weekly === true'));
  assert.ok(listener.includes('await refreshWeeklyParentPlan();'));
  assert.ok(listener.includes('updateStartButton();'));
  assert.ok(listener.includes('已后台接收第 ${(p.nos || []).join(\'、\')} 题的标准答案'));
  assert.ok(listener.includes('软件只负责接收，不审批、不阻塞'));
});
