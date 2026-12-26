(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('../grade-score-contract.js'));
  else root.GradingPointVote = factory(root.GradeScoreContract);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (Contract) {
  'use strict';
  const EPS = 1e-7;
  const round6 = n => Math.round(Number(n) * 1e6) / 1e6;
  const finite = n => typeof n === 'number' && Number.isFinite(n);
  const text = v => String(v == null ? '' : v).replace(/\s+/g, '');
  const sameNum = (a, b) => Math.abs(Number(a) - Number(b)) <= EPS;

  function prepareBase(points, rules) {
    if (!Array.isArray(points) || !points.length) return { ok: false, code: 'missing-base-points' };
    const seen = new Set();
    const base = [];
    let maxScore = 0;
    for (const p of points) {
      const id = p && p.id != null ? String(p.id).trim() : '';
      if (!id || seen.has(id)) return { ok: false, code: 'invalid-base-point-id' };
      const max = Number(p.max);
      const got = Number(p.got);
      if (!finite(max) || max <= 0 || !finite(got) || got < -EPS || got > max + EPS) {
        return { ok: false, code: 'invalid-base-point-score', id };
      }
      seen.add(id);
      maxScore += max;
      base.push({ id, max, got: round6(got), why: text(p.why) });
    }
    const scoreStep = Number(rules && rules.scoreStep) > 0 ? Number(rules.scoreStep) : 1;
    const native = { maxScore, scoreStep };
    const score = round6(base.reduce((sum, p) => sum + p.got, 0));
    const check = Contract.validateScoringResult({ score, points: base }, native);
    if (!check.ok) return { ok: false, code: 'invalid-base-vector:' + (check.code || 'unknown'), detail: check.message || '' };
    return { ok: true, points: base, score, rules: native };
  }

  // A positive numeric award with an explicit zero conclusion is an unambiguous
  // contradiction. For a zero award, only reject wholly positive explanations;
  // phrases such as “写成X得1分，否则不得分” are criteria, not an award.
  function reasonContradicts(got, why) {
    const t = text(why);
    if (!t) return false;
    if (got > EPS) {
      if (/(?:→|=>|->)\s*0(?:\.0+)?\s*分[。；;]?$/.test(t)) return true;
      if (/(?:^|[，,。；;：:])(?:不得分|不给分|不能得分|不予得分|未得分|得0分|给0分|计0分|判0分|记0分)(?:[，,。；;]|$)/.test(t)) return true;
      if (/(?:不得分|不给分|不能得分|不予得分|未得分|得0分|给0分|计0分|判0分|记0分)[。；;]?$/.test(t)) return true;
      return false;
    }
    const hasPositive = /(?:→|=>|->)\s*(?:[1-9]\d*(?:\.\d+)?|0?\.\d*[1-9]\d*)\s*分[。；;]?$/.test(t)
      || /(?:^|[，,。；;：:])(?:得|给|计|判|记)(?:[1-9]\d*(?:\.\d+)?|0?\.\d*[1-9]\d*)\s*分[。；;]?$/.test(t)
      || /(?:得|给|计|判|记)(?:[1-9]\d*(?:\.\d+)?|0?\.\d*[1-9]\d*)\s*分[。；;]?$/.test(t);
    const hasNegative = /(?:未|不得|不给|不能|不予|没有|无|0分|零分|空白|空缺|缺少|漏|不符|错误|不给分)/.test(t);
    return hasPositive && !hasNegative;
  }

  // Read one reviewer's vote. A reviewer must vote on the complete point vector.
  // The reported total is checked against both the vector and the same score
  // contract used for first grading. No total-only or partial-point vote is accepted.
  function readBallot(report, base, rules) {
    if (!report || typeof report !== 'object') return { ok: false, code: 'missing-ballot' };
    if (report.decidable === false) return { ok: false, code: 'undecidable', detail: text(report.doubt || report.why) };
    if (!Array.isArray(report.points)) return { ok: false, code: 'missing-full-point-votes' };
    if (report.points.length !== base.points.length) return { ok: false, code: 'point-count-mismatch' };
    const byId = new Map();
    for (const p of report.points) {
      const id = p && p.id != null ? String(p.id).trim() : '';
      if (!id || byId.has(id)) return { ok: false, code: 'invalid-ballot-point-id', id };
      byId.set(id, p);
    }
    const points = [];
    for (const expected of base.points) {
      const p = byId.get(expected.id);
      if (!p) return { ok: false, code: 'missing-point-vote', id: expected.id };
      const max = Number(p.max);
      if (!finite(max) || !sameNum(max, expected.max)) return { ok: false, code: 'point-max-changed', id: expected.id };
      const got = Number(p.got);
      if (!finite(got) || got < -EPS || got > expected.max + EPS) return { ok: false, code: 'invalid-point-score', id: expected.id };
      const why = text(p.why != null ? p.why : p.reason);
      if (!why) return { ok: false, code: 'missing-point-why', id: expected.id };
      if (reasonContradicts(got, why)) return { ok: false, code: 'why-contradicts-point-score', id: expected.id };
      points.push({ id: expected.id, max: expected.max, got: round6(got), why });
    }
    const score = round6(points.reduce((sum, p) => sum + p.got, 0));
    const reported = Number(report.score);
    if (report.score == null || !finite(reported)) return { ok: false, code: 'missing-reported-score' };
    if (!sameNum(reported, score)) return { ok: false, code: 'reported-score-mismatch', reported, pointSum: score };
    const check = Contract.validateScoringResult({ score, points }, rules || base.rules);
    if (!check.ok) return { ok: false, code: 'invalid-ballot:' + (check.code || 'unknown'), detail: check.message || '' };
    return { ok: true, points, score, why: text(report.why), doubt: text(report.doubt) };
  }

  function sameVector(aPoints, bPoints) {
    if (!Array.isArray(aPoints) || !Array.isArray(bPoints) || aPoints.length !== bPoints.length) return false;
    return aPoints.every((p, i) => p && bPoints[i] && p.id === bPoints[i].id && sameNum(p.got, bPoints[i].got));
  }

  function diffPoints(aPoints, bPoints) {
    if (!Array.isArray(aPoints) || !Array.isArray(bPoints)) return [];
    const ids = [];
    for (let i = 0; i < aPoints.length; i++) {
      const b = bPoints[i];
      if (!aPoints[i] || !b || aPoints[i].id !== b.id || !sameNum(aPoints[i].got, b.got)) ids.push(aPoints[i] ? aPoints[i].id : String(i));
    }
    return ids;
  }

  const CN_DIGITS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
  function chineseNumber(n) {
    const value = Math.max(1, Math.floor(Number(n) || 0));
    if (value < 10) return CN_DIGITS[value];
    if (value < 20) return '十' + (value === 10 ? '' : CN_DIGITS[value - 10]);
    if (value < 100) return CN_DIGITS[Math.floor(value / 10)] + '十' + (value % 10 ? CN_DIGITS[value % 10] : '');
    return String(value);
  }

  // The stored/displayed reason has one stable shape. Reviewers only describe
  // what the student wrote; the software adds the ordinal and the outcome so a
  // model cannot emit “得1分” for a zero-got point or use varied formatting.
  function cleanPointSummary(why, got) {
    let s = String(why == null ? '' : why).replace(/\s+/g, ' ').trim();
    s = s.replace(/^(?:得分点|评分点|采分点)\s*[0-9一二三四五六七八九十]+\s*[：:、.．)）\-—]*\s*/, '');
    s = s.replace(/\s*(?:→|=>|->)\s*/g, '，').replace(/，{2,}/g, '，');
    for (let i = 0; i < 3; i++) {
      const before = s;
      s = s.replace(/[，,；;。\s]*(?:故|因此|所以|因而)?\s*(?:不得分|不给分|不能得分|不予得分|未得分|得\s*0\s*分|给\s*0\s*分|计\s*0\s*分|判\s*0\s*分|记\s*0\s*分|零分)\s*[。；;!！]?$/g, '');
      s = s.replace(/[，,；;。\s]*(?:故|因此|所以|因而)?\s*(?:应|可|给|计|判|记|得|扣)?\s*\d+(?:\.\d+)?\s*分\s*[。；;!！]?$/g, '');
      s = s.replace(/[，,；;。\s]+$/, '').trim();
      if (s === before) break;
    }
    if (!s || /^(?:未作答|不得分|未得分|0分|零分)$/.test(s)) {
      s = got > EPS ? '已写出相应得分依据' : '未见有效作答内容';
    }
    return s;
  }

  function formatPointReason(points) {
    const rows = Array.isArray(points) ? points : [];
    if (!rows.length) return '';
    return rows.map((p, i) => {
      const got = Number(p && p.got);
      const outcome = got > EPS ? `得${String(round6(got))}分` : '不得分';
      return `得分点${chineseNumber(i + 1)}：${cleanPointSummary(p && (p.why || p.reason), got)}，${outcome}`;
    }).join('；') + '。';
  }

  // Per-point majority. The first reviewer's vector is one vote, not the answer
  // key. A bare total contributes no votes. With three complete vectors, each
  // point adopts the value held by at least two reviewers; no majority means the
  // paper is returned to the teacher. Two matching first/second vectors already
  // form a majority without a third vote.
  function decide(base, second, third) {
    // Stored pointReview.second is a plain complete vector; freshly read
    // ballots also carry {ok:true}. Both are votes. Only an explicitly invalid
    // ballot is ignored. Dropping the stored shape made first/third
    // disagreements look undecidable even when second and third agreed.
    const ballot = x => x && x.ok !== false && Array.isArray(x.points) ? x : null;
    const s = ballot(second);
    const t = ballot(third);
    const votes = [];
    const undecided = [];
    let allDecided = true;
    for (const bp of base.points) {
      const entries = [{ source: 'first', got: bp.got, why: bp.why }];
      const sp = s ? s.points.find(p => p.id === bp.id) : null;
      const tp = t ? t.points.find(p => p.id === bp.id) : null;
      if (sp) entries.push({ source: 'second', got: sp.got, why: sp.why });
      if (tp) entries.push({ source: 'third', got: tp.got, why: tp.why });
      const groups = [];
      for (const e of entries) {
        let g = groups.find(x => sameNum(x.got, e.got));
        if (!g) { g = { got: e.got, count: 0, entries: [] }; groups.push(g); }
        g.count++; g.entries.push(e);
      }
      const win = groups.find(g => g.count >= 2);
      votes.push({ id: bp.id, max: bp.max, entries: entries.map(e => ({ source: e.source, got: e.got })), winner: win ? win.got : null });
      if (!win) { allDecided = false; undecided.push(bp.id); }
    }
    if (!allDecided) return { ok: false, code: 'no-point-majority', undecided, votes };
    const points = base.points.map((bp, i) => {
      const v = votes[i];
      const winners = v.entries.filter(e => sameNum(e.got, v.winner));
      // Prefer a newly returned reviewer's explanation over replaying the
      // original (possibly inconsistent) rationale.
      const chosen = [...winners].reverse().find(e => e.source === 'third')
        || [...winners].reverse().find(e => e.source === 'second') || winners[0];
      return { id: bp.id, max: bp.max, got: v.winner, why: chosen && chosen.why ? chosen.why : bp.why };
    });
    const score = round6(points.reduce((sum, p) => sum + p.got, 0));
    const check = Contract.validateScoringResult({ score, points }, base.rules);
    if (!check.ok) return { ok: false, code: 'majority-result:' + (check.code || 'unknown'), undecided: base.points.map(p => p.id), votes };
    return { ok: true, score, points, votes, undecided: [] };
  }

  return { prepareBase, readBallot, reasonContradicts, sameVector, diffPoints, decide, cleanPointSummary, formatPointReason };
});
