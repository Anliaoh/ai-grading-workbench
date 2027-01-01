'use strict';
// 周测父任务「接管阅卷网站→对账→写回→回读确认」的界面状态纯函数回归。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { summarize, hasBackgroundWork, chooseAction, outcomeText, looksLikeLoginProblem } = require(path.join(__dirname, '..', '02-旧软件-稳定版', 'src', 'grading', 'weekly-site-flow.js'));

function plan(overall, lanes, extra) {
  const snapshotLanes = lanes || [];
  return {
    ok: true, enabled: true, lanes: [{ key: 'q19' }, { key: 'q20' }],
    overall: { pending: 0, written: 0, scored: 0, undecided: 0, collected: 0, target: 0, ...(overall || {}) },
    ledger: { ok: true, snapshot: { ok: true, lanes: snapshotLanes } },
    ...(extra || {})
  };
}

test('summarize/chooseAction：AI 分数未就绪不动作；有待写回先接管网站，已接管才写回', () => {
  assert.equal(chooseAction(null), null);
  assert.equal(chooseAction(plan({ pending: 5 }, [], { ok: false })), null);
  const p = plan({ pending: 5, written: 2, scored: 7, undecided: 1, collected: 76, target: 79 }, [
    { key: 'q19', pending: 2, writing: 0, unknown: 0, written: 1 },
    { key: 'q20', pending: 1, writing: 0, unknown: 0, written: 1 }
  ]);
  assert.deepEqual(summarize(p), {
    ready: true, pending: 5, written: 2, hard: 1, scored: 7, collected: 76, target: 79,
    ledgerReady: true, ledgerPending: 3, ledgerWriting: 0, ledgerUnknown: 0, ledgerWritten: 2,
    reviewTotal: 0, reviewHard: 0, reviewRecheck: 0, reviewAudit: 0, reviewTail: 0, tailRemaining: 0
  });
  assert.deepEqual(chooseAction(p, { loggedIn: false, phase: 'idle' }),
    { kind: 'weekly-takeover', n: 5, pending: 5, unknown: 0, connecting: false });
  assert.deepEqual(chooseAction(p, { loggedIn: true, phase: 'connecting' }),
    { kind: 'weekly-takeover', n: 5, pending: 5, unknown: 0, connecting: true });
  assert.deepEqual(chooseAction(p, { loggedIn: true, phase: 'idle' }),
    { kind: 'weekly-writeback', n: 5, pending: 5, unknown: 0 });
  assert.deepEqual(chooseAction(p, { loggedIn: true, phase: 'writing' }),
    { kind: 'weekly-writing', n: 5, pending: 5, unknown: 0 });
});

test('chooseAction：写回进行中显示进度；只剩 unknown 时先只读对账；剩难卷提示老师定分；全判完保留分发', () => {
  const writing = plan({ pending: 4 }, [
    { pending: 1, writing: 2, unknown: 0, written: 3 }, { pending: 1, writing: 0, unknown: 0, written: 1 }
  ]);
  assert.equal(chooseAction(writing, { loggedIn: true, phase: 'idle' }).kind, 'weekly-writeback');
  assert.equal(chooseAction(writing, { loggedIn: true, phase: 'writing' }).kind, 'weekly-writing');
  const unknownOnly = plan({ pending: 2 }, [{ pending: 0, writing: 0, unknown: 2, written: 0 }]);
  assert.deepEqual(chooseAction(unknownOnly, { loggedIn: true, phase: 'idle' }),
    { kind: 'weekly-reconcile', n: 2, pending: 2, unknown: 2 });
  const plainPending = plan({ pending: 2 }, [{ pending: 2, writing: 0, unknown: 0, written: 0 }]);
  assert.equal(chooseAction(plainPending, { loggedIn: true, phase: 'idle' }).kind, 'weekly-writeback');
  assert.deepEqual(chooseAction(plan({ pending: 0, undecided: 8 }), { loggedIn: true, phase: 'idle' }),
    { kind: 'weekly-hard', n: 8, hard: 8 });
  assert.deepEqual(chooseAction(plan({ pending: 0, undecided: 0 }), { loggedIn: true, phase: 'idle' }),
    { kind: 'weekly-dispatch', n: 2 });
});

test('chooseAction：老师手工定分后记录已是 rescored，账本待写回仍优先于难卷且不会丢失', () => {
  const teacherScored = plan({ pending: 0, written: 199, scored: 222, entered: 222, undecided: 6 }, [
    { pending: 2, writing: 0, unknown: 0, written: 73 },
    { pending: 0, writing: 0, unknown: 0, written: 69 }
  ]);
  assert.equal(summarize(teacherScored).ledgerPending, 2);
  assert.deepEqual(chooseAction(teacherScored, { loggedIn: true, phase: 'idle' }),
    { kind: 'weekly-writeback', n: 2, pending: 0, unknown: 0 });
  assert.equal(chooseAction(teacherScored, { loggedIn: false, phase: 'idle' }).kind, 'weekly-takeover');
  const writing = plan({ pending: 0, undecided: 6 }, [{ pending: 2, writing: 0, unknown: 0, written: 73 }]);
  assert.equal(chooseAction(writing, { loggedIn: true, phase: 'writing' }).kind, 'weekly-writing');
  const unknownOnly = plan({ pending: 0, undecided: 6 }, [{ pending: 0, writing: 0, unknown: 1, written: 74 }]);
  assert.equal(chooseAction(unknownOnly, { loggedIn: true, phase: 'idle' }).kind, 'weekly-reconcile');
});

test('hasBackgroundWork：只剩老师判分/留尾时停轮询；AI 在途或账本待处理时继续', () => {
  const onlyTeacher = plan({ scored: 416, undecided: 4, collected: 420, target: 420, pending: 0, written: 323 }, [
    { pending: 0, writing: 0, unknown: 0, written: 80 },
    { pending: 0, writing: 0, unknown: 0, written: 61 }
  ], { review: { counts: { total: 4, hard: 4 } } });
  assert.equal(hasBackgroundWork(onlyTeacher), false);
  assert.equal(chooseAction(onlyTeacher, { loggedIn: false, phase: 'idle' }).kind, 'weekly-review');

  const aiRunning = plan({ scored: 400, undecided: 3, collected: 420, target: 420 }, []);
  assert.equal(hasBackgroundWork(aiRunning), true);
  const pendingWrite = plan({ scored: 420, undecided: 0, collected: 420, target: 420, pending: 0 }, [
    { pending: 1, writing: 0, unknown: 0, written: 0 }
  ]);
  assert.equal(hasBackgroundWork(pendingWrite), true);
  const unknownWrite = plan({ scored: 420, undecided: 0, collected: 420, target: 420 }, [
    { pending: 0, writing: 0, unknown: 1, written: 0 }
  ]);
  assert.equal(hasBackgroundWork(unknownWrite), true);
});

test('outcomeText：全部确认才报成功；对账退回后本轮写成的 retried 不算未解决', () => {
  const res = {
    ok: true, stepErrors: [],
    reconcile: { ok: true, written: [{ no: '1' }], retried: [{ no: '2', code: 'readback-missing' }], held: [], errors: [],
      recordSync: { ok: true, changed: 1, failures: [] } },
    writeback: { ok: true, written: [{ no: '2' }, { no: '3' }], unknown: [], retryable: [], blocked: [], errors: [],
      recordSync: { ok: true, changed: 2, failures: [] } }
  };
  const out = outcomeText(res);
  assert.equal(out.ok, true);
  assert.equal(out.counts.written, 2);
  assert.equal(out.counts.reconciled, 1);
  assert.equal(out.counts.retried, 1);
  assert.equal(out.counts.syncChanged, 3);
  assert.equal(out.text, '周测成绩已写回：本轮写回 2 份，对账确认 1 份，本机子任务记录更新 3 份。');
  assert.equal(outcomeText().ok, false);
  assert.match(outcomeText({ ok: true, stepErrors: [] }).text, /没有新的待写回结果/);
});

test('outcomeText：unknown/retryable/blocked/held/同步失败都算未完成，并给出第一条具体原因', () => {
  const res = {
    ok: true, stepErrors: [],
    reconcile: { ok: true, written: [], retried: [], errors: [], held: [{ no: '4', code: 'readback-inconclusive', error: '回读没有给出明确证据' }] },
    writeback: { ok: true, written: [{ no: '1' }], unknown: [{ no: '2', reason: 'readback-timeout' }],
      retryable: [{ no: '3', reason: 'not-sent' }], blocked: [{ no: '5', reason: 'max-attempts' }], errors: [] }
  };
  const out = outcomeText(res);
  assert.equal(out.ok, false);
  assert.equal(out.counts.written, 1);
  assert.equal(out.counts.unknown, 1);
  assert.equal(out.counts.retryable, 1);
  assert.equal(out.counts.blocked, 1);
  assert.equal(out.counts.held, 1);
  assert.match(out.text, /^周测写回部分完成：/);
  assert.match(out.text, /1 份回执未确认/);
  assert.match(out.text, /原因：readback-timeout$/);

  const noWb = {
    ok: true, stepErrors: [],
    reconcile: { ok: true, written: [], retried: [], held: [], errors: [] },
    writeback: { ok: true, written: [], unknown: [], retryable: [], blocked: [], errors: [], recordSync: { changed: 0, failures: [{ error: '子会话写入失败' }] } }
  };
  const syncOut = outcomeText(noWb);
  assert.equal(syncOut.ok, false);
  assert.match(syncOut.text, /本机记录更新失败/);
  assert.match(syncOut.text, /原因：子会话写入失败$/);
  const step = outcomeText({ ok: false, stepErrors: [{ step: 'writeback', code: 'site-window-closed', error: '受控窗口未打开，未写回任何分数' }] });
  assert.equal(step.ok, false);
  assert.match(step.text, /^周测写回未完成：1 项失败。原因：受控窗口未打开/);
});

test('looksLikeLoginProblem：识别关窗/登录/验证问题，普通超时或空回执不乱判成掉登录', () => {
  assert.equal(looksLikeLoginProblem({ ok: false, stepErrors: [{ code: 'site-window-closed', error: '受控窗口未打开，未写回任何分数' }] }), true);
  assert.equal(looksLikeLoginProblem({ ok: false, writeback: { code: 'zhixue-login-required', error: '请重新登录' } }), true);
  assert.equal(looksLikeLoginProblem('受控窗口已关闭'), false);
  assert.equal(looksLikeLoginProblem({ ok: true, writeback: { unknown: [{ reason: 'readback-timeout' }] } }), false);
  assert.equal(looksLikeLoginProblem({ ok: true, writeback: { unknown: [{ reason: '验证码超时' }] } }), true);
});
