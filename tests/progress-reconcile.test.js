'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { reconcile } = require('../02-旧软件-稳定版/src/grading/progress-reconcile.js');

const base = { enabled: true, archived: false, total: 32, localFinalDone: 20, localAccounted: 20, siteDone: 24, keepTail: 12, tailPending: 12, externalRead: 0 };

test('网站已阅超过首轮目标时，单列无主差额与实际剩余', () => {
  const result = reconcile(base);
  assert.equal(result.anomalous, true);
  assert.equal(result.code, 'site-ahead');
  assert.equal(result.siteAhead, 4);
  assert.equal(result.unattributedSite, 4);
  assert.equal(result.overTail, 4);
  assert.equal(result.siteRemaining, 8);
  assert.equal(result.expectedTailPending, 12);
  assert.equal(result.displayTailPending, 8);
  assert.ok(result.message.includes('网站已阅 24/32'));
  assert.ok(result.message.includes('多出 4 条'));
  assert.ok(result.message.includes('还剩 8 份未阅'));
});

test('两本账一致时沿用本机尾卷待办', () => {
  const result = reconcile({ ...base, siteDone: 20 });
  assert.equal(result.anomalous, false);
  assert.equal(result.overTail, 0);
  assert.equal(result.siteRemaining, 12);
  assert.equal(result.displayTailPending, 12);
  assert.equal(result.message, '');
});

test('正常录入中网站先于本地落盘，不误报为无主记录', () => {
  const result = reconcile({ ...base, localFinalDone: 12, localAccounted: 16, siteDone: 16, tailPending: 0 });
  assert.equal(result.anomalous, false);
  assert.equal(result.siteAhead, 4);
  assert.equal(result.unattributedSite, 0);
  assert.equal(result.overTail, 0);
  assert.equal(result.displayTailPending, 0);
});

test('本地流水线仍在交卷或回写时，等待静止后再报警', () => {
  const result = reconcile({ ...base, localFinalDone: 12, localAccounted: 16, siteDone: 24, pendingLocal: 4 });
  assert.equal(result.unattributedSite, 8);
  assert.equal(result.anomalous, false);
  assert.equal(result.displayTailPending, 12);
  const settled = reconcile({ ...base, localFinalDone: 16, localAccounted: 20, siteDone: 24, pendingLocal: 0 });
  assert.equal(settled.anomalous, true);
  assert.equal(settled.unattributedSite, 4);
});

test('归档任务不催核对，外部阅卷基线可解释的差额不算无主', () => {
  const archived = reconcile({ ...base, archived: true });
  assert.equal(archived.anomalous, false);
  assert.equal(archived.unattributedSite, 4);
  assert.equal(archived.displayTailPending, 12);
  assert.equal(archived.message, '');
  const external = reconcile({ ...base, externalRead: 4 });
  assert.equal(external.unattributedSite, 0);
  assert.equal(external.anomalous, false);
});

test('非法或为空的输入安全返回', () => {
  const result = reconcile({ enabled: false, total: 0, localFinalDone: -5, localAccounted: NaN, siteDone: 9999 });
  assert.equal(result.checked, false);
  assert.equal(result.anomalous, false);
  assert.equal(result.code, 'ok');
  assert.equal(result.displayTailPending, 0);
});
