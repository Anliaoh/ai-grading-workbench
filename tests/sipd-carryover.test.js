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

function harness() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sipd-carry-'));
  const sessions = path.join(base, 'sessions');
  fs.mkdirSync(sessions);
  const images = id => path.join(base, 'images', id);
  const safeName = s => String(s).replace(/[^\w\u4e00-\u9fff-]+/g, '_');
  const readJson = (p, fallback) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return fallback; } };
  const writeJson = (p, o) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(o)); return o; };
  const ctx = vm.createContext({
    fs, path, SESSIONS_DIR: sessions, URL, safeName, readJson, writeJson,
    sessionImagesDirFor: images, sessionForDisk: o => o,
  });
  const merge = vm.runInContext('(' + source + ')', ctx);
  const put = o => writeJson(path.join(sessions, safeName(o.id) + '.json'), o);
  return { base, merge, put, images, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}
const sipdCfg = { siteUrl: 'https://www.sipd.cn/', subject: '生物', teacher: '教师E', selectedTaskNo: '20（3-4）', siteReadCount: 28 };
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
    assert.equal(next.config.teacher, '教师E');
    assert.equal(next.config.selectedTaskNo, '20（3-4）');
    assert.equal(next.config.totalPapers, 937);
    assert.equal(next.config.siteReadCount, 28);
    assert.equal(next.offlinePhase, 'collect');
    assert.equal(next.config.offline.collectFirst, true);
    assert.equal(next.config.assignment[0].fullScore, 6);
    assert.equal(h.merge({ id: 'later-different', config: { siteUrl: 'https://www.sipd.cn/', subject: '化学', selectedTaskNo: '20（3-4）' }, records: [] }), 0);
  } finally { h.cleanup(); }
});

test('智学同师同科同份数、examId为空时按卷内实际题号接回最新同题历史，不接错题或别的老师', () => {
  const h = harness();
  try {
    const cfg = { siteUrl: 'https://www.zhixue.com/', subject: '生物学', teacher: '教师D', totalPapers: 79 };
    const old17 = {
      id: 'old-zx-17', phase: 'trial', createdAt: '2026-12-24T11:00:50.831Z',
      config: { ...cfg, selectedTaskNo: '18', examTaskId: 'old-zx-17' },
      records: Array.from({ length: 79 }, (_, i) => ({ no: '17-' + i, paperTitle: '第17题', score: 3, offlineState: 'rescored' }))
    };
    const old18 = {
      id: 'old-zx-18', phase: 'trial', createdAt: '2026-12-24T12:45:37.832Z',
      config: { ...cfg, selectedTaskNo: '18', examTaskId: 'old-zx-17' },
      records: Array.from({ length: 79 }, (_, i) => ({ no: '18-' + i, paperTitle: '第18题', score: 2, offlineState: 'rescored' }))
    };
    const wrongTeacher = {
      id: 'other-teacher', phase: 'trial', createdAt: '2026-12-24T13:45:37.832Z',
      config: { ...cfg, teacher: '教师E', selectedTaskNo: '17', examTaskId: 'other-teacher' },
      records: [{ no: 'x-1', paperTitle: '第17题', score: 3 }]
    };
    h.put(old17); h.put(old18); h.put(wrongTeacher);
    const next = fresh('new-zx-17', { ...cfg, selectedTaskNo: '17', assignment: [{ no: '17', fullScore: 0 }], siteReadCount: 0 });
    assert.equal(h.merge(next), 79);
    assert.ok(next.records.every(r => r.paperTitle === '第17题'));
    assert.equal(next.examTaskId, 'old-zx-17');
    assert.equal(next.config.examTaskId, 'old-zx-17');
    const read = id => JSON.parse(fs.readFileSync(path.join(h.base, 'sessions', id + '.json'), 'utf8'));
    assert.equal(read('old-zx-17').mergedInto, 'new-zx-17');
    assert.equal(read('old-zx-17').archived, true);
    assert.equal(read('old-zx-18').archived, undefined);
    assert.equal(read('other-teacher').archived, undefined);
  } finally { h.cleanup(); }
});

test('智学宽松补回只接最新一份同题候选，避免两轮同题记录重复相加', () => {
  const h = harness();
  try {
    const cfg = { siteUrl: 'https://www.zhixue.com/', subject: '生物学', teacher: '教师D', totalPapers: 79, selectedTaskNo: '17', examTaskId: '' };
    h.put({ id: 'older-same', phase: 'trial', createdAt: '2026-12-23T00:00:00.000Z', config: { ...cfg, examTaskId: 'exam-shared' }, records: [{ no: 'a', paperTitle: '第17题', score: 3 }] });
    h.put({ id: 'newer-same', phase: 'trial', createdAt: '2026-12-24T00:00:00.000Z', config: { ...cfg, examTaskId: 'exam-shared' }, records: [{ no: 'b', paperTitle: '第17题', score: 4 }] });
    const next = fresh('fresh-same', cfg);
    assert.equal(h.merge(next), 1);
    assert.equal(next.records[0].no, 'b');
    assert.equal(next.examTaskId, 'exam-shared');
  } finally { h.cleanup(); }
});
