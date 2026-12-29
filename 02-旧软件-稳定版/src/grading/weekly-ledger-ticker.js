(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WeeklyLedgerTicker = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // 周测维护节拍器（主进程 Node 侧纯编排，不碰 Electron、不碰网站、不碰文件）。
  //
  // 只在被显式 start 后按固定间隔调用注入的 run()（主进程把它接到既有维护周期：
  // 只读回读对账 → 逐题写回），本身不理解账本/网站。
  // 安全约定：
  //   - 同一时刻最多一轮在跑：上一轮还没结束时到来的节拍直接跳过（计 skipped），不排队、不并发；
  //   - run 抛异常/返回非对象都收敛成 { ok:false, code:... }，节拍器继续活着；
  //   - 本轮返回 no-session / not-weekly-parent 时自动停表（当前会话已不是周测父任务，不该继续空转）；
  //   - 只由调用方 start/stop，不自动启动；定时器回调不抛出未处理的 rejection。
  const DEFAULT_INTERVAL_MS = 60000;
  const MIN_INTERVAL_MS = 5000;
  const MAX_INTERVAL_MS = 3600000;
  const STOP_CODES = ['no-session', 'not-weekly-parent'];

  function cleanInterval(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return DEFAULT_INTERVAL_MS;
    return Math.min(MAX_INTERVAL_MS, Math.max(MIN_INTERVAL_MS, Math.floor(n)));
  }

  function createWeeklyTicker(options) {
    const o = options && typeof options === 'object' ? options : {};
    if (typeof o.run !== 'function') return { ok: false, error: '周测维护节拍器缺少本轮任务' };
    const intervalMs = cleanInterval(o.intervalMs);
    const setTimer = typeof o.setTimer === 'function' ? o.setTimer : (fn, ms) => setInterval(fn, ms);
    const clearTimer = typeof o.clearTimer === 'function' ? o.clearTimer : id => clearInterval(id);
    const now = typeof o.now === 'function' ? o.now : () => Date.now();
    const onRound = typeof o.onRound === 'function' ? o.onRound : null;
    const stopCodes = Array.isArray(o.stopCodes) ? o.stopCodes.map(String) : STOP_CODES.slice();

    let timer = null;
    let active = false;
    let running = false;
    let rounds = 0;
    let skipped = 0;
    let completed = 0;
    let okCount = 0;
    let failCount = 0;
    let last = null;

    function status() {
      return {
        active, running, intervalMs, rounds, skipped, completed, okCount, failCount,
        last: last ? { ...last } : null
      };
    }
    function isActive() { return active; }

    function stop() {
      const was = active;
      active = false;
      if (timer !== null) {
        try { clearTimer(timer); } catch (e) {}
        timer = null;
      }
      return { ok: true, active: false, already: !was };
    }

    async function tick() {
      if (!active) return { ok: false, code: 'ticker-inactive', skipped: true, error: '周测维护节拍器未启动' };
      if (running) {
        skipped++;
        return { ok: false, code: 'ticker-busy', skipped: true, error: '上一轮周测维护周期尚未结束，本次节拍跳过' };
      }
      running = true;
      rounds++;
      let result;
      try {
        result = await o.run();
      } catch (err) {
        result = { ok: false, code: 'ticker-run-failed', error: String((err && err.message) || err) };
      }
      if (!result || typeof result !== 'object') {
        result = { ok: false, code: 'ticker-run-invalid', error: '周测维护周期没有返回结果' };
      }
      try {
        if (result.ok === true) okCount++; else failCount++;
        completed++;
        last = { at: now(), ok: result.ok === true, code: String(result.code || ''), error: String(result.error || '') };
        if (onRound) { try { onRound(result); } catch (e) {} }
        if (active && last.code && stopCodes.indexOf(last.code) >= 0) stop();
      } finally {
        running = false;
      }
      return result;
    }

    function start() {
      if (active) return { ok: true, active: true, already: true, intervalMs };
      active = true;
      timer = setTimer(() => { Promise.resolve().then(() => tick()).catch(() => {}); }, intervalMs);
      return { ok: true, active: true, already: false, intervalMs };
    }

    return { ok: true, intervalMs, start, stop, tick, status, isActive };
  }

  return { createWeeklyTicker, cleanInterval, DEFAULT_INTERVAL_MS, MIN_INTERVAL_MS, MAX_INTERVAL_MS, STOP_CODES };
});
