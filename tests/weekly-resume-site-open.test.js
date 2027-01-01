const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const app = fs.readFileSync(path.join(__dirname, '../02-旧软件-稳定版/src/app.js'), 'utf8');

test('weekly resume reopens the controlled site before switching the task question', () => {
  const runChild = app.indexOf('runChild: async (created, q) => {');
  const recover = app.indexOf('siteReady = await ensureSiteOpen()', runChild);
  const switchQuestion = app.indexOf('window.api.siteEnsureTaskQuestion', runChild);
  assert.ok(runChild > 0 && recover > runChild && switchQuestion > recover);
  const block = app.slice(runChild, switchQuestion);
  assert.match(block, /siteReady\.needLogin/);
  assert.match(block, /阅卷网站需要老师登录/);
  assert.match(block, /登录成功后点主按钮继续过卷/);
  assert.match(block, /return \{ ok: false, error: why \}/);
});

test('main window brings the controlled site forward when the background worker needs login', () => {
  const done = app.indexOf('function applyWeeklyBgDone');
  assert.ok(done > 0);
  const block = app.slice(done, done + 7000);
  assert.match(block, /\/登录\/\.test\(err\)/);
  assert.match(block, /siteShowWindow\(\{ *manual: *true *\}\)/);
  assert.match(block, /resumeWeeklyAfterLogin\(pid\)/);
});

test('after the teacher finishes login the main window starts the interrupted weekly collection automatically', () => {
  const fn = app.indexOf('function resumeWeeklyAfterLogin(pid)');
  assert.ok(fn > 0);
  const block = app.slice(fn, fn + 2200);
  assert.match(block, /siteReadStatus\(\)/);
  assert.match(block, /st\.loginPage !== true/);
  assert.match(block, /st\.teacherText/);
  assert.match(block, /window\.api\.weeklyBgStart\(\{ parentId \}\)/);
  assert.match(block, /阅卷网站已登录，自动继续周测过卷/);
  assert.match(block, /setTimeout\(poll, 1500\)/);
});
