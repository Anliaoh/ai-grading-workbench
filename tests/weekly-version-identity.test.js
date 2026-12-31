'use strict';
// 周测每题材料/标准版本号回归：路线第 2 步要求周测身份持久化带上“这题按哪版材料、哪版标准”。
// 版本号随 配置→子会话归属快照→卷面记录→分享包 全程迁移；未登记版本的旧配置/旧子会话保持原形状。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const ROOT = path.join(__dirname, '..', '02-旧软件-稳定版');
const WeeklyMode = require(path.join(ROOT, 'src', 'grading', 'weekly-mode.js'));
const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');

const RAW = {
  enabled: true,
  questions: [
    { key: '17', no: '17', title: '第17题', totalPapers: 4, keepTail: 1, fullScore: 20, rubric: '17评分标准', answer: '17参考答案', original: '17题干', materialsVersion: '  材料2026.12修订  ', standardVersion: ' 标准v2 ' },
    { key: '18', no: '18', title: '第18题', totalPapers: 3, keepTail: 1, fullScore: 10, rubric: '18评分标准' }
  ]
};

function identityHarness() {
  const begin = main.indexOf('function weeklyIdentityOf(s) {');
  const end = main.indexOf('function currentSession() {', begin);
  assert.ok(begin > 0 && end > begin, 'main.js 里找不到 weeklyIdentityOf');
  const ctx = {};
  vm.runInNewContext(main.slice(begin, end), ctx, { filename: 'main-weekly-identity-version-slice.js' });
  return ctx;
}

function packageHarness() {
  const begin = main.indexOf('function recordPackageSafeConfig(raw) {');
  const end = main.indexOf('function recordPackageExportRecord(raw) {', begin);
  assert.ok(begin > 0 && end > begin, 'main.js 里找不到 recordPackageSafeConfig');
  const DEFAULT_CONFIG = { offline: { enabled: false, lanes: 2, batchSize: 1 } };
  function normalizeConfig(raw) {
    const cfg = { ...DEFAULT_CONFIG, ...(raw || {}) };
    cfg.offline = { ...DEFAULT_CONFIG.offline, ...((raw && raw.offline) || {}) };
    const weekly = WeeklyMode.normalizeWeeklyConfig(raw && raw.weekly);
    cfg.weekly = weekly.ok ? { enabled: !!weekly.enabled, questions: weekly.questions || [] }
      : { enabled: true, questions: [], error: weekly.error };
    return cfg;
  }
  const ctx = { path, normalizeConfig, DEFAULT_CONFIG, WeeklyMode, console };
  vm.runInNewContext(main.slice(begin, end), ctx, { filename: 'main-record-package-version-slice.js' });
  return ctx;
}

test('normalizeWeeklyConfig：每题材料/标准版本号裁剪空白，未登记的题为空串', () => {
  const cfg = WeeklyMode.normalizeWeeklyConfig(RAW);
  assert.equal(cfg.ok, true);
  assert.equal(cfg.questions[0].materialsVersion, '材料2026.12修订');
  assert.equal(cfg.questions[0].standardVersion, '标准v2');
  assert.equal(cfg.questions[1].materialsVersion, '');
  assert.equal(cfg.questions[1].standardVersion, '');
  // 版本号不进评分口径：题号/标准/份数/留尾仍是原来的值
  assert.equal(cfg.questions[0].rubric, '17评分标准');
  assert.equal(cfg.questions[0].totalPapers, 4);
  assert.equal(cfg.questions[0].keepTail, 1);
});

test('childConfigForQuestion：登记版本的题把版本快照写进 config.weeklyParent，未登记保持旧三项', () => {
  const norm = WeeklyMode.normalizeWeeklyConfig(RAW);
  const a = WeeklyMode.childConfigForQuestion(RAW, norm.questions[0], 'P1');
  const b = WeeklyMode.childConfigForQuestion(RAW, norm.questions[1], 'P1');
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(a.config.weeklyParent.parentId, 'P1');
  assert.equal(a.config.weeklyParent.questionKey, '17');
  assert.equal(a.config.weeklyParent.materialsVersion, '材料2026.12修订');
  assert.equal(a.config.weeklyParent.standardVersion, '标准v2');
  // 子会话不继承父任务的周测开关，版本只留在归属快照里
  assert.equal(a.config.weekly.enabled, false);
  assert.equal(a.weeklyParent, undefined, '真实子会话身份只在 config.weeklyParent');
  assert.equal(JSON.stringify(b.config.weeklyParent), JSON.stringify({ parentId: 'P1', questionKey: '18', questionNo: '18' }));
  // 旧配置（完全没版本字段）走同一产出仍是旧形状
  const legacyRaw = { enabled: true, questions: [{ no: '17', totalPapers: 4, keepTail: 1, rubric: '旧标准' }, { no: '18', totalPapers: 3, keepTail: 1, rubric: '旧标准2' }] };
  const legacy = WeeklyMode.childConfigForQuestion(legacyRaw, legacyRaw.questions[0], 'P1');
  assert.equal(JSON.stringify(legacy.config.weeklyParent), JSON.stringify({ parentId: 'P1', questionKey: '17', questionNo: '17' }));
});

test('weeklyIdentityOf/backfillWeeklyIdentity：版本随身份盖到每份卷上，改版会重盖，二次补记幂等', () => {
  const h = identityHarness();
  const built = WeeklyMode.childConfigForQuestion(RAW, RAW.questions[0], 'P1');
  assert.equal(built.ok, true);
  const child = { id: 'c17', config: built.config, records: [{ no: '17-01' }, { no: '17-02', paperKey: '99', weeklyMaterialsVersion: '旧材料', weeklyStandardVersion: '旧标准' }] };
  assert.deepEqual({ ...h.weeklyIdentityOf(child) }, { parentId: 'P1', questionKey: '17', questionNo: '17', materialsVersion: '材料2026.12修订', standardVersion: '标准v2' });
  assert.equal(h.backfillWeeklyIdentity(child), 2);
  for (const r of child.records) {
    assert.equal(r.paperKey, '17');
    assert.equal(r.weeklyParentId, 'P1');
    assert.equal(r.weeklyQuestionNo, '17');
    assert.equal(r.weeklyMaterialsVersion, '材料2026.12修订');
    assert.equal(r.weeklyStandardVersion, '标准v2');
  }
  assert.equal(h.backfillWeeklyIdentity(child), 0, '版本已经一致时二次补记必须无改动');
  // 只改标准版本：卷面标准版本必须跟着重盖
  const bumped = WeeklyMode.childConfigForQuestion({ ...RAW, questions: [{ ...RAW.questions[0], standardVersion: '标准v3' }, RAW.questions[1]] }, { ...RAW.questions[0], standardVersion: '标准v3' }, 'P1');
  const child2 = { id: 'c17b', config: bumped.config, records: [{ no: '17-01', paperKey: '17', weeklyParentId: 'P1', weeklyQuestionNo: '17', weeklyMaterialsVersion: '材料2026.12修订', weeklyStandardVersion: '标准v2' }] };
  assert.equal(h.backfillWeeklyIdentity(child2), 1);
  assert.equal(child2.records[0].weeklyStandardVersion, '标准v3');
  // 未登记版本的旧子会话：身份仍是三项、卷面不出现版本字段
  const legacyBuilt = WeeklyMode.childConfigForQuestion(RAW, RAW.questions[1], 'P1');
  const legacyChild = { id: 'c18', config: legacyBuilt.config, records: [{ no: '18-01' }] };
  assert.deepEqual({ ...h.weeklyIdentityOf(legacyChild) }, { parentId: 'P1', questionKey: '18', questionNo: '18' });
  assert.equal(h.backfillWeeklyIdentity(legacyChild), 1);
  assert.equal('weeklyMaterialsVersion' in legacyChild.records[0], false);
  assert.equal('weeklyStandardVersion' in legacyChild.records[0], false);
});

test('recordPackageSafeConfig：父任务每题版本与子会话归属版本都随分享包往返，旧数据仍是三项', () => {
  const h = packageHarness();
  const safe = h.recordPackageSafeConfig({ subject: '数学', weekly: RAW });
  assert.equal(safe.weekly.questions[0].materialsVersion, '材料2026.12修订');
  assert.equal(safe.weekly.questions[0].standardVersion, '标准v2');
  // 未登记版本的题在导出后经 normalize 仍是空串，不会凭空造出版本
  assert.equal(safe.weekly.questions[1].materialsVersion, '');
  assert.equal(safe.weekly.questions[1].standardVersion, '');
  const norm = WeeklyMode.normalizeWeeklyConfig(safe.weekly);
  assert.equal(norm.ok, true);
  const child = WeeklyMode.childConfigForQuestion(safe, norm.questions[0], 'share-parent-1');
  assert.equal(child.ok, true);
  assert.equal(child.config.weeklyParent.materialsVersion, '材料2026.12修订');
  assert.equal(child.config.weeklyParent.standardVersion, '标准v2');
  // 子会话自己的配置再导出导入：归属与版本一起保留，多余密钥/路径仍被剥掉
  const dirtyChildCfg = { ...child.config, apiKey: 'sk-x', weeklyParent: { ...child.config.weeklyParent, apiKey: 'sk-x', path: 'C:\\secret' } };
  const safeChild = h.recordPackageSafeConfig(dirtyChildCfg);
  assert.equal(safeChild.weeklyParent.parentId, 'share-parent-1');
  assert.equal(safeChild.weeklyParent.questionKey, '17');
  assert.equal(safeChild.weeklyParent.materialsVersion, '材料2026.12修订');
  assert.equal(safeChild.weeklyParent.standardVersion, '标准v2');
  assert.equal(safeChild.weeklyParent.apiKey, undefined);
  assert.equal(safeChild.weeklyParent.path, undefined);
  // 导入后的会话：版本身份仍能读出并给卷盖章
  const ih = identityHarness();
  const imported = { id: 'share-1', config: safeChild, records: [{ no: '17-01' }] };
  assert.equal(ih.backfillWeeklyIdentity(imported), 1);
  assert.equal(imported.records[0].paperKey, '17');
  assert.equal(imported.records[0].weeklyMaterialsVersion, '材料2026.12修订');
  assert.equal(imported.records[0].weeklyStandardVersion, '标准v2');
  // 没有版本的旧子会话导出仍是原三项
  const legacyChildCfg = { weeklyParent: { parentId: ' P2 ', questionKey: '18', questionNo: 18, apiKey: 'sk-x', path: 'C:\\secret' } };
  const legacySafe = h.recordPackageSafeConfig(legacyChildCfg);
  assert.equal(JSON.stringify(legacySafe.weeklyParent), JSON.stringify({ parentId: 'P2', questionKey: '18', questionNo: '18' }));
});

test('看板/周测预检透出版本号；正式周测入口接入后返回 ready:true', () => {
  const norm = WeeklyMode.normalizeWeeklyConfig(RAW);
  const summary = WeeklyMode.summarizeWeekly(RAW, []);
  assert.equal(summary.ok, true);
  assert.equal(summary.lanes[0].materialsVersion, '材料2026.12修订');
  assert.equal(summary.lanes[0].standardVersion, '标准v2');
  assert.equal('materialsVersion' in summary.lanes[1], false, '未登记版本的题不额外加字段');
  const agg = WeeklyMode.aggregateWeeklyProgress(RAW, 'P1', []);
  assert.equal(agg.ok, true);
  assert.equal(agg.lanes[0].materialsVersion, '材料2026.12修订');
  // 预检 handler 的 lane 映射必须带上两个版本字段
  const planBegin = main.indexOf("ipcMain.handle('weekly-plan'");
  const planSlice = main.slice(planBegin, main.indexOf("ipcMain.handle('weekly-ledger'", planBegin));
  assert.match(planSlice, /materialsVersion:\s*x\.materialsVersion/);
  assert.match(planSlice, /standardVersion:\s*x\.standardVersion/);
  assert.match(planSlice, /ready:\s*true/);
  assert.ok(!planSlice.includes('weekly-runtime-not-wired'));
  assert.ok(norm.questions[0].materialsVersion, '归一化后的版本号是预检与建子会话的同一来源');
});
