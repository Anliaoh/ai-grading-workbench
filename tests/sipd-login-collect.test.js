'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const sipd = require('../02-旧软件-稳定版/src/site-adapters/sipd.js');

test('Shangjin login submits once and waits for a stable logged-in page', () => {
  const app = fs.readFileSync(path.join(__dirname, '../02-旧软件-稳定版/src/app.js'), 'utf8');
  const start = app.indexOf('// 上进等可自动化站点：提交登录只发一次');
  const end = app.indexOf('    watchSiteLogin();', start);
  assert.ok(start > 0 && end > start);
  const loop = app.slice(start, end);
  assert.match(loop, /let submitted = false;/);
  assert.match(loop, /if \(!submitted\) \{\s*a = await window\.api\.siteAutofillLogin\(\);/);
  assert.equal((loop.match(/window\.api\.siteAutofillLogin\(\)/g) || []).length, 1);
  assert.match(loop, /if \(a && a\.ok && \(a\.submitted \|\| a\.phase === 'filled'\)\) \{\s*submitted = true;/);
  assert.match(loop, /const confirmed = await siteStatusLite\(\);/);
  assert.match(loop, /confirmed && confirmed\.ok && \(confirmed\.taskList \|\| confirmed\.ready\)/);
  assert.match(loop, /submitted && !wsLoggedIn/);
  // 智学仍沿用“只填表、不提交、交老师验证”的分支。
  assert.match(loop, /if \(a && a\.ok && a\.phase === 'teacher-verify'\)/);
});

test('Shangjin status/submit close only the tutorial overlay, never its persistent preference', () => {
  const op = sipd.pageOp.toString();
  assert.match(op, /if \(isView\(\) && vis\(q\('#tipsModal'\)\)\) \{\s*await dismissTips\(\);\s*s = state\(\);/);
  assert.match(op, /if \(!\(await dismissTips\(\)\)\) return \{ ok: false, code: 'tips-modal-open'/);
  const submitStart = op.indexOf("if (op === 'submitScore')");
  const beforeStart = op.indexOf('const before = identity(state().p)', submitStart);
  assert.ok(op.indexOf('await dismissTips()', submitStart) < beforeStart);
  const fnStart = op.indexOf('const dismissTips = async');
  const fnEnd = op.indexOf("if (op === 'status')", fnStart);
  const dismiss = op.slice(fnStart, fnEnd);
  assert.match(dismiss, /button\.close\[data-dismiss="modal"\]/);
  assert.match(dismiss, /close\.click\(\)/);
  assert.doesNotMatch(dismiss, /innerText[^\n]*不再提示|t === '不再提示'/);
});

test('Shangjin waitNext also dismisses a tutorial that reappears between papers', () => {
  const op = sipd.pageOp.toString();
  const w = op.indexOf("if (op === 'waitNext')");
  assert.ok(w > 0);
  const loop = op.slice(w, op.indexOf("if (op === 'goTaskList')", w));
  assert.match(loop, /if \(isView\(\) && vis\(q\('#tipsModal'\)\)\) await dismissTips\(\);/);
});
