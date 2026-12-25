/* 零分直通：网站回评的 0 分占位已经被 AI 合法判为终分 0。
 *
 * 只有同时具备「逐份采集回执」+「首次合法零分判定」的记录才能结清：
 * 不访问网站、不重开回评、不伪造 writeback；最终仍进入 rescored 终态，
 * 计入已录入，但真实写入速度统计会排除它。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./state.js'),
      require('./machine.js'),
      require('../grade-score-contract.js')
    );
  } else {
    root.ZeroPlaceholder = factory(root.GradingState, root.GradingMachine, root.GradeScoreContract);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (State, Machine, Contract) {
  'use strict';
  const KIND = 'collect-zero';

  function isConfirmedReceipt(r) {
    if (!r || r.collectByCount !== true || r.siteSubmitted !== true || r.siteSubmitState !== 'submitted') return false;
    const c = r.collectCount;
    if (!c || typeof c !== 'object') return false;
    if (!Number.isInteger(c.baseline) || c.baseline < 0 || c.readCount !== c.baseline + 1) return false;
    const prepared = Date.parse(c.preparedAt || '');
    const confirmed = Date.parse(c.confirmedAt || '');
    const submitted = Date.parse(r.submittedAt || '');
    return Number.isFinite(prepared) && Number.isFinite(confirmed) && prepared <= confirmed && submitted === confirmed;
  }

  function isEligible(r, cfg) {
    if (!r || r.offlineState !== 'graded') return false;
    if (r.offlineScore === null || r.offlineScore === undefined || r.offlineScore === '' || Number(r.offlineScore) !== 0) return false;
    if (Machine.generation(r) !== 2) return false;
    if (r.offlineProof != null || r.offlineRescoredAt != null || r.zeroPlaceholderFinalizedAt != null) return false;
    if (r.hard || r.pendingReview || r.offlineResolvedBy != null || /教师/.test(String(r.source || ''))) return false;
    if (r.tailDirect || r.tailPred || r.tailConfirm) return false;
    if (r.writebackRetry || r.writebackQuarantine || r.writebackManualReview || r.writebackPending) return false;
    if (!Array.isArray(r.offlineRawPoints) || !r.offlineRawPoints.length) return false;
    const verdict = Contract.validateScoringResult({ score: r.offlineScore, points: r.offlineRawPoints }, {
      maxScore: cfg && cfg.maxScore, scoreStep: cfg && cfg.scoreStep
    });
    if (!verdict.ok || verdict.score !== 0) return false;
    return isConfirmedReceipt(r);
  }

  function settle(r, cfg, at) {
    if (!isEligible(r, cfg)) return { ok: false, changed: false, ignored: true, reason: 'zero-placeholder-ineligible', kind: KIND };
    const c = r.collectCount;
    const res = Machine.apply(r, {
      type: 'zero-placeholder', at: at || new Date().toISOString(), generation: Machine.generation(r),
      receipt: { baseline: c.baseline, readCount: c.readCount, confirmedAt: c.confirmedAt }
    });
    return Object.assign({}, res, { kind: KIND });
  }

  return { KIND: KIND, isConfirmedReceipt: isConfirmedReceipt, isEligible: isEligible, settle: settle };
});
