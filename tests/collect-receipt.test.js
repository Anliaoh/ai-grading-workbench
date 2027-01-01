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

test('capture baseline is accepted only from the same ready paper with a complete count', () => {
  const good = { ok: true, ready: true, no: 'paper-A', readCount: 9, totalPapers: 29 };
  assert.deepEqual(CollectCount.baselineFromCapture(good, 'paper-A'), { ok: true, readCount: 9, totalPapers: 29 });
  assert.equal(CollectCount.baselineFromCapture({ ...good, readCount: 0 }, 'paper-A').ok, true);
  for (const bad of [
    { ...good, ok: false }, { ...good, ready: false }, { ...good, no: 'paper-B' },
    { ...good, readCount: undefined }, { ...good, readCount: -1 }, { ...good, readCount: 1.5 },
    { ...good, readCount: 30 }, { ...good, totalPapers: 0 }, { ...good, totalPapers: undefined },
  ]) assert.equal(CollectCount.baselineFromCapture(bad, 'paper-A').ok, false);
  assert.equal(CollectCount.baselineFromCapture(good, '').ok, false);
  assert.equal(CollectCount.baselineFromCapture(null, 'paper-A').ok, false);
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

test('分页重影行确定性落位：只去掉重影槽位那一份，其余绑定不前移错位', () => {
  const rows = siteRows(4);
  const kept = rows.find(r => r.rowNo === 4);
  kept.shadowRowNos = [5];
  const records = Array.from({ length: 5 }, (_, i) => ({
    no: 'paper-' + (i + 1), offlineState: 'wait', siteSubmitted: true, siteSubmitState: 'submitted',
    collectCount: { baseline: i, readCount: i + 1, confirmedAt: '2027-01-01T00:00:00.000Z' }
  }));
  const plan = CollectCount.planBatchBind(records, rows);
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.duplicateExtras.map(x => x.no), ['paper-1']);
  assert.equal(plan.assignments.length, 4);
  assert.equal(plan.assignments[0].no, 'paper-2');
  assert.equal(plan.assignments[0].rowNo, 4);
  assert.equal(plan.assignments[3].no, 'paper-5');
  assert.equal(plan.assignments[3].rowNo, 1);
  assert.equal(new Set(plan.assignments.map(x => x.identity.id)).size, 4);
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

const legacyPrepared = () => {
  const records = local(9, 10);
  const last = records[9];
  last.siteSubmitted = false; last.siteSubmitState = 'prepared'; delete last.submittedAt;
  last.collectReceipt = { phase: 'prepared', beforeReadCount: 9 };
  return records;
};

test('resume accepts the real legacy tail and every valid new count state', () => {
  assert.deepEqual(CollectCount.validateCollectionProgress(legacyPrepared()), { ok: true });
  const confirmed = legacyPrepared(); const a = confirmed[9];
  delete a.collectReceipt; a.siteSubmitted = true; a.siteSubmitState = 'submitted';
  a.collectCount = { baseline: 9, readCount: 10, confirmedAt: 'now' };
  assert.deepEqual(CollectCount.validateCollectionProgress(confirmed), { ok: true });
  const pending = legacyPrepared(); const b = pending[9];
  delete b.collectReceipt; b.siteSubmitState = 'collecting';
  b.collectCount = { baseline: 9, preparedAt: 'now' };
  assert.deepEqual(CollectCount.validateCollectionProgress(pending), { ok: true });
});

test('crash after saving a tagged paper but before prepare is recoverable; untagged old unknown is not', () => {
  const fresh = legacyPrepared(); const a = fresh[9];
  delete a.collectReceipt; a.siteSubmitState = 'unknown'; a.collectByCount = true;
  assert.deepEqual(CollectCount.validateCollectionProgress(fresh), { ok: true });
  delete a.collectByCount;
  assert.equal(CollectCount.validateCollectionProgress(fresh).code, 'last-state-unknown');
  a.collectByCount = true; a.siteSubmitted = true;
  assert.equal(CollectCount.validateCollectionProgress(fresh).code, 'last-state-unknown');
});

test('an earlier saved-but-not-prepared paper resumes after a later paper was confirmed', () => {
  const records = legacyPrepared();
  const saved = records[9];
  delete saved.collectReceipt;
  saved.siteSubmitState = 'unknown'; saved.collectByCount = true; saved.siteSubmitted = false;
  records.push({ no: 'paper-11', offlineState: 'wait', siteSubmitState: 'submitted', siteSubmitted: true,
    collectCount: { baseline: 70, readCount: 71, confirmedAt: 'now' } });
  assert.deepEqual(CollectCount.validateCollectionProgress(records), { ok: true });
  assert.equal(CollectCount.isUnsubmittedFreshRecord(saved), true);
  // 没有 collectByCount 标记的旧 unknown 夹在中间仍然必须拦截，不能当作可重交的新卷。
  delete saved.collectByCount;
  assert.equal(CollectCount.validateCollectionProgress(records).code, 'earlier-unconfirmed');
});

test('legacy blocked or unknown receipts never resume as fresh work', () => {
  const blocked = legacyPrepared(); blocked[9].collectReceipt.phase = 'blocked'; blocked[9].siteSubmitState = 'failed';
  assert.equal(CollectCount.validateCollectionProgress(blocked).code, 'legacy-receipt-blocked');
  blocked[9].collectReceipt.phase = 'mystery';
  assert.equal(CollectCount.validateCollectionProgress(blocked).code, 'legacy-receipt-blocked');
  const failed = legacyPrepared(); delete failed[9].collectReceipt; failed[9].siteSubmitState = 'failed';
  assert.equal(CollectCount.validateCollectionProgress(failed).code, 'last-state-unknown');
});

test('resume stops on unresolved earlier papers, inconsistent identities and count proofs', () => {
  const earlier = legacyPrepared(); earlier[4].siteSubmitted = false;
  assert.equal(CollectCount.validateCollectionProgress(earlier).code, 'bound-not-submitted');
  const badIdentity = legacyPrepared(); badIdentity[2].siteIdentity = { id: 'row-3' };
  assert.equal(CollectCount.validateCollectionProgress(badIdentity).code, 'bound-identity-invalid');
  const badProof = legacyPrepared(); const rec = badProof[9];
  delete rec.collectReceipt; rec.siteSubmitted = true; rec.siteSubmitState = 'submitted';
  rec.collectCount = { baseline: 9, readCount: 11, confirmedAt: 'now' };
  assert.equal(CollectCount.validateCollectionProgress(badProof).code, 'count-proof-invalid');
  const badBaseline = legacyPrepared(); badBaseline[9].collectReceipt.beforeReadCount = -1;
  assert.equal(CollectCount.validateCollectionProgress(badBaseline).code, 'baseline-invalid');
});

test('collector uses the real tail setting, stops at target, and never guesses a baseline', () => {
  const source = fs.readFileSync(path.join(__dirname, '../02-旧软件-稳定版/src/app.js'), 'utf8');
  const start = source.indexOf('async function offlineCollectOnlyStep(');
  const end = source.indexOf('\nasync function offlineStep(', start);
  const fn = source.slice(start, end);
  assert.match(source, /function collectFeedTarget\(\)[\s\S]*?const tail = offlineKeepTail\(\);/);
  assert.doesNotMatch(source.slice(source.indexOf('function collectFeedTarget()'), source.indexOf('async function waitCollectReadCount')), /\|\| 3\b/);
  assert.match(fn, /window\.CollectCount\.validateCollectionProgress\(records\)/);
  assert.match(fn, /if \(records\.length >= target\) \{\s*\/\/[^\n]*\n\s*if \(!await bindCollectedIdentitiesOnce\(\)\) return 'break';\s*return 'break';/);
  assert.match(fn, /if \(after\.length >= target\) \{\s*if \(!await bindCollectedIdentitiesOnce\(\)\) return 'break';\s*return 'break';\s*\}/);
  assert.doesNotMatch(fn, /return await bindCollectedIdentitiesOnce\(\) \? 'continue' : 'break'/);
  assert.doesNotMatch(fn, /records\.length - 1\)/);
  assert.match(fn, /collectByCount: true/);
  assert.match(fn, /const snap = window\.CollectCount\.baselineFromCapture\(img, no\);/);
  assert.match(fn, /if \(snap\.ok\) capturedBaseline = snap\.readCount;/);
  assert.match(fn, /if \(Number\.isInteger\(capturedBaseline\) && capturedBaseline >= 0\) baseline = capturedBaseline;/);
  assert.match(fn, /else \{\s*const st = await readCollectCountStatus\(\);/);
  assert.match(source, /const COLLECT_COUNT_SETTLE_MS = 100;/);
  assert.match(source, /const COLLECT_COUNT_RETRY_MS = 120;/);
  assert.match(source, /candidate\.readCount === read && candidate\.total === total/);
  assert.match(source, /Number\.isInteger\(total\) && total > 0 && read <= total/);
  assert.match(source, /const wait = waitMs === undefined \? 5000/);
});

test('Zhixue image snapshot carries baseline metadata through capture without changing the image', () => {
  const adapter = fs.readFileSync(path.join(__dirname, '../02-旧软件-稳定版/src/site-adapters/zhixue.js'), 'utf8');
  const imageStart = adapter.indexOf("if (op === 'image')");
  const imageEnd = adapter.indexOf("if (op === 'fillScore')", imageStart);
  const imageOp = adapter.slice(imageStart, imageEnd);
  assert.match(imageOp, /const card = readCard\(\);/);
  assert.match(imageOp, /ready: isMarking\(\) && reviewRows\(\)\.length === 0/);
  assert.match(imageOp, /readCount: card\.readCount/);
  assert.match(imageOp, /totalPapers: card\.total/);
  const main = fs.readFileSync(path.join(__dirname, '../02-旧软件-稳定版/main.js'), 'utf8');
  const capStart = main.indexOf('async function captureSiteImage()');
  const capEnd = main.indexOf("ipcMain.handle('site-image'", capStart);
  const cap = main.slice(capStart, capEnd);
  assert.match(cap, /const captureMeta = \{ no: String\(r\.no \|\| ''\), ready: r\.ready === true, readCount: r\.readCount, totalPapers: r\.totalPapers \};/);
  assert.equal((cap.match(/\.\.\.captureMeta/g) || []).length, 2);
  assert.doesNotMatch(cap, /webContents\.capturePage|source: 'capture'/);
  assert.match(cap, /original-image-unavailable/);
  assert.match(main, /ready: r\.ready === true, readCount: r\.readCount, totalPapers: r\.totalPapers \} : r;/);
});

test('main refuses stale blocked receipts while preserving the one allowed prepared migration', () => {
  const source = fs.readFileSync(path.join(__dirname, '../02-旧软件-稳定版/main.js'), 'utf8');
  const start = source.indexOf("ipcMain.handle('session-collect-count'");
  const end = source.indexOf("ipcMain.handle('site-submit-score'", start);
  const h = source.slice(start, end);
  assert.match(h, /if \(rec\.collectReceipt && rec\.collectReceipt\.phase !== 'prepared'\) return/);
  assert.match(h, /!rec\.collectCount && rec\.siteSubmitState && !\['unknown', 'prepared'\]\.includes\(rec\.siteSubmitState\)/);
  assert.match(h, /rec\.collectReceipt\.phase === 'prepared' \? Number\(rec\.collectReceipt\.beforeReadCount\)/);
  assert.match(source, /collectByCount: p\.collectByCount === true \? true : undefined/);
});

test('collect-count rebinding requires a confirmed +1 receipt and never reopens writeback-settled rows', () => {
  const source = fs.readFileSync(path.join(__dirname, '../02-旧软件-稳定版/main.js'), 'utf8');
  const start = source.indexOf('function confirmedCollectCountBinding(');
  const end = source.indexOf("ipcMain.handle('session-collect-receipt'", start);
  const h = source.slice(start, end);
  assert.match(h, /const source = \(p && p\.source === 'collect-count'\) \? 'collect-count' : 'submit-diff'/);
  assert.match(h, /if \(source === 'collect-count' && !confirmedCollectCountBinding\(rec\)\)/);
  assert.match(h, /Number\(c\.readCount\) === Number\(c\.baseline\) \+ 1 && rec\.collectByCount === true && rec\.siteSubmitted === true/);
  assert.match(h, /old\.id === identity\.id && old\.userCode === identity\.userCode/);
  assert.match(h, /code: 'identity-conflict'/);
  assert.match(h, /rec\.offlineProof\.kind === 'writeback' \|\| rec\.offlineProof\.kind === 'weekly-site-writeback'/);
  assert.match(h, /collectZeroSettled = rec\.offlineState === OFFLINE_RESCORED && rec\.offlineProof && rec\.offlineProof\.kind === 'collect-zero'/);
  assert.match(h, /!\(source === 'collect-count' && collectZeroSettled\)/);
  assert.match(h, /rec\.siteIdentity = \{ id: identity\.id, userCode: identity\.userCode, boundAt: new Date\(\)\.toISOString\(\), source \}/);
  assert.match(h, /requeueWeeklyPendingAfterBinding\(s, rec\)/);
  // 修复后单条补绑失败不再丢弃整批：重盘名单后只补尚未绑定的行，已成功项保留。
  const app = fs.readFileSync(path.join(__dirname, '../02-旧软件-稳定版/src/app.js'), 'utf8');
  const bindStart = app.indexOf('async function bindCollectedIdentitiesOnce()');
  const bindEnd = app.indexOf('\nasync function offlineCollectOnlyStep(', bindStart);
  const bind = app.slice(bindStart, bindEnd);
  assert.match(bind, /for \(let round = 0; round < 3; round\+\+\)/);
  assert.match(bind, /source: 'collect-count'/);
  assert.match(bind, /if \(round \+ 1 < 3\) \{ await sleep\(500\); continue; \}/);
  assert.match(bind, /await refreshSession\(\);\s*if \(round \+ 1 < 3\) await sleep\(500\);/);
  // 批量补绑请求成功不等于每份都绑上；刷新后仍有未绑定记录必须失败，不能继续判分/写回。
  assert.match(bind, /await refreshSession\(\);\s*const remaining = \(\(currentSession && currentSession\.records\) \|\| \[\]\)\.filter\(/);
  assert.match(bind, /if \(remaining\.length\) \{[\s\S]*?lastFailure = `网站名单已核对，但仍有 \$\{remaining\.length\} 份原卷没有绑定网站学生身份/);
  assert.match(bind, /if \(round \+ 1 < 3\) \{ await sleep\(500\); continue; \}/);
  assert.match(bind, /toast\('名单已核对，但' \+ lastFailure[\s\S]*?return false;/);
  assert.doesNotMatch(bind, /identity: \{ id: 'row-/, '不能在生产补绑函数里硬编码或猜网站身份');
});
