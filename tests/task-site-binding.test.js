const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '02-旧软件-稳定版');
const TaskSelection = require(path.join(root, 'src', 'task-selection.js'));

test('single assignment is the source of truth for the selected Zhixue question', () => {
  const cfg = TaskSelection.normalizeConfig({
    selectedTaskNo: '17',
    assignment: [{ no: ' 19 ', title: '', fullScore: null }]
  });
  assert.equal(cfg.selectedTaskNo, '19');
  assert.equal(TaskSelection.canonicalSelectedTaskNo({ selectedTaskNo: '17', assignment: [{ no: '19' }] }), '19');
});

test('multi-question weekly assignment keeps its explicit selectedTaskNo', () => {
  const cfg = TaskSelection.normalizeConfig({
    selectedTaskNo: '18',
    assignment: [{ no: '17' }, { no: '18' }, { no: '19' }, { no: '20' }, { no: '21' }]
  });
  assert.equal(cfg.selectedTaskNo, '18');
});

test('auto-login default page cannot overwrite a different chosen question', () => {
  const cfg = { selectedTaskNo: '17', assignment: [{ no: '19', fullScore: null }] };
  assert.equal(TaskSelection.shouldPreserveChosenQuestion(cfg, [{ no: '17', fullScore: 10 }, { no: '19', fullScore: null }]), true);
  assert.equal(TaskSelection.shouldPreserveChosenQuestion(cfg, [{ no: '19', fullScore: 10 }]), false);
});

test('adapter status is authoritative only for a real paper/task page with positive total', () => {
  const isAuthoritative = TaskSelection.adapterStatusIsAuthoritative;
  assert.equal(isAuthoritative({ ok: true, ready: true, taskList: false, totalPapers: 79 }), true);
  assert.equal(isAuthoritative({ ok: true, taskList: true, totalPapers: 79 }), true);
  assert.equal(isAuthoritative({ ok: true, taskList: false, ready: false, totalPapers: 0 }), false);
  assert.equal(isAuthoritative({ ok: true, loginPage: true, taskList: true, totalPapers: 79 }), false);
});

test('history switching rebinds the controlled window and site sync accepts adapter pages', () => {
  const app = fs.readFileSync(path.join(root, 'src', 'app.js'), 'utf8');
  const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  const history = app.slice(app.indexOf('async function openHistorySession'), app.indexOf('async function restartSecondReview'));
  assert.match(history, /await workspaceOpenSite\('continue'\)/);
  assert.match(app, /TaskSelection\.adapterStatusIsAuthoritative\(r\)/);
  // 多题读取前先保存当前页原始 items；保留老师已选题的判断必须用这份快照。
  assert.match(app, /TaskSelection\.shouldPreserveChosenQuestion\(cfg, (?:found\.items|originalSiteItems)\)/);
  assert.match(main, /siteAdapterEval\('ensureQuestion', \{ expectedQuestionNo: wantedNo \}/);
  assert.match(main, /return \{ \.\.\.r, ok: true, source: 'adapter' \}/);
});
