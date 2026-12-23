/**
 * 回评写入的超时策略（纯函数，主进程和测试共用）。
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

  function confirmTimeoutMs(options) {
    const o = options || {};
    if (o.timeoutMs !== undefined && o.timeoutMs !== null) {
      const asked = Number(o.timeoutMs);
      if (Number.isFinite(asked)) return Math.max(MIN_CONFIRM_TIMEOUT_MS, Math.min(MAX_CONFIRM_TIMEOUT_MS, asked));
    }
    return o.retry ? RETRY_CONFIRM_TIMEOUT_MS : FIRST_CONFIRM_TIMEOUT_MS;
  }

  return { FIRST_CONFIRM_TIMEOUT_MS, RETRY_CONFIRM_TIMEOUT_MS, MIN_CONFIRM_TIMEOUT_MS, MAX_CONFIRM_TIMEOUT_MS, confirmTimeoutMs };
});
