'use strict';
// 主进程周测逐题写回 IPC：预检、父子会话归属、切会话/恢复现场、回执三分类入账、不重发 unknown。
// 全部在临时目录 + VM 隔离里跑，假回评不触真实网站，不碰真实会话与配置。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const SRC = path.join(__dirname, '..', '02-旧软件-稳定版');
const main = fs.readFileSync(path.join(SRC, 'main.js'), 'utf8');
const preload = fs.readFileSync(path.join(SRC, 'preload.js'), 'utf8');
const WeeklyMode = require(path.join(SRC, 'src', 'grading', 'weekly-mode.js'));
const WeeklyLedger = require(path.join(SRC, 'src', 'grading', 'weekly-ledger.js'));
const OfflinePaths = require(path.join(SRC, 'src', 'grading', 'offline-paths.js'));
const Bridge = require(path.join(SRC, 'src', 'grading', 'weekly-site-bridge.js'));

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
  const state = { winOpen: true, adapter: { id: 'zhixue' }, rescore: async (p) => { calls.push(p); return { handled: false }; } };
  let cur = null;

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
    fs, path, console, WeeklyMode, WeeklyLedger, WeeklySiteBridge: Bridge,
    SESSIONS_DIR: sessionsDir,
    CURRENT_FILE: currentFile, CONFIG_FILE: configFile,
    currentSession: () => cur,
    offlinePaths: (s) => OfflinePaths.resolveOfflinePaths(s, { userDir: dir, sessionsDir }),
    readJson: (file, dflt) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return dflt; } },
    writeJson: (file, obj) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(obj), 'utf8'); },
    readConfig: () => { try { return JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch (e) { return {}; } },
    normalizeConfig: (c) => ({ ...(c || {}) }),
    sessionPath: (id) => path.join(sessionsDir, String(id) + '.json'),
    backfillWeeklyIdentity: () => {},
    gradingWin: { isDestroyed: () => !state.winOpen },
    gradingSiteAdapter: () => state.adapter,
    zhixueReviewRescore: async (payload) => await state.rescore(payload)
  };
  vm.runInNewContext(slice(), ctx, { filename: 'main-weekly-ledger-slice.js' });

  return {
    dir, sessionsDir, currentFile, configFile, handlers, calls, state, parent, child17, child18, foreign,
    setCurrent: (s) => { cur = s; },
    currentId: () => JSON.parse(fs.readFileSync(currentFile, 'utf8')).id,
    configFileJson: () => JSON.parse(fs.readFileSync(configFile, 'utf8')),
    ledgerFile: path.join(sessionsDir, 'P1', 'weekly', 'ledger.json'),
    readLedger: () => WeeklyLedger.createWeeklyLedger({ raw: RAW, file: path.join(sessionsDir, 'P1', 'weekly', 'ledger.json'), parentId: 'P1' }),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true })
  };
}

test('静态接线：main 引入桥并注册 weekly-ledger-writeback，preload 暴露 API，周测仍固定 ready:false', () => {
  assert.match(main, /const WeeklySiteBridge = require\('\.\/src\/grading\/weekly-site-bridge\.js'\);/);
  assert.match(main, /ipcMain\.handle\('weekly-ledger-writeback', async \(e, payload\) => \{/);
  assert.match(preload, /weeklyLedgerWriteback:\s*\(payload\)\s*=>\s*ipcRenderer\.invoke\('weekly-ledger-writeback', payload\)/);
  const planBlock = main.slice(main.indexOf("ipcMain.handle('weekly-plan'"), main.indexOf("ipcMain.handle('weekly-ledger'"));
  assert.ok(planBlock.includes("ready: false, reason: 'weekly-runtime-not-wired'"));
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
  // 写回通道存在后，主循环仍不接管：界面门仍是 ready:false
  const plan = h.handlers['weekly-plan'](null, {});
  assert.equal(plan.ready, false);
  assert.equal(plan.reason, 'weekly-runtime-not-wired');
});

test('成功路径：只切到本父任务的真实子会话逐题写回、带回读证据入账、写完恢复父任务现场、重同步不重排', async (t) => {
  const h = harness();
  t.after(h.cleanup);
  h.setCurrent(h.parent);
  assert.equal(h.handlers['weekly-ledger-sync'](null, {}).ok, true);
  const seen = [];
  h.state.rescore = async (p) => {
    const cfg = h.configFileJson();
    seen.push({ no: p.no, score: p.score, current: h.currentId(), selectedTaskNo: cfg.selectedTaskNo, weeklyEnabled: !!(cfg.weekly && cfg.weekly.enabled) });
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
    seen.push({ no: p.no, current: h.currentId() });
    return { handled: true, ok: true, verifiedScore: p.score, row: 13, verifiedBy: 'bound-identity-confirm-readback' };
  };
  const r = await h.handlers['weekly-ledger-writeback'](null, { questionKeys: ['18'] });
  assert.equal(r.ok, true);
  assert.equal(r.written.length, 1);
  assert.equal(r.written[0].questionKey, '18');
  assert.deepEqual(seen.map(x => x.no), ['18-01']);
  assert.equal(seen[0].current, 'c18');
  assert.equal(r.snapshot.lanes[0].pending, 2);
  assert.equal(r.snapshot.lanes[1].written, 1);
  const led = h.readLedger();
  assert.equal(led.status('17', '17-01').entry.attempt, 0);
  assert.equal(led.status('17', '17-02').entry.attempt, 0);
  assert.equal(h.currentId(), 'P1');
});
