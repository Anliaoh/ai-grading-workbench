const test = require('node:test');
const assert = require('node:assert/strict');
const policy = require('../02-旧软件-稳定版/src/writeback-retry-policy.js');

test('首次回写保留完整的 25.2 秒确认窗口', () => {
  assert.equal(policy.confirmTimeoutMs(), policy.FIRST_CONFIRM_TIMEOUT_MS);
  assert.equal(policy.confirmTimeoutMs({ retry: false }), 25200);
});

test('已失败的后续回写将等待上限缩短到 10 秒', () => {
  assert.equal(policy.confirmTimeoutMs({ retry: true }), policy.RETRY_CONFIRM_TIMEOUT_MS);
  assert.equal(policy.confirmTimeoutMs({ retry: true }), 10000);
});

test('显式等待时间必须落在安全范围内', () => {
  assert.equal(policy.confirmTimeoutMs({ timeoutMs: 12000 }), 12000);
  assert.equal(policy.confirmTimeoutMs({ timeoutMs: 1 }), 6000);
  assert.equal(policy.confirmTimeoutMs({ timeoutMs: 999999 }), 30000);
  assert.equal(policy.confirmTimeoutMs({ timeoutMs: 'bad', retry: true }), 10000);
});
