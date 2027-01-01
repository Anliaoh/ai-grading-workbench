'use strict';
// Phase 3 起步：周测逐题过卷的重启恢复。
// 已登记的子会话：收满的题跳过，未收满的题续跑，绝不重复创建；同题多子会话直接报警不猜。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const W = require(path.join(__dirname, '..', '02-旧软件-稳定版', 'src', 'grading', 'weekly-mode.js'));

const RAW = { enabled: true, questions: [
  { no: '17', title: '17题', totalPapers: 4, keepTail: 1, rubric: '17标准' },
  { no: '18', title: '18题', totalPapers: 3, keepTail: 1, rubric: '18标准' }
] };

function child(id, parentId, key, records) {
  return { id, config: { weekly: { enabled: false, questions: [] }, weeklyParent: { parentId, questionKey: key, questionNo: key } }, records: records || [] };
}
function submitted(no, n) {
  const rows = [];
  for (let i = 0; i < n; i++) rows.push({ no: no + '-' + i, siteSubmitState: 'submitted', collectCount: i + 1 });
  return rows;
}

test('existingWeeklyChildren 只认本父任务、未归档、题号匹配的子会话，并给出各自已收/目标', () => {
  const sessions = [
    { id: 'parent', config: { weekly: { enabled: true, questions: [] } }, records: [] },
    child('c17', 'P1', '17', submitted('a', 2)),
    child('c18', 'P1', '18', []),
    child('other-parent', 'P2', '17', submitted('x', 4)),
    { ...child('archived', 'P1', '17', submitted('y', 4)), archived: true },
    child('unknown-key', 'P1', '99', submitted('z', 4))
  ];
  const out = W.existingWeeklyChildren(RAW, 'P1', sessions);
  assert.equal(out.ok, true);
  assert.equal(out.lanes.length, 2);
  assert.deepEqual([...out.lanes[0].childIds], ['c17']);
  assert.equal(out.lanes[0].collected, 2);
  assert.equal(out.lanes[0].target, 3);
  assert.equal(out.lanes[0].ready, false);
  assert.deepEqual([...out.lanes[1].childIds], ['c18']);
  assert.equal(out.lanes[1].collected, 0);
  assert.equal(out.lanes[1].target, 2);
  assert.equal(out.lanes[1].ready, false);
  assert.equal(W.existingWeeklyChildren(RAW, '', sessions).ok, false);
  assert.equal(W.existingWeeklyChildren({ enabled: false, questions: [] }, 'P1', sessions).enabled, false);
});

test('existingWeeklyChildren 排除子会话里带着别题 paperKey 的记录（不混卷计数）', () => {
  const sessions = [child('c17', 'P1', '17', [
    ...submitted('a', 1),
    { no: 'wrong-1', siteSubmitState: 'submitted', paperKey: '18' },
    { no: 'wrong-2', siteSubmitState: 'submitted', paperKey: '18' }
  ])];
  const out = W.existingWeeklyChildren(RAW, 'P1', sessions);
  assert.equal(out.lanes[0].collected, 1);
  assert.equal(out.lanes[0].ready, false);
});

test('重启后同题多个未归档子会话：报 duplicate-children，不创建、不续跑、不猜', async () => {
  const calls = { create: 0, run: 0, open: 0 };
  const out = await W.collectQuestionsInOrder({
    raw: RAW, parentId: 'P1', parentConfig: {},
    existingChildren: { 17: ['dup-a', 'dup-b'] },
    async createChild() { calls.create++; return { ok: true, childId: 'never' }; },
    async runChild() { calls.run++; return { ok: true }; },
    async readChild() { return []; },
    async openChild() { calls.open++; return { ok: true }; }
  });
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'duplicate-children');
  assert.match(out.error, /第17题有 2 个未归档子会话/);
  assert.equal(out.lanes.length, 1);
  assert.deepEqual([...out.lanes[0].childIds], ['dup-a', 'dup-b']);
  assert.equal(calls.create, 0);
  assert.equal(calls.run, 0);
  assert.equal(calls.open, 0);
});

test('重启后已收满的第17题直接跳过（不重新创建/过卷），未建的18题正常新建', async () => {
  const created = [];
  const opened = [];
  const ran = [];
  const out = await W.collectQuestionsInOrder({
    raw: RAW, parentId: 'P1', parentConfig: { totalPapers: 99, offline: { keepTail: 9 } },
    existingChildren: { 17: ['c17-old'] },
    async openChild(childId) { opened.push(childId); return { ok: true }; },
    async createChild(config) { const id = 'c' + config.selectedTaskNo; created.push({ id, config, records: [] }); return { ok: true, childId: id }; },
    async runChild(childObj) {
      ran.push(childObj.childId);
      const row = created.find(x => x.id === childObj.childId);
      const n = row.config.totalPapers - row.config.offline.keepTail;
      row.records.push(...submitted(row.config.selectedTaskNo, n));
      return { ok: true };
    },
    async readChild(childObj) {
      if (childObj.childId === 'c17-old') return submitted('17', 3);
      return created.find(x => x.id === childObj.childId).records;
    }
  });
  assert.equal(out.ok, true);
  assert.equal(out.allCollected, true);
  assert.deepEqual(opened, ['c17-old']);
  assert.deepEqual(created.map(x => x.id), ['c18']);
  assert.deepEqual(ran, ['c18']);
  assert.equal(out.lanes[0].childId, 'c17-old');
  assert.equal(out.lanes[0].ready, true);
  assert.equal(out.lanes[0].resumed, true);
  assert.equal(out.lanes[0].skipped, true);
  assert.equal(out.lanes[0].collected, 3);
  assert.equal(out.lanes[1].childId, 'c18');
  assert.equal(out.lanes[1].resumed, false);
  assert.equal(out.lanes[1].ready, true);
});

test('重启后未收满的第17题打开原子会话续跑，不新建第二个子会话；续跑不加入别题记录', async () => {
  const created = [];
  const opened = [];
  const ran = [];
  let records18 = [];
  const prior = submitted('17', 1);
  // 子会话里混入一条 18 题的记录，续跑/计数都不能算进 17 题
  prior.push({ no: 'x18', siteSubmitState: 'submitted', paperKey: '18' });
  const out = await W.collectQuestionsInOrder({
    raw: RAW, parentId: 'P1', parentConfig: {},
    existingChildren: { 17: ['c17-old'] },
    async openChild(childId) { opened.push(childId); return { ok: true }; },
    async createChild(config) { const id = 'c' + config.selectedTaskNo; created.push(id); return { ok: true, childId: id }; },
    async runChild(childObj) {
      ran.push(childObj.childId);
      if (childObj.childId === 'c17-old') {
        assert.equal(childObj.resumed, true);
        prior.push(...submitted('17-more', 2));
        // 再补一条别题 key、不重复的卷号，确认不计入本题
        prior.push({ no: 'x18-again', siteSubmitState: 'submitted', paperKey: '18' });
      } else {
        const n = childObj.childId === 'c18' ? 2 : 0;
        records18 = submitted('18', n);
      }
      return { ok: true };
    },
    async readChild(childObj) {
      if (childObj.childId === 'c17-old') return prior.slice();
      return records18.slice();
    }
  });
  assert.equal(out.ok, true);
  assert.deepEqual(opened, ['c17-old']);
  assert.deepEqual(created, ['c18']);
  assert.deepEqual(ran, ['c17-old', 'c18']);
  assert.equal(out.lanes[0].childId, 'c17-old');
  assert.equal(out.lanes[0].resumed, true);
  assert.equal(out.lanes[0].skipped, undefined);
  assert.equal(out.lanes[0].collected, 3);
  assert.equal(out.lanes[0].ready, true);
  assert.equal(out.lanes[1].collected, 2);
  assert.equal(out.lanes[1].resumed, false);
});

test('打开已有子会话失败时停下并明说，不偷偷新建', async () => {
  let createdCount = 0;
  const out = await W.collectQuestionsInOrder({
    raw: RAW, parentId: 'P1', parentConfig: {},
    existingChildren: { 17: ['gone'] },
    async openChild() { return { ok: false, error: '这条历史记录不存在' }; },
    async createChild() { createdCount++; return { ok: true, childId: 'new' }; },
    async runChild() { return { ok: true }; },
    async readChild() { return []; }
  });
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'open-child-failed');
  assert.equal(out.error, '这条历史记录不存在');
  assert.equal(createdCount, 0);
});

test('app.js 启动周测时建父后交给后台 worker；worker 把已登记子会话交给执行器并在作用域内取子会话', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', '02-旧软件-稳定版', 'src', 'app.js'), 'utf8');
  const st = app.indexOf('async function workspaceStartWeekly(weekly) {');
  const block = app.slice(st, app.indexOf('\nfunction setupAnnotationDrawing() {', st));
  const mark = block.indexOf('const parent = await window.api.sessionNew({ config: cfg, rubric: cfg.rubric || \'\' });');
  const bg = block.indexOf('await window.api.weeklyBgStart({ parentId })');
  assert.ok(mark > 0 && bg > mark, '创建父会话之后要启动后台采集，主页面不再自己跑收集循环');
  assert.ok(!block.includes('collectQuestionsInOrder('), '主页面只停在父任务，不直接在本页跑五题循环');
  const wt = app.indexOf('async function weeklyWorkerMain()');
  assert.ok(wt > 0);
  const worker = app.slice(wt, app.indexOf('// 这些状态被 updateStartButton', wt));
  const plan = worker.indexOf('const gp = await window.api.weeklyPlan({ parentId });');
  const collect = worker.indexOf('const out = await WeeklyMode.collectQuestionsInOrder({');
  assert.ok(plan > 0 && collect > plan, '后台 worker 在执行收集之前要按父任务读已登记子会话');
  assert.ok(worker.includes('existingByKey[lane.key] = Array.isArray(lane.children) ? lane.children.slice() : [];'));
  assert.ok(worker.includes('existingChildren: existingByKey,'));
  assert.ok(worker.includes('openChild: async (childId, q) => {'));
  const openBlock = worker.slice(worker.indexOf('openChild: async (childId, q) => {'));
  assert.ok(openBlock.includes('const b = await bind(childId,'));
  assert.ok(openBlock.includes('const rr = await window.api.sessionSummary();'));
  assert.ok(!openBlock.includes('window.api.sessionOpen('), 'worker 不能用 sessionOpen 改写全局当前会话文件');
  assert.ok(openBlock.includes('link = WeeklyMode.weeklyParentOf(rr.session) || null;'));
  assert.ok(worker.includes('const po = await window.api.sessionSummary();'));
  assert.ok(worker.includes('const parentCfg = JSON.parse(JSON.stringify(po.session.config || {}));'));
});
