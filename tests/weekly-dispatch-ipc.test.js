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
  assert.ok(main.includes("ipcMain.handle('weekly-dispatch', (e, payload) => weeklyLedgerExclusive(() => weeklyDispatchForCurrentSession(payload)));"));
  const fn = section(main, 'async function weeklyDispatchForCurrentSession(payload) {', 'ipcMain.handle(\'weekly-dispatch\'');
  assert.ok(fn.includes("code: 'not-weekly-parent'"));
  assert.ok(fn.includes("code: 'weekly-not-collected'"));
  assert.ok(fn.includes("code: 'weekly-children-missing'"));
  assert.ok(fn.includes("code: 'weekly-rubric-missing'"));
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
  assert.ok(fn.includes('const prompt = buildStaticGradeInstruction(child.config, 1);'));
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

test('app.js：周测父任务主按钮优先走 weekly 动作，点分发才调 weeklyDispatch 并复制口令', () => {
  assert.ok(app.includes("const WEEKLY_ACTION_KINDS = ['weekly-loading', 'weekly-error', 'weekly-collecting', 'weekly-dispatch'];"));
  const nextFn = section(app, 'function nextAction() {', '  // 网站记录已经超出本机可归属的范围');
  assert.ok(nextFn.includes('const wAct = weeklyParentAct();'));
  assert.ok(nextFn.includes('if (wAct) return wAct;'));
  const actFn = section(app, 'function weeklyParentAct() {', 'async function refreshWeeklyParentPlan() {');
  assert.ok(actFn.includes("return { kind: 'weekly-dispatch', n: lanes.length };"));
  assert.ok(actFn.includes("return { kind: 'weekly-collecting', n: lanes.length, waiting: waiting.length, nos: waiting.map(l => l.no) };"));
  const nowFn = section(app, 'function weeklyParentNow() {', 'function weeklyParentAct() {');
  assert.ok(nowFn.includes('WeeklyMode.weeklyParentOf(currentSession)'));
  assert.ok(nowFn.includes("currentSession.config.weeklyParent && currentSession.config.weeklyParent.parentId"));
  // 文本与提示
  assert.ok(app.includes("case 'weekly-dispatch': return `分发 ${act.n} 路子代理改卷`;"));
  assert.ok(app.includes("case 'weekly-collecting': return `周测过卷中（已收齐 ${act.n - act.waiting}/${act.n} 题）`;"));
  assert.ok(app.includes("case 'weekly-dispatch': return `所有题都已收齐：点这里为每道题生成子代理指令并复制总控口令"));
  // 按钮可点
  assert.ok(app.includes('const collectAction = COLLECT_ACTION_KINDS.includes(act.kind) || WEEKLY_ACTION_KINDS.includes(act.kind);'));
  // mainAction 分支
  const dispatchBlock = section(app, "  if (act.kind === 'weekly-dispatch') {", "  // 核对/难卷只是打开本地已收到的卷");
  assert.ok(dispatchBlock.includes('await window.api.weeklyDispatch({ parentId: currentSession && currentSession.id })'));
  assert.ok(dispatchBlock.includes('window.api.copyText(r.clipboard)'));
  assert.ok(dispatchBlock.includes('r.laneCount'));
  assert.ok(dispatchBlock.includes('collectActionBusy = false;'));
  // 计划缓存：summary 渲染时写 weeklyParentPlan 并刷新按钮
  const sumFn = section(app, 'async function renderWeeklyParentSummary() {', 'function renderWsFiles() {');
  assert.ok(sumFn.includes('weeklyParentPlan = res; _weeklyParentPlanFor = sid;'));
  assert.ok(sumFn.includes('updateStartButton();'));
});
