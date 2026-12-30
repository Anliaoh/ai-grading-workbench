// 启动时窗口会多次读取 currentSession。空任务自动接回旧记录的全目录扫描
// 只能尝试一次，否则历史卷越多、每次 IPC 都重读全部历史，窗口会失去响应。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const MAIN = fs.readFileSync(path.join(__dirname, '..', '02-旧软件-稳定版', 'main.js'), 'utf8');
const start = MAIN.indexOf('const autoMergeCheckedSessionIds = new Set();');
const end = MAIN.indexOf('\n// 每次改卷任务的数据单独存', start);
assert.ok(start > 0 && end > start, '必须能从真实主进程源找到 currentSession 自动合并守卫');
const source = MAIN.slice(start, end);

test('currentSession 对同一个空任务的遗留记录扫描每个进程只做一次', () => {
  let mergeCalls = 0;
  let disk = { id: 'new-empty', createdAt: '2026-12-30T13:00:00Z', archived: false, records: [] };
  const ctx = vm.createContext({
    Set,
    CURRENT_FILE: 'current-session.json',
    scopedRequestSession: () => null,
    hydrateSessionImages: s => s,
    backfillWeeklyIdentity: () => 0,
    readJson: (file, fallback) => {
      if (file === 'current-session.json') return { id: disk.id };
      return JSON.parse(JSON.stringify(disk));
    },
    sessionPath: id => id + '.json',
    mergeAbandonedSameQuestionSessions: s => {
      mergeCalls++;
      // 模拟历史里没有匹配项：任务仍是空记录，不能因此每次读取都重扫。
      return 0;
    },
    saveSession: () => {},
    repairOfflineFlags: () => false,
    writeJson: () => {},
    sessionForDisk: s => s,
  });
  vm.runInContext(source, ctx);
  assert.equal(ctx.currentSession().id, 'new-empty');
  assert.equal(ctx.currentSession().id, 'new-empty');
  ctx.currentSession();
  assert.equal(mergeCalls, 1, '重复读当前空任务不能反复扫描历史');
  // 切换到另一个空会话，仍需给它一次补回机会。
  disk = { ...disk, id: 'another-empty' };
  assert.equal(ctx.currentSession().id, 'another-empty');
  assert.equal(mergeCalls, 2, '不同会话各自保留一次补回机会');
});

test('显式新建和打开会话仍走各自的一次性遗留记录补回', () => {
  const newAt = MAIN.indexOf("ipcMain.handle('session-new'");
  assert.ok(newAt > 0);
  const newBlock = MAIN.slice(newAt, MAIN.indexOf("ipcMain.handle('session-current'", newAt));
  const openAt = MAIN.indexOf("ipcMain.handle('session-open'");
  const openBlock = MAIN.slice(openAt, MAIN.indexOf("ipcMain.handle('session-delete'", openAt));
  for (const block of [newBlock, openBlock]) {
    assert.match(block, /mergeAbandonedSameQuestionSessions\(s\)/);
  }
});
