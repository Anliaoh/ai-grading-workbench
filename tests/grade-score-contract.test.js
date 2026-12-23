const test = require('node:test');
const assert = require('node:assert/strict');
const contract = require('../02-旧软件-稳定版/src/grade-score-contract.js');

const rawPoints = [
  { id: '（1）①ATP、NADPH', max: 2, got: 2 },
  { id: '（1）②C3的还原', max: 2, got: 2 },
  { id: '（2）①光照强度', max: 2, got: 2 },
  { id: '（2）②阳生叶气孔开放/CO2', max: 2, got: 1 },
  { id: '（3）曲线作图', max: 2, got: 0 },
  { id: '（4）间伐/修枝降郁闭度', max: 2, got: 2 }
];

test('原题 12 分、逐点原分合计 9 的评分通过', () => {
  const r = contract.validateScoringResult({ score: 9, points: rawPoints }, { maxScore: 12, scoreStep: 0.5 });
  assert.equal(r.ok, true);
  assert.equal(r.totalMax, 12);
  assert.equal(r.totalGot, 9);
});

test('0 分、0.5 分折算总分不能冒充原始分入账', () => {
  for (const score of [0, 0.5, 1]) {
    const r = contract.validateScoringResult({ score, points: rawPoints }, { maxScore: 12, scoreStep: 0.5 });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'point-sum-score-mismatch');
  }
});

test('把逐点 max/got 一起压缩成 1 分制也不能通过', () => {
  const reduced = rawPoints.map(p => ({ ...p, max: p.max / 12, got: p.got / 12 }));
  const r = contract.validateScoringResult({ score: 0.75, points: reduced }, { maxScore: 12, scoreStep: 0.5 });
  assert.equal(r.ok, false);
  assert.ok(['point-max-scale-mismatch', 'score-off-step'].includes(r.code));
});

test('光杆总分、缺失 points 或 points 空数组不再入账', () => {
  for (const points of [undefined, null, [], [{}]]) {
    const r = contract.validateScoringResult({ score: 10, points }, { maxScore: 12, scoreStep: 0.5 });
    assert.equal(r.ok, false);
  }
});

test('越界、非步长或带非法点分的数值不被静默裁剪', () => {
  assert.equal(contract.validateScoringResult({ score: 13, points: rawPoints }, { maxScore: 12, scoreStep: 1 }).code, 'score-out-of-range');
  assert.equal(contract.validateScoringResult({ score: 9.3, points: rawPoints }, { maxScore: 12, scoreStep: 0.5 }).code, 'score-off-step');
  const bad = rawPoints.map(p => ({ ...p }));
  bad[0].got = 3;
  assert.equal(contract.validateScoringResult({ score: 9, points: bad }, { maxScore: 12, scoreStep: 0.5 }).code, 'point-got-out-of-range');
});

test('AI 草案必须声明原题满分且与工作台完全一致', () => {
  const cfg = { maxScore: 1, scoreStep: 0.5 };
  assert.equal(contract.validateDraftScale({ maxScore: 1, scoreStep: 0.5, text: '折算' }, cfg).ok, false);
  const mismatch = contract.validateDraftScale({ maxScore: 1, originalMaxScore: 12, scoreStep: 0.5 }, cfg);
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.error, /12.*1|1.*12/);
  const good = contract.validateDraftScale({ maxScore: 12, originalMaxScore: 12, scoreStep: 0.5 }, { maxScore: 12, scoreStep: 0.5 });
  assert.equal(good.ok, true);
  assert.equal(good.originalMaxScore, 12);
});

test('旧版没有原始满分契约的已接收标准失效', () => {
  const cfg = { maxScore: 12, scoreStep: 0.5 };
  const accepted = { schemaVersion: 2, maxScore: 12, originalMaxScore: 12, scoreStep: 0.5 };
  assert.equal(contract.isAcceptedScale(accepted, cfg), true);
  assert.equal(contract.isAcceptedScale({ ...accepted, schemaVersion: 1 }, cfg), false);
  assert.equal(contract.isAcceptedScale({ ...accepted, originalMaxScore: undefined }, cfg), false);
  assert.equal(contract.isAcceptedScale({ ...accepted, originalMaxScore: 1 }, cfg), false);
});
