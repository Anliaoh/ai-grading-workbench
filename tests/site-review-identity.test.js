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
