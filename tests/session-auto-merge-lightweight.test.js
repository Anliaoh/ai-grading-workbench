// 启动时的历史会话补回：大文件先读头/尾元数据，不把几十MB的原卷图片全部解析；
// 只有身份/题号可能匹配的才读完整文件，最终仍按完整 records 逐卷精确核对。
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
assert.ok(start > 0 && end > start);
const source = MAIN.slice(start, end).replace('} catch (e) { return 0; }', '} catch (e) { throw e; }');

function harness() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-light-'));
  const sessions = path.join(base, 'sessions');
  fs.mkdirSync(sessions);
  const images = id => path.join(base, 'images', id);
  const safeName = s => String(s).replace(/[^\w\u4e00-\u9fff-]+/g, '_');
  const fullReads = [];
  const readJson = (p, fallback) => {
    fullReads.push(path.basename(p));
    try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return fallback; }
  };
  // 与产品 writeJson 一致使用两空格格式；尾部归档/交接标记才能按真实顶层形状验证。
  const writeJson = (p, o) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(o, null, 2)); return o; };
  const ctx = vm.createContext({
    fs, path, SESSIONS_DIR: sessions, URL, safeName, readJson, writeJson,
    sessionImagesDirFor: images, sessionForDisk: o => o,
  });
  const merge = vm.runInContext('(' + source + ')', ctx);
  const put = o => writeJson(path.join(sessions, safeName(o.id) + '.json'), o);
  return { base, merge, put, images, fullReads, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}

const rec = (i, extra = {}) => ({ no: 'r' + i, paperTitle: '第19题', siteSubmitState: 'submitted', offlineState: 'rescored', score: 3, imageFile: `p${i}.jpg`, answerImage: 'A'.repeat(18000), ...extra });
const cfg = { siteUrl: 'https://www.zhixue.com/', subject: '生物学', teacher: '教师D', selectedTaskNo: '19', examTaskId: 'exam-light', totalPapers: 79 };
const fresh = id => ({ id, phase: 'trial', config: { ...cfg }, records: [] });
const bigOld = (id, over = {}) => ({ id, createdAt: '2026-12-29T12:00:00.000Z', phase: 'trial', config: { ...cfg }, records: Array.from({ length: 32 }, (_, i) => rec(i)), archived: false, ...over });

test('启动补回：非匹配/已归档大文件只读头尾，不读完整JSON；匹配的才全读并原样接回', () => {
  const h = harness();
  try {
    // 不同总份数且 examId 不同：仅凭头部的 config 即可排除，无需读整个 records。
    h.put(bigOld('other-exam', { config: { ...cfg, examTaskId: 'different-exam', totalPapers: 80 } }));
    h.put(bigOld('archived-copy', { archived: true }));
    h.put(bigOld('done-copy', { phase: 'done' }));
    h.put(bigOld('matching-old'));
    const next = fresh('new-task');
    assert.equal(h.merge(next), 32);
    assert.equal(next.records.length, 32);
    assert.equal(next.records[0].imageFile, 'p0.jpg');
    assert.deepEqual(h.fullReads, ['matching-old.json']);
    // 命中的旧会话完整归档标记必须仍旧写回。
    const diskOld = JSON.parse(fs.readFileSync(path.join(h.base, 'sessions', 'matching-old.json'), 'utf8'));
    assert.equal(diskOld.archived, true);
    assert.equal(diskOld.mergedInto, 'new-task');
    assert.equal(diskOld.mergedAt.length > 0, true);
  } finally { h.cleanup(); }
});

test('启动补回轻量元数据保留智学宽松同师同科同份数规则，不误接别科别师不同份数', () => {
  const h = harness();
  try {
    const loose = { ...cfg, examTaskId: '' };
    h.put(bigOld('zx-loose-old', { config: { ...loose, selectedTaskNo: '19' } }));
    h.put(bigOld('zx-other-teacher', { config: { ...loose, teacher: '张老师' } }));
    h.put(bigOld('zx-other-subject', { config: { ...loose, subject: '化学' } }));
    h.put(bigOld('zx-other-total', { config: { ...loose, totalPapers: 80 } }));
    h.put(bigOld('zx-other-q', { records: Array.from({ length: 32 }, (_, i) => rec(i, { paperTitle: '第20题' })) }));
    const next = fresh('zx-new');
    // 新任务没有 examId：只有最新一份同站同科同师同总份数且卷内题号一致的宽松候选应被接入。
    assert.equal(h.merge(next), 32);
    // zx-other-q 的头尾配置看似宽松候选，必须读完整文件按每卷 paperTitle 排除（不能只信题号）。
    assert.deepEqual(h.fullReads.slice().sort(), ['zx-loose-old.json', 'zx-other-q.json']);
  } finally { h.cleanup(); }
});

test('启动补回轻量读取仍识别尾部 carryoverPending，并只接明确交接的真实零分占位', () => {
  const h = harness();
  try {
    const cfgCarry = { siteUrl: 'https://www.sipd.cn/', subject: '生物', selectedTaskNo: '20（3-4）' };
    h.put(bigOld('carry-old', {
      config: { ...cfgCarry }, archived: true, carryoverPending: true,
      records: Array.from({ length: 32 }, (_, i) => rec(i, { paperTitle: '第20（3-4）', offlineState: 'wait', score: 0, state: 'x'.repeat(18000) }))
    }));
    const next = { id: 'carry-new', phase: 'trial', config: { ...cfgCarry }, records: [] };
    assert.equal(h.merge(next), 32);
    assert.deepEqual(h.fullReads, ['carry-old.json']);
    const disk = JSON.parse(fs.readFileSync(path.join(h.base, 'sessions', 'carry-old.json'), 'utf8'));
    assert.equal(disk.carryoverPending, false);
    assert.ok(disk.carryoverConsumedAt);
  } finally { h.cleanup(); }
});
