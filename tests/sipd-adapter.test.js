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

test('Shangjin waitNext accepts the next paper when submit already waited into the page switch', async () => {
  const vm = require('node:vm');
  const img = {
    tagName: 'IMG', id: 'imageFullScreen', naturalWidth: 942, naturalHeight: 618,
    currentSrc: '', src: '', getAttribute(name) { return name === 'data-stu' ? '' : null; },
  };
  let secret = '421797102';
  const body = {};
  Object.defineProperty(body, 'innerText', { get() { return '密号：' + secret + ' 已阅 : 2 满分 <= 6'; } });
  const document = {
    title: '江西上进教育服务云平台', body,
    querySelector(s) { return s === '#imageFullScreen' ? img : null; }, querySelectorAll() { return [img]; },
  };
  Object.defineProperty(img, 'src', { get() { return 'https://sjjy-yuejuan.oss-cn-hangzhou.aliyuncs.com/markpic/scan/t/' + secret + '.jpg'; } });
  img.currentSrc = img.src;
  const ctx = {
    document, location: { pathname: '/mark/v6/view/test', href: 'https://www.sipd.cn/mark/v6/view/test' },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    setTimeout, clearTimeout, Date, Promise,
  };
  const pageOp = vm.runInNewContext('(' + sipd.pageOp.toString() + ')', ctx);
  // 提交前是 421797108；220ms 后页面已经换成第三份 421797102，才进入 waitNext。
  const moved = await pageOp('waitNext', { oldNo: '421797108', timeout: 100 });
  assert.equal(moved.ok, true);
  assert.equal(moved.changedBy, 'already-advanced');
  assert.equal(moved.secret, '421797102');
  // 不是上进新建记录的数字密号时不能凭不相等就认换卷，必须继续等真实变化/超时。
  const uncertain = await pageOp('waitNext', { oldNo: 'legacy-hash-or-row-id', timeout: 40 });
  assert.equal(uncertain.ok, false);
});

test('Shangjin automatic rescore keeps one review panel across records and verifies each row', () => {
  const app = fs.readFileSync(path.join(__dirname, '../02-旧软件-稳定版/src/app.js'), 'utf8');
  const fast = app.slice(app.indexOf('async function siteSipdReviewRescore'), app.indexOf('async function siteReviewRescore('));
  assert.match(fast, /evalOp\('reviewSelect'/);
  assert.match(fast, /evalOp\('reviewConfirm'/);
  assert.match(fast, /expectedQuestionNo/);
  assert.match(fast, /confirmed\.confirmed === true/);
  assert.doesNotMatch(fast, /reviewClose|siteHideWindow/);
  assert.match(app, /const sipdOnePanel = !!\(currentSiteAdapter\(\) && currentSiteAdapter\(\)\.id === 'sipd'\)/);
  assert.match(app, /if \(sipdBatch\) \{[\s\S]{0,220}await dismissSiteTips\(\);[\s\S]{0,220}siteSetSilent\(true\)/);
  assert.match(app, /if \(sipdBatch && sipdRescoreFastActive\)[\s\S]{0,220}reviewClose/);
  const op = sipd.pageOp.toString();
  assert.match(op, /if \(!found && jq && reviewTable\(\)\)/);
});
