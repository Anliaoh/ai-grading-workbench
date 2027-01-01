/**
 * 复核改分的安全边界：AI 提出的是“某个得分点从几分改为几分”，
 * 不是整卷裸总分。任何缺少可核对点证据的改分都退回老师。
 * 纯函数模块，主进程和测试共用；不读写任何文件。
 */
(function (root, factory) {
  const contract = (typeof module !== 'undefined' && module.exports)
    ? require('./grade-score-contract.js') : root.GradeScoreContract;
  const api = factory(contract);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.GradingRecheckPointRepair = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (contract) {
  'use strict';
  const EPS = 1e-6;
  function num(v) {
    if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  function rulesForRecord(rec, cfg) {
    const points = Array.isArray(rec && rec.points) ? rec.points : [];
    const sumMax = points.reduce((n, p) => n + (num(p && p.max) || 0), 0);
    const fallback = num(rec && rec.maxScore) || num(cfg && cfg.maxScore);
    return { maxScore: sumMax > 0 ? sumMax : fallback, scoreStep: num(cfg && cfg.scoreStep) || 1 };
  }
  /** 只允许“未出分、非教师定分、仅点总不一致”的原始结果进入复核自动补齐。 */
  function canRepairMismatchedTotal(rec) {
    const r = rec || {};
    const err = r.gradeContractError || {};
    return !!(r.offlineState === 'undecided' && r.score == null && r.offlineScore == null
      && r.recheckState === 'undecided' && !(r.offlineResolvedBy === '教师' || /^教师/.test(String(r.source || '')))
      && err.code === 'point-sum-score-mismatch' && num(err.rejectedScore) !== null
      && Array.isArray(r.offlineRawPoints) && r.offlineRawPoints.length > 0
      && !r.rejectedTotalRepairFailure);
  }
  function reject(code, error, result) {
    return { changed: false, code, error, result, score: result ? result.score : null, points: result ? result.points : null };
  }
  function pointReport(points) {
    if (!Array.isArray(points) || !points.length) return [];
    return points.map(p => ({ id: String(p && p.id || ''), max: num(p && p.max), got: num(p && p.got) }));
  }
  /**
   * result 是原判（必须本来就可由逐点核对）；report 是复核意见。
   * 点 id 必须唯一命中，max 不允许改，其他点的 max/got 一律保持原值。
   */
  function repairByPoint(result, report, rules) {
    const base = result && typeof result === 'object' ? result : {};
    if (!contract || typeof contract.validateScoringResult !== 'function') return reject('contract-unavailable', '评分契约模块不可用', result);
    const baseCheck = contract.validateScoringResult(base, rules);
    if (!baseCheck.ok) return reject('original-inconsistent:' + baseCheck.code, '原判逐点分本身不自洽，不能把单点分当总分：' + baseCheck.error, result);
    const p = report && report.point;
    if (!p || typeof p !== 'object' || Array.isArray(p)) return reject('missing-structured-point', '复核改分缺少可核对的得分点，交老师定分', result);
    const id = String(p.id == null ? '' : p.id).trim();
    const max = num(p.max), got = num(p.got);
    if (!id || max === null || got === null) return reject('invalid-structured-point', '得分点缺少 id、满分或实际得分，交老师定分', result);
    const idxs = [];
    (base.points || []).forEach((x, i) => { if (String(x && x.id == null ? '' : x.id).trim() === id) idxs.push(i); });
    if (idxs.length !== 1) return reject('point-not-unique', '得分点 id 未唯一命中，交老师定分', result);
    const idx = idxs[0], old = base.points[idx];
    if (Math.abs(Number(old.max) - max) > EPS) return reject('point-max-changed', '不得在复核中改动得分点满分，交老师定分', result);
    if (got < -EPS || got > max + EPS) return reject('point-got-out-of-range', '得分点实际得分超出该点满分，交老师定分', result);
    const points = base.points.map((x, i) => i === idx ? Object.assign({}, x, { got }) : Object.assign({}, x));
    const score = points.reduce((n, x) => n + Number(x.got), 0);
    const reported = report && num(report.score);
    if (reported === null || Math.abs(reported - score) > EPS) {
      return reject('reported-score-mismatch', '复核报的整卷总分不等于改点后的逐点合计，交老师定分', result);
    }
    const candidate = Object.assign({}, base, { score, points });
    const checked = contract.validateScoringResult(candidate, rules);
    if (!checked.ok) return reject('invalid-repaired-result:' + checked.code, '改点后的逐点分不满足评分契约，交老师定分', result);
    const same = Math.abs(Number(old.got) - got) < EPS && Math.abs(Number(base.score) - score) < EPS;
    return { changed: !same, unchanged: same, result: same ? result : candidate, score, points, point: { id, max, got } };
  }
  /**
   * 原始 AI 判分只有“总分≠逐点合计”这一种错误时，允许复核修正它：
   * 原始各点（含满分、范围、量纲）必须本来有效；复核可仅把总分改回逐点合计，
   * 或同时给一个有证据的单点修正，使新总分=修后逐点合计。
   * 原判自洽的卷不走这里；任何别的契约错误、裸总分猜改点仍一律拒绝。
   */
  function repairMismatchedTotal(result, report, rules) {
    const base = result && typeof result === 'object' ? result : {};
    if (!contract || typeof contract.validateScoringResult !== 'function') return reject('contract-unavailable', '评分契约模块不可用', result);
    const baseCheck = contract.validateScoringResult(base, rules);
    if (baseCheck.ok) return reject('original-not-mismatched', '原判总分与逐点合计本来一致，不能用错配修复通道改分', result);
    if (baseCheck.code !== 'point-sum-score-mismatch') return reject('original-inconsistent:' + baseCheck.code, '原判不是仅总分与逐点合计不一致，交老师定分', result);
    const score = num(report && report.score);
    if (score === null) return reject('missing-reported-score', '复核改分缺少有效总分，交老师定分', result);
    const points = base.points.map(x => Object.assign({}, x));
    const oldSum = points.reduce((n, x) => n + Number(x.got), 0);
    const rawPoint = report && report.point;
    let point = null;
    if (rawPoint && typeof rawPoint === 'object' && !Array.isArray(rawPoint)) {
      const id = String(rawPoint.id == null ? '' : rawPoint.id).trim();
      const max = num(rawPoint.max), got = num(rawPoint.got);
      if (!id || max === null || got === null) return reject('invalid-structured-point', '复核改分缺少有效的点 id、满分或实际得分，交老师定分', result);
      const idxs = [];
      points.forEach((x, i) => { if (String(x && x.id == null ? '' : x.id).trim() === id) idxs.push(i); });
      if (idxs.length !== 1) return reject('point-not-unique', '复核改分命中的得分点不存在或不唯一，交老师定分', result);
      const idx = idxs[0], old = points[idx];
      if (Math.abs(Number(old.max) - max) > EPS) return reject('point-max-changed', '复核不得改动得分点满分，交老师定分', result);
      if (got < -EPS || got > max + EPS) return reject('point-got-out-of-range', '复核给出的单点得分超出该点满分，交老师定分', result);
      points[idx] = Object.assign({}, old, { got });
      point = { id, max, got };
    } else if (rawPoint != null) {
      return reject('invalid-structured-point', '复核改分的得分点结构不合法，交老师定分', result);
    }
    const newSum = points.reduce((n, x) => n + Number(x.got), 0);
    if (!point && Math.abs(score - oldSum) > EPS) {
      return reject('missing-structured-point', '复核改分需要修正得分点但没有给可核对的点证据；只改总分时新总分必须等于原始逐点合计', result);
    }
    if (Math.abs(score - newSum) > EPS) return reject('reported-score-mismatch', '复核总分既不等于原始逐点合计，也不等于单点修正后的合计，交老师定分', result);
    const candidate = Object.assign({}, base, { score, points });
    const checked = contract.validateScoringResult(candidate, rules);
    if (!checked.ok) return reject('invalid-repaired-result:' + checked.code, '修正后的逐点分不满足评分契约，交老师定分', result);
    return {
      changed: true, correctedTotalOnly: !point, result: candidate, score, points, point,
      fromRejectedScore: num(base.score), fromPointSum: oldSum
    };
  }
  /** 三评只能采用二评明确保存并经原判校验的点变更；只有数字多数决不直接改分。 */
  function applyThirdPointChange(result, prior, winner, rules) {
    const w = num(winner);
    if (w === null || !prior || typeof prior !== 'object') return reject('missing-third-point-evidence', '三评只有裸总分，没有二评已保存的结构化点变更，交老师定分', result);
    return repairByPoint(result, { point: prior.point || prior, score: w }, rules);
  }
  return { rulesForRecord, pointReport, canRepairMismatchedTotal, repairByPoint, repairMismatchedTotal, applyThirdPointChange };
});
