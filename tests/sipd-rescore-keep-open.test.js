const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '..', '02-旧软件-稳定版', 'src', 'app.js'), 'utf8');

test('Sipd auto rescore keeps the review panel open only after readback succeeds', () => {
  const start = src.indexOf('const keepReviewOpen = !!(');
  const end = src.indexOf('return { ok: true, reviewed: true, verifiedScore:', start);
  assert.ok(start > 0 && end > start);
  const tail = src.slice(start, end);
  assert.match(tail, /autoRescore && String\(\(currentSiteAdapter\(\) \|\| \{\}\)\.id \|\| ''\) === 'sipd'/);
  assert.match(tail, /if \(!keepReviewOpen\) await siteEvalSafe\(window\.SiteControlReview\.scripts\.closeReview\(\)\)/);
  // 前面先验证分数，再决定是否关闭；绝不能把未确认的提交当作成功留着面板继续下一份。
  const verify = src.lastIndexOf('const verify = await waitReviewScoreAfterSubmit(rowId, wantScore, 4000);', start);
  assert.ok(verify > 0 && verify < start);
  assert.ok(src.indexOf('if (!verify.ok)', verify) < start);
});

test('Sipd review close is still available to the non-Sipd/private path', () => {
  assert.match(src, /reviewPanelKeptOpen: keepReviewOpen/);
  assert.equal((src.match(/scripts\.closeReview\(\)/g) || []).length >= 1, true);
});
