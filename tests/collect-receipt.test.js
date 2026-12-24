'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const CollectCount = require('../02-旧软件-稳定版/src/grading/collect-count.js');

const siteRows = (n) => Array.from({ length: n }, (_, j) => {
  // 网站在最上面显示最新提交：row1 收得最晚，row n 收得最早。
  const serial = n - j;
  return { id: 'row-' + serial, userCode: 'U' + String(serial).padStart(2, '0'), totalScore: 0, rowNo: j + 1 };
});
const local = (bound, total, unconfirmed = 0) => Array.from({ length: total }, (_, i) => {
  const r = { no: 'paper-' + (i + 1), offlineState: 'wait', siteSubmitState: i < total - unconfirmed ? 'submitted' : 'collecting', siteSubmitted: i < total - unconfirmed };
  if (i < bound) r.siteIdentity = { id: 'row-' + (i + 1), userCode: 'U' + String(i + 1).padStart(2, '0') };
  return r;
});

test('submitted count must increase by exactly one; equal is pending, regression or jump blocks', () => {
  assert.deepEqual(CollectCount.classifyReadCount(9, 10), { ok: true, accepted: true, readCount: 10 });
  assert.deepEqual(CollectCount.classifyReadCount(9, 9), { ok: true, accepted: false });
  assert.equal(CollectCount.classifyReadCount(9, 8).ok, false);
  assert.equal(CollectCount.classifyReadCount(9, 11).code, 'read-count-jumped');
  assert.equal(CollectCount.classifyReadCount(-1, 0).ok, false);
});

test('one final inventory maps new rows newest-first and keeps all existing bindings', () => {
  const records = local(9, 29);
  for (let i = 9; i < 29; i++) delete records[i].siteIdentity;
  const rows = siteRows(29);
  const plan = CollectCount.planBatchBind(records, rows);
  assert.equal(plan.ok, true);
  assert.equal(plan.assignments.length, 20);
  assert.deepEqual(plan.assignments[0], { no: 'paper-10', userCode: 'U10', rowNo: 20, identity: { id: 'row-10', userCode: 'U10' } });
  assert.deepEqual(plan.assignments[19], { no: 'paper-29', userCode: 'U29', rowNo: 1, identity: { id: 'row-29', userCode: 'U29' } });
});

test('unbound local record must have been confirmed by count before binding', () => {
  const records = local(9, 29); records[28].siteSubmitState = 'collecting'; records[28].siteSubmitted = false;
  assert.equal(CollectCount.planBatchBind(records, siteRows(29)).code, 'local-not-confirmed');
});

test('extra, missing or duplicated site rows never get guessed onto a local paper', () => {
  const records = local(9, 29);
  assert.equal(CollectCount.planBatchBind(records, siteRows(28)).code, 'count-mismatch');
  assert.equal(CollectCount.planBatchBind(records, siteRows(30)).code, 'count-mismatch');
  const dup = siteRows(29); dup[2].id = dup[3].id;
  assert.equal(CollectCount.planBatchBind(records, dup).code, 'duplicate-site-identity');
  const missing = local(9, 29); missing[0].siteIdentity.id = 'gone';
  assert.equal(CollectCount.planBatchBind(missing, siteRows(29)).code, 'bound-row-missing');
});

test('new rows must still be zero score; partial saved binding is idempotent', () => {
  const records = local(9, 29); const rows = siteRows(29);
  rows[0].totalScore = 1;
  assert.equal(CollectCount.planBatchBind(records, rows).code, 'unexpected-score');
  rows[0].totalScore = 0;
  const first = CollectCount.planBatchBind(records, rows); assert.equal(first.ok, true);
  for (let i = 0; i < 5; i++) records[9 + i].siteIdentity = first.assignments[i].identity;
  const again = CollectCount.planBatchBind(records, rows);
  assert.equal(again.ok, true); assert.equal(again.assignments.length, 15);
  assert.equal(again.assignments[0].no, 'paper-15'); assert.equal(again.assignments[0].rowNo, 15);
  for (let i = 9; i < 29; i++) records[i].siteIdentity = first.assignments[i - 9].identity;
  assert.deepEqual(CollectCount.planBatchBind(records, rows), { ok: true, assignments: [], done: true });
});

test('renderer hot path reads only status/image/submit; inventory is used only by final batch', () => {
  const source = fs.readFileSync(path.join(__dirname, '../02-旧软件-稳定版/src/app.js'), 'utf8');
  const start = source.indexOf('async function offlineCollectOnlyStep(');
  const end = source.indexOf('\nasync function offlineStep(', start);
  assert.ok(start >= 0 && end > start);
  const fn = source.slice(start, end);
  const batchStart = source.indexOf('async function readCollectInventory(');
  const batchEnd = source.indexOf('async function offlineCollectOnlyStep(', batchStart);
  const batch = source.slice(batchStart, batchEnd);
  assert.match(fn, /waitCollectReadCount\(rec, 30000\)/);
  assert.match(fn, /sessionCollectCount\(\{ op: 'prepare'/);
  assert.match(fn, /bindCollectedIdentitiesOnce\(/);
  assert.doesNotMatch(fn, /waitCollectReceipt|finishAcceptedCollectReceipt|sessionCollectReceipt|CollectReceipt|siteReviewInventory/);
  assert.match(batch, /readCollectInventory\(\)/);
  assert.match(batch, /async function readCollectInventory\(/);
  assert.match(batch, /window\.CollectCount\.planBatchBind\(records, inv\.rows\)/);
  assert.doesNotMatch(batch, /readZhixueReviewInventory|collectReceipt/i);
  assert.match(source, /if \(collectOnly && collectCountAvailable\(\)\) return await offlineCollectOnlyStep\(paper\);/);
  assert.doesNotMatch(source, /if \(collectOnly && collectReceiptAvailable\(\)\) return await offlineCollectOnlyStep\(paper\);/);
});

test('main count handler persists baseline atomically and only confirms exactly +1', () => {
  const source = fs.readFileSync(path.join(__dirname, '../02-旧软件-稳定版/main.js'), 'utf8');
  const start = source.indexOf("ipcMain.handle('session-collect-count'");
  const end = source.indexOf("ipcMain.handle('site-submit-score'", start);
  assert.ok(start >= 0 && end > start);
  const h = source.slice(start, end);
  assert.match(h, /rec\.collectCount = rec\.collectCount \|\| \{ baseline, preparedAt: now \};/);
  assert.match(h, /already: !!rec\.collectCount\.confirmedAt/);
  assert.match(h, /rec\.siteSubmitState !== 'collecting' \|\| rec\.siteSubmitted/);
  assert.match(h, /rec\.siteSubmitState = 'collecting'/);
  assert.match(h, /seen !== baseline \+ 1/);
  assert.match(h, /rec\.siteSubmitState = 'submitted';\s*rec\.siteSubmitted = true;/);
  assert.doesNotMatch(h, /ReviewInventory|CollectReceipt\.classify/);
});
