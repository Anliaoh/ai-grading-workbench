'use strict';
// 周测逐题结果账本：持久化、重启恢复、写回锁与回读对账。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createWeeklyLedger } = require(path.join(__dirname, '..', '02-旧软件-稳定版', 'src', 'grading', 'weekly-ledger.js'));

const RAW = { enabled: true, questions: [
  { no: '17', title: '17题', totalPapers: 4, keepTail: 1, fullScore: 20, rubric: '17标准' },
  { no: '18', title: '18题', totalPapers: 3, keepTail: 1, fullScore: 10, rubric: '18标准' }
] };

function tmpFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-ledger-'));
  return { dir, file: path.join(dir, 'weekly', 'ledger.json') };
}
function open(file, extra) {
  return createWeeklyLedger({ raw: RAW, file, parentId: 'P1', ...(extra || {}) });
}
function seeded(extra) {
  const { dir, file } = tmpFile();
  const led = open(file, extra);
  assert.equal(led.ok, true);
  assert.equal(led.register('17', { no: '17-01', paperKey: '17' }).ok, true);
  assert.equal(led.register('18', { no: '18-01', paperTitle: '18题' }).ok, true);
  assert.equal(led.applyResult('17', '17-01', { no: '17-01', score: 18 }).ok, true);
  return { dir, file, led };
}

test('评分按题落账：重复/错题/超满分被拒，重开账本后试卷与结果完整', () => {
  const { dir, file, led } = seeded({ now: () => 1000 });
  try {
    assert.equal(led.register('17', { no: '17-01', paperKey: '17' }).code, 'duplicate-paper');
    assert.equal(led.register('17', { no: '17-02' }).code, 'paper-title-missing-or-unknown');
    assert.equal(led.applyResult('17', '17-01', { no: '17-01', score: 18 }).code, 'duplicate-result');
    assert.equal(led.applyResult('18', '17-01', { no: '17-01', score: 8 }).code, 'paper-not-in-question');
    assert.equal(led.applyResult('17', '17-01', { no: '17-01', score: 21 }).code, 'score-out-of-range');
    assert.equal(led.applyResult('17', '17-01', { no: '17-02', score: 12 }).code, 'paper-mismatch');
    assert.equal(led.applyResult('99', '17-01', { no: '17-01', score: 12 }).code, 'unknown-question');
    assert.equal(fs.existsSync(file), true);

    const again = open(file);
    assert.equal(again.ok, true);
    assert.deepEqual(again.recovered, []);
    const st = again.status('17', '17-01');
    assert.equal(st.entry.status, 'pending');
    assert.equal(st.entry.score, 18);
    assert.equal(again.status('18', '18-01').code, 'result-not-found');
    const snap = again.snapshot();
    assert.equal(snap.lanes[0].registered, 1);
    assert.equal(snap.lanes[0].results, 1);
    assert.equal(snap.lanes[0].pending, 1);
    assert.equal(snap.lanes[1].registered, 1);
    assert.equal(snap.lanes[1].results, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('写回状态机：begin 占锁，重复 begin/错误 token 被拒，确认后不再待写回', () => {
  const { dir, file, led } = seeded({ newToken: (() => { let i = 0; return () => 'tok-' + (++i); })() });
  try {
    const begun = led.beginWriteback('17', '17-01');
    assert.equal(begun.ok, true);
    assert.equal(begun.token, 'tok-1');
    assert.equal(begun.payload, undefined);
    assert.equal(begun.attempt, 1);
    assert.equal(led.beginWriteback('17', '17-01').code, 'not-pending');
    assert.equal(led.status('17', '17-01').entry.status, 'writing');
    assert.equal(led.markUnknown('17', '17-01', 'wrong', 'timeout').code, 'token-mismatch');
    assert.equal(led.confirmWriteback('17', '17-01', 'wrong').code, 'token-mismatch');
    assert.equal(led.status('17', '17-01').entry.status, 'writing');
    assert.deepEqual(led.nextPending('17'), { ok: true, questionKey: '17', item: null });

    const done = led.confirmWriteback('17', '17-01', 'tok-1', { kind: 'writeback', echo: true });
    assert.equal(done.ok, true);
    assert.equal(done.status, 'written');
    assert.equal(led.status('17', '17-01').entry.token, '');
    assert.equal(led.status('17', '17-01').entry.proof.echo, true);
    assert.deepEqual(led.pending('17').list, []);
    assert.equal(led.beginWriteback('17', '17-01').code, 'not-pending');
    assert.equal(led.confirmWriteback('17', '17-01', 'tok-1').code, 'not-writing');

    const again = open(file);
    assert.equal(again.status('17', '17-01').entry.status, 'written');
    assert.equal(again.status('17', '17-01').entry.proof.echo, true);
    assert.equal(again.pending('17').list.length, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('写回中重启：重开账本 writing→unknown，不自动重发，未结项仍可查', () => {
  const { dir, file, led } = seeded({ newToken: () => 'tok-a' });
  try {
    assert.equal(led.beginWriteback('17', '17-01').ok, true);
    const again = open(file);
    assert.equal(again.ok, true);
    assert.deepEqual(again.recovered, [{ questionKey: '17', no: '17-01', attempt: 1 }]);
    const st = again.status('17', '17-01').entry;
    assert.equal(st.status, 'unknown');
    assert.equal(st.reason, 'restart-during-writeback');
    assert.equal(st.token, '');
    assert.equal(st.attempt, 1);
    const retry = again.beginWriteback('17', '17-01');
    assert.equal(retry.ok, false);
    assert.equal(retry.code, 'not-pending');
    assert.equal(retry.status, 'unknown');
    assert.deepEqual(again.nextPending('17'), { ok: true, questionKey: '17', item: null });
    assert.deepEqual(again.pending('17').list, [{ no: '17-01', score: 18, status: 'unknown', attempt: 1, reason: 'restart-during-writeback' }]);
    const snap = again.snapshot();
    assert.equal(snap.lanes[0].unknown, 1);
    assert.equal(snap.lanes[0].pending, 0);
    assert.deepEqual(again.recovered, [{ questionKey: '17', no: '17-01', attempt: 1 }]);
    // 恢复结果已写回文件：第三方再开看到的是 unknown，不会重复报 recovered
    const third = open(file);
    assert.deepEqual(third.recovered, []);
    assert.equal(third.status('17', '17-01').entry.status, 'unknown');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('同一主进程重开账本：writing 保持写回锁并可确认，换进程仍按中断转 unknown', () => {
  const { dir, file, led } = seeded({ owner: 'main-A', newToken: () => 'tok-owner' });
  const other = seeded({ owner: 'main-A', newToken: () => 'tok-owner' });
  try {
    assert.equal(led.beginWriteback('17', '17-01').ok, true);
    const same = open(file, { owner: 'main-A' });
    assert.equal(same.ok, true);
    assert.deepEqual(same.recovered, []);
    const st = same.status('17', '17-01').entry;
    assert.equal(st.status, 'writing');
    assert.equal(st.token, 'tok-owner');
    assert.equal(st.owner, 'main-A');
    assert.equal(same.markUnknown('17', '17-01', 'wrong', 'timeout').code, 'token-mismatch');
    assert.equal(same.confirmWriteback('17', '17-01', 'tok-owner', { kind: 'test' }).ok, true);
    assert.equal('owner' in same.status('17', '17-01').entry, false);

    assert.equal(other.led.beginWriteback('17', '17-01').ok, true);
    const restarted = open(other.file, { owner: 'main-B' });
    assert.deepEqual(restarted.recovered, [{ questionKey: '17', no: '17-01', attempt: 1 }]);
    const moved = restarted.status('17', '17-01').entry;
    assert.equal(moved.status, 'unknown');
    assert.equal(moved.reason, 'restart-during-writeback');
    assert.equal('owner' in moved, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(other.dir, { recursive: true, force: true });
  }
});

test('阻塞原因修复后只重排 pending 并清零尝试次数，unknown 不清零', () => {
  const { dir, file, led } = seeded({ newToken: (() => { let i = 0; return () => 'rerun-' + (++i); })() });
  try {
    // 第一份结果先进入 unknown：它不属于“修复后可重排”的范围，必须仍留在 unknown。
    const first = led.beginWriteback('17', '17-01');
    assert.equal(led.markUnknown('17', '17-01', first.token, 'timeout').ok, true);
    assert.equal(led.requeuePending('17', '17-01', 'identity-repaired').code, 'not-pending');
    assert.equal(led.status('17', '17-01').entry.status, 'unknown');

    // 另一题的结果在提交前阻塞回 pending，已经消耗过一次尝试；补回身份后允许重新从第 1 次开始。
    assert.equal(led.applyResult('18', '18-01', { no: '18-01', score: 8 }).ok, true);
    const second = led.beginWriteback('18', '18-01');
    assert.equal(second.attempt, 1);
    assert.equal(led.cancelWriteback('18', '18-01', second.token, 'identity-unbound').status, 'pending');
    assert.equal(led.status('18', '18-01').entry.attempt, 1);
    const reset = led.requeuePending('18', '18-01', 'identity-repaired');
    assert.equal(reset.ok, true);
    assert.equal(reset.changed, true);
    assert.equal(reset.previousAttempt, 1);
    assert.equal(reset.attempt, 0);
    const st = led.status('18', '18-01').entry;
    assert.equal(st.status, 'pending');
    assert.equal(st.attempt, 0);
    assert.equal(st.reason, 'identity-repaired');
    assert.equal(st.proof, null);
    assert.equal(led.requeuePending('18', '18-01', 'again').changed, false);
    assert.equal(led.beginWriteback('18', '18-01').attempt, 1);
    const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
    const saved18 = disk.questions.find(q => q.key === '18').results.find(e => e.no === '18-01');
    const saved17 = disk.questions.find(q => q.key === '17').results.find(e => e.no === '17-01');
    assert.equal(saved18.status, 'writing');
    assert.equal(saved18.attempt, 1);
    assert.equal(saved17.status, 'unknown');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('unknown 只能凭回读对账：现场有分→written；确认没有→pending 才允许再次写回', () => {
  const { dir, file, led } = seeded({ newToken: (() => { let i = 0; return () => 'tok-' + (++i); })() });
  try {
    led.register('17', { no: '17-02', paperKey: '17' });
    assert.equal(led.applyResult('17', '17-02', { no: '17-02', score: 9 }).ok, true);
    const b1 = led.beginWriteback('17', '17-01');
    assert.equal(b1.ok, true);
    assert.equal(led.markUnknown('17', '17-01', b1.token, 'timeout').ok, true);
    assert.equal(led.status('17', '17-01').entry.status, 'unknown');
    assert.equal(led.status('17', '17-01').entry.reason, 'timeout');
    assert.equal(led.reconcile('17', '17-01', {}).code, 'evidence-required');
    const confirmed = led.reconcile('17', '17-01', { present: true, score: 18, note: '回读有分' });
    assert.equal(confirmed.ok, true);
    assert.equal(confirmed.status, 'written');
    assert.equal(confirmed.proof.kind, 'readback');
    assert.equal(confirmed.proof.score, 18);
    assert.equal(led.beginWriteback('17', '17-01').code, 'not-pending');
    assert.equal(led.reconcile('17', '17-01', { present: false }).code, 'not-unknown');

    // 第二份结果：写回超时→unknown→回读确认没有→pending→才允许重排（第 2 次尝试）
    const b2 = led.beginWriteback('17', '17-02');
    assert.equal(b2.token, 'tok-2');
    assert.equal(led.markUnknown('17', '17-02', b2.token, 'no-ack').ok, true);
    const absent = led.reconcile('17', '17-02', { present: false, note: '写回列表无此项' });
    assert.equal(absent.status, 'pending');
    assert.equal(led.status('17', '17-02').entry.proof.kind, 'readback-missing');
    const b3 = led.beginWriteback('17', '17-02');
    assert.equal(b3.ok, true);
    assert.equal(b3.attempt, 2);
    assert.equal(b3.token, 'tok-3');
    assert.equal(led.status('17', '17-02').entry.status, 'writing');
    // 在写回状态的结果不会被 nextPending 再取出来
    assert.deepEqual(led.nextPending('17'), { ok: true, questionKey: '17', item: null });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('账本损坏、父任务不符或与当前配置对不上时拒绝加载，且不覆盖原文件', () => {
  const { dir, file, led } = seeded();
  try {
    const before = fs.readFileSync(file, 'utf8');
    const other = open(file, { parentId: 'P2' });
    assert.equal(other.ok, false);
    assert.equal(other.code, 'ledger-parent-mismatch');
    assert.equal(fs.readFileSync(file, 'utf8'), before);

    const strict = createWeeklyLedger({ raw: RAW, file, parentId: 'P1' });
    assert.equal(strict.ok, true);
    // 同文件不带 parentId 打开：不拒绝，沿用文件里的父任务；带 parentId 时必须一致
    const anonymous = createWeeklyLedger({ raw: RAW, file });
    assert.equal(anonymous.ok, true);
    const noParent = open(file, { parentId: '' });
    assert.equal(noParent.ok, true);
    assert.equal(noParent.snapshot().parentId, 'P1');

    // 标准变严（满分从 20 改为 5）：账本里 18 分的结果无法复验，拒绝加载，不静默丢分
    const stricter = JSON.parse(JSON.stringify(RAW));
    stricter.questions[0].fullScore = 5;
    const bad = createWeeklyLedger({ raw: stricter, file, parentId: 'P1' });
    assert.equal(bad.ok, false);
    assert.equal(bad.code, 'ledger-inconsistent');
    assert.equal(fs.readFileSync(file, 'utf8'), before);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }

  const t2 = tmpFile();
  try {
    fs.mkdirSync(path.dirname(t2.file), { recursive: true });
    fs.writeFileSync(t2.file, 'not-json', 'utf8');
    const corrupt = open(t2.file);
    assert.equal(corrupt.ok, false);
    assert.equal(corrupt.code, 'ledger-corrupt');
    assert.equal(fs.readFileSync(t2.file, 'utf8'), 'not-json');
    assert.equal(open(t2.file).ok, false);
    const disabled = createWeeklyLedger({ raw: { enabled: false, questions: [] }, file: path.join(t2.dir, 'off.json') });
    assert.deepEqual(disabled, { ok: true, enabled: false });
    assert.equal(fs.existsSync(path.join(t2.dir, 'off.json')), false);
  } finally { fs.rmSync(t2.dir, { recursive: true, force: true }); }
});

test('落盘原子写不残留临时文件，各题分格互不串账', () => {
  const { dir, file, led } = seeded();
  try {
    assert.equal(fs.existsSync(file + '.tmp'), false);
    const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(disk.version, 1);
    assert.equal(disk.parentId, 'P1');
    const q17 = disk.questions.find(q => q.key === '17');
    const q18 = disk.questions.find(q => q.key === '18');
    assert.equal(q17.papers.length, 1);
    assert.equal(q17.results.length, 1);
    assert.equal(q17.results[0].no, '17-01');
    assert.equal(q18.papers.length, 1);
    assert.equal(q18.results.length, 0);
    assert.equal(led.applyResult('18', '18-01', { no: '18-01', score: 7 }).ok, true);
    assert.equal(led.snapshot().lanes[1].pending, 1);
    assert.equal(led.snapshot().lanes[0].pending, 1);
    assert.equal(led.nextPending('17').item.no, '17-01');
    assert.equal(led.nextPending('18').item.no, '18-01');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
