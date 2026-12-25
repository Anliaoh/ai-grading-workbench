'use strict';
// 回写失败不是无限后台重试：普通失败最多自动试三次（含首次），到点再试；
// 身份/契约等不能靠重试解决的问题立即交给老师。下面既驱动真实策略，也把
// 主进程的持久记账函数放入隔离上下文，验证重启依赖的是答卷字段而不是内存。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..', '02-旧软件-稳定版');
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
const app = fs.readFileSync(path.join(root, 'src', 'app.js'), 'utf8');
const policy = require(path.join(root, 'src', 'writeback-retry-policy.js'));

test('普通回写失败自动预算为三次，间隔10秒、30秒，第三次后交老师', () => {
  assert.equal(policy.MAX_AUTO_ATTEMPTS, 3);
  const transient = { ok: false, code: 'review-confirm-timeout', effect: 'unknown' };
  const first = policy.decide(0, transient);
  assert.deepEqual([first.action, first.attempts, first.manual, first.delayMs], ['retry', 1, false, 10000]);
  const second = policy.decide(first.attempts, transient);
  assert.deepEqual([second.action, second.attempts, second.manual, second.delayMs], ['retry', 2, false, 30000]);
  const third = policy.decide(second.attempts, transient);
  assert.deepEqual([third.action, third.attempts, third.manual, third.reason], ['manual', 3, true, 'attempts-exhausted']);
  assert.equal(policy.decide(0, { ok: true }).action, 'settle');
});

test('身份或分数契约错误不空耗提交次数；回调层自主超时仍隔离不动', () => {
  for (const code of ['identity-not-found', 'identity-mismatch', 'score-record-mismatch', 'writeback-quarantined']) {
    const d = policy.decide(0, { ok: false, code });
    assert.equal(d.action, 'manual', code);
    assert.equal(d.attempts, 1, code);
    assert.equal(d.reason, 'requires-teacher', code);
  }
  for (const flag of ['localUncertain', 'quarantined']) {
    assert.equal(policy.decide(0, { ok: false, code: 'review-call-timeout', [flag]: true }).action, 'manual', flag);
  }
  const safe = policy.decide(0, { ok: false, code: 'review-submit-unconfirmed', effect: 'none' });
  assert.deepEqual([safe.action, safe.reason, safe.delayMs], ['retry', 'safe-before-submit', 10000]);
});

function outcomeHarness() {
  const start = main.indexOf('function recordZhixueRescoreOutcome(');
  const end = main.indexOf("ipcMain.handle('session-writeback-manual-requeue'", start);
  assert.ok(start > 0 && end > start);
  const state = { saves: 0 };
  const context = {
    WritebackRetryPolicy: policy, OFFLINE_GRADED: 'graded', OFFLINE_RESCORED: 'rescored',
    saveSession: () => { state.saves++; }
  };
  context.record = vm.runInNewContext('(' + main.slice(start, end) + ')', context);
  return { record: context.record, state };
}

test('真实主进程函数把失败次数与冷却到点时间持久化，第三次后保留分数交老师', () => {
  const { record, state } = outcomeHarness();
  const rec = { no: 'p1', offlineState: 'graded', offlineScore: 10, writebackPending: { at: 'old' } };
  const session = { records: [rec] };
  const transient = { handled: true, ok: false, code: 'review-confirm-timeout', error: '确认超时', effect: 'unknown' };
  const before = Date.now();
  const one = record(session, { no: 'p1', score: 10, autoRescore: true }, transient);
  assert.equal(one.retryScheduled, true);
  assert.equal(one.attempts, 1);
  assert.equal(one.retryDelayMs, 10000);
  assert.equal(rec.writebackRetry.attempts, 1);
  assert.equal(rec.writebackRetry.lastCode, 'review-confirm-timeout');
  assert.ok(rec.writebackRetry.nextRetryAt);
  assert.ok(Date.parse(rec.writebackRetry.nextRetryAt) >= before + 8000);
  assert.ok(rec.writebackPending, '结果未知时不能清在途标记');
  const two = record(session, { no: 'p1', score: 10, autoRescore: true }, transient);
  assert.equal(two.retryDelayMs, 30000);
  assert.equal(rec.writebackRetry.attempts, 2);
  const three = record(session, { no: 'p1', score: 10, autoRescore: true }, transient);
  assert.equal(three.manualReview, true);
  assert.equal(three.retryScheduled, false);
  assert.equal(three.maxAutoAttempts, 3);
  assert.equal(rec.writebackManualReview.attempts, 3);
  assert.equal(rec.writebackManualReview.reason, 'attempts-exhausted');
  assert.equal(rec.writebackRetry, undefined);
  assert.equal(rec.offlineScore, 10, '只交老师核对，不改分也不丢答卷');
  assert.equal(state.saves, 3);
});

test('自动预算只约束后台队列；迟到旧分数或老师手动改分失败不记入自动次数', () => {
  const { record, state } = outcomeHarness();
  const rec = { no: 'p1', offlineState: 'graded', offlineScore: 10 };
  const session = { records: [rec] };
  const failed = { handled: true, ok: false, code: 'review-confirm-timeout', error: '确认超时', effect: 'unknown' };
  assert.equal(record(session, { no: 'p1', score: 10, autoRescore: false }, failed), failed);
  assert.equal(rec.writebackRetry, undefined);
  record(session, { no: 'p1', score: 10, autoRescore: true }, failed);
  const snapshot = JSON.stringify(rec);
  record(session, { no: 'p1', score: 5, autoRescore: true }, failed);
  assert.equal(JSON.stringify(rec), snapshot, '旧分数的迟到结果不能消耗新分的重试预算');
  rec.offlineState = 'rescored';
  const settledSnapshot = JSON.stringify(rec);
  record(session, { no: 'p1', score: 10, autoRescore: true }, failed);
  assert.equal(JSON.stringify(rec), settledSnapshot, '已结账后的迟到失败不能把记录重新降级或改账');
  assert.equal(state.saves, 1);
});

test('适配器明确未提交时清在途标记，成功后清预算；已交老师后迟到失败保持锁定', () => {
  const { record } = outcomeHarness();
  const rec = { no: 'p1', offlineState: 'graded', offlineScore: 10, writebackPending: { at: 'old' } };
  const session = { records: [rec] };
  const beforeSubmit = { handled: true, ok: false, code: 'review-selection-changed', effect: 'none', guard: 'before-fill', error: '选中行已变' };
  const first = record(session, { no: 'p1', score: 10, autoRescore: true }, beforeSubmit);
  assert.equal(first.manualReview, true, '身份保护错误直接交老师');
  assert.equal(rec.writebackPending, undefined, '适配器证明尚未提交时不留在途标记');
  const again = record(session, { no: 'p1', score: 10, autoRescore: true }, { handled: true, ok: false, code: 'review-confirm-timeout', effect: 'unknown' });
  assert.equal(again.manualReview, true);
  assert.equal(rec.writebackManualReview.attempts, 1);
  assert.equal(rec.writebackRetry, undefined, '并发迟到失败不能把人工锁定降回自动重试');
  const ok = record(session, { no: 'p1', score: 10, autoRescore: true }, { handled: true, ok: true, verifiedScore: 10 });
  assert.equal(ok.ok, true);
  assert.equal(rec.writebackRetry, undefined);
  assert.equal(rec.writebackManualReview, undefined);
  assert.equal(rec.writebackPending, undefined);
});

test('队列只收未交老师的到期项，界面先处理人工清单，重排入口保留分数并重新给预算', () => {
  const plan = main.slice(main.indexOf("ipcMain.handle('offline-rescore-plan'"), main.indexOf("ipcMain.handle('session-offline-score'"));
  assert.match(plan, /!r\.writebackManualReview\s*&&\s*retryReady\(r\)/);
  assert.match(plan, /const retryReady = r =>/);
  assert.match(plan, /Date\.now\(\) >= due/);
  assert.match(plan, /manualReviewCount:\s*manualReview\.length/);
  assert.match(plan, /items: graded\.map\(r => \(\{[\s\S]{0,1000}retryAttempts:/);
  const requeue = main.slice(main.indexOf("ipcMain.handle('session-writeback-manual-requeue'"), main.indexOf('async function zhixueReviewRescore(payload)'));
  assert.match(requeue, /rec\.offlineState !== OFFLINE_GRADED \|\| !rec\.writebackManualReview/);
  assert.match(requeue, /delete rec\.writebackManualReview;[\s\S]{0,130}delete rec\.writebackRetry;/);
  assert.doesNotMatch(requeue, /offlineScore\s*=/, '人工重排不改本地分');
  assert.match(main, /function offlineCounts\(s\)[\s\S]{0,650}manualReview: 0, autoRetry: 0/);
  const manualBranch = app.indexOf("if (r && !r.ok && r.manualReview)");
  const identityBranch = app.indexOf("if (r && !r.ok && /^(identity-|site-review-identity-|review-inventory)/");
  assert.ok(manualBranch > 0 && identityBranch > manualBranch, '自动路径的身份失败已落具体答卷，必须先走老师核对分支');
  assert.match(app, /siteReviewRescore\(it\.no,\s*it\.score,\s*rec,\s*true,\s*undefined,\s*true(?:,\s*readAheadSecrets,\s*prelocated)?\)/);
  assert.match(app, /已自动尝试[\s\S]{0,400}请核对后在工作台点/);
  assert.match(app, /data-act="manual-requeue"/);
  assert.match(app, /sessionWritebackManualRequeue\(\{ no \}\)/);
});
