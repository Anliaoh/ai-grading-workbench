const test = require('node:test');
const assert = require('node:assert/strict');
const V = require('../02-旧软件-稳定版/src/grading/point-vote.js');

const rules = { maxScore: 6, scoreStep: 0.5 };
const pts = (...got) => got.map((n, i) => ({ id: 'p' + (i + 1), max: 2, got: n, why: '第' + (i + 1) + '点有正向依据' }));
const report = (points, score, extra = {}) => Object.assign({ decidable: true, score, points }, extra);
const ballot = points => {
  const r = V.readBallot(report(points, points.reduce((s, p) => s + p.got, 0)), base, rules);
  assert.equal(r.ok, true, r.code || 'expected valid ballot');
  return r;
};
const base = V.prepareBase(pts(0, 2, 1), rules);

test('一评向量校验：真正基准总分取逐点和，不沿用外层错总分', () => {
  assert.equal(base.ok, true);
  assert.equal(base.score, 3);
  assert.deepEqual(base.points.map(p => p.got), [0, 2, 1]);
  assert.equal(V.prepareBase([], rules).code, 'missing-base-points');
  assert.equal(V.prepareBase([{ id: 'p', max: 2, got: 3 }], rules).code, 'invalid-base-point-score');
  assert.equal(V.prepareBase([{ id: 'p', max: 2, got: 1 }, { id: 'p', max: 2, got: 1 }], rules).code, 'invalid-base-point-id');
});

test('二评票必须完整逐点、理由一致、总分等于逐点和并通过原评分契约', () => {
  assert.equal(V.readBallot(report(null, 3), base, rules).code, 'missing-full-point-votes');
  assert.equal(V.readBallot({ decidable: true, score: 3 }, base, rules).code, 'missing-full-point-votes');
  assert.equal(V.readBallot(report(pts(0, 1), 1), base, rules).code, 'point-count-mismatch');
  assert.equal(V.readBallot(report(pts(1, 1, 1), 2), base, rules).code, 'reported-score-mismatch');
  const missingWhy = report(pts(0, 1, 1), 2); missingWhy.points[0].why = '';
  assert.equal(V.readBallot(missingWhy, base, rules).code, 'missing-point-why');
  const badContradiction = report(pts(0, 1, 1), 2); badContradiction.points[0].why = '该点符合标准得1分';
  assert.equal(V.readBallot(badContradiction, base, rules).code, 'why-contradicts-point-score');
});

test('理由不能与给分相反；带条件的评分标准不算自相矛盾', () => {
  assert.equal(V.reasonContradicts(1, '只写名称不得分'), true);
  assert.equal(V.reasonContradicts(1, '有依据，该点给1分→0分'), true);
  assert.equal(V.reasonContradicts(0, '合理措施得1分'), true);
  assert.equal(V.reasonContradicts(0, '写对得1分，未写不得分'), false);
  assert.equal(V.reasonContradicts(0, '未提及保护措施，不得分'), false);
  assert.equal(V.reasonContradicts(2, '依据完整给2分'), false);
});

test('两票逐点完全一致已是多数，不需要第三票', () => {
  const s = ballot(pts(0, 2, 1));
  const out = V.decide(base, s, null);
  assert.equal(out.ok, true);
  assert.equal(out.score, 3);
  assert.deepEqual(out.points.map(p => p.got), [0, 2, 1]);
});

test('三票按每个得分点取多数后相加，不由三个总分先取多数', () => {
  const b = V.prepareBase(pts(1, 1, 1), rules);
  const s = V.readBallot(report(pts(2, 1, 1), 4), b, rules);
  const t = V.readBallot(report(pts(1, 2, 1), 4), b, rules);
  const out = V.decide(b, s, t);
  assert.equal(out.ok, true);
  assert.equal(out.score, 3);
  assert.deepEqual(out.points.map(p => p.got), [1, 1, 1]);
  assert.deepEqual(out.points.map(p => p.why), ['第1点有正向依据', s.points[1].why, t.points[2].why]);
});

test('总分一样不是逐点多数；三个总分相同但每点三票各异也要交老师', () => {
  const b = V.prepareBase([{ id: 'p1', max: 2, got: 0, why: '一' }, { id: 'p2', max: 2, got: 1, why: '一' }, { id: 'p3', max: 2, got: 2, why: '一' }], rules);
  const s = V.readBallot(report([{ id: 'p1', max: 2, got: 1, why: '二' }, { id: 'p2', max: 2, got: 2, why: '二' }, { id: 'p3', max: 2, got: 0, why: '二' }], 3), b, rules);
  const t = V.readBallot(report([{ id: 'p1', max: 2, got: 2, why: '三' }, { id: 'p2', max: 2, got: 0, why: '三' }, { id: 'p3', max: 2, got: 1, why: '三' }], 3), b, rules);
  const out = V.decide(b, s, t);
  assert.equal(out.ok, false);
  assert.equal(out.code, 'no-point-majority');
  assert.deepEqual(out.undecided, ['p1', 'p2', 'p3']);
});

test('一评只是可纠正的一票：二评理由自相矛盾拒收，二三评一致才覆盖错误一票', () => {
  const b = V.prepareBase([{ id: 'p1', max: 2, got: 1, why: '有依据给1分' }, { id: 'p2', max: 2, got: 1, why: '有依据给1分' }], { maxScore: 4, scoreStep: 0.5 });
  const wrong = V.readBallot(report([{ id: 'p1', max: 2, got: 1, why: '只写名称不得分' }, { id: 'p2', max: 2, got: 1, why: '有依据给1分' }], 2), b, { maxScore: 4, scoreStep: 0.5 });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.code, 'why-contradicts-point-score');
  const firstWrong = V.prepareBase([{ id: 'p1', max: 2, got: 1, why: '只写名称不得分' }, { id: 'p2', max: 2, got: 1, why: '有依据给1分' }], { maxScore: 4, scoreStep: 0.5 });
  assert.equal(firstWrong.ok, true, '一评理由错误只是可被复核的票，不应冒充不可纠正的基准');
  const second = V.readBallot(report([{ id: 'p1', max: 2, got: 0, why: '只写名称未说明依据，不得分' }, { id: 'p2', max: 2, got: 1, why: '有依据给1分' }], 1), firstWrong, { maxScore: 4, scoreStep: 0.5 });
  const third = V.readBallot(report([{ id: 'p1', max: 2, got: 0, why: '未说明机制不得分' }, { id: 'p2', max: 2, got: 1, why: '有依据给1分' }], 1), firstWrong, { maxScore: 4, scoreStep: 0.5 });
  const out = V.decide(firstWrong, second, third);
  assert.equal(out.ok, true);
  assert.equal(out.score, 1);
  assert.equal(out.points[0].got, 0);
});

test('判分理由统一由软件生成：中文得分点序号 + 学生答案简述 + 得几分或不得分', () => {
  assert.equal(V.formatPointReason([
    { got: 1, why: '答出物质循环受阻，能量流动减弱→得1分' },
    { got: 0, why: '只写保护生态系统，未说明对栖息地的影响，不得分' },
  ]), '得分点一：答出物质循环受阻，能量流动减弱，得1分；得分点二：只写保护生态系统，未说明对栖息地的影响，不得分。');
  assert.equal(V.formatPointReason([{ got: 2, why: '得分点1：学生写明实验结论并说明原因，得2分。' }]), '得分点一：学生写明实验结论并说明原因，得2分。');
  assert.equal(V.formatPointReason([{ got: 0, why: '只看答案名称未写依据→不得分' }]), '得分点一：只看答案名称未写依据，不得分。');
  assert.equal(V.formatPointReason([{ got: 0, why: '' }]), '得分点一：未见有效作答内容，不得分。');
  assert.equal(V.formatPointReason([{ got: 1, why: '得1分' }]), '得分点一：已写出相应得分依据，得1分。');
});

test('三评使用已保存的二评向量：一评与二评不同但二评三评一致时不得丢二评票', () => {
  const b = V.prepareBase(pts(0, 0, 0), rules);
  const second = V.readBallot(report(pts(1, 1, 0), 2), b, rules);
  const third = V.readBallot(report(pts(1, 1, 0), 2), b, rules);
  assert.equal(second.ok, true);
  assert.equal(third.ok, true);
  // 历史三评入口把存储的 review.second（普通向量）传入 decide。
  const plainSecond = { score: second.score, points: second.points, why: second.why };
  const out = V.decide(b, plainSecond, third);
  assert.equal(out.ok, true);
  assert.equal(out.score, 2);
  assert.deepEqual(out.points.map(p => p.got), [1, 1, 0]);
});

test('三评无效票仍不参与多数决，不能借兼容入口伪造第三票', () => {
  const b = V.prepareBase(pts(1, 0), rules);
  const second = V.readBallot(report(pts(0, 0), 0), b, rules);
  assert.equal(V.decide(b, second, null).ok, false);
  assert.equal(V.decide(b, second, { ok: false, points: pts(1, 0) }).ok, false);
});
