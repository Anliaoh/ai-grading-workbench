// 晚安测试必须接回正式任务：28 份上进真实零分占位是已发生过卷，
// 不是可丢弃的本地缓存。用真实 main.js 提取出的合并函数验证接线规则。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..', '02-旧软件-稳定版');
const MAIN = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
const start = MAIN.indexOf('function mergeAbandonedSameQuestionSessions(s) {');
const end = MAIN.indexOf("\nipcMain.handle('session-new'", start);
assert.ok(start > 0 && end > start, '必须能从真实主进程源找到合并函数');
// 主函数最外层用 catch 返回0保护正式运行；测试时把该兜底改成直接抛出，
// 否则一次桩遗漏只会伪装成“没有可合并的旧任务”。
const source = MAIN.slice(start, end).replace('} catch (e) { return 0; }', '} catch (e) { throw e; }');
const prepareStart = MAIN.indexOf('function prepareCurrentTaskForNewTaskCarryover() {');
const prepareEnd = MAIN.indexOf('\n// 新建改卷任务：清掉上次的科目', prepareStart);
assert.ok(prepareStart > 0 && prepareEnd > prepareStart, '必须能从真实主进程源找到新建任务结转准备函数');
const prepareSource = MAIN.slice(prepareStart, prepareEnd);

function harness() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sipd-carry-'));
  const sessions = path.join(base, 'sessions');
  fs.mkdirSync(sessions);
  const images = id => path.join(base, 'images', id);
  const safeName = s => String(s).replace(/[^\w\u4e00-\u9fff-]+/g, '_');
  const readJson = (p, fallback) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return fallback; } };
  const writeJson = (p, o) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(o)); return o; };
  const CURRENT_FILE = path.join(base, 'current-session.json');
  const sessionPath = id => path.join(sessions, safeName(id) + '.json');
  const ctx = vm.createContext({
    fs, path, SESSIONS_DIR: sessions, URL, safeName, readJson, writeJson,
    CURRENT_FILE, sessionPath, sessionImagesDirFor: images, sessionForDisk: o => o,
  });
  const merge = vm.runInContext('(' + source + ')', ctx);
  const prepare = vm.runInContext('(' + prepareSource + ')', ctx);
  const put = o => writeJson(path.join(sessions, safeName(o.id) + '.json'), o);
  return { base, merge, prepare, put, images, CURRENT_FILE, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}
const sipdCfg = { siteUrl: 'https://www.sipd.cn/', subject: '生物', teacher: '王宇航', selectedTaskNo: '20（3-4）', siteReadCount: 28 };
const rec = (i, extra = {}) => ({ no: '42' + String(1000000 + i), paperTitle: '第20（3-4）', siteSubmitState: 'submitted', offlineState: 'wait', score: 0, imageFile: `p${i}.png`, ...extra });
const fresh = (id, cfg = sipdCfg) => ({ id, phase: 'trial', config: { ...cfg }, records: [] });

test('上进真实过卷的28份零分占位接进同站同科同题的新任务，并保留原记录与原卷', () => {
  const h = harness();
  try {
    const old = { id: 'tonight-sipd', phase: 'archived', archived: true, carryoverPending: true,
      config: { ...sipdCfg }, records: Array.from({ length: 28 }, (_, i) => rec(i)) };
    h.put(old);
    fs.mkdirSync(h.images(old.id), { recursive: true });
    for (let i = 0; i < 28; i++) fs.writeFileSync(path.join(h.images(old.id), `p${i}.png`), 'page-' + i);
    const next = fresh('tomorrow-new');
    assert.equal(h.merge(next), 28);
    assert.equal(next.records.length, 28);
    assert.deepEqual(next.records.map(r => r.no), old.records.map(r => r.no));
    assert.ok(next.records.every(r => r.siteSubmitState === 'submitted' && r.offlineState === 'wait' && r.score === 0));
    assert.equal(next.config.siteReadCount, 28);
    const oldDisk = JSON.parse(fs.readFileSync(path.join(h.base, 'sessions', 'tonight-sipd.json'), 'utf8'));
    assert.equal(oldDisk.carryoverPending, false);
    assert.ok(oldDisk.carryoverConsumedAt);
    assert.equal(oldDisk.mergedInto, 'tomorrow-new');
    assert.equal(fs.readFileSync(path.join(h.images('tomorrow-new'), 'p27.png'), 'utf8'), 'page-27');
  } finally { h.cleanup(); }
});

test('明确交接只搬真实submitted/wait零分占位；待定、已判真分、unknown不混入', () => {
  const h = harness();
  try {
    const old = { id: 'tonight', archived: true, carryoverPending: true, config: { ...sipdCfg }, records: [
      rec(1), rec(2),
      rec(3, { offlineState: 'rescored', score: 5 }),
      rec(4, { offlineState: 'undecided', siteSubmitState: 'unknown', score: null }),
    ] };
    h.put(old);
    const next = fresh('new');
    assert.equal(h.merge(next), 2);
    assert.deepEqual(next.records.map(r => r.no), [rec(1).no, rec(2).no]);
  } finally { h.cleanup(); }
});

test('普通归档、异站、异科、异题都不偷搬；一次性交接不会重复灌入下一场', () => {
  const h = harness();
  try {
    h.put({ id: 'ordinary-archived', archived: true, config: { ...sipdCfg }, records: [rec(1)] });
    h.put({ id: 'other-site', archived: true, carryoverPending: true, config: { ...sipdCfg, siteUrl: 'https://www.zhixue.com/' }, records: [rec(2)] });
    h.put({ id: 'other-subject', archived: true, carryoverPending: true, config: { ...sipdCfg, subject: '化学' }, records: [rec(3)] });
    h.put({ id: 'other-q', archived: true, carryoverPending: true, config: { ...sipdCfg, selectedTaskNo: '19' }, records: [rec(4, { paperTitle: '第19题' })] });
    const one = fresh('one');
    assert.equal(h.merge(one), 0);
    const right = { id: 'right', archived: true, carryoverPending: true, config: { ...sipdCfg }, records: [rec(9)] };
    h.put(right);
    const two = fresh('two');
    assert.equal(h.merge(two), 1);
    const three = fresh('three');
    assert.equal(h.merge(three), 0);
    assert.equal(three.records.length, 0);
  } finally { h.cleanup(); }
});

test('原有智学同场未完成会话的补回语义保留', () => {
  const h = harness();
  try {
    const old = { id: 'old-zx', phase: 'trial', config: { siteUrl: 'https://www.zhixue.com/', subject: '生物', selectedTaskNo: '18', examTaskId: 'exam-1' },
      records: [{ no: 'a', paperTitle: '第18题', siteSubmitState: 'submitted', offlineState: 'rescored', score: 5 }] };
    h.put(old);
    const next = fresh('next-zx', { siteUrl: 'https://www.zhixue.com/', subject: '生物', selectedTaskNo: '18', examTaskId: 'exam-1' });
    assert.equal(h.merge(next), 1);
    assert.equal(next.records[0].score, 5);
    assert.equal(old.carryoverPending, undefined);
  } finally { h.cleanup(); }
});

test('真实新建任务向导传入空配置时仍接回28份，并恢复正式任务的份数/题号/科目标与收集期', () => {
  const h = harness();
  try {
    const oldCfg = { ...sipdCfg, totalPapers: 937, assignment: [{ no: '20（3-4）', title: '', fullScore: 6 }],
      assignmentConfirmed: true, offline: { enabled: true, lanes: 8, batchSize: 30, keepTail: 3, collectFirst: true } };
    const old = { id: 'tonight-meta', phase: 'archived', archived: true, carryoverPending: true,
      carryoverSite: 'sipd', carryoverQuestion: '20（3-4）', carryoverCount: 28,
      offlinePhase: 'collect', config: oldCfg, records: Array.from({ length: 28 }, (_, i) => rec(i)) };
    h.put(old);
    fs.mkdirSync(h.images(old.id), { recursive: true });
    for (let i = 0; i < 28; i++) fs.writeFileSync(path.join(h.images(old.id), `p${i}.png`), 'page-' + i);
    const next = { id: 'wizard-new', phase: 'trial', offlinePhase: '', config: { siteUrl: '', subject: '', teacher: '', selectedTaskNo: '', totalPapers: 0, siteReadCount: 0, offline: {} }, records: [] };
    assert.equal(h.merge(next), 28);
    assert.equal(next.records.length, 28);
    assert.equal(next.config.siteUrl, 'https://www.sipd.cn/');
    assert.equal(next.config.subject, '生物');
    assert.equal(next.config.teacher, '王宇航');
    assert.equal(next.config.selectedTaskNo, '20（3-4）');
    assert.equal(next.config.totalPapers, 937);
    assert.equal(next.config.siteReadCount, 28);
    assert.equal(next.offlinePhase, 'collect');
    assert.equal(next.config.offline.collectFirst, true);
    assert.equal(next.config.assignment[0].fullScore, 6);
    assert.equal(h.merge({ id: 'later-different', config: { siteUrl: 'https://www.sipd.cn/', subject: '化学', selectedTaskNo: '20（3-4）' }, records: [] }), 0);
  } finally { h.cleanup(); }
});

test('向导第一步直接新建：从当前未归档任务自动标记结转58份，再被新会话一次性接回', () => {
  const h = harness();
  try {
    const oldCfg = { ...sipdCfg, siteReadCount: 58, totalPapers: 937,
      assignment: [{ no: '20（3-4）', title: '', fullScore: 6 }], assignmentConfirmed: true,
      offline: { enabled: true, lanes: 8, batchSize: 30, keepTail: 3, collectFirst: true } };
    const old = { id: 'active-sipd', phase: 'trial', offlinePhase: 'collect', config: oldCfg,
      records: Array.from({ length: 58 }, (_, i) => rec(i)) };
    h.put(old);
    fs.mkdirSync(h.images(old.id), { recursive: true });
    for (let i = 0; i < 58; i++) fs.writeFileSync(path.join(h.images(old.id), `p${i}.png`), 'page-' + i);
    fs.writeFileSync(h.CURRENT_FILE, JSON.stringify({ id: old.id }), 'utf8');
    assert.equal(h.prepare(), 58);
    const marked = JSON.parse(fs.readFileSync(path.join(h.base, 'sessions', 'active-sipd.json'), 'utf8'));
    assert.equal(marked.carryoverPending, true);
    assert.equal(marked.carryoverCount, 58);
    assert.equal(marked.carryoverQuestion, '20（3-4）');
    assert.equal(marked.carryoverSite, 'sipd.cn');
    assert.equal(marked.archived, undefined, '准备阶段只标记，不提前封存旧任务');
    assert.equal(marked.records.length, 58, '标记不增减旧成绩/原卷记录');
    // 模拟 config-new-task 后面清空配置、删除当前指针，再 session-new 生成空白任务。
    fs.unlinkSync(h.CURRENT_FILE);
    const next = { id: 'first-step-new', phase: 'trial', offlinePhase: 'collect',
      config: { siteUrl: '', subject: '', teacher: '', selectedTaskNo: '', totalPapers: 0, siteReadCount: 0,
        assignment: [], assignmentConfirmed: false, offline: { enabled: true, lanes: 8, batchSize: 30, keepTail: 3, collectFirst: true } }, records: [] };
    assert.equal(h.merge(next), 58);
    assert.deepEqual(next.records.map(r => r.no), old.records.map(r => r.no));
    assert.equal(next.config.siteUrl, 'https://www.sipd.cn/');
    assert.equal(next.config.subject, '生物');
    assert.equal(next.config.teacher, '王宇航');
    assert.equal(next.config.selectedTaskNo, '20（3-4）');
    assert.equal(next.config.totalPapers, 937);
    assert.equal(next.config.siteReadCount, 58);
    assert.equal(next.config.offline.collectFirst, true);
    assert.equal(fs.readFileSync(path.join(h.images(next.id), 'p57.png'), 'utf8'), 'page-57');
    const consumed = JSON.parse(fs.readFileSync(path.join(h.base, 'sessions', 'active-sipd.json'), 'utf8'));
    assert.equal(consumed.archived, true);
    assert.equal(consumed.mergedInto, next.id);
    assert.equal(consumed.carryoverPending, false);
    assert.ok(consumed.carryoverConsumedAt);
    const third = fresh('another-new');
    assert.equal(h.merge(third), 0, '一次性交接不能再次灌入第三个任务');
  } finally { h.cleanup(); }
});

test('自动结转只标记当前未归档任务的零分已提交占位；归档、真分、无当前指针均不标记', () => {
  const h = harness();
  try {
    assert.equal(h.prepare(), 0, '没有当前会话不能凭历史文件瞎接');
    const old = { id: 'active-mixed', phase: 'trial', config: { ...sipdCfg, siteReadCount: 4 }, records: [
      rec(1), rec(2),
      rec(3, { offlineState: 'rescored', score: 5 }),
      rec(4, { offlineState: 'undecided', siteSubmitState: 'unknown', score: null }),
    ] };
    h.put(old);
    fs.writeFileSync(h.CURRENT_FILE, JSON.stringify({ id: old.id }), 'utf8');
    assert.equal(h.prepare(), 2, '只统计真实 submitted/wait 零分占位');
    let marked = JSON.parse(fs.readFileSync(path.join(h.base, 'sessions', 'active-mixed.json'), 'utf8'));
    assert.equal(marked.carryoverCount, 2);
    assert.equal(marked.records.length, 4);
    const next = { id: 'new-only-two', phase: 'trial', config: { siteUrl: '', subject: '', selectedTaskNo: '', totalPapers: 0, siteReadCount: 0, offline: {} }, records: [] };
    assert.equal(h.merge(next), 2);
    assert.deepEqual(next.records.map(r => r.no), [rec(1).no, rec(2).no]);
    // 已归档任务即使碰巧仍是当前指针，也不能被当作新任务来源。
    h.put({ id: 'frozen', archived: true, config: { ...sipdCfg }, records: [rec(7)] });
    fs.writeFileSync(h.CURRENT_FILE, JSON.stringify({ id: 'frozen' }), 'utf8');
    assert.equal(h.prepare(), 0);
    const frozen = JSON.parse(fs.readFileSync(path.join(h.base, 'sessions', 'frozen.json'), 'utf8'));
    assert.equal(frozen.carryoverPending, undefined);
  } finally { h.cleanup(); }
});
