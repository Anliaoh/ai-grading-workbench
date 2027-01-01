'use strict';
// 周测「标准答案先行」分发模板回归（Node-only 纯函数）：
// 没有 rubric 的题，总控先本人核对标准答案→老师确认→写子会话 rubric.ai.json→立即派评分子代理；
// 软件只在后台接收 rubric 和结果，不审批、不阻塞。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ROOT = path.join(__dirname, '..', '02-旧软件-稳定版');
const WeeklyDispatch = require(path.join(ROOT, 'src', 'grading', 'weekly-dispatch.js'));

const RUBRIC_19 = WeeklyDispatch.buildWeeklyRubricPrompt({
  no: '19', title: '第19题', childId: '20261228-215342-生物学-教师D',
  fullScore: 12, scoreStep: 0.5, root: 'D:\\jy\\sessions\\20261228-215342-生物学-教师D\\offline\\'
});

test('标准答案核对指令：写死子会话/题号/满分/步长、来源路径，老师确认前不写、不派，确认后直接派不等软件', () => {
  assert.equal(RUBRIC_19.ok, true);
  const t = RUBRIC_19.text;
  assert.ok(t.includes('【周测·第19题 标准答案核对指令】'));
  for (const must of ['rubric-source.json', 'rubric.ai.json', 'rubric-error.json', 'p1/batch.json', 'p1/instruction.md']) {
    assert.ok(t.includes(must), `缺少 ${must}`);
  }
  assert.ok(t.includes('"sessionId":"20261228-215342-生物学-教师D"'));
  assert.ok(t.includes('"questionNo":"19"'));
  assert.ok(t.includes('"maxScore":12,"originalMaxScore":12,"scoreStep":0.5'));
  assert.ok(t.includes('"images":[]'));
  assert.ok(t.includes('软件之前是否已收到 rubric 只代表文件收到，不代表老师确认'));
  assert.ok(t.includes('老师明确回复一次「确认/对/可以」之前，绝对不要写任何一题的 rubric.ai.json'));
  assert.ok(t.includes('老师确认前不要派评分子代理'));
  assert.ok(t.includes('写好本题 rubric.ai.json 就立即派下面的评分子代理'));
  assert.ok(t.includes('不要等软件生成、确认或任何回执'));
  assert.ok(!t.includes('等软件验收'));
  assert.ok(t.includes('子代理名 weekly-q19'));
  assert.ok(t.includes('软件会后台接收并校验字段用于自动收结果，但这不构成派发条件'));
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

test('混合分发：待确认题嵌入核对指令 + 老师确认后立即派的评分指令；已确认题保持原子代理指令', () => {
  const out = WeeklyDispatch.buildWeeklyDispatchInstruction({ parentId: 'P1', file: 'D:/x/weekly-dispatch-3.md', lanes: mixedLanes() });
  assert.equal(out.ok, true);
  assert.equal(out.laneCount, 3);
  assert.deepEqual(out.rubricFirst, ['19']);
  assert.deepEqual(out.names, ['weekly-q19', 'weekly-q20', 'weekly-q21']);
  assert.equal(out.lanes.find(l => l.no === '19').rubricFirst, true);
  assert.equal(out.lanes.find(l => l.no === '20').rubricFirst, false);
  const t = out.text;
  // 已有 rubric 的题仍是旧标题；待老师确认的题分别给出「核对指令」与「确认后立即派的评分指令」
  assert.ok(t.includes('【子代理指令·第20题】 子代理名=weekly-q20'));
  assert.ok(t.includes('【子代理指令·第21题】 子代理名=weekly-q21'));
  assert.ok(t.includes('【标准答案核对指令·第19题】'));
  assert.ok(t.includes('【老师确认后立即派的评分子代理指令·第19题】 子代理名=weekly-q19'));
  assert.ok(t.includes(RUBRIC_19.text));
  assert.ok(t.includes('GRADE-PROMPT-19 原文'));
  assert.ok(t.includes('READY-PROMPT-20 原文') && t.includes('READY-PROMPT-21 原文'));
  // 顺序：核对指令 → 老师确认后立即派的评分指令 → 下一题；且混合模板不会把待确认题当旧子代理指令处理
  const iRubric = t.indexOf('【标准答案核对指令·第19题】');
  const iGradeHead = t.indexOf('【老师确认后立即派的评分子代理指令·第19题】');
  const iGrade = t.indexOf('GRADE-PROMPT-19 原文');
  const i20 = t.indexOf('【子代理指令·第20题】');
  assert.ok(iRubric > 0 && iRubric < iGradeHead && iGradeHead < iGrade && iGrade < i20);
  assert.ok(!t.includes('【子代理指令·第19题】'));
  // 总控本人先核对；待确认题一次展示、老师一次确认后批量落盘；确认前不派；确认写完 rubric 后直接并行派，不等软件
  assert.ok(t.includes('由你本人按文件里各题的【标准答案核对指令】一次性批量核对'));
  assert.ok(t.includes('全部待确认题在一条 WB 消息里完整展示给老师'));
  assert.ok(t.includes('老师一次回复「确认/对/可以」后，视为对本次已展示的全部题目确认'));
  assert.ok(t.includes('不再逐题请老师确认'));
  assert.ok(!t.includes('请一题一题来'));
  assert.ok(t.includes('老师确认前绝不写任何 rubric.ai.json，也不派这些题的评分子代理'));
  assert.ok(t.includes('老师确认且对应 rubric.ai.json 已写好，就在同一条消息里立即并行发起评分子代理调用'));
  assert.ok(t.includes('可直接开判的题（第20题（第20题）、第21题（第21题））'));
  assert.ok(t.includes('老师确认后立即派的题（第19题（第19题））'));
  assert.ok(t.includes('不等软件验收、rubric-accepted.json 或任何回执'));
  // 剪贴板短句：文件路径、老师确认后直接写 rubric 并派子代理、各子代理名
  assert.ok(out.clipboard.includes('D:/x/weekly-dispatch-3.md'));
  assert.ok(out.clipboard.includes('1 道题（第19题（第19题））还需要老师确认标准答案'));
  assert.ok(out.clipboard.includes('写完直接派，不等软件验收或回执'));
  assert.ok(out.clipboard.includes('同一条消息里并行派 3 个评分子代理'));
  for (const n of out.names) assert.ok(out.clipboard.includes(n));
});

test('标准答案核对指令与评分指令是两段原文：缺 gradePrompt 的 rubricFirst 题拒绝；全部已有 rubric 时保持旧模板不出现核对段', () => {
  const bad = WeeklyDispatch.buildWeeklyDispatchInstruction({
    parentId: 'P1', file: 'f',
    lanes: [
      { no: '19', prompt: 'R', rubricFirst: true },
      { no: '20', prompt: 'G' }
    ]
  });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /缺少老师确认后派的评分子代理指令/);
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
  assert.ok(!old.clipboard.includes('还需要老师确认标准答案'));
  assert.ok(old.text.includes('【子代理指令·第20题】 子代理名=weekly-q20'));
});
