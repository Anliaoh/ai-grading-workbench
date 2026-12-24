const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const reg = require('../02-旧软件-稳定版/src/site-adapters/index.js');
const sipd = require('../02-旧软件-稳定版/src/site-adapters/sipd.js');

test('Shangjin adapter is isolated, registered and self-contained', () => {
  assert.ok(reg.ids.includes('zhixue'));
  assert.ok(reg.ids.includes('sipd'));
  assert.equal(reg.forUrl('https://www.sipd.cn/marking/view/1').id, 'sipd');
  assert.equal(reg.forUrl('https://www.zhixue.com/').id, 'zhixue');
  assert.equal(sipd.code('status', null).startsWith('(' + sipd.pageOp.toString() + ')('), true);
  const src = fs.readFileSync(path.join(__dirname, '../02-旧软件-稳定版/src/site-adapters/sipd.js'), 'utf8');
  assert.match(src, /#imageFullScreen/);
  assert.match(src, /#submitMark/);
  assert.match(src, /密号/);
  assert.doesNotMatch(sipd.pageOp.toString(), /marking-answer-image|AfterCorrect|readCard\b|初评已阅量/);
  assert.equal(sipd.capabilities.review, true);
  assert.equal(sipd.capabilities.reviewUiOnly, true);
  for (const op of ['reviewInventory', 'reviewSelect', 'reviewImage', 'reviewConfirm', 'reviewClose']) {
    assert.doesNotThrow(() => new Function('return ' + sipd.code(op, {})));
  }
  assert.match(sipd.pageOp.toString(), /未回读到目标分数/);
  assert.match(sipd.pageOp.toString(), /reviewTab/);
});

test('Shangjin legacy template selectors stay inside its own adapter', () => {
  const generic = fs.readFileSync(path.join(__dirname, '../02-旧软件-稳定版/src/site-adapters/index.js'), 'utf8');
  assert.doesNotMatch(generic, /ipt_score|submitMark|imageFullScreen|lbl0OK/);
  const rep = fs.readFileSync(path.join(__dirname, '../02-旧软件-稳定版/main.js'), 'utf8');
  const capStart = rep.indexOf('async function captureSiteImage()');
  const capEnd = rep.indexOf("ipcMain.handle('site-image'", capStart);
  const cap = rep.slice(capStart, capEnd);
  assert.doesNotMatch(cap, /webContents\.capturePage/);
});
