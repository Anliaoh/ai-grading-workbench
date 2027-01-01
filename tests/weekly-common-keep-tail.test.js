'use strict';
// 周测通用留尾数：主进程 write-config 只同步周测内的父/子配置，不改普通模式的 offline 默认值。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const ROOT = path.join(__dirname, '..', '02-旧软件-稳定版');
const WeeklyMode = require(path.join(ROOT, 'src', 'grading', 'weekly-mode.js'));
const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');

function handlerHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-common-tail-'));
  const sessionsDir = path.join(dir, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  const handlers = {};
  const ctx = {
    ipcMain: { handle: (name, fn) => { handlers[name] = fn; } },
    WeeklyMode, fs, path,
    scopedRequestSession: () => null,
    DEFAULT_CONFIG: { offline: { lanes: 8, batchSize: 30, keepTail: 12, enabled: true, collectFirst: true } },
    TaskSelection: { normalizeConfig: (cfg) => cfg },
    SESSIONS_DIR: sessionsDir,
    CURRENT_FILE: path.join(dir, 'current.json'),
    CONFIG_FILE: path.join(dir, 'config.json'),
    readJson: (file, dflt) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return dflt; } },
    writeJson: (file, obj) => fs.writeFileSync(file, JSON.stringify(obj, null, 2), 'utf8'),
    sessionPath: (id) => path.join(sessionsDir, id + '.json'),
    backupSessionBeforeSave: () => {},
    sessionForDisk: (s) => JSON.parse(JSON.stringify(s))
  };
  const a = main.indexOf('function normalizeConfig(raw) {');
  const b = main.indexOf('function readConfig()', a);
  const c = main.indexOf("ipcMain.handle('write-config'", b);
  const d = main.indexOf("ipcMain.handle('wake-workbuddy'", c);
  assert.ok(a > 0 && b > a && c > b && d > c, '应能定位主进程规范化与写配置处理块');
  const code = main.slice(a, b) + '\n' + main.slice(c, d);
  vm.runInNewContext(code, ctx, { filename: 'main-write-config-slice.js' });
  return { dir, sessionsDir, handlers };
}

test('主进程：周测通用留尾数同步父配置与全部未归档子会话，不动普通模式', () => {
  const h = handlerHarness();
  try {
    const mk = (id, cfg, extra = {}) => ({ id, archived: false, config: cfg, records: [], ...extra });
    const parent = mk('P1', {
      offline: { enabled: true, lanes: 8, batchSize: 30, keepTail: 3, collectFirst: true },
      weekly: { enabled: true, keepTail: 6, questions: [
        { no: '19', totalPapers: 79, keepTail: 6, fullScore: 12, rubric: '19标准' },
        { no: '20', totalPapers: 79, keepTail: 6, fullScore: 13, rubric: '20标准' }
      ] }
    });
    const link = (pid, no) => ({ parentId: pid, questionKey: no, questionNo: no });
    const c19 = mk('c19', { offline: { keepTail: 3 }, weeklyParent: link('P1', '19') });
    const c20 = mk('c20', { offline: { keepTail: 7 }, weeklyParent: link('P1', '20') });
    const archived = mk('c-arch', { offline: { keepTail: 2 }, weeklyParent: link('P1', '19') }, { archived: true });
    const unrelated = mk('c-old', { offline: { keepTail: 9 }, weeklyParent: link('P2', '19') });
    for (const s of [parent, c19, c20, archived, unrelated]) fs.writeFileSync(path.join(h.sessionsDir, s.id + '.json'), JSON.stringify(s));
    fs.writeFileSync(path.join(h.dir, 'current.json'), JSON.stringify({ id: 'P1' }));
    const out = h.handlers['write-config'](null, parent.config);
    assert.equal(out.ok, true);
    assert.deepEqual(JSON.parse(JSON.stringify(out.weeklyKeepTail)), { value: 6, updatedChildren: ['c19', 'c20'] });
    const read = (id) => JSON.parse(fs.readFileSync(path.join(h.sessionsDir, id + '.json'), 'utf8'));
    assert.equal(read('c19').config.offline.keepTail, 6);
    assert.equal(read('c20').config.offline.keepTail, 6);
    assert.equal(read('c-arch').config.offline.keepTail, 2);
    assert.equal(read('c-old').config.offline.keepTail, 9);
    // 普通模式的全局默认值和父会话自己的 offline 字段都没有被周测 input 顺手改掉。
    // 全局默认沿用之前的 12（父会话建立时自己的 offline 是 3，两者本来就不同）。
    assert.equal(read('P1').config.offline.keepTail, 3);
    assert.equal(read('P1').config.weekly.keepTail, 6);
    assert.deepEqual(read('P1').config.weekly.questions.map(q => q.keepTail), [6, 6]);
    const globalCfg = JSON.parse(fs.readFileSync(path.join(h.dir, 'config.json'), 'utf8'));
    assert.equal(globalCfg.offline.keepTail, 12);
  } finally { fs.rmSync(h.dir, { recursive: true, force: true }); }
});

test('主进程：普通任务保存 offline.keepTail 不碰周测父/子配置', () => {
  const h = handlerHarness();
  try {
    const parent = { id: 'W', archived: false, records: [], config: { offline: { keepTail: 12 }, weekly: { enabled: true, keepTail: 6, questions: [
      { no: '19', totalPapers: 79, keepTail: 6 }, { no: '20', totalPapers: 79, keepTail: 6 }
    ] } } };
    const child = { id: 'wc', archived: false, records: [], config: { offline: { keepTail: 6 }, weeklyParent: { parentId: 'W', questionKey: '19', questionNo: '19' } } };
    const ordinary = { id: 'N', archived: false, records: [], config: { offline: { keepTail: 4 }, weekly: { enabled: false, questions: [] } } };
    for (const s of [parent, child, ordinary]) fs.writeFileSync(path.join(h.sessionsDir, s.id + '.json'), JSON.stringify(s));
    fs.writeFileSync(path.join(h.dir, 'current.json'), JSON.stringify({ id: 'N' }));
    const out = h.handlers['write-config'](null, ordinary.config);
    assert.equal(out.ok, true);
    assert.equal(out.weeklyKeepTail, undefined);
    const read = (id) => JSON.parse(fs.readFileSync(path.join(h.sessionsDir, id + '.json'), 'utf8'));
    assert.equal(read('N').config.offline.keepTail, 4);
    assert.equal(read('wc').config.offline.keepTail, 6);
    assert.equal(read('W').config.offline.keepTail, 12);
    assert.equal(JSON.parse(fs.readFileSync(path.join(h.dir, 'config.json'), 'utf8')).offline.keepTail, 4);
  } finally { fs.rmSync(h.dir, { recursive: true, force: true }); }
});

test('渲染层：周测输入只改 weekly.keepTail，切历史会话时输入框和普通/周测作用域一起刷新', () => {
  const app = fs.readFileSync(path.join(ROOT, 'src', 'app.js'), 'utf8');
  const open = app.slice(app.indexOf('async function openHistorySession('), app.indexOf('async function restartSecondReview('));
  const restart = app.slice(app.indexOf('async function restartSecondReview('), app.indexOf('function fillDashSummary()'));
  assert.match(open, /currentSession = r\.session;[\s\S]{0,120}syncKeepTailFieldFromConfig\(\);/);
  assert.match(restart, /currentSession = r\.session;[\s\S]{0,120}syncKeepTailFieldFromConfig\(\);/);
  const sync = app.slice(app.indexOf('function syncKeepTailFieldFromConfig()'), app.indexOf('// F283/F284'));
  assert.match(sync, /fillWeeklyEditor\(\);[\s\S]{0,220}weeklyKeepTailScope\(\) \? weeklyKeepTail\(\)/);
  const collect = app.slice(app.indexOf('function collectConfig()'), app.indexOf('function switchAiMode()'));
  assert.match(collect, /keepTail: weeklyKeepTailScope\(\)\s*\?\s*offlineKeepTail\(\)/);
  const change = app.slice(app.indexOf("if ($('offlineKeepTail')) $('offlineKeepTail').onchange"), app.indexOf("if ($('btnOfflineAgents')) $('btnOfflineAgents').onclick"));
  assert.match(change, /cfg = \{ \.\.\.cfg, weekly: \{ \.\.\.\(cfg\.weekly \|\| \{\}\), enabled: true, keepTail: next,/);
  assert.doesNotMatch(change.slice(change.indexOf('if (weekly) {'), change.indexOf('} else {')), /cfg\.offline/);
});
