'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const CollectReceipt = require('../02-旧软件-稳定版/src/grading/collect-receipt.js');
const SiteReviewIdentity = require('../02-旧软件-稳定版/src/site-review-identity.js');

const rows = (extra = []) => [
  { id: 'row-a', userCode: 'A001', totalScore: 1, rowNo: 1 },
  { id: 'row-b', userCode: 'B002', totalScore: 0.5, rowNo: 2 },
  ...extra
];
const prepared = () => {
  const p = CollectReceipt.prepare(rows(), 2, '2026-12-24T00:00:00.000Z');
  assert.equal(p.ok, true);
  return p.receipt;
};

test('receipt saves a complete baseline and reports pending while inventory is unchanged', () => {
  const r = prepared();
  assert.equal(r.phase, 'prepared');
  assert.equal(r.beforeReadCount, 2);
  assert.equal(r.beforeRows.length, 2);
  assert.deepEqual(CollectReceipt.classify(r, rows()), { status: 'pending', code: 'no-new-row', readCount: 2 });
});

test('receipt accepts exactly one new stable identity, regardless of other scores or order', () => {
  const r = prepared();
  const after = [
    { id: 'row-b', userCode: 'B002', totalScore: 0.5, rowNo: 2 },
    { id: 'row-new', userCode: 'C003', totalScore: 0, rowNo: 1 },
    { id: 'row-a', userCode: 'A001', totalScore: 1, rowNo: 3 }
  ];
  assert.deepEqual(CollectReceipt.classify(r, after), { status: 'accepted', identity: { id: 'row-new', userCode: 'C003' }, readCount: 3 });
});

test('two new rows block binding instead of picking the first', () => {
  const r = prepared();
  const result = CollectReceipt.classify(r, rows([{ id: 'new-1', userCode: 'C', totalScore: 0 }, { id: 'new-2', userCode: 'D', totalScore: 0 }]));
  assert.equal(result.status, 'blocked');
  assert.equal(result.code, 'multiple-new-rows');
});

test('a missing old row blocks classification even if exactly one new row appears', () => {
  const r = prepared();
  const result = CollectReceipt.classify(r, [rows()[0], { id: 'new', userCode: 'C', totalScore: 0 }]);
  assert.equal(result.status, 'blocked');
  assert.equal(result.code, 'baseline-row-missing');
});

test('malformed baseline or newly added row never counts as an accepted receipt', () => {
  const bad = rows(); delete bad[0].userCode;
  assert.equal(CollectReceipt.prepare(bad, 2).ok, false);
  const r = prepared();
  const missingId = rows([{ userCode: 'C', totalScore: 0 }]);
  const result = CollectReceipt.classify(r, missingId);
  assert.equal(result.status, 'blocked');
  assert.equal(result.code, 'identity-inventory-invalid');
  const badScore = rows([{ id: 'new', userCode: 'C', totalScore: null }]);
  assert.equal(CollectReceipt.classify(r, badScore).status, 'blocked');
});

test('accepted receipt is idempotent and later checks the bound student specifically', () => {
  const r = prepared();
  const after = rows([{ id: 'row-new', userCode: 'C003', totalScore: 0, rowNo: 1 }]);
  const first = CollectReceipt.classify(r, after);
  const accepted = { ...r, phase: 'accepted', identity: first.identity, readCount: 3 };
  assert.deepEqual(CollectReceipt.classify(accepted, after), { status: 'accepted', identity: first.identity, readCount: 3 });
  const renamed = after.map(x => x.id === 'row-new' ? { ...x, id: 'different', userCode: 'OTHER' } : x);
  const lost = CollectReceipt.classify(accepted, renamed);
  assert.equal(lost.status, 'blocked');
  assert.equal(lost.code, 'identity-not-found');
});

test('collect-only renderer uses the dedicated receipt path and never legacy resubmit recovery', () => {
  const source = fs.readFileSync(path.join(__dirname, '../02-旧软件-稳定版/src/app.js'), 'utf8');
  const start = source.indexOf('async function offlineCollectOnlyStep(');
  const end = source.indexOf('\nasync function offlineStep(', start);
  assert.ok(start >= 0 && end > start);
  const fn = source.slice(start, end);
  const helperStart = source.indexOf('async function finishAcceptedCollectReceipt(');
  assert.ok(helperStart >= 0 && helperStart < start);
  const helper = source.slice(helperStart, start);
  assert.match(fn, /window\.api\.sessionCollectReceipt/);
  assert.match(fn, /finishAcceptedCollectReceipt\(/);
  assert.match(helper, /waitNextPaper\(rec\.no\)/);
  assert.match(helper, /\{ op: 'accept', no: rec\.no \}/);
  assert.doesNotMatch(fn, /recoverHungCollectSubmit|sessionMarkSubmitted|setTimeout\([^)]*submit/);
  assert.match(fn, /const blocked = records\.filter\(r => r && r\.collectReceipt && !\['prepared', 'accepted', 'done'\]\.includes\(r\.collectReceipt\.phase\)\);/);
  assert.match(fn, /if \(blocked\.length\) \{\s*toast\([^\n]+\n\s*return 'break';/);
  assert.match(fn, /const preparedAgain = await window\.api\.sessionCollectReceipt\(\{ op: 'prepare'/);
  assert.match(fn, /if \(!preparedAgain \|\| !preparedAgain\.ok \|\| !preparedAgain\.record\) \{/);
  assert.match(fn, /const sameNo = paper\.no \? records\.find\(r => r && String\(r\.no \|\| ''\) === String\(paper\.no\)\) : null;/);
  assert.match(source, /if \(collectOnly && collectReceiptAvailable\(\)\) return await offlineCollectOnlyStep\(paper\);/);
  // 最后一份本地数量已经到顶时调用方会传 null；必须先从网站读当前卷，不能误报成“网站换了卷”并永久卡死。
  assert.match(fn, /let currentPaper = paper;\s*if \(!currentPaper\) \{\s*try \{ currentPaper = await window\.api\.siteReadPaper\(\); \}/);
  assert.match(fn, /if \(!currentPaper \|\| currentPaper\.ok === false \|\| !currentPaper\.no\) \{/);
  assert.match(fn, /String\(currentPaper\.no \|\| ''\) !== String\(old\.no \|\| ''\)/);
  // accepted / blocked 已在前面返回；走到读取 currentPaper 的分支只能是 pending（无新增）。
  assert.match(fn, /if \(checked\.status === 'blocked'\) \{[\s\S]+let currentPaper = paper;[\s\S]+if \(String\(currentPaper\.no \|\| ''\) !== String\(old\.no \|\| ''\)\)/);
  assert.match(fn, /preparedAgain = await window\.api\.sessionCollectReceipt\(\{ op: 'prepare', no: old\.no, beforeRows: inv\.rows/);
});

test('main receipt handler validates identity against a fresh inventory and sets submitted atomically', () => {
  const source = fs.readFileSync(path.join(__dirname, '../02-旧软件-稳定版/main.js'), 'utf8');
  const start = source.indexOf("ipcMain.handle('session-collect-receipt'");
  const end = source.indexOf("ipcMain.handle('site-submit-score'", start);
  assert.ok(start >= 0 && end > start);
  const h = source.slice(start, end);
  assert.match(h, /const inv = await readZhixueReviewInventory\(\)/);
  assert.match(h, /CollectReceipt\.classify\(receipt, inv\.rows\)/);
  assert.match(h, /const matches = \(s\.records \|\| \[\]\)\.filter\(r => String\(r\.no \|\| ''\) === String\(\(p && p\.no\) \|\| ''\)\);/);
  assert.match(h, /if \(matches\.length !== 1\) return \{ ok: false, code: matches\.length > 1 \? 'duplicate-record-no' : 'not-found'/);
  assert.match(h, /if \(rec\.collectReceipt && rec\.collectReceipt\.phase !== 'prepared'\) return \{ ok: false, code: 'receipt-' \+ rec\.collectReceipt\.phase/);
  assert.match(h, /rec\.siteIdentity = \{ id: checked\.identity\.id, userCode: checked\.identity\.userCode/);
  assert.match(h, /rec\.siteSubmitState = 'submitted';\s*rec\.siteSubmitted = true;\s*if \(!rec\.submittedAt\) rec\.submittedAt = now;\s*saveSession\(s\);/);
});
