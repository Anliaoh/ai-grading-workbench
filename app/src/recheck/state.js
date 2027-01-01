/* 复核状态规则（纯函数）：批次的会话归属、应用去重键、二评待定统计。
 * 该文件不碰 DOM、文件或网络，主进程 require 与渲染器 <script> 共用同一份规则，
 * 防止两边对“哪份算待定”“哪份已应用”的判断漂移。 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RecheckState = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const PENDING_STATES = ['third-pending', 'teacher-confirm', 'undecided'];

  function batchSessionId(batch) {
    return batch && batch.sessionId ? String(batch.sessionId) : '';
  }

  function isForeignBatch(batch, session) {
    const owner = batchSessionId(batch);
    const sid = session && session.id ? String(session.id) : '';
    return !!(owner && sid && owner !== sid);
  }

  function applyKey(batchAt, no) {
    return `${String(batchAt || '')}|${String(no || '')}`;
  }

  function secondPendingInfo(records) {
    const pend = (Array.isArray(records) ? records : [])
      .filter(r => r && PENDING_STATES.includes(r.recheckState));
    const hardN = pend.filter(r => r.recheckScore == null).length;
    return { n: pend.length, hardN, disputeN: pend.length - hardN };
  }

  return { version: 1, PENDING_STATES, batchSessionId, isForeignBatch, applyKey, secondPendingInfo };
});
