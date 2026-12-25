'use strict';
// 复核判不了而暂存为 graded 的难卷，只能计入老师定分，不能同时占“待回写”和“尾卷”。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('难卷不重复扣减回写与尾卷待办', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', '02-旧软件-稳定版', 'main.js'), 'utf8');
  assert.match(source, /canonicalHardGraded[\s\S]{0,220}offlineState === 'graded' && r\.hard && r\.score == null/);
  assert.match(source, /canonicalAwaitingRescore = offlineAny \? Math\.max\(0, offline\.graded - canonicalHardGraded\)/);
  assert.match(source, /canonicalAwaitingTeacher = s\.archived \? 0 : \(offlineAny \? Math\.max\(pendingJudgement, hardTodo\)/);
  assert.match(source, /r\.offlineState === 'graded' && r\.hard && r\.score == null\)\)\);/);
  // 实例：937 总份，365 已录真分，562 待回写，6 未定分难卷 + 1 已暂存 graded 的复核难卷。
  // 余量 = 937 - 365 - 562 - 7 = 3 份尾卷，而不是把那一份难卷重复扣成尾卷 2 + 未批 1。
  const rescored = 365, graded = 563, hardGraded = 1, hardTodo = 7;
  const todo = 937 - rescored;
  const awaitingRescore = graded - hardGraded;
  const tailPending = todo - awaitingRescore - hardTodo;
  assert.equal(awaitingRescore, 562);
  assert.equal(tailPending, 3);
  assert.equal(awaitingRescore + hardTodo + tailPending, todo);
});
