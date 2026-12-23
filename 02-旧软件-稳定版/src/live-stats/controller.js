/*
 * 工作台实时数字的单飞控制器（不碰 DOM、不读会话、不写成绩）。
 * 依赖由 app.js 注入：取统计、应用快照、何时允许取。
 * 与重型 refreshStats 共用 runExclusive，保证同一时刻只有一种刷新在写界面。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.LiveStatsController = factory;
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function create(options) {
    const opts = options || {};
    if (typeof opts.fetchStats !== 'function' || typeof opts.apply !== 'function') {
      throw new TypeError('LiveStatsController: fetchStats/apply required');
    }
    const intervalMs = Math.max(250, Number(opts.intervalMs) || 1000);
    const canUse = typeof opts.canUse === 'function' ? opts.canUse : () => true;
    const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
    const setIntervalFn = opts.setInterval || setInterval;
    const clearIntervalFn = opts.clearInterval || clearInterval;
    let timer = null;
    let running = false;
    let liveBusy = false;
    let exclusive = false;
    let generation = 0;
    let lastSuccessAt = 0;
    let lastDurationMs = 0;
    let lastError = '';
    let successCount = 0;
    let failureCount = 0;

    // 所有定时/手动 tick 共用同一把锁；旧一代请求即使晚回来也不会再写界面。
    async function tick() {
      if (!running || liveBusy || exclusive || !canUse()) return false;
      liveBusy = true;
      const mine = generation;
      const started = now();
      try {
        const st = await opts.fetchStats();
        if (!running || mine !== generation || !st || !st.ok) return false;
        if (exclusive) return false;
        opts.apply(st);
        if (mine !== generation) return false;
        lastSuccessAt = now();
        lastDurationMs = Math.max(0, lastSuccessAt - started);
        lastError = '';
        successCount++;
        return true;
      } catch (e) {
        if (mine === generation) { lastError = String((e && e.message) || e); failureCount++; }
        return false;
      } finally {
        liveBusy = false;
      }
    }

    // 原重型 refreshStats 整个包在这里执行；轻量 tick 在它执行期间绝不会并发写 currentView/DOM。
    async function runExclusive(fn) {
      if (exclusive || liveBusy) return null;
      exclusive = true;
      try { return await fn(); } finally { exclusive = false; }
    }

    function start() {
      if (timer != null) return;
      running = true;
      timer = setIntervalFn(() => { tick(); }, intervalMs);
    }
    function stop() {
      running = false;
      generation++;
      if (timer != null) { clearIntervalFn(timer); timer = null; }
    }
    function snapshot() {
      return {
        running, liveBusy, exclusive, intervalMs, lastSuccessAt, lastDurationMs,
        lastError, successCount, failureCount
      };
    }
    return { tick, runExclusive, start, stop, snapshot };
  }
  return { create };
}));
