'use strict';
// 周测五题后台编排回归：隐藏 worker 窗口 + 主进程会话作用域隔离 + 逐题顺序采集/续跑。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..', '02-旧软件-稳定版');
const W = require(path.join(ROOT, 'src', 'grading', 'weekly-mode.js'));
const app = fs.readFileSync(path.join(ROOT, 'src', 'app.js'), 'utf8');
const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
const preload = fs.readFileSync(path.join(ROOT, 'preload.js'), 'utf8');
const html = fs.readFileSync(path.join(ROOT, 'src', 'index.html'), 'utf8');

test('后台 worker：独立隐藏窗口加载同一页面，worker 分支不跑 init，不触碰父界面', () => {
  assert.match(main, /function ensureWeeklyBgWorker\(\)[\s\S]{0,700}show: false/);
  assert.match(main, /loadFile\(path\.join\(__dirname, 'src', 'index\.html'\), \{ query: \{ weeklyWorker: '1' \} \}\)/);
  assert.match(html, /window\.__WEEKLY_WORKER__ = \/\[\?&\]weeklyWorker=1/);
  assert.match(app, /if \(window\.__WEEKLY_WORKER__\) \{[\s\S]{0,200}weeklyWorkerMain\(\);[\s\S]{0,80}\} else \{[\s\S]{0,40}init\(\);/);
});

test('主进程把 worker 的所有会话类 IPC 限定在绑定子会话作用域内', () => {
  assert.match(main, /const WEEKLY_BG_EXEMPT_CHANNELS = new Set\(\['weekly-bg-bind', 'weekly-bg-progress', 'weekly-bg-ready'\]\)/);
  assert.match(main, /withSessionScope\(fresh, \(\) => withOfflinePaths\(fresh, \(\) => listener\(event, \.\.\.args\)\)\)/);
  assert.match(main, /__rawIpcMainHandle\('weekly-bg-bind',[\s\S]{0,900}weeklyBgScopeSession = s;/);
});

test('周测入口停在父任务：创建父后启动后台采集，不直接在本页跑五题循环', () => {
  const st = app.indexOf('async function workspaceStartWeekly(weekly) {');
  const en = app.indexOf('\nfunction setupAnnotationDrawing() {', st);
  assert.ok(st > 0 && en > st);
  const block = app.slice(st, en);
  assert.ok(block.includes('window.api.weeklyBgStart({ parentId })'), '必须启动后台 worker');
  assert.ok(!block.includes('collectQuestionsInOrder('), '父界面入口不再直接跑编排循环');
  assert.ok(!block.includes('await runGradingLoop()'), '父界面入口不再直接跑普通单题循环');
  assert.ok(!block.includes('sessionOpen(parentId)'), '不再把可见会话切去切回');
  assert.match(app, /if \(act\.kind === 'weekly-collecting'\)[\s\S]{0,700}window\.api\.weeklyBgStart\(\{ parentId \}\)/);
});

test('worker 编排按题顺序执行：已 ready 的题跳过不重建，父上下文始终不变', async () => {
  const questions = ['17', '18', '19', '20', '21'].map(n => ({
    no: n, title: `第${n}题`, fullScore: 12, totalPapers: 85, keepTail: 1,
    materials: { original: { text: 'o' + n, files: [] }, answer: { text: 'a' + n, files: [] }, rubric: { text: 'r' + n, files: [] } }
  }));
  const norm = W.normalizeWeeklyConfig({ enabled: true, questions });
  assert.equal(norm.ok, true);
  const parentCfg = { totalPapers: 85 * 5, offline: { enabled: true, keepTail: 1 }, weekly: norm };
  const parentId = 'parent-1';
  const visibleParent = { id: parentId };
  const sessions = {};
  const recordsFor = (key, count) => Array.from({ length: count }, (_, i) => ({
    no: key + '-' + (i + 1), paperKey: key, student: 'S' + (i + 1), siteSubmitted: true, offlineState: 'written'
  }));
  // 生产同款半成品：第17题已收满 84 份。
  sessions['c17'] = { id: 'c17', records: recordsFor('17', 84), config: W.childConfigForQuestion(parentCfg, norm.questions[0], parentId).config };
  const existing = { '17': ['c17'], '18': [], '19': [], '20': [], '21': [] };
  const ran = [];
  let seq = 0;
  const out = await W.collectQuestionsInOrder({
    raw: norm, parentId, parentConfig: parentCfg, existingChildren: existing,
    openChild: async (childId, q) => {
      assert.equal(childId, 'c17');
      assert.equal(q.no, '17');
      return { ok: true, childId, link: { parentId } };
    },
    createChild: async (childCfg, q) => {
      const id = 'c' + q.no + '-' + (++seq);
      sessions[id] = { id, records: [], config: childCfg };
      existing[q.key] = [id];
      return { ok: true, childId: id };
    },
    runChild: async (created, q) => { ran.push(q.no); sessions[created.childId].records = recordsFor(q.key, 84); return { ok: true }; },
    readChild: async (c) => sessions[c.childId].records
  });
  assert.equal(out.ok, true);
  assert.equal(out.allCollected, true);
  assert.deepEqual(ran, ['18', '19', '20', '21'], '第17题已 ready 不得重跑，其余依次采集');
  assert.deepEqual(out.lanes.map(l => l.collected), [84, 84, 84, 84, 84]);
  assert.equal(sessions['c17'].records.length, 84, '已收好的 84 份不得被重建/覆盖');
  assert.equal(visibleParent.id, parentId, '可见父上下文不变');
  assert.ok(!ran.includes('17'));
});

test('第19题收卷中断后停止后续题，重启续跑只补未满的题且不重复创建子会话', async () => {
  const questions = ['17', '18', '19', '20', '21'].map(n => ({
    no: n, title: `第${n}题`, fullScore: 12, totalPapers: 85, keepTail: 1,
    materials: { original: { text: 'o' + n, files: [] }, answer: { text: 'a' + n, files: [] }, rubric: { text: 'r' + n, files: [] } }
  }));
  const norm = W.normalizeWeeklyConfig({ enabled: true, questions });
  const parentCfg = { totalPapers: 85 * 5, offline: { enabled: true, keepTail: 1 }, weekly: norm };
  const parentId = 'parent-2';
  const sessions = {};
  const recordsFor = (key, count) => Array.from({ length: count }, (_, i) => ({
    no: key + '-' + (i + 1), paperKey: key, student: 'S' + (i + 1), siteSubmitted: true, offlineState: 'written'
  }));
  const existing = { '17': [], '18': [], '19': [], '20': [], '21': [] };
  const createdIds = {};
  const makeCallbacks = (runLimit) => {
    const ran = [];
    const create = async (childCfg, q) => {
      assert.equal(existing[q.key].length, 0, '同一题不得重复创建子会话');
      const id = 'c' + q.no;
      sessions[id] = { id, records: [], config: childCfg };
      existing[q.key] = [id];
      createdIds[q.no] = id;
      return { ok: true, childId: id };
    };
    const run = async (created, q) => {
      ran.push(q.no);
      const target = runLimit[q.no] != null ? runLimit[q.no] : 84;
      const cur = sessions[created.childId].records;
      // 模拟过卷：只追加，不覆盖已落盘的卷。
      sessions[created.childId].records = cur.concat(recordsFor(q.key, target - cur.length).map(r => ({ ...r, no: q.key + '-r' + (cur.length + 1 + Number(String(r.no).split('-')[1]) - 1) })));
      return { ok: true };
    };
    return {
      ran,
      opts: {
        raw: norm, parentId, parentConfig: parentCfg, existingChildren: existing,
        openChild: async (childId, q) => ({ ok: true, childId, link: { parentId } }),
        createChild: create, runChild: run,
        readChild: async (c) => sessions[c.childId].records
      }
    };
  };
  // 第一次：第17、18题收满；第19题收50份后中断；第20、21题不得创建。
  const first = makeCallbacks({ '19': 50 });
  const out1 = await W.collectQuestionsInOrder(first.opts);
  assert.equal(out1.ok, false);
  assert.equal(out1.reason, 'collection-interrupted');
  assert.deepEqual(first.ran, ['17', '18', '19']);
  assert.deepEqual(out1.lanes.map(l => l.collected), [84, 84, 50]);
  assert.equal(existing['20'].length, 0);
  assert.equal(existing['21'].length, 0);
  assert.equal(sessions['c17'].records.length, 84);
  assert.equal(sessions['c18'].records.length, 84);
  assert.equal(sessions['c19'].records.length, 50);
  // 重启续跑：17、18 跳过；19 继续补到 84 且复用同一个子会话；20、21 随后创建并收满。
  const second = makeCallbacks({ '19': 84 });
  const out2 = await W.collectQuestionsInOrder(second.opts);
  assert.equal(out2.ok, true);
  assert.equal(out2.allCollected, true);
  assert.deepEqual(second.ran, ['19', '20', '21']);
  assert.deepEqual(out2.lanes.map(l => l.collected), [84, 84, 84, 84, 84]);
  assert.equal(existing['19'].length, 1, '第19题续跑复用原会话');
  assert.equal(sessions['c19'].records.length, 84);
});
