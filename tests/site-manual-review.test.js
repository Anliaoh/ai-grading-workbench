'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const manual = require('../02-旧软件-稳定版/src/site-manual-review.js');

const idA = { id: 'record-aaaa', userCode: '27001234' };
const idB = { id: 'record-bbbb', userCode: '27005678' };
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

test('提交中或不确定的老师记录锁定再次写入，仅允许只读重新看原卷', () => {
  for (const status of [manual.SUBMITTING, manual.UNCERTAIN]) {
    const s = blank();
    const put = manual.putRecord(s, { identity: idA, score: 1, maxScore: 12, status });
    assert.equal(put.ok, true);
    assert.equal(manual.authorize(s, s.records, rows, idA).code, 'manual-review-locked');
    assert.equal(manual.authorize(s, s.records, rows, idA, { forEvidence: true }).ok, true);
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
  assert.equal(manual.syncExternalReadCount(s), 4);
  assert.equal(manual.syncExternalReadCount(s), 4);
  // 更正同一学生分数不是新增一份，不能再次加外部已阅。
  manual.putRecord(s, { identity: idA, score: 0.5, maxScore: 12, status: manual.VERIFIED });
  assert.equal(manual.syncExternalReadCount(s), 4);
  manual.putRecord(s, { identity: idB, score: 0, maxScore: 12, status: manual.VERIFIED });
  assert.equal(manual.syncExternalReadCount(s), 5);
  assert.equal(manual.verifiedCount(s), 2);
  assert.equal(s.config.siteExternalRead, 5);
});
