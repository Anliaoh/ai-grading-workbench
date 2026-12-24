'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const queue = require('../02-旧软件-稳定版/src/grading/teacher-review-queue.js');

test('难卷回评只列真正未定分的两份，不把已结账后残留的 recheckState 当待办', () => {
  const records = [
    { no: 'pending-a', offlineState: 'undecided', source: '待教师批改', aiScore: 4, score: null, offlineScore: null, hard: true, pendingReview: true, recheckState: 'undecided', offlineDoubt: '逐点4与总分0不一致' },
    { no: 'pending-b', offlineState: 'hard-review', source: '待教师批改', aiScore: 7, score: null, hard: true, pendingReview: true, recheckState: 'undecided' },
    { no: 'settled-a', offlineState: 'rescored', source: 'AI离线补分', aiScore: 6, score: 6, offlineScore: 6, offlineProof: { kind: 'writeback' }, pendingReview: false, recheckState: 'undecided', hard: true, recheckDoubt: '旧口径不确定' },
    { no: 'settled-b', offlineState: 'rescored', source: '教师回评', score: 1, offlineScore: 1, recheckState: 'undecided' },
    { no: 'tail-placeholder', offlineState: 'undecided', tailConfirm: true, score: null, pendingReview: true },
    { no: 'graded-await-writeback', offlineState: 'graded', source: '教师回评', score: 2, pendingReview: false, recheckState: 'teacher' }
  ];
  assert.deepEqual(records.filter(queue.needsTeacher).map(r => r.no), ['pending-a', 'pending-b']);
});

test('即使旧状态带有 writeback 证明或教师来源，也不再进入可提交的难卷待办', () => {
  assert.equal(queue.needsTeacher({ no: 'proof', offlineState: 'undecided', offlineProof: { kind: 'writeback' }, pendingReview: true, hard: true }), false);
  assert.equal(queue.needsTeacher({ no: 'teacher', offlineState: 'undecided', source: '教师回评', pendingReview: true }), false);
  assert.equal(queue.needsTeacher({ no: 'tail-direct', offlineState: 'undecided', tailDirect: true, pendingReview: true }), false);
});

test('没有离线状态机的旧难卷保持原有口径', () => {
  assert.equal(queue.needsTeacher({ no: 'legacy-hard', hard: true, pendingReview: true, score: 2, recheckState: 'undecided' }), true);
  assert.equal(queue.needsTeacher({ no: 'legacy-teacher', hard: true, score: 2, recheckState: 'teacher', pendingReview: true }), false);
  assert.equal(queue.needsTeacher({ no: 'legacy-normal', hard: false, score: 2, pendingReview: false }), false);
});
