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

test('同类卷代理已覆盖的卷不再混入本地粗分卡', () => {
  const start = main.indexOf('function mergedClassifySections');
  const end = main.indexOf('function sameAnswerNos', start);
  assert.ok(start > 0 && end > start);
  const body = main.slice(start, end);
  assert.match(body, /uncoveredForLocal = \(ungraded \|\| \[\]\)\.filter\(r => r && !agentNos\.has/);
  assert.match(body, /const local = uncoveredForLocal\.length \? \(classifySections\(uncoveredForLocal\)/);
  assert.doesNotMatch(body, /covered \* 2 >= nos\.length/);
});

test('同类卷覆盖统计使用完整成员，不把展示用120条截断当覆盖范围', () => {
  const start = main.indexOf('function classifyAgentSections');
  const end = main.indexOf('function offlineHandoffFile', start);
  const body = main.slice(start, end);
  assert.match(body, /_allNos: new Set\(\)/);
  assert.match(body, /g\._allNos\.add\(String\(no\)\)/);
  assert.match(body, /Object\.defineProperty\(card, '_allNos'/);
  const merge = main.slice(main.indexOf('function mergedClassifySections'), main.indexOf('function sameAnswerNos'));
  assert.match(merge, /g\._allNos \|\| g\.nos/);
});

test('评分与红框结果必须绑定同一图片内容，防止相邻卷结论错配', () => {
  assert.match(main, /function resultImageBindingError\(x\)/);
  assert.match(main, /return 'result-image-binding-mismatch'/);
  assert.match(main, /if \(resultImageBindingError\(x\)\) return 0;/);
  assert.match(main, /if \(boxBindingError\) continue;/);
  assert.match(main, /imageSha256: String\(row\.image \|\| ''\) \? offlineImageDigest/);
  assert.match(main, /软件会按图片内容 SHA-256 拒绝任何不匹配的结果/);
});
