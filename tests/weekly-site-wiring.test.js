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
  assert.ok(takeover.includes('await weeklyAdvanceSiteToTaskList(st, flow)'), '登录后落到教师首页时应自动进入考试阅卷任务列表');
  assert.ok(takeover.includes("flow.phase = 'connecting'"));
  assert.ok(takeover.includes("flow.phase = 'writing'; flow.error = ''; flow.note = ''; flow.lastResult = null; flow.lastAutoKey = '';"));
  assert.ok(takeover.includes('wsLoggedIn = true;'));
  assert.ok(takeover.includes('await weeklyRunSiteWriteback();'));
  assert.ok(!/finishWorkspaceLogin|workspaceOpenSiteCore|writeConfig\s*\(/.test(run + takeover), '周测流程不得改写父配置或复用旧单题向导');
  const tick = section(app, 'async function weeklySiteAutoTick() {', '// ===== 周测父任务的状态呈现');
  assert.ok(tick.includes("if (flow.phase !== 'idle' || _weeklySiteCycleBusy || !weeklyParentNow() || document.hidden) return;"));
  assert.ok(tick.includes('const summary = WeeklySiteFlow.summarize(weeklyParentPlan);'));
  assert.ok(tick.includes("summary.pending <= 0 && summary.ledgerPending + summary.ledgerWriting + summary.ledgerUnknown <= 0"), '手工定分后账本剩余待写回不能因记录已 rescored 被自动节拍忽略');
  assert.ok(tick.includes('await siteStatusLite();'));
  assert.ok(tick.includes('await weeklyAdvanceSiteToTaskList(st, flow)'), '后台登录探测也要从教师首页自动进入任务列表');
  assert.ok(tick.includes('await weeklyRunSiteWriteback({ auto: true });'));
  assert.ok(tick.includes('if (flow.lastAutoKey === sig) return;'));
  assert.ok(app.includes("name: 'weeklyParentSiteWriteback',"));
  assert.ok(app.includes('when: () => weeklyParentJobsNeeded() && !document.hidden,'));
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
  const syncFn = section(main, 'function syncVerifiedWeeklyChildRecords(parentId, rawWeekly, led, at) {', '// 智学网受控窗口的写回、回读对账、维护周期共用站点单飞锁');
  assert.ok(syncFn.includes('WeeklyResultSync.syncWeeklyChildRecordsFromLedger({'));
  assert.ok(syncFn.includes('collectWeeklyChildSessionsForWriteback(parentId, rawWeekly)'));
  assert.ok(syncFn.includes('const second = WeeklyResultSync.syncWeeklyChildRecordsFromLedger({ ledger: led, children: [child], parentId, at: stampAt });'));
  assert.ok(syncFn.includes('backupSessionBeforeSave(child);'));
  assert.ok(syncFn.includes('writeJson(sessionPath(child.id), sessionForDisk(child));'));
  assert.ok(!/saveSession\s*\(|CURRENT_FILE|CONFIG_FILE/.test(syncFn), '回填只能写各自子会话文件，不能切当前会话/配置');
  const wb = section(main, 'async function weeklyLedgerWritebackForCurrentSession(payload) {', "ipcMain.handle('weekly-ledger-writeback'");
  assert.ok(wb.includes('const finalRecordSync = await syncVerifiedWeeklyChildRecords(s.id, s.config.weekly, led);'));
  assert.ok(wb.includes('return { ...out, snapshot, file, recordSync };'));
  assert.ok(wb.includes("return await withSessionScope(activeChild, () => zhixueReviewRescore({ no: String(item.no), score: item.score }, writebackBatch));"), '写回回评必须在该子会话的请求作用域内运行');
  assert.ok(wb.includes('orderItems: async ({ questionKey, items }) => orderWeeklyReviewWritebackItems(questionKey, items, writebackBatch, readChildren)'), '同题写回必须按网站真实行号排序后交驱动');
  assert.ok(wb.includes('await closeWeeklyReviewBatchPanel(writebackBatch);'), '写回批次结束必须收起回评表');
  const rescore = section(main, 'async function zhixueReviewRescore(payload, runtime) {', '// 智学网「无主旧记录—老师核对」通道');
  assert.ok(rescore.includes('const batch = runtime && runtime.inventory instanceof Map ? runtime : null;'), '回评必须接收同题批次作用域');
  assert.ok(rescore.includes('const cached = batch.inventory.get(questionNo);') && rescore.includes('(Date.now() - cached.at) <= WEEKLY_REVIEW_INVENTORY_TTL_MS'), '同题批次必须复用未过期的盘点行号');
  assert.ok(rescore.includes('const fresh = await inventory(true);'), '在途提交复查必须强制重新盘点');
  assert.ok(rescore.includes('batchKeepOpen = true;') && rescore.includes('if (batch && !batchKeepOpen) await closeWeeklyReviewBatchPanel(batch, questionNo);'), '同题成功后保留面板、失败时必须关闭');
  assert.ok(wb.includes('onProgress: async () => { mergeLiveRecordSync(await syncVerifiedWeeklyChildRecords(s.id, s.config.weekly, led)); }'), '每份确认后立即回填子记录');
  assert.ok(wb.includes('changed: (Number(finalRecordSync.changed) || 0) + liveSync.changed,'), '最终汇总应包含逐份实时同步的份数');
  assert.ok(wb.includes("code: 'session-scope-missing'"), '缺少子会话作用域时不得提交');
  assert.ok(!wb.includes('function restore()') && !/writeJson\(\s*(CURRENT_FILE|CONFIG_FILE)/.test(wb), '写回不得切全局当前会话/配置');
  const rc = section(main, 'async function weeklyLedgerReconcileForCurrentSession(payload) {', "ipcMain.handle('weekly-ledger-reconcile'");
  assert.ok(rc.includes('const recordSync = await syncVerifiedWeeklyChildRecords(s.id, s.config.weekly, led);'));
  assert.ok(rc.includes('return { ...out, snapshot, file, recordSync };'));
  assert.ok(rc.includes('inv = await withSessionScope(activeChild, () => readZhixueReviewInventory({ ensureMs: 10000, inventoryMs: 20000 }));'), '回读盘点必须在该子会话的请求作用域内运行，并带单次超时');
  assert.ok(rc.includes('const inventoryCache = new Map();') && rc.includes('let inv = inventoryCache.get(cacheKey);'), '同一题的 unknown 应共用一次盘点，不能逐条重读');
  assert.ok(rc.includes('timeoutMs: 45000,'), '只读对账必须有总时限，不能占住写回周期');
  assert.ok(rc.includes("code: 'session-scope-missing'"), '缺少子会话作用域时不得回读');
  assert.ok(!rc.includes('function restore()') && !/writeJson\(\s*(CURRENT_FILE|CONFIG_FILE)/.test(rc), '对账不得切全局当前会话/配置');
});

test('智学网盘点会先从任务列表进入阅卷页，不在列表页对每条记录空等切题', () => {
  const inv = section(main, 'async function readZhixueReviewInventory(limits) {', '// 只读回评记录第1页');
  assert.ok(inv.includes("siteAdapterEval('status', null, Math.min(ensureMs, 8000))"));
  assert.ok(inv.includes("if (st && st.taskList === true) {"));
  assert.ok(inv.includes("siteAdapterEval('clickTask', { targetNo: expectedQuestionNo }, Math.min(ensureMs, 30000))"));
  assert.ok(inv.indexOf("siteAdapterEval('clickTask'") < inv.indexOf("siteAdapterEval('ensureQuestion'"), '先进入目标题再走稳定校验');
  assert.ok(inv.includes('const ensureMs = Math.max(1000, Number(limits && limits.ensureMs) || 45000);'));
  assert.ok(inv.includes('const inventoryMs = Math.max(1000, Number(limits && limits.inventoryMs) || 90000);'));
});

test('主进程与站点桥转发逐份进度回调；周测接管复用适配器 goTaskList，不写单题配置', () => {
  const bridge = fs.readFileSync(path.join(ROOT, 'src', 'grading', 'weekly-site-bridge.js'), 'utf8');
  assert.ok(bridge.includes("onProgress: typeof o.onProgress === 'function' ? o.onProgress : undefined"));
  assert.ok(app.includes('async function weeklyAdvanceSiteToTaskList(st, flow) {'));
  const helper = section(app, 'async function weeklyAdvanceSiteToTaskList(st, flow) {', 'async function weeklyRevealSiteForFlow(');
  assert.ok(helper.includes("adapter.id !== 'zhixue'"));
  assert.ok(helper.includes("window.api.siteEval(adapter.code('goTaskList'))"));
  assert.ok(helper.includes('Date.now() - _weeklyLandingTryAt < 2500'));
  assert.ok(!/writeConfig|finishWorkspaceLogin|workspaceOpenSite/.test(helper));
});
