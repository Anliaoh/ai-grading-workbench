/**
 * 评分口径契约（纯函数；主进程校验 AI 草案 / 结果，测试共用）。
 *
 * 分数只有一个量纲：工作台配置的满分。原始答案的每个得分点值多少分，
 * 汇总后就必须等于这个满分；每份卷的 points 汇总也必须等于 score。
 * AI 不得把 12 分制折算成 1 分制，软件也不得静默截断越界分数或不一致的点分。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.GradeScoreContract = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const SCHEMA_VERSION = 2;
  const EPS = 1e-6;

  function finite(v) {
    if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  function isStepMultiple(value, step) {
    if (step == null) return true;
    if (!(step > 0)) return false;
    const q = value / step;
    return Math.abs(q - Math.round(q)) < 1e-7;
  }

  /** 校验 AI 交来的标准是否仍是原始分值，而不是擅自归一化后的分值。 */
  function validateDraftScale(draft, cfg) {
    const c = cfg || {};
    if (!draft || typeof draft !== 'object' || Array.isArray(draft)) return { ok: false, error: '文件不是 JSON 对象' };
    const maxScore = finite(c.maxScore);
    const scoreStep = finite(c.scoreStep);
    if (!(maxScore > 0)) return { ok: false, error: '工作台配置 maxScore 无效，不能接收评分标准' };
    if (!(scoreStep > 0)) return { ok: false, error: '工作台配置 scoreStep 无效，不能接收评分标准' };
    const originalMaxScore = finite(draft.originalMaxScore);
    if (!(originalMaxScore > 0)) {
      return { ok: false, error: 'rubric.ai.json 缺少 originalMaxScore：请按原始答案标明原卷本题满分，不得提交折算后的分值' };
    }
    if (Math.abs(originalMaxScore - maxScore) > EPS) {
      return { ok: false, error: `原题满分 ${originalMaxScore} 与工作台满分 ${maxScore} 不一致。不得把 ${originalMaxScore} 分制折算成 ${maxScore} 分制；请修正配置或按原始分值提交评分标准` };
    }
    const draftStep = finite(draft.scoreStep);
    if (draftStep === null || Math.abs(draftStep - scoreStep) > EPS) {
      return { ok: false, error: `AI 草案 scoreStep=${draft.scoreStep == null ? '（缺失）' : draft.scoreStep} 与工作台步长 ${scoreStep} 不一致` };
    }
    if (!isStepMultiple(maxScore, scoreStep)) {
      return { ok: false, error: `工作台满分 ${maxScore} 不是步长 ${scoreStep} 的整数倍` };
    }
    return { ok: true, originalMaxScore, scoreStep, maxScore };
  }

  /** 已落盘的标准也必须通过新契约，旧版未声明原始满分的回执一律失效。 */
  function isAcceptedScale(record, cfg) {
    const d = record || {};
    const c = cfg || {};
    const maxScore = finite(c.maxScore);
    if (Number(d.schemaVersion) !== SCHEMA_VERSION) return false;
    if (!(finite(d.originalMaxScore) > 0) || !(finite(d.maxScore) > 0)) return false;
    if (Math.abs(finite(d.originalMaxScore) - finite(d.maxScore)) > EPS) return false;
    if (Math.abs(finite(d.originalMaxScore) - maxScore) > EPS || Math.abs(finite(d.maxScore) - maxScore) > EPS) return false;
    if (Math.abs(finite(d.scoreStep) - finite(c.scoreStep)) > EPS) return false;
    return true;
  }

  /**
   * 校验一条真实判分。points 必须完整，分数必须同时满足：
   * - 在 [0, maxScore] 内且对齐 scoreStep；
   * - 每个点 max/got 合法，got 不被静默截断或补零；
   * - 所有点 max 之和等于满分（原始分制，不允许缩小量纲）；
   * - score 等于所有点 got 之和（不允许另行折算）。
   */
  function validateScoringResult(result, rules) {
    const x = result || {};
    const r = rules || {};
    const maxScore = finite(r.maxScore);
    const scoreStep = finite(r.scoreStep);
    if (!(maxScore > 0)) return { ok: false, code: 'invalid-max-score', error: '工作台满分无效，拒绝入账' };
    if (!(scoreStep > 0)) return { ok: false, code: 'invalid-score-step', error: '工作台步长无效，拒绝入账' };
    const score = finite(x.score);
    if (score === null) return { ok: false, code: 'missing-score', error: '没有可核对的数值分数' };
    if (score < -EPS || score > maxScore + EPS) {
      return { ok: false, code: 'score-out-of-range', error: `得分 ${score} 超出满分 ${maxScore}，不得截断入账` };
    }
    if (!isStepMultiple(score, scoreStep)) {
      return { ok: false, code: 'score-off-step', error: `得分 ${score} 不是步长 ${scoreStep} 的整数倍` };
    }
    if (!Array.isArray(x.points) || !x.points.length) {
      return { ok: false, code: 'missing-points', error: '分数行没有逐得分点 points；不得只报一个无法核对的总分' };
    }
    if (x.points.length > 30) return { ok: false, code: 'too-many-points', error: '得分点超过 30 个，拒绝入账' };
    const points = [];
    for (let i = 0; i < x.points.length; i++) {
      const p = x.points[i];
      if (!p || typeof p !== 'object' || Array.isArray(p)) return { ok: false, code: 'invalid-point', error: `points[${i}] 不是得分点对象` };
      const mx = finite(p.max);
      const got = finite(p.got);
      if (!(mx > 0)) return { ok: false, code: 'invalid-point-max', error: `points[${i}].max 必须大于 0` };
      if (got === null) return { ok: false, code: 'invalid-point-got', error: `points[${i}].got 缺失或不是数字` };
      if (got < -EPS || got > mx + EPS) return { ok: false, code: 'point-got-out-of-range', error: `points[${i}] got=${got} 超出 max=${mx}，不得截断入账` };
      points.push({ max: mx, got });
    }
    const totalMax = points.reduce((s, p) => s + p.max, 0);
    const totalGot = points.reduce((s, p) => s + p.got, 0);
    if (Math.abs(totalMax - maxScore) > EPS * Math.max(1, maxScore)) {
      return { ok: false, code: 'point-max-scale-mismatch', error: `逐点满分合计 ${totalMax} 与工作台满分 ${maxScore} 不一致（疑似把原始分制折算成小分制）。拒绝入账` };
    }
    if (Math.abs(totalGot - score) > EPS * Math.max(1, maxScore)) {
      return { ok: false, code: 'point-sum-score-mismatch', error: `逐点得分合计 ${totalGot} 与总分 ${score} 不一致（疑似把原始分折算成小分制）。拒绝入账` };
    }
    return { ok: true, score, totalMax, totalGot };
  }

  /**
   * 一评算术归一：逐点 max/got 本身合法且满点合计正确时，总分是派生值，
   * 以全部 got 的合计为准。模型先凭整体印象写出的 score 若加不回去，只纠正
   * 这处加法并留下 corrected/reportedScore；不修改任何一个点的得分或分值。
   *
   * 这是入账时的单向归一，不用于回评票：回评票仍走 validateScoringResult，
   * 报告总分与逐点投票不一致时拒收，避免用算术掩盖评分意见分歧。
   */
  function reconcileScoringResult(result, rules) {
    const x = result || {};
    const strict = validateScoringResult(x, rules);
    if (strict.ok) {
      return { ...strict, reportedScore: strict.score, corrected: false };
    }
    // 只有“逐点向量能独立通过原始分制契约，只是模型自报总分不合契约”才纠正。
    // 量纲/满点/单点越界/缺少点分等错误不能被合计掩盖，仍原样拒绝。
    const arithmeticallyFixable = ['point-sum-score-mismatch', 'score-out-of-range', 'score-off-step'];
    if (!arithmeticallyFixable.includes(strict.code) || !Array.isArray(x.points) || !x.points.length) return strict;
    const gotValues = x.points.map(p => finite(p && p.got));
    if (gotValues.some(v => v === null)) return strict;
    const derivedScore = Math.round(gotValues.reduce((sum, v) => sum + v, 0) * 1e6) / 1e6;
    const derived = validateScoringResult({ score: derivedScore, points: x.points }, rules);
    if (!derived.ok) return strict;
    return {
      ...derived,
      reportedScore: finite(x.score),
      corrected: true,
      correction: { from: finite(x.score), to: derived.score, field: 'score' },
    };
  }

  return { SCHEMA_VERSION, EPS, validateDraftScale, isAcceptedScale, validateScoringResult, reconcileScoringResult };
});
