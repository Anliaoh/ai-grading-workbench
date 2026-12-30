'use strict';
// 周测网站接管→对账→写回→回填子记录的静态接线回归（只读源码，不启动 Electron，不碰真实站点）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..', '02-旧软件-稳定版');
const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
const preload = fs.readFileSync(path.join(ROOT, 'preload.js'), 'utf8');
const app = fs.readFileSync(path.join(ROOT, 'src', 'app.js'), 'utf8');
const index = fs.readFileSync(path.join(ROOT, 'src', 'index.html'), 'utf8');

function section(src, start, end) {
  const i = src.indexOf(start);
  assert.ok(i >= 0, `找不到起点：${start}`);
  const j = src.indexOf(end, i + start.length);
  assert.ok(j > i, `找不到终点：${end}`);
  return src.slice(i, j);
}

test('加载顺序与运行时：周测接管流程纯模块在 app.js 之前；主进程只通过同一把单飞锁走 cycle', () => {
  const mode = index.indexOf('src="grading/weekly-mode.js"');
  const flow = index.indexOf('src="grading/weekly-site-flow.js"');
  const appJs = index.indexOf('src="app.js"');
  assert.ok(mode > 0 && flow > mode && appJs > flow, 'weekly-site-flow.js 必须在 app.js 之前、weekly-mode.js 之后加载');
  assert.ok(app.includes("const flowApi = (typeof WeeklySiteFlow === 'object' && WeeklySiteFlow) ? WeeklySiteFlow : null;"));
  assert.ok(app.includes('flowApi.chooseAction(p, { loggedIn: !!wsLoggedIn, phase: weeklyFlowState().phase })'));
  assert.ok(preload.includes("weeklyLedgerCycle: (payload) => ipcRenderer.invoke('weekly-ledger-cycle', payload),"));
  assert.ok(main.includes("ipcMain.handle('weekly-ledger-cycle', (e, payload) => weeklyLedgerExclusive(() => weeklyLedgerCycleForCurrentSession(payload)));"));
});

test('渲染器：新阶段只在周测父任务运行；主按钮分支调用接管/周期或只提示，不唤醒 WB、不套旧单题登录流程', () => {
  const kinds = section(app, 'const WEEKLY_ACTION_KINDS = [', '];');
  for (const kind of ['weekly-takeover', 'weekly-writing', 'weekly-writeback', 'weekly-reconcile', 'weekly-hard']) {
    assert.ok(kinds.includes(`'${kind}'`), `缺主按钮阶段 ${kind}`);
  }
  const run = section(app, 'async function weeklyRunSiteWriteback(opts) {', 'async function weeklyStartSiteTakeover() {');
  assert.ok(run.includes('await window.api.weeklyLedgerCycle({ parentId: sid })'));
  assert.ok(run.includes('_weeklySiteCycleBusy = true'));
  assert.ok(run.includes('_weeklySiteCycleBusy = false'));
  assert.ok(run.includes("flow.phase = 'writing'"));
  assert.ok(run.includes("flow.phase = 'idle'"));
  assert.ok(run.includes('WeeklySiteFlow.outcomeText(res)'));
  assert.ok(run.includes('if (progressBusy || !currentSession || String(currentSession.id) !== sid) return;'));
  assert.ok(run.includes('await window.api.weeklyLedgerCycle({ parentId: sid })'));
  const takeover = section(app, 'async function weeklyStartSiteTakeover() {', 'async function weeklySiteAutoTick() {');
  assert.ok(takeover.includes('await siteStatusLite()'));
  assert.ok(takeover.includes('weeklySiteUsableStatus(st)'));
  assert.ok(takeover.includes('await window.api.openGradingSite(cfg.siteUrl)'));
  assert.ok(takeover.includes('await window.api.loadCredential(cfg.siteUrl)'));
  assert.ok(takeover.includes('await window.api.siteAutofillLogin()'));
  assert.ok(takeover.includes('await weeklyRevealSiteForFlow('));
  assert.ok(takeover.includes("flow.phase = 'connecting'"));
  assert.ok(takeover.includes("flow.phase = 'writing'; flow.error = ''; flow.note = ''; flow.lastResult = null; flow.lastAutoKey = '';"));
  assert.ok(takeover.includes('wsLoggedIn = true;'));
  assert.ok(takeover.includes('await weeklyRunSiteWriteback();'));
  assert.ok(!/finishWorkspaceLogin|workspaceOpenSiteCore|writeConfig\s*\(/.test(run + takeover), '周测流程不得改写父配置或复用旧单题向导');
  const tick = section(app, 'async function weeklySiteAutoTick() {', '// ===== 周测父任务的状态呈现');
  assert.ok(tick.includes("if (flow.phase !== 'idle' || _weeklySiteCycleBusy || !weeklyParentNow() || document.hidden) return;"));
  assert.ok(tick.includes('const summary = WeeklySiteFlow.summarize(weeklyParentPlan);'));
  assert.ok(tick.includes('if (!summary.ready || summary.pending <= 0) return;'));
  assert.ok(tick.includes('await siteStatusLite();'));
  assert.ok(tick.includes('await weeklyRunSiteWriteback({ auto: true });'));
  assert.ok(tick.includes('if (flow.lastAutoKey === sig) return;'));
  assert.ok(app.includes("name: 'weeklyParentSiteWriteback',"));
  assert.ok(app.includes('when: () => !!weeklyParentNow() && !document.hidden,'));
  assert.ok(app.includes('run: async () => { await weeklySiteAutoTick(); }'));
  const action = section(app, "  if (act.kind === 'weekly-takeover') {", '  // 核对/难卷只是打开本地已收到的卷');
  assert.ok(action.includes('weeklyStartSiteTakeover().catch(() => {});'));
  assert.ok(!action.includes('await weeklyStartSiteTakeover()'), '接管可能等登录很久，主按钮不能阻塞点击');
  assert.ok(action.includes("if (act.kind === 'weekly-writeback' || act.kind === 'weekly-reconcile') {"));
  assert.ok(action.includes('await weeklyRunSiteWriteback();'));
  assert.ok(action.includes("if (act.kind === 'weekly-writing') {"));
  assert.ok(action.includes("if (act.kind === 'weekly-hard') {"));
  assert.ok(!action.includes('wakeWb('), '周测接管/写回/难卷分支不得唤醒 WorkBuddy');
});

test('主进程：写回和对账成功路径回填子会话记录，带账本/站点证明；子会话走请求作用域，不走 saveSession、不切全局当前会话/配置', () => {
  assert.ok(main.includes("const WeeklyResultSync = require('./src/grading/weekly-result-sync.js');"));
  const syncFn = section(main, 'function syncVerifiedWeeklyChildRecords(parentId, rawWeekly, led, at) {', '// 周测账本的写回、回读对账、维护周期共用一把进程内单飞锁');
  assert.ok(syncFn.includes('WeeklyResultSync.syncWeeklyChildRecordsFromLedger({'));
  assert.ok(syncFn.includes('collectWeeklyChildSessionsForWriteback(parentId, rawWeekly)'));
  assert.ok(syncFn.includes('const second = WeeklyResultSync.syncWeeklyChildRecordsFromLedger({ ledger: led, children: [child], parentId, at: stampAt });'));
  assert.ok(syncFn.includes('backupSessionBeforeSave(child);'));
  assert.ok(syncFn.includes('writeJson(sessionPath(child.id), sessionForDisk(child));'));
  assert.ok(!/saveSession\s*\(|CURRENT_FILE|CONFIG_FILE/.test(syncFn), '回填只能写各自子会话文件，不能切当前会话/配置');
  const wb = section(main, 'async function weeklyLedgerWritebackForCurrentSession(payload) {', "ipcMain.handle('weekly-ledger-writeback'");
  assert.ok(wb.includes('const recordSync = syncVerifiedWeeklyChildRecords(s.id, s.config.weekly, led);'));
  assert.ok(wb.includes('return { ...out, snapshot, file, recordSync };'));
  assert.ok(wb.includes("return await withSessionScope(activeChild, () => zhixueReviewRescore({ no: String(item.no), score: item.score }));"), '写回回评必须在该子会话的请求作用域内运行');
  assert.ok(wb.includes("code: 'session-scope-missing'"), '缺少子会话作用域时不得提交');
  assert.ok(!wb.includes('function restore()') && !/writeJson\(\s*(CURRENT_FILE|CONFIG_FILE)/.test(wb), '写回不得切全局当前会话/配置');
  const rc = section(main, 'async function weeklyLedgerReconcileForCurrentSession(payload) {', "ipcMain.handle('weekly-ledger-reconcile'");
  assert.ok(rc.includes('const recordSync = syncVerifiedWeeklyChildRecords(s.id, s.config.weekly, led);'));
  assert.ok(rc.includes('return { ...out, snapshot, file, recordSync };'));
  assert.ok(rc.includes('const inv = await withSessionScope(activeChild, () => readZhixueReviewInventory());'), '回读盘点必须在该子会话的请求作用域内运行');
  assert.ok(rc.includes("code: 'session-scope-missing'"), '缺少子会话作用域时不得回读');
  assert.ok(!rc.includes('function restore()') && !/writeJson\(\s*(CURRENT_FILE|CONFIG_FILE)/.test(rc), '对账不得切全局当前会话/配置');
});
