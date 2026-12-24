/* 过卷收据：只回答一件事——交零分前后，网站是否恰好新增了这一名学生的记录。
 * 基线随本地答卷落盘。进程在点击提交后的任何时刻中断，都可以重新盘点后认领；
 * 不再用 URL 变化、计数提示或重新提交来猜结果。 */
(function (root, factory) {
  var identity = root.SiteReviewIdentity || (typeof require === 'function' ? require('../site-review-identity.js') : null);
  var api = factory(identity);
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.CollectReceipt = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (Identity) {
  'use strict';
  function prepare(beforeRows, beforeReadCount, at) {
    if (!Identity) return { ok: false, code: 'identity-module-missing', error: '缺少身份核对模块' };
    var check = Identity.bindNewRow(beforeRows, beforeRows);
    // 同一份快照比较必然“没有新增”。若返回其它错误，说明基线不完整、分数无效或有重复身份。
    if (check.ok || check.code !== 'no-new-row') return { ok: false, code: check.code || 'baseline-invalid', error: check.error || '阅卷记录基线无效' };
    return { ok: true, receipt: { version: 1, phase: 'prepared', preparedAt: String(at || new Date().toISOString()), beforeReadCount: Math.max(0, Number(beforeReadCount) || 0), beforeRows: beforeRows.map(function (r) { return { id: r.id, userCode: r.userCode, totalScore: Number(r.totalScore) }; }) } };
  }
  function classify(receipt, afterRows) {
    if (!receipt || receipt.version !== 1 || !Array.isArray(receipt.beforeRows)) return { status: 'blocked', code: 'receipt-invalid', error: '过卷收据缺失或损坏，不能确认网站结果' };
    if (receipt.phase === 'accepted' || receipt.phase === 'done') {
      var bound = Identity.verifyBoundRow(afterRows, receipt.identity);
      return bound.ok ? { status: 'accepted', identity: { id: receipt.identity.id, userCode: receipt.identity.userCode }, readCount: Array.isArray(afterRows) ? afterRows.length : 0 } : { status: 'blocked', code: bound.code || 'identity-missing', error: bound.error || '已交卷学生不在网站记录中' };
    }
    if (receipt.phase !== 'prepared') return { status: 'blocked', code: 'receipt-' + receipt.phase, error: '这份过卷收据已经停止或损坏' };
    var diff = Identity.bindNewRow(receipt.beforeRows, afterRows);
    if (diff.ok) return { status: 'accepted', identity: diff.identity, readCount: afterRows.length };
    if (diff.code === 'no-new-row') return { status: 'pending', code: diff.code, readCount: Array.isArray(afterRows) ? afterRows.length : 0 };
    return { status: 'blocked', code: diff.code, error: diff.error };
  }
  return { prepare: prepare, classify: classify };
});
