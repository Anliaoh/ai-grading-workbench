const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const zhixue = require('../02-旧软件-稳定版/src/site-adapters/zhixue.js');
const Weekly = require('../02-旧软件-稳定版/src/grading/weekly-mode.js');

const ROOT = path.resolve(__dirname, '..', '02-旧软件-稳定版');
const app = fs.readFileSync(path.join(ROOT, 'src', 'app.js'), 'utf8');
const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
const preload = fs.readFileSync(path.join(ROOT, 'preload.js'), 'utf8');

// 仿真智学网多题阅卷页：只有当前题的分值输入框在 DOM 里；题号下拉可切题。
function fakeZhixuePage(initialNo = '17', scoreMap = { 17: 12, 18: 11, 19: 12, 20: 13, 21: 12 }, opts = {}) {
  let current = String(initialNo);
  const clicked = [];
  const completed = !!opts.completed;
  const node = (extra = {}) => ({
    style: { display: 'block', visibility: 'visible' },
    getBoundingClientRect() { return { width: 100, height: 20 }; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    getAttribute() { return null; },
    ...extra,
  });
  const topicLabel = node();
  Object.defineProperty(topicLabel, 'textContent', { get: () => `第${current}题` });
  const topicList = node({ id: 'topicList' });
  const anchors = Object.keys(scoreMap).map(no => node({
    textContent: no,
    innerText: no,
    click() { clicked.push(no); current = no; },
  }));
  function inputFor(no) {
    const full = scoreMap[no];
    const el = node({ id: `txt_marking_${no}`, className: 'scores fl topictxt_input' });
    el.getAttribute = name => name === 'placeholder' ? (full == null ? '满分' : `满分${full}`) : name === 'score' ? String(full == null ? '' : full) : null;
    return el;
  }
  // 整题批完后，真站没有 txt_marking_题号 的分题输入框，只剩 txt_marking_all 汇总框。
  // 用无有效 score 的汇总框复现：旧实现 Number(null)=0，把 0 当成了每题满分。
  const totalInput = node({ id: 'txt_marking_all', className: 'scores fl', value: '' });
  const doc = {
    title: '智学网-考试阅卷',
    body: { textContent: '初评已阅量/任务量：0/85' },
    querySelector(sel) {
      if (sel === '#currentTopicIndex') return topicLabel;
      if (sel === '#topicList') return topicList;
      if (/^#txt_marking_\d+$/.test(sel)) return !completed && sel === `#txt_marking_${current}` && Object.prototype.hasOwnProperty.call(scoreMap, current) ? inputFor(current) : null;
      if (sel === 'input[id^="txt_marking_"]') return completed ? totalInput : (Object.prototype.hasOwnProperty.call(scoreMap, current) ? inputFor(current) : null);
      if (sel === 'input.scores[type="text"]') return completed ? totalInput : (Object.prototype.hasOwnProperty.call(scoreMap, current) ? inputFor(current) : null);
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '#topicList a') return anchors;
      if (sel === 'input.scores[type="text"]') return completed ? [totalInput] : (Object.prototype.hasOwnProperty.call(scoreMap, current) ? [inputFor(current)] : []);
      if (sel === 'input[id^="txt_marking_"]') return completed ? [totalInput] : (Object.prototype.hasOwnProperty.call(scoreMap, current) ? [inputFor(current)] : []);
      return [];
    },
  };
  const ctx = {
    document: doc,
    location: { href: 'https://www.zhixue.com/webmarking/#/marking/personal/', pathname: '/webmarking/' },
    getComputedStyle: el => el.style,
    setTimeout: fn => setImmediate(fn),
    clearTimeout,
    Date, Promise, Number, String, Array, Object, Math, RegExp, URL, decodeURIComponent,
  };
  ctx.window = ctx;
  if (completed) Object.defineProperty(ctx, 'PersonalMarkingSingleton', { get: () => ({ paperTopics: [{ topicSort: Number(current), standardScore: Number(scoreMap[current]) }] }) });
  const op = vm.runInNewContext('(' + zhixue.pageOp.toString() + ')', ctx);
  return { op, clicked, current: () => current };
}

test('智学网多题读取：逐题取真实满分，读完回到老师原题；普通 assignment 不切题', async () => {
  const page = fakeZhixuePage('17');
  const lazy = await page.op('assignment', null);
  assert.equal(lazy.ok, true, JSON.stringify(lazy));
  assert.deepEqual(JSON.parse(JSON.stringify(lazy.items)), [{ no: '17', title: '', fullScore: 12 }]);
  assert.equal(page.clicked.length, 0, '后台单题 assignment 不应点题号切换');

  const all = await page.op('allQuestionAssignments', null);
  assert.equal(all.ok, true);
  assert.equal(all.originalQuestionNo, '17');
  assert.equal(all.restored, true);
  assert.deepEqual(JSON.parse(JSON.stringify(all.items)), [
    { no: '17', title: '', fullScore: 12, total: 85, readCount: 0 },
    { no: '18', title: '', fullScore: 11, total: 85, readCount: 0 },
    { no: '19', title: '', fullScore: 12, total: 85, readCount: 0 },
    { no: '20', title: '', fullScore: 13, total: 85, readCount: 0 },
    { no: '21', title: '', fullScore: 12, total: 85, readCount: 0 },
  ]);
  assert.equal(page.current(), '17', '读完必须恢复原题，不能停在最后一题');

  const from20 = fakeZhixuePage('20');
  const all20 = await from20.op('allQuestionAssignments', null);
  assert.equal(all20.ok, true);
  assert.equal(all20.originalQuestionNo, '20');
  assert.equal(from20.current(), '20');
});

test('智学网多题读取：某题读不到满分或切题失败时明确失败并回原题，不返回半张表充数', async () => {
  const noScore = fakeZhixuePage('17', { 17: 12, 18: 11, 19: 'bad', 20: 13, 21: 12 });
  const bad = await noScore.op('allQuestionAssignments', null);
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'question-score-unreadable');
  assert.equal(bad.items.length, 2);
  assert.equal(noScore.current(), '17');

  const full = { original: { text: '', files: [{ name: '整卷.pdf', url: 'data:one' }] }, answer: { text: '整卷答案', files: [] }, rubric: { text: '整卷评分标准', files: [] } };
  const built = Weekly.buildWeeklyFromWorkspace({
    assignment: [{ no: '17', fullScore: 12 }, { no: '18', fullScore: 11 }, { no: '19', fullScore: 12 }, { no: '20', fullScore: 13 }, { no: '21', fullScore: 12 }],
    materials: full, totalPapers: 85, keepTail: 3, questions: []
  });
  assert.equal(built.ok, true);
  assert.deepEqual(built.questions.map(q => [q.no, q.fullScore]), [['17', 12], ['18', 11], ['19', 12], ['20', 13], ['21', 12]]);
  assert.equal(built.questions[0].totalPapers, 85, '多题不重复相乘卷数');
});

test('智学网多题读取：全部批完后无分题输入框，也不把总分当满分；从题库元数据逐题读标准分', async () => {
  const page = fakeZhixuePage('19', undefined, { completed: true });
  const lazy = await page.op('assignment', null);
  assert.equal(lazy.ok, true, JSON.stringify(lazy));
  assert.equal(lazy.fullScore, 12, '本题满分来自 paperTopics.standardScore，不是 txt_marking_all');
  assert.deepEqual(JSON.parse(JSON.stringify(lazy.items)), [{ no: '19', title: '', fullScore: 12 }]);

  const all = await page.op('allQuestionAssignments', null);
  assert.equal(all.ok, true, JSON.stringify(all));
  assert.equal(all.originalQuestionNo, '19');
  assert.equal(all.restored, true);
  assert.deepEqual(JSON.parse(JSON.stringify(all.items)).map(x => [x.no, x.fullScore]), [['17', 12], ['18', 11], ['19', 12], ['20', 13], ['21', 12]]);
  assert.equal(page.current(), '19');

  // 用一项缺失标准分的页面验证：宁可不填满分，也不能把汇总框写成 0。
  const missing = fakeZhixuePage('19', { 17: 12, 18: 11, 19: undefined, 20: 13, 21: 12 }, { completed: true });
  const partial = await missing.op('allQuestionAssignments', null);
  assert.equal(partial.ok, false);
  assert.equal(partial.code, 'question-score-unreadable');
  assert.equal(missing.current(), '19');
});

test('第二步接线：只有主动读取题目才逐题扫描，整表进入配置；普通模式启动只保留所选题', () => {
  assert.match(preload, /siteReadAssignment:\s*\(opts\)\s*=>\s*ipcRenderer\.invoke\('site-read-assignment',\s*opts \|\| \{\}\)/);
  assert.match(main, /const allQuestions = !!\(p && p\.allQuestions\)/);
  assert.match(main, /allQuestions \? 'allQuestionAssignments' : 'assignment'/);
  assert.match(main, /allQuestions \? 60000 : 20000/);
  const read = app.slice(app.indexOf('async function readSiteAssignment('), app.indexOf('// ---------- 档案', app.indexOf('async function readSiteAssignment(')));
  assert.match(read, /topicNumbers\.length > 1/);
  assert.match(read, /window\.api\.siteReadAssignment\(\{ allQuestions: true \}\)/);
  assert.match(read, /scannedMultiItems = got\.map/);
  assert.match(read, /if \(scannedMultiItems\.length > 1\) assignment = scannedMultiItems\.map/);
  assert.match(read, /普通批改仍用当前所选题，周测会自动用全部题/);
  assert.match(read, /renderAssignment\(\);\s*(?:\/\/[^\n]*\n\s*)*renderWsAssignment\(\);/, '读完必须刷新老师眼前的新版第2步表格');
  assert.match(read, /originalSiteQuestionNo/);
  assert.match(read, /cfg\.selectedTaskNo = activeNo/);
  assert.ok(read.indexOf('siteReadAssignment({ allQuestions: true })') < read.indexOf('const chosenQuestionNo'), '扫描必须在选题覆盖计算之前完成');
  const ordinary = app.slice(app.indexOf('async function workspaceStart()'), app.indexOf('async function workspaceStartWeekly('));
  assert.match(ordinary, /不勾周测时沿用普通单题流程/);
  assert.match(ordinary, /if \(Array\.isArray\(cfg\.assignment\) && cfg\.assignment\.length > 1\)/);
  assert.match(ordinary, /const only = cfg\.assignment\.find/);
  assert.match(ordinary, /cfg\.maxScore = Number\(only\.fullScore\)/);
  assert.match(zhixue.pageOp.toString(), /if \(op === 'allQuestionAssignments'\)/);
});
