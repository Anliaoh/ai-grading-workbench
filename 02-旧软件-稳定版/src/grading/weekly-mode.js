(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WeeklyMode = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function cleanText(value) { return String(value == null ? '' : value).trim(); }
  function questionKey(value) { return cleanText(value).replace(/^第/, '').replace(/题$/, '').replace(/\s+/g, ''); }

  // 周测不是把同一场的多题压进一套标准，而是同场多道彼此独立的题。
  // 这里只保存调度必需的结构；材料原文仍由调用方按题保存，不能共用一份评分标准。
  function normalizeWeeklyConfig(raw) {
    raw = raw && typeof raw === 'object' ? raw : {};
    if (!raw.enabled) return { ok: true, enabled: false, questions: [] };
    const source = Array.isArray(raw.questions) ? raw.questions : [];
    const questions = [];
    const seen = new Set();
    for (let i = 0; i < source.length; i++) {
      const q = source[i] || {};
      const no = questionKey(q.no != null ? q.no : q.selectedTaskNo);
      const key = questionKey(q.key || no);
      if (!no || !key) return { ok: false, error: `周测第${i + 1}项缺少题号` };
      if (seen.has(key)) return { ok: false, error: `周测题号重复：${no}` };
      seen.add(key);
      const total = Math.max(0, Math.floor(Number(q.totalPapers) || 0));
      const keepTail = Math.max(0, Math.floor(Number(q.keepTail) || 0));
      questions.push({
        key, no,
        title: cleanText(q.title) || `第${no}题`,
        totalPapers: total,
        keepTail,
        fullScore: q.fullScore == null || q.fullScore === '' ? null : Number(q.fullScore),
        rubric: cleanText(q.rubric),
        answer: cleanText(q.answer),
        original: cleanText(q.original),
        originalFiles: Array.isArray(q.originalFiles) ? q.originalFiles.slice() : [],
        answerFiles: Array.isArray(q.answerFiles) ? q.answerFiles.slice() : [],
        rubricFiles: Array.isArray(q.rubricFiles) ? q.rubricFiles.slice() : []
      });
    }
    if (questions.length < 2) return { ok: false, error: '周测至少需要两道题' };
    if (questions.length > 8) return { ok: false, error: '周测最多支持8道题' };
    return { ok: true, enabled: true, questions };
  }

  function paperQuestionKey(record, questions) {
    const title = cleanText(record && record.paperTitle);
    for (const q of questions) if (title === q.title || questionKey(title) === questionKey(q.no)) return q.key;
    return '';
  }

  // 过卷接到一份新原卷时先落在所属题；没有可识别题目标题的卷不能塞进任意一路。
  function admitPaper(question, record) {
    if (!question || !record) return { ok: false, code: 'missing' };
    const ownKey = questionKey(question.key);
    const already = questionKey(record.paperKey || '');
    if (already) {
      if (already !== ownKey) return { ok: false, code: 'question-mismatch' };
      return { ok: true, record: { ...record, paperKey: question.key } };
    }
    if (!paperQuestionKey(record, [question])) return { ok: false, code: 'paper-title-missing-or-unknown' };
    return { ok: true, record: { ...record, paperKey: question.key } };
  }

  // 给写回层的最后一道纯校验：带着别题 key 的结果必须被拒绝，不能只靠队列分路。
  function toWriteback(question, record, result) {
    const routed = routeResult(question, record, result);
    if (!routed.ok) return routed;
    return { ok: true, questionKey: routed.questionKey, questionNo: question.no, payload: { no: routed.no, score: routed.score } };
  }

  // 每道题必须有自己的已收总数和留尾线。不能拿五题合计套用单一 keepTail。
  function collectionState(question, records) {
    const list = (Array.isArray(records) ? records : []).filter(r => r && questionKey(r.paperKey || '') === questionKey(question.key));
    const collected = new Set();
    let read = 0;
    for (const r of list) {
      if (r.siteSubmitState === 'submitted') collected.add(String(r.no || ''));
      if (Number.isFinite(Number(r.collectCount))) read = Math.max(read, Number(r.collectCount));
    }
    const total = Math.max(0, Number(question.totalPapers) || 0);
    const keepTail = Math.min(total, Math.max(0, Number(question.keepTail) || 0));
    // 留尾是“尚未提交的最后 keepTail 份”；实际已提交数不能越过 total-keepTail。
    const target = Math.max(0, total - keepTail);
    return { collected: collected.size, read, total, keepTail, target, ready: collected.size >= target && target > 0 };
  }

  // 一条结果只能由其题目的标准解释。题号缺失/不符、卷号不属于该题都会拒绝，
  // 而不是退回旧的一题路径或把分数写到同场另一道题。
  function routeResult(question, record, result) {
    if (!question || !record || !result) return { ok: false, code: 'missing' };
    if (!questionKey(question.key) || questionKey(record.paperKey || '') !== questionKey(question.key)) return { ok: false, code: 'question-mismatch' };
    if (!record.no || cleanText(result.no) !== cleanText(record.no)) return { ok: false, code: 'paper-mismatch' };
    const score = Number(result.score);
    const fullScore = question.fullScore == null ? null : Number(question.fullScore);
    if (!Number.isFinite(score) || score < 0 || (fullScore != null && score > fullScore)) return { ok: false, code: 'score-out-of-range' };
    return { ok: true, questionKey: question.key, no: String(record.no), score };
  }

  // 周测按题分路：一题一路，第 i 题固定映射 i+1；每路独立总数与留尾。
  function buildWeeklyPlan(raw, records) {
    const cfg = normalizeWeeklyConfig(raw);
    if (!cfg.ok) return cfg;
    if (!cfg.enabled) return cfg;
    return { ok: true, enabled: true, lanes: cfg.questions.map((q, i) => ({ lane: i + 1, question: q, ...collectionState(q, records) })) };
  }

  // 周测看板：进度只认带所属题 key 的记录；一题的评分/写回绝不能计入另一题。
  function summarizeWeekly(raw, records) {
    const plan = buildWeeklyPlan(raw, records);
    if (!plan.ok || !plan.enabled) return plan;
    const list = Array.isArray(records) ? records : [];
    const lanes = plan.lanes.map(({ lane, question, ...state }) => {
      const own = list.filter(r => r && questionKey(r.paperKey || '') === questionKey(question.key));
      const written = own.filter(r => r.offlineState === 'rescored' && r.offlineProof && r.offlineProof.kind === 'writeback').length;
      const scored = own.filter(r => (r.offlineState === 'graded' || r.offlineState === 'rescored') && Number.isFinite(Number(r.offlineScore))).length;
      const pending = own.filter(r => r.offlineState === 'graded').length;
      const tailReserved = own.filter(r => r.siteSubmitState !== 'submitted').length;
      return { lane, key: question.key, no: question.no, title: question.title, fullScore: question.fullScore, ...state, tailReserved, scored, pending, written };
    });
    const overall = lanes.reduce((a, x) => ({
      target: a.target + x.target, collected: a.collected + x.collected, scored: a.scored + x.scored,
      pending: a.pending + x.pending, written: a.written + x.written, tailReserved: a.tailReserved + x.tailReserved
    }), { target: 0, collected: 0, scored: 0, pending: 0, written: 0, tailReserved: 0 });
    return { ok: true, enabled: true, lanes, overall, allCollected: lanes.every(x => x.ready) };
  }

  return { normalizeWeeklyConfig, questionKey, paperQuestionKey, admitPaper, collectionState, routeResult, toWriteback, buildWeeklyPlan, summarizeWeekly };
});
