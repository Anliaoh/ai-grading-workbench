'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const manual = require('../02-旧软件-稳定版/src/site-manual-review.js');

const idA = { id: 'record-aaaa', userCode: '27001234' };
const idB = { id: 'record-bbbb', userCode: '27005678' };
const idC = { id: 'record-cccc', userCode: '27009012' };
const rows = [
  { id: idA.id, userCode: idA.userCode, rowNo: 1, totalScore: 1 },
  { id: idB.id, userCode: idB.userCode, rowNo: 2, totalScore: 0.5 }
];
const blank = () => ({ records: [{ no: 'local-1', offlineState: 'rescored', score: 0.5 }], config: {} });

test('老师给分只接受有效范围内的数字且必须符合题目步长', () => {
  assert.deepEqual(manual.normalizeScore(0, 12, 0.5), { ok: true, score: 0 });
  assert.deepEqual(manual.normalizeScore('11.5', 12, 0.5), { ok: true, score: 11.5 });
  assert.equal(manual.normalizeScore('', 12, 0.5).code, 'manual-score-missing');
  assert.equal(manual.normalizeScore('abc', 12, 0.5).code, 'manual-score-invalid');
  assert.equal(manual.normalizeScore(-0.5, 12, 0.5).code, 'manual-score-range');
  assert.equal(manual.normalizeScore(12.5, 12, 0.5).code, 'manual-score-range');
  assert.equal(manual.normalizeScore(0.3, 12, 0.5).code, 'manual-score-step');
  assert.equal(manual.normalizeScore(1, 0, 0.5).code, 'manual-max-invalid');
  assert.equal(manual.normalizeScore(1, null, 0.5).code, 'manual-max-invalid');
  assert.equal(manual.normalizeScore(Infinity, 12, 0.5).ok, false);
});

test('只有当前网站里唯一且未绑定本机记录的旧行可以进入老师给分', () => {
  const s = blank();
  assert.equal(manual.authorize(s, s.records, rows, idA).ok, true);
  assert.equal(manual.authorize(s, s.records, rows, { id: idA.id, userCode: 'wrong' }).code, 'manual-target-not-found');
  assert.equal(manual.authorize(s, s.records, rows.concat([{ ...rows[0] }]), idA).code, 'manual-target-not-found');
  const bound = s.records.concat([{ no: 'bound', siteIdentity: { ...idA } }]);
  assert.equal(manual.authorize(s, bound, rows, idA).code, 'manual-target-owned');
  // 即使老师已经给过另一行分数，也不能借此认领本地 AI 记录已绑定的学生。
  assert.equal(manual.authorize(s, bound, rows, idB).ok, true);
  assert.equal(manual.authorize(s, s.records, rows, {}).code, 'manual-identity-unbound');
});

test('提交中或不确定的老师记录禁止自动重试，但老师看原卷后可显式核对恢复', () => {
  for (const status of [manual.SUBMITTING, manual.UNCERTAIN]) {
    const s = blank();
    const put = manual.putRecord(s, { identity: idA, score: 1, maxScore: 12, status });
    assert.equal(put.ok, true);
    assert.equal(manual.authorize(s, s.records, rows, idA).code, 'manual-review-locked');
    assert.equal(manual.authorize(s, s.records, rows, idA, { forEvidence: true }).ok, true);
    assert.equal(manual.authorize(s, s.records, rows, idA, { recoverLocked: true }).ok, true);
  }
  const s = blank();
  manual.putRecord(s, { identity: idA, score: 1, maxScore: 12, status: manual.VERIFIED });
  const again = manual.authorize(s, s.records, rows, idA);
  assert.equal(again.ok, true);
  assert.equal(again.existing.status, manual.VERIFIED);
  assert.equal(manual.authorize(s, s.records, rows, idA, {}).ok, true);
});

test('老师记录独立按稳定身份保存，可更正分数且不改本地 AI 记录', () => {
  const s = blank();
  const before = JSON.stringify(s.records);
  manual.putRecord(s, { identity: idA, score: 1, maxScore: 12, status: manual.SUBMITTING, at: 't1' });
  manual.putRecord(s, { identity: idA, score: 1, maxScore: 12, status: manual.VERIFIED, verifiedAt: 't2', verifiedScore: 1, verifiedBy: 'reread' });
  assert.equal(s.siteManualReviews.length, 1);
  assert.equal(manual.find(s, idA).status, manual.VERIFIED);
  assert.equal(manual.find(s, idA).verifiedScore, 1);
  manual.putRecord(s, { identity: idA, score: 0, maxScore: 12, status: manual.VERIFIED, verifiedAt: 't3', verifiedScore: 0, verifiedBy: 'reread' });
  assert.equal(s.siteManualReviews.length, 1);
  assert.equal(manual.find(s, idA).score, 0);
  assert.equal(manual.find(s, idA).verifiedScore, 0);
  assert.equal(JSON.stringify(s.records), before);
  assert.equal(manual.normalizeRecord({ identity: idA, score: 1, maxScore: 12, status: 'unknown' }), null);
});

test('只有 verified 老师记录计入外部已阅，保留旧基线并只增加新增的差额', () => {
  const s = blank();
  s.config.siteExternalRead = 3; // 历史外部基线，不属于本通道
  manual.putRecord(s, { identity: idA, score: 1, maxScore: 12, status: manual.SUBMITTING });
  assert.equal(manual.syncExternalReadCount(s), 3);
  manual.putRecord(s, { identity: idA, score: 0.5, maxScore: 12, status: manual.UNCERTAIN });
  assert.equal(manual.syncExternalReadCount(s), 3);
  manual.putRecord(s, { identity: idA, score: 1, maxScore: 12, status: manual.VERIFIED });
  manual.putRecord(s, { identity: idA, score: 1, maxScore: 12, status: manual.VERIFIED, externalCounted: true });
  assert.equal(manual.syncExternalReadCount(s), 4);
  assert.equal(manual.syncExternalReadCount(s), 4);
  // 更正同一学生分数不是新增一份，不能再次加外部已阅。
  manual.putRecord(s, { identity: idA, score: 0.5, maxScore: 12, status: manual.VERIFIED });
  assert.equal(manual.syncExternalReadCount(s), 4);
  // 已核对入账的A若正在更正、结果待确认，不得抹掉已入账身份或让新增的B漏计。
  manual.putRecord(s, { identity: idB, score: 0, maxScore: 12, status: manual.SUBMITTING });
  assert.equal(manual.syncExternalReadCount(s), 4);
  manual.putRecord(s, { identity: idB, score: 0, maxScore: 12, status: manual.VERIFIED, externalCounted: true });
  assert.equal(manual.syncExternalReadCount(s), 5);
  assert.equal(manual.verifiedCount(s), 2);
  assert.equal(s.config.siteExternalRead, 5);
});

test('老师给分与持久化沿用任务步长，不把其他合法步长静默当成0.5分制', () => {
  const s = blank();
  const a = manual.putRecord(s, { identity: idA, score: 0.3, maxScore: 12, scoreStep: 0.1, status: manual.VERIFIED, externalCounted: true });
  assert.equal(a.ok, true);
  assert.equal(a.record.score, 0.3);
  assert.equal(a.record.scoreStep, 0.1);
  const b = manual.putRecord(s, { identity: idB, score: 0.25, maxScore: 1, scoreStep: 0.25, status: manual.SUBMITTING });
  assert.equal(b.ok, true);
  assert.equal(manual.find(s, idB).score, 0.25);
  assert.equal(manual.records(s).length, 2);
  assert.equal(manual.normalizeRecord({ identity: idA, score: 0.3, maxScore: 12, scoreStep: 0.1, status: 'verified' }).scoreStep, 0.1);
  assert.equal(manual.normalizeRecord({ identity: idA, score: 0.3, maxScore: 12, scoreStep: 0.25, status: 'verified' }), null);
  assert.equal(manual.normalizeRecord({ identity: idA, score: 0.5, status: 'verified' }), null);
});

test('已入账身份集合保留历史外部基线，并防止更正待确认与新行并发时重复或漏计', () => {
  const s = blank();
  s.config.siteExternalRead = 3;
  manual.putRecord(s, { identity: idA, score: 1, maxScore: 12, status: manual.VERIFIED, externalCounted: true });
  assert.equal(manual.syncExternalReadCount(s), 4);
  // A已成功过，后来更正在提交中：仍保留其已入账身份。
  manual.putRecord(s, { identity: idA, score: 0.5, maxScore: 12, status: manual.SUBMITTING, externalCounted: true });
  assert.equal(manual.syncExternalReadCount(s), 4);
  // 此时B也首次成功，必须新增一份。
  manual.putRecord(s, { identity: idB, score: 0.5, maxScore: 12, status: manual.VERIFIED, externalCounted: true });
  assert.equal(manual.syncExternalReadCount(s), 5);
  assert.equal(manual.syncExternalReadCount(s), 5);
  // 同一身份再次核对/重新入账都不重复加。
  manual.putRecord(s, { identity: idA, score: 0.5, maxScore: 12, status: manual.VERIFIED, externalCounted: true });
  assert.equal(manual.syncExternalReadCount(s), 5);
});

test('旧版已入账标量升级为身份集合时不重复增加外部已读数', () => {
  const s = blank();
  s.config.siteExternalRead = 4;
  s.config.siteManualExternalApplied = 1;
  s.siteManualReviews = [
    { identity: idA, score: 1, maxScore: 12, status: 'verified', verifiedAt: '2026-12-23T00:00:00.000Z' }
  ];
  assert.equal(manual.syncExternalReadCount(s), 4);
  assert.deepEqual(s.config.siteManualExternalAppliedKeys, [manual.rowKey(idA)]);
  assert.equal(manual.find(s, idA).externalCounted, true);
  // 老师同分确认或更正成功，都只是在确认旧身份，不能再加。
  manual.putRecord(s, { identity: idA, score: 0.5, maxScore: 12, status: manual.SUBMITTING, externalCounted: true });
  assert.equal(manual.syncExternalReadCount(s), 4);
  manual.putRecord(s, { identity: idA, score: 0.5, maxScore: 12, status: manual.VERIFIED, externalCounted: true });
  assert.equal(manual.syncExternalReadCount(s), 4);
  // 升级后真正新增的一条才计入。
  manual.putRecord(s, { identity: idB, score: 0.5, maxScore: 12, status: manual.VERIFIED, externalCounted: true });
  assert.equal(manual.syncExternalReadCount(s), 5);
});

test('旧版标量覆盖的已有但待确认身份在升级时被识别，不因恢复成功重复加', () => {
  const s = blank();
  s.config.siteExternalRead = 6;
  s.config.siteManualExternalApplied = 2;
  s.siteManualReviews = [
    { identity: idA, score: 0.5, maxScore: 12, status: 'submitting' },
    { identity: idB, score: 1, maxScore: 12, status: 'verified', verifiedAt: '2026-12-23T00:00:00.000Z' }
  ];
  assert.equal(manual.syncExternalReadCount(s), 6);
  assert.equal(manual.find(s, idA).externalCounted, true);
  assert.equal(manual.find(s, idB).externalCounted, true);
  manual.putRecord(s, { identity: idA, score: 0.5, maxScore: 12, status: manual.VERIFIED, externalCounted: true });
  assert.equal(manual.syncExternalReadCount(s), 6);
});

test('升级后首次操作直接确认新身份，迁移同一次调用仍计入新增一份', () => {
  const s = blank();
  s.config.siteExternalRead = 4;
  s.config.siteManualExternalApplied = 1;
  s.siteManualReviews = [
    { identity: idA, score: 1, maxScore: 12, status: 'verified' }
  ];
  // 老师还没重新确认A，先去核对了真正新增的B；生产路径只在这里调用一次sync。
  manual.putRecord(s, { identity: idB, score: 0.5, maxScore: 12, status: manual.VERIFIED, externalCounted: true });
  assert.equal(manual.syncExternalReadCount(s), 5);
  assert.deepEqual(s.config.siteManualExternalAppliedKeys.sort(), [manual.rowKey(idA), manual.rowKey(idB)].sort());
  assert.equal(manual.syncExternalReadCount(s), 5);
});

test('旧标量含旧待确认身份且首次直接新增成功：新标记不占旧额度、只新增一份', () => {
  const s = blank();
  s.config.siteExternalRead = 6;
  s.config.siteManualExternalApplied = 2;
  s.siteManualReviews = [
    { identity: idA, score: 0.5, maxScore: 12, status: 'submitting' },
    { identity: idB, score: 1, maxScore: 12, status: 'verified' },
    { identity: idC, score: 0.5, maxScore: 12, status: manual.VERIFIED, externalCounted: true }
  ];
  assert.equal(manual.syncExternalReadCount(s), 7);
  const keys = s.config.siteManualExternalAppliedKeys.slice().sort();
  assert.deepEqual(keys, [manual.rowKey(idA), manual.rowKey(idB), manual.rowKey(idC)].sort());
  assert.equal(manual.find(s, idA).externalCounted, true);
  assert.equal(manual.find(s, idB).externalCounted, true);
  assert.equal(manual.find(s, idC).externalCounted, true);
  assert.equal(manual.syncExternalReadCount(s), 7);
});
