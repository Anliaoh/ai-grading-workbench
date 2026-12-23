'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const view = require('../02-旧软件-稳定版/src/grade-reconcile-view.js');

const issue = { message: '网站记录比本机多 4 条', unattributedSite: 4, siteRemaining: 8, expectedTailPending: 12 };
const localRecords = [
  { no: 'local-record-0001', score: 1, offlineScore: 1, offlineState: 'rescored', siteSubmitState: 'submitted' },
  { no: 'local-record-0002', score: '0.5', offlineScore: 0.5, offlineState: 'rescored', siteSubmitState: 'submitted' }
];
const siteRows = [
  { id: 'bbbbbbbb-record-two', rowNo: 2, userCode: 'S002', totalScore: 0.5 },
  { id: 'aaaaaaaa-record-one', rowNo: 1, userCode: 'S001', totalScore: 1 }
];

test('只读核对页并排列出两本账，保留对账差额且不猜归属', () => {
  const model = view.build({ localRecords, inventory: { ok: true, totalCount: 32, rows: siteRows }, issue });
  assert.equal(model.inventoryOk, true);
  assert.equal(model.localCount, 2);
  assert.equal(model.siteCount, 2);
  assert.equal(model.inventoryTotal, 32);
  assert.equal(model.unattributedSite, 4);
  assert.equal(model.siteRemaining, 8);
  assert.equal(model.summary, issue.message);
  assert.deepEqual(model.local.map(r => [r.order, r.score, r.state]), [[1, '1', '已回写'], [2, '0.5', '已回写']]);
  assert.deepEqual(model.site.map(r => [r.rowNo, r.userCode, r.score]), [[1, 'S001', '1'], [2, 'S002', '0.5']]);
  assert.equal(model.site[0].id, 'aaaaaaaa…');
  assert.equal(model.localHasIdentity, false);
  assert.equal('actions' in model, false);
  assert.equal('resume' in model, false);
});

test('网站盘点失败时不把空数组伪装成零条阅卷记录', () => {
  const model = view.build({ localRecords, inventory: { ok: false, error: '需要登录阅卷网站' } });
  assert.equal(model.inventoryOk, false);
  assert.equal(model.inventoryError, '需要登录阅卷网站');
  assert.equal(model.localCount, 2);
  assert.equal(model.siteCount, 0);
  assert.ok(model.summary.includes('不会改分'));
  assert.ok(!model.summary.includes('零条'));
});

test('成绩与异常输入安全格式化，网站行按行号排序', () => {
  const model = view.build({
    localRecords: [{ score: 0 }, { score: null }, { score: 'NaN' }, null],
    inventory: { ok: true, rows: [{ rowNo: '10', totalScore: 1.005 }, { rowNo: 'bad', score: 0.5 }, { rowNo: 2, totalScore: '' }] }
  });
  assert.deepEqual(model.local.map(r => r.score), ['0', '—', '—']);
  assert.deepEqual(model.site.map(r => r.rowNo), [2, 10, '—']);
  assert.deepEqual(model.site.map(r => r.score), ['—', '1', '0.5']);
  assert.ok(model.summary.includes('不自动判断归属'));
});
