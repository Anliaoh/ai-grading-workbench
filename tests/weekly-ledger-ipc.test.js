'use strict';
// 主进程周测账本 IPC：只读快照 / 幂等入账 / 会话隔离 / 损坏不覆盖。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const SRC = path.join(__dirname, '..', '02-旧软件-稳定版');
const main = fs.readFileSync(path.join(SRC, 'main.js'), 'utf8');
const preload = fs.readFileSync(path.join(SRC, 'preload.js'), 'utf8');
const WeeklyMode = require(path.join(SRC, 'src', 'grading', 'weekly-mode.js'));
const OfflinePaths = require(path.join(SRC, 'src', 'grading', 'offline-paths.js'));
const WeeklyLedger = require(path.join(SRC, 'src', 'grading', 'weekly-ledger.js'));
const WeeklyReviewQueue = require(path.join(SRC, 'src', 'grading', 'weekly-review-queue.js'));

const RAW = { enabled: true, questions: [
  { no: '17', title: '17题', totalPapers: 4, keepTail: 1, fullScore: 20, rubric: '17标准' },
  { no: '18', title: '18题', totalPapers: 3, keepTail: 1, fullScore: 10, rubric: '18标准' }
] };

function slice() {
  const start = main.indexOf('// 周测父任务的账本只从 sessions/<parentId>/weekly/ledger.json 读');
  const end = main.indexOf("ipcMain.handle('session-image'", start);
  assert.ok(start > 0 && end > start, 'main.js 应包含周测账本处理块');
  return main.slice(start, end);
}
function harness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-ledger-ipc-'));
  const sessionsDir = path.join(dir, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  const handlers = {};
  let cur = null;
  const ctx = {
    ipcMain: { handle: (name, fn) => { handlers[name] = fn; } },
    weeklyLedgerForParent: (parent, rawWeekly, file) => WeeklyLedger.createWeeklyLedger({
      raw: rawWeekly || (parent && parent.config && parent.config.weekly) || {},
      file, parentId: String((parent && parent.id) || ''), owner: 'test-owner'
    }),
    fs, path, WeeklyMode, WeeklyLedger, WeeklyReviewQueue,
    SESSIONS_DIR: sessionsDir,
    _weeklyPlanSessionCache: new Map(),
    currentSession: () => cur,
    offlinePaths: (s) => OfflinePaths.resolveOfflinePaths(s, { userDir: dir, sessionsDir }),
    readJson: (file, dflt) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return dflt; } },
    readConfig: () => ({ weekly: {} }),
    backfillWeeklyIdentity: () => {},
    console
  };
  vm.runInNewContext(slice(), ctx, { filename: 'main-weekly-ledger-slice.js' });
  const parent = { id: 'P1', config: { weekly: RAW }, records: [] };
  const child17 = {
    id: 'c17', config: { weeklyParent: { parentId: 'P1', questionKey: '17', questionNo: '17' } },
    weeklyParent: { parentId: 'P1', questionKey: '17', questionNo: '17' },
    records: [
      { no: '17-01', paperKey: '17', offlineState: 'graded', offlineScore: 18 },
      { no: '17-02', paperKey: '17', offlineState: 'rescored', offlineScore: 15, offlineProof: { kind: 'writeback' } }
    ]
  };
  const child18 = {
    id: 'c18', config: { weeklyParent: { parentId: 'P1', questionKey: '18', questionNo: '18' } },
    weeklyParent: { parentId: 'P1', questionKey: '18', questionNo: '18' },
    records: [{ no: '18-01', paperKey: '18', offlineState: 'graded', offlineScore: 7 }]
  };
  for (const s of [parent, child17, child18]) fs.writeFileSync(path.join(sessionsDir, s.id + '.json'), JSON.stringify(s), 'utf8');
  return { dir, sessionsDir, handlers, parent, child17, child18, setCurrent: (s) => { cur = s; } };
}

test('静态接线：main 引入 weekly-ledger 并注册只读/同步 IPC，preload 暴露 API，weekly-plan 已返回 ready:true', () => {
  assert.match(main, /const WeeklyLedger = require\('\.\/src\/grading\/weekly-ledger\.js'\);/);
  assert.match(main, /ipcMain\.handle\('weekly-ledger',\s*\(e, payload\) => \{/);
  assert.match(main, /ipcMain\.handle\('weekly-ledger-sync',\s*\(e, payload\) => \{/);
  assert.match(preload, /weeklyLedger:\s*\(payload\)\s*=>\s*ipcRenderer\.invoke\('weekly-ledger', payload\)/);
  assert.match(preload, /weeklyLedgerSync:\s*\(payload\)\s*=>\s*ipcRenderer\.invoke\('weekly-ledger-sync', payload\)/);
  const planBlock = main.slice(main.indexOf("ipcMain.handle('weekly-plan'"), main.indexOf("ipcMain.handle('weekly-ledger'"));
  assert.ok(planBlock.includes('ready: true'));
  assert.ok(planBlock.includes('ledger,'));
});

test('只读查询不开账本文件；非父会话/父任务不符被拒', () => {
  const h = harness();
  try {
    const empty = h.handlers['weekly-ledger'](null, { parentId: 'P1' });
    // 当前会话还不是父任务：即便 payload 写了 parentId 也不放行
    assert.equal(empty.ok, false);
    assert.ok(['no-session', 'not-weekly-parent'].includes(empty.code));
    h.setCurrent(h.parent);
    const read = h.handlers['weekly-ledger'](null, { parentId: 'P1' });
    assert.equal(read.ok, true);
    assert.equal(read.exists, false);
    assert.equal(read.snapshot.lanes.length, 2);
    assert.equal(fs.existsSync(path.join(h.sessionsDir, 'P1', 'weekly', 'ledger.json')), false);

    const wrong = h.handlers['weekly-ledger'](null, { parentId: 'OTHER' });
    assert.equal(wrong.ok, false);
    assert.equal(wrong.code, 'parent-mismatch');

    h.setCurrent(h.child17);
    const childRead = h.handlers['weekly-ledger'](null, {});
    assert.equal(childRead.ok, false);
    assert.equal(childRead.code, 'not-weekly-parent');
    const childSync = h.handlers['weekly-ledger-sync'](null, {});
    assert.equal(childSync.ok, false);
    assert.equal(childSync.code, 'not-weekly-parent');
    assert.equal(fs.existsSync(path.join(h.sessionsDir, 'c17', 'weekly', 'ledger.json')), false);
  } finally { fs.rmSync(h.dir, { recursive: true, force: true }); }
});

test('同步入账只写父任务账本：graded 结果变 pending，rescored 跳过；重跑幂等；weekly-plan 带出账本摘要并返回 ready:true', () => {
  const h = harness();
  try {
    h.setCurrent(h.parent);
    const synced = h.handlers['weekly-ledger-sync'](null, { parentId: 'P1' });
    assert.equal(synced.ok, true);
    assert.equal(synced.applied, 2);
    assert.equal(synced.registered, 2);
    assert.equal(synced.writtenSkipped, 1);
    const ledgerFile = path.join(h.sessionsDir, 'P1', 'weekly', 'ledger.json');
    assert.equal(synced.file, ledgerFile);
    assert.equal(fs.existsSync(ledgerFile), true);
    assert.equal(synced.snapshot.lanes[0].pending, 1);
    assert.equal(synced.snapshot.lanes[1].pending, 1);

    const read = h.handlers['weekly-ledger'](null, {});
    assert.equal(read.ok, true);
    assert.equal(read.exists, true);
    assert.equal(read.snapshot.lanes[0].registered, 1);
    assert.equal(read.snapshot.lanes[0].results, 1);
    assert.equal(read.snapshot.lanes[0].pending, 1);

    const again = h.handlers['weekly-ledger-sync'](null, {});
    assert.equal(again.ok, true);
    assert.equal(again.applied, 0);
    assert.equal(again.duplicates, 2);
    assert.equal(again.snapshot.lanes[0].pending, 1);

    const plan = h.handlers['weekly-plan'](null, {});
    assert.equal(plan.ok, true);
    assert.equal(plan.enabled, true);
    assert.equal(plan.ready, true);
    assert.equal(plan.reason, undefined);
    assert.equal(plan.lanes.length, 2);
    assert.deepEqual(plan.lanes[0].children, ['c17']);
    assert.deepEqual(plan.lanes[1].children, ['c18']);
    assert.equal(plan.ledger.ok, true);
    assert.equal(plan.ledger.exists, true);
    assert.equal(plan.ledger.snapshot.lanes[0].pending, 1);

    const wrong = h.handlers['weekly-ledger-sync'](null, { parentId: 'OTHER' });
    assert.equal(wrong.ok, false);
    assert.equal(wrong.code, 'parent-mismatch');
  } finally { fs.rmSync(h.dir, { recursive: true, force: true }); }
});

test('账本损坏时查询/同步/plan 摘要都明说 ledger-corrupt，原文件不被覆盖', () => {
  const h = harness();
  try {
    h.setCurrent(h.parent);
    assert.equal(h.handlers['weekly-ledger-sync'](null, {}).ok, true);
    const ledgerFile = path.join(h.sessionsDir, 'P1', 'weekly', 'ledger.json');
    fs.writeFileSync(ledgerFile, 'not-json', 'utf8');
    const read = h.handlers['weekly-ledger'](null, {});
    assert.equal(read.ok, false);
    assert.equal(read.code, 'ledger-corrupt');
    const sync = h.handlers['weekly-ledger-sync'](null, {});
    assert.equal(sync.ok, false);
    assert.equal(sync.code, 'ledger-corrupt');
    const plan = h.handlers['weekly-plan'](null, {});
    assert.equal(plan.ok, true);
    assert.equal(plan.ready, true);
    assert.equal(plan.ledger.ok, false);
    assert.equal(plan.ledger.code, 'ledger-corrupt');
    assert.equal(fs.readFileSync(ledgerFile, 'utf8'), 'not-json');
  } finally { fs.rmSync(h.dir, { recursive: true, force: true }); }
});
