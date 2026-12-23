'use strict';
// 统一统计快照测试：主进程 canonical 是唯一写源，旧 currentSession 只能在缺 canonical 时兜底。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const VS = require(path.join(__dirname, '..', '02-旧软件-稳定版', 'src', 'view-snapshot.js'));
const GS = require(path.join(__dirname, '..', '02-旧软件-稳定版', 'src', 'grading', 'state.js'));

function payload(overrides) {
  return Object.assign({
    ok: true,
    snapshot: { version: 1, sessionId: 'sess-A', revision: 10 },
    recheckTodo: 0, boxRedraw: 0, syncPending: 0, changedReview: 0, changedPending: 0,
    caseStale: 0, pending: 0, feedbackPending: 0,
    done: 40, todo: 10, total: 50, hard: 2, avgScore: 7.5, siteDone: 44,
    testMode: false, offlinePassedOnly: false,
    pendingJudgement: 3, hardTodo: 2, localDone: 40, passed: 50, speedDone: 38,
    offline: { enabled: true, wait: 1, sent: 1, graded: 1 },
    statusLabel: '待老师定分',
    canonical: {
      total: 50, passed: 50, judged: 48, finalDone: 40, todo: 10,
      queued: 2, awaitingRescore: 1, awaitingTeacher: 3, unscoredTeacher: 2, hardTodo: 2,
      tailPending: 4, collecting: false, speedDone: 38, progress: 0.8, statusLabel: '待老师定分'
    }
  }, overrides || {});
}

test('新主进程 canonical 整包采用，不再用旧 session 记录重算覆盖计数', () => {
  const view = {
    snapshot: { version: 1, sessionId: 'sess-A', revision: 9 },
    done: 39, todo: 11, total: 50,
    canonical: { total: 50, finalDone: 39, todo: 11, queued: 0, awaitingRescore: 0, awaitingTeacher: 9, unscoredTeacher: 9, hardTodo: 9, tailPending: 2 },
    pendingJudgement: 9, hardTodo: 9, archived: false
  };
  let fallbackCalls = 0;
  const st = payload();
  const r = VS.applyStats(view, st, { fallbackHard: () => { fallbackCalls++; return 99; } });
  assert.equal(r.applied, true);
  assert.equal(fallbackCalls, 0, '有 canonical 时绝不能再调旧 session 兜底');
  assert.deepEqual(r.view.canonical, st.canonical);
  assert.equal(r.view.pendingJudgement, 3);
  assert.equal(r.view.hardTodo, 2);
  assert.equal(r.view.done, 40);
  assert.equal(r.view.statusLabel, '待老师定分');
  assert.deepEqual(r.view.snapshot, st.snapshot);
  // 原 view 不被就地改写
  assert.equal(view.done, 39);
  assert.equal(view.canonical.awaitingTeacher, 9);
});

test('同会话旧 revision 的统计被丢弃，新 revision 才应用；跨会话视为更新', () => {
  const view = { snapshot: { version: 1, sessionId: 'sess-A', revision: 10 }, done: 40, archived: false };
  const older = VS.applyStats(view, payload({ snapshot: { version: 1, sessionId: 'sess-A', revision: 9 }, done: 35 }));
  assert.equal(older.applied, false);
  assert.equal(older.reason, 'stale');
  assert.equal(view.done, 40);
  const same = VS.applyStats(view, payload({ snapshot: { version: 1, sessionId: 'sess-A', revision: 10 }, done: 41 }));
  assert.equal(same.applied, false);
  const newer = VS.applyStats(view, payload({ snapshot: { version: 1, sessionId: 'sess-A', revision: 11 }, done: 42 }));
  assert.equal(newer.applied, true);
  assert.equal(newer.view.done, 42);
  const otherSession = VS.applyStats(view, payload({ snapshot: { version: 1, sessionId: 'sess-B', revision: 1 }, done: 1 }));
  assert.equal(otherSession.applied, true);
  assert.equal(otherSession.view.snapshot.sessionId, 'sess-B');
});

test('snapshotIsNewer 与 GradingState 的版本比较规则完全一致', () => {
  const cases = [
    [{ sessionId: 'a', revision: 2 }, { sessionId: 'a', revision: 1 }],
    [{ sessionId: 'a', revision: 1 }, { sessionId: 'a', revision: 1 }],
    [{ sessionId: 'a', revision: 1 }, { sessionId: 'a', revision: 2 }],
    [{ sessionId: 'b', revision: 0 }, { sessionId: 'a', revision: 99 }],
    [{ revision: 5 }, { sessionId: 'a', revision: 1 }],
    [{ sessionId: 'a', revision: 'x' }, { sessionId: 'a', revision: 1 }],
    [null, { sessionId: 'a', revision: 1 }],
    [{ sessionId: 'a', revision: 3 }, null]
  ];
  for (const [incoming, current] of cases) {
    assert.equal(VS.snapshotIsNewer(incoming, current), GS.snapshotIsNewer(incoming, current),
      JSON.stringify([incoming, current]));
  }
  // 旧协议只有 revision 时：只有更小才丢弃，和旧 applyLiveStats 行为一致
  assert.equal(VS.isStale({ revision: 9 }, { snapshot: { sessionId: 'a', revision: 10 } }), true);
  assert.equal(VS.isStale({ revision: 10 }, { snapshot: { sessionId: 'a', revision: 10 } }), false);
});

test('旧主进程缺 canonical 时才走 fallbackHard 只读兜底并按旧公式重算', () => {
  const view = {
    snapshot: { version: 1, sessionId: 'sess-A', revision: 9 },
    todo: 12, archived: false,
    canonical: { total: 50, todo: 12, queued: 2, awaitingRescore: 1, awaitingTeacher: 9, unscoredTeacher: 9, hardTodo: 9, tailPending: 0 }
  };
  const st = payload({ canonical: undefined, hardTodo: 8, pendingJudgement: 8 });
  delete st.canonical;
  let fallbackCalls = 0;
  const r = VS.applyStats(view, st, { fallbackHard: () => { fallbackCalls++; return 4; } });
  assert.equal(r.applied, true);
  assert.equal(fallbackCalls, 1);
  assert.equal(r.view.pendingJudgement, 4);
  assert.equal(r.view.hardTodo, 4);
  assert.equal(r.view.canonical.awaitingTeacher, 4);
  assert.equal(r.view.canonical.unscoredTeacher, 4);
  assert.equal(r.view.canonical.hardTodo, 4);
  assert.equal(r.view.canonical.tailPending, 12 - 2 - 1 - 4);
  // snapshot 仍要向前推进，避免下一轮更新被误判为旧
  assert.equal(r.view.snapshot.revision, 10);
});

test('无效 payload 被忽略', () => {
  const view = { done: 1, archived: false };
  assert.equal(VS.applyStats(view, null).applied, false);
  assert.equal(VS.applyStats(view, { ok: false }).applied, false);
  assert.equal(view.done, 1);
});
