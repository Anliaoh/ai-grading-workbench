'use strict';
// 主进程周测逐题写回 IPC：预检、父子会话归属、切会话/恢复现场、回执三分类入账、不重发 unknown。
// 全部在临时目录 + VM 隔离里跑，假回评不触真实网站，不碰真实会话与配置。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { AsyncLocalStorage } = require('node:async_hooks');
const SRC = path.join(__dirname, '..', '02-旧软件-稳定版');
const main = fs.readFileSync(path.join(SRC, 'main.js'), 'utf8');
const preload = fs.readFileSync(path.join(SRC, 'preload.js'), 'utf8');
const WeeklyMode = require(path.join(SRC, 'src', 'grading', 'weekly-mode.js'));
const WeeklyLedger = require(path.join(SRC, 'src', 'grading', 'weekly-ledger.js'));
const OfflinePaths = require(path.join(SRC, 'src', 'grading', 'offline-paths.js'));
const Bridge = require(path.join(SRC, 'src', 'grading', 'weekly-site-bridge.js'));
const SiteReviewIdentity = require(path.join(SRC, 'src', 'site-review-identity.js'));
const WeeklySiteCycle = require(path.join(SRC, 'src', 'grading', 'weekly-site-cycle.js'));
const WeeklyResultSync = require(path.join(SRC, 'src', 'grading', 'weekly-result-sync.js'));
const WeeklyReviewQueue = require(path.join(SRC, 'src', 'grading', 'weekly-review-queue.js'));

const RAW = { enabled: true, questions: [
  { no: '17', title: '17题', totalPapers: 4, keepTail: 1, fullScore: 20, rubric: '17标准' },
  { no: '18', title: '18题', totalPapers: 3, keepTail: 1, fullScore: 10, rubric: '18标准' }
] };

function slice() {
  const start = main.indexOf('// 周测父任务的账本只从 sessions/<parentId>/weekly/ledger.json 读');
  const end = main.indexOf("ipcMain.handle('session-image'", start);
  assert.ok(start > 0 && end > start, 'main.js 应包含周测账本处理块');
  return main.slice(start, end);
}

function harness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-wb-ipc-'));
  const sessionsDir = path.join(dir, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  const currentFile = path.join(dir, 'current-session.json');
  const configFile = path.join(dir, 'config.json');
  const handlers = {};
  const calls = [];
  const state = {
    winOpen: true, adapter: { id: 'zhixue' }, rescore: async (p) => { calls.push(p); return { handled: false }; },
    inventory: async () => ({ ok: false, code: 'review-inventory-failed', error: '测试未注入盘点' }),
    inventoryCalls: []
  };
  let cur = null;
  const requestScope = new AsyncLocalStorage();
  const activeSession = () => {
    const scoped = requestScope.getStore();
    return scoped && scoped.session ? scoped.session : cur;
  };
  const readConfigFor = (session) => {
    if (session && session.config && typeof session.config === 'object') return JSON.parse(JSON.stringify(session.config));
    try { return JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch (e) { return {}; }
  };

  const parent = { id: 'P1', config: { weekly: RAW, siteUrl: 'https://www.zhixue.com/' }, records: [] };
  const cfg17 = WeeklyMode.childConfigForQuestion(parent.config, RAW.questions[0], 'P1');
  const cfg18 = WeeklyMode.childConfigForQuestion(parent.config, RAW.questions[1], 'P1');
  assert.equal(cfg17.ok, true);
  assert.equal(cfg18.ok, true);
  // 真实落盘形态：weeklyParent 只在 config 里，没有顶层 weeklyParent。
  const child17 = { id: 'c17', config: cfg17.config, records: [
    { no: '17-01', paperKey: '17', offlineState: 'graded', offlineScore: 18 },
    { no: '17-02', paperKey: '17', offlineState: 'graded', offlineScore: 15 }
  ] };
  const child18 = { id: 'c18', config: cfg18.config, records: [
    { no: '18-01', paperKey: '18', offlineState: 'graded', offlineScore: 7 }
  ] };
  // 另一个父任务的周测子会话，带着相同的卷号 17-01：绝不能被当前父任务写回。
  const foreignCfg = WeeklyMode.childConfigForQuestion(parent.config, RAW.questions[0], 'P2');
  assert.equal(foreignCfg.ok, true);
  const foreign = { id: 'x17', config: foreignCfg.config, records: [
    { no: '17-01', paperKey: '17', offlineState: 'graded', offlineScore: 18 }
  ] };
  for (const s of [parent, child17, child18, foreign]) fs.writeFileSync(path.join(sessionsDir, s.id + '.json'), JSON.stringify(s), 'utf8');
  fs.writeFileSync(currentFile, JSON.stringify({ id: 'P1' }), 'utf8');
  fs.writeFileSync(configFile, JSON.stringify(parent.config), 'utf8');

  const ctx = {
    ipcMain: { handle: (name, fn) => { handlers[name] = fn; } },
    _weeklyPlanSessionCache: new Map(),
    weeklyLedgerForParent: (parent, rawWeekly, file) => WeeklyLedger.createWeeklyLedger({
      raw: rawWeekly || (parent && parent.config && parent.config.weekly) || {},
      file, parentId: String((parent && parent.id) || ''), owner: 'test-owner'
    }),
    fs, path, console, WeeklyMode, WeeklyLedger, WeeklyReviewQueue, WeeklySiteBridge: Bridge, WeeklySiteCycle, WeeklyResultSync,
    sessionForDisk: (s) => JSON.parse(JSON.stringify(s)),
    backupSessionBeforeSave: () => {},
    SESSIONS_DIR: sessionsDir,
    CURRENT_FILE: currentFile, CONFIG_FILE: configFile,
    currentSession: () => activeSession(),
    withSessionScope: (session, fn) => requestScope.run({ session }, fn),
    offlinePaths: (s) => OfflinePaths.resolveOfflinePaths(s, { userDir: dir, sessionsDir }),
    readJson: (file, dflt) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return dflt; } },
    writeJson: (file, obj) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(obj), 'utf8'); },
    readConfig: () => readConfigFor(requestScope.getStore() && requestScope.getStore().session),
    normalizeConfig: (c) => ({ ...(c || {}) }),
    sessionPath: (id) => path.join(sessionsDir, String(id) + '.json'),
    backfillWeeklyIdentity: () => {},
    gradingWin: { isDestroyed: () => !state.winOpen },
    gradingSiteAdapter: () => state.adapter,
    zhixueReviewRescore: async (payload) => await state.rescore(payload),
    SiteReviewIdentity,
    readZhixueReviewInventory: async () => {
      const scopedSession = requestScope.getStore() && requestScope.getStore().session;
      const active = scopedSession || cur;
      let globalId = null;
      try { globalId = JSON.parse(fs.readFileSync(currentFile, 'utf8')).id; } catch (e) {}
      let globalConfig = null;
      try { globalConfig = JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch (e) {}
      state.inventoryCalls.push({ id: active && active.id, config: readConfigFor(active), globalId, globalConfig });
      return await state.inventory();
    }
  };
  vm.runInNewContext(slice(), ctx, { filename: 'main-weekly-ledger-slice.js' });

  return {
    dir, sessionsDir, currentFile, configFile, handlers, calls, state, parent, child17, child18, foreign,
    setCurrent: (s) => { cur = s; },
    activeSession,
    activeSessionId: () => { const active = activeSession(); return active && active.id; },
    saveSession: (s) => { fs.writeFileSync(path.join(sessionsDir, String(s.id) + '.json'), JSON.stringify(s), 'utf8'); },
    currentId: () => JSON.parse(fs.readFileSync(currentFile, 'utf8')).id,
    configFileJson: () => JSON.parse(fs.readFileSync(configFile, 'utf8')),
    ledgerFile: path.join(sessionsDir, 'P1', 'weekly', 'ledger.json'),
    readLedger: () => WeeklyLedger.createWeeklyLedger({ raw: RAW, file: path.join(sessionsDir, 'P1', 'weekly', 'ledger.json'), parentId: 'P1' }),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true })
  };
}

test('静态接线：main 引入桥并注册 weekly-ledger-writeback，preload 暴露 API，周测预检已接通', () => {
  assert.match(main, /const WeeklySiteBridge = require\('\.\/src\/grading\/weekly-site-bridge\.js'\);/);
  assert.match(main, /const WeeklySiteCycle = require\('\.\/src\/grading\/weekly-site-cycle\.js'\);/);
  assert.match(main, /async function weeklyLedgerExclusive\(fn\) \{/);
  assert.match(main, /async function weeklyLedgerWritebackForCurrentSession\(payload\) \{/);
  assert.match(main, /ipcMain\.handle\('weekly-ledger-writeback', \(e, payload\) => weeklyLedgerExclusive\(\(\) => weeklyLedgerWritebackForCurrentSession\(payload\)\)\);/);
  assert.match(preload, /weeklyLedgerWriteback:\s*\(payload\)\s*=>\s*ipcRenderer\.invoke\('weekly-ledger-writeback', payload\)/);
  const planBlock = main.slice(main.indexOf("ipcMain.handle('weekly-plan'"), main.indexOf("ipcMain.handle('weekly-ledger'"));
  assert.ok(planBlock.includes('ready: true'));
  assert.ok(planBlock.includes('ledger,'));
});

test('预检：无会话/非周测父任务/父任务不符/无账本/窗口未开/站点不支持都在动网站前被拒，不开账本文件', async (t) => {
  const h = harness();
  t.after(h.cleanup);
  h.setCurrent(null);
  let r = await h.handlers['weekly-ledger-writeback'](null, {});
  assert.equal(r.ok, false);
  assert.equal(r.code, 'no-session');

  h.setCurrent(h.child17);
  r = await h.handlers['weekly-ledger-writeback'](null, {});
  assert.equal(r.ok, false);
  assert.equal(r.code, 'not-weekly-parent');
  assert.equal(fs.existsSync(h.ledgerFile), false);

  h.setCurrent(h.parent);
  r = await h.handlers['weekly-ledger-writeback'](null, { parentId: 'OTHER' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'parent-mismatch');

  r = await h.handlers['weekly-ledger-writeback'](null, {});
  assert.equal(r.ok, false);
  assert.equal(r.code, 'ledger-not-found');
  assert.equal(fs.existsSync(h.ledgerFile), false);

  const synced = h.handlers['weekly-ledger-sync'](null, {});
  assert.equal(synced.ok, true);
  assert.equal(fs.existsSync(h.ledgerFile), true);
  assert.equal(h.calls.length, 0);
  assert.equal(h.currentId(), 'P1');

  h.state.winOpen = false;
  r = await h.handlers['weekly-ledger-writeback'](null, {});
  assert.equal(r.ok, false);
  assert.equal(r.code, 'site-window-closed');
  h.state.winOpen = true;

  h.state.adapter = { id: 'yuejuan' };
  r = await h.handlers['weekly-ledger-writeback'](null, {});
  assert.equal(r.ok, false);
  assert.equal(r.code, 'weekly-site-unsupported');
  h.state.adapter = { id: 'zhixue' };

  assert.equal(h.calls.length, 0);
  const led = h.readLedger();
  assert.equal(led.status('17', '17-01').entry.status, 'pending');
  assert.equal(led.status('17', '17-01').entry.attempt, 0);
  assert.equal(led.status('18', '18-01').entry.attempt, 0);
  // 写回通道存在且周测运行时已接入：预检返回 ready:true
  const plan = h.handlers['weekly-plan'](null, {});
  assert.equal(plan.ready, true);
  assert.equal(plan.reason, undefined);
});

test('成功路径：只切到本父任务的真实子会话逐题写回、带回读证据入账、写完恢复父任务现场、重同步不重排', async (t) => {
  const h = harness();
  t.after(h.cleanup);
  h.setCurrent(h.parent);
  assert.equal(h.handlers['weekly-ledger-sync'](null, {}).ok, true);
  const seen = [];
  h.state.rescore = async (p) => {
    const active = h.activeSession();
    const cfg = active.config || {};
    const globalCfg = h.configFileJson();
    seen.push({
      no: p.no, score: p.score, current: h.activeSessionId(), selectedTaskNo: cfg.selectedTaskNo,
      weeklyEnabled: !!(cfg.weekly && cfg.weekly.enabled),
      globalCurrent: h.currentId(), globalSelectedTaskNo: globalCfg.selectedTaskNo,
      globalWeeklyEnabled: !!(globalCfg.weekly && globalCfg.weekly.enabled)
    });
    const row = p.no === '17-01' ? 11 : (p.no === '17-02' ? 12 : 13);
    return { handled: true, ok: true, reviewed: true, verifiedScore: p.score, row, verifiedBy: 'bound-identity-confirm-readback' };
  };
  const r = await h.handlers['weekly-ledger-writeback'](null, { parentId: 'P1' });
  assert.equal(r.ok, true);
  assert.equal(r.written.length, 3);
  assert.equal(r.unknown.length, 0);
  assert.equal(r.retryable.length, 0);
  assert.equal(r.blocked.length, 0);
  assert.equal(r.file, h.ledgerFile);
  assert.deepEqual(seen.map(x => x.no), ['17-01', '17-02', '18-01']);
  assert.deepEqual(seen.map(x => x.score), [18, 15, 7]);
  assert.deepEqual(seen.map(x => x.current), ['c17', 'c17', 'c18']);
  assert.deepEqual(seen.map(x => x.selectedTaskNo), ['17', '17', '18']);
  assert.ok(seen.every(x => x.weeklyEnabled === false));
  // 写回全程不切全局当前会话/配置：并发读 CURRENT_FILE / CONFIG_FILE 的 IPC 始终只看到父任务。
  assert.ok(seen.every(x => x.globalCurrent === 'P1' && x.globalSelectedTaskNo === undefined && x.globalWeeklyEnabled === true));
  // 网站回执入账后同步回子会话：原 graded 待写回→rescored 已写回，并标明来自账本回执。
  assert.equal(r.recordSync.ok, true);
  assert.equal(r.recordSync.changed, 3);
  assert.deepEqual(Array.from(r.recordSync.changedChildren), ['c17', 'c18']);
  const saved17 = JSON.parse(fs.readFileSync(path.join(h.sessionsDir, 'c17.json'), 'utf8'));
  const saved18 = JSON.parse(fs.readFileSync(path.join(h.sessionsDir, 'c18.json'), 'utf8'));
  assert.deepEqual(saved17.records.map(x => x.offlineState), ['rescored', 'rescored']);
  assert.deepEqual(saved17.records.map(x => x.offlineProof.kind), ['writeback', 'writeback']);
  assert.ok(saved17.records.every(x => x.weeklyResultSync.source === 'weekly-ledger' && x.weeklyResultSync.proofKind === 'weekly-site-writeback'));
  assert.equal(saved18.records[0].offlineState, 'rescored');
  assert.equal(JSON.parse(fs.readFileSync(path.join(h.sessionsDir, 'x17.json'), 'utf8')).records[0].offlineState, 'graded');

  // 写完后现场恢复：当前会话回到父任务、配置文件回到父任务配置
  assert.equal(h.currentId(), 'P1');
  const cfgAfter = h.configFileJson();
  assert.equal(cfgAfter.selectedTaskNo, undefined);
  assert.equal(cfgAfter.weekly && cfgAfter.weekly.enabled, true);
  assert.equal(r.snapshot.lanes[0].written, 2);
  assert.equal(r.snapshot.lanes[0].pending, 0);
  assert.equal(r.snapshot.lanes[0].unknown, 0);
  assert.equal(r.snapshot.lanes[1].written, 1);

  const led = h.readLedger();
  const st = led.status('17', '17-01');
  assert.equal(st.entry.status, 'written');
  assert.equal(st.entry.proof.kind, 'weekly-site-writeback');
  assert.equal(st.entry.proof.verifiedBy, 'bound-identity-confirm-readback');
  assert.equal(st.entry.proof.verifiedScore, 18);
  assert.equal(st.entry.proof.row, 11);
  assert.equal(led.status('18', '18-01').entry.proof.verifiedScore, 7);
  assert.equal(led.status('18', '18-01').entry.proof.row, 13);

  // 子会话文件没有被主进程写坏；别的父任务的子会话 x17 从未被触碰
  assert.equal(h.currentId(), 'P1');
  assert.equal(JSON.parse(fs.readFileSync(path.join(h.sessionsDir, 'x17.json'), 'utf8')).records[0].offlineScore, 18);

  // 再次同步：已写回的 graded 结果只算 duplicate，不会重新排回 pending
  const again = h.handlers['weekly-ledger-sync'](null, {});
  assert.equal(again.ok, true);
  assert.equal(again.snapshot.lanes[0].pending, 0);
  assert.equal(again.snapshot.lanes[0].written, 2);
  assert.equal(again.snapshot.lanes[1].written, 1);
});

test('混合回执：提交前拒绝回 pending；提交后不明与回读分不符转 unknown 且不重发；下一次只重试 pending', async (t) => {
  const h = harness();
  t.after(h.cleanup);
  h.setCurrent(h.parent);
  assert.equal(h.handlers['weekly-ledger-sync'](null, {}).ok, true);
  const seen = [];
  h.state.rescore = async (p) => {
    seen.push(p.no);
    if (p.no === '17-01') return { handled: true, ok: false, code: 'record-not-found', error: '找不到要回写的本地答卷，未改动网站分数' };
    if (p.no === '17-02') return { handled: true, ok: false, code: 'review-submit-unconfirmed', effect: 'unknown', error: '智学网回评提交没有确认成功：回读超时' };
    return { handled: true, ok: true, reviewed: true, verifiedScore: 9, row: 13, verifiedBy: 'bound-identity-confirm-readback' };
  };
  const r = await h.handlers['weekly-ledger-writeback'](null, {});
  assert.equal(r.ok, true);
  assert.deepEqual(seen, ['17-01', '17-02', '18-01']);
  assert.equal(r.written.length, 0);
  assert.equal(r.retryable.length, 1);
  assert.equal(r.retryable[0].questionKey, '17');
  assert.equal(r.retryable[0].no, '17-01');
  assert.equal(r.unknown.length, 2);
  assert.deepEqual(r.unknown.map(x => x.no).sort(), ['17-02', '18-01']);
  assert.equal(r.snapshot.lanes[0].pending, 1);
  assert.equal(r.snapshot.lanes[0].unknown, 1);
  assert.equal(r.snapshot.lanes[0].writing, 0);
  assert.equal(r.snapshot.lanes[1].unknown, 1);
  assert.equal(h.currentId(), 'P1');

  const led = h.readLedger();
  const retry = led.status('17', '17-01');
  assert.equal(retry.entry.status, 'pending');
  assert.equal(retry.entry.attempt, 1);
  assert.ok(retry.entry.reason.includes('未改动网站分数'));
  assert.equal(retry.entry.proof, null);
  const unk1 = led.status('17', '17-02');
  assert.equal(unk1.entry.status, 'unknown');
  assert.equal(unk1.entry.attempt, 1);
  assert.ok(unk1.entry.reason.includes('没有确认成功'));
  assert.equal(unk1.entry.proof, null);
  const unk2 = led.status('18', '18-01');
  assert.equal(unk2.entry.status, 'unknown');
  assert.equal(unk2.entry.attempt, 1);
  assert.ok(unk2.entry.reason.includes('回读分数与待写回目标分不一致'));
  assert.equal(unk2.entry.proof, null);

  // 第二次：只允许重试 pending 的 17-01；两条 unknown 绝不自动重发
  seen.length = 0;
  h.state.rescore = async (p) => {
    seen.push(p.no);
    return { handled: true, ok: true, skipped: true, verifiedScore: 18, row: 11, verifiedBy: 'bound-identity-stable' };
  };
  const r2 = await h.handlers['weekly-ledger-writeback'](null, {});
  assert.equal(r2.ok, true);
  assert.deepEqual(seen, ['17-01']);
  assert.equal(r2.written.length, 1);
  assert.equal(r2.written[0].questionKey, '17');
  assert.equal(r2.written[0].no, '17-01');
  assert.equal(r2.unknown.length, 0);
  assert.equal(r2.retryable.length, 0);
  assert.equal(h.currentId(), 'P1');
  const led2 = h.readLedger();
  const done = led2.status('17', '17-01');
  assert.equal(done.entry.status, 'written');
  assert.equal(done.entry.proof.kind, 'weekly-site-writeback');
  assert.equal(done.entry.proof.verifiedBy, 'bound-identity-stable');
  assert.equal(done.entry.proof.verifiedScore, 18);
  assert.equal(done.entry.proof.skipped, true);
  assert.equal(led2.status('17', '17-02').entry.status, 'unknown');
  assert.equal(led2.status('17', '17-02').entry.attempt, 1);
  assert.equal(led2.status('18', '18-01').entry.status, 'unknown');
  assert.equal(led2.status('18', '18-01').entry.attempt, 1);
  assert.equal(r2.snapshot.lanes[0].written, 1);
  assert.equal(r2.snapshot.lanes[0].unknown, 1);
  assert.equal(r2.snapshot.lanes[1].unknown, 1);
});

test('questionKeys 只处理指定题：另一题的 pending 不被切会话、不被写回', async (t) => {
  const h = harness();
  t.after(h.cleanup);
  h.setCurrent(h.parent);
  assert.equal(h.handlers['weekly-ledger-sync'](null, {}).ok, true);
  const seen = [];
  h.state.rescore = async (p) => {
    seen.push({ no: p.no, current: h.activeSessionId(), globalCurrent: h.currentId() });
    return { handled: true, ok: true, verifiedScore: p.score, row: 13, verifiedBy: 'bound-identity-confirm-readback' };
  };
  const r = await h.handlers['weekly-ledger-writeback'](null, { questionKeys: ['18'] });
  assert.equal(r.ok, true);
  assert.equal(r.written.length, 1);
  assert.equal(r.written[0].questionKey, '18');
  assert.deepEqual(seen.map(x => x.no), ['18-01']);
  assert.equal(seen[0].current, 'c18');
  assert.equal(seen[0].globalCurrent, 'P1');
  assert.equal(r.snapshot.lanes[0].pending, 2);
  assert.equal(r.snapshot.lanes[1].written, 1);
  const led = h.readLedger();
  assert.equal(led.status('17', '17-01').entry.attempt, 0);
  assert.equal(led.status('17', '17-02').entry.attempt, 0);
  assert.equal(h.currentId(), 'P1');
});

test('静态接线：main 注册 weekly-ledger-reconcile，preload 暴露 weeklyLedgerReconcile，对账块不调用任何会提交分数的通道', () => {
  assert.match(main, /async function weeklyLedgerReconcileForCurrentSession\(payload\) \{/);
  assert.match(main, /ipcMain\.handle\('weekly-ledger-reconcile', \(e, payload\) => weeklyLedgerExclusive\(\(\) => weeklyLedgerReconcileForCurrentSession\(payload\)\)\);/);
  assert.match(preload, /weeklyLedgerReconcile:\s*\(payload\)\s*=>\s*ipcRenderer\.invoke\('weekly-ledger-reconcile', payload\)/);
  const bridgeSrc = fs.readFileSync(path.join(SRC, 'src', 'grading', 'weekly-site-bridge.js'), 'utf8');
  const fn = bridgeSrc.slice(bridgeSrc.indexOf('async function reconcileWeeklySiteUnknown'), bridgeSrc.indexOf('// 周测逐题写回入口'));
  assert.ok(fn.length > 0, 'weekly-site-bridge.js 应包含 reconcileWeeklySiteUnknown 实现');
  assert.ok(!/\brescore\s*\(/.test(fn), '对账桥不得调用会提交分数的 rescore');
  const block = main.slice(main.indexOf('async function weeklyLedgerReconcileForCurrentSession'), main.indexOf("ipcMain.handle('session-image'"));
  assert.ok(block.length > 0);
  assert.ok(!block.includes('zhixueReviewRescore') && !block.includes('submitScoreToSite'), '对账 handler 不得调用提交通道');
  assert.ok(block.includes('readZhixueReviewInventory'), '对账 handler 应只读阅卷记录表');
  assert.ok(block.includes("String(rec.offlineState || '') === 'graded' && !rec.writebackManualReview"), '只有普通 AI 已判且无人工标记的卷才允许旧分重排');
  assert.ok(block.includes('requeueOnMismatch: aiOnly'), '重排标记必须由主进程按记录状态显式给出');
  const plan = main.slice(main.indexOf("ipcMain.handle('weekly-plan'"), main.indexOf("ipcMain.handle('weekly-ledger'"));
  assert.ok(plan.includes('ready: true'));
});

test('只读对账 IPC：unknown 凭绑定身份回读同分→written；网站无此身份→保持 unknown；全程不调回评提交、切子会话后恢复父任务', async (t) => {
  const h = harness();
  t.after(h.cleanup);
  h.setCurrent(h.parent);
  assert.equal(h.handlers['weekly-ledger-sync'](null, {}).ok, true);
  // 给两份子会话记录加上网站绑定身份并落盘（真实形态来自站点行绑定）
  h.child17.records[0].siteIdentity = { id: 'row-17-01', userCode: 'S001' };
  h.child18.records[0].siteIdentity = { id: 'row-18-01', userCode: 'S002' };
  h.saveSession(h.child17);
  h.saveSession(h.child18);
  // 把 17-01、18-01 置为 unknown（模拟上次写回提交后未读到确认）
  const led0 = h.readLedger();
  for (const [key, no] of [['17', '17-01'], ['18', '18-01']]) {
    const b = led0.beginWriteback(key, no);
    assert.equal(b.ok, true);
    assert.equal(led0.markUnknown(key, no, b.token, 'review-submit-unconfirmed').ok, true);
  }
  h.state.inventory = async () => {
    const id = h.activeSessionId();
    if (id === 'c17') return { ok: true, totalCount: 1, rows: [{ id: 'row-17-01', userCode: 'S001', score: 18, rowNo: 4 }] };
    return { ok: true, totalCount: 2, rows: [{ id: 'row-17-01', userCode: 'S001', score: 18, rowNo: 4 }, { id: 'row-XX', userCode: 'S999', score: 10, rowNo: 9 }] };
  };
  const r = await h.handlers['weekly-ledger-reconcile'](null, { parentId: 'P1' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.written.map(x => x.no), ['17-01']);
  assert.equal(r.written[0].score, 18);
  assert.equal(r.retried.length, 0);
  assert.equal(r.held.length, 1);
  assert.equal(r.held[0].no, '18-01');
  assert.equal(r.held[0].code, 'identity-not-found');
  const led = h.readLedger();
  const w = led.status('17', '17-01').entry;
  assert.equal(w.status, 'written');
  assert.equal(w.proof.kind, 'readback');
  assert.equal(w.proof.present, true);
  assert.equal(w.proof.score, 18);
  assert.equal(w.proof.note, 'zhixue-review-inventory');
  const u = led.status('18', '18-01').entry;
  assert.equal(u.status, 'unknown');
  assert.equal(u.attempt, 1);
  assert.equal(led.status('17', '17-02').entry.status, 'pending');
  assert.equal(led.status('17', '17-02').entry.attempt, 0);
  // 每次回读都发生在正确的子会话上下文里，看完恢复父任务现场
  assert.deepEqual(h.state.inventoryCalls.map(x => x.id), ['c17', 'c18']);
  assert.equal(h.state.inventoryCalls[0].config.selectedTaskNo, '17');
  assert.equal(h.state.inventoryCalls[1].config.selectedTaskNo, '18');
  assert.ok(h.state.inventoryCalls.every(x => x.globalId === 'P1' && x.globalConfig && x.globalConfig.weekly && x.globalConfig.weekly.enabled === true && x.globalConfig.selectedTaskNo === undefined), '回读全程全局当前会话/配置保持父任务不被切换');
  assert.equal(h.currentId(), 'P1');
  assert.equal(h.configFileJson().weekly.enabled, true);
  // 全程没有走会提交分数的回评通道
  assert.equal(h.calls.length, 0);
  // 再对账一次：已 written 的 17-01 不再回读，只复查仍 unknown 的 18-01
  h.state.inventoryCalls.length = 0;
  const again = await h.handlers['weekly-ledger-reconcile'](null, { parentId: 'P1' });
  assert.equal(again.ok, true);
  assert.equal(again.written.length, 0);
  assert.equal(again.held.length, 1);
  assert.deepEqual(h.state.inventoryCalls.map(x => x.id), ['c18']);
  assert.equal(h.currentId(), 'P1');
  assert.equal(h.calls.length, 0);
  // 对账之后写回：17-01 已结账不再重发；18-01 仍 unknown 不允许重排；只有本就 pending 的 17-02 被写回
  h.state.rescore = async (p) => { h.calls.push(p); return { handled: true, ok: true, verifiedScore: p.score, row: 12, verifiedBy: 'bound-identity-confirm-readback' }; };
  const wb = await h.handlers['weekly-ledger-writeback'](null, { parentId: 'P1' });
  assert.equal(wb.ok, true, JSON.stringify(wb));
  assert.deepEqual(wb.written.map(x => x.no), ['17-02']);
  assert.deepEqual(h.calls.map(p => p.no), ['17-02']);
  const after = h.readLedger();
  assert.equal(after.status('17', '17-01').entry.status, 'written');
  assert.equal(after.status('18', '18-01').entry.status, 'unknown');
  assert.equal(after.status('18', '18-01').entry.attempt, 1);
  assert.equal(after.status('17', '17-02').entry.status, 'written');
  assert.equal(h.currentId(), 'P1');
});

test('只读对账 IPC 预检：无会话/非周测父任务/父任务不符/无账本/窗口未开/站点不支持都拒绝且不读网站；无绑定身份保持 unknown', async (t) => {
  const h = harness();
  t.after(h.cleanup);
  h.setCurrent(null);
  assert.equal((await h.handlers['weekly-ledger-reconcile'](null, {})).code, 'no-session');
  h.setCurrent(h.child17);
  assert.equal((await h.handlers['weekly-ledger-reconcile'](null, {})).code, 'not-weekly-parent');
  h.setCurrent(h.parent);
  assert.equal((await h.handlers['weekly-ledger-reconcile'](null, { parentId: 'OTHER' })).code, 'parent-mismatch');
  assert.equal((await h.handlers['weekly-ledger-reconcile'](null, {})).code, 'ledger-not-found');
  assert.equal(fs.existsSync(h.ledgerFile), false);
  assert.equal(h.handlers['weekly-ledger-sync'](null, {}).ok, true);
  h.state.winOpen = false;
  assert.equal((await h.handlers['weekly-ledger-reconcile'](null, {})).code, 'site-window-closed');
  h.state.winOpen = true;
  h.state.adapter = { id: 'yuejuan' };
  assert.equal((await h.handlers['weekly-ledger-reconcile'](null, {})).code, 'weekly-site-unsupported');
  h.state.adapter = { id: 'zhixue' };
  assert.equal(h.state.inventoryCalls.length, 0);
  assert.equal(h.calls.length, 0);
  // 全 pending 没有 unknown 时不对账、不切会话
  const h2 = harness();
  t.after(h2.cleanup);
  h2.setCurrent(h2.parent);
  h2.handlers['weekly-ledger-sync'](null, {});
  const none = await h2.handlers['weekly-ledger-reconcile'](null, {});
  assert.equal(none.ok, true);
  assert.equal(none.written.length + none.retried.length + none.held.length, 0);
  assert.equal(h2.state.inventoryCalls.length, 0);
  assert.equal(h2.currentId(), 'P1');
  // 有 unknown 但记录的网站身份未绑定：保持 unknown，不读盘点
  const led = h2.readLedger();
  const b = led.beginWriteback('17', '17-01');
  assert.equal(b.ok, true);
  assert.equal(led.markUnknown('17', '17-01', b.token, 'unconfirmed').ok, true);
  const r = await h2.handlers['weekly-ledger-reconcile'](null, {});
  assert.equal(r.ok, true);
  assert.equal(r.held.length, 1);
  assert.equal(r.held[0].code, 'site-review-identity-unbound');
  assert.equal(h2.state.inventoryCalls.length, 0);
  assert.equal(h2.currentId(), 'P1');
  assert.equal(h2.readLedger().status('17', '17-01').entry.status, 'unknown');
});

test('静态接线：main 注册 weekly-ledger-cycle 并走单飞锁，preload 暴露 weeklyLedgerCycle，周期块自身不直接碰回评/盘点', () => {
  assert.match(main, /async function weeklyLedgerCycleForCurrentSession\(payload\) \{/);
  assert.match(main, /ipcMain\.handle\('weekly-ledger-cycle', \(e, payload\) => weeklyLedgerExclusive\(\(\) => weeklyLedgerCycleForCurrentSession\(payload\)\)\);/);
  assert.match(preload, /weeklyLedgerCycle:\s*\(payload\)\s*=>\s*ipcRenderer\.invoke\('weekly-ledger-cycle', payload\)/);
  const block = main.slice(main.indexOf('async function weeklyLedgerCycleForCurrentSession'), main.indexOf("ipcMain.handle('session-image'"));
  assert.ok(block.length > 0);
  assert.ok(block.includes('WeeklySiteCycle.runWeeklySiteCycle'), '周期块应调用纯编排模块');
  assert.ok(!block.includes('zhixueReviewRescore') && !block.includes('submitScoreToSite') && !block.includes('readZhixueReviewInventory'), '周期块只负责编排，不得自己碰回评或盘点');
});

test('维护周期 IPC：先只读对账把 unknown 入账为 written，再只写回 pending；unknown 不会被重发，结束后现场恢复父任务', async (t) => {
  const h = harness();
  t.after(h.cleanup);
  h.setCurrent(h.parent);
  assert.equal(h.handlers['weekly-ledger-sync'](null, {}).ok, true);
  h.child17.records[0].siteIdentity = { id: 'row-17-01', userCode: 'S001' };
  h.child17.records[1].siteIdentity = { id: 'row-17-02', userCode: 'S001' };
  h.child18.records[0].siteIdentity = { id: 'row-18-01', userCode: 'S002' };
  h.saveSession(h.child17);
  h.saveSession(h.child18);
  const led0 = h.readLedger();
  const b = led0.beginWriteback('17', '17-01');
  assert.equal(b.ok, true);
  assert.equal(led0.markUnknown('17', '17-01', b.token, 'review-submit-unconfirmed').ok, true);
  const timeline = [];
  h.state.inventory = async () => {
    timeline.push('inventory:' + h.activeSessionId());
    return { ok: true, totalCount: 1, rows: [{ id: 'row-17-01', userCode: 'S001', score: 18, rowNo: 4 }] };
  };
  const rescored = [];
  h.state.rescore = async (p) => {
    timeline.push('rescore:' + p.no);
    rescored.push(p.no);
    return { handled: true, ok: true, reviewed: true, verifiedScore: p.score, row: p.no === '17-02' ? 12 : 13, verifiedBy: 'bound-identity-confirm-readback' };
  };
  const r = await h.handlers['weekly-ledger-cycle'](null, { parentId: 'P1' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.reconcile.ok, true);
  assert.equal(r.writeback.ok, true);
  assert.deepEqual(rescored, ['17-02', '18-01']);
  assert.equal(timeline[0], 'inventory:c17');
  const lastInventory = timeline.map((x, i) => [x, i]).filter(x => x[0].startsWith('inventory:')).map(x => x[1]).pop();
  const firstRescore = timeline.findIndex(x => x.startsWith('rescore:'));
  assert.ok(lastInventory < firstRescore, '必须先做完只读对账回读再开始写回: ' + JSON.stringify(timeline));
  assert.equal(r.reconcile.written.length, 1);
  assert.equal(r.reconcile.written[0].no, '17-01');
  assert.equal(r.reconcile.held.length, 0);
  assert.equal(r.writeback.written.length, 2);
  assert.equal(r.writeback.unknown.length, 0);
  assert.equal(r.snapshot.lanes[0].written, 2);
  assert.equal(r.snapshot.lanes[0].pending, 0);
  assert.equal(r.snapshot.lanes[0].unknown, 0);
  assert.equal(r.snapshot.lanes[1].written, 1);
  const led = h.readLedger();
  assert.equal(led.status('17', '17-01').entry.status, 'written');
  assert.equal(led.status('17', '17-01').entry.proof.kind, 'readback');
  assert.equal(led.status('17', '17-01').entry.proof.score, 18);
  assert.equal(led.status('17', '17-01').entry.attempt, 1, 'unknown 已被对账入账，写回步骤不应再碰它');
  assert.equal(led.status('17', '17-02').entry.proof.kind, 'weekly-site-writeback');
  assert.equal(led.status('17', '17-02').entry.proof.verifiedScore, 15);
  assert.equal(led.status('18', '18-01').entry.proof.verifiedScore, 7);
  assert.equal(h.currentId(), 'P1');
  assert.equal(rescored.length, 2);
  const cfgAfter = h.configFileJson();
  assert.equal(cfgAfter.weekly && cfgAfter.weekly.enabled, true);
  // 再跑一轮维护周期：无 unknown 无 pending，不读盘点、不调回评、结果为空
  const again = await h.handlers['weekly-ledger-cycle'](null, {});
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(rescored.length, 2);
  assert.equal(again.reconcile.written.length + again.reconcile.retried.length + again.reconcile.held.length, 0);
  assert.equal(again.writeback.written.length + again.writeback.unknown.length + again.writeback.retryable.length + again.writeback.blocked.length, 0);
  assert.equal(h.currentId(), 'P1');
});

test('单飞互斥：周期运行中再发周期/写回/对账 IPC 都返回 weekly-ledger-busy 且不产生动作；只读查询可用，周期结束后锁释放', async (t) => {
  const h = harness();
  t.after(h.cleanup);
  h.setCurrent(h.parent);
  assert.equal(h.handlers['weekly-ledger-sync'](null, {}).ok, true);
  let release = null;
  let enteredResolve = null;
  const gate = new Promise(res => { release = res; });
  const entered = new Promise(res => { enteredResolve = res; });
  let waits = 0;
  let activeAtWait = null;
  h.state.rescore = async (p) => {
    waits++;
    if (waits === 1) activeAtWait = h.activeSessionId();
    if (enteredResolve) { enteredResolve(); enteredResolve = null; }
    await gate;
    return { handled: true, ok: true, reviewed: true, verifiedScore: p.score, row: 11, verifiedBy: 'bound-identity-confirm-readback' };
  };
  const first = h.handlers['weekly-ledger-cycle'](null, { parentId: 'P1' });
  await entered;
  assert.equal(waits, 1, '首轮周期应已进入第一项写回并卡在回评通道里');
  const busyCycle = await h.handlers['weekly-ledger-cycle'](null, {});
  assert.equal(busyCycle.ok, false);
  assert.equal(busyCycle.code, 'weekly-ledger-busy');
  const busyWb = await h.handlers['weekly-ledger-writeback'](null, {});
  assert.equal(busyWb.ok, false);
  assert.equal(busyWb.code, 'weekly-ledger-busy');
  const busyRecon = await h.handlers['weekly-ledger-reconcile'](null, {});
  assert.equal(busyRecon.ok, false);
  assert.equal(busyRecon.code, 'weekly-ledger-busy');
  assert.equal(waits, 1, '被单飞锁挡下的调用不得触发任何回评');
  // 只读接口不占锁，照常可用
  const ro = h.handlers['weekly-ledger'](null, {});
  assert.equal(ro.ok, true);
  assert.equal(activeAtWait, 'c17'); // 首轮周期正停在子会话 c17 的回评通道里
  assert.equal(h.activeSessionId(), 'P1'); // 主流程/其他 IPC 不在子会话作用域里
  assert.equal(h.currentId(), 'P1'); // 但全局当前会话/配置文件始终未被切换
  release();
  const done = await first;
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(done.writeback.written.length, 3);
  assert.equal(waits, 3);
  assert.equal(h.currentId(), 'P1');
  // 锁已释放：再跑一轮不会被拒（没有待写项，直接 ok）
  const after = await h.handlers['weekly-ledger-cycle'](null, {});
  assert.equal(after.ok, true, JSON.stringify(after));
  assert.equal(waits, 3);
});
