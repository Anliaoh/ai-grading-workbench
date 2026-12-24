'use strict';
// Electron 主进程不能直接在 node:test 启动；这里核对真实入口没有绕过站点串行队列。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const main = fs.readFileSync(path.join(__dirname, '..', '02-旧软件-稳定版', 'main.js'), 'utf8');

function handler(name) {
  const token = "ipcMain.handle('" + name + "'";
  const start = main.indexOf(token);
  assert.ok(start > 0, name + ' handler must exist');
  const next = main.indexOf('\nipcMain.', start + token.length);
  return main.slice(start, next > 0 ? next : undefined);
}

test('所有站点回写和老师回评入口统一走主进程队列', () => {
  for (const name of ['site-zhixue-review', 'site-submit-score', 'site-review-manual-grade', 'site-review-evidence', 'site-review-inventory']) {
    const block = handler(name);
    assert.match(block, /withSiteOperationLock\(/, name + ' must be serialized in main');
  }
  assert.match(main, /SiteOperationQueue\.createQueue\(\)/);
  assert.doesNotMatch(main, /withSiteManualReviewLock/, '旧的局部锁不得再与统一队列并存');
});

test('老师尾卷直判的提交与抓取也使用同一个主进程队列', () => {
  for (const name of ['tail-direct-submit', 'tail-direct-fetch']) {
    const block = handler(name);
    assert.match(block, new RegExp("withSiteOperationLock\\(\\s*['\"]" + name + "['\"]"));
  }
});

test('主进程队列在回写及尾卷入口注册前完成初始化', () => {
  const init = main.indexOf('const siteOperationQueue = SiteOperationQueue.createQueue()');
  const firstTail = main.indexOf("ipcMain.handle('tail-direct-fetch'");
  assert.ok(init > 0 && init < firstTail);
  const block = main.slice(main.indexOf('function withSiteOperationLock('), main.indexOf('function zhixueManualGuard('));
  assert.match(block, /siteOperationQueue\.run\(owner, fn\)/);
});
