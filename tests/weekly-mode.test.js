const test = require('node:test');
const assert = require('node:assert/strict');
const W = require('../02-旧软件-稳定版/src/grading/weekly-mode.js');

const questions = [
  { no: '17', totalPapers: 79, keepTail: 2, rubric: '17题标准', fullScore: 12 },
  { no: '18', totalPapers: 80, keepTail: 3, rubric: '18题标准', fullScore: 10 }
];

test('周测按题独立保存标准、总数与留尾，不共用单一尾点', () => {
  const cfg = W.normalizeWeeklyConfig({ enabled: true, questions });
  assert.equal(cfg.ok, true);
  const plan = W.buildWeeklyPlan({ enabled: true, questions }, []);
  assert.equal(plan.lanes.length, 2);
  assert.deepEqual(plan.lanes.map(x => [x.lane, x.question.no, x.target, x.keepTail]), [[1, '17', 77, 2], [2, '18', 77, 3]]);
  assert.notEqual(plan.lanes[0].question.rubric, plan.lanes[1].question.rubric);
});

test('一题的已提交数只推进自己进度，不借用别题记录', () => {
  const q17 = { key: '17', no: '17', totalPapers: 79, keepTail: 2 };
  const recs = [
    { no: 'a', paperKey: '17', siteSubmitState: 'submitted', collectCount: 76 },
    { no: 'b', paperKey: '18', siteSubmitState: 'submitted', collectCount: 30 }
  ];
  assert.deepEqual(W.collectionState(q17, recs), { collected: 1, read: 76, total: 79, keepTail: 2, target: 77, ready: false });
});

test('结果按题路由：题号错、卷号错、超满分都拒绝', () => {
  const q = W.normalizeWeeklyConfig({ enabled: true, questions }).questions[0];
  const own = { no: 'A1', paperKey: '17', paperTitle: '第17题' };
  assert.deepEqual(W.routeResult(q, own, { no: 'A1', score: 5 }), { ok: true, questionKey: '17', no: 'A1', score: 5 });
  assert.equal(W.routeResult(q, own, { no: 'A2', score: 5 }).code, 'paper-mismatch');
  assert.equal(W.routeResult(q, { ...own, paperKey: '18' }, { no: 'A1', score: 5 }).code, 'question-mismatch');
  assert.equal(W.routeResult(q, own, { no: 'A1', score: 13 }).code, 'score-out-of-range');
});

test('周测题号/标准缺失或重复不会静默回退到一题模式', () => {
  assert.equal(W.normalizeWeeklyConfig({ enabled: true, questions: [{ no: '17', rubric: '标准' }] }).ok, false);
  assert.equal(W.normalizeWeeklyConfig({ enabled: true, questions: [{ no: '17' }, { no: '17' }] }).ok, false);
  const q = W.normalizeWeeklyConfig({ enabled: true, questions: [{ no: '第17题' }, { no: '18' }] }).questions[0];
  assert.equal(W.routeResult(q, { no: 'A1', paperKey: '17' }, { no: 'A1', score: 0 }).ok, true);
});
