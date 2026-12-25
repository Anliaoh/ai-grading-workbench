const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = fs.readFileSync(path.join(__dirname, '..', '02-旧软件-稳定版', 'src', 'app.js'), 'utf8');
const review = require('../02-旧软件-稳定版/src/site-control/review.js');

test('Sipd auto rescore keeps the review panel open only after readback succeeds', () => {
  const start = src.indexOf('const keepReviewOpen = !!(');
  const end = src.indexOf('return { ok: true, reviewed: true, verifiedScore:', start);
  assert.ok(start > 0 && end > start);
  const tail = src.slice(start, end);
  assert.match(tail, /autoRescore && String\(\(currentSiteAdapter\(\) \|\| \{\}\)\.id \|\| ''\) === 'sipd'/);
  assert.match(tail, /if \(!keepReviewOpen\) await siteEvalSafe\(window\.SiteControlReview\.scripts\.closeReview\(\)\)/);
  // 前面先验证分数，再决定是否关闭；绝不能把未确认的提交当作成功留着面板继续下一份。
  const verify = src.lastIndexOf('const verify = await waitReviewScoreAfterSubmit(rowId, wantScore, 4000, readAheadSecrets);', start);
  assert.ok(verify > 0 && verify < start);
  assert.ok(src.indexOf('if (!verify.ok)', verify) < start);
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
  assert.match(src, /const verify = await waitReviewScoreAfterSubmit\(rowId, wantScore, 4000, readAheadSecrets\)/);
});
