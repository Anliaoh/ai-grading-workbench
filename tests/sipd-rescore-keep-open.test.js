const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'src', 'app.js'), 'utf8');
const review = require('../app/src/site-control/review.js');

test('Sipd auto rescore checks state before submit and only settles on a matching readback', () => {
  const start = src.indexOf('const keepReviewOpen = !!(');
  const end = src.indexOf('return { ok: true, reviewed: true, verifiedScore:', start);
  assert.ok(start > 0 && end > start);
  const tail = src.slice(start, end);
  assert.match(tail, /autoRescore && String\(\(currentSiteAdapter\(\) \|\| \{\}\)\.id \|\| ''\) === 'sipd'/);
  assert.match(tail, /if \(!keepReviewOpen\) await siteEvalSafe\(window\.SiteControlReview\.scripts\.closeReview\(\)\)/);
  // 自动上进路径先查当前分：已是目标分只结账不提交；否则提交一次并立即查状态。
  assert.match(src, /const autoSipd = !!\(autoRescore && String/);
  assert.match(src, /const beforeScore = await readReviewScoreSnapshot\(rowId, readAheadSecrets\)/);
  assert.match(src, /skippedExisting: true/);
  assert.match(src, /const nowScore = await readReviewScoreSnapshot\(rowId, readAheadSecrets\)/);
  assert.match(src, /code: 'review-confirm-deferred', rowId, scoreBefore:/);
  // 手动路径仍保留原有有限等待，不得降低人工回评的确认标准。
  assert.match(src, /verify = await waitReviewScoreAfterSubmit\(rowId, wantScore, 4000, readAheadSecrets\)/);
});

test('Sipd review close is still available to the non-Sipd/private path', () => {
  assert.match(src, /reviewPanelKeptOpen: keepReviewOpen/);
  assert.equal((src.match(/scripts\.closeReview\(\)/g) || []).length >= 1, true);
});

test('combined read fetches current score and next visible row in one read-only page call', () => {
  const current = { id: 'row_A', cells: [{ innerText: '1' }, { innerText: '6' }] };
  const next = { id: 'row_B', cells: [{ innerText: '2' }, { innerText: '0' }] };
  const doc = { getElementById: id => ({ row_A: current, row_B: next })[id] || null };
  const out = vm.runInNewContext(review.scripts.readRowAndNeighbors('row_A', ['B', 'missing']), { document: doc, window: {}, MouseEvent: class {} });
  assert.equal(out.found, true);
  assert.equal(out.score, 6);
  assert.equal(out.nextRows.B.rowId, 'row_B');
  assert.equal(out.nextRows.B.cells.join(','), '2,0');
  assert.equal(out.nextRows.missing, undefined);
});

test('cached locator only activates a fresh DOM row with matching id; missing row falls back', () => {
  let clicks = 0;
  const next = { id: 'row_B', cells: [{ innerText: '2' }, { innerText: '0' }], scrollIntoView() {}, dispatchEvent() { clicks++; } };
  const doc = { getElementById: id => id === 'row_B' ? next : null };
  const env = { document: doc, window: {}, MouseEvent: class {} };
  const ok = vm.runInNewContext(review.scripts.activateReviewRow('row_B'), env);
  assert.equal(ok.ok, true);
  assert.equal(ok.rowId, 'row_B');
  assert.equal(clicks, 3);
  const gone = vm.runInNewContext(review.scripts.activateReviewRow('row_C'), env);
  assert.equal(gone.ok, false);
  // 应用层必须核对密号对应的 rowId，并在缓存失效时回退完整定位。
  assert.match(src, /hintedId === 'row_' \+ secret/);
  assert.match(src, /if \(!located\) located = await locateReviewRow\(/);
});

test('read-ahead is cached only after current submission was read back and panel was kept open', () => {
  assert.match(src, /if \(rr && rr\.ok && rr\.reviewPanelKeptOpen && nextItem && nextSecret && rr\.nextRows && rr\.nextRows\[nextSecret\]\)/);
  assert.match(src, /readAheadHints\.set\(nextItem\.no, rr\.nextRows\[nextSecret\]\)/);
  assert.match(src, /const nowScore = await readReviewScoreSnapshot\(rowId, readAheadSecrets\)/);
});

test('unconfirmed Sipd writeback is retry-scheduled instead of blocking the batch', () => {
  assert.match(src, /submitted: true, deferred: true, retryScheduled: true, effect: 'unknown'/);
  assert.match(src, /deferRetry: !!\(r && r\.deferred && r\.retryScheduled\)/);
  assert.match(src, /if \(r && r\.deferred\) st\.deferred = \(st\.deferred \|\| 0\) \+ 1/);
  // 延后路径不是“本地超时/不确定锁”：不能写 quarantine，否则整批又会被锁死。
  assert.doesNotMatch(src.slice(src.indexOf("code: 'review-confirm-deferred'"), src.indexOf("code: 'review-confirm-deferred'") + 500), /quarantine:\s*true/);
});

test('deferred writeback is persisted with cooldown and reordered behind fresh papers', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'app', 'main.js'), 'utf8');
  assert.match(main, /lastCode === 'review-confirm-deferred'/);
  assert.match(main, /graded\.sort\(\(a, b\) => \(deferredRank\(a\) - deferredRank\(b\)\)/);
  assert.match(main, /if \(p\.deferRetry && String\(p\.deferCode \|\| ''\) === 'review-confirm-deferred'\)/);
  assert.match(main, /nextRetryAt: new Date\(Date\.now\(\) \+ waitMs\)\.toISOString\(\), deferred: true/);
});

test('Sipd review input and click are one continuous action without review-only sleep', () => {
  const adapter = fs.readFileSync(path.join(__dirname, '..', 'app', 'src', 'site-adapters', 'sipd.js'), 'utf8');
  assert.match(adapter, /if \(!review\) await sleep\(40\)/);
  assert.doesNotMatch(adapter, /await sleep\(review \? 500 : 220\)/);
  assert.match(adapter, /if \(!review\) await sleep\(220\)/);
});
