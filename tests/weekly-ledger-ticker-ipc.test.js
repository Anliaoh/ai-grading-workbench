'use strict';
// 主进程周测维护节拍器接线（weekly-ledger-ticker-start / stop / status + preload）：
// 只允许显式启动；start 预检当前会话必须是周测父任务；每拍经单飞锁驱动既有维护周期
// （weeklyLedgerExclusive(() => weeklyLedgerCycleForCurrentSession({}))）；不立即首拍、不叠定时器；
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
const TICK_START = '// ===== 周测维护节拍器';
const plain = x => JSON.parse(JSON.stringify(x));

function slice() {
  const start = main.indexOf(TICK_START);
  const end = main.indexOf("ipcMain.handle('session-image'", start);
  assert.ok(start > 0 && end > start, 'main.js 应包含周测维护节拍器接线块');
  const text = main.slice(start, end);
  assert.match(text, /weeklyLedgerTickerStart/);
  assert.match(text, /weeklyLedgerTickerStop/);
  assert.match(text, /weeklyLedgerTickerState/);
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
    cycleCalls: [],
    cycles: [],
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
    weeklyLedgerCycleForCurrentSession: (payload) => {
      state.cycleCalls.push(payload);
      const next = state.cycles.shift();
      if (typeof next === 'function') return next(payload);
      return Promise.resolve(next === undefined ? { ok: true } : next);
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

test('静态接线：main.js require 并在单飞锁内驱动既有周测维护周期；preload 暴露 start/stop/status 三个 API', () => {
  const req = "const WeeklyLedgerTicker = require('./src/grading/weekly-ledger-ticker.js');";
  assert.equal(main.split(req).length - 1, 1, 'main.js 应只 require 一次 weekly-ledger-ticker.js');
  assert.equal(main.split("ipcMain.handle('weekly-ledger-ticker-start'").length - 1, 1);
  assert.equal(main.split("ipcMain.handle('weekly-ledger-ticker-stop'").length - 1, 1);
  assert.equal(main.split("ipcMain.handle('weekly-ledger-ticker-status'").length - 1, 1);
  assert.ok(main.includes("run: () => weeklyLedgerExclusive(() => weeklyLedgerCycleForCurrentSession({}))"), '节拍每一拍都应经同一把单飞锁走既有维护周期');
  assert.match(main, /function weeklyLedgerTickerStart\(payload\) \{[\s\S]*?s\.config && s\.config\.weekly && s\.config\.weekly\.enabled === true[\s\S]*?WeeklyMode\.weeklyParentOf\(s\)/);

  for (const line of [
    "  weeklyLedgerTickerStart: (payload) => ipcRenderer.invoke('weekly-ledger-ticker-start', payload),",
    "  weeklyLedgerTickerStop: () => ipcRenderer.invoke('weekly-ledger-ticker-stop'),",
    "  weeklyLedgerTickerStatus: () => ipcRenderer.invoke('weekly-ledger-ticker-status'),"
  ]) {
    assert.ok(preload.includes(line), 'preload 应暴露 ' + line.trim());
  }
  assert.ok(fs.existsSync(path.join(SRC, 'src', 'grading', 'weekly-ledger-ticker.js')));
});

test('start 预检：无会话→no-session；旧会话/周测子会话→not-weekly-parent；父任务标识不符→parent-mismatch；父任务→启动且不立即首拍', async () => {
  const h = harness();
  const childCfg = WeeklyMode.childConfigForQuestion(PARENT.config, RAW.questions[0], 'P1');
  assert.equal(childCfg.ok, true);
  // 真实落盘形态：子会话只有一个指向父任务的 config.weeklyParent，且 weekly.enabled 为 false
  const child = { id: 'c17', config: childCfg.config };

  h.state.session = null;
  let out = await h.call('weekly-ledger-ticker-start', {});
  assert.equal(out.ok, false);
  assert.equal(out.code, 'no-session');
  assert.equal(h.timers.size, 0);

  h.state.session = { id: 'L1', config: { subject: '数学' } };
  out = await h.call('weekly-ledger-ticker-start', {});
  assert.equal(out.ok, false);
  assert.equal(out.code, 'not-weekly-parent');
  assert.equal(h.timers.size, 0);

  h.state.session = child;
  assert.equal(child.config.weekly.enabled, false);
  assert.equal(child.config.weeklyParent.parentId, 'P1');
  out = await h.call('weekly-ledger-ticker-start', {});
  assert.equal(out.ok, false);
  assert.equal(out.code, 'not-weekly-parent', '周测子会话不能启动父任务的维护节拍器');
  assert.equal(h.timers.size, 0);

  h.state.session = PARENT;
  out = await h.call('weekly-ledger-ticker-start', { parentId: 'P2' });
  assert.equal(out.ok, false);
  assert.equal(out.code, 'parent-mismatch');
  assert.equal(h.timers.size, 0);

  out = await h.call('weekly-ledger-ticker-start', { parentId: 'P1' });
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
  assert.equal(h.state.cycleCalls.length, 0);

  const status = await h.call('weekly-ledger-ticker-status');
  assert.equal(status.ok, true);
  assert.equal(status.active, true);
  assert.equal(status.rounds, 0);
  assert.equal(status.last, null);
});

test('重复 start 不叠定时器；间隔夹取到 5000–3600000；stop 幂等清定时器，停后可重新 start', async () => {
  const h = harness();
  let out = await h.call('weekly-ledger-ticker-start', {});
  assert.equal(out.ok, true);
  assert.deepEqual(intervalsOf(h.timers), [60000]);

  out = await h.call('weekly-ledger-ticker-start', { intervalMs: 10 });
  assert.equal(out.ok, true);
  assert.equal(out.already, true);
  assert.equal(out.active, true);
  assert.equal(out.intervalMs, 60000, '已在运行时再次 start 不重建、不改间隔');
  assert.deepEqual(intervalsOf(h.timers), [60000]);

  out = await h.call('weekly-ledger-ticker-stop');
  assert.equal(out.ok, true);
  assert.equal(out.active, false);
  assert.equal(h.timers.size, 0);
  out = await h.call('weekly-ledger-ticker-stop');
  assert.equal(out.ok, true);
  assert.equal(out.active, false);
  assert.equal(h.timers.size, 0);

  out = await h.call('weekly-ledger-ticker-start', { intervalMs: 10 });
  assert.equal(out.ok, true);
  assert.equal(out.already, false);
  assert.equal(out.intervalMs, 5000);
  assert.deepEqual(intervalsOf(h.timers), [5000]);
  await h.call('weekly-ledger-ticker-stop');

  out = await h.call('weekly-ledger-ticker-start', { intervalMs: 99999999 });
  assert.equal(out.intervalMs, 3600000);
  assert.deepEqual(intervalsOf(h.timers), [3600000]);
  await h.call('weekly-ledger-ticker-stop');

  out = await h.call('weekly-ledger-ticker-start', { intervalMs: 'abc' });
  assert.equal(out.intervalMs, 60000);
  assert.deepEqual(intervalsOf(h.timers), [60000]);
  await h.call('weekly-ledger-ticker-stop');

  h.state.session = null;
  out = await h.call('weekly-ledger-ticker-start', { intervalMs: 15000 });
  assert.equal(out.ok, false);
  assert.equal(out.code, 'no-session');
  assert.equal(h.timers.size, 0);
});

test('每拍经单飞锁驱动维护周期：锁被占时本轮记 busy 且不停表；挂起期间再拍直接跳过不排队；成功后继续下一拍', async () => {
  const h = harness();
  const started = await h.call('weekly-ledger-ticker-start', { parentId: 'P1', intervalMs: 15000 });
  assert.equal(started.ok, true);
  assert.deepEqual(intervalsOf(h.timers), [15000]);

  // 手工写回/对账/评分池轮询正持有单飞锁：节拍这一拍拿不到锁，应记为失败但不停止节拍器
  h.state.lockBusy = true;
  fireAll(h.timers);
  await flush();
  assert.equal(h.state.exclusiveCalls, 1);
  assert.equal(h.state.cycleCalls.length, 0, '锁被占时不得执行维护周期');
  let st = await h.call('weekly-ledger-ticker-status');
  assert.equal(st.active, true);
  assert.equal(st.running, false);
  assert.equal(st.rounds, 1);
  assert.equal(st.skipped, 0);
  assert.equal(st.completed, 1);
  assert.equal(st.failCount, 1);
  assert.equal(st.okCount, 0);
  assert.equal(st.last.ok, false);
  assert.equal(st.last.code, 'weekly-ledger-busy');
  h.state.lockBusy = false;

  // 维护周期挂起：这一轮还没结束
  let release = null;
  h.state.cycles.push(() => new Promise(res => { release = res; }));
  fireAll(h.timers);
  await flush();
  assert.equal(h.state.exclusiveCalls, 2);
  assert.equal(h.state.cycleCalls.length, 1);
  assert.deepEqual(plain(h.state.cycleCalls[0]), {});
  st = await h.call('weekly-ledger-ticker-status');
  assert.equal(st.active, true);
  assert.equal(st.running, true);
  assert.equal(st.rounds, 2);
  assert.equal(st.completed, 1);

  // 挂起期间定时器再次触发：直接跳过，不再进入单飞锁/维护周期
  fireAll(h.timers);
  await flush();
  assert.equal(h.state.exclusiveCalls, 2, '跳过的节拍不应触碰单飞锁');
  assert.equal(h.state.cycleCalls.length, 1);
  st = await h.call('weekly-ledger-ticker-status');
  assert.equal(st.running, true);
  assert.equal(st.skipped, 1);
  assert.equal(st.rounds, 2);
  assert.equal(st.active, true);

  release({ ok: true, steps: [{ name: 'reconcile', ok: true }, { name: 'writeback', ok: true }] });
  await flush();
  st = await h.call('weekly-ledger-ticker-status');
  assert.equal(st.running, false);
  assert.equal(st.completed, 2);
  assert.equal(st.okCount, 1);
  assert.equal(st.failCount, 1);
  assert.equal(st.last.ok, true);
  assert.equal(st.last.code, '');
  assert.equal(st.last.at, h.clock.now);
  assert.equal(st.active, true);

  // 上一轮已结束，下一拍正常进入新一轮维护周期
  h.state.cycles.push({ ok: true });
  fireAll(h.timers);
  await flush();
  assert.equal(h.state.exclusiveCalls, 3);
  assert.equal(h.state.cycleCalls.length, 2);
  st = await h.call('weekly-ledger-ticker-status');
  assert.equal(st.completed, 3);
  assert.equal(st.okCount, 2);
  assert.equal(st.rounds, 3);
  assert.equal(st.active, true);

  await h.call('weekly-ledger-ticker-stop');
  assert.equal(h.timers.size, 0);
});

test('本轮返回 no-session / not-weekly-parent 时自动停表并清定时器；stop 之后不再有拍', async () => {
  const h = harness();
  let out = await h.call('weekly-ledger-ticker-start', { intervalMs: 15000 });
  assert.equal(out.ok, true);
  h.state.cycles.push({ ok: false, code: 'not-weekly-parent', error: '当前会话不是周测父任务' });
  fireAll(h.timers);
  await flush();
  let st = await h.call('weekly-ledger-ticker-status');
  assert.equal(st.active, false, '当前会话不再是周测父任务时自动停表');
  assert.equal(st.running, false);
  assert.equal(st.last.ok, false);
  assert.equal(st.last.code, 'not-weekly-parent');
  assert.equal(h.timers.size, 0, '自动停表后定时器清空');
  assert.equal(h.state.cycleCalls.length, 1);

  // 自动停表后重新对周测父任务显式 start，可再次启动（新实例统计从零开始）
  h.state.session = PARENT;
  out = await h.call('weekly-ledger-ticker-start', { intervalMs: 15000 });
  assert.equal(out.ok, true);
  assert.equal(out.already, false);
  assert.equal(out.active, true);
  assert.equal(out.rounds, 0);
  assert.deepEqual(intervalsOf(h.timers), [15000]);

  h.state.session = null;
  h.state.cycles.push({ ok: false, code: 'no-session', error: '当前没有会话' });
  fireAll(h.timers);
  await flush();
  st = await h.call('weekly-ledger-ticker-status');
  assert.equal(st.active, false, '没有会话时自动停表');
  assert.equal(st.last.code, 'no-session');
  assert.equal(st.rounds, 1);
  assert.equal(h.timers.size, 0);

  // 已停止：stop 仍可幂等调用，status 仍可读
  out = await h.call('weekly-ledger-ticker-stop');
  assert.equal(out.ok, true);
  assert.equal(out.active, false);
  st = await h.call('weekly-ledger-ticker-status');
  assert.equal(st.ok, true);
  assert.equal(st.active, false);
  assert.equal(st.rounds, 1);
});
