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
