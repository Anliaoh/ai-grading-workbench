const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..', '02-旧软件-稳定版');
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
const app = fs.readFileSync(path.join(root, 'src', 'app.js'), 'utf8');
const adapter = fs.readFileSync(path.join(root, 'src', 'site-adapters', 'zhixue.js'), 'utf8');

test('智学尾卷提交不再交前/交后各做一次全表盘点，只在确认收分后读取最新一页', () => {
  const start = main.indexOf("ipcMain.handle('tail-direct-submit'");
  const end = main.indexOf("ipcMain.handle('", start + 20);
  const submit = main.slice(start, end > start ? end : start + 8000);
  assert.doesNotMatch(submit, /directIdentityBefore/);
  assert.doesNotMatch(submit, /readZhixueReviewInventory\s*\(/);
  assert.match(submit, /bindZhixueTailAfterSubmit\(s, rec\)/);
  const bind = main.slice(main.indexOf('async function bindZhixueTailAfterSubmit'), main.indexOf('async function bindZhixueReviewAfterSubmit'));
  assert.match(bind, /readZhixueNewestReviewRows\(\)/);
  assert.match(bind, /bindOnlyUnassignedRow\(assigned, inv\.rows\)/);
  assert.match(bind, /source: 'tail-newest-row'/);
  const newest = adapter.slice(adapter.indexOf("if (op === 'reviewNewestRows')"), adapter.indexOf("if (op === 'reviewInventory')"));
  assert.match(newest, /ensureQuestion\(wanted\)/);
  assert.match(newest, /snapshot\.page > 1/);
  assert.doesNotMatch(newest, /#RemarkNext/);
});

test('尾卷提交成功后按剩余尾卷额度继续原地推进，不再因本地无预抓下一份而退出', () => {
  const start = app.indexOf('const remainingTail = ((currentSession');
  const block = app.slice(start, start + 2400);
  assert.match(block, /currentView\.canonical && currentView\.canonical\.tailPending/);
  assert.match(block, /Math\.max\(remainingTail, canonicalTailLeft\)/);
  assert.match(block, /if \(!tailLeft \|\| allDoneNow\)/);
  const after = app.slice(start, start + 6500);
  assert.ok(after.indexOf('const advanced = await tailDirectAdvance') > after.indexOf('const tailLeft ='));
  assert.ok(after.indexOf('const advanced = await tailDirectAdvance') > after.indexOf('if (!tailLeft || allDoneNow)'));
});
