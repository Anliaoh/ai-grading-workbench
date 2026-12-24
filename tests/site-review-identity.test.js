const test = require('node:test');
const assert = require('node:assert/strict');
const api = require('../02-旧软件-稳定版/src/site-review-identity.js');

const row = (id, userCode, score) => ({ id: 'row-' + id, userCode: 'u' + userCode, totalScore: score });

test('绑定必须匹配 id 与 userCode，序号移动不改变身份', () => {
  const bound = { id: 'row-a', userCode: 'u1' };
  assert.deepEqual(api.verifyBoundRow([row('b', 2, 1), row('a', 1, 0.5)], bound), {
    ok: true, rowNo: undefined, row: { id: 'row-a', userCode: 'u1', score: 0.5 }
  });
});

test('同分同号的其他学生不能代替绑定的学生', () => {
  const bound = { id: 'row-a', userCode: 'u1' };
  assert.equal(api.verifyBoundRow([row('b', 2, 1)], bound).code, 'identity-not-found');
  assert.equal(api.verifyBoundRow([row('a', 2, 1)], bound).code, 'identity-not-found');
});

test('未绑定的本地记录一律拒绝，不拿序号猜', () => {
  assert.equal(api.verifyBoundRow([row('a', 1, 1)], { id: '', userCode: '' }).code, 'identity-unbound');
  assert.equal(api.verifyBoundRow([row('a', 1, 1)], null).code, 'identity-unbound');
});

test('重复身份与畸形记录不会放行', () => {
  const bound = { id: 'row-a', userCode: 'u1' };
  assert.equal(api.verifyBoundRow([row('a', 1, 1), row('a', 1, 1)], bound).code, 'identity-ambiguous');
  assert.equal(api.verifyBoundRow([{ id: 7 }, { totalScore: 1 }], bound).code, 'identity-not-found');
});

test('网站原始行和盘点归一化行都能用于核验及前后对比', () => {
  const bound = { id: 'row-a', userCode: 'u1' };
  const raw = [row('a', 1, 1), row('b', 2, 0.5)];
  const normalized = api.normalizeRows(raw).map((r, i) => ({ ...r, rowNo: i + 1 }));
  assert.equal(normalized[0].totalScore, undefined);
  assert.equal(normalized[0].score, 1);
  assert.deepEqual(api.verifyBoundRow(normalized, bound), {
    ok: true, rowNo: 1, row: { id: 'row-a', userCode: 'u1', score: 1, rowNo: 1 }
  });
  const after = normalized.map(r => r.id === 'row-a' ? { ...r, score: 0.5 } : r);
  assert.equal(api.verifyReviewOutcome(normalized, after, bound, 0.5).ok, true);
  assert.equal(api.verifyReviewOutcome(normalized, [normalized[0]], bound, 0.5).code, 'review-row-missing');
  assert.equal(api.verifyReviewOutcome(normalized, [{ ...normalized[0], score: undefined }], bound, 0.5).code, 'review-inventory-invalid');
  assert.equal(api.verifyBoundRow([{ id: 'row-a', userCode: 'u1' }], bound).ok, false);
});

test('正常交卷只能由前后唯一新增行绑定', () => {
  const before = [row('c', 3, 0), row('b', 2, 0)];
  const after = [row('d', 4, 0), ...before];
  assert.deepEqual(api.bindNewRow(before, after), { ok: true, identity: { id: 'row-d', userCode: 'u4' } });
});

test('网站没新增、新增多条或身份重复时不能绑定', () => {
  const before = [row('b', 2, 0)];
  assert.equal(api.bindNewRow(before, before).code, 'no-new-row');
  assert.equal(api.bindNewRow(before, [row('c', 3, 0), row('d', 4, 0), ...before]).code, 'multiple-new-rows');
  const dup = [row('c', 3, 0), row('c', 3, 0), ...before];
  assert.notEqual(api.bindNewRow(before, dup).ok, true);
});

test('旧行消失后出现另一行不能冒充唯一新增', () => {
  const before = [row('a', 1, 0), row('b', 2, 0)];
  const replaced = [row('a', 1, 0), row('c', 3, 0)];
  assert.equal(api.bindNewRow(before, replaced).code, 'baseline-row-missing');
  assert.equal(api.bindNewRow(before, [row('c', 3, 0)]).code, 'baseline-row-missing');
});

test('已有答卷全部保持绑定时，只认领唯一未归属的新尾卷行', () => {
  const assigned = [{ id: 'row-a', userCode: 'u1' }, { id: 'row-b', userCode: 'u2' }];
  const rows = [row('c', 3, 0), row('b', 2, 1), row('a', 1, 1)];
  assert.deepEqual(api.bindOnlyUnassignedRow(assigned, rows), {
    ok: true, identity: { id: 'row-c', userCode: 'u3' }
  });
});

test('尾卷绑定不能靠猜：已绑定行缺失、出现多个未归属行或身份重复都拒绝', () => {
  const assigned = [{ id: 'row-a', userCode: 'u1' }];
  assert.equal(api.bindOnlyUnassignedRow(assigned, [row('a', 1, 0), row('b', 2, 0), row('c', 3, 0)]).code, 'multiple-unassigned-rows');
  assert.equal(api.bindOnlyUnassignedRow(assigned, [row('a', 1, 0)]).code, 'no-unassigned-row');
  assert.equal(api.bindOnlyUnassignedRow(assigned, [row('b', 2, 0)]).code, 'baseline-row-missing');
  assert.equal(api.bindOnlyUnassignedRow(assigned, [row('a', 1, 0), row('a', 1, 0), row('b', 2, 0)]).code, 'duplicate-row-identity');
  assert.equal(api.bindOnlyUnassignedRow([{ id: 'row-a', userCode: 'u1' }, { id: 'row-b', userCode: 'u2' }], [row('a', 1, 0), row('c', 3, 0)]).code, 'baseline-row-missing');
  assert.equal(api.bindOnlyUnassignedRow([{}], [row('b', 2, 0)]).code, 'identity-unbound');
  assert.equal(api.bindOnlyUnassignedRow(assigned, [{ id: 'x' }]).code, 'identity-inventory-invalid');
});

const withPosition = (rows) => rows.map((r, i) => ({ ...r, rowNo: i + 1 }));

test('回评后学生行号移动、仅绑定学生分数变化时可以确认', () => {
  const bound = { id: 'row-a', userCode: 'u1' };
  const before = withPosition([row('a', 1, 0), row('b', 2, 1)]);
  const after = withPosition([row('b', 2, 1), row('a', 1, 0.5)]);
  const checked = api.verifyReviewOutcome(before, after, bound, 0.5);
  assert.deepEqual(checked, { ok: true, row: { id: 'row-a', userCode: 'u1', score: 0.5, rowNo: 2 } });
});

test('回评若新增或删除任何行，即使目标分数变了也不得记为成功', () => {
  const bound = { id: 'row-a', userCode: 'u1' };
  const before = [row('a', 1, 0), row('b', 2, 1)];
  const after = [row('a', 1, 0.5), row('b', 2, 1)];
  assert.equal(api.verifyReviewOutcome(before, after, bound, 0.5).ok, true);
  assert.equal(api.verifyReviewOutcome(before, [row('new', 9, 1), ...after], bound, 0.5).code, 'review-rows-added');
  assert.equal(api.verifyReviewOutcome(before, [row('a', 1, 0.5)], bound, 0.5).code, 'review-row-missing');
});

test('回评误改其他学生或目标没到分均不能记为成功', () => {
  const bound = { id: 'row-a', userCode: 'u1' };
  const before = [row('a', 1, 0), row('b', 2, 1)];
  const collateral = api.verifyReviewOutcome(before, [row('a', 1, 0.5), row('b', 2, 0.5)], bound, 0.5);
  assert.equal(collateral.code, 'review-other-score-changed');
  assert.deepEqual(collateral.changed, [{ userCode: 'u2', before: 1, after: 0.5 }]);
  assert.equal(api.verifyReviewOutcome(before, [row('a', 1, 0), row('b', 2, 1)], bound, 0.5).code, 'review-target-score-mismatch');
  assert.equal(api.verifyReviewOutcome(before, [row('a', 1, 0.5), { id: 'bad' }], bound, 0.5).code, 'review-inventory-invalid');
});
