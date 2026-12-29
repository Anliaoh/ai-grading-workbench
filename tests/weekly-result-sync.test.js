'use strict';
// 周测站点回执回填子记录：只认已验证的分数、幂等、不改别人的记录。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createWeeklyLedger } = require(path.join(__dirname, '..', '02-旧软件-稳定版', 'src', 'grading', 'weekly-ledger.js'));
const { verifiedSiteProof, syncWeeklyChildRecordsFromLedger } = require(path.join(__dirname, '..', '02-旧软件-稳定版', 'src', 'grading', 'weekly-result-sync.js'));

const RAW = { enabled: true, questions: [
  { no: '19', title: '第19题', totalPapers: 4, keepTail: 1, fullScore: 12, rubric: '19标准' },
  { no: '20', title: '第20题', totalPapers: 4, keepTail: 1, fullScore: 13, rubric: '20标准' }
] };

function child(id, key, records, parentId) {
  return { id, config: { weeklyParent: { parentId: parentId || 'P1', questionKey: key, questionNo: key } }, records };
}

function seeded() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-result-sync-'));
  const file = path.join(dir, 'weekly', 'ledger.json');
  let n = 0;
  const ledger = createWeeklyLedger({ raw: RAW, file, parentId: 'P1', newToken: () => 'tok-' + (++n) });
  assert.equal(ledger.ok, true);
  assert.equal(ledger.register('19', { no: '19-01', paperKey: '19' }).ok, true);
  assert.equal(ledger.register('20', { no: '20-01', paperKey: '20' }).ok, true);
  assert.equal(ledger.applyResult('19', '19-01', { no: '19-01', score: 10 }).ok, true);
  assert.equal(ledger.applyResult('20', '20-01', { no: '20-01', score: 11 }).ok, true);
  return { dir, file, ledger };
}

test('写回回执回填：只改本父任务的 graded 周测记录为 rescored，保留分数并留下账本来源；重复运行幂等', () => {
  const { dir, ledger } = seeded();
  try {
    const t19 = ledger.beginWriteback('19', '19-01');
    assert.equal(ledger.confirmWriteback('19', '19-01', t19.token, { kind: 'weekly-site-writeback', verifiedBy: 'readback', verifiedScore: 10 }).ok, true);
    const t20 = ledger.beginWriteback('20', '20-01');
    assert.equal(ledger.confirmWriteback('20', '20-01', t20.token, { kind: 'weekly-site-writeback', verifiedBy: 'readback', verifiedScore: 11 }).ok, true);

    const r19 = { no: '19-01', paperKey: '19', offlineState: 'graded', offlineScore: 10, offlineGeneration: 2 };
    const r20 = { no: '20-01', paperKey: '20', offlineState: 'graded', offlineScore: 11 };
    const archived = child('archived', '19', [{ no: '19-01', paperKey: '19', offlineState: 'graded', offlineScore: 10 }]);
    archived.archived = true;
    const other = child('other', '19', [{ no: '19-01', paperKey: '19', offlineState: 'graded', offlineScore: 10 }], 'P2');
    const children = [child('c19', '19', [r19]), child('c20', '20', [r20]), archived, other];

    const out = syncWeeklyChildRecordsFromLedger({ ledger, children, parentId: 'P1', at: '2026-12-30T00:00:00.000Z' });
    assert.equal(out.ok, true);
    assert.equal(out.changed, 2);
    assert.deepEqual(out.changedChildren, ['c19', 'c20']);
    assert.deepEqual(out.synced.map(x => [x.childId, x.questionKey, x.no, x.score, x.proofKind]), [['c19', '19', '19-01', 10, 'weekly-site-writeback'], ['c20', '20', '20-01', 11, 'weekly-site-writeback']]);
    assert.equal(r19.offlineState, 'rescored');
    assert.equal(r19.offlineScore, 10);
    assert.equal(r19.offlineProof.kind, 'writeback');
    assert.equal(r19.weeklyResultSync.source, 'weekly-ledger');
    assert.equal(r19.weeklyResultSync.proofKind, 'weekly-site-writeback');
    assert.equal(r19.weeklyResultSync.verifiedScore, 10);
    assert.equal(r19.weeklyResultSync.syncedAt, '2026-12-30T00:00:00.000Z');
    assert.ok(Number.isFinite(Date.parse(r19.weeklyResultSync.ledgerUpdatedAt)));
    assert.equal(r20.offlineState, 'rescored');
    assert.equal(archived.records[0].offlineState, 'graded');
    assert.equal(other.records[0].offlineState, 'graded');

    const again = syncWeeklyChildRecordsFromLedger({ ledger, children, parentId: 'P1' });
    assert.equal(again.ok, true);
    assert.equal(again.changed, 0);
    assert.equal(again.alreadySynced, 2);
    assert.deepEqual(again.changedChildren, []);
    assert.equal(r19.offlineState, 'rescored');
    assert.deepEqual(r19.weeklyResultSync, { ...r19.weeklyResultSync });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('只读回读确认：unknown 经 present:true + 同分对账为 written 后也能回填，proofKind=readback', () => {
  const { dir, ledger } = seeded();
  try {
    const a = ledger.beginWriteback('19', '19-01');
    assert.equal(ledger.markUnknown('19', '19-01', a.token, '回执丢失').ok, true);
    assert.equal(ledger.reconcile('19', '19-01', { present: true, score: 10, note: 'site-row-match' }).ok, true);
    assert.equal(ledger.status('19', '19-01').entry.proof.kind, 'readback');
    const rec = { no: '19-01', paperKey: '19', offlineState: 'graded', offlineScore: 10 };
    const out = syncWeeklyChildRecordsFromLedger({ ledger, children: [child('c19', '19', [rec])], parentId: 'P1' });
    assert.equal(out.changed, 1);
    assert.equal(out.synced[0].proofKind, 'readback');
    assert.equal(rec.offlineState, 'rescored');
    assert.equal(rec.offlineProof.kind, 'writeback');
    assert.equal(rec.weeklyResultSync.proofKind, 'readback');
    assert.equal(rec.weeklyResultSync.verifiedBy, 'weekly-readback');
    assert.equal(rec.weeklyResultSync.verifiedScore, 10);
    // 20 题没写回：仍是 pending 的账本，不能把子记录误标 rescored。
    const pendingRec = { no: '20-01', paperKey: '20', offlineState: 'graded', offlineScore: 11 };
    const outPending = syncWeeklyChildRecordsFromLedger({ ledger, children: [child('c20', '20', [pendingRec])], parentId: 'P1' });
    assert.equal(outPending.changed, 0);
    assert.equal(pendingRec.offlineState, 'graded');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('分数与回执必须一致：本地分数≠账本分、回执分≠账本分都不回填，记录保持 graded 并列入 unverified', () => {
  const { dir, ledger } = seeded();
  try {
    const a = ledger.beginWriteback('19', '19-01');
    // 账本分是10，但回执验到的分数是9：这份 written 不能作为可信站点证据。
    assert.equal(ledger.confirmWriteback('19', '19-01', a.token, { kind: 'weekly-site-writeback', verifiedScore: 9 }).ok, true);
    const b = ledger.beginWriteback('20', '20-01');
    assert.equal(ledger.confirmWriteback('20', '20-01', b.token, { kind: 'weekly-site-writeback', verifiedScore: 11 }).ok, true);
    const rec19 = { no: '19-01', paperKey: '19', offlineState: 'graded', offlineScore: 10 };
    const rec20 = { no: '20-01', paperKey: '20', offlineState: 'graded', offlineScore: 10 };
    const out = syncWeeklyChildRecordsFromLedger({ ledger, children: [child('c19', '19', [rec19]), child('c20', '20', [rec20])], parentId: 'P1' });
    assert.equal(out.changed, 0);
    assert.deepEqual(out.synced, []);
    assert.equal(rec19.offlineState, 'graded');
    assert.equal(rec20.offlineState, 'graded');
    assert.equal(rec19.offlineProof, undefined);
    assert.equal(rec20.weeklyResultSync, undefined);
    assert.equal(out.skipped, 2);
    assert.deepEqual(out.unverified.map(x => [x.childId, x.code]), [['c19', 'site-proof-unverified'], ['c20', 'score-mismatch']]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('边界：缺账本拒绝；非 graded/非周测/错题/错父不碰；pending/unknown不误写；旧式 rescored 不重复计数', () => {
  const { dir, ledger } = seeded();
  try {
    assert.equal(syncWeeklyChildRecordsFromLedger({ ledger: null, children: [] }).code, 'ledger-required');
    const a = ledger.beginWriteback('19', '19-01');
    assert.equal(ledger.confirmWriteback('19', '19-01', a.token, { kind: 'weekly-site-writeback', verifiedScore: 10 }).ok, true);
    const b = ledger.beginWriteback('20', '20-01');
    assert.equal(ledger.markUnknown('20', '20-01', b.token, 'timeout').ok, true);

    const pendingRec = { no: '19-01', paperKey: '19', offlineState: 'graded', offlineScore: 10 };
    const unknownRec = { no: '20-01', paperKey: '20', offlineState: 'graded', offlineScore: 11 };
    const wrongKey = { no: '19-01', paperKey: '20', offlineState: 'graded', offlineScore: 10 };
    const legacyRescored = { no: '19-01', paperKey: '19', offlineState: 'rescored', offlineScore: 9, offlineProof: { kind: 'writeback' } };
    const collectZero = { no: '19-01', paperKey: '19', offlineState: 'rescored', offlineScore: 0, offlineProof: { kind: 'collect-zero' } };
    const flatChild = { id: 'flat', weeklyParent: { parentId: 'P1', questionKey: '19' }, records: [pendingRec] };
    const children = [
      flatChild,
      child('c20', '20', [unknownRec]),
      child('wrongKey', '19', [wrongKey]),
      child('legacy', '19', [legacyRescored, collectZero]),
      child('otherParent', '19', [pendingRec], 'P2')
    ];
    const out = syncWeeklyChildRecordsFromLedger({ ledger, children, parentId: 'P1' });
    assert.equal(out.changed, 1);
    assert.deepEqual(out.changedChildren, ['flat']);
    assert.equal(pendingRec.offlineState, 'rescored');
    assert.equal(unknownRec.offlineState, 'graded');
    assert.equal(wrongKey.offlineState, 'graded');
    assert.equal(wrongKey.weeklyResultSync, undefined);
    assert.equal(legacyRescored.weeklyResultSync, undefined);
    assert.equal(legacyRescored.offlineScore, 9);
    assert.equal(collectZero.offlineProof.kind, 'collect-zero');
    assert.equal(out.alreadySynced, 0);
    assert.ok(out.skipped >= 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('verifiedSiteProof 严格校验：只认周测写回 verifiedScore 或 readback present+score，且必须与账本同分', () => {
  assert.equal(verifiedSiteProof({ kind: 'writeback', verifiedScore: 10 }, 10), null);
  assert.equal(verifiedSiteProof({ kind: 'weekly-site-writeback', verifiedScore: 9 }, 10), null);
  assert.equal(verifiedSiteProof({ kind: 'weekly-site-writeback', verifiedScore: NaN }, 10), null);
  assert.equal(verifiedSiteProof({ kind: 'readback', present: false, score: 10 }, 10), null);
  assert.equal(verifiedSiteProof({ kind: 'readback', present: true }, 10), null);
  assert.equal(verifiedSiteProof({ kind: 'readback', present: true, score: 11 }, 10), null);
  const a = verifiedSiteProof({ kind: 'weekly-site-writeback', verifiedScore: '10', verifiedBy: 'row-readback' }, 10);
  assert.deepEqual(a, { kind: 'weekly-site-writeback', verifiedScore: 10, verifiedBy: 'row-readback' });
  const b = verifiedSiteProof({ kind: 'readback', present: true, score: 10 }, 10);
  assert.deepEqual(b, { kind: 'readback', verifiedScore: 10, verifiedBy: 'weekly-readback' });
});
