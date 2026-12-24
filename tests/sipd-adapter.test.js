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

test('Shangjin count and score adapters match the real page format without sharing Zhixue selectors', () => {
  const op = sipd.pageOp.toString();
  // Real Shangjin pages render "已阅 : N" (spaces before the colon), while task lists may say "已阅量：N".
  assert.match(op, /已阅\\s\*量\?\\s\*\[:：\]/);
  assert.match(op, /planned/);
  assert.match(op, /question-mismatch/);
  // 阅卷页的“计划量”不是分发量/总份数，绝不能把它塞进 totalPapers。
  assert.doesNotMatch(op, /if\s*\(!total\s*&&\s*isView\(\)\)\s*total\s*=\s*planned/);
  assert.match(op, /totalPapers:\s*total,\s*planned/);
  const generic = require('../02-旧软件-稳定版/src/grading/collect-count.js');
  assert.deepEqual(generic.classifyReadCount(3, 4), { ok: true, accepted: true, readCount: 4 });
  assert.deepEqual(generic.classifyReadCount(3, 5), {
    ok: false, code: 'read-count-jumped', error: '网站已阅数从 3 变成 5，不是本次提交增加 1 份，请核对网站',
  });
});

test('Shangjin is wired only through its own adapter and generic count loop', () => {
  const root = path.join(__dirname, '..', '02-旧软件-稳定版');
  const rep = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'src', 'app.js'), 'utf8');
  assert.match(rep, /tad\.id === 'zhixue' \|\| tad\.id === 'sipd'/);
  assert.match(rep, /adapter\.id !== 'zhixue' && adapter\.id !== 'sipd'/);
  // Only Zhixue may reopen the old question page through its private switcher.
  assert.match(rep, /if \(adapter\.id === 'zhixue'\) \{[\s\S]{0,600}ensureQuestion/);
  assert.match(app, /sipd\\\.cn\$/);
  assert.match(app, /ad && ad\.id === 'zhixue'\) \|\|/);
  const indexHtml = fs.readFileSync(path.join(root, 'src', 'index.html'), 'utf8');
  // The browser registry reads the module globals, so the script must load
  // before index.js just like the Zhixue adapter.
  const sipdAt = indexHtml.indexOf('src="site-adapters/sipd.js"');
  const registryAt = indexHtml.indexOf('src="site-adapters/index.js"');
  assert.ok(sipdAt > 0 && registryAt > sipdAt, 'browser must load sipd.js before the adapter registry');
});

test('Shangjin zero-submit does not press the confirmed native submit twice', () => {
  const op = sipd.pageOp.toString();
  assert.match(op, /clearZeroCheck/);
  assert.match(op, /closeZeroModalOnce/);
  assert.match(op, /零分确认框未关闭，无法确认是否已提交/);
  // 真站用 iCheck 包隐藏的 checkbox；直接 input.click() 不生效。零分占位/正式录入前
  // 都必须用 iCheck API 关闭“0分确认”，而不是等确认框出现再靠点击兜底。
  assert.match(op, /jq\(chk\)\.iCheck\('uncheck'\)/);
  assert.match(op, /if \(!review\) zeroCheckCleared = await clearZeroCheck\(\)/);
});
