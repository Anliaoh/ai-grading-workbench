const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const W = require('../02-旧软件-稳定版/src/grading/weekly-mode.js');

const ROOT = path.resolve(__dirname, '..', '02-旧软件-稳定版');
const html = fs.readFileSync(path.join(ROOT, 'src', 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(ROOT, 'src', 'app.js'), 'utf8');
const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
const preload = fs.readFileSync(path.join(ROOT, 'preload.js'), 'utf8');

const materials = {
  original: { text: '', files: [{ name: '整卷原题.pdf', url: 'data:one' }] },
  answer: { text: '三题参考答案', files: [] },
  rubric: { text: '19：12分；20：13分；21：12分', files: [] }
};

test('周测自动配置：从题目表和整卷材料生成每题完整配置，老师不填JSON', () => {
  const assignment = [
    { no: '19', title: '', fullScore: 12 },
    { no: '20', title: '', fullScore: 13 },
    { no: '21', title: '', fullScore: 12 }
  ];
  const out = W.buildWeeklyFromWorkspace({ assignment, materials, totalPapers: 79, keepTail: 3, questions: [] });
  assert.equal(out.ok, true);
  assert.equal(out.enabled, true);
  assert.equal(out.keepTail, 3);
  assert.equal(out.questions.length, 3);
  for (const q of out.questions) {
    assert.equal(q.totalPapers, 79);
    assert.equal(q.keepTail, 3);
    assert.equal(q.materials.rubric.text, materials.rubric.text);
    assert.equal(q.materials.original.files[0].name, '整卷原题.pdf');
    assert.equal(q.rubric, materials.rubric.text);
  }
  // 深拷贝：修改某题文件列表，不能污染老师上传的源材料或别的题。
  out.questions[0].materials.rubric.files.push({ name: 'only-one.pdf' });
  assert.equal(out.questions[2].materials.rubric.files.length, 0);
  assert.equal(materials.rubric.files.length, 0);
  // 派生子会话时每题都使用自己的题号/分数，总份数不乘题数。
  const child = W.childConfigForQuestion({ totalPapers: 79, materials, weekly: { keepTail: 3 } }, out.questions[1]);
  assert.equal(child.ok, true);
  assert.equal(child.config.offline.keepTail, 3);
  assert.equal(child.config.weeklyParent.questionNo, '20');
});

test('周测自动配置：已有逐题周测只改统一留尾数时保留原三题，不被旧题目表覆盖', () => {
  const oldQ = (no, fullScore) => ({ no, totalPapers: 79, keepTail: 3, fullScore,
    original: '整卷原题', materials: { original: { text: '整卷原题', files: [] }, rubric: { text: `${no}标准`, files: [] } } });
  const existing = W.normalizeWeeklyConfig({ enabled: true, questions: [oldQ('19', 12), oldQ('20', 13), oldQ('21', 12)] }, 3).questions;
  const out = W.buildWeeklyFromWorkspace({ assignment: [{ no: '19' }], materials, totalPapers: 79, keepTail: 1, questions: existing });
  assert.equal(out.ok, true);
  assert.deepEqual(out.questions.map(q => q.no), ['19', '20', '21']);
  assert.deepEqual(out.questions.map(q => q.fullScore), [12, 13, 12]);
  assert.ok(out.questions.every(q => q.keepTail === 1));
  assert.equal(out.questions[1].materials.rubric.text, '20标准');
});

test('周测自动配置：单题、缺标准、缺份数、重复题号都不悄悄启用', () => {
  assert.match(W.buildWeeklyFromWorkspace({ assignment: [{ no: '19' }], materials, totalPapers: 79, keepTail: 3 }).error, /至少.*两道题/);
  assert.match(W.buildWeeklyFromWorkspace({ assignment: [{ no: '19' }, { no: '20' }], materials: { ...materials, rubric: { text: '', files: [] } }, totalPapers: 79, keepTail: 3 }).error, /评分标准/);
  assert.match(W.buildWeeklyFromWorkspace({ assignment: [{ no: '19' }, { no: '20' }], materials, totalPapers: 0, keepTail: 3 }).error, /总份数/);
  assert.match(W.buildWeeklyFromWorkspace({ assignment: [{ no: '19' }, { no: '19' }], materials, totalPapers: 79, keepTail: 3 }).error, /重复/);
  const tail = W.buildWeeklyFromWorkspace({ assignment: [{ no: '19' }, { no: '20' }], materials, totalPapers: 79, keepTail: '999' });
  assert.equal(tail.ok, true);
  assert.equal(tail.keepTail, 40);
});

test('周测入口：唯一勾选和留尾数在第四步即可见，JSON/旧保存按钮仅作隐藏兼容', () => {
  const box = html.slice(html.indexOf('id="weeklyBox"'), html.indexOf('</div>', html.indexOf('id="btnWeeklySave"')) + 6);
  assert.match(box, /<input[^>]*type="checkbox"[^>]*id="wsWeeklyOn"/);
  assert.match(box, /<input[^>]*type="number"[^>]*id="wsWeeklyKeepTail"[^>]*value="3"/);
  assert.match(box, /<textarea[^>]*id="wsWeeklyJson"[^>]*hidden/);
  assert.match(box, /<button[^>]*id="btnWeeklySave"[^>]*hidden/);
  assert.ok(!/wsWeeklyJson.*placeholder/.test(html));
  assert.match(app, /wsWeeklyOn'\)\.onchange = saveWeeklyEditor/);
  assert.match(app, /wsWeeklyKeepTail'\)\.oninput = \(\) => scheduleWeeklyTailSave\(\)/);
  assert.match(app, /wsWeeklyKeepTail'\)\.onchange = \(\) => \{ clearTimeout\(weeklyTailTimer\); saveWeeklyEditor\(\); \}/);
  assert.match(app, /WeeklyMode\.buildWeeklyFromWorkspace\(\{/);
  // collectConfig 会再从兼容题目表读 assignment；必须先保留第2步的真实行并显式传入。
  assert.match(app, /const weeklyRows = collectWsAssignment/);
  assert.match(app, /assignment: weeklyRows/);
  assert.match(app, /const weeklyMaterials = JSON\.parse\(JSON\.stringify\(materials\)\)/);
  assert.match(app, /materials: weeklyMaterials/);
  assert.ok(!/JSON\.parse\(\$\('wsWeeklyJson'\)\.value/.test(app));
  assert.match(app, /未启用：' \+ built\.error/);
});

test('周测留尾数热输入：只走专用小通道，不改整卷材料、不全量扫描历史', () => {
  assert.match(main, /ipcMain\.handle\('weekly-set-keep-tail'/);
  assert.match(preload, /weeklySetKeepTail:\s*\(value\) => ipcRenderer\.invoke\('weekly-set-keep-tail'/);
  assert.match(app, /\$\('wsWeeklyKeepTail'\)\.oninput = \(\) => scheduleWeeklyTailSave\(\)/);
  assert.match(app, /window\.api\.weeklySetKeepTail\(commonTail\)/);
  // 快通道只碰全局配置、当前父会话和父任务之后创建的子会话，不能读全部历史卷。
  const quick = main.slice(main.indexOf("ipcMain.handle('weekly-set-keep-tail'"), main.indexOf("ipcMain.handle('wake-workbuddy'"));
  assert.match(quick, /if \(born > 0 && st\.mtimeMs < born - 60000\) continue/);
  assert.match(quick, /writeJson\(sf, s\)/);
  assert.doesNotMatch(quick, /write-config|backupSessionBeforeSave/);
  // 已启用的只改尾数时，不能进入重新克隆整卷材料/重建五题配置的旧路径。
  const quickUi = app.slice(app.indexOf('if (wantOn && cfg.weekly && cfg.weekly.enabled === true'), app.indexOf('const weeklyRows = collectWsAssignment'));
  assert.ok(quickUi.length > 50 && quickUi.length < 1800);
  assert.ok(!/collectConfig\(|buildWeeklyFromWorkspace|writeConfig/.test(quickUi));
});

test('周测后台标准答案验收：未分发不空扫历史，分发后只读已登记的少量子会话', () => {
  const daemon = main.slice(main.indexOf('function startRubricAiDaemon() {'), main.indexOf('function offlinePartDir('));
  assert.match(daemon, /const wd = offlinePaths\(s\)\.weeklyDir/);
  assert.ok(daemon.indexOf('if (!wd || !fs.existsSync(wd)) return;') < daemon.indexOf('const w = weeklyRubricSync(s)'));
  const sync = main.slice(main.indexOf('function weeklyRubricSync(parent) {'), main.indexOf("ipcMain.handle('weekly-dispatch'"));
  assert.match(sync, /const knownChildren = _weeklyRubricChildren\.get\(cacheKey\)/);
  assert.match(sync, /if \(!sessions\) sessions = loadWeeklySessionsForDispatch\(\)/);
  assert.ok(!/for \(const s of sessions\) hydrateSessionImages/.test(sync));
});

test('周测父任务后台轮询：试阅未分发或已批完时不空扫全部历史', () => {
  const gate = app.slice(app.indexOf('function weeklyParentJobsNeeded() {'), app.indexOf('// ===== 周测父任务：AI 分收齐后由老师接管受控阅卷网站'));
  assert.match(gate, /Array\.isArray\(l\.children\) && l\.children\.length > 0/);
  assert.match(gate, /if \(!act \|\| act\.kind === 'weekly-done'\) return false;/);
  const poolJob = app.slice(app.indexOf("name: 'weeklyParentPoolPoll'"), app.indexOf("name: 'weeklyParentSiteWriteback'"));
  const siteJob = app.slice(app.indexOf("name: 'weeklyParentSiteWriteback'"), app.indexOf('setInterval(() => { stageDispatcherTick()'));
  assert.match(poolJob, /when: \(\) => weeklyParentJobsNeeded\(\) && !document\.hidden/);
  assert.match(siteJob, /when: \(\) => weeklyParentJobsNeeded\(\) && !document\.hidden/);
  assert.ok(!/when: \(\) => !!weeklyParentNow\(\) && !document\.hidden/.test(app));
});

test('周测后台轮询：只剩老师判分时停表，老师定分刷新父计划后自动接力写回', () => {
  const gate = app.slice(app.indexOf('function weeklyParentJobsNeeded() {'), app.indexOf('// ===== 周测父任务：AI 分收齐后由老师接管受控阅卷网站'));
  assert.match(gate, /flowApi\.hasBackgroundWork\(p\)/);
  const refresh = app.slice(app.indexOf('async function refreshWeeklyReview('), app.indexOf('// 父任务统一核对入口'));
  assert.match(refresh, /applyWeeklyReviewSnapshot\(res, keepKey, beforeIndex\);/);
  assert.ok(refresh.indexOf('await refreshWeeklyParentPlan()') > refresh.indexOf('applyWeeklyReviewSnapshot(res, keepKey, beforeIndex)'));
});

test('周测后台轮询：会话收集/同步/池轮询共用 mtime+size 缓存，不每轮重读大 JSON', () => {
  const collect = main.slice(main.indexOf('function collectWeeklyChildSessionsForWriteback('), main.indexOf('// 站点回执→账本→子会话的记录闭环'));
  assert.ok(collect.includes('loadWeeklySessionsCached()'));
  assert.ok(!collect.includes('readJson('));
  const sync = main.slice(main.indexOf("ipcMain.handle('weekly-ledger-sync'"), main.indexOf('// 逐题写回前列出属于该父任务的周测子会话'));
  assert.ok(sync.includes('sessions = loadWeeklySessionsCached()'));
  assert.ok(!sync.includes('readdirSync(SESSIONS_DIR)'));
  const pool = main.slice(main.indexOf('async function weeklyLedgerPoolPollForCurrentSession('), main.indexOf("ipcMain.handle('weekly-pool-poll'"));
  assert.ok(pool.includes('const fresh = child;'));
  assert.ok(!pool.includes('readJson(sessionPath(child.id)'));
});
