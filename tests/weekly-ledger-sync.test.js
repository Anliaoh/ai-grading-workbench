'use strict';
// 周测逐题结果入账：子会话已判待写回结果幂等汇入父任务账本，冲突/越界不覆盖。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createWeeklyLedger, syncGradedResults } = require(path.join(__dirname, '..', '02-旧软件-稳定版', 'src', 'grading', 'weekly-ledger.js'));
const OfflinePaths = require(path.join(__dirname, '..', '02-旧软件-稳定版', 'src', 'grading', 'offline-paths.js'));

const RAW = { enabled: true, questions: [
  { no: '17', title: '17题', totalPapers: 4, keepTail: 1, fullScore: 20, rubric: '17标准' },
  { no: '18', title: '18题', totalPapers: 3, keepTail: 1, fullScore: 10, rubric: '18标准' }
] };

function tmpFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-ledger-sync-'));
  return { dir, file: path.join(dir, 'weekly', 'ledger.json') };
}
function child(id, parentId, key, records) {
  return { id, config: { weeklyParent: { parentId, questionKey: key, questionNo: key } }, records };
}
function baseSessions() {
  return [
    { id: 'P1', config: { weekly: { enabled: true, questions: [] } }, records: [] },
    child('c17', 'P1', '17', [
      { no: '17-01', paperKey: '17', offlineState: 'graded', offlineScore: 18 },
      { no: '17-02', offlineState: 'graded', offlineScore: 15 },
      { no: '17-03', paperKey: '17', offlineState: 'rescored', offlineScore: 16, offlineProof: { kind: 'writeback' } },
      { no: '17-05', paperKey: '17', siteSubmitState: 'submitted' }
    ]),
    child('c18', 'P1', '18', [
      { no: '18-01', paperTitle: '18题', offlineState: 'graded', offlineScore: 7 }
    ]),
    child('other-parent', 'P2', '17', [
      { no: 'x-01', paperKey: '17', offlineState: 'graded', offlineScore: 10 }
    ]),
    { ...child('archived', 'P1', '17', [{ no: 'a-01', paperKey: '17', offlineState: 'graded', offlineScore: 10 }]), archived: true }
  ];
}
function seeded() {
  const { dir, file } = tmpFile();
  const ledger = createWeeklyLedger({ raw: RAW, file, parentId: 'P1' });
  assert.equal(ledger.ok, true);
  return { dir, file, ledger };
}

test('只把本父任务子会话里 graded 且有数值分数的结果入账为 pending；rescored/其他状态/他父任务/归档不计', () => {
  const { dir, ledger } = seeded();
  try {
    const out = syncGradedResults(ledger, { raw: RAW, parentId: 'P1', sessions: baseSessions() });
    assert.equal(out.ok, true);
    assert.equal(out.applied, 3);
    assert.equal(out.registered, 3);
    assert.equal(out.duplicates, 0);
    assert.equal(out.writtenSkipped, 1);
    assert.equal(out.ignored, 1);
    assert.deepEqual(out.conflicts, []);
    assert.deepEqual(out.rejected, []);
    assert.deepEqual(ledger.pending('17').list.map(x => [x.no, x.score, x.status]), [['17-01', 18, 'pending'], ['17-02', 15, 'pending']]);
    assert.deepEqual(ledger.pending('18').list.map(x => [x.no, x.score, x.status]), [['18-01', 7, 'pending']]);
    assert.equal(ledger.status('17', '17-03').code, 'result-not-found');
    assert.equal(ledger.status('17', 'x-01').code, 'result-not-found');
    assert.equal(ledger.status('17', 'a-01').code, 'result-not-found');
    const snap = ledger.snapshot();
    assert.equal(snap.lanes[0].pending, 2);
    assert.equal(snap.lanes[1].pending, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('重复同步幂等：同卷同分只算 duplicate，不重复入账、不重置已占的写回状态', () => {
  const { dir, ledger } = seeded();
  try {
    assert.equal(syncGradedResults(ledger, { raw: RAW, parentId: 'P1', sessions: baseSessions() }).applied, 3);
    const first = ledger.beginWriteback('17', '17-01');
    assert.equal(first.ok, true);
    const again = syncGradedResults(ledger, { raw: RAW, parentId: 'P1', sessions: baseSessions() });
    assert.equal(again.ok, true);
    assert.equal(again.applied, 0);
    assert.equal(again.registered, 0);
    assert.equal(again.duplicates, 3);
    assert.deepEqual(again.conflicts, []);
    assert.deepEqual(again.rejected, []);
    assert.equal(ledger.status('17', '17-01').entry.status, 'writing');
    assert.equal(ledger.status('17', '17-01').entry.attempt, 1);
    assert.equal(ledger.status('17', '17-01').entry.token, first.token);
    assert.equal(ledger.pending('17').list.length, 2);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('账号或题号改判难卷后再次保存：撤下旧 pending，不把旧 AI 分留在写回队列', () => {
  const { dir, ledger } = seeded();
  try {
    const first = syncGradedResults(ledger, { raw: RAW, parentId: 'P1', sessions: baseSessions() });
    assert.equal(first.withdrawn, 0);
    assert.equal(ledger.pending('17').list.length, 2);

    const changed = baseSessions();
    changed[1].records[0] = { no: '17-01', paperKey: '17', offlineState: 'undecided', offlineScore: 9 };
    const second = syncGradedResults(ledger, { raw: RAW, parentId: 'P1', sessions: changed });
    assert.equal(second.ok, true);
    assert.equal(second.withdrawn, 1);
    assert.equal(second.ignored, 2);
    assert.deepEqual(ledger.pending('17').list.map(x => x.no), ['17-02']);
    assert.equal(ledger.snapshot().lanes[0].pending, 1);
    assert.equal(ledger.status('17', '17-01').code, 'result-not-found');
    assert.equal(syncGradedResults(ledger, { raw: RAW, parentId: 'P1', sessions: changed }).withdrawn, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('withdrawPending 只撤回还没有开始写回的 pending，writing/unknown 会被拒绝', () => {
  const { dir, ledger } = seeded();
  try {
    assert.equal(syncGradedResults(ledger, { raw: RAW, parentId: 'P1', sessions: baseSessions() }).applied, 3);
    assert.equal(ledger.withdrawPending('17', '17-02', 'record-state:undecided').changed, true);
    assert.equal(ledger.status('17', '17-02').code, 'result-not-found');
    assert.equal(ledger.withdrawPending('17', '17-02', 'again').changed, false);
    const begun = ledger.beginWriteback('17', '17-01');
    assert.equal(begun.ok, true);
    const denied = ledger.withdrawPending('17', '17-01', 'too-late');
    assert.equal(denied.ok, false);
    assert.equal(denied.code, 'not-pending');
    assert.equal(ledger.status('17', '17-01').entry.status, 'writing');
    const begun18 = ledger.beginWriteback('18', '18-01');
    assert.equal(begun18.ok, true);
    assert.equal(ledger.markUnknown('18', '18-01', begun18.token, 'timeout').ok, true);
    const deniedUnknown = ledger.withdrawPending('18', '18-01', 'too-late');
    assert.equal(deniedUnknown.ok, false);
    assert.equal(deniedUnknown.code, 'not-pending');
    assert.equal(ledger.status('18', '18-01').entry.status, 'unknown');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('老师改分：尚未发出的 pending 结果随老师当前分数更新、清零尝试次数并可重新写回', () => {
  const { dir, ledger } = seeded();
  try {
    syncGradedResults(ledger, { raw: RAW, parentId: 'P1', sessions: baseSessions() });
    const tried = ledger.beginWriteback('17', '17-02');
    assert.equal(tried.ok, true);
    assert.equal(ledger.cancelWriteback('17', '17-02', tried.token, 'review-select-failed').ok, true);
    const sessions = baseSessions();
    sessions[1].records[0] = { no: '17-01', paperKey: '17', offlineState: 'graded', offlineScore: 19 };
    const out = syncGradedResults(ledger, { raw: RAW, parentId: 'P1', sessions });
    assert.equal(out.ok, true);
    assert.equal(out.updated, 1);
    assert.deepEqual(out.conflicts, []);
    assert.equal(out.duplicates, 2);
    assert.equal(ledger.status('17', '17-01').entry.score, 19);
    assert.equal(ledger.status('17', '17-01').entry.status, 'pending');
    assert.equal(ledger.status('17', '17-01').entry.attempt, 0);
    assert.equal(ledger.status('17', '17-01').entry.reason, 'teacher-score-updated');
    assert.equal(ledger.status('17', '17-02').entry.score, 15);
    assert.equal(ledger.status('17', '17-02').entry.attempt, 1);
    assert.equal(ledger.beginWriteback('17', '17-01').ok, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('待写回结果一旦 writing/unknown/written，出现不同分仍记 score-conflict 且不改账', () => {
  for (const state of ['writing', 'unknown', 'written']) {
    const { dir, ledger } = seeded();
    try {
      syncGradedResults(ledger, { raw: RAW, parentId: 'P1', sessions: baseSessions() });
      const begun = ledger.beginWriteback('17', '17-01');
      if (state === 'unknown') assert.equal(ledger.markUnknown('17', '17-01', begun.token, 'writeback-timeout').ok, true);
      if (state === 'written') assert.equal(ledger.confirmWriteback('17', '17-01', begun.token, { kind: 'test' }).ok, true);
      const sessions = baseSessions();
      sessions[1].records[0] = { no: '17-01', paperKey: '17', offlineState: 'graded', offlineScore: 20 };
      const out = syncGradedResults(ledger, { raw: RAW, parentId: 'P1', sessions });
      assert.equal(out.ok, false);
      assert.equal(out.code, 'score-conflict');
      assert.deepEqual(out.conflicts, [{ questionKey: '17', no: '17-01', ledgerScore: 18, score: 20, status: state, code: 'conflicting-score' }]);
      const entry = ledger.status('17', '17-01').entry;
      assert.equal(entry.score, 18);
      assert.equal(entry.status, state);
      assert.equal(entry.attempt, 1);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
});

test('别题 paperKey、graded 缺分数、超满分都被拒绝且不入账', () => {
  const { dir, ledger } = seeded();
  try {
    const sessions = [
      child('c17', 'P1', '17', [
        { no: '17-06', paperKey: '18', offlineState: 'graded', offlineScore: 11 },
        { no: '17-07', paperKey: '17', offlineState: 'graded' },
        { no: '17-08', paperKey: '17', offlineState: 'graded', offlineScore: 99 }
      ])
    ];
    const out = syncGradedResults(ledger, { raw: RAW, parentId: 'P1', sessions });
    assert.equal(out.ok, false);
    assert.equal(out.code, 'rejected-results');
    assert.equal(out.applied, 0);
    assert.deepEqual(out.rejected.map(x => [x.no, x.code]), [
      ['17-06', 'question-mismatch'],
      ['17-07', 'missing-score'],
      ['17-08', 'score-out-of-range']
    ]);
    assert.deepEqual(ledger.pending('17').list, []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('参数校验与周测账本路径约定：父任务 sessions/<id>/weekly/ledger.json，旧单题/子会话不分配', () => {
  const { dir, ledger } = seeded();
  try {
    assert.equal(syncGradedResults(null, { raw: RAW, parentId: 'P1', sessions: [] }).code, 'ledger-required');
    assert.equal(syncGradedResults(ledger, { raw: RAW, parentId: '', sessions: [] }).code, 'parent-required');
    const off = syncGradedResults(ledger, { raw: { enabled: false, questions: [] }, parentId: 'P1', sessions: [] });
    assert.equal(off.ok, true);
    assert.equal(off.enabled, false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }

  const userDir = path.join('C:', 'fake-user');
  const sessionsDir = path.join('C:', 'fake-sessions');
  const parentPath = OfflinePaths.resolveOfflinePaths({ id: 'P1', config: { weekly: { enabled: true, questions: [] } } }, { userDir, sessionsDir });
  assert.equal(parentPath.scope, 'weekly-parent');
  assert.equal(parentPath.weeklyDir, path.join(sessionsDir, 'P1', 'weekly'));
  assert.equal(parentPath.weeklyLedgerFile, path.join(sessionsDir, 'P1', 'weekly', 'ledger.json'));
  const childPath = OfflinePaths.resolveOfflinePaths({ id: 'c1', weeklyParent: { parentId: 'P1', questionKey: '17' }, config: { weeklyParent: { parentId: 'P1', questionKey: '17' } } }, { userDir, sessionsDir });
  assert.equal(childPath.scope, 'weekly-child');
  assert.equal(childPath.weeklyLedgerFile, '');
  const legacyPath = OfflinePaths.resolveOfflinePaths({ id: 'old', config: {} }, { userDir, sessionsDir });
  assert.equal(legacyPath.scope, 'legacy');
  assert.equal(legacyPath.weeklyLedgerFile, '');
});

test('人工确认移出重影记录后，只撤下对应 pending 及其登记，writing/written 绝不能被误删', () => {
  const { dir, ledger } = seeded();
  try {
    syncGradedResults(ledger, { raw: RAW, parentId: 'P1', sessions: baseSessions() });
    assert.equal(ledger.snapshot().lanes[0].registered, 2);
    const dropped = ledger.dropPendingRecord('17', '17-02', 'record-deduped');
    assert.equal(dropped.ok, true);
    assert.equal(dropped.changed, true);
    assert.equal(dropped.status, 'dropped');
    assert.equal(ledger.status('17', '17-02').code, 'result-not-found');
    assert.equal(ledger.snapshot().lanes[0].registered, 1);
    assert.deepEqual(ledger.pending('17').list.map(x => x.no), ['17-01']);

    const writing = ledger.beginWriteback('17', '17-01');
    assert.equal(writing.ok, true);
    const denied = ledger.dropPendingRecord('17', '17-01', 'too-late');
    assert.equal(denied.ok, false);
    assert.equal(denied.code, 'not-pending');
    assert.equal(ledger.status('17', '17-01').entry.status, 'writing');
    assert.equal(ledger.snapshot().lanes[0].registered, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
