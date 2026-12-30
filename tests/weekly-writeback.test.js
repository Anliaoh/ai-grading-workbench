'use strict';
// 周测逐题写回驱动器：注入式 write/readback，验证成功确认、未知不重发、未发重排、次数上限与回读对账。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createWeeklyLedger } = require(path.join(__dirname, '..', '02-旧软件-稳定版', 'src', 'grading', 'weekly-ledger.js'));
const { runWeeklyWriteback, reconcileWeeklyUnknown } = require(path.join(__dirname, '..', '02-旧软件-稳定版', 'src', 'grading', 'weekly-writeback.js'));

const RAW = { enabled: true, questions: [
  { no: '17', title: '17题', totalPapers: 4, keepTail: 1, fullScore: 20, rubric: '17标准' },
  { no: '18', title: '18题', totalPapers: 3, keepTail: 1, fullScore: 10, rubric: '18标准' }
] };

function seeded(extra) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-writeback-'));
  const file = path.join(dir, 'weekly', 'ledger.json');
  let n = 0;
  const led = createWeeklyLedger({ raw: RAW, file, parentId: 'P1', newToken: () => 'tok-' + (++n), ...(extra || {}) });
  assert.equal(led.ok, true);
  led.register('17', { no: '17-01', paperKey: '17' });
  assert.equal(led.applyResult('17', '17-01', { no: '17-01', score: 18 }).ok, true);
  led.register('18', { no: '18-01', paperKey: '18' });
  assert.equal(led.applyResult('18', '18-01', { no: '18-01', score: 7 }).ok, true);
  return { dir, file, led };
}

test('成功确认：逐题带 token 调 write，确认后账本 written，再次运行不重复发送', async () => {
  const { dir, led } = seeded();
  try {
    const calls = [];
    const out = await runWeeklyWriteback({ ledger: led, write: async (p) => { calls.push(p); return { ok: true, confirmed: true, proof: { kind: 'writeback', echo: p.score } }; } });
    assert.equal(out.ok, true);
    assert.equal(out.written.length, 2);
    assert.deepEqual(out.unknown, []);
    assert.deepEqual(out.retryable, []);
    assert.deepEqual(out.blocked, []);
    assert.deepEqual(out.errors, []);
    assert.deepEqual(calls.map(c => [c.questionKey, c.no, c.score, c.attempt, c.token]), [['17', '17-01', 18, 1, 'tok-1'], ['18', '18-01', 7, 1, 'tok-2']]);
    const st = led.status('17', '17-01').entry;
    assert.equal(st.status, 'written');
    assert.equal(st.token, '');
    assert.equal(st.proof.echo, 18);
    assert.equal(led.snapshot().lanes[0].written, 1);
    assert.equal(led.snapshot().lanes[1].written, 1);

    const again = await runWeeklyWriteback({ ledger: led, write: async () => { throw new Error('不该再调用 write'); } });
    assert.equal(again.ok, true);
    assert.deepEqual(again.written, []);
    assert.equal(calls.length, 2);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('逐份确认后立即 onProgress 通知（此时账本已 written）；回调失败只记录 progressErrors，不阻断后续写回', async () => {
  const { dir, led } = seeded();
  const seen = [];
  try {
    const out = await runWeeklyWriteback({
      ledger: led,
      write: async (p) => ({ ok: true, confirmed: true, proof: { kind: 'weekly-site-writeback', verifiedScore: p.score } }),
      onProgress: async (item) => {
        const st = led.status(item.questionKey, item.no).entry;
        seen.push({ type: item.type, q: item.questionKey, no: item.no, score: item.score, ledger: st.status, laneWritten: led.snapshot().lanes.find(l => l.key === item.questionKey).written });
      }
    });
    assert.equal(out.ok, true);
    assert.deepEqual(seen, [
      { type: 'written', q: '17', no: '17-01', score: 18, ledger: 'written', laneWritten: 1 },
      { type: 'written', q: '18', no: '18-01', score: 7, ledger: 'written', laneWritten: 1 }
    ]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }

  const second = seeded();
  try {
    let calls = 0;
    const out = await runWeeklyWriteback({
      ledger: second.led,
      write: async () => ({ ok: true, confirmed: true, proof: { kind: 'weekly-site-writeback' } }),
      onProgress: async () => { calls++; throw new Error('disk temporarily busy'); }
    });
    assert.equal(calls, 2);
    assert.equal(out.ok, true);
    assert.equal(out.written.length, 2);
    assert.deepEqual(out.progressErrors.map(x => [x.questionKey, x.no, x.error]), [['17', '17-01', 'disk temporarily busy'], ['18', '18-01', 'disk temporarily busy']]);
    assert.equal(second.led.status('17', '17-01').entry.status, 'written');
    assert.equal(second.led.status('18', '18-01').entry.status, 'written');
  } finally { fs.rmSync(second.dir, { recursive: true, force: true }); }
});

test('超时/抛异常→unknown：绝不自动重发，第二题的成功不受影响', async () => {
  const { dir, led } = seeded();
  try {
    const out = await runWeeklyWriteback({ ledger: led, write: async (p) => {
      if (p.questionKey === '17') return { ok: false, timedOut: true, error: '等待 WorkBuddy 评分超时' };
      throw new Error('socket closed');
    } });
    assert.equal(out.ok, true);
    assert.deepEqual(out.written, []);
    assert.equal(out.unknown.length, 2);
    assert.deepEqual(out.unknown.map(x => [x.questionKey, x.no, x.attempt]), [['17', '17-01', 1], ['18', '18-01', 1]]);
    assert.equal(out.unknown[0].reason, '等待 WorkBuddy 评分超时');
    assert.equal(out.unknown[1].reason, 'socket closed');
    assert.equal(led.status('17', '17-01').entry.status, 'unknown');
    assert.equal(led.status('18', '18-01').entry.status, 'unknown');
    assert.equal(led.status('17', '17-01').entry.token, '');

    let called = 0;
    const again = await runWeeklyWriteback({ ledger: led, write: async () => { called++; return { ok: true }; } });
    assert.equal(again.ok, true);
    assert.equal(called, 0);
    assert.deepEqual(again.written, []);
    assert.equal(led.status('17', '17-01').entry.status, 'unknown');
    assert.equal(led.snapshot().lanes[0].unknown, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('明确未发出(notSent)→回 pending 记 retryable，下次运行 attempt+1 才再发并可成功', async () => {
  const { dir, led } = seeded();
  try {
    const first = await runWeeklyWriteback({ ledger: led, questionKeys: ['17'], write: async () => ({ ok: false, notSent: true, error: '预检未通过，没有发出' }) });
    assert.equal(first.ok, true);
    assert.deepEqual(first.written, []);
    assert.deepEqual(first.unknown, []);
    assert.deepEqual(first.retryable, [{ questionKey: '17', no: '17-01', attempt: 1, reason: '预检未通过，没有发出' }]);
    assert.equal(led.status('17', '17-01').entry.status, 'pending');
    assert.equal(led.status('17', '17-01').entry.token, '');
    assert.equal(led.status('17', '17-01').entry.reason, '预检未通过，没有发出');

    const calls = [];
    const second = await runWeeklyWriteback({ ledger: led, questionKeys: ['17'], write: async (p) => { calls.push(p); return { ok: true }; } });
    assert.equal(second.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].attempt, 2);
    assert.equal(second.written.length, 1);
    assert.equal(led.status('17', '17-01').entry.attempt, 2);
    assert.equal(led.status('17', '17-01').entry.status, 'written');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('累计 attempt 到上限后停在 pending 并报 blocked，不再调用 write', async () => {
  const { dir, led } = seeded();
  try {
    let called = 0;
    const write = async () => { called++; return { ok: false, notSent: true, error: '仍没发出' }; };
    const r1 = await runWeeklyWriteback({ ledger: led, questionKeys: ['17'], maxAttempts: 2, write });
    assert.equal(r1.retryable.length, 1);
    const r2 = await runWeeklyWriteback({ ledger: led, questionKeys: ['17'], maxAttempts: 2, write });
    assert.equal(r2.retryable[0].attempt, 2);
    assert.equal(called, 2);
    const r3 = await runWeeklyWriteback({ ledger: led, questionKeys: ['17'], maxAttempts: 2, write });
    assert.equal(r3.ok, true);
    assert.equal(called, 2);
    assert.deepEqual(r3.blocked, [{ questionKey: '17', no: '17-01', attempts: 2, reason: 'max-attempts' }]);
    assert.deepEqual(r3.retryable, []);
    assert.equal(led.status('17', '17-01').entry.status, 'pending');
    assert.equal(led.status('17', '17-01').entry.attempt, 2);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('unknown 只能凭回读对账：分数不符/异常/不明确都拒绝且保持 unknown；有分写回确认、确认没有才重排', async () => {
  const a = seeded();
  try {
    await runWeeklyWriteback({ ledger: a.led, questionKeys: ['17'], write: async () => ({ ok: false, timedOut: true, error: 'timeout' }) });
    const mismatch = await reconcileWeeklyUnknown({ ledger: a.led, questionKey: '17', no: '17-01', readback: async () => ({ present: true, score: 20 }) });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.code, 'readback-score-mismatch');
    assert.equal(mismatch.expected, 18);
    assert.equal(mismatch.actual, 20);
    assert.equal(a.led.status('17', '17-01').entry.status, 'unknown');

    const failed = await reconcileWeeklyUnknown({ ledger: a.led, questionKey: '17', no: '17-01', readback: async () => { throw new Error('网站打不开'); } });
    assert.equal(failed.ok, false);
    assert.equal(failed.code, 'readback-failed');
    assert.equal(a.led.status('17', '17-01').entry.status, 'unknown');

    const vague = await reconcileWeeklyUnknown({ ledger: a.led, questionKey: '17', no: '17-01', readback: async () => ({}) });
    assert.equal(vague.ok, false);
    assert.equal(vague.code, 'readback-inconclusive');
    assert.equal(a.led.status('17', '17-01').entry.status, 'unknown');

    const confirmed = await reconcileWeeklyUnknown({ ledger: a.led, questionKey: '17', no: '17-01', readback: async () => ({ present: true, score: 18, note: '回读有分' }) });
    assert.equal(confirmed.ok, true);
    assert.equal(confirmed.status, 'written');
    const st = a.led.status('17', '17-01').entry;
    assert.equal(st.status, 'written');
    assert.equal(st.proof.kind, 'readback');
    assert.equal(st.proof.score, 18);
    const again = await reconcileWeeklyUnknown({ ledger: a.led, questionKey: '17', no: '17-01', readback: async () => ({ present: true }) });
    assert.equal(again.ok, false);
    assert.equal(again.code, 'not-unknown');
  } finally { fs.rmSync(a.dir, { recursive: true, force: true }); }

  const b = seeded();
  try {
    await runWeeklyWriteback({ ledger: b.led, questionKeys: ['17'], write: async () => ({ ok: false, timedOut: true }) });
    const absent = await reconcileWeeklyUnknown({ ledger: b.led, questionKey: '17', no: '17-01', readback: async () => ({ present: false, note: '写回列表没有这项' }) });
    assert.equal(absent.ok, true);
    assert.equal(absent.status, 'pending');
    assert.equal(b.led.status('17', '17-01').entry.status, 'pending');
    assert.equal(b.led.status('17', '17-01').entry.proof.kind, 'readback-missing');
    let called = 0;
    const out = await runWeeklyWriteback({ ledger: b.led, questionKeys: ['17'], write: async () => { called++; return { ok: true }; } });
    assert.equal(called, 1);
    assert.equal(out.written.length, 1);
    assert.equal(b.led.status('17', '17-01').entry.attempt, 2);
    assert.equal(b.led.status('17', '17-01').entry.status, 'written');
  } finally { fs.rmSync(b.dir, { recursive: true, force: true }); }
});

test('参数校验：缺账本/缺 write/未知题号/缺 readback 都明说', async () => {
  const { dir, led } = seeded();
  try {
    assert.equal((await runWeeklyWriteback({})).code, 'ledger-required');
    assert.equal((await runWeeklyWriteback({ ledger: led })).code, 'write-required');
    const bad = await runWeeklyWriteback({ ledger: led, questionKeys: ['99'], write: async () => ({ ok: true }) });
    assert.equal(bad.ok, false);
    assert.equal(bad.code, 'writeback-driver-errors');
    assert.deepEqual(bad.errors, [{ questionKey: '99', code: 'unknown-question' }]);
    assert.equal((await reconcileWeeklyUnknown({})).code, 'ledger-required');
    assert.equal((await reconcileWeeklyUnknown({ ledger: led, questionKey: '17', no: '17-01' })).code, 'readback-required');
    assert.equal((await reconcileWeeklyUnknown({ ledger: led, questionKey: '17', no: '99', readback: async () => ({ present: false }) })).code, 'result-not-found');
    assert.equal(led.status('17', '17-01').entry.status, 'pending');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
