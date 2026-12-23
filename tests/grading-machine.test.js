'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../02-旧软件-稳定版/src/grading/state.js');
const M = require('../02-旧软件-稳定版/src/grading/machine.js');

const T0 = '2026-12-23T10:00:00.000Z';
const T1 = '2026-12-23T10:00:05.000Z';
const T2 = '2026-12-23T10:00:09.000Z';

function newRecord() {
  const r = { no: 'p1', score: null, offlineState: 'wait', offlineGeneration: 1, siteSubmitted: false, siteSubmitState: 'unknown' };
  return r;
}

test('normal path: wait -> sent -> graded -> rescored with proof bound to generation', () => {
  const r = newRecord();
  assert.deepEqual(M.violations(r), []);
  let res = M.apply(r, { type: 'dispatch' }, { at: T0 });
  assert.equal(res.ok, true);
  assert.equal(r.offlineState, 'sent');
  res = M.apply(r, { type: 'ai-scored', score: 4 }, { at: T1 });
  assert.equal(res.ok, true);
  assert.equal(r.offlineState, 'graded');
  assert.equal(r.offlineScore, 4);
  const gen = M.generation(r);
  assert.ok(gen >= 2);
  // success without generation or with wrong generation must not settle
  res = M.apply(r, { type: 'writeback-success', score: 4, generation: gen + 99 }, { at: T2 });
  assert.equal(res.ok, false);
  assert.equal(r.offlineState, 'graded');
  res = M.apply(r, { type: 'writeback-success', score: 4, generation: gen }, { at: T2 });
  assert.equal(res.ok, true);
  assert.equal(r.offlineState, 'rescored');
  assert.equal(r.score, 4);
  assert.equal(r.offlineRescoredAt, T2);
  assert.equal(r.offlineProof.kind, 'writeback');
  assert.equal(r.offlineProof.generation, gen);
  assert.deepEqual(M.violations(r), []);
  assert.equal(S.isFinalScoreWritten(r), true);
  assert.equal(M.validProof(r), true);
  // duplicate success is idempotent, keeps proof
  res = M.apply(r, { type: 'writeback-success', score: 4, generation: gen }, { at: T2 });
  assert.equal(res.ok, true);
  assert.equal(res.changed, false);
  assert.equal(r.offlineRescoredAt, T2);
});

test('a generation bump invalidates stale writeback success', () => {
  const r = newRecord();
  M.apply(r, { type: 'dispatch' }, { at: T0 });
  M.apply(r, { type: 'ai-scored', score: 3 }, { at: T1 });
  const oldGen = M.generation(r);
  // AI recheck changes score -> back to graded, new generation
  const res = M.apply(r, { type: 'require-writeback', score: 5 }, { at: T1 });
  assert.equal(res.ok, true);
  assert.equal(r.offlineState, 'graded');
  assert.ok(M.generation(r) > oldGen);
  const late = M.apply(r, { type: 'writeback-success', score: 3, generation: oldGen }, { at: T2 });
  assert.equal(late.ok, false);
  assert.equal(late.reason, 'stale-generation');
  assert.equal(r.offlineState, 'graded');
  assert.equal(r.score, null); // still placeholder, no fake success
  const ok = M.apply(r, { type: 'writeback-success', score: 5, generation: M.generation(r) }, { at: T2 });
  assert.equal(ok.ok, true);
  assert.equal(r.score, 5);
  assert.equal(S.isFinalScoreWritten(r), true);
});

test('old submitted flag / old timestamp can never restore rescored', () => {
  const r = { no: 'p2', score: null, offlineScore: 2, offlineState: 'graded',
    siteSubmitted: true, siteSubmitState: 'submitted', offlineRescoredAt: T0 };
  // stale timestamp on a non-rescored record is cleaned by compat
  M.apply(r, { type: 'compat' }, { at: T2 });
  assert.equal(r.offlineState, 'graded');
  assert.equal(r.offlineRescoredAt, undefined);
  assert.equal(S.isFinalScoreWritten(r), false);
  // writeback-success with a different score is refused
  const bad = M.apply(r, { type: 'writeback-success', score: 0 }, { at: T2 });
  assert.equal(bad.ok, false);
  assert.equal(r.offlineState, 'graded');
  // only the real writeback settles
  const ok = M.apply(r, { type: 'writeback-success', score: 2, generation: M.generation(r) }, { at: T2 });
  assert.equal(ok.ok, true);
  assert.equal(r.offlineState, 'rescored');
  assert.ok(r.offlineProof);
  // a rescored record without a parseable timestamp is not valid
  const legacy = { no: 'p3', score: 2, offlineState: 'rescored', offlineRescoredAt: 'not-a-date', offlineScore: 2 };
  assert.equal(S.isFinalScoreWritten(legacy), false);
  assert.equal(M.validProof(legacy), false);
  M.apply(legacy, { type: 'compat' }, { at: T2 });
  assert.equal(legacy.offlineState, 'graded');
  assert.equal(legacy.offlineRescoredAt, undefined);
  assert.deepEqual(M.violations(legacy), []);
});

test('legacy rescored record with valid timestamp stays valid; unsynced auto recheck is repaired', () => {
  const legacy = { no: 'old', score: 6, offlineState: 'rescored', offlineRescoredAt: T0, offlineScore: 6 };
  assert.equal(S.isFinalScoreWritten(legacy), true);
  assert.equal(M.validProof(legacy), true);
  const before = JSON.stringify(legacy);
  M.apply(legacy, { type: 'compat' }, { at: T2 });
  assert.equal(JSON.stringify(legacy), before);
  const unsynced = { no: 'auto', score: 6, offlineScore: 6, offlineState: 'rescored', offlineRescoredAt: T0,
    classifyRecheckAuto: true, classifyRecheckSynced: false };
  assert.equal(S.isFinalScoreWritten(unsynced), false);
  M.apply(unsynced, { type: 'compat' }, { at: T2 });
  assert.equal(unsynced.offlineState, 'graded');
  assert.equal(unsynced.offlineRescoredAt, undefined);
  assert.equal(unsynced.offlineScore, 6);
  assert.equal(unsynced.siteSubmitted, false);
  assert.equal(M.isValid(unsynced), true);
});

test('written rescored record cannot be regressed by late results, reset, dispatch or requeue', () => {
  const r = newRecord();
  M.apply(r, { type: 'dispatch' }, { at: T0 });
  M.apply(r, { type: 'ai-scored', score: 3 }, { at: T1 });
  M.apply(r, { type: 'writeback-success', score: 3 }, { at: T2 });
  const snapshot = JSON.stringify(r);
  for (const ev of [
    { type: 'ai-scored', score: 1 },
    { type: 'ai-undecidable', state: 'undecided' },
    { type: 'reset' },
    { type: 'dispatch' },
    { type: 'requeue' },
    { type: 'ai-scored', score: 3 }
  ]) {
    const res = M.apply(r, ev, { at: T2 });
    assert.equal(res.ok, false, JSON.stringify(ev));
    assert.equal(res.ignored, true);
    assert.equal(JSON.stringify(r), snapshot);
  }
  assert.equal(r.offlineState, 'rescored');
});

test('late writeback-failed after a proven success is ignored (rescored is terminal)', () => {
  const r = newRecord();
  M.apply(r, { type: 'dispatch' }, { at: T0 });
  M.apply(r, { type: 'ai-scored', score: 2 }, { at: T1 });
  const g1 = M.generation(r);
  M.apply(r, { type: 'writeback-success', score: 2, generation: g1 }, { at: T2 });
  assert.equal(r.offlineState, 'rescored');
  const snapshot = JSON.stringify(r);
  // 成功响应已落盘，但渲染层可能因异常/超时把同一批补记成 failNote；不能把真成功倒退。
  const fail = M.apply(r, { type: 'writeback-failed', generation: g1 }, { at: T2 });
  assert.equal(fail.ok, false);
  assert.equal(fail.ignored, true);
  assert.equal(fail.reason, 'not-pending-writeback');
  assert.equal(JSON.stringify(r), snapshot);
  assert.equal(r.offlineState, 'rescored');
  assert.equal(S.isFinalScoreWritten(r), true);
});

test('writeback failure on graded clears proof, bumps generation and requires the new generation', () => {
  const r = newRecord();
  M.apply(r, { type: 'dispatch' }, { at: T0 });
  M.apply(r, { type: 'ai-scored', score: 2 }, { at: T1 });
  const g1 = M.generation(r);
  M.apply(r, { type: 'writeback-success', score: 2, generation: g1 }, { at: T2 });
  assert.equal(r.offlineState, 'rescored');
  // 新一次待回写（例如教师改分/复核改分）才是失败回执能作用的状态。
  const redo = M.apply(r, { type: 'require-writeback', score: 2 }, { at: T2 });
  assert.equal(redo.ok, true);
  assert.equal(r.offlineState, 'graded');
  assert.equal(r.offlineRescoredAt, undefined);
  assert.equal(r.offlineProof, undefined);
  assert.equal(M.generation(r), g1 + 1);
  assert.equal(S.isFinalScoreWritten(r), false);
  const g2 = M.generation(r);
  const fail = M.apply(r, { type: 'writeback-failed' }, { at: T2 });
  assert.equal(fail.ok, true);
  assert.ok(M.generation(r) > g2);
  assert.equal(r.offlineState, 'graded');
  // late success from the failed attempt (old generation) is ignored
  const stale = M.apply(r, { type: 'writeback-success', score: 2, generation: g2 }, { at: T2 });
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, 'stale-generation');
  assert.equal(r.offlineState, 'graded');
  const ok = M.apply(r, { type: 'writeback-success', score: 2, generation: M.generation(r) }, { at: T2 });
  assert.equal(ok.ok, true);
  assert.equal(r.offlineState, 'rescored');
  // another writeback attempt, then fail note while graded bumps generation but keeps score
  M.apply(r, { type: 'require-writeback', score: 2 }, { at: T2 });
  const g3 = M.generation(r);
  M.apply(r, { type: 'writeback-failed' }, { at: T2 });
  assert.ok(M.generation(r) > g3);
  assert.equal(r.offlineState, 'graded');
  assert.equal(M.isValid(r), true);
});

test('teacher direct decisions use their own proof kinds; reset cannot undo them', () => {
  for (const kind of ['teacher-direct', 'teacher-site-reviewed', 'tail-direct', 'site-import']) {
    const r = newRecord();
    M.apply(r, { type: 'dispatch' }, { at: T0 });
    if (kind === 'site-import') {
      r.offlineState = undefined; delete r.offlineGeneration; delete r.offlineState;
      r.score = 4;
      const res = M.apply(r, { type: 'import-scored' }, { at: T1 });
      assert.equal(res.ok, true);
      assert.equal(r.offlineState, 'rescored');
      assert.equal(r.offlineProof.kind, 'site-import');
      assert.equal(r.offlineRescoredAt, T1);
      assert.equal(M.isValid(r), true);
      continue;
    }
    const res = M.apply(r, { type: 'teacher-direct', score: 4, kind }, { at: T1 });
    assert.equal(res.ok, true);
    assert.equal(r.offlineState, 'rescored');
    assert.equal(r.score, 4);
    assert.equal(r.offlineProof.kind, kind);
    assert.equal(r.offlineProof.at, T1);
    assert.equal(r.offlineRescoredAt, T1);
    assert.equal(M.isValid(r), true);
    const reset = M.apply(r, { type: 'reset' }, { at: T2 });
    assert.equal(reset.ok, false);
    assert.equal(r.offlineState, 'rescored');
  }
});

test('teacher queued score / reset / requeue / undecidable transitions follow the table', () => {
  const r = newRecord();
  M.apply(r, { type: 'dispatch' }, { at: T0 });
  let res = M.apply(r, { type: 'requeue' }, { at: T0 });
  assert.equal(res.ok, true);
  assert.equal(r.offlineState, 'wait');
  assert.equal(M.generation(r), 2);
  res = M.apply(r, { type: 'dispatch' }, { at: T0 });
  assert.equal(r.offlineState, 'sent');
  res = M.apply(r, { type: 'ai-undecidable', state: 'hard-review' }, { at: T1 });
  assert.equal(res.ok, true);
  assert.equal(r.offlineState, 'hard-review');
  res = M.apply(r, { type: 'ai-undecidable', state: 'undecided' }, { at: T1 });
  assert.equal(r.offlineState, 'undecided');
  assert.deepEqual(M.violations(r), []);
  // teacher sets a score that still has to be written back
  res = M.apply(r, { type: 'require-writeback', score: 5 }, { at: T1 });
  assert.equal(res.ok, true);
  assert.equal(r.offlineState, 'graded');
  assert.equal(r.offlineScore, 5);
  // reset returns any non-rescored state to undecided and clears proof
  res = M.apply(r, { type: 'reset' }, { at: T1 });
  assert.equal(r.offlineState, 'undecided');
  assert.deepEqual(M.violations(r), []);
  // teacher direct then AI recheck rescore requires writeback and clears proof
  M.apply(r, { type: 'teacher-direct', score: 5, kind: 'teacher-site-reviewed' }, { at: T1 });
  assert.equal(r.offlineState, 'rescored');
  res = M.apply(r, { type: 'require-writeback', score: 4 }, { at: T2 });
  assert.equal(res.ok, true);
  assert.equal(r.offlineState, 'graded');
  assert.equal(r.offlineRescoredAt, undefined);
  assert.equal(r.offlineProof, undefined);
  assert.equal(r.offlineScore, 4);
  assert.equal(M.isValid(r), true);
});

test('invalid events are ignored without mutating the record', () => {
  const r = newRecord();
  const snapshot = JSON.stringify(r);
  for (const ev of [
    { type: 'nope' },
    { type: 'writeback-success', score: 1 },
    { type: 'writeback-failed' },
    { type: 'ai-scored', score: NaN },
    { type: 'ai-scored', score: null },
    { type: 'ai-undecidable', state: 'rescored' },
    { type: 'require-writeback' },
    { type: 'init', state: 'sent' },
    { type: 'teacher-direct' },
    { type: 'dispatch', x: 1 }
  ]) {
    const before = JSON.stringify(r);
    const res = M.apply(r, ev, { at: T1 });
    if (ev.type === 'dispatch') { assert.equal(res.ok, true); continue; }
    assert.equal(res.ok, false, JSON.stringify(ev));
    assert.equal(res.ignored, true, JSON.stringify(ev));
    assert.equal(JSON.stringify(r), before, JSON.stringify(ev));
  }
  assert.equal(JSON.stringify(M.apply({}, null, { at: T1 }).ok), 'false');
});

test('duplicate AI result with same score does not bump generation; changed score does', () => {
  const r = newRecord();
  M.apply(r, { type: 'dispatch' }, { at: T0 });
  let res = M.apply(r, { type: 'ai-scored', score: 3 }, { at: T1 });
  assert.equal(res.duplicate, false);
  const g = M.generation(r);
  res = M.apply(r, { type: 'ai-scored', score: 3 }, { at: T1 });
  assert.equal(res.ok, true);
  assert.equal(res.changed, false);
  assert.equal(M.generation(r), g);
  // a graded record's late undecidable result is refused
  res = M.apply(r, { type: 'ai-undecidable', state: 'undecided' }, { at: T1 });
  assert.equal(res.ok, false);
  assert.equal(r.offlineState, 'graded');
  assert.equal(r.offlineScore, 3);
});

test('compat repairs unsynced timestamp residue and invalid generation on non-rescored records', () => {
  const r = { no: 'x', score: null, offlineScore: 2, offlineState: 'wait', offlineRescoredAt: T0,
    offlineProof: { kind: 'writeback', at: T0, generation: 99 }, offlineGeneration: -3 };
  M.apply(r, { type: 'compat' }, { at: T2 });
  assert.equal(r.offlineState, 'wait');
  assert.equal(r.offlineRescoredAt, undefined);
  assert.equal(r.offlineProof, undefined);
  assert.equal(r.offlineGeneration, 0);
  assert.deepEqual(M.violations(r), []);
  // an invalid proof object on a rescored record downgrades to graded, never counts as written
  const bad = { no: 'y', score: 2, offlineScore: 2, offlineState: 'rescored', offlineRescoredAt: T0, offlineGeneration: 2,
    offlineProof: { kind: 'guessed', at: T0, generation: 2 } };
  assert.equal(S.isFinalScoreWritten(bad), false);
  assert.equal(M.validProof(bad), false);
  M.apply(bad, { type: 'compat' }, { at: T2 });
  assert.equal(bad.offlineState, 'graded');
  assert.equal(S.isFinalScoreWritten(bad), false);
  assert.equal(M.isValid(bad), true);
  // legacy record with no offlineState is left alone
  const legacy = { no: 'z', score: 2 };
  M.apply(legacy, { type: 'compat' }, { at: T2 });
  assert.equal(legacy.offlineState, undefined);
  assert.equal(S.isFinalScoreWritten(legacy), true);
});

test('late result replay from result.jsonl across restart cannot overwrite a written score', () => {
  // simulate: record finished writeback, generation g; then process restarts and replays old rows
  const r = newRecord();
  M.apply(r, { type: 'init' }, { at: T0 }); // already initialized -> ignored
  M.apply(r, { type: 'dispatch' }, { at: T0 });
  M.apply(r, { type: 'ai-scored', score: 4 }, { at: T1 });
  M.apply(r, { type: 'writeback-success', score: 4 }, { at: T2 });
  const saved = JSON.parse(JSON.stringify(r));
  for (const ev of [{ type: 'ai-scored', score: 1 }, { type: 'ai-undecidable', state: 'undecided' }]) {
    const res = M.apply(saved, ev, { at: T2 });
    assert.equal(res.ok, false);
  }
  assert.equal(saved.offlineState, 'rescored');
  assert.equal(saved.score, 4);
  assert.equal(M.isValid(saved), true);
});
