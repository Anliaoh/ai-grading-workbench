'use strict';
// 周测后台写回/对账/轮询在请求作用域里使用子会话，不能改写全局
// current-session.json / config.json，也不能把父任务的进度镜像改成子会话的。
// 这里直接执行 main.js 里的作用域/读取/保存函数，而不是只做源码字符串断言。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { AsyncLocalStorage } = require('node:async_hooks');

const ROOT = path.join(__dirname, '..', '02-旧软件-稳定版');
const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');

function functionSource(name) {
  const start = main.indexOf('function ' + name + '(');
  assert.ok(start >= 0, 'main.js 缺少函数 ' + name);
  const end = main.indexOf('\n}', start);
  assert.ok(end > start, 'main.js 函数 ' + name + ' 结束位置异常');
  return main.slice(start, end + 2);
}

function requestScopeHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grading-request-scope-'));
  const userDir = path.join(dir, 'user');
  const sessionsDir = path.join(userDir, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  const currentFile = path.join(userDir, 'current-session.json');
  const configFile = path.join(userDir, 'config.json');
  const backups = [];
  const storedImages = [];
  const progress = [];
  const fsMock = {
    mkdirSync: fs.mkdirSync,
    readFileSync: fs.readFileSync,
    writeFileSync: fs.writeFileSync,
    existsSync: fs.existsSync
  };
  const ctx = {
    fs: fsMock,
    path,
    console,
    Buffer,
    JSON,
    Date,
    Number,
    String,
    Array,
    Object,
    Map,
    Set,
    Math,
    Promise,
    Error,
    setTimeout,
    AsyncLocalStorage,
    USER_DIR: userDir,
    SESSIONS_DIR: sessionsDir,
    CURRENT_FILE: currentFile,
    CONFIG_FILE: configFile,
    readJson: (file, fallback) => {
      try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; }
    },
    writeJson: (file, value) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(value), 'utf8');
    },
    sessionPath: id => path.join(sessionsDir, String(id) + '.json'),
    normalizeConfig: raw => JSON.parse(JSON.stringify(raw || {})),
    hydrateSessionImages: s => s,
    backfillWeeklyIdentity: () => 0,
    repairOfflineFlags: () => false,
    backupSessionBeforeSave: s => backups.push(s.id),
    storeSessionImages: s => storedImages.push(s.id),
    sessionForDisk: s => JSON.parse(JSON.stringify(s)),
    withOfflinePaths: (session, fn) => fn(),
    autoSyncParentWeeklyLedger: () => false,
    buildView: s => ({ phaseLabel: 'test', total: (s.records || []).length, done: 0, pending: 0, hard: 0, feedbackPending: 0 }),
    writeProgress: value => progress.push(value)
  };
  vm.createContext(ctx);
  const begin = main.indexOf('const _requestSessionScope = new AsyncLocalStorage();');
  const end = main.indexOf('let _offlinePathsCache', begin);
  assert.ok(begin >= 0 && end > begin);
  vm.runInContext(main.slice(begin, end), ctx);
  for (const name of ['readConfig', 'currentSession', 'saveSession', 'saveSessionScoped']) {
    vm.runInContext(functionSource(name), ctx);
  }
  const write = (id, value) => fs.writeFileSync(path.join(sessionsDir, id + '.json'), JSON.stringify(value), 'utf8');
  const read = id => JSON.parse(fs.readFileSync(path.join(sessionsDir, id + '.json'), 'utf8'));
  const parent = { id: 'parent', config: { subject: 'parent-subject', weekly: { enabled: true } }, records: [{ no: '1', offlineState: 'graded' }], updatedAt: 'old-parent' };
  const child17 = { id: 'child-17', config: { subject: 'child-subject', selectedTaskNo: '19', weekly: { enabled: false } }, records: [{ no: '1', offlineState: 'graded', offlineScore: 3 }], updatedAt: 'old-child-17' };
  const child18 = { id: 'child-18', config: { subject: 'child-subject-18', selectedTaskNo: '20', weekly: { enabled: false } }, records: [], updatedAt: 'old-child-18' };
  write(parent.id, parent);
  write(child17.id, child17);
  write(child18.id, child18);
  fs.writeFileSync(currentFile, JSON.stringify({ id: parent.id }), 'utf8');
  fs.writeFileSync(configFile, JSON.stringify(parent.config), 'utf8');
  ctx.parentObj = parent;
  ctx.child17Obj = child17;
  ctx.child18Obj = child18;
  return { dir, currentFile, configFile, ctx, backups, storedImages, progress, read, write };
}

test('真实 main 作用域：异步子会话保存只落子文件，不切 CURRENT_FILE/CONFIG_FILE、不写父进度', async () => {
  const h = requestScopeHarness();
  const run = code => vm.runInContext(code, h.ctx);
  // 作用域外跟随真实的全局父任务。
  assert.equal(run('currentSession().id'), 'parent');
  assert.equal(run('readConfig().subject'), 'parent-subject');
  // 子会话内模拟真实的回评路径：等待异步站点回执后再读/改/存。
  const inside = run(`withSessionScope(child17Obj, async () => {
    await new Promise(resolve => setTimeout(resolve, 20));
    const before = { id: currentSession().id, subject: readConfig().subject, taskNo: readConfig().selectedTaskNo };
    const s = currentSession();
    s.records[0].offlineState = 'rescored';
    saveSession(s);
    return before;
  })`);
  // 作用域还挂在 await 上时，外层普通 IPC 仍只看到父任务。
  assert.equal(run('currentSession().id'), 'parent');
  assert.equal(run('readConfig().subject'), 'parent-subject');
  assert.deepEqual(JSON.parse(JSON.stringify(await inside)), { id: 'child-17', subject: 'child-subject', taskNo: '19' });
  // 子文件确实保存了更新，父文件/当前会话/全局配置完全未动。
  const child = h.read('child-17');
  assert.equal(child.records[0].offlineState, 'rescored');
  assert.notEqual(child.updatedAt, 'old-child-17');
  assert.equal(h.read('parent').records[0].offlineState, 'graded');
  assert.equal(h.read('parent').updatedAt, 'old-parent');
  assert.deepEqual(JSON.parse(fs.readFileSync(h.currentFile, 'utf8')), { id: 'parent' });
  assert.deepEqual(JSON.parse(fs.readFileSync(h.configFile, 'utf8')), { subject: 'parent-subject', weekly: { enabled: true } });
  assert.deepEqual(h.progress, []);
  // 作用域退出后恢复全局父任务。
  assert.equal(run('currentSession().id'), 'parent');
  assert.equal(run('readConfig().subject'), 'parent-subject');
});

test('作用域可嵌套并在退出后恢复；普通非作用域保存仍保留旧行为', async () => {
  const h = requestScopeHarness();
  const run = code => vm.runInContext(code, h.ctx);
  const nested = await run(`withSessionScope(child17Obj, async () => {
    const outer = currentSession().id;
    const inner = await withSessionScope(child18Obj, async () => {
      await new Promise(resolve => setTimeout(resolve, 5));
      return currentSession().id + '/' + readConfig().selectedTaskNo;
    });
    return { outer, inner, after: currentSession().id };
  })`);
  assert.deepEqual(JSON.parse(JSON.stringify(nested)), { outer: 'child-17', inner: 'child-18/20', after: 'child-17' });
  assert.equal(run('currentSession().id'), 'parent');
  // 旧单题/前台保存不在作用域里：照旧切 CURRENT_FILE 并刷新进度镜像，确保没有破坏原流程。
  run(`saveSession(child18Obj)`);
  assert.deepEqual(JSON.parse(fs.readFileSync(h.currentFile, 'utf8')), { id: 'child-18' });
  assert.equal(h.progress.length, 1);
  assert.equal(h.progress[0].subject, 'child-subject-18');
  assert.equal(h.backups.length, 1);
  assert.equal(h.backups[0], 'child-18');
  assert.equal(h.storedImages[0], 'child-18');
});
