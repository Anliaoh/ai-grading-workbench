'use strict';
// 周测「标准答案先行」分发模板回归（Node-only 纯函数）：
// 没有验收 rubric 的题，总控先本人核对标准答案→老师确认→写子会话 rubric.ai.json→软件验收→再派评分子代理。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ROOT = path.join(__dirname, '..', '02-旧软件-稳定版');
const WeeklyDispatch = require(path.join(ROOT, 'src', 'grading', 'weekly-dispatch.js'));

const RUBRIC_19 = WeeklyDispatch.buildWeeklyRubricPrompt({
  no: '19', title: '第19题', childId: '20261228-215342-生物学-教师D',
  fullScore: 12, scoreStep: 0.5, root: 'D:\\jy\\sessions\\20261228-215342-生物学-教师D\\offline\\'
});

test('标准答案核对指令：写死子会话/题号/满分/步长、来源与回执路径，老师确认前不写、验收前不派', () => {
  assert.equal(RUBRIC_19.ok, true);
  const t = RUBRIC_19.text;
  assert.ok(t.includes('【周测·第19题 标准答案核对指令】'));
  for (const must of ['rubric-source.json', 'rubric.ai.json', 'rubric-accepted.json', 'rubric-error.json', 'p1/batch.json', 'p1/instruction.md']) {
    assert.ok(t.includes(must), `缺少 ${must}`);
  }
  assert.ok(t.includes('"sessionId":"20261228-215342-生物学-教师D"'));
  assert.ok(t.includes('"questionNo":"19"'));
  assert.ok(t.includes('"maxScore":12,"originalMaxScore":12,"scoreStep":0.5'));
  assert.ok(t.includes('"images":[]'));
  assert.ok(t.includes('老师明确回复「确认/对/可以」之前，绝对不要写 rubric.ai.json'));
  assert.ok(t.includes('验收通过前不要把这道题派给评分子代理'));
  assert.ok(t.includes('子代理名 weekly-q19'));
  assert.ok(t.includes('软件会逐项硬校验这些值'));
  // Windows 反斜杠目录转成 / 且去掉尾斜杠，避免 prompt 里 \\ 转义歧义
  assert.ok(t.includes('D:/jy/sessions/20261228-215342-生物学-教师D/offline/rubric.ai.json'));
  assert.ok(!t.includes('\\\\'));
});

test('标准答案核对指令：缺题号/子会话/目录/满分/步长一律拒绝，不生成半份指令', () => {
  const base = { no: '19', childId: 'C19', fullScore: 12, scoreStep: 0.5, root: 'D:/x' };
  for (const patch of [{ no: '' }, { childId: '' }, { root: '' }, { fullScore: 0 }, { fullScore: 'abc' }, { scoreStep: null }, { scoreStep: -1 }]) {
    const r = WeeklyDispatch.buildWeeklyRubricPrompt({ ...base, ...patch });
    assert.equal(r.ok, false, JSON.stringify(patch));
    assert.ok(String(r.error || '').length > 0);
  }
});

function mixedLanes() {
  return [
    { no: '19', title: '第19题', childId: 'C19', prompt: RUBRIC_19.text, rubricFirst: true, gradePrompt: 'GRADE-PROMPT-19 原文：读 D:/x/sessions/C19/offline/p1/batch.json' },
    { no: '20', title: '第20题', childId: 'C20', prompt: 'READY-PROMPT-20 原文' },
    { no: '21', title: '第21题', childId: 'C21', prompt: 'READY-PROMPT-21 原文' }
  ];
}

test('混合分发：未验收题嵌入核对指令 + 验收后才派的评分指令；已验收题保持原子代理指令', () => {
  const out = WeeklyDispatch.buildWeeklyDispatchInstruction({ parentId: 'P1', file: 'D:/x/weekly-dispatch-3.md', lanes: mixedLanes() });
  assert.equal(out.ok, true);
  assert.equal(out.laneCount, 3);
  assert.deepEqual(out.rubricFirst, ['19']);
  assert.deepEqual(out.names, ['weekly-q19', 'weekly-q20', 'weekly-q21']);
  assert.equal(out.lanes.find(l => l.no === '19').rubricFirst, true);
  assert.equal(out.lanes.find(l => l.no === '20').rubricFirst, false);
  const t = out.text;
  // 已验收的题仍是旧标题；未验收的题分别给出「核对指令」与「验收后才派的评分指令」
  assert.ok(t.includes('【子代理指令·第20题】 子代理名=weekly-q20'));
  assert.ok(t.includes('【子代理指令·第21题】 子代理名=weekly-q21'));
  assert.ok(t.includes('【标准答案核对指令·第19题】'));
  assert.ok(t.includes('【验收后才派的评分子代理指令·第19题】 子代理名=weekly-q19'));
  assert.ok(t.includes(RUBRIC_19.text));
  assert.ok(t.includes('GRADE-PROMPT-19 原文'));
  assert.ok(t.includes('READY-PROMPT-20 原文') && t.includes('READY-PROMPT-21 原文'));
  // 顺序：核对指令 → 验收后才派的评分指令 → 下一题；且混合模板不会把未验收题当旧子代理指令处理
  const iRubric = t.indexOf('【标准答案核对指令·第19题】');
  const iGradeHead = t.indexOf('【验收后才派的评分子代理指令·第19题】');
  const iGrade = t.indexOf('GRADE-PROMPT-19 原文');
  const i20 = t.indexOf('【子代理指令·第20题】');
  assert.ok(iRubric > 0 && iRubric < iGradeHead && iGradeHead < iGrade && iGrade < i20);
  assert.ok(!t.includes('【子代理指令·第19题】'));
  // 总控本人先核对；老师确认前不写；验收通过前不派；验收后仍并行派全部 3 个评分子代理
  assert.ok(t.includes('由你本人按文件里各题的【标准答案核对指令】逐题执行'));
  assert.ok(t.includes('老师确认前绝不写 rubric.ai.json'));
  assert.ok(t.includes('验收通过前绝不把这些题派给评分子代理'));
  assert.ok(t.includes('全部 1 道待验收题都验收通过后，在同一条消息里并行发起 3 个评分子代理调用'));
  assert.ok(t.includes('已验收的题（第20题（第20题）、第21题（第21题））'));
  assert.ok(t.includes('刚验收的题（第19题（第19题））'));
  // 剪贴板短句：文件路径、先核对再验收、再并行派 3 个评分子代理、各子代理名
  assert.ok(out.clipboard.includes('D:/x/weekly-dispatch-3.md'));
  assert.ok(out.clipboard.includes('1 道题（第19题（第19题））还没有验收标准答案'));
  assert.ok(out.clipboard.includes('等软件验收'));
  assert.ok(out.clipboard.includes('并行派 3 个评分子代理'));
  for (const n of out.names) assert.ok(out.clipboard.includes(n));
});

test('标准答案核对指令与评分指令是两段原文：缺 gradePrompt 的 rubricFirst 题拒绝；全已验收时保持旧模板不出现核对段', () => {
  const bad = WeeklyDispatch.buildWeeklyDispatchInstruction({
    parentId: 'P1', file: 'f',
    lanes: [
      { no: '19', prompt: 'R', rubricFirst: true },
      { no: '20', prompt: 'G' }
    ]
  });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /缺少标准答案验收后的评分子代理指令/);
  // rubricFirst:true 但 prompt 为空：仍按缺子代理指令拒绝
  const bad2 = WeeklyDispatch.buildWeeklyDispatchInstruction({
    parentId: 'P1', file: 'f',
    lanes: [{ no: '19', prompt: '', rubricFirst: true, gradePrompt: 'G' }, { no: '20', prompt: 'G2' }]
  });
  assert.equal(bad2.ok, false);
  // 全部已验收：输出里没有任何 rubric-first 模板字样，rubricFirst 为空数组
  const old = WeeklyDispatch.buildWeeklyDispatchInstruction({
    parentId: 'P1', file: 'f',
    lanes: [
      { no: '20', title: '第20题', childId: 'C20', prompt: 'READY-20' },
      { no: '21', title: '第21题', childId: 'C21', prompt: 'READY-21' }
    ]
  });
  assert.equal(old.ok, true);
  assert.deepEqual(old.rubricFirst, []);
  assert.ok(!old.text.includes('标准答案核对指令'));
  assert.ok(!old.clipboard.includes('还没有验收标准答案'));
  assert.ok(old.text.includes('【子代理指令·第20题】 子代理名=weekly-q20'));
});
