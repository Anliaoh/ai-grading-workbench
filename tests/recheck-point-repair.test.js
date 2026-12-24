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
