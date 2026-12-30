const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '02-旧软件-稳定版');
const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
const app = fs.readFileSync(path.join(ROOT, 'src', 'app.js'), 'utf8');

test('周测统一核对页：评分标准读取同时切到所属子会话的 offline 目录', () => {
  const start = main.indexOf("ipcMain.handle('offline-rubric-read'");
  const end = main.indexOf("ipcMain.handle('pick-image'", start);
  assert.ok(start >= 0 && end > start);
  const handler = main.slice(start, end);
  assert.match(handler, /withWeeklyOwnerScope\(p/);
  assert.match(handler, /return withOfflinePaths\(s, \(\) => \{/);
  assert.match(handler, /readAcceptedRubric\(s && s\.id, cfg\)/);
  assert.match(handler, /offlinePaths\(\)\.root/);
});

test('周测统一核对页：切换当前卷时重读该题 rubric，不沿用上一题标准', () => {
  const start = app.indexOf('function focusWeeklyRubricForCurrent()');
  const end = app.indexOf('function renderReviewRubric(', start);
  assert.ok(start >= 0 && end > start);
  const fn = app.slice(start, end);
  assert.match(fn, /loadFocusedRubric\(reviewOwnerPayload\(it\)\)/);
  assert.match(fn, /focusedRubricOwnerKey !== key/);
  assert.match(fn, /focusedRubricCache = null/);
  assert.match(fn, /renderReviewRubric\(\)/);
});
