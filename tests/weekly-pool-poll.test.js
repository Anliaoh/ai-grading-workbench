'use strict';
// 主进程周测评分池轮询 IPC（weekly-pool-poll）：
// 父任务一次驱动名下全部未归档子会话，逐个切到子会话隔离目录执行既有离线轮询，失败不阻断其余、
// 结束后恢复父任务现场；与写回/对账/周期共用单飞锁。全部在临时目录 + VM 隔离里跑，
// 假 runOfflinePoll 不触真实网站/会话。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { AsyncLocalStorage } = require('node:async_hooks');
const SRC = path.join(__dirname, '..', '02-旧软件-稳定版');
const main = fs.readFileSync(path.join(SRC, 'main.js'), 'utf8');
const preload = fs.readFileSync(path.join(SRC, 'preload.js'), 'utf8');
const WeeklyMode = require(path.join(SRC, 'src', 'grading', 'weekly-mode.js'));
const WeeklyLedger = require(path.join(SRC, 'src', 'grading', 'weekly-ledger.js'));
const OfflinePaths = require(path.join(SRC, 'src', 'grading', 'offline-paths.js'));
const Bridge = require(path.join(SRC, 'src', 'grading', 'weekly-site-bridge.js'));
const SiteReviewIdentity = require(path.join(SRC, 'src', 'site-review-identity.js'));
const WeeklySiteCycle = require(path.join(SRC, 'src', 'grading', 'weekly-site-cycle.js'));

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
const plain = x => JSON.parse(JSON.stringify(x));

function harness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-pool-poll-'));
  const sessionsDir = path.join(dir, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  const currentFile = path.join(dir, 'current-session.json');
  const configFile = path.join(dir, 'config.json');
  const handlers = {};
  const state = { poll: () => ({ ok: true, applied: 0, lanes: [] }), scopes: [], polls: [], progress: [] };
  const requestScope = new AsyncLocalStorage();

  const parent = { id: 'P1', config: { weekly: RAW, subject: '数学', siteUrl: 'https://www.zhixue.com/' }, records: [] };
  const cfg17 = WeeklyMode.childConfigForQuestion(parent.config, RAW.questions[0], 'P1');
  const cfg18 = WeeklyMode.childConfigForQuestion(parent.config, RAW.questions[1], 'P1');
  const foreignCfg = WeeklyMode.childConfigForQuestion(parent.config, RAW.questions[0], 'P2');
  assert.equal(cfg17.ok, true);
  assert.equal(cfg18.ok, true);
  assert.equal(foreignCfg.ok, true);
  // 真实落盘形态：归属登记在 config.weeklyParent 里，没有顶层 weeklyParent。
  const child17 = { id: 'c17', config: cfg17.config, offlinePhase: '', records: [
    { no: '17-01', paperKey: '17', offlineState: 'graded', offlineScore: 18 },
    { no: '17-02', paperKey: '17', offlineState: 'sent', offlineLane: 1 }
  ] };
  const child18 = { id: 'c18', config: cfg18.config, offlinePhase: '', records: [
    { no: '18-01', paperKey: '18', offlineState: 'graded', offlineScore: 7 }
  ] };
  const archived17 = { id: 'c17-old', archived: true, config: cfg17.config, records: [] };
  const foreign = { id: 'x17', config: foreignCfg.config, records: [] };
  const legacy = { id: 'L1', config: {}, records: [] };
  for (const s of [parent, child17, child18, archived17, foreign, legacy]) {
    fs.writeFileSync(path.join(sessionsDir, s.id + '.json'), JSON.stringify(s), 'utf8');
  }

  const readJsonFile = (file, dflt) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return dflt; } };
  const setCurrent = (id, withConfig = true) => {
    if (id == null) { try { fs.unlinkSync(currentFile); } catch (e) {} return; }
    fs.writeFileSync(currentFile, JSON.stringify({ id }), 'utf8');
    if (withConfig) {
      const s = readJsonFile(path.join(sessionsDir, id + '.json'), null);
      fs.writeFileSync(configFile, JSON.stringify((s && s.config) || {}), 'utf8');
    }
  };
  const sessionFromCurrent = () => {
    const cur = readJsonFile(currentFile, null);
    if (!cur || !cur.id) return null;
    return readJsonFile(path.join(sessionsDir, String(cur.id) + '.json'), null);
  };
  const activeSession = () => {
    const scoped = requestScope.getStore();
    if (scoped && scoped.session) return scoped.session;
    return sessionFromCurrent();
  };
  setCurrent('P1');

  const ctx = {
    ipcMain: { handle: (name, fn) => { handlers[name] = fn; } },
    fs, path, console, WeeklyMode, WeeklyLedger, WeeklySiteBridge: Bridge, WeeklySiteCycle, SiteReviewIdentity,
    SESSIONS_DIR: sessionsDir, CURRENT_FILE: currentFile, CONFIG_FILE: configFile,
    currentSession: activeSession,
    withSessionScope: (sess, fn) => requestScope.run({ session: sess }, fn),
    offlinePaths: (sess) => OfflinePaths.resolveOfflinePaths(sess || activeSession(), { userDir: dir, sessionsDir }),
    withOfflinePaths: (sess, fn) => { state.scopes.push(String(sess && sess.id)); return fn(); },
    readJson: readJsonFile,
    writeJson: (file, obj) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(obj), 'utf8'); },
    readConfig: () => readJsonFile(configFile, {}),
    normalizeConfig: (c) => ({ ...(c || {}) }),
    sessionPath: (id) => path.join(sessionsDir, String(id) + '.json'),
    backfillWeeklyIdentity: () => {},
    gradingWin: { isDestroyed: () => false },
    gradingSiteAdapter: () => ({ id: 'zhixue' }),
    zhixueReviewRescore: async () => { throw new Error('评分池轮询不允许调用回评写回通道'); },
    readZhixueReviewInventory: async () => { throw new Error('评分池轮询不允许调用回读盘点'); },
    buildView: () => ({ phaseLabel: '父任务视图', total: 7, done: 2, pending: 3, hard: 0, feedbackPending: 1 }),
    writeProgress: (patch) => { state.progress.push(patch); },
    runOfflinePoll: () => {
      const cur = activeSession();
      const cfg = (cur && cur.config) || {};
      const globalCur = readJsonFile(currentFile, null);
      const globalCfg = readJsonFile(configFile, {});
      state.polls.push({ id: cur && cur.id, cfg, scope: state.scopes[state.scopes.length - 1], globalCurrent: globalCur && globalCur.id, globalCfg });
      return state.poll(cur, cfg);
    }
  };
  vm.runInNewContext(slice(), ctx, { filename: 'main-weekly-ledger-slice.js' });

  return {
    dir, sessionsDir, currentFile, configFile, handlers, state, parent, child17, child18, archived17, foreign, legacy,
    call: (name, payload) => handlers[name]({}, payload),
    setCurrent,
    currentId: () => { const c = readJsonFile(currentFile, null); return c && c.id; },
    configJson: () => readJsonFile(configFile, null),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true })
  };
}

test('静态接线：main 注册 weekly-pool-poll 并走单飞锁，preload 暴露 weeklyPoolPoll，轮询块不碰回评/盘点/派活', () => {
  const block = slice();
  assert.match(block, /async function weeklyLedgerPoolPollForCurrentSession\(payload\) \{/);
  assert.match(block, /ipcMain\.handle\('weekly-pool-poll', \(e, payload\) => weeklyLedgerExclusive\(\(\) => weeklyLedgerPoolPollForCurrentSession\(payload\)\)\);/);
  const pool = block.slice(block.indexOf('async function weeklyLedgerPoolPollForCurrentSession'), block.indexOf("ipcMain.handle('weekly-pool-poll'"));
  assert.match(pool, /out = await withSessionScope\(child, \(\) => withOfflinePaths\(child, \(\) => runOfflinePoll\(\)\)\);/);
  assert.match(pool, /collectWeeklyChildSessionsForWriteback\(s\.id, s\.config\.weekly\)/);
  assert.ok(!/zhixueReviewRescore|readZhixueReviewInventory|runOfflineDispatch|sessionOpen|zhixueReview/.test(pool), '评分池轮询只应用各自结果文件，不直接调用回评/盘点/派活');
  assert.match(preload, /weeklyPoolPoll: \(payload\) => ipcRenderer\.invoke\('weekly-pool-poll', payload\)/);
  assert.match(main, /ready: false, reason: 'weekly-runtime-not-wired'/);
  assert.match(block, /code: 'weekly-ledger-busy', error: '已有周测写回、对账或评分池轮询任务在运行/);
});

test('预检：无会话/非周测父任务/父任务不符/用子会话冒充父任务都被拒，且不轮询、不切现场', async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  h.setCurrent(null);
  let r = await h.call('weekly-pool-poll', {});
  assert.equal(r.ok, false); assert.equal(r.code, 'no-session');
  h.setCurrent('c17');
  r = await h.call('weekly-pool-poll', {});
  assert.equal(r.ok, false); assert.equal(r.code, 'not-weekly-parent');
  h.setCurrent('L1');
  r = await h.call('weekly-pool-poll', {});
  assert.equal(r.ok, false); assert.equal(r.code, 'not-weekly-parent');
  h.setCurrent('P1');
  r = await h.call('weekly-pool-poll', { parentId: 'P2' });
  assert.equal(r.ok, false); assert.equal(r.code, 'parent-mismatch');
  assert.equal(h.state.polls.length, 0, '预检拒绝时不得调用离线轮询');
  assert.equal(h.currentId(), 'P1');
  assert.equal(h.configJson().weekly.enabled, true);
  assert.equal(h.state.progress.length, 0);
});

test('父任务一次轮询名下全部未归档子会话：按题号顺序、逐个切隔离子会话与离线路径作用域、聚合结果、恢复父任务现场', async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  const responses = {
    c17: { ok: true, applied: 2, bindingRecovered: 1, annotationApplied: 3, rescued: 0, recovered: 1, queuesFixed: 2, lanes: [1, 2], counts: { sent: 1 } },
    c18: { ok: true, applied: 0, lanes: [] }
  };
  h.state.poll = (cur) => responses[cur.id];
  const r = await h.call('weekly-pool-poll', { parentId: 'P1' });
  assert.equal(r.ok, true); assert.equal(r.parentId, 'P1'); assert.equal(r.children, 2);
  assert.equal(r.results.length, 2); assert.equal(r.errors.length, 0);
  assert.equal(r.results[0].childId, 'c17');
  assert.equal(String(r.results[0].questionNo), '17');
  assert.equal(r.results[0].questionKey, '17');
  assert.equal(r.results[0].ok, true);
  assert.equal(r.results[0].applied, 2);
  assert.equal(r.results[0].bindingRecovered, 1);
  assert.equal(r.results[0].annotationApplied, 3);
  assert.equal(r.results[0].recovered, 1);
  assert.equal(r.results[0].queuesFixed, 2);
  assert.equal(plain(r.results[0].lanes).join(','), '1,2');
  assert.equal(r.results[1].childId, 'c18');
  assert.equal(String(r.results[1].questionNo), '18');
  assert.equal(r.results[1].applied, 0);
  assert.deepEqual(plain(r.totals), { applied: 2, bindingRecovered: 1, annotationApplied: 3, rescued: 0, recovered: 1, queuesFixed: 2 });
  assert.equal(h.state.polls.length, 2);
  assert.equal(h.state.polls[0].id, 'c17');
  assert.equal(h.state.polls[0].scope, 'c17', '离线轮询时解析路径的作用域必须是该子会话');
  assert.equal(h.state.polls[0].cfg.weeklyParent.parentId, 'P1');
  assert.equal(String(h.state.polls[0].cfg.weeklyParent.questionNo), '17');
  assert.equal(h.state.polls[0].globalCurrent, 'P1', '轮询进行中全局当前会话不得被切到子会话');
  assert.equal(h.state.polls[0].globalCfg.weekly && h.state.polls[0].globalCfg.weekly.enabled, true, '轮询进行中全局配置始终是父任务');
  assert.equal(h.state.polls[0].globalCfg.weeklyParent, undefined);
  assert.equal(h.state.polls[1].id, 'c18');
  assert.equal(h.state.polls[1].scope, 'c18');
  assert.equal(String(h.state.polls[1].cfg.weeklyParent.questionNo), '18');
  assert.equal(h.state.polls[1].globalCurrent, 'P1');
  assert.equal(h.state.polls[1].globalCfg.weekly && h.state.polls[1].globalCfg.weekly.enabled, true);
  assert.equal(h.state.polls[1].globalCfg.weeklyParent, undefined);
  // 归档的旧子会话与别的父任务的子会话都不参与
  assert.ok(!h.state.polls.some(p => p.id === 'c17-old' || p.id === 'x17'));
  // 全程不切全局当前会话/配置，也不覆盖全局进度镜像
  assert.equal(h.currentId(), 'P1');
  assert.equal(h.configJson().weekly.enabled, true);
  assert.equal(String(h.configJson().subject), '数学');
  assert.equal(h.state.progress.length, 0);
});

test('questionKeys 只轮询指定题的子会话；空数组不筛选；指定了没有子会话的题时不轮询任何会话', async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  h.state.poll = () => ({ ok: true, applied: 1, lanes: [1] });
  let r = await h.call('weekly-pool-poll', { parentId: 'P1', questionKeys: ['18'] });
  assert.equal(r.ok, true); assert.equal(r.children, 1);
  assert.equal(h.state.polls.length, 1); assert.equal(h.state.polls[0].id, 'c18');
  assert.equal(r.totals.applied, 1);
  h.state.polls.length = 0;
  r = await h.call('weekly-pool-poll', { questionKeys: [] });
  assert.equal(r.ok, true); assert.equal(r.children, 2); assert.equal(h.state.polls.length, 2);
  h.state.polls.length = 0;
  h.state.progress.length = 0;
  r = await h.call('weekly-pool-poll', { questionKeys: ['99'] });
  assert.equal(r.ok, true); assert.equal(r.children, 0); assert.equal(h.state.polls.length, 0);
  assert.equal(h.currentId(), 'P1');
  assert.equal(h.state.progress.length, 0);
});

test('单个子会话轮询失败不阻断其余：失败行带错误与题号、其余继续并聚合成功部分、最后仍恢复父任务现场；失败后锁已释放', async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  h.state.poll = (cur) => cur.id === 'c17' ? { ok: false, error: '17题结果文件损坏' } : { ok: true, applied: 1, annotationApplied: 2, lanes: [1] };
  const r = await h.call('weekly-pool-poll', {});
  assert.equal(r.ok, false); assert.equal(r.code, 'weekly-pool-poll-partial');
  assert.match(r.error, /第17题/); assert.match(r.error, /17题结果文件损坏/);
  assert.equal(r.children, 2);
  assert.equal(r.results[0].ok, false); assert.equal(r.results[0].error, '17题结果文件损坏');
  assert.equal(r.results[1].ok, true); assert.equal(r.results[1].applied, 1);
  assert.equal(r.totals.applied, 1); assert.equal(r.totals.annotationApplied, 2);
  assert.equal(r.errors.length, 1); assert.equal(r.errors[0].childId, 'c17');
  assert.equal(h.state.polls.length, 2, '第一题失败后仍要轮询下一题');
  assert.equal(h.state.polls[1].id, 'c18');
  assert.equal(h.currentId(), 'P1'); assert.equal(h.configJson().weekly.enabled, true);
  assert.equal(h.state.progress.length, 0);
  // 失败返回后单飞锁已释放，可以立刻再来一轮
  h.state.poll = () => ({ ok: true, applied: 0, lanes: [] });
  const again = await h.call('weekly-pool-poll', {});
  assert.equal(again.ok, true);
});

test('某个子会话轮询抛异常也会被收敛为该子会话的失败，不阻断其余、不把异常泄漏出 IPC', async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  h.state.poll = (cur) => {
    if (cur.id === 'c17') throw new Error('模拟17题轮询崩溃');
    return { ok: true, applied: 1, lanes: [1] };
  };
  const r = await h.call('weekly-pool-poll', {});
  assert.equal(r.ok, false); assert.equal(r.code, 'weekly-pool-poll-partial');
  assert.equal(r.results[0].ok, false); assert.match(r.results[0].error, /模拟17题轮询崩溃/);
  assert.equal(r.results[1].ok, true); assert.equal(r.results[1].applied, 1);
  assert.equal(h.state.polls.length, 2);
  assert.equal(h.currentId(), 'P1');
  assert.equal(h.configJson().subject, '数学');
});

test('父任务名下没有未归档子会话时：不轮询、返回空结果、现场不变', async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  for (const id of ['c17', 'c18']) fs.unlinkSync(path.join(h.sessionsDir, id + '.json'));
  const beforeConfig = JSON.stringify(h.configJson());
  const r = await h.call('weekly-pool-poll', {});
  assert.equal(r.ok, true); assert.equal(r.children, 0); assert.equal(r.results.length, 0);
  assert.equal(r.totals.applied, 0);
  assert.equal(h.state.polls.length, 0);
  assert.equal(h.currentId(), 'P1');
  assert.equal(JSON.stringify(h.configJson()), beforeConfig);
  assert.equal(h.state.progress.length, 0);
});

test('单飞互斥：池轮询在子会话挂起时，再发轮询/周期/写回/对账都返回 weekly-ledger-busy 且不产生新轮询；放行后恢复现场并释放锁', async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let first = true;
  h.state.poll = async (cur) => {
    if (cur.id === 'c17' && first) { first = false; return await gate; }
    return { ok: true, applied: 1, lanes: [1] };
  };
  const p1 = h.call('weekly-pool-poll', { parentId: 'P1' });
  await Promise.resolve(); await Promise.resolve();
  assert.equal(h.state.polls.length, 1, '第一轮已进入第一题并挂起');
  assert.equal(h.state.polls[0].id, 'c17', '第一轮在子会话作用域里处理 c17');
  assert.equal(h.currentId(), 'P1', '挂起期间全局当前会话仍保持父任务');
  for (const [name, payload] of [['weekly-pool-poll', {}], ['weekly-ledger-cycle', {}], ['weekly-ledger-writeback', {}], ['weekly-ledger-reconcile', {}]]) {
    const busy = await h.call(name, payload);
    assert.equal(busy.ok, false); assert.equal(busy.code, 'weekly-ledger-busy', name + ' 应被单飞锁挡住');
  }
  assert.equal(h.state.polls.length, 1, '被挡住的调用不产生任何轮询/切会话动作');
  release({ ok: true, applied: 2, lanes: [1] });
  const r = await p1;
  assert.equal(r.ok, true); assert.equal(r.children, 2);
  assert.equal(r.totals.applied, 3);
  assert.equal(h.currentId(), 'P1');
  assert.equal(h.state.polls.length, 2);
  const again = await h.call('weekly-pool-poll', {});
  assert.equal(again.ok, true);
  assert.equal(h.state.polls.length, 4, '锁释放后可以开始新一轮');
});
