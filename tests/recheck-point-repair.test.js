const test = require('node:test');
const assert = require('node:assert/strict');
const repair = require('../02-旧软件-稳定版/src/recheck-point-repair.js');

const rules = { maxScore: 5, scoreStep: 0.5 };
const base = () => ({ score: 5, points: [
  { id: 'p1', max: 2, got: 2, why: '原判' },
  { id: 'p2', max: 2, got: 2, why: '原判' },
  { id: 'p3', max: 1, got: 1, why: '原判' }
] });

test('只修改唯一命中的得分点，总分按剩余点重新求和', () => {
  const original = base();
  const out = repair.repairByPoint(original, { score: 3, point: { id: 'p2', max: 2, got: 0 } }, rules);
  assert.equal(out.changed, true);
  assert.equal(out.score, 3);
  assert.deepEqual(out.points.map(p => p.got), [2, 0, 1]);
  assert.equal(out.points[0].why, '原判');
  assert.deepEqual(original, base(), '不得修改原判对象');
});

test('只有裸总分的同类卷复核不能改分', () => {
  for (const report of [{ score: 0 }, { score: 1, point: null }, { score: 1, point: 'p2' }, null]) {
    const original = base();
    const out = repair.repairByPoint(original, report, rules);
    assert.equal(out.changed, false);
    assert.match(out.code, /missing-structured-point/);
    assert.equal(out.result, original);
  }
});

test('未知、重复或试图改满分的点一律拒绝', () => {
  let out = repair.repairByPoint(base(), { score: 4, point: { id: 'p9', max: 2, got: 1 } }, rules);
  assert.equal(out.code, 'point-not-unique');
  const dup = base();
  dup.points[1].id = 'p1';
  out = repair.repairByPoint(dup, { score: 4, point: { id: 'p1', max: 2, got: 1 } }, rules);
  assert.equal(out.code, 'point-not-unique');
  out = repair.repairByPoint(base(), { score: 4, point: { id: 'p2', max: 1, got: 1 } }, rules);
  assert.equal(out.code, 'point-max-changed');
});

test('非法点分、错报总分、非步长均不静默修正，退回老师', () => {
  for (const p of [{ id: 'p2', max: 2, got: -1 }, { id: 'p2', max: 2, got: 3 }, { id: 'p2', max: 2, got: 'x' }]) {
    const out = repair.repairByPoint(base(), { score: 2, point: p }, rules);
    assert.equal(out.changed, false);
  }
  let out = repair.repairByPoint(base(), { score: 4, point: { id: 'p2', max: 2, got: 0 } }, rules);
  assert.equal(out.code, 'reported-score-mismatch');
  const decimal = { score: 2, points: [{ id: 'a', max: 1, got: 1 }, { id: 'b', max: 1, got: 1 }] };
  out = repair.repairByPoint(decimal, { score: 1.3, point: { id: 'a', max: 1, got: 0.3 } }, { maxScore: 2, scoreStep: 0.5 });
  assert.equal(out.changed, false);
  assert.match(out.code, /invalid-repaired-result:score-off-step/);
});

test('原判已点总不一致时不能用单点复核掩盖旧错误', () => {
  const broken = { score: 1, points: [{ id: 'a', max: 2, got: 2 }, { id: 'b', max: 2, got: 2 }] };
  const out = repair.repairByPoint(broken, { score: 3, point: { id: 'b', max: 2, got: 1 } }, { maxScore: 4, scoreStep: 0.5 });
  assert.equal(out.changed, false);
  assert.equal(out.code, 'original-inconsistent:point-sum-score-mismatch');
});

test('三评只有数字或与二评保存的点变更不一致时不直接改分', () => {
  const original = { score: 2, points: [{ id: 'a', max: 2, got: 2 }, { id: 'b', max: 1, got: 0 }] };
  let out = repair.applyThirdPointChange(original, null, 3, { maxScore: 3, scoreStep: 0.5 });
  assert.equal(out.changed, false);
  out = repair.applyThirdPointChange(original, { point: { id: 'b', max: 1, got: 1 } }, 2, { maxScore: 3, scoreStep: 0.5 });
  assert.equal(out.code, 'reported-score-mismatch');
  out = repair.applyThirdPointChange(original, { point: { id: 'b', max: 1, got: 1 } }, 3, { maxScore: 3, scoreStep: 0.5 });
  assert.equal(out.changed, true);
  assert.equal(out.score, 3);
  assert.deepEqual(out.points.map(p => p.got), [2, 1]);
});

test('评分量纲取原判逐点满分之和，不因配置被折算成1分制而误判', () => {
  const rec = { points: [{ id: 'a', max: 2, got: 0 }, { id: 'b', max: 11, got: 2 }] };
  assert.deepEqual(repair.rulesForRecord(rec, { maxScore: 1, scoreStep: 0.5 }), { maxScore: 13, scoreStep: 0.5 });
});

test('原始分只有总分≠逐点合计时，复核可用结构化单点修正直接补齐总分', () => {
  const rules12 = { maxScore: 12, scoreStep: 1 };
  const original = { score: 8, points: [
    { id: 'a', max: 2, got: 2, why: '原判' }, { id: 'b', max: 2, got: 2 },
    { id: 'c', max: 2, got: 2 }, { id: 'd', max: 2, got: 1 }, { id: 'e', max: 2, got: 2 }, { id: 'f', max: 2, got: 0 }
  ] };
  const out = repair.repairMismatchedTotal(original, { score: 8, point: { id: 'e', max: 2, got: 1 } }, rules12);
  assert.equal(out.changed, true);
  assert.equal(out.correctedTotalOnly, false);
  assert.equal(out.fromRejectedScore, 8);
  assert.equal(out.fromPointSum, 9);
  assert.equal(out.score, 8);
  assert.deepEqual(out.points.map(p => p.got), [2, 2, 2, 1, 1, 0]);
  assert.equal(out.points[0].why, '原判');
  assert.equal(original.score, 8);
  assert.equal(original.points[4].got, 2, '不得修改原判对象');
  const raised = repair.repairMismatchedTotal({
    score: 9, points: [{ id: 'a', max: 2, got: 2 }, { id: 'b', max: 2, got: 2 }, { id: 'c', max: 2, got: 0 }, { id: 'd', max: 2, got: 2 }, { id: 'e', max: 2, got: 1 }, { id: 'f', max: 2, got: 0 }]
  }, { score: 9, point: { id: 'c', max: 2, got: 2 } }, rules12);
  assert.equal(raised.changed, true);
  assert.equal(raised.score, 9);
  assert.deepEqual(raised.points.map(p => p.got), [2, 2, 2, 2, 1, 0]);
});

test('错配修复可仅纠正总分，但不得无点证据猜改，也不得放宽其他错误', () => {
  const rules4 = { maxScore: 4, scoreStep: 0.5 };
  const original = { score: 4, points: [{ id: 'a', max: 2, got: 2 }, { id: 'b', max: 2, got: 1 }] };
  let out = repair.repairMismatchedTotal(original, { score: 3 }, rules4);
  assert.equal(out.changed, true);
  assert.equal(out.correctedTotalOnly, true);
  assert.equal(out.score, 3);
  assert.equal(out.point, null);
  out = repair.repairMismatchedTotal(original, { score: 2 }, rules4);
  assert.equal(out.changed, false);
  assert.equal(out.code, 'missing-structured-point');
  out = repair.repairMismatchedTotal(original, { score: 1, point: { id: 'a', max: 2, got: 1 } }, rules4);
  assert.equal(out.changed, false);
  assert.equal(out.code, 'reported-score-mismatch');
  out = repair.repairMismatchedTotal(original, { score: 3, point: { id: 'z', max: 2, got: 1 } }, rules4);
  assert.equal(out.changed, false);
  assert.equal(out.code, 'point-not-unique');
  out = repair.repairMismatchedTotal({ score: 3, points: [{ id: 'a', max: 2, got: 2 }, { id: 'b', max: 2, got: 1 }] }, { score: 3 }, rules4);
  assert.equal(out.changed, false);
  assert.equal(out.code, 'original-not-mismatched');
  out = repair.repairMismatchedTotal({ score: 4, points: [{ id: 'a', max: 2, got: 2 }] }, { score: 2 }, rules4);
  assert.equal(out.changed, false);
  assert.equal(out.code, 'original-inconsistent:point-max-scale-mismatch');
});

test('三份被拦难卷的三类原始证据均可由复核点修正为自洽结果', () => {
  const rules12 = { maxScore: 12, scoreStep: 1 };
  const maxes = [2, 2, 2, 2, 2, 2];
  const cases = [
    { rejected: 8, got: [2, 2, 2, 1, 2, 0], report: { score: 8, point: { id: 'p5', max: 2, got: 1 } }, want: [2, 2, 2, 1, 1, 0] },
    { rejected: 9, got: [2, 2, 0, 2, 1, 0], report: { score: 9, point: { id: 'p3', max: 2, got: 2 } }, want: [2, 2, 2, 2, 1, 0] },
    { rejected: 8, got: [2, 2, 0, 2, 0, 0], report: { score: 8, point: { id: 'p3', max: 2, got: 2 } }, want: [2, 2, 2, 2, 0, 0] }
  ];
  for (const c of cases) {
    const original = { score: c.rejected, points: c.got.map((got, i) => ({ id: 'p' + (i + 1), max: maxes[i], got })) };
    const out = repair.repairMismatchedTotal(original, c.report, rules12);
    assert.equal(out.changed, true, out.code);
    assert.equal(out.score, c.report.score);
    assert.deepEqual(out.points.map(p => p.got), c.want);
    assert.equal(out.result.points.reduce((n, p) => n + p.got, 0), out.score);
  }
});

test('自动补齐只放行原始总分错配的未出分 AI 卷，不碰教师卷、已写回或其他错误', () => {
  const rec = () => ({
    offlineState: 'undecided', recheckState: 'undecided', score: null, offlineScore: null, source: '待教师批改',
    offlineResolvedBy: '同类卷复核', gradeContractError: { code: 'point-sum-score-mismatch', rejectedScore: 8 },
    offlineRawPoints: [{ id: 'p1', max: 2, got: 2 }]
  });
  assert.equal(repair.canRepairMismatchedTotal(rec()), true);
  for (const mutate of [
    r => { r.source = '教师回评'; }, r => { r.offlineResolvedBy = '教师'; },
    r => { r.offlineState = 'rescored'; }, r => { r.score = 8; }, r => { r.recheckState = 'changed'; },
    r => { r.gradeContractError.code = 'point-max-scale-mismatch'; }, r => { r.gradeContractError = null; },
    r => { r.offlineRawPoints = []; }, r => { r.rejectedTotalRepairFailure = { code: 'missing-structured-point' }; }
  ]) { const r = rec(); mutate(r); assert.equal(repair.canRepairMismatchedTotal(r), false); }
});

test('补正后的逐点原始分必须同步供后续契约检查，防止再次被判错配', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', '02-旧软件-稳定版', 'main.js'), 'utf8');
  assert.match(src, /rec\.offlineRawPoints = repaired\.points\.map/);
  const contract = require('../02-旧软件-稳定版/src/grade-score-contract.js');
  const repaired = repair.repairMismatchedTotal(
    { score: 8, points: [2, 2, 2, 1, 2, 0].map((got, i) => ({ id: 'p' + (i + 1), max: 2, got })) },
    { score: 8, point: { id: 'p5', max: 2, got: 1 } },
    { maxScore: 12, scoreStep: 1 }
  );
  assert.equal(contract.validateScoringResult({ score: repaired.score, points: repaired.points }, { maxScore: 12, scoreStep: 1 }).ok, true);
});
