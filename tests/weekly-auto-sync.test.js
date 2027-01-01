'use strict';
// 周测结果自动入账：子会话 saveSession 落盘后，把已判待写回(graded)的结果幂等汇入父任务账本。
// 覆盖：静态接线、真实 config.weeklyParent 归属、签名去重、新增结果、老师改分时待写回结果更新、
// 已发出/已写回结果出现分数冲突不覆盖、
// 非周测/停用/归档/缺父任务不写账本、旧顶层归属兼容。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const SRC = path.join(__dirname, '..', '02-旧软件-稳定版');
const main = fs.readFileSync(path.join(SRC, 'main.js'), 'utf8');
const WeeklyMode = require(path.join(SRC, 'src', 'grading', 'weekly-mode.js'));
const OfflinePaths = require(path.join(SRC, 'src', 'grading', 'offline-paths.js'));
const WeeklyLedger = require(path.join(SRC, 'src', 'grading', 'weekly-ledger.js'));

const RAW = { enabled: true, questions: [
  { no: '17', title: '17题', totalPapers: 4, keepTail: 1, fullScore: 20, rubric: '17标准' },
  { no: '18', title: '18题', totalPapers: 3, keepTail: 1, fullScore: 10, rubric: '18标准' }
] };

function slice() {
  const start = main.indexOf('const WEEKLY_LEDGER_SYNC_MEMO = new Map();');
  const end = main.indexOf('function saveSession(s) {', start);
  assert.ok(start > 0 && end > start, 'main.js 应包含周测自动入账块');
  return main.slice(start, end);
}
function harness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-auto-sync-'));
  const sessionsDir = path.join(dir, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  let ledgerCalls = 0;
  const ledgerWrap = { createWeeklyLedger: (opts) => { ledgerCalls++; return WeeklyLedger.createWeeklyLedger(opts); }, syncGradedResults: WeeklyLedger.syncGradedResults };
  const ctx = {
    WeeklyMode, WeeklyLedger: ledgerWrap, fs, path,
    sessionPath: (id) => path.join(sessionsDir, OfflinePaths.safeName(id) + '.json'),
    readJson: (file, dflt) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return dflt; } },
    offlinePaths: (s) => OfflinePaths.resolveOfflinePaths(s, { userDir: dir, sessionsDir })
  };
  vm.runInNewContext(slice(), ctx, { filename: 'main-weekly-auto-sync-slice.js' });
  const writeSession = (s) => fs.writeFileSync(path.join(sessionsDir, OfflinePaths.safeName(s.id) + '.json'), JSON.stringify(s), 'utf8');
  return { dir, sessionsDir, ctx, writeSession, calls: () => ledgerCalls };
}
function ledgerFileOf(h, parentId) { return path.join(h.sessionsDir, OfflinePaths.safeName(parentId), 'weekly', 'ledger.json'); }
function ledgerJson(h, parentId) { return JSON.parse(fs.readFileSync(ledgerFileOf(h, parentId), 'utf8')); }
function resultsOf(h, parentId, key) {
  const q = ledgerJson(h, parentId).questions.find(x => x.key === key);
  return q ? q.results : [];
}
function parent(id, extra) { return { id, config: { weekly: RAW }, records: [], ...(extra || {}) }; }
function child17(id, records, extra) {
  return {
    id,
    config: { weeklyParent: { parentId: 'P1', questionKey: '17', questionNo: '17' } },
    records,
    ...(extra || {})
  };
}
const GRADED_17 = [
  { no: '17-01', paperKey: '17', offlineState: 'graded', offlineScore: 18 },
  { no: '17-02', paperKey: '17', offlineState: 'graded', offlineScore: 15 },
  { no: '17-03', paperKey: '17', offlineState: 'pending' },
  { no: '17-04', paperKey: '17', offlineState: 'rescored', offlineScore: 12, offlineProof: { kind: 'writeback' } }
];

test('静态接线：saveSession 先按会话作用域落盘，再自动入账父任务账本且异常不外泄', () => {
  assert.match(main, /const WEEKLY_LEDGER_SYNC_MEMO = new Map\(\);(?:(?!function autoSyncParentWeeklyLedger)[\s\S])*?function autoSyncParentWeeklyLedger\(s\) \{/);
  assert.match(main, /function saveSession\(s\) \{\s*const saved = withOfflinePaths\(s, \(\) => saveSessionScoped\(s\)\);\s*try \{ autoSyncParentWeeklyLedger\(s\); \} catch \(e\) \{\}\s*return saved;\s*\}/);
  const autoPos = main.indexOf('function autoSyncParentWeeklyLedger(s) {');
  const savePos = main.indexOf('function saveSession(s) {', autoPos);
  assert.ok(autoPos > 0 && savePos > autoPos, 'autoSyncParentWeeklyLedger 必须在 saveSession 之前定义');
});

test('真实 config.weeklyParent 子会话：saveSession 后自动把 graded 结果写入父任务账本（只写账本、不碰父会话）', () => {
  const h = harness();
  try {
    const p = parent('P1');
    const c = child17('c17', GRADED_17);
    h.writeSession(p); h.writeSession(c);
    const before = fs.readFileSync(path.join(h.sessionsDir, 'P1.json'), 'utf8');
    assert.equal(h.ctx.autoSyncParentWeeklyLedger(c), true);
    const file = ledgerFileOf(h, 'P1');
    assert.ok(fs.existsSync(file), '账本应落在 sessions/P1/weekly/ledger.json');
    assert.deepEqual(Object.keys(ledgerJson(h, 'P1')).sort(), ['parentId', 'questions', 'updatedAt', 'version']);
    assert.equal(ledgerJson(h, 'P1').parentId, 'P1');
    const rs = resultsOf(h, 'P1', '17');
    assert.deepEqual(rs.map(r => [String(r.no), r.score, r.status]).sort(), [['17-01', 18, 'pending'], ['17-02', 15, 'pending']]);
    assert.equal(fs.existsSync(path.join(h.dir, 'offline', 'ledger.json')), false, '不能落回旧单题公共目录');
    assert.equal(fs.existsSync(path.join(h.sessionsDir, 'c17', 'weekly', 'ledger.json')), false, '子会话自己不得有账本');
    assert.equal(fs.readFileSync(path.join(h.sessionsDir, 'P1.json'), 'utf8'), before, '自动入账不改父会话文件');
    assert.equal(h.calls(), 1);
  } finally { fs.rmSync(h.dir, { recursive: true, force: true }); }
});

test('旧顶层 weeklyParent 归属同样自动入账；不同题的 graded 结果不进本题', () => {
  const h = harness();
  try {
    h.writeSession(parent('P1'));
    const c18 = {
      id: 'c18',
      weeklyParent: { parentId: 'P1', questionKey: '18', questionNo: '18' },
      records: [{ no: '18-01', offlineState: 'graded', offlineScore: 7 }]
    };
    h.writeSession(c18);
    assert.equal(h.ctx.autoSyncParentWeeklyLedger(c18), true);
    assert.deepEqual(resultsOf(h, 'P1', '18').map(r => [String(r.no), r.score, r.status]), [['18-01', 7, 'pending']]);
    // 同一归属下混入带别题 paperKey 的记录：整批被拒（ok=false），不得进任何一题的账
    const mix = {
      id: 'c18-mix',
      weeklyParent: { parentId: 'P1', questionKey: '18', questionNo: '18' },
      records: [{ no: '18-02', paperKey: '17', offlineState: 'graded', offlineScore: 9 }]
    };
    h.writeSession(mix);
    assert.equal(h.ctx.autoSyncParentWeeklyLedger(mix), false);
    assert.deepEqual(resultsOf(h, 'P1', '18').map(r => String(r.no)), ['18-01']);
    assert.deepEqual(resultsOf(h, 'P1', '17'), [], '带着别题 paperKey 的记录应被拒绝');
  } finally { fs.rmSync(h.dir, { recursive: true, force: true }); }
});

test('签名去重：同一子会话结果未变时不再重复读写账本；新增 graded 结果后再次入账', () => {
  const h = harness();
  try {
    h.writeSession(parent('P1'));
    const c = child17('c17', GRADED_17.slice());
    h.writeSession(c);
    assert.equal(h.ctx.autoSyncParentWeeklyLedger(c), true);
    assert.equal(h.calls(), 1);
    assert.equal(h.ctx.autoSyncParentWeeklyLedger(c), false, '未变化时直接跳过');
    assert.equal(h.calls(), 1, '未变化时不应再创建/读写账本');
    const more = { ...c, records: [...c.records, { no: '17-05', paperKey: '17', offlineState: 'graded', offlineScore: 11 }] };
    assert.equal(h.ctx.autoSyncParentWeeklyLedger(more), true);
    assert.equal(h.calls(), 1, '共享同一父任务账本实例，不再重复 create');
    const nos = resultsOf(h, 'P1', '17').map(r => String(r.no)).sort();
    assert.deepEqual(nos, ['17-01', '17-02', '17-05']);
  } finally { fs.rmSync(h.dir, { recursive: true, force: true }); }
});

test('老师改分：尚未发出的 pending 结果自动更新为新分并清零尝试次数，下次保存按新签名跳过', () => {
  const h = harness();
  try {
    h.writeSession(parent('P1'));
    const c = child17('c17', GRADED_17.slice());
    h.writeSession(c);
    assert.equal(h.ctx.autoSyncParentWeeklyLedger(c), true);
    const changed = { ...c, records: c.records.map(r => r.no === '17-02' ? { ...r, offlineScore: 9 } : r) };
    assert.equal(h.ctx.autoSyncParentWeeklyLedger(changed), true, '待写回阶段老师改分可以更新账本');
    assert.equal(h.calls(), 1);
    assert.deepEqual(resultsOf(h, 'P1', '17').map(r => [String(r.no), r.score, r.status, r.attempt]).sort(), [['17-01', 18, 'pending', 0], ['17-02', 9, 'pending', 0]]);
    assert.equal(h.ctx.autoSyncParentWeeklyLedger(changed), false);
    assert.equal(h.calls(), 1, '更新成功记签名，无变化时不再读写账本');
  } finally { fs.rmSync(h.dir, { recursive: true, force: true }); }
});

test('已写回结果出现不同分仍拒绝入账、不覆盖账本，且每次保存继续报告（不记签名）', () => {
  const h = harness();
  try {
    h.writeSession(parent('P1'));
    const c = child17('c17', GRADED_17.slice());
    h.writeSession(c);
    assert.equal(h.ctx.autoSyncParentWeeklyLedger(c), true);
    const file = ledgerFileOf(h, 'P1');
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    const done = j.questions.find(x => x.key === '17').results.find(x => String(x.no) === '17-02');
    done.status = 'written';
    done.attempt = 1;
    done.proof = { kind: 'test-readback' };
    fs.writeFileSync(file, JSON.stringify(j), 'utf8');
    // 模拟外部进程/手工改写账本：共享缓存需要能让测试主动失效一次
    vm.runInContext('WEEKLY_LEDGER_INSTANCES.clear()', h.ctx);
    const changed = { ...c, records: c.records.map(r => r.no === '17-02' ? { ...r, offlineScore: 9 } : r) };
    assert.equal(h.ctx.autoSyncParentWeeklyLedger(changed), false, '写回确认后的分数冲突仍返回 false');
    assert.equal(h.calls(), 2);
    assert.deepEqual(resultsOf(h, 'P1', '17').map(r => [String(r.no), r.score, r.status]).sort(), [['17-01', 18, 'pending'], ['17-02', 15, 'written']], '已写回分数不得被覆盖');
    assert.equal(h.ctx.autoSyncParentWeeklyLedger(changed), false);
    assert.equal(h.calls(), 2, '共享同一父任务账本实例，冲突不记签名，下次保存仍会再次报告');
    assert.deepEqual(resultsOf(h, 'P1', '17').map(r => [String(r.no), r.score, r.status]).sort(), [['17-01', 18, 'pending'], ['17-02', 15, 'written']]);
  } finally { fs.rmSync(h.dir, { recursive: true, force: true }); }
});

test('非周测子会话 / 归档子会话 / 缺父任务 / 停用或归档的父任务：一律不写账本也不抛错', () => {
  const h = harness();
  try {
    const graded = [{ no: 'L-01', offlineState: 'graded', offlineScore: 8 }];
    // 旧单题会话（无任何归属）
    const legacy = { id: 'legacy', config: {}, records: graded };
    h.writeSession(legacy);
    assert.equal(h.ctx.autoSyncParentWeeklyLedger(legacy), false);
    assert.equal(fs.existsSync(path.join(h.dir, 'offline')), false);
    // 归档子会话
    const archived = child17('c-arch', graded, { archived: true });
    h.writeSession(archived);
    assert.equal(h.ctx.autoSyncParentWeeklyLedger(archived), false);
    // 有归属但父任务文件不存在
    const orphan = { id: 'c-orphan', config: { weeklyParent: { parentId: 'P-missing', questionKey: '17', questionNo: '17' } }, records: [{ no: '17-09', paperKey: '17', offlineState: 'graded', offlineScore: 3 }] };
    h.writeSession(orphan);
    assert.equal(h.ctx.autoSyncParentWeeklyLedger(orphan), false);
    assert.equal(fs.existsSync(ledgerFileOf(h, 'P-missing')), false);
    // 停用周测的父任务
    h.writeSession({ id: 'P-off', config: { weekly: { enabled: false, questions: [] } }, records: [] });
    const cOff = { id: 'c-off', config: { weeklyParent: { parentId: 'P-off', questionKey: '17', questionNo: '17' } }, records: [{ no: '17-10', paperKey: '17', offlineState: 'graded', offlineScore: 4 }] };
    h.writeSession(cOff);
    assert.equal(h.ctx.autoSyncParentWeeklyLedger(cOff), false);
    assert.equal(fs.existsSync(ledgerFileOf(h, 'P-off')), false);
    // 已归档的父任务
    h.writeSession(parent('P-arch', { archived: true }));
    const cArch = { id: 'c-parch', config: { weeklyParent: { parentId: 'P-arch', questionKey: '17', questionNo: '17' } }, records: [{ no: '17-11', paperKey: '17', offlineState: 'graded', offlineScore: 5 }] };
    h.writeSession(cArch);
    assert.equal(h.ctx.autoSyncParentWeeklyLedger(cArch), false);
    assert.equal(fs.existsSync(ledgerFileOf(h, 'P-arch')), false);
    // 没有 graded 结果（只有 pending/rescored）也不创建账本
    h.writeSession(parent('P-empty'));
    const cEmpty = { id: 'c-empty', config: { weeklyParent: { parentId: 'P-empty', questionKey: '17', questionNo: '17' } }, records: [{ no: '17-12', paperKey: '17', offlineState: 'pending' }] };
    h.writeSession(cEmpty);
    assert.equal(h.ctx.autoSyncParentWeeklyLedger(cEmpty), false);
    assert.equal(fs.existsSync(ledgerFileOf(h, 'P-empty')), false);
    assert.equal(h.calls(), 0, '上述情况都不应触碰账本');
  } finally { fs.rmSync(h.dir, { recursive: true, force: true }); }
});
