'use strict';
// 周测尾卷阶段：AI/老师定分与写回全部完成后，剩在网站的留尾卷仍从父页唯一入口处理。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const W = require('../02-旧软件-稳定版/src/grading/weekly-mode.js');
const Q = require('../02-旧软件-稳定版/src/grading/weekly-review-queue.js');
const F = require('../02-旧软件-稳定版/src/grading/weekly-site-flow.js');

function plan(overall, lanes) {
  return {
    ok: true, enabled: true, lanes,
    overall: { pending: 0, undecided: 0, ...overall },
    ledger: { ok: true, snapshot: { ok: true, lanes: [] } }
  };
}

test('周测尾卷：未判完继续分发；判完且留尾未取时主按钮开始周测尾卷；全部取完才完成', () => {
  const before = plan({ scored: 0, target: 228, collected: 228 }, [{ totalPapers: 79, collected: 76 }]);
  assert.equal(F.summarize(before).tailRemaining, 3);
  assert.equal(F.chooseAction(before, { loggedIn: false, phase: 'idle' }).kind, 'weekly-dispatch');
  const ready = plan({ scored: 228, target: 228, collected: 228 }, [
    { totalPapers: 79, collected: 76 }, { totalPapers: 79, collected: 76 }, { totalPapers: 79, collected: 76 }
  ]);
  assert.equal(F.summarize(ready).tailRemaining, 9);
  assert.deepEqual(F.chooseAction(ready, { loggedIn: false, phase: 'idle' }),
    { kind: 'weekly-tail', n: 9, connecting: false });
  assert.deepEqual(F.chooseAction(ready, { loggedIn: false, phase: 'connecting' }),
    { kind: 'weekly-tail', n: 9, connecting: true });
  const afterOne = plan({ scored: 229, target: 228, collected: 229 }, [
    { totalPapers: 79, collected: 77 }, { totalPapers: 79, collected: 76 }, { totalPapers: 79, collected: 76 }
  ]);
  assert.deepEqual(F.chooseAction(afterOne, { loggedIn: true, phase: 'idle' }),
    { kind: 'weekly-tail', n: 8, connecting: false });
  const done = plan({ scored: 237, target: 228, collected: 237 }, [
    { totalPapers: 79, collected: 79 }, { totalPapers: 79, collected: 79 }, { totalPapers: 79, collected: 79 }
  ]);
  assert.equal(F.summarize(done).tailRemaining, 0);
  assert.deepEqual(F.chooseAction(done, { loggedIn: true, phase: 'idle' }), { kind: 'weekly-done', n: 0 });
});

test('周测尾卷：已取得的待核尾卷仍优先进入统一核对页，交完不重复列为待办', () => {
  const withTail = plan({ scored: 228, target: 228, collected: 228 }, [{ totalPapers: 79, collected: 76 }]);
  withTail.review = { counts: { total: 1, hard: 1, recheck: 0, audit: 0, tail: 1 } };
  assert.deepEqual(F.chooseAction(withTail, { loggedIn: true, phase: 'idle' }),
    { kind: 'weekly-review', n: 1, hard: 1, recheck: 0, audit: 0, tail: 1 });
  assert.equal(Q.isPendingTail({ no: 'T1', offlineState: 'undecided', tailDirect: true }), true);
  assert.equal(Q.isPendingTail({ no: 'T1', offlineState: 'rescored', tailDirect: true, tailConfirm: true,
    siteSubmitted: true, siteSubmitState: 'submitted', offlineProof: { kind: 'tail-direct' } }), false);
  assert.equal(Q.isPendingTail({ no: 'T1', offlineState: 'undecided', tailDirect: true, siteSubmitted: true }), false);
});

test('周测尾卷：待核尾卷只归尾卷，不占难卷/二评，也不让看板把它统计成难卷', () => {
  const raw = { enabled: true, questions: [
    { no: '21', key: '21', totalPapers: 79, keepTail: 3, fullScore: 12 },
    { no: '22', key: '22', totalPapers: 79, keepTail: 3, fullScore: 12 }
  ] };
  const hard = { no: 'H1', paperKey: '21', hard: true, score: null, offlineState: 'undecided' };
  const tail = { no: 'T1', paperKey: '21', hard: true, score: null, offlineState: 'undecided',
    tailPred: true, tailDirect: true, needsRecheck: true, auditSampled: true };
  const child = {
    id: 'child-21', config: { weeklyParent: { parentId: 'parent', questionNo: '21', questionKey: '21' } },
    records: [hard, tail]
  };
  const snap = Q.buildSnapshot({ parentId: 'parent', children: [child] });
  assert.deepEqual(snap.counts, { total: 2, hard: 1, recheck: 0, audit: 0, tail: 1 });
  assert.deepEqual(snap.records.find(r => r.no === 'T1').reviewQueues, ['tail']);
  assert.deepEqual(snap.records.find(r => r.no === 'H1').reviewQueues, ['hard']);
  assert.equal(Q.isPendingHard(tail), false);
  assert.equal(Q.isPendingRecheck(tail), false);
  assert.equal(W.summarizeWeekly(raw, [hard, tail]).overall.undecided, 1);
  const app = fs.readFileSync(path.join(__dirname, '..', '02-旧软件-稳定版', 'src', 'app.js'), 'utf8');
  assert.match(app, /const weeklyPendingTail = isTailDirect && weeklyReviewModeNow\(\)/);
  assert.match(app, /weeklyPendingTail \? '—（待核尾卷）' : '—（难卷）'/);
  assert.match(app, /const hard = !weeklyPendingTail && !\!\(item\.hard \|\| item\.aiScore == null/);
});

test('周测尾卷：教师直判的 tail-direct 回读证明按已录入口径计入，不混入 collect-zero', () => {
  const raw = { enabled: true, questions: [
    { no: '21', key: '21', totalPapers: 79, keepTail: 3, fullScore: 12 },
    { no: '22', key: '22', totalPapers: 79, keepTail: 3, fullScore: 12 }
  ] };
  const base = Array.from({ length: 76 }, (_, i) => ({ no: 'A' + i, paperKey: '21', offlineState: 'rescored', offlineScore: 8,
    offlineProof: { kind: 'writeback' }, siteSubmitState: 'submitted' }));
  const tail = { no: 'T1', paperKey: '21', offlineState: 'rescored', offlineScore: 10,
    offlineProof: { kind: 'tail-direct' }, tailDirect: true, tailConfirm: true, siteSubmitted: true, siteSubmitState: 'submitted' };
  const zero = { no: 'Z1', paperKey: '21', offlineState: 'rescored', offlineScore: 0,
    offlineProof: { kind: 'collect-zero' }, siteSubmitState: 'submitted' };
  const out = W.summarizeWeekly(raw, [...base, tail, zero]);
  assert.equal(out.overall.written, 77);
  assert.equal(out.overall.entered, 78);
  assert.equal(out.overall.enteredAvgScore, Math.round((76 * 8 + 10) / 78 * 10) / 10);
});

test('周测尾卷抓取：owner 用排队包装的 childId，不能拿 lane 本身导致错写父会话', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', '02-旧软件-稳定版', 'src', 'app.js'), 'utf8');
  const fn = app.slice(app.indexOf('async function weeklyTailFetchNext('), app.indexOf('async function weeklySiteAutoTick('));
  assert.ok(fn.length > 500);
  assert.match(fn, /const targetChildId = lanes\[0\]\.childId/);
  assert.match(fn, /tailDirectFetch\(\{ weeklyOwnerId: String\(targetChildId \|\| ''\), weeklyParentId: sid \}\)/);
  assert.doesNotMatch(fn, /weeklyOwnerId:\s*String\(target\.childId/);
  assert.match(fn, /String\(target\.no \|\| ''\)\.trim\(\)/);
});
