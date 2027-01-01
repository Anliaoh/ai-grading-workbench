const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..', '02-旧软件-稳定版');
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
const app = fs.readFileSync(path.join(root, 'src', 'app.js'), 'utf8');

test('辅助判分先展示、不把网站占位分当成真分', () => {
  assert.match(main, /function publishOfflineScorePreview\(s\)/);
  assert.match(main, /Number\(r\.aiScore\) !== shown\) r\.aiScore = shown/);
  assert.match(main, /if \(!r\.offlineState \|\| r\.offlineState === OFFLINE_UNDECIDED\) continue;/);
  assert.match(main, /r\.aiScore = score;.*本地|r\.aiScore = score;/);
});

test('标注稿写回与教师新分不混用', () => {
  assert.match(main, /r\.offlineState === OFFLINE_GRADED/);
  assert.match(main, /r\.annotations = boxes/);
  const start = main.indexOf('function offlineAnnotationWorkComplete');
  const end = main.indexOf('function auditPool', start);
  assert.ok(start > 0 && end > start);
  assert.match(main.slice(start, end), /localFinalScoreOf\(r\) === 0/);
  assert.match(main.slice(start, end), /boxesNeedRedraw/);
});

test('教师身份不能由待教师占位文字触发', () => {
  assert.match(main, /const teacherDecided = rec\.offlineResolvedBy === '教师';/);
});

test('同类卷进度按任务清单与可用结果计数，不按刷新时间戳清零', () => {
  const start = main.indexOf('function writeOfflineClassifyTasks');
  const end = main.indexOf('function classifyAgentGroupFor', start);
  assert.ok(start > 0 && end > start);
  const write = main.slice(start, end);
  assert.match(write, /sameItems/);
  assert.match(write, /if \(!sameItems\) writeJson\(offlineClassifyTasksFile/);
  const cov = main.slice(main.indexOf('function classifyCoverageOf'), end);
  assert.match(cov, /offlineClassifyTasksFile/);
  assert.match(cov, /const covered = \[\.\.\.wantedNos\]\.filter/);
  assert.doesNotMatch(cov, /tasksAt/);
});

test('软件的红框辅助进度把明确返回的零分空结果算完成', () => {
  assert.match(app, /Number\(r\.offlineScore\) === 0\s*&& String\(r\.offlineAnnotationSource \|\| ''\) === '标注子代理'/);
  assert.match(app, /offlineAnnotationSource \|\| ''\) === '标注子代理'/);
});

test('同类卷只接收判分代理交付，不再由软件按分数本地兜底', () => {
  const start = main.indexOf('function mergedClassifySections');
  const end = main.indexOf('function sameAnswerNos', start);
  assert.ok(start > 0 && end > start);
  const body = main.slice(start, end);
  assert.match(body, /return classifyAgentSections\(s, ungraded\) \|\| \[\]/);
  assert.doesNotMatch(body, /classifySections\(/);
  const agentStart = main.indexOf('function classifyAgentSections');
  const agentEnd = main.indexOf('function offlineHandoffFile', agentStart);
  const agentBody = main.slice(agentStart, agentEnd);
  assert.doesNotMatch(agentBody, /deriveScoreClassifyRows\(s, ungraded\)/);
  assert.doesNotMatch(agentBody, /if \(!tasksAt\) return \[\]/);
});

test('同类卷覆盖统计使用完整成员，不把展示用120条截断当覆盖范围', () => {
  const start = main.indexOf('function classifyAgentSections');
  const end = main.indexOf('function offlineHandoffFile', start);
  const body = main.slice(start, end);
  assert.match(body, /_allNos: new Set\(\)/);
  assert.match(body, /g\._allNos\.add\(String\(no\)\)/);
  assert.match(body, /Object\.defineProperty\(card, '_allNos'/);
  const payload = main.slice(main.indexOf('function classifyPayloadFromSections'), main.indexOf('function classificationSnapshotFor'));
  assert.match(payload, /g\._allNos \|\| g\.nos/);
});

test('评分路判完自己交同类分组，软件单列难卷和尾卷', () => {
  const start = main.indexOf('function buildStaticGradeInstruction');
  const end = main.indexOf('function buildOfflineGradeInstruction', start);
  assert.ok(start > 0);
  const prompt = main.slice(start, end > start ? end : start + 20000);
  assert.match(prompt, /判完后的必做步骤｜同类卷由评分路直接分类给软件/);
  assert.match(prompt, /part \+ '\/classify\.jsonl/);
  assert.match(prompt, /bucket":"point"/);
  assert.match(prompt, /bucket":"hard"/);
  assert.match(prompt, /bucket":"tail"/);
  assert.match(prompt, /明确标明是二评/);
  const agent = main.slice(main.indexOf('function classifyAgentSections'), main.indexOf('function offlineHandoffFile'));
  assert.match(main, /function classifyWasSecondReviewed/);
  assert.match(main, /function classifyIsTailRecord/);
  assert.match(agent, /if \(classifySpecialBucket\(rec\)\) continue/);
  assert.match(agent, /const hardSec = specialSec\('hard', '难卷'/);
  assert.match(agent, /const tailSec = specialSec\('tail', '尾卷'/);
  assert.match(agent, /return \[hardSec, tailSec\]\.filter\(Boolean\)\.concat\(out\)/);
  assert.doesNotMatch(main, /另外派 1 路红框标注 \+ 1 路分类/);
});

test('评分与红框结果必须绑定同一图片内容，防止相邻卷结论错配', () => {
  assert.match(main, /function resultImageBindingError\(x\)/);
  assert.match(main, /return 'result-image-binding-mismatch'/);
  assert.match(main, /if \(resultImageBindingError\(x\)\) return 0;/);
  assert.match(main, /if \(boxBindingError\) continue;/);
  assert.match(main, /imageSha256: String\(row\.image \|\| ''\) \? offlineImageDigest/);
  assert.match(main, /软件会按图片内容 SHA-256 拒绝任何不匹配的结果/);
});

test('真二评的复核代理直接交普通点组，软件按批次时间与卷号接收', () => {
  const start = main.indexOf('function buildRecheckInstruction');
  const end = main.indexOf('function buildRecheckWakeInstruction', start);
  assert.ok(start > 0 && end > start);
  const prompt = main.slice(start, end);
  assert.match(prompt, /同类卷分类｜本批明确是二评，必须由你直接交给软件/);
  assert.match(prompt, /classify\.jsonl/);
  assert.match(prompt, /"kind":"classify"/);
  assert.match(prompt, /不要读取\/拉入旧批次或历史卷来凑组/);
  const rowsStart = main.indexOf('function offlineClassifyGroupRows');
  const rowsEnd = main.indexOf('function classifyWasSecondReviewed', rowsStart);
  const reader = main.slice(rowsStart, rowsEnd);
  assert.match(reader, /!batch \|\| !batch\.second \|\| !batchAt/);
  assert.match(reader, /String\(x\.createdAt \|\| ''\) !== batchAt/);
  assert.match(reader, /nos\.some\(n => !allowed\.has\(n\)\)/);
  assert.match(reader, /source: 'grading-agent-recheck'/);
});
