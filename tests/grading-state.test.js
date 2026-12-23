'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../02-旧软件-稳定版/src/grading/state.js');

test('collection progress counts collected originals, not written final scores', () => {
  const wait = { collecting: true, passed: 75, collectTarget: 75, progress: 0 };
  assert.equal(S.progressFraction(wait, 'trial'), 1);
  const mid = { collecting: true, passed: 62, collectTarget: 75, progress: 0 };
  assert.equal(S.progressFraction(mid, 'trial'), 62 / 75);
  // 收齐后的等待期仍归收集进度；不能因为 finalDone=0 被轻量刷新拨回 0。
  for (let i = 0; i < 10; i++) assert.equal(S.progressFraction(wait, 'trial'), 1);
});

test('grading progress uses written final scores once collection phase is over', () => {
  assert.equal(S.progressFraction({ collecting: false, progress: .435897 }, 'trial'), .435897);
  assert.equal(S.progressFraction({ collecting: false, progress: 2 }, 'trial'), 1);
  assert.equal(S.progressFraction({ collecting: false, progress: -1 }, 'trial'), 0);
  assert.equal(S.progressFraction(null, 'trial'), 0);
});

test('queued or stale-marked records are never counted as written', () => {
  const now = new Date().toISOString();
  assert.equal(S.isFinalScoreWritten({ score: 5, offlineState: 'graded', offlineRescoredAt: now }), false);
  assert.equal(S.isFinalScoreWritten({ score: 5, offlineState: 'rescored', offlineRescoredAt: null }), false);
  assert.equal(S.isFinalScoreWritten({ score: 5, offlineState: 'rescored', offlineRescoredAt: now }), true);
  assert.equal(S.isFinalScoreWritten({ score: 5, offlineState: 'rescored', offlineRescoredAt: now, classifyRecheckAuto: true, classifyRecheckSynced: false }), false);
  assert.equal(S.isFinalScoreWritten({ score: 0, offlineState: 'undecided', offlineRescoredAt: now }), false);
  assert.equal(S.isFinalScoreWritten({ score: 'NaN', offlineState: 'rescored', offlineRescoredAt: now }), false);
  assert.equal(S.isFinalScoreWritten({ score: 3 }), true);
});

test('a late older snapshot can never replace a newer snapshot of the same session', () => {
  const older = { sessionId: 's1', revision: 12 };
  const newer = { sessionId: 's1', revision: 13 };
  assert.equal(S.snapshotIsNewer(older, newer), false);
  assert.equal(S.snapshotIsNewer(newer, older), true);
  assert.equal(S.snapshotIsNewer({ sessionId: 's2', revision: 1 }, newer), true);
  assert.equal(S.snapshotIsNewer({ sessionId: 's1', revision: 13 }, newer), false);
  assert.equal(S.snapshotIsNewer(null, newer), false);
});

test('site status is classified in exactly one place', () => {
  const stage = S.classifySiteStatus;
  assert.equal(stage(null), 'unavailable');
  assert.equal(stage({ ok: false }), 'unavailable');
  assert.equal(stage({ ok: true, loginPage: true }), 'login');
  assert.equal(stage({ ok: true, ok: true, reviewOpen: true, ready: true, hasPaper: true }), 'review-overlay');
  assert.equal(stage({ ok: true, taskList: true, ready: false }), 'task-list');
  assert.equal(stage({ ok: true, taskList: true, ready: true, hasPaper: true }), 'marking');
  assert.equal(stage({ ok: true, ready: true, hasPaper: true }), 'marking');
  assert.equal(stage({ ok: true, ready: true, hasPaper: false }), 'loading');
});
