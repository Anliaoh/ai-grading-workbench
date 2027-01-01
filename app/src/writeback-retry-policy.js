/**
 * 回评写入的超时与有限重试策略（纯函数，主进程和测试共用；不依赖任何站点或 Electron）。
 *
 * 首次写入仍给网站充足时间完成写入和两次稳定回读；已经确认失败的后续重试，
 * 缩短的是“等待回读确认”的上限，不会降低身份校验、提交后回读或稳定时长。
 * 即使缩短后出现慢成功，下一次也会先核对绑定身份和网站当前分；已等于目标分
 * 只会核验结账，不会再次提交。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.WritebackRetryPolicy = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const FIRST_CONFIRM_TIMEOUT_MS = 25200;
  const RETRY_CONFIRM_TIMEOUT_MS = 10000;
  const MIN_CONFIRM_TIMEOUT_MS = 6000;
  const MAX_CONFIRM_TIMEOUT_MS = 30000;
  // 含第一次尝试在内最多自动尝试三次。失败计数由主进程随答卷持久化，重启不清零。
  const MAX_AUTO_ATTEMPTS = 3;
  // 失败1次后等10秒再试，失败2次后等30秒；给临时网络/页面波动一个恢复窗口，
  // 避免后台看门狗在几秒内把三次预算全部烧掉。该时间存在答卷里，重启不清零。
  const RETRY_DELAYS_MS = [10000, 30000];
  // 这些结果靠自动再点“提交分数”不会变好，直接交给老师核对，不空耗提交次数。
  const MANUAL_CODES = [
    'score-record-mismatch', 'score-contract-invalid', 'score-contract-settled',
    'site-review-identity-unbound', 'identity-unbound', 'identity-not-found',
    'identity-ambiguous', 'identity-mismatch', 'identity-invalid-row',
    'duplicate-row-identity', 'review-inventory-invalid',
    'review-selection-changed',
    'record-not-found', 'writeback-quarantined'
  ];

  function confirmTimeoutMs(options) {
    const o = options || {};
    if (o.timeoutMs !== undefined && o.timeoutMs !== null) {
      const asked = Number(o.timeoutMs);
      if (Number.isFinite(asked)) return Math.max(MIN_CONFIRM_TIMEOUT_MS, Math.min(MAX_CONFIRM_TIMEOUT_MS, asked));
    }
    return o.retry ? RETRY_CONFIRM_TIMEOUT_MS : FIRST_CONFIRM_TIMEOUT_MS;
  }

  function needsTeacher(result) {
    const r = result || {};
    const code = String(r.code || '');
    return !!(r.manual === true || r.localUncertain || r.quarantined
      || MANUAL_CODES.indexOf(code) >= 0 || /^identity-/.test(code) || /^site-review-identity-/.test(code));
  }

  /**
   * attempts 是这次调用之前已经失败的次数；返回的 attempts 含本次失败。
   * action=settle：已成功，清掉重试状态；retry：可安全地再自动试；manual：停止自动重试，交老师。
   * 只有主进程落库和判断，渲染层不再自行决定“再试一次”的次数。
   */
  function decide(attempts, result) {
    const before = Math.max(0, Math.min(MAX_AUTO_ATTEMPTS - 1, Math.floor(Number(attempts) || 0)));
    if (!result || result.ok === true) return { action: 'settle', attempts: 0, manual: false, reason: 'verified' };
    const count = before + 1;
    if (needsTeacher(result)) {
      return { action: 'manual', attempts: count, manual: true, reason: 'requires-teacher' };
    }
    if (count >= MAX_AUTO_ATTEMPTS) {
      return { action: 'manual', attempts: count, manual: true, reason: 'attempts-exhausted' };
    }
    const delayMs = RETRY_DELAYS_MS[Math.min(count - 1, RETRY_DELAYS_MS.length - 1)];
    return {
      action: 'retry', attempts: count, manual: false,
      delayMs, reason: result.effect === 'none' ? 'safe-before-submit' : 'bounded-readback'
    };
  }

  return { FIRST_CONFIRM_TIMEOUT_MS, RETRY_CONFIRM_TIMEOUT_MS, MIN_CONFIRM_TIMEOUT_MS, MAX_CONFIRM_TIMEOUT_MS,
    MAX_AUTO_ATTEMPTS, RETRY_DELAYS_MS, MANUAL_CODES, confirmTimeoutMs, needsTeacher, decide };
});
