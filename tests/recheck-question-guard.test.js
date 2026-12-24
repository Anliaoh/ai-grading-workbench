const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..', '02-旧软件-稳定版');
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
const app = fs.readFileSync(path.join(root, 'src', 'app.js'), 'utf8');
const adapter = fs.readFileSync(path.join(root, 'src', 'site-adapters', 'zhixue.js'), 'utf8');

test('智学网回评盘点、定位、确认和正式提交都必须带任务题号守卫', () => {
  assert.match(adapter, /if \(!want\) return \{ ok: false, code: 'question-unreadable'/);
  for (const op of ['reviewInventory', 'reviewSelect', 'reviewConfirm', 'submitScore']) {
    const start = adapter.indexOf(`if (op === '${op}') {`);
    assert.ok(start > 0, op);
    const chunk = adapter.slice(start, start + 2500);
    assert.match(chunk, /expectedQuestionNo/);
    assert.ok(chunk.includes('questionGuard(expectedQuestionNo)'), `${op} 需调用题号守卫`);
  }
  assert.match(adapter, /code: 'question-mismatch'/);
  assert.match(adapter, /if \(expectedQuestionNo && currentQuestionNo\(\) !== expectedQuestionNo\)/);
});

test('主进程每个智学回评调用都传任务题号，提交也经同一包装', () => {
  const calls = [...main.matchAll(/siteAdapterEval\('(reviewSelect|reviewConfirm|reviewInventory)'[\s\S]{0,300}?\)/g)];
  assert.ok(calls.length >= 6);
  for (const c of calls) assert.match(c[0], /expectedQuestionNo/, `${c[1]} 调用缺题号`);
  assert.match(main, /function expectedQuestionNoOf\(session\)[\s\S]{0,260}selectedTaskNo/);
  assert.match(main, /siteAdapterEval\('submitScore', sitePayload, 30000\)[\s\S]{0,80}/);
  assert.ok(main.indexOf("const sitePayload = Object.assign") < main.indexOf("siteAdapterEval('submitScore', sitePayload"));
});

test('AI 复核只报点变更，不再把点分四舍五入后直接覆盖总分', () => {
  assert.match(app, /function buildRecheckPrompt[\s\S]{0,1600}point/);
  assert.match(app, /function parseRecheckAnswer[\s\S]{0,1600}point/);
  assert.doesNotMatch(app, /function parseRecheckAnswer[\s\S]{0,1600}roundStep\(/);
  assert.match(app, /sessionRecheckApply\([\s\S]{0,160}point:/);
  const start = main.indexOf('function buildRecheckInstruction');
  const block = main.slice(start, start + 5200);
  assert.match(block, /"point":\{"id"/);
  assert.match(block, /新总分必须严格等于修改后全部点 got 的总和/);
});
