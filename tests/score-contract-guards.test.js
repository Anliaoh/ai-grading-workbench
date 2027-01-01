'use strict';
// 纯分数契约之外，实际入账/回写入口也必须经过同一套口径。
// Electron 主进程不能在普通 node:test 中直接启动；这里检查真实源码的关键顺序，
// 并把真实的主进程拒绝函数放进隔离上下文驱动状态机，验证旧 graded 被撤销待回写资格。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..', '02-旧软件-稳定版');
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
const contract = require(path.join(root, 'src', 'grade-score-contract.js'));
const GradingMachine = require(path.join(root, 'src', 'grading', 'machine.js'));

test('旧 graded 折算分经真实拒绝函数撤销待回写资格并留审计', () => {
  const start = main.indexOf('function rejectNonContractScore(r, x, verdict, max, stage) {');
  const end = main.indexOf('\n// 结果归属硬绑定', start);
  assert.ok(start > 0 && end > start);
  const audits = [];
  const context = {
    GradingMachine, OFFLINE_GRADED: 'graded', OFFLINE_UNDECIDED: 'undecided',
    normPoints: points => Array.isArray(points) ? points.map(p => ({ ...p })) : [],
    path: { join: (...parts) => parts.join('/') },
    offlinePaths: () => ({ root: 'offline' }),
    OFFLINE_ROOT: 'offline', appendJsonl: (file, line) => audits.push({ file, line })
  };
  context.rejectNonContractScore = vm.runInNewContext('(' + main.slice(start, end) + ')', context);
  const rec = {
    no: 'legacy', offlineState: 'graded', offlineGeneration: 4, offlineScore: 0.5,
    offlineProof: { kind: 'writeback', at: '2026-12-23T10:00:00Z', generation: 4 },
    offlineRescoredAt: '2026-12-23T10:00:00Z', offlineRawPoints: [{ max: 2, got: 2 }],
    source: 'AI离线', offlineResolvedBy: '一评'
  };
  const verdict = contract.validateScoringResult({ score: rec.offlineScore, points: rec.offlineRawPoints }, { maxScore: 12, scoreStep: 0.5 });
  assert.equal(verdict.ok, false);
  assert.equal(context.rejectNonContractScore(rec, { score: rec.offlineScore, points: rec.offlineRawPoints }, verdict, 12, 'rescore-plan'), 1);
  assert.equal(rec.offlineState, 'undecided');
  assert.equal(rec.offlineScore, null);
  assert.equal(rec.score, null);
  assert.equal(rec.offlineGeneration, 5);
  assert.equal(rec.offlineProof, undefined);
  assert.equal(rec.offlineRescoredAt, undefined);
  assert.equal(rec.pendingReview, true);
  assert.equal(rec.hard, true);
  assert.equal(rec.source, '待教师批改');
  assert.equal(rec.gradeContractError.code, verdict.code);
  assert.equal(rec.gradeContractError.rejectedScore, 0.5);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].line.stage, 'rescore-plan');
  assert.equal(audits[0].line.code, verdict.code);
});

test('rescore-plan 在选出 gradable 前先清理旧折算 graded，教师和尾卷不误伤', () => {
  const block = main.slice(main.indexOf("ipcMain.handle('offline-rescore-plan'"), main.indexOf("ipcMain.handle('session-offline-score'"));
  assert.ok(block.indexOf('validateRecordScoreContract(r, cfg)') > 0);
  assert.ok(block.indexOf('rejectNonContractScore(') < block.indexOf('const graded = offlineRecs(s).filter'));
  assert.match(block, /isTrustedTeacherScore\(r\)/);
  assert.match(block, /r\.tailDirect \|\| r\.tailPred \|\| r\.tailConfirm/);
  assert.match(block, /if \(contractRejected\.length\) saveSession\(s\)/);
  assert.match(block, /contractRejectedCount: contractRejected\.length/);
});

test('回写 IPC 在定位/提交前核对本地记录与入账口径，教师定分不套用 AI 点分契约', () => {
  const begin = main.indexOf('async function zhixueReviewRescore(payload, runtime) {');
  const end = main.indexOf("ipcMain.handle('site-zhixue-review'", begin);
  const handler = main.slice(begin, end);
  const check = handler.indexOf('validateRecordScoreContract(rec, session.config || {})');
  const bound = handler.indexOf('SiteReviewIdentity.identityOf(rec && rec.siteIdentity)');
  const submit = handler.indexOf('const submitted = await submitScoreToSite({ score, review: true, identity: bound })');
  assert.ok(check > 0 && check < bound && bound < submit);
  assert.ok(handler.indexOf('score-record-mismatch') > 0);
  assert.match(handler, /if \(!isTrustedTeacherScore\(rec\)\) \{[\s\S]{0,480}validateRecordScoreContract/);
  assert.match(handler, /rejectNonContractScore\(rec,[\s\S]{0,180}saveSession\(session\)/);
  assert.match(handler, /code: 'score-contract-invalid'/);
});

test('同路改分、reason 与兼容迁移的旁路均已封闭', () => {
  const begin = main.indexOf('if (sameLane) {', main.indexOf('function applyOfflineResult('));
  const lane = main.slice(begin, main.indexOf('const conflict =', begin));
  const check = lane.indexOf('GradeScoreContract.validateScoringResult({ score: inc');
  const mutate = lane.indexOf("GradingMachine.apply(first, { type: 'ai-scored'", check);
  assert.ok(check > 0 && mutate > check);
  assert.match(lane, /if \(!laneContract\.ok\) \{[\s\S]{0,260}rejectNonContractScore\(first,[\s\S]{0,120}return 1;[\s\S]{0,40}\}/);
  assert.match(lane, /first\.offlineRawPoints = normPoints\(x\.points\)/);

  const reasonStart = main.indexOf("if (x && String(x.kind || '') === 'reason') {");
  const reason = main.slice(reasonStart, main.indexOf('// 先到先得', reasonStart));
  assert.match(reason, /x\.score !== undefined && x\.score !== null/);
  assert.match(reason, /code: 'reason-with-score'/);
  assert.ok(reason.indexOf("code: 'reason-with-score'") < reason.indexOf('const hasRecordedScore'));
  assert.match(reason, /if \(reasonContract\.ok\) pts = normPoints\(x\.points\);\s*else \{/);
  assert.ok(reason.indexOf('if (x && x.points !== undefined && x.points !== null)') < reason.indexOf('if (pts.length && JSON.stringify(pts)'));
});
