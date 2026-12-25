'use strict';
// 零分直通只结清有逐份回执的原零分占位；不访问网站、不造 writeback、不污染写入速度。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..', '02-旧软件-稳定版');
const Z = require(path.join(root, 'src', 'grading', 'zero-placeholder.js'));
const State = require(path.join(root, 'src', 'grading', 'state.js'));
const Machine = require(path.join(root, 'src', 'grading', 'machine.js'));
const cfg = { maxScore: 6, scoreStep: 0.5 };
const at = '2026-12-25T14:30:00.000Z';

function zeroRecord(overrides) {
  const r = {
    no: '423080096', offlineState: 'graded', offlineGeneration: 2, offlineScore: 0, aiScore: 0, score: 0,
    source: 'AI离线待回评', offlineAt: '2026-12-25T14:29:50.000Z', offlineRawPoints: [
      { id: '1', max: 1, got: 0, why: '' }, { id: '2', max: 1, got: 0, why: '' }, { id: '3', max: 1, got: 0, why: '' },
      { id: '4', max: 1, got: 0, why: '' }, { id: '5', max: 1, got: 0, why: '' }, { id: '6', max: 1, got: 0, why: '' }
    ],
    collectByCount: true, siteSubmitted: true, siteSubmitState: 'submitted',
    collectCount: { baseline: 161, preparedAt: '2026-12-25T14:20:00.000Z', readCount: 162, confirmedAt: '2026-12-25T14:20:00.600Z' },
    submittedAt: '2026-12-25T14:20:00.600Z'
  };
  return Object.assign(r, overrides || {});
}

test('confirmed zero receipt + valid all-zero points settles directly as final, not a fake writeback', () => {
  const r = zeroRecord();
  assert.equal(Z.isEligible(r, cfg), true);
  const out = Z.settle(r, cfg, at);
  assert.equal(out.ok, true); assert.equal(out.changed, true); assert.equal(out.kind, 'collect-zero');
  assert.equal(r.offlineState, 'rescored'); assert.equal(r.score, 0);
  assert.equal(r.offlineProof.kind, Z.KIND); assert.equal(r.offlineProof.at, at); assert.equal(r.offlineProof.generation, 2);
  assert.deepEqual({ baseline: r.offlineProof.collectBaseline, read: r.offlineProof.collectReadCount, at: r.offlineProof.collectConfirmedAt },
    { baseline: 161, read: 162, at: r.collectCount.confirmedAt });
  assert.equal(r.zeroPlaceholderFinalizedAt, at);
  assert.equal(r.source, 'AI判零（网站零分占位）');
  assert.equal(r.offlineResolvedBy, '零分直通（网站原占位0分）');
  assert.equal(State.isFinalScoreWritten(r), true);
  assert.equal(Machine.validProof(r), true);
  assert.equal(Z.isEligible(r, cfg), false); // 终态不可再次结清/再次加分
  assert.equal(Z.settle(r, cfg, at).ok, false);
  assert.equal(r.score, 0);
  // 即使再次投递同一状态机事件也幂等，不改时间或分数。
  const ev = { type: 'zero-placeholder', at: '2026-12-25T15:00:00.000Z', generation: 2, receipt: { baseline: 161, readCount: 162, confirmedAt: r.collectCount.confirmedAt } };
  const again = Machine.apply(r, ev);
  assert.equal(again.ok, true); assert.equal(again.changed, false); assert.equal(r.offlineRescoredAt, at);
});

test('no/malformed/mismatched receipt never fast-settles', () => {
  for (const bad of [
    { collectCount: undefined }, { collectByCount: false }, { siteSubmitted: false }, { siteSubmitState: 'collecting' },
    { collectCount: { baseline: 161, readCount: 163, preparedAt: '2026-12-25T14:20:00.000Z', confirmedAt: '2026-12-25T14:20:00.600Z' } },
    { collectCount: { baseline: 161, readCount: 162, preparedAt: '2026-12-25T14:20:00.000Z', confirmedAt: '' } },
    { submittedAt: '2026-12-25T14:20:01.000Z' },
    { collectCount: { baseline: 161, readCount: 162, preparedAt: '2026-12-25T14:21:00.000Z', confirmedAt: '2026-12-25T14:20:00.600Z' } }
  ]) {
    const r = zeroRecord(bad);
    assert.equal(Z.isEligible(r, cfg), false, JSON.stringify(bad));
    assert.equal(Z.settle(r, cfg, at).ok, false);
    assert.equal(r.offlineState, 'graded');
  }
});

test('nonzero, teacher, tail, retry/locked, non-first pass and invalid zero contract are excluded', () => {
  for (const bad of [
    { offlineScore: 1, score: 1 }, { source: '教师回评' }, { offlineResolvedBy: '教师' }, { pendingReview: true }, { hard: true },
    { tailDirect: true }, { tailPred: true }, { tailConfirm: true }, { writebackRetry: { attempts: 1 } },
    { writebackQuarantine: { code: 'x' } }, { writebackManualReview: { reason: 'x' } }, { offlineGeneration: 3 },
    { offlineGeneration: 4 }, { zeroPlaceholderFinalizedAt: at }, { offlineRescoredAt: at },
    { offlineRawPoints: [] }, { offlineRawPoints: [{ id: '1', max: 1, got: 1, why: '' }], offlineScore: 0 }
  ]) {
    const r = zeroRecord(bad);
    assert.equal(Z.isEligible(r, cfg), false, JSON.stringify(bad));
    assert.equal(Z.settle(r, cfg, at).ok, false);
    assert.equal(r.score, bad.score === undefined ? 0 : bad.score);
  }
});

test('state machine independently rejects forged or stale zero proofs', () => {
  const r = zeroRecord();
  const receipt = { baseline: 161, readCount: 162, confirmedAt: r.collectCount.confirmedAt };
  for (const ev of [
    { type: 'zero-placeholder', generation: 1, receipt, at },
    { type: 'zero-placeholder', generation: 2, receipt: { ...receipt, readCount: 163 }, at },
    { type: 'zero-placeholder', generation: 2, receipt: { ...receipt, confirmedAt: '2026-12-25T14:20:01.000Z' }, at }
  ]) {
    const x = JSON.parse(JSON.stringify(r));
    const out = Machine.apply(x, ev);
    assert.equal(out.ok, false); assert.equal(x.offlineState, 'graded'); assert.equal(x.offlineProof, undefined);
  }
  // 手改记录/proof 也不能把非零分或伪造回执冒充为合法终态。
  const forged = zeroRecord(); Z.settle(forged, cfg, at);
  forged.offlineProof.collectReadCount += 1; assert.equal(State.isFinalScoreWritten(forged), false); assert.equal(Machine.validProof(forged), false);
  const nonzero = zeroRecord(); Z.settle(nonzero, cfg, at); nonzero.score = 1; assert.equal(State.isFinalScoreWritten(nonzero), false); assert.equal(Machine.validProof(nonzero), false);
});

test('only initial AI-scored zero can fast-settle; a prior finalization never gets reclassified', () => {
  const r = zeroRecord({ offlineState: 'wait', offlineGeneration: 1 });
  delete r.offlineScore;
  const ai = { type: 'ai-scored', score: 0, at: '2026-12-25T14:29:50.000Z' };
  assert.equal(Machine.apply(r, ai).ok, true);
  assert.equal(r.offlineGeneration, 2); assert.equal(Z.isEligible(r, cfg), true);
  let n = 0; assert.ok((Z.settle(r, cfg, at).changed && ++n) === 1);
  // 已结清后再改判非零：必须回写，不能再次按原零分回执直通。
  const need = Machine.apply(r, { type: 'require-writeback', at: '2026-12-25T14:31:00.000Z' });
  assert.equal(need.ok, true); assert.equal(r.offlineState, 'graded');
  assert.equal(Z.isEligible(r, cfg), false);
  assert.equal(Z.settle(r, cfg, at).ok, false);
});

test('main and renderer wire fast path before writeback and exclude it only from speed samples', () => {
  const app = fs.readFileSync(path.join(root, 'src', 'app.js'), 'utf8');
  const speed = app.match(/function isMachineSpeedRecord\(r\) \{[\s\S]*?\n\}/);
  assert.ok(speed); assert.match(speed[0], /collect-zero/);
  const isSpeed = vm.runInNewContext('(' + speed[0] + ')');
  const base = zeroRecord(); Z.settle(base, cfg, at);
  assert.equal(State.isFinalScoreWritten(base), true);
  assert.equal(isSpeed(base), false);
  assert.equal(isSpeed(zeroRecord({ offlineState: 'rescored', offlineProof: { kind: 'writeback', at, generation: 2 }, offlineRescoredAt: at, score: 1, offlineScore: 1, source: 'AI回评' })), true);
  assert.equal(isSpeed(zeroRecord({ offlineState: 'graded' })), false);
});
