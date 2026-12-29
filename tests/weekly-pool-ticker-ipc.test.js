'use strict';
// 主进程周测评分池轮询节拍器接线（weekly-pool-ticker-start / stop / status + preload）：
// 只允许显式启动；start 预检当前会话必须是周测父任务；每拍经单飞锁驱动既有评分池轮询
// （weeklyLedgerExclusive(() => weeklyLedgerPoolPollForCurrentSession({}))）；不立即首拍、不叠定时器；
// 本轮遇 no-session / not-weekly-parent 自动停表。全部用假定时器 + VM 切片，不触真实网站/会话/文件。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const SRC = path.join(__dirname, '..', '02-旧软件-稳定版');
const main = fs.readFileSync(path.join(SRC, 'main.js'), 'utf8');
const preload = fs.readFileSync(path.join(SRC, 'preload.js'), 'utf8');
const WeeklyMode = require(path.join(SRC, 'src', 'grading', 'weekly-mode.js'));
const RealTicker = require(path.join(SRC, 'src', 'grading', 'weekly-ledger-ticker.js'));

const RAW = { enabled: true, questions: [
  { no: '17', title: '17题', totalPapers: 4, keepTail: 1, fullScore: 20, rubric: '17标准' },
  { no: '18', title: '18题', totalPapers: 3, keepTail: 1, fullScore: 10, rubric: '18标准' }
] };
const PARENT = { id: 'P1', config: { weekly: RAW, subject: '数学', siteUrl: 'https://www.zhixue.com/' }, records: [] };
const TICK_START = '// ===== 周测评分池轮询节拍器';
const TICK_END = '// ===== 周测维护节拍器';
const plain = x => JSON.parse(JSON.stringify(x));

function slice() {
  const start = main.indexOf(TICK_START);
  const end = main.indexOf(TICK_END, start);
  assert.ok(start > 0 && end > start, 'main.js 应包含周测评分池轮询节拍器接线块');
  const text = main.slice(start, end);
  assert.match(text, /weeklyPoolTickerStart/);
  assert.match(text, /weeklyPoolTickerStop/);
  assert.match(text, /weeklyPoolTickerState/);
  return text;
}
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise(r => setImmediate(r)); };

function harness() {
  const handlers = {};
  const timers = new Map();
  let seq = 1;
  const clock = { now: 1700000000000 };
  const state = {
    session: PARENT,
    poolCalls: [],
    pools: [],
    exclusiveCalls: 0,
    lockBusy: false
  };
  const Ticker = {
    ...RealTicker,
    createWeeklyTicker(o) {
      return RealTicker.createWeeklyTicker({
        ...o,
        setTimer: (fn, ms) => { const id = seq++; timers.set(id, { fn, ms }); return id; },
        clearTimer: id => timers.delete(id),
        now: () => clock.now
      });
    }
  };
  const ctx = vm.createContext({
    ipcMain: { handle(name, fn) { handlers[name] = fn; } },
    WeeklyLedgerTicker: Ticker,
    WeeklyMode,
    currentSession: () => state.session,
    weeklyLedgerExclusive: async (fn) => {
      state.exclusiveCalls++;
      if (state.lockBusy) return { ok: false, code: 'weekly-ledger-busy', error: '已有周测写回、对账或评分池轮询任务在运行，请等待本轮结束' };
      state.lockBusy = true;
      try { return await fn(); } finally { state.lockBusy = false; }
    },
    weeklyLedgerPoolPollForCurrentSession: (payload) => {
      state.poolCalls.push(payload);
      const next = state.pools.shift();
      if (typeof next === 'function') return next(payload);
      return Promise.resolve(next === undefined ? { ok: true, children: 0, results: [], errors: [], totals: {} } : next);
    }
  });
  vm.runInContext(slice(), ctx);
  const call = (name, payload) => {
    assert.equal(typeof handlers[name], 'function', '应注册 ' + name);
    return handlers[name]({}, payload);
  };
  return { handlers, timers, clock, state, call };
}
const intervalsOf = timers => [...timers.values()].map(t => t.ms);
const fireAll = timers => { for (const t of [...timers.values()]) t.fn(); };

test('静态接线：main.js 注册三个评分池轮询节拍器 IPC 并在单飞锁内驱动既有的评分池轮询；preload 只暴露对应三个 API', () => {
  const req = "const WeeklyLedgerTicker = require('./src/grading/weekly-ledger-ticker.js');";
  assert.equal(main.split(req).length - 1, 1, 'main.js 应只 require 一次 weekly-ledger-ticker.js');
  assert.equal(main.split("ipcMain.handle('weekly-pool-ticker-start'").length - 1, 1);
  assert.equal(main.split("ipcMain.handle('weekly-pool-ticker-stop'").length - 1, 1);
  assert.equal(main.split("ipcMain.handle('weekly-pool-ticker-status'").length - 1, 1);
  assert.ok(main.includes("run: () => weeklyLedgerExclusive(() => weeklyLedgerPoolPollForCurrentSession({}))"), '每拍都应经同一把单飞锁走既有评分池轮询');
  assert.match(main, /function weeklyPoolTickerStart\(payload\) \{[\s\S]*?s\.config && s\.config\.weekly && s\.config\.weekly\.enabled === true[\s\S]*?WeeklyMode\.weeklyParentOf\(s\)/);

  for (const line of [
    "  weeklyPoolTickerStart: (payload) => ipcRenderer.invoke('weekly-pool-ticker-start', payload),",
    "  weeklyPoolTickerStop: () => ipcRenderer.invoke('weekly-pool-ticker-stop'),",
    "  weeklyPoolTickerStatus: () => ipcRenderer.invoke('weekly-pool-ticker-status'),"
  ]) {
    assert.ok(preload.includes(line), 'preload 应暴露 ' + line.trim());
  }
  const block = slice();
  assert.ok(!/zhixueReviewRescore|readZhixueReviewInventory|runOfflineDispatch|weeklyLedgerCycleForCurrentSession/.test(block), '评分池轮询节拍器只驱动既有评分池轮询，不直接回评/盘点/派活/维护周期');
});

test('start 预检：无会话→no-session；旧会话/周测子会话→not-weekly-parent；父任务标识不符→parent-mismatch；父任务→启动且不立即首拍', async () => {
  const h = harness();
  const childCfg = WeeklyMode.childConfigForQuestion(PARENT.config, RAW.questions[0], 'P1');
  assert.equal(childCfg.ok, true);
  // 真实落盘形态：子会话只有一个指向父任务的 config.weeklyParent，且 weekly.enabled 为 false
  const child = { id: 'c17', config: childCfg.config };

  h.state.session = null;
  let out = await h.call('weekly-pool-ticker-start', {});
  assert.equal(out.ok, false);
  assert.equal(out.code, 'no-session');
  assert.equal(h.timers.size, 0);

  h.state.session = { id: 'L1', config: { subject: '数学' } };
  out = await h.call('weekly-pool-ticker-start', {});
  assert.equal(out.ok, false);
  assert.equal(out.code, 'not-weekly-parent');
  assert.equal(h.timers.size, 0);

  h.state.session = child;
  assert.equal(child.config.weekly.enabled, false);
  assert.equal(child.config.weeklyParent.parentId, 'P1');
  out = await h.call('weekly-pool-ticker-start', {});
  assert.equal(out.ok, false);
  assert.equal(out.code, 'not-weekly-parent', '周测子会话不能启动父任务的评分池轮询节拍器');
  assert.equal(h.timers.size, 0);

  h.state.session = PARENT;
  out = await h.call('weekly-pool-ticker-start', { parentId: 'P2' });
  assert.equal(out.ok, false);
  assert.equal(out.code, 'parent-mismatch');
  assert.equal(h.timers.size, 0);

  out = await h.call('weekly-pool-ticker-start', { parentId: 'P1' });
  assert.equal(out.ok, true);
  assert.equal(out.active, true);
  assert.equal(out.already, false);
  assert.equal(out.parentId, 'P1');
  assert.equal(out.intervalMs, 60000);
  assert.equal(out.rounds, 0);
  assert.equal(out.completed, 0);
  assert.equal(out.last, null);
  assert.deepEqual(intervalsOf(h.timers), [60000], '默认 60 秒，start 不立即跑首拍');
  assert.equal(h.state.exclusiveCalls, 0);
  assert.equal(h.state.poolCalls.length, 0);

  const status = await h.call('weekly-pool-ticker-status');
  assert.equal(status.ok, true);
  assert.equal(status.active, true);
  assert.equal(status.rounds, 0);
  assert.equal(status.last, null);
});

test('重复 start 不叠定时器；间隔夹取到 5000–3600000；stop 幂等清定时器，停后可重新 start', async () => {
  const h = harness();
  let out = await h.call('weekly-pool-ticker-start', { intervalMs: 15000 });
  assert.equal(out.ok, true);
  assert.equal(out.intervalMs, 15000);
  assert.deepEqual(intervalsOf(h.timers), [15000]);

  out = await h.call('weekly-pool-ticker-start', { intervalMs: 30000 });
  assert.equal(out.ok, true);
  assert.equal(out.already, true);
  assert.equal(out.active, true);
  assert.equal(out.intervalMs, 15000, '已启动时保持原间隔，不重建定时器');
  assert.equal(out.parentId, 'P1');
  assert.equal(h.timers.size, 1);
  assert.deepEqual(intervalsOf(h.timers), [15000]);

  out = await h.call('weekly-pool-ticker-stop');
  assert.equal(out.ok, true);
  assert.equal(out.active, false);
  assert.equal(h.timers.size, 0);
  out = await h.call('weekly-pool-ticker-stop');
  assert.equal(out.ok, true);
  assert.equal(out.active, false);
  assert.equal(h.timers.size, 0);

  out = await h.call('weekly-pool-ticker-start', { intervalMs: 999999999 });
  assert.equal(out.ok, true);
  assert.equal(out.already, false);
  assert.equal(out.intervalMs, 3600000, '超过上限夹取为 3600000');
  assert.deepEqual(intervalsOf(h.timers), [3600000]);
  await h.call('weekly-pool-ticker-stop');

  out = await h.call('weekly-pool-ticker-start', { intervalMs: 1 });
  assert.equal(out.ok, true);
  assert.equal(out.intervalMs, 5000, '低于下限夹取为 5000');
  assert.deepEqual(intervalsOf(h.timers), [5000]);
  await h.call('weekly-pool-ticker-stop');

  out = await h.call('weekly-pool-ticker-start', { intervalMs: -5 });
  assert.equal(out.ok, true);
  assert.equal(out.intervalMs, 60000, '非法非正间隔回落默认 60000');
  assert.deepEqual(intervalsOf(h.timers), [60000]);
});

test('每拍经单飞锁驱动评分池轮询；成功/部分失败/抛异常都收敛进状态且节拍器继续活着', async () => {
  const h = harness();
  const out = await h.call('weekly-pool-ticker-start', { intervalMs: 5000 });
  assert.equal(out.ok, true);

  h.state.pools.push({ ok: true, children: 2, results: [{ ok: true }], errors: [], totals: { applied: 3 } });
  fireAll(h.timers);
  await flush();
  let st = await h.call('weekly-pool-ticker-status');
  assert.equal(h.state.exclusiveCalls, 1);
  assert.equal(h.state.poolCalls.length, 1);
  assert.deepEqual(plain(h.state.poolCalls[0]), {});
  assert.equal(st.rounds, 1);
  assert.equal(st.completed, 1);
  assert.equal(st.okCount, 1);
  assert.equal(st.failCount, 0);
  assert.equal(st.last.ok, true);
  assert.equal(st.last.code, '');
  assert.equal(st.running, false);
  assert.equal(st.active, true);

  h.state.pools.push({ ok: false, code: 'weekly-pool-poll-partial', error: '部分周测子会话轮询失败' });
  fireAll(h.timers);
  await flush();
  st = await h.call('weekly-pool-ticker-status');
  assert.equal(st.rounds, 2);
  assert.equal(st.okCount, 1);
  assert.equal(st.failCount, 1);
  assert.equal(st.last.ok, false);
  assert.equal(st.last.code, 'weekly-pool-poll-partial');
  assert.equal(st.last.error, '部分周测子会话轮询失败');
  assert.equal(st.active, true, '单题部分失败不代表不再是周测父任务，不停表');

  h.state.pools.push(() => { throw new Error('poll crashed'); });
  fireAll(h.timers);
  await flush();
  st = await h.call('weekly-pool-ticker-status');
  assert.equal(st.rounds, 3);
  assert.equal(st.failCount, 2);
  assert.equal(st.last.ok, false);
  assert.equal(st.last.code, 'ticker-run-failed');
  assert.match(st.last.error, /poll crashed/);
  assert.equal(st.active, true, '一轮抛异常不把节拍器打死');
  assert.equal(st.running, false);
  assert.equal(h.state.exclusiveCalls, 3);
  assert.equal(h.state.poolCalls.length, 3);
});

test('上一拍未结束/单飞锁被占时直接跳过，不排队不并发，且节拍器保持活动', async () => {
  const h = harness();
  const out = await h.call('weekly-pool-ticker-start', { intervalMs: 5000 });
  assert.equal(out.ok, true);

  let release = null;
  h.state.pools.push(() => new Promise(resolve => { release = resolve; }));
  fireAll(h.timers);
  await flush();
  let st = await h.call('weekly-pool-ticker-status');
  assert.equal(st.running, true);
  assert.equal(st.completed, 0);
  assert.equal(h.state.poolCalls.length, 1);
  assert.equal(h.state.exclusiveCalls, 1);

  fireAll(h.timers);
  await flush();
  st = await h.call('weekly-pool-ticker-status');
  assert.equal(st.skipped, 1, '上一拍未结束，本次节拍跳过');
  assert.equal(st.rounds, 1);
  assert.equal(h.state.exclusiveCalls, 1);
  assert.equal(h.state.poolCalls.length, 1);

  release({ ok: true });
  await flush();
  st = await h.call('weekly-pool-ticker-status');
  assert.equal(st.running, false);
  assert.equal(st.completed, 1);
  assert.equal(st.okCount, 1);
  assert.equal(st.active, true);

  // 维护周期/手工写回正持有单飞锁 → 本次节拍得到 weekly-ledger-busy，记失败但不停止
  h.state.lockBusy = true;
  fireAll(h.timers);
  await flush();
  st = await h.call('weekly-pool-ticker-status');
  assert.equal(st.rounds, 2);
  assert.equal(st.failCount, 1);
  assert.equal(st.last.ok, false);
  assert.equal(st.last.code, 'weekly-ledger-busy');
  assert.equal(st.active, true, '锁被占只是本轮跳过，不停表');
  assert.equal(h.state.poolCalls.length, 1, '锁被占时不进入评分池轮询');
  assert.equal(h.state.exclusiveCalls, 2);
});

test('本轮返回 no-session 或 not-weekly-parent 时自动停表；停表后 stop/status 幂等、可重新 start', async () => {
  const h = harness();
  const out = await h.call('weekly-pool-ticker-start', { intervalMs: 15000 });
  assert.equal(out.ok, true);
  assert.deepEqual(intervalsOf(h.timers), [15000]);

  h.state.session = null;
  h.state.pools.push({ ok: false, code: 'no-session', error: '当前没有会话' });
  fireAll(h.timers);
  await flush();
  let st = await h.call('weekly-pool-ticker-status');
  assert.equal(st.active, false, '没有会话时自动停表');
  assert.equal(st.last.code, 'no-session');
  assert.equal(st.rounds, 1);
  assert.equal(st.completed, 1);
  assert.equal(h.timers.size, 0);

  let stopped = await h.call('weekly-pool-ticker-stop');
  assert.equal(stopped.ok, true);
  assert.equal(stopped.active, false);
  st = await h.call('weekly-pool-ticker-status');
  assert.equal(st.ok, true);
  assert.equal(st.active, false);
  assert.equal(st.rounds, 1);

  h.state.session = PARENT;
  const restarted = await h.call('weekly-pool-ticker-start', { intervalMs: 15000 });
  assert.equal(restarted.ok, true);
  assert.equal(restarted.active, true);
  assert.equal(restarted.already, false);
  assert.equal(restarted.rounds, 0, '重新启动是新的节拍器');
  assert.deepEqual(intervalsOf(h.timers), [15000]);

  const childCfg = WeeklyMode.childConfigForQuestion(PARENT.config, RAW.questions[0], 'P1');
  h.state.session = { id: 'c17', config: childCfg.config };
  h.state.pools.push({ ok: false, code: 'not-weekly-parent', error: '当前会话不是周测父任务' });
  fireAll(h.timers);
  await flush();
  st = await h.call('weekly-pool-ticker-status');
  assert.equal(st.active, false, '当前会话不再是周测父任务时自动停表');
  assert.equal(st.last.code, 'not-weekly-parent');
  assert.equal(st.rounds, 1);
  assert.equal(h.timers.size, 0);
});
