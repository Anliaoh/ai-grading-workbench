'use strict';
// 改版门槛（剩余项④的一部分）：材料/标准版本与子会话出生时快照不一致的旧子会话，
// 汇总不计数、恢复不续跑、已判成绩不入账、写回/回读对账/评分池轮询也不接管；
// 两侧都未登记版本的旧数据保持原行为。全部为隔离数据/纯函数/VM 静态检查。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const ROOT = path.join(__dirname, '..', '02-旧软件-稳定版');
const WeeklyMode = require(path.join(ROOT, 'src', 'grading', 'weekly-mode.js'));
const { createWeeklyLedger, syncGradedResults } = require(path.join(ROOT, 'src', 'grading', 'weekly-ledger.js'));

// 第17题登记了材料/标准版本；第18题保持老配置（两个版本字段都空）。
const RAW = { enabled: true, questions: [
  { no: '17', title: '17题', totalPapers: 4, keepTail: 1, fullScore: 20, rubric: '17标准', materialsVersion: 'v2', standardVersion: '2026.2' },
  { no: '18', title: '18题', totalPapers: 3, keepTail: 1, fullScore: 10, rubric: '18标准' }
] };

function child(id, link, records) {
  return { id, config: { weekly: { enabled: false, questions: [] }, weeklyParent: link }, records: records || [] };
}
function submitted(no, n) {
  const rows = [];
  for (let i = 0; i < n; i++) rows.push({ no: no + '-' + i, siteSubmitState: 'submitted', collectCount: i + 1 });
  return rows;
}
function link17(questionKey, materialsVersion, standardVersion) {
  const link = { parentId: 'P1', questionKey, questionNo: questionKey };
  if (materialsVersion) link.materialsVersion = materialsVersion;
  if (standardVersion) link.standardVersion = standardVersion;
  return link;
}
function link18(materialsVersion) {
  const link = { parentId: 'P1', questionKey: '18', questionNo: '18' };
  if (materialsVersion) link.materialsVersion = materialsVersion;
  return link;
}

// 真实父任务+子会话集合：17题有版本匹配的新子会话和旧版本子会话；18题有未登记版本的旧子会话和私自带版本号的异常子会话。
function sessions() {
  return [
    { id: 'P1', config: { weekly: { enabled: true, questions: [] } }, records: [] },
    child('c17-old', link17('17', 'v1', '2026.2'), submitted('old', 4)),
    child('c17-new', link17('17', 'v2', '2026.2'), submitted('new', 2)),
    child('c18-bare', link18(''), submitted('bare', 1)),
    child('c18-extra', link18('m1'), submitted('extra', 2)),
    child('other', { parentId: 'P2', questionKey: '17', questionNo: '17', materialsVersion: 'v2', standardVersion: '2026.2' }, submitted('other', 4))
  ];
}

test('weeklyVersionConflict：只有两侧版本完全一致（或两侧都未登记）才放行，缺失/不同都算改版', () => {
  const q = { key: '17', materialsVersion: 'v2', standardVersion: '2026.2' };
  assert.equal(WeeklyMode.weeklyVersionConflict(q, { materialsVersion: ' v2 ', standardVersion: '2026.2' }), null);
  assert.equal(WeeklyMode.weeklyVersionConflict({ key: '18' }, {}), null);
  assert.deepEqual(WeeklyMode.weeklyVersionConflict(q, { materialsVersion: 'v1', standardVersion: '2026.2' }), [{ field: 'materialsVersion', configured: 'v2', recorded: 'v1' }]);
  assert.deepEqual(WeeklyMode.weeklyVersionConflict(q, { materialsVersion: 'v2', standardVersion: '2026.1' }), [{ field: 'standardVersion', configured: '2026.2', recorded: '2026.1' }]);
  assert.deepEqual(WeeklyMode.weeklyVersionConflict(q, { materialsVersion: 'v1', standardVersion: '2026.1' }), [
    { field: 'materialsVersion', configured: 'v2', recorded: 'v1' },
    { field: 'standardVersion', configured: '2026.2', recorded: '2026.1' }
  ]);
  // 父任务登记了版本而旧子会话没登记（或父任务清掉版本而旧子会话仍带着）都拒绝复用，避免拿旧材料/旧标准重判。
  assert.deepEqual(WeeklyMode.weeklyVersionConflict(q, {}), [
    { field: 'materialsVersion', configured: 'v2', recorded: '' },
    { field: 'standardVersion', configured: '2026.2', recorded: '' }
  ]);
  assert.deepEqual(WeeklyMode.weeklyVersionConflict({ key: '18' }, { materialsVersion: 'v1' }), [{ field: 'materialsVersion', configured: '', recorded: 'v1' }]);
});

test('aggregateWeeklyProgress 改版门槛：旧版本子会话不计数不进 children，只进 staleChildren 提示', () => {
  const out = WeeklyMode.aggregateWeeklyProgress(RAW, 'P1', sessions());
  assert.equal(out.ok, true);
  assert.equal(out.lanes.length, 2);
  assert.equal(out.lanes[0].collected, 2);
  assert.equal(out.lanes[0].target, 3);
  assert.equal(out.lanes[0].ready, false);
  assert.deepEqual([...out.lanes[0].children], ['c17-new']);
  assert.deepEqual(out.lanes[0].staleChildren, [{ childId: 'c17-old', conflicts: [{ field: 'materialsVersion', configured: 'v2', recorded: 'v1' }] }]);
  // 第18题两侧都未登记版本：老行为不受影响；但私自记了版本的子会话仍被拒。
  assert.equal(out.lanes[1].collected, 1);
  assert.equal(out.lanes[1].target, 2);
  assert.deepEqual([...out.lanes[1].children], ['c18-bare']);
  assert.deepEqual(out.lanes[1].staleChildren, [{ childId: 'c18-extra', conflicts: [{ field: 'materialsVersion', configured: '', recorded: 'm1' }] }]);
  // 其他父任务的子会话不出现在任何一路里。
  assert.ok(!out.lanes.some(l => (l.children || []).includes('other')));
});

test('existingWeeklyChildren 改版门槛：可续跑 childIds 只含版本一致子会话，旧版本进 staleChildren 且不参与已收进度', () => {
  const out = WeeklyMode.existingWeeklyChildren(RAW, 'P1', sessions());
  assert.equal(out.ok, true);
  assert.equal(out.lanes.length, 2);
  assert.deepEqual([...out.lanes[0].childIds], ['c17-new']);
  assert.equal(out.lanes[0].collected, 2);
  assert.equal(out.lanes[0].ready, false);
  assert.deepEqual(out.lanes[0].staleChildren, [{ childId: 'c17-old', conflicts: [{ field: 'materialsVersion', configured: 'v2', recorded: 'v1' }] }]);
  assert.deepEqual([...out.lanes[1].childIds], ['c18-bare']);
  assert.equal(out.lanes[1].collected, 1);
  assert.deepEqual(out.lanes[1].staleChildren, [{ childId: 'c18-extra', conflicts: [{ field: 'materialsVersion', configured: '', recorded: 'm1' }] }]);
});

test('collectQuestionsInOrder 运行时兜底：调用方即使传入改版前的旧子会话，也绝不续跑/新建', async () => {
  const calls = { open: 0, create: 0, run: 0, lanes: [] };
  const out = await WeeklyMode.collectQuestionsInOrder({
    raw: RAW, parentId: 'P1', parentConfig: {},
    existingChildren: { 17: ['c17-old'] },
    async openChild(id) {
      calls.open++;
      return { ok: true, childId: id, link: link17('17', 'v1', '2026.2') };
    },
    async createChild() { calls.create++; return { ok: true, childId: 'never' }; },
    async runChild() { calls.run++; return { ok: true }; },
    async readChild() { return submitted('old', 4); },
    async onLane(lane) { calls.lanes.push(lane); }
  });
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'question-version-changed');
  assert.match(out.error, /第17题的材料\/标准版本已变更/);
  assert.equal(calls.open, 1);
  assert.equal(calls.create, 0);
  assert.equal(calls.run, 0);
  assert.equal(calls.lanes.length, 1);
  assert.equal(out.lanes.length, 1);
  assert.equal(out.lanes[0].childId, 'c17-old');
  assert.equal(out.lanes[0].ready, false);
  assert.deepEqual(out.lanes[0].versionConflicts, [{ field: 'materialsVersion', configured: 'v2', recorded: 'v1' }]);
});

test('collectQuestionsInOrder 版本一致时照旧续跑；openChild 不返回 link 的调用方维持旧行为', async () => {
  const calls = { create: 0, run: 0, opened: [] };
  const reads = {};
  const out = await WeeklyMode.collectQuestionsInOrder({
    raw: RAW, parentId: 'P1', parentConfig: {},
    existingChildren: { 17: ['c17-new'], 18: ['c18-bare'] },
    async openChild(id) {
      calls.opened.push(id);
      if (id === 'c17-new') return { ok: true, childId: id, link: link17('17', 'v2', '2026.2') };
      return { ok: true, childId: id, link: link18('') };
    },
    async createChild() { calls.create++; return { ok: true, childId: 'never' }; },
    async runChild() { calls.run++; return { ok: true }; },
    async readChild(arg) {
      const id = arg && arg.childId;
      reads[id] = (reads[id] || 0) + 1;
      // 第17题第一次只读到1份已提交（未收满）→ 续跑后再读到3份达到目标；第18题已收满直接跳过。
      if (id === 'c17-new') return submitted('new', reads[id] === 1 ? 1 : 3);
      return submitted('bare', 2);
    }
  });
  assert.equal(out.ok, true);
  assert.equal(calls.create, 0);
  assert.equal(calls.run, 1);
  assert.deepEqual(calls.opened, ['c17-new', 'c18-bare']);
  assert.equal(out.lanes[0].resumed, true);
  assert.equal(out.lanes[0].ready, true);
  assert.equal(out.lanes[0].skipped, undefined);
  assert.equal(out.lanes[1].resumed, true);
  assert.equal(out.lanes[1].skipped, true);
  assert.equal(out.lanes[1].ready, true);

  // 尚未返回 link 的既有调用方（以及旧的、无版本字段的子会话）不被版本门槛误杀。
  const legacyRaw = { enabled: true, questions: [
    { no: '17', title: '17题', totalPapers: 3, keepTail: 1 },
    { no: '18', title: '18题', totalPapers: 3, keepTail: 1 }
  ] };
  const legacy = { create: 0, run: 0 };
  let legacyReads = 0;
  const out2 = await WeeklyMode.collectQuestionsInOrder({
    raw: legacyRaw, parentId: 'P1', parentConfig: {},
    existingChildren: { 17: ['old-child'] },
    async openChild(id) { return { ok: true, childId: id }; },
    async createChild() { legacy.create++; return { ok: true, childId: 'never' }; },
    async runChild() { legacy.run++; return { ok: true }; },
    async readChild() { legacyReads++; return submitted('old', legacyReads === 1 ? 1 : 2); }
  });
  assert.equal(out2.ok, true);
  assert.equal(out2.lanes[0].childId, 'old-child');
  assert.equal(legacy.create, 1);
  assert.equal(legacy.run, 2);
  assert.equal(out2.lanes[0].resumed, true);
});

test('syncGradedResults 改版门槛：版本不一致子会话里的已判成绩不入账，匹配版本的照常入账', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-version-gate-'));
  const file = path.join(dir, 'weekly', 'ledger.json');
  try {
    const ledger = createWeeklyLedger({ raw: RAW, file, parentId: 'P1' });
    assert.equal(ledger.ok, true);
    const rows = [
      { id: 'P1', config: { weekly: { enabled: true, questions: [] } }, records: [] },
      child('c17-old', link17('17', 'v1', '2026.2'), [
        { no: '17-old-01', paperKey: '17', offlineState: 'graded', offlineScore: 18 }
      ]),
      child('c17-new', link17('17', 'v2', '2026.2'), [
        { no: '17-new-01', paperKey: '17', offlineState: 'graded', offlineScore: 15 }
      ]),
      child('c18-bare', link18(''), [
        { no: '18-bare-01', offlineState: 'graded', offlineScore: 7 }
      ]),
      child('c18-extra', link18('m1'), [
        { no: '18-extra-01', offlineState: 'graded', offlineScore: 9 }
      ])
    ];
    const out = syncGradedResults(ledger, { raw: RAW, parentId: 'P1', sessions: rows });
    assert.equal(out.ok, true);
    assert.equal(out.applied, 2);
    assert.equal(out.registered, 2);
    assert.equal(out.staleSkipped, 2);
    assert.deepEqual(out.conflicts, []);
    assert.deepEqual(out.rejected, []);
    assert.deepEqual(out.staleChildren.map(x => [x.childId, x.questionKey, x.conflicts]), [
      ['c17-old', '17', [{ field: 'materialsVersion', configured: 'v2', recorded: 'v1' }]],
      ['c18-extra', '18', [{ field: 'materialsVersion', configured: '', recorded: 'm1' }]]
    ]);
    assert.equal(ledger.status('17', '17-old-01').code, 'result-not-found');
    assert.equal(ledger.status('18', '18-extra-01').code, 'result-not-found');
    assert.equal(ledger.status('17', '17-new-01').ok, true);
    assert.equal(ledger.status('18', '18-bare-01').ok, true);
    assert.deepEqual(ledger.pending('17').list.map(x => [x.no, x.score, x.status]), [['17-new-01', 15, 'pending']]);
    assert.deepEqual(ledger.pending('18').list.map(x => [x.no, x.score, x.status]), [['18-bare-01', 7, 'pending']]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('collectWeeklyChildSessionsForWriteback 按父任务当前版本过滤：写回、回读对账、评分池轮询都不接管旧子会话', () => {
  const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  const begin = main.indexOf('function loadWeeklySessionsCached() {');
  const endMark = '// 智学网受控窗口的写回、回读对账、维护周期共用站点单飞锁';
  const end = main.indexOf(endMark, begin);
  assert.ok(begin > 0 && end > begin, 'main.js 里应能找到 collectWeeklyChildSessionsForWriteback 及其后标记');
  const block = main.slice(begin, end);
  const byName = {};
  for (const s of sessions()) byName[s.id + '.json'] = s;
  const ctx = {
    WeeklyMode,
    ipcMain: { handle: () => {} },
    _weeklyPlanSessionCache: new Map(),
    SESSIONS_DIR: 'S',
    fs: { existsSync: () => true, readdirSync: () => Object.keys(byName), statSync: () => ({ mtimeMs: 1, size: 1 }) },
    readJson: file => byName[String(file).split('/').pop()] || null,
    backfillWeeklyIdentity: () => {},
    path: { join: (...parts) => parts.join('/') }
  };
  vm.runInNewContext(block, ctx);
  const ids = Array.from(ctx.collectWeeklyChildSessionsForWriteback('P1', RAW), c => c.id).sort();
  assert.deepEqual(ids, ['c17-new', 'c18-bare']);
  // 其他父任务的子会话即便版本一致也不能被当前父任务接管。
  const other = Array.from(ctx.collectWeeklyChildSessionsForWriteback('P2', RAW), c => c.id);
  assert.deepEqual(other, ['other']);
});

test('接线静态检查：三处调用都传父任务当前 weekly；plan 透出 staleChildren；前端 openChild 返回版本链接', () => {
  const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  const calls = main.match(/collectWeeklyChildSessionsForWriteback\(s\.id, s\.config\.weekly\)/g) || [];
  assert.equal(calls.length, 4, '写回取清单/逐份重读清单/回读对账/评分池轮询都要传父任务当前 weekly 配置');
  assert.ok(!/collectWeeklyChildSessionsForWriteback\(s\.id\)/.test(main), '不应残留不传版本配置的旧调用');
  assert.ok(main.includes('...(Array.isArray(x.staleChildren) && x.staleChildren.length ? { staleChildren: x.staleChildren } : {}),'));
  const app = fs.readFileSync(path.join(ROOT, 'src', 'app.js'), 'utf8');
  const openAt = app.indexOf('openChild: async (childId, q) => {');
  assert.ok(openAt > 0);
  const openBlock = app.slice(openAt, openAt + 1400);
  assert.ok(openBlock.includes('const rr = await window.api.sessionSummary();'));
  assert.ok(openBlock.includes('link = WeeklyMode.weeklyParentOf(rr.session) || null;'));
  assert.ok(openBlock.includes('return { ok: true, childId, link: link || undefined };'));
});
