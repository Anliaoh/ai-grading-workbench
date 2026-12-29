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

test('周测父任务工作台使用独立周测 KPI/字段标签，并在 updateStartButton 统一刷新', () => {
  for (const id of ['mTotalLabel', 'mDoneLabel', 'mTodoLabel', 'mCheckLabel', 'mHardLabel', 'dashItemsLabel', 'dashAuditLabel']) {
    assert.ok(html.includes(`id="${id}"`), id);
  }
  assert.match(app, /function paintWeeklyParentChrome\(\)/);
  const at = app.indexOf('function updateStartButton()');
  assert.ok(at > 0);
  assert.match(app.slice(at, at + 12000), /paintWeeklyParentChrome\(\);/);
  const fn = app.slice(app.indexOf('function paintWeeklyParentChrome()'), app.indexOf('async function mainAction()'));
  // 总份数是各题卷数之和（不是题数）；题数单独用带单位的标签，避免把 3 题误读成 3 份。
  assert.ok(fn.includes("const sumTotal = lanes.reduce((a, l) => a + (Number(l.totalPapers) || 0), 0);"));
  assert.ok(fn.includes("setT('mTotalLabel', '总份数'); setT('mTotal', sumTotal);"));
  assert.ok(fn.includes("setT('mDoneLabel', '已收齐题数'); setT('mDone', readyN);"));
  assert.ok(fn.includes("setT('mTodoLabel', '待收齐题数'); setT('mTodo', total - readyN);"));
  assert.ok(fn.includes("setT('mCheckLabel', '已判')"));
  assert.ok(fn.includes("setT('mHardLabel', '待写回')"));
  assert.ok(fn.includes("setT('dashItemsLabel', '周测题目')"));
  assert.ok(fn.includes('标准验收 ${accepted}/${total}'));
  // 离开周测父任务必须还原静态标签，不能把「总份数/待写回」带到旧单题工作台
  assert.ok(fn.includes("reset('mTotalLabel', '总份数')"));
  assert.ok(fn.includes("reset('mCheckLabel', '抽检')"));
  assert.ok(fn.includes("reset('dashAuditLabel', '抽检强度')"));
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
