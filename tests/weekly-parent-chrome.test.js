'use strict';
// 周测父任务工作台回归：老师打开周测父任务时应看到「逐题收齐/标准验收/已判别」周测口径，
// 而不是旧单题口径的 79 份、19 题、批改 0/79；并且 weekly-plan 每个 lane 带出该题标准答案验收状态。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..', '02-旧软件-稳定版');
const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
const app = fs.readFileSync(path.join(ROOT, 'src', 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(ROOT, 'src', 'index.html'), 'utf8');

function laneHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-lane-rubric-'));
  const paths = {
    rubricAiFile: path.join(dir, 'rubric.ai.json'),
    rubricErrorFile: path.join(dir, 'rubric-error.json')
  };
  const state = { accepted: null };
  const ctx = {
    fs, JSON, String,
    offlinePaths: () => paths,
    withOfflinePaths: (s, fn) => fn(),
    readAcceptedRubric: () => state.accepted,
    readJson: (file, d) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return d; } }
  };
  const begin = main.indexOf('function weeklyLaneRubricStatus(child) {');
  const end = main.indexOf("ipcMain.handle('weekly-plan'", begin);
  assert.ok(begin > 0 && end > begin, '找不到 weeklyLaneRubricStatus');
  vm.createContext(ctx);
  vm.runInContext(main.slice(begin, end), ctx);
  return { dir, paths, state, fn: ctx.weeklyLaneRubricStatus };
}

test('weeklyLaneRubricStatus：已验收返回版本，草稿/失败/无状态分别可辨', () => {
  const h = laneHarness();
  const child = { id: 'child-19', config: {} };
  const val = (arg) => JSON.parse(JSON.stringify(h.fn(arg)));
  assert.deepEqual(val(null), { rubricAccepted: false, rubricVersion: '', rubricPending: false, rubricError: '' });
  assert.deepEqual(val(child), { rubricAccepted: false, rubricVersion: '', rubricPending: false, rubricError: '' });
  fs.writeFileSync(h.paths.rubricAiFile, '{}', 'utf8');
  assert.deepEqual(val(child), { rubricAccepted: false, rubricVersion: '', rubricPending: true, rubricError: '' });
  fs.writeFileSync(h.paths.rubricErrorFile, JSON.stringify({ error: 'scale must be 0.5' }), 'utf8');
  assert.deepEqual(val(child), { rubricAccepted: false, rubricVersion: '', rubricPending: true, rubricError: 'scale must be 0.5' });
  h.state.accepted = { aiRubricVersion: 'v-123', rubric: 'x' };
  assert.deepEqual(val(child), { rubricAccepted: true, rubricVersion: 'v-123', rubricPending: false, rubricError: '' });
});

test('weekly-plan 每个 lane 带出该题标准答案验收状态（来自只读的 weeklyLaneRubricStatus）', () => {
  const at = main.indexOf("ipcMain.handle('weekly-plan'");
  assert.ok(at > 0);
  const body = main.slice(at, main.indexOf('// ===== 周测 WB proxy 外部主控目录约定 =====', at));
  assert.ok(body.includes('const rubric = weeklyLaneRubricStatus(child);'));
  assert.ok(body.includes('...rubric,'));
});

test('周测父任务回归原版六格 KPI：沿用原标签，已批改/待批改/均分按网站已确认录入口径并在 updateStartButton 统一刷新', () => {
  for (const id of ['mTotalLabel', 'mDoneLabel', 'mTodoLabel', 'mCheckLabel', 'mHardLabel', 'dashItemsLabel', 'dashAuditLabel']) {
    assert.ok(html.includes(`id="${id}"`), id);
  }
  assert.match(app, /function paintWeeklyParentChrome\(\)/);
  const at = app.indexOf('function updateStartButton()');
  assert.ok(at > 0);
  assert.match(app.slice(at, at + 12000), /paintWeeklyParentChrome\(\);/);
  const fn = app.slice(app.indexOf('function paintWeeklyParentChrome()'), app.indexOf('async function weeklyPoolPollTick()'));
  // 总份数 / 已批改 / 待批改 / 批改均分 / 抽检 / 难卷：全用原版标签与聚合数值，不再另造周测标签。
  assert.ok(fn.includes("const sumTotal = lanes.reduce((a, l) => a + (Number(l.totalPapers) || 0), 0);"));
  for (const line of [
    "setT('mTotalLabel', '总份数');", "setT('mTotal', sumTotal);",
    "setT('mDoneLabel', '已批改');", "setT('mDone', entered);",
    "setT('mTodoLabel', '待批改');", "setT('mTodo', todo);",
    "setT('mAvgLabel', '批改均分');", "setT('mAvg', avgText);",
    "setT('mCheckLabel', '抽检');", "setT('mCheck', checkedNow);",
    "setT('mHardLabel', '难卷');", "setT('mHard', hard);",
    "setT('dashItemsLabel', '本次题目');", "setT('dashAuditLabel', '抽检强度');",
    '已批改 ${entered}/${sumTotal} · 待批改 ${todo} · 难卷 ${hard}'
  ]) assert.ok(fn.includes(line), line);
  // 不再覆盖原版抽检说明（renderAuditLevel 的「抽检强度：宽松…」保持原样），也不再写周测专属标签。
  assert.ok(!fn.includes("setT('dashAuditLine'"));
  assert.ok(!fn.includes('周测规则'));
  assert.ok(!fn.includes('已收齐题数') && !fn.includes('待收齐题数') && !fn.includes('标准已验收'));
  // 原来的绿色「周测各题独立进度」大框隐藏；其他显示恢复原版工作台观感。
  assert.ok(fn.includes('if (box) { box.hidden = true; box.textContent = \'\'; }'));
  // 已批改 = 网站已确认录入的卷（written 写回回执 + collect-zero 零分卷）；待批改 = 总份数 − 已批改。
  // 均分只取实际录入卷的 enteredAvgScore；待写回/难卷/尾卷必须分项列清，不能把已出分待写回的卷叫待录入。
  assert.ok(fn.includes("const scored = Math.max(0, Number(overall.scored) || 0);"));
  assert.ok(fn.includes("const hard = Math.max(0, Number(overall.undecided) || 0);"));
  assert.ok(fn.includes("const enteredRaw = Number(overall.entered);"));
  assert.ok(fn.includes('const entered = Number.isFinite(enteredRaw) ? Math.max(0, enteredRaw) : Math.max(0, scored - pendingWrite);'));
  assert.ok(fn.includes("const todo = Math.max(0, sumTotal - entered);"));
  assert.ok(fn.includes('const enteredAvg = overall.enteredAvgScore;'));
  assert.ok(!fn.includes('const writtenAvg = overall.writtenAvgScore;'));
  assert.ok(!fn.includes('Number(overall.avgScore).toFixed(1)'));
  assert.ok(fn.includes("if (pendingWrite > 0) parts.push(`待写回 ${pendingWrite}`);"));
  assert.ok(fn.includes("if (tailLeft > 0) parts.push(`尾卷 ${tailLeft}`);"));
  assert.ok(!fn.includes('待录入 ${tailLeft}'));
  assert.ok(!fn.includes('其余 ${tailLeft} 份待录入'));
  // 待写回/已写回仍在右侧原版「离线 N 路 · …」小徽标与进度条 tooltip 里给老师可辨。
  assert.ok(fn.includes("bits.push(`待回写 ${pendingWrite}`)"));
  assert.ok(fn.includes("offline.textContent = `离线 ${lanesN} 路 · `"));
  // 回写进行中每确认一份就实时刷新可见进度：进度条文案、右侧徽标和主按钮都显示已写回 X/Y。
  assert.ok(fn.includes('const writeTotal = written + pendingWrite;'));
  assert.ok(fn.includes('bits.push(`已写回 ${written}/${writeTotal}`)'));
  assert.ok(fn.includes('setT(\'progressTxt\', `已批改 ${entered}/${sumTotal} · 待批改 ${todo} · 难卷 ${hard}${writeProgress}`)'));
  assert.ok(fn.includes('Math.round(Math.max(0, Math.min(1, entered / sumTotal)) * 100)'));
  const act = app.slice(app.indexOf('function mainButtonText('), app.indexOf('function mainButtonTip('));
  assert.ok(act.includes('正在核对并写回周测成绩…（已写回 ${doneN}/${doneN + leftN} 份）'));
  assert.ok(act.includes("const leftN = Math.max(0, Number(ov && ov.pending) || Number(act.n) || 0);"));
});

test('周测父任务每 5 秒静默入账 WB 子代理结果并刷新工作台（只调 weeklyPoolPoll，不写网站）', () => {
  const tick = app.slice(app.indexOf('async function weeklyPoolPollTick()'), app.indexOf('function nextAction()'));
  assert.ok(tick.length > 0);
  assert.ok(tick.includes('await window.api.weeklyPoolPoll({ parentId: sid });'));
  assert.ok(tick.includes('await refreshWeeklyParentPlan();'));
  assert.ok(tick.includes('updateStartButton();'));
  assert.ok(tick.includes('if (_weeklyPoolPollBusy || document.hidden || !weeklyParentNow()'));
  assert.ok(tick.includes('if (!res || res.ok !== true) return;'));
  assert.ok(!/weeklyLedger(?:Cycle|Writeback|Reconcile)|siteRead/i.test(tick));
  const reg = app.slice(app.indexOf("name: 'weeklyParentPoolPoll'") - 60, app.indexOf('setInterval(() => { stageDispatcherTick()'));
  assert.ok(reg.includes("name: 'weeklyParentPoolPoll'"));
  assert.ok(reg.includes('intervalMs: 5000'));
  assert.ok(reg.includes('when: () => !!weeklyParentNow() && !document.hidden'));
  assert.ok(reg.includes('run: async () => { await weeklyPoolPollTick(); }'));
});

test('周测父任务不弹旧单题「继续上次任务」选择层，主按钮先刷新周测进度再分发', () => {
  const ask = app.indexOf('async function maybeAskStartTask()');
  assert.ok(ask > 0);
  assert.match(app.slice(ask, ask + 2500), /if \(weeklyParentNow\(\)\) \{[\s\S]{0,120}\$\('startPicker'\)\.hidden = true;[\s\S]{0,120}switchView\('dashboard'\);/);
  const act = app.indexOf('async function mainAction()');
  const body = app.slice(act, act + 9000);
  assert.ok(body.includes("if (act.kind === 'weekly-loading' || act.kind === 'weekly-error' || act.kind === 'weekly-collecting')"));
  assert.ok(body.includes('await refreshWeeklyParentPlan();'));
  assert.ok(body.includes('act = nextAction();'));
  assert.ok(body.includes("act.kind === 'weekly-dispatch'"));
});

test('周测父任务不被每秒单题统计快照覆盖（防止 237↔79 与 num-pulse 闪烁）', () => {
  const liveStart = app.indexOf('function applyLiveStats(st) {');
  const syncStart = app.indexOf('async function syncLiveStats() {');
  const innerStart = app.indexOf('async function refreshStatsInner(force) {');
  const statsStart = app.indexOf('async function refreshStats(force) {');
  assert.ok(liveStart > 0 && syncStart > liveStart && innerStart > syncStart && statsStart > innerStart);
  const live = app.slice(liveStart, syncStart);
  const sync = app.slice(syncStart, innerStart);
  const inner = app.slice(innerStart, statsStart);
  // 单题轻量快照：周测父任务直接跳过，不能走到 set('mTotal', st.total) / pulseNum。
  assert.ok(live.includes('if (weeklyParentNow()) return;'));
  assert.ok(live.indexOf('if (weeklyParentNow()) return;') < live.indexOf("set('mTotal', st.total)"));
  assert.ok(sync.includes('if (weeklyParentNow()) return;'));
  assert.ok(sync.indexOf('if (weeklyParentNow()) return;') < sync.indexOf('liveStatsBusy = true;'));
  // 整包刷新：周测父任务只重绘周测口径，不再写单题数字和动画。
  assert.ok(inner.includes('if (weeklyParentNow()) { updateStartButton(); return st; }'));
  assert.ok(inner.indexOf('if (weeklyParentNow()) { updateStartButton(); return st; }') < inner.indexOf("set('mTotal', st.total)"));
});

test('周测父任务不显示旧单题 ETA 红字（AI 批改已结束 · 待批改 N 份），定时刷新也拦住', () => {
  const at = app.indexOf('function renderEta(status) {');
  assert.ok(at > 0, '找不到 renderEta');
  const body = app.slice(at, at + 700);
  // 最早的分支就要拦住周测父任务，不能先走 offlineOn()/renderEtaLegacy 再改文案。
  assert.match(body, /function renderEta\(status\) \{\s*\/\/[^\n]*\n(?:\s*\/\/[^\n]*\n)*\s*if \(weeklyParentNow\(\)\) \{\s*const chip = \$\('etaChip'\), line = \$\('offlineEta'\);\s*if \(chip\) chip\.hidden = true;\s*if \(line\) line\.hidden = true;\s*return;\s*\}/);
  const fn = app.slice(app.indexOf('function paintWeeklyParentChrome()'), app.indexOf('async function mainAction()'));
  assert.ok(fn.includes("if ($('etaChip')) $('etaChip').hidden = true;"));
  assert.ok(fn.includes("if ($('offlineEta')) $('offlineEta').hidden = true;"));
});

test('周测父任务不跑旧单题站内校准（避免回评表巡检把按题写回重置回第19题），普通单题不受影响', () => {
  const at = app.indexOf('async function syncSiteTaskList(force) {');
  assert.ok(at > 0);
  // 函数内有多个 if 块，不能取到第一个 '}' 就截断；取固定的安全窗口覆盖周测守卫和首个旧巡检调用即可。
  const body = app.slice(at, at + 5000);
  const guard = body.indexOf("if (typeof weeklyParentNow === 'function' && weeklyParentNow()) return;");
  const firstSync = body.indexOf('await window.api.siteSyncTaskList()');
  assert.ok(guard > 0 && firstSync > 0 && guard < firstSync, '周测父任务必须在调用旧单题 siteSyncTaskList 前退出');
  assert.ok(!/weeklyParentNow\(\)\s*\)\s*return/.test(body.slice(guard + 80)), '只拦周测父任务，不能把普通单题校准也拦掉');
});

test('周测父页难卷入口：按各题 undecided 找到子会话，写回进行中禁止切题，完成后打开老师定分页', () => {
  const planBody = main.slice(main.indexOf("ipcMain.handle('weekly-plan'"), main.indexOf('// ===== 周测 WB proxy 外部主控目录约定 ====='));
  assert.ok(planBody.includes("child.records.filter(r => r && r.offlineState === 'undecided').length"));
  assert.ok(planBody.includes('written: x.written, undecided, tailReserved: x.tailReserved'));
  const fnAt = app.indexOf('async function openWeeklyHardReview() {');
  assert.ok(fnAt > 0);
  const fn = app.slice(fnAt, app.indexOf('\n}\n', fnAt) + 3);
  assert.ok(fn.includes("if (_weeklySiteCycleBusy || _weeklySiteFlow.phase === 'writing')"));
  assert.ok(fn.indexOf("if (_weeklySiteCycleBusy || _weeklySiteFlow.phase === 'writing')") < fn.indexOf('window.api.sessionOpen'));
  assert.ok(fn.includes('Number(l.undecided) > 0'));
  assert.ok(fn.includes('String(lane.children[0])'));
  assert.ok(fn.includes('await refreshSession();') && fn.includes("switchView('dashboard');") && fn.includes('openUndecidedReview();'));
  assert.ok(!/workspaceOpenSite|wakeWorkbuddy|weeklyLedgerWriteback|siteEval/.test(fn), '只切本地会话，不碰网站/不唤醒WB/不再写回');
  const todo = app.slice(app.indexOf('function renderTodoBar() {'), app.indexOf('function ', app.indexOf('function renderTodoBar() {') + 20));
  assert.ok(todo.includes('const weeklyParentTodo = (typeof weeklyParentNow === \'function\' && !!weeklyParentNow());'));
  assert.ok(todo.includes('{ kind: \'judge\', el: \'todoJudge\', n: weeklyParentTodo ? weeklyHardN : Number(v.pendingJudgement || 0), weeklyParent: weeklyParentTodo },'));
  assert.ok(app.includes("if (typeof weeklyParentNow === 'function' && weeklyParentNow()) openWeeklyHardReview();\n      else openUndecidedReview();"));
  const action = app.slice(app.indexOf("if (act.kind === 'weekly-hard') {"), app.indexOf("if (act.kind === 'weekly-hard') {") + 260);
  assert.ok(action.includes('openWeeklyHardReview();'));
});
