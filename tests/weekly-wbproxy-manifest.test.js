'use strict';
// 周测 WB proxy 外部主控目录约定回归：外部 WorkBuddy 主控不认识周测子会话的随机 id，
// 只能读父任务固定位置的清单 sessions/<parentId>/weekly/wbproxy-manifest.json。
// 这里验证清单只投影当前版本、未归档、属于本父任务的子会话，并且每个子会话的目录都是独占隔离路径。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const ROOT = path.join(__dirname, '..', '02-旧软件-稳定版');
const WeeklyMode = require(path.join(ROOT, 'src', 'grading', 'weekly-mode.js'));
const WeeklyWbproxyManifest = require(path.join(ROOT, 'src', 'grading', 'weekly-wbproxy-manifest.js'));
const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
const preload = fs.readFileSync(path.join(ROOT, 'preload.js'), 'utf8');

const RAW = {
  enabled: true,
  questions: [
    { key: '17', no: '17', title: '第17题', totalPapers: 4, keepTail: 1, fullScore: 20, rubric: '17评分标准', materialsVersion: '材料v2', standardVersion: '标准v2' },
    { key: '18', no: '18', title: '第18题', totalPapers: 3, keepTail: 1, fullScore: 10, rubric: '18评分标准', materialsVersion: '材料v2', standardVersion: '标准v2' }
  ]
};

function childSession(id, raw, questionIndex, parentId) {
  const norm = WeeklyMode.normalizeWeeklyConfig(raw);
  const made = WeeklyMode.childConfigForQuestion(raw, norm.questions[questionIndex], parentId || 'P1');
  assert.equal(made.ok, true);
  return { id, config: made.config };
}

function tempDirs(t) {
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-wbproxy-manifest-'));
  t.after(() => fs.rmSync(userDir, { recursive: true, force: true }));
  return { userDir, sessionsDir: path.join(userDir, 'sessions') };
}

test('清单为每个当前版本子会话给出一题一行：独占 wbproxy 目录与任务/结果/启动旗标，回落到共享目录的路径不存在', () => {
  const userDir = 'C:/tmp/ai-grading-workbench';
  const sessionsDir = 'C:/tmp/ai-grading-workbench/sessions';
  const sessions = [childSession('C17', RAW, 0), childSession('C18', RAW, 1)];
  const out = WeeklyWbproxyManifest.buildWeeklyWbproxyManifest({
    weekly: RAW, parentId: 'P1', sessions, userDir, sessionsDir, now: () => Date.parse('2026-12-29T11:00:00.000Z')
  });
  assert.equal(out.ok, true);
  assert.equal(out.enabled, true);
  assert.equal(out.version, 1);
  assert.equal(out.parentId, 'P1');
  assert.equal(out.generatedAt, '2026-12-29T11:00:00.000Z');
  assert.equal(out.manifestName, 'wbproxy-manifest.json');
  assert.equal(out.lanes.length, 2);
  assert.deepEqual(out.missingQuestions, []);
  assert.deepEqual(out.staleChildren, []);
  const first = out.lanes[0];
  assert.equal(first.lane, 1);
  assert.equal(first.questionKey, '17');
  assert.equal(first.questionNo, '17');
  assert.equal(first.questionTitle, '第17题');
  assert.equal(first.childId, 'C17');
  assert.equal(first.wbproxyDir, path.join(sessionsDir, 'C17', 'wbproxy'));
  assert.equal(first.taskFile, path.join(sessionsDir, 'C17', 'wbproxy', 'task.json'));
  assert.equal(first.resultFile, path.join(sessionsDir, 'C17', 'wbproxy', 'result.json'));
  assert.equal(first.startFlag, path.join(sessionsDir, 'C17', 'wbproxy', 'start.flag'));
  assert.equal(first.offlineDir, path.join(sessionsDir, 'C17', 'offline'));
  assert.notEqual(first.wbproxyDir, path.join(userDir, 'wbproxy'), '周测子会话绝不能回落到旧共享 wbproxy 目录');
  assert.equal(out.lanes[1].lane, 2);
  assert.equal(out.lanes[1].questionKey, '18');
  assert.equal(out.lanes[1].childId, 'C18');
  assert.equal(out.lanes[1].wbproxyDir, path.join(sessionsDir, 'C18', 'wbproxy'));
});

test('停用/缺参/非法配置各自给出明确结果，不抛出', () => {
  const userDir = 'C:/tmp/u';
  assert.deepEqual(WeeklyWbproxyManifest.buildWeeklyWbproxyManifest({ weekly: { enabled: false }, parentId: 'P1', userDir }),
    { ok: true, enabled: false });
  const noParent = WeeklyWbproxyManifest.buildWeeklyWbproxyManifest({ weekly: RAW, userDir });
  assert.equal(noParent.ok, false);
  assert.equal(noParent.code, 'parent-required');
  const noUser = WeeklyWbproxyManifest.buildWeeklyWbproxyManifest({ weekly: RAW, parentId: 'P1' });
  assert.equal(noUser.ok, false);
  assert.equal(noUser.code, 'user-dir-required');
  const bad = WeeklyWbproxyManifest.buildWeeklyWbproxyManifest({ weekly: { enabled: true, questions: [{ key: '17', no: '17', totalPapers: 4 }] }, parentId: 'P1', userDir });
  assert.equal(bad.ok, false);
  assert.match(String(bad.error), /至少需要两道题/);
});

test('只列本父任务、当前版本、未归档的子会话：旧版本单列 staleChildren 不出目录，归档/别的父任务/未知题都被排除', () => {
  const userDir = 'C:/tmp/u';
  const sessionsDir = 'C:/tmp/u/sessions';
  const rawOld = { enabled: true, questions: [
    { ...RAW.questions[0], materialsVersion: '材料v1', standardVersion: '标准v1' },
    RAW.questions[1]
  ] };
  const stale17 = childSession('C17-old', rawOld, 0);
  const archived = childSession('C17-arch', RAW, 0);
  archived.archived = true;
  const good17 = childSession('C17-good', RAW, 0);
  const otherParent = childSession('C18-other', RAW, 1, 'P2');
  const orphan = childSession('C99', RAW, 0);
  orphan.config.weeklyParent = { parentId: 'P1', questionKey: '99', questionNo: '99' };
  const noId = { config: childSession('x', RAW, 1).config };
  const out = WeeklyWbproxyManifest.buildWeeklyWbproxyManifest({
    weekly: RAW, parentId: 'P1',
    sessions: [stale17, archived, good17, otherParent, orphan, noId], userDir, sessionsDir
  });
  assert.equal(out.ok, true);
  assert.deepEqual(out.lanes.map(l => l.childId), ['C17-good']);
  assert.deepEqual(out.lanes.map(l => l.questionKey), ['17']);
  assert.deepEqual(out.missingQuestions.map(q => q.questionKey), ['18']);
  assert.equal(out.staleChildren.length, 1);
  assert.equal(out.staleChildren[0].childId, 'C17-old');
  assert.equal(out.staleChildren[0].questionKey, '17');
  assert.equal(out.staleChildren[0].questionNo, '17');
  assert.equal(out.staleChildren[0].conflicts.length, 2);
  assert.equal('wbproxyDir' in out.staleChildren[0], false, '旧版本子会话不能拿到可写目录');
  // 老夹具把归属放在会话顶层 weeklyParent：同样认得并给出隔离目录
  const legacyTop = childSession('C18-top', RAW, 1);
  legacyTop.weeklyParent = legacyTop.config.weeklyParent;
  delete legacyTop.config.weeklyParent;
  const out2 = WeeklyWbproxyManifest.buildWeeklyWbproxyManifest({ weekly: RAW, parentId: 'P1', sessions: [legacyTop], userDir, sessionsDir });
  assert.equal(out2.ok, true);
  assert.deepEqual(out2.lanes.map(l => l.childId), ['C18-top']);
  assert.equal(out2.lanes[0].wbproxyDir, path.join(sessionsDir, 'C18-top', 'wbproxy'));
});

function manifestHarness(state, sessionsDir, offline) {
  const begin = main.indexOf('async function weeklyWbproxyManifestForCurrentSession(payload) {');
  const end = main.indexOf("\nipcMain.handle('weekly-wbproxy-manifest'", begin);
  assert.ok(begin > 0 && end > begin, 'main.js 里找不到 weeklyWbproxyManifestForCurrentSession');
  const ctx = {
    currentSession: () => state.session,
    WeeklyMode, WeeklyWbproxyManifest, path, fs,
    USER_DIR: path.dirname(sessionsDir),
    SESSIONS_DIR: sessionsDir,
    offlinePaths: () => offline,
    readJson: (file, dflt) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return dflt; } },
    backfillWeeklyIdentity: () => {}
  };
  vm.runInNewContext(main.slice(begin, end), ctx, { filename: 'main-weekly-wbproxy-manifest-slice.js' });
  return ctx.weeklyWbproxyManifestForCurrentSession;
}

test('主进程 weekly-wbproxy-manifest：校验当前会话/父任务后把清单原子写到 sessions/<parentId>/weekly/wbproxy-manifest.json', async (t) => {
  const { userDir, sessionsDir } = tempDirs(t);
  fs.mkdirSync(sessionsDir, { recursive: true });
  const child = childSession('C17-real', RAW, 0);
  fs.writeFileSync(path.join(sessionsDir, 'C17-real.json'), JSON.stringify(child), 'utf8');
  const weeklyDir = path.join(sessionsDir, 'P1', 'weekly');
  const state = { session: { id: 'P1', config: { weekly: RAW } } };
  const offline = { weeklyDir };
  const run = manifestHarness(state, sessionsDir, offline);
  const out = await run({ parentId: 'P1' });
  assert.equal(out.ok, true);
  assert.equal(out.enabled, true);
  assert.equal(out.parentId, 'P1');
  assert.equal(out.file, path.join(weeklyDir, 'wbproxy-manifest.json'));
  assert.equal(fs.existsSync(out.file), true);
  assert.equal(fs.existsSync(out.file + '.tmp'), false, '临时文件已 rename 成正式清单');
  const onDisk = JSON.parse(fs.readFileSync(out.file, 'utf8'));
  const { file, ...rest } = out;
  assert.deepEqual(onDisk, rest);
  assert.equal(onDisk.manifestName, 'wbproxy-manifest.json');
  assert.equal(onDisk.lanes.length, 1);
  assert.equal(onDisk.lanes[0].childId, 'C17-real');
  assert.equal(onDisk.lanes[0].wbproxyDir, path.join(sessionsDir, 'C17-real', 'wbproxy'));
  assert.notEqual(path.resolve(onDisk.lanes[0].wbproxyDir), path.resolve(userDir, 'wbproxy'));
  assert.deepEqual(onDisk.missingQuestions.map(q => q.questionKey), ['18']);

  const mismatch = await run({ parentId: 'OTHER' });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, 'parent-mismatch');
  state.session = { id: 'S1', config: { weekly: { enabled: false, questions: [] } } };
  const notParent = await run({});
  assert.equal(notParent.ok, false);
  assert.equal(notParent.code, 'not-weekly-parent');
  state.session = null;
  const none = await run({});
  assert.equal(none.ok, false);
  assert.equal(none.code, 'no-session');
});

test('静态接线：require、IPC 处理经同一把周测单飞锁、preload 暴露 weeklyWbproxyManifest', () => {
  assert.ok(main.includes("const WeeklyWbproxyManifest = require('./src/grading/weekly-wbproxy-manifest.js');"));
  const idx = main.indexOf("ipcMain.handle('weekly-wbproxy-manifest'");
  assert.ok(idx > 0, 'main.js 缺少 weekly-wbproxy-manifest IPC');
  const line = main.slice(idx, main.indexOf('\n', idx));
  assert.match(line, /weeklyLedgerExclusive\(\(\) => weeklyWbproxyManifestForCurrentSession\(payload\)\)/);
  assert.ok(preload.includes("weeklyWbproxyManifest: (payload) => ipcRenderer.invoke('weekly-wbproxy-manifest', payload),"));
});
