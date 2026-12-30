const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const W = require('../02-旧软件-稳定版/src/grading/weekly-mode.js');

const ROOT = path.resolve(__dirname, '..', '02-旧软件-稳定版');
const html = fs.readFileSync(path.join(ROOT, 'src', 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(ROOT, 'src', 'app.js'), 'utf8');

const materials = {
  original: { text: '', files: [{ name: '整卷原题.pdf', url: 'data:one' }] },
  answer: { text: '三题参考答案', files: [] },
  rubric: { text: '19：12分；20：13分；21：12分', files: [] }
};

test('周测自动配置：从题目表和整卷材料生成每题完整配置，老师不填JSON', () => {
  const assignment = [
    { no: '19', title: '', fullScore: 12 },
    { no: '20', title: '', fullScore: 13 },
    { no: '21', title: '', fullScore: 12 }
  ];
  const out = W.buildWeeklyFromWorkspace({ assignment, materials, totalPapers: 79, keepTail: 3, questions: [] });
  assert.equal(out.ok, true);
  assert.equal(out.enabled, true);
  assert.equal(out.keepTail, 3);
  assert.equal(out.questions.length, 3);
  for (const q of out.questions) {
    assert.equal(q.totalPapers, 79);
    assert.equal(q.keepTail, 3);
    assert.equal(q.materials.rubric.text, materials.rubric.text);
    assert.equal(q.materials.original.files[0].name, '整卷原题.pdf');
    assert.equal(q.rubric, materials.rubric.text);
  }
  // 深拷贝：修改某题文件列表，不能污染老师上传的源材料或别的题。
  out.questions[0].materials.rubric.files.push({ name: 'only-one.pdf' });
  assert.equal(out.questions[2].materials.rubric.files.length, 0);
  assert.equal(materials.rubric.files.length, 0);
  // 派生子会话时每题都使用自己的题号/分数，总份数不乘题数。
  const child = W.childConfigForQuestion({ totalPapers: 79, materials, weekly: { keepTail: 3 } }, out.questions[1]);
  assert.equal(child.ok, true);
  assert.equal(child.config.offline.keepTail, 3);
  assert.equal(child.config.weeklyParent.questionNo, '20');
});

test('周测自动配置：已有逐题周测只改统一留尾数时保留原三题，不被旧题目表覆盖', () => {
  const oldQ = (no, fullScore) => ({ no, totalPapers: 79, keepTail: 3, fullScore,
    original: '整卷原题', materials: { original: { text: '整卷原题', files: [] }, rubric: { text: `${no}标准`, files: [] } } });
  const existing = W.normalizeWeeklyConfig({ enabled: true, questions: [oldQ('19', 12), oldQ('20', 13), oldQ('21', 12)] }, 3).questions;
  const out = W.buildWeeklyFromWorkspace({ assignment: [{ no: '19' }], materials, totalPapers: 79, keepTail: 1, questions: existing });
  assert.equal(out.ok, true);
  assert.deepEqual(out.questions.map(q => q.no), ['19', '20', '21']);
  assert.deepEqual(out.questions.map(q => q.fullScore), [12, 13, 12]);
  assert.ok(out.questions.every(q => q.keepTail === 1));
  assert.equal(out.questions[1].materials.rubric.text, '20标准');
});

test('周测自动配置：单题、缺标准、缺份数、重复题号都不悄悄启用', () => {
  assert.match(W.buildWeeklyFromWorkspace({ assignment: [{ no: '19' }], materials, totalPapers: 79, keepTail: 3 }).error, /至少.*两道题/);
  assert.match(W.buildWeeklyFromWorkspace({ assignment: [{ no: '19' }, { no: '20' }], materials: { ...materials, rubric: { text: '', files: [] } }, totalPapers: 79, keepTail: 3 }).error, /评分标准/);
  assert.match(W.buildWeeklyFromWorkspace({ assignment: [{ no: '19' }, { no: '20' }], materials, totalPapers: 0, keepTail: 3 }).error, /总份数/);
  assert.match(W.buildWeeklyFromWorkspace({ assignment: [{ no: '19' }, { no: '19' }], materials, totalPapers: 79, keepTail: 3 }).error, /重复/);
  const tail = W.buildWeeklyFromWorkspace({ assignment: [{ no: '19' }, { no: '20' }], materials, totalPapers: 79, keepTail: '999' });
  assert.equal(tail.ok, true);
  assert.equal(tail.keepTail, 40);
});

test('周测入口：唯一勾选和留尾数在第四步即可见，JSON/旧保存按钮仅作隐藏兼容', () => {
  const box = html.slice(html.indexOf('id="weeklyBox"'), html.indexOf('</div>', html.indexOf('id="btnWeeklySave"')) + 6);
  assert.match(box, /<input[^>]*type="checkbox"[^>]*id="wsWeeklyOn"/);
  assert.match(box, /<input[^>]*type="number"[^>]*id="wsWeeklyKeepTail"[^>]*value="3"/);
  assert.match(box, /<textarea[^>]*id="wsWeeklyJson"[^>]*hidden/);
  assert.match(box, /<button[^>]*id="btnWeeklySave"[^>]*hidden/);
  assert.ok(!/wsWeeklyJson.*placeholder/.test(html));
  assert.match(app, /wsWeeklyOn'\)\.onchange = saveWeeklyEditor/);
  assert.match(app, /wsWeeklyKeepTail'\)\.onchange = saveWeeklyEditor/);
  assert.match(app, /WeeklyMode\.buildWeeklyFromWorkspace\(\{/);
  // collectConfig 会再从兼容题目表读 assignment；必须先保留第2步的真实行并显式传入。
  assert.match(app, /const weeklyRows = collectWsAssignment/);
  assert.match(app, /assignment: weeklyRows/);
  assert.match(app, /const weeklyMaterials = JSON\.parse\(JSON\.stringify\(materials\)\)/);
  assert.match(app, /materials: weeklyMaterials/);
  assert.ok(!/JSON\.parse\(\$\('wsWeeklyJson'\)\.value/.test(app));
  assert.match(app, /未启用：' \+ built\.error/);
});
