'use strict';
// 周测分发指令模板回归：老师点主按钮后，WB 总控要读文件并按题并行派 N 个子代理。
// 这里只验证纯模板（Node-only）：每题指令原文原样进入文件、不许重复/跨题/缺题号。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ROOT = path.join(__dirname, '..', '02-旧软件-稳定版');
const WeeklyDispatch = require(path.join(ROOT, 'src', 'grading', 'weekly-dispatch.js'));

function lanesOfThree() {
  return [
    { no: '19', title: '第19题', childId: 'C19', prompt: 'PROMPT-19-原文：读 D:/x/sessions/C19/offline/p1/batch.json' },
    { no: '20', title: '第20题', childId: 'C20', prompt: 'PROMPT-20-原文：读 D:/x/sessions/C20/offline/p1/batch.json' },
    { no: '21', title: '第21题', childId: 'C21', prompt: 'PROMPT-21-原文：读 D:/x/sessions/C21/offline/p1/batch.json' }
  ];
}

test('三道题生成三路子代理指令：总控短句指向分发文件，文件里每题原文完整且按题给名字', () => {
  const out = WeeklyDispatch.buildWeeklyDispatchInstruction({
    parentId: 'P1', file: 'D:/x/sessions/P1/weekly/weekly-dispatch-3.md', lanes: lanesOfThree()
  });
  assert.equal(out.ok, true);
  assert.equal(out.laneCount, 3);
  assert.deepEqual(out.names, ['weekly-q19', 'weekly-q20', 'weekly-q21']);
  assert.deepEqual(out.lanes.map(l => l.no), ['19', '20', '21']);
  // 文件全文：每道题的原文字原样出现在文件里（一字不改）
  for (const l of lanesOfThree()) assert.ok(out.text.includes(l.prompt), `缺少第${l.no}题的原文指令`);
  // 每个题头写清子代理名/子会话
  assert.ok(out.text.includes('【子代理指令·第19题】 子代理名=weekly-q19'));
  assert.ok(out.text.includes('子会话 C19'));
  // 总控短句（剪贴板）指向文件、点出并行派 N 个子代理与各自名字
  assert.ok(out.clipboard.includes('D:/x/sessions/P1/weekly/weekly-dispatch-3.md'));
  assert.ok(out.clipboard.includes('并行派 3 个子代理'));
  for (const name of out.names) assert.ok(out.clipboard.includes(name));
  // 并行（同一消息）与隔离/软件自动收分规则要在总控说明里
  assert.ok(out.text.includes('同一条消息里并行发起'));
  assert.ok(out.text.includes('每个子代理只读写自己那道题的独占目录'));
  assert.ok(out.text.includes('软件只负责后台自动接收 result.jsonl'));
});

test('题号做子代理名时剔除非法字符，题目标题可带可带引号不影响模板', () => {
  const out = WeeklyDispatch.buildWeeklyDispatchInstruction({
    parentId: 'P1', file: 'D:/x/dispatch.md',
    lanes: [
      { no: '19-2', title: '第19题（选做）', childId: 'C1', prompt: 'A' },
      { no: '20 3/4', title: '', childId: 'C2', prompt: 'B' }
    ]
  });
  assert.equal(out.ok, true);
  assert.deepEqual(out.names, ['weekly-q19-2', 'weekly-q20-3-4']);
  assert.ok(out.text.includes('第19题（选做）'));
});

test('不足两道题、缺题号、题号重复、缺子代理指令都拒绝，不生成半份指令', () => {
  const one = WeeklyDispatch.buildWeeklyDispatchInstruction({ parentId: 'P1', file: 'f', lanes: [lanesOfThree()[0]] });
  assert.equal(one.ok, false);
  assert.match(one.error, /至少需要两道题/);
  const noNo = WeeklyDispatch.buildWeeklyDispatchInstruction({ parentId: 'P1', file: 'f', lanes: [{ no: '', prompt: 'x' }, { no: '20', prompt: 'y' }] });
  assert.equal(noNo.ok, false);
  assert.match(noNo.error, /缺少题号/);
  const dup = WeeklyDispatch.buildWeeklyDispatchInstruction({ parentId: 'P1', file: 'f', lanes: [{ no: '19', prompt: 'x' }, { no: '19', prompt: 'y' }] });
  assert.equal(dup.ok, false);
  assert.match(dup.error, /重复/);
  const noPrompt = WeeklyDispatch.buildWeeklyDispatchInstruction({ parentId: 'P1', file: 'f', lanes: [{ no: '19', prompt: 'x' }, { no: '20', prompt: '   ' }] });
  assert.equal(noPrompt.ok, false);
  assert.match(noPrompt.error, /缺少子代理指令/);
  assert.equal(WeeklyDispatch.buildWeeklyDispatchInstruction({}).ok, false);
});

test('五道题就分五路：路数、子代理名和每题指令随配置动态生成，不写死三题', () => {
  const five = ['17', '18', '19', '20', '21'].map(no => ({
    no, title: `第${no}题`, childId: `C${no}`,
    prompt: `PROMPT-${no}-原文：只判第${no}题，读 D:/x/sessions/C${no}/offline/p1/batch.json`
  }));
  const out = WeeklyDispatch.buildWeeklyDispatchInstruction({
    parentId: 'P2', file: 'D:/x/sessions/P2/weekly/weekly-dispatch-5.md', lanes: five
  });
  assert.equal(out.ok, true);
  assert.equal(out.laneCount, 5);
  assert.deepEqual(out.names, ['weekly-q17', 'weekly-q18', 'weekly-q19', 'weekly-q20', 'weekly-q21']);
  assert.deepEqual(out.lanes.map(l => l.lane), [1, 2, 3, 4, 5]);
  assert.ok(out.text.includes('本周测共 5 道题'));
  assert.ok(out.text.includes('并行发起 5 个 Agent 调用'));
  assert.ok(out.clipboard.includes('把本周测 5 道题分给 5 个子代理'));
  assert.ok(out.clipboard.includes('weekly-dispatch-5.md'));
  // 每道题各自的分隔线后紧跟它自己的指令原文，且不混入别题原文。
  for (const l of five) {
    const header = `【子代理指令·第${l.no}题】 子代理名=weekly-q${l.no}`;
    const hi = out.text.indexOf(header);
    assert.ok(hi > 0, `缺少第${l.no}题的题头`);
    assert.ok(out.text.indexOf(l.prompt) > hi, `第${l.no}题指令没有放在自己的题头下`);
    assert.equal(out.text.split(l.prompt).length - 1, 1, `第${l.no}题指令应只出现一次`);
    assert.ok(out.clipboard.includes(`第${l.no}题 → weekly-q${l.no}`));
    for (const other of five.filter(x => x.no !== l.no)) {
      assert.ok(!l.prompt.includes(other.prompt));
    }
  }
  assert.ok(!out.clipboard.includes('3 个子代理'));
  assert.ok(!out.clipboard.includes('weekly-dispatch-3.md'));
});
