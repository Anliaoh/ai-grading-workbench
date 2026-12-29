'use strict';
// 周测维护节拍器（weekly-ledger-ticker.js，纯 Node 侧编排）：
// 显式启动后按固定间隔调用注入的 run()；用假定时器验证单飞（上一轮未结束则跳拍不排队）、
// 异常/非对象结果收敛、自动停表（no-session / not-weekly-parent）与间隔夹取。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Ticker = require(path.join(__dirname, '..', '02-旧软件-稳定版', 'src', 'grading', 'weekly-ledger-ticker.js'));

function fakeClock() {
  let seq = 1;
  const timers = new Map();
  return {
    timers,
    setTimer(fn, ms) { const id = seq++; timers.set(id, { fn, ms }); return id; },
    clearTimer(id) { timers.delete(id); },
    intervals() { return [...timers.values()].map(t => t.ms); },
    fire() { for (const t of [...timers.values()]) t.fn(); }
  };
}
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r)); };
function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('间隔夹取与默认值：非法/非正→60000，低于下限→5000，高于上限→3600000，取整', () => {
  assert.equal(Ticker.DEFAULT_INTERVAL_MS, 60000);
  assert.equal(Ticker.MIN_INTERVAL_MS, 5000);
  assert.equal(Ticker.MAX_INTERVAL_MS, 3600000);
  for (const bad of [undefined, null, 0, -5, NaN, Infinity, 'abc']) {
    assert.equal(Ticker.cleanInterval(bad), 60000, '非法间隔应回到默认 60000：' + String(bad));
  }
  assert.equal(Ticker.cleanInterval(10), 5000);
  assert.equal(Ticker.cleanInterval('15000'), 15000);
  assert.equal(Ticker.cleanInterval(15234.9), 15234);
  assert.equal(Ticker.cleanInterval(1e12), 3600000);
});

test('缺少本轮任务时明确拒绝；未启动不跑、start/stop 幂等且定时器只留一个', async () => {
  const missing = Ticker.createWeeklyTicker({});
  assert.equal(missing.ok, false);
  assert.match(String(missing.error), /缺少本轮任务/);

  const clock = fakeClock();
  let calls = 0;
  const api = Ticker.createWeeklyTicker({ run: () => { calls++; return { ok: true }; }, intervalMs: 15000, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  assert.equal(api.ok, true);
  assert.equal(api.intervalMs, 15000);
  assert.deepEqual({ ...api.status() }, { active: false, running: false, intervalMs: 15000, rounds: 0, skipped: 0, completed: 0, okCount: 0, failCount: 0, last: null });

  const inactive = await api.tick();
  assert.equal(inactive.ok, false);
  assert.equal(inactive.code, 'ticker-inactive');
  assert.equal(inactive.skipped, true);
  assert.equal(calls, 0);
  assert.equal(api.status().rounds, 0, '未启动时的手动 tick 不计轮次');

  const first = api.start();
  assert.equal(first.ok, true);
  assert.equal(first.active, true);
  assert.equal(first.already, false);
  assert.deepEqual(clock.intervals(), [15000]);
  assert.equal(api.isActive(), true);

  const second = api.start();
  assert.equal(second.already, true);
  assert.equal(second.active, true);
  assert.equal(clock.timers.size, 1, '重复 start 不叠加定时器');

  const stopped = api.stop();
  assert.equal(stopped.ok, true);
  assert.equal(stopped.active, false);
  assert.equal(stopped.already, false);
  assert.equal(clock.timers.size, 0);
  assert.equal(api.isActive(), false);
  const stoppedAgain = api.stop();
  assert.equal(stoppedAgain.active, false);
  assert.equal(stoppedAgain.already, true);
  assert.equal(calls, 0, 'start 不立即触发首拍，只有定时器回调才跑');
});

test('单飞：上一轮挂起时本次节拍直接跳过（不排队、不并发），完成后下一拍才再跑', async () => {
  const clock = fakeClock();
  const pending = deferred();
  const seen = [];
  const rounds = [];
  const api = Ticker.createWeeklyTicker({
    run: () => { seen.push(Date.now()); return rounds.length === 0 ? pending.promise : Promise.resolve({ ok: true }); },
    intervalMs: 5000, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    now: () => 1700000000123, onRound: r => { rounds.push(r); }
  });
  api.start();
  clock.fire();
  await flush();
  assert.equal(seen.length, 1);
  assert.equal(api.status().running, true);
  assert.equal(api.status().rounds, 1);
  assert.equal(api.status().completed, 0);
  assert.equal(rounds.length, 0);

  clock.fire();
  await flush();
  assert.equal(seen.length, 1, '挂起期间的节拍不启动第二轮');
  assert.equal(api.status().skipped, 1);
  assert.equal(api.status().rounds, 1);
  assert.equal(api.status().running, true);
  assert.equal(api.status().active, true);

  pending.resolve({ ok: true, steps: [{ ok: true }] });
  await flush();
  assert.equal(api.status().running, false);
  assert.equal(api.status().completed, 1);
  assert.equal(api.status().okCount, 1);
  assert.equal(api.status().failCount, 0);
  assert.equal(api.status().last.ok, true);
  assert.equal(api.status().last.code, '');
  assert.equal(api.status().last.at, 1700000000123);
  assert.equal(rounds.length, 1);
  assert.equal(rounds[0].ok, true);
  assert.equal(rounds[0].steps.length, 1);

  // 上一次成功结束后，下一拍正常进入第二轮
  rounds.push('marker'); // 让 stub 返回 resolved ok
  clock.fire();
  await flush();
  assert.equal(seen.length, 2);
  assert.equal(api.status().rounds, 2);
  assert.equal(api.status().completed, 2);
  assert.equal(api.status().skipped, 1);
  assert.equal(api.status().active, true);

  api.stop();
  assert.equal(clock.timers.size, 0);
});

test('run 抛错/返回非对象/返回业务失败都不杀死节拍器；onRound 抛错被吞；busy 不自动停表', async () => {
  const clock = fakeClock();
  let mode = 'throw';
  const api = Ticker.createWeeklyTicker({
    run: () => {
      if (mode === 'throw') throw new Error('boom');
      if (mode === 'null') return null;
      if (mode === 'busy') return { ok: false, code: 'weekly-ledger-busy', error: '已有周测写回、对账或评分池轮询任务在运行，请等待本轮结束' };
      return { ok: true };
    },
    intervalMs: 5000, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    now: () => 42,
    onRound: () => { throw new Error('callback-failure'); }
  });
  api.start();

  clock.fire();
  await flush();
  assert.equal(api.status().failCount, 1);
  assert.equal(api.status().okCount, 0);
  assert.equal(api.status().completed, 1);
  assert.equal(api.status().running, false);
  assert.equal(api.status().last.ok, false);
  assert.equal(api.status().last.code, 'ticker-run-failed');
  assert.equal(api.status().last.error, 'boom');
  assert.equal(api.status().active, true, '单轮异常不应停表');
  assert.equal(clock.timers.size, 1);

  mode = 'null';
  clock.fire();
  await flush();
  assert.equal(api.status().failCount, 2);
  assert.equal(api.status().last.code, 'ticker-run-invalid');
  assert.equal(api.status().active, true);

  mode = 'busy';
  clock.fire();
  await flush();
  assert.equal(api.status().failCount, 3);
  assert.equal(api.status().okCount, 0);
  assert.equal(api.status().last.ok, false);
  assert.equal(api.status().last.code, 'weekly-ledger-busy');
  assert.equal(api.status().active, true, '被单飞锁挡住只是本轮失败，节拍器继续');
  assert.equal(clock.timers.size, 1);

  mode = 'ok';
  clock.fire();
  await flush();
  assert.equal(api.status().okCount, 1);
  assert.equal(api.status().completed, 4);
  assert.equal(api.status().last.ok, true);
  assert.equal(api.status().active, true);
  api.stop();
});

test('本轮返回 no-session / not-weekly-parent 时自动停表并清掉定时器；自定义 stopCodes 同理', async () => {
  for (const code of ['no-session', 'not-weekly-parent']) {
    const clock = fakeClock();
    let calls = 0;
    const api = Ticker.createWeeklyTicker({
      run: () => { calls++; return { ok: false, code, error: 'stop ' + code }; },
      intervalMs: 5000, setTimer: clock.setTimer, clearTimer: clock.clearTimer
    });
    api.start();
    assert.equal(clock.timers.size, 1);
    clock.fire();
    await flush();
    assert.equal(calls, 1);
    assert.equal(api.status().last.code, code);
    assert.equal(api.status().active, false, code + ' 应触发自动停表');
    assert.equal(api.status().running, false);
    assert.equal(clock.timers.size, 0, code + ' 自动停表后定时器应清空');
    clock.fire();
    await flush();
    assert.equal(calls, 1, '自动停表后假定时器再触发也不应再跑');
    const restart = api.start();
    assert.equal(restart.ok, true);
    assert.equal(restart.already, false);
    assert.equal(clock.timers.size, 1, '自动停表后仍可再次 start');
    api.stop();
  }

  const clock = fakeClock();
  let calls = 0;
  const api = Ticker.createWeeklyTicker({
    run: () => { calls++; return { ok: false, code: 'custom-stop' }; },
    stopCodes: ['custom-stop'], intervalMs: 5000, setTimer: clock.setTimer, clearTimer: clock.clearTimer
  });
  api.start();
  clock.fire();
  await flush();
  assert.equal(calls, 1);
  assert.equal(api.status().active, false);
  assert.equal(clock.timers.size, 0);
});

test('手动 tick 返回 run 的原始结果并计入统计；stop 后重新 start 使用新定时器', async () => {
  const clock = fakeClock();
  const payload = { ok: true, steps: [{ name: 'reconcile', ok: true }] };
  const api = Ticker.createWeeklyTicker({ run: () => payload, intervalMs: 5000, setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: () => 7 });
  api.start();
  const out = await api.tick();
  assert.equal(out, payload, '手动 tick 应原样返回 run 的结果');
  assert.equal(api.status().okCount, 1);
  assert.equal(api.status().rounds, 1);
  assert.equal(api.status().last.at, 7);
  api.stop();
  assert.equal(api.status().active, false);
  assert.equal(api.status().rounds, 1, '停表不清零本实例统计');
  const again = api.start();
  assert.equal(again.active, true);
  assert.equal(clock.timers.size, 1);
  assert.deepEqual(clock.intervals(), [5000]);
  api.stop();
});
