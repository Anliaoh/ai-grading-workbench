'use strict';
// 周测记录跨导出/导入（批阅记录分享包）回归：路线第 2 步要求 paperKey 归属与每题材料走通导入链路。
// 导出/导入共用 recordPackageSafeConfig 的白名单；它漏掉 weekly / weeklyParent 时，导入后的周测
// 父任务丢每题标准、子会话认不出自己属于哪道题，卷上的 paperKey 也会变成孤儿字段。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const ROOT = path.join(__dirname, '..', '02-旧软件-稳定版');
const WeeklyMode = require(path.join(ROOT, 'src', 'grading', 'weekly-mode.js'));
const RecordsPackage = require(path.join(ROOT, 'src', 'records', 'package.js'));
const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');

const RAW = {
  enabled: true,
  questions: [
    {
      key: '17', no: '17', title: '第17题', totalPapers: 4, keepTail: 1, fullScore: 20,
      rubric: '17评分标准', answer: '17参考答案', original: '17题干',
      originalFiles: [{ name: '17题干.png', path: 'C:\\Users\\老师\\work\\17题干.png', type: 'image/png', size: 1024 }],
      materials: {
        original: { text: '17题干', files: [{ name: '17题干.png', path: 'C:\\Users\\老师\\work\\17题干.png', type: 'image/png', size: 1024 }] },
        answer: { text: '17参考答案', files: [] },
        rubric: { text: '17评分标准', files: [{ name: '17标准.png', path: 'D:\\私密\\17标准.png' }] }
      }
    },
    {
      key: '18', no: '18', title: '第18题', totalPapers: 3, keepTail: 1, fullScore: 10,
      rubric: '18评分标准', answer: '18参考答案', original: '18题干',
      originalFiles: [], answerFiles: [], rubricFiles: [],
      materials: {
        original: { text: '18题干', files: [] },
        answer: { text: '18参考答案', files: [] },
        rubric: { text: '18评分标准', files: [] }
      }
    }
  ]
};

function harness() {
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
  vm.runInNewContext(main.slice(begin, end), ctx, { filename: 'main-record-package-safe-config-slice.js' });
  return ctx;
}

test('父任务周测配置随分享包迁移：每题材料/标准保留，本机路径与密钥不导出', () => {
  const h = harness();
  const safe = h.recordPackageSafeConfig({
    subject: '数学',
    endpoint: 'https://secret.example/api',
    apiKey: 'sk-should-not-leave',
    weekly: RAW
  });
  assert.equal(safe.apiKey, undefined);
  assert.equal(safe.endpoint, undefined);
  assert.equal(safe.subject, '数学');
  assert.ok(safe.weekly && Array.isArray(safe.weekly.questions), '导出配置必须带周测题目');
  assert.equal(safe.weekly.enabled, true);
  assert.equal(safe.weekly.questions.length, 2);
  assert.deepEqual(safe.weekly.questions.map(q => [q.key, q.no, q.totalPapers, q.keepTail, q.fullScore]), [['17', '17', 4, 1, 20], ['18', '18', 3, 1, 10]]);
  const q17 = safe.weekly.questions[0];
  assert.equal(q17.rubric, '17评分标准');
  assert.equal(q17.answer, '17参考答案');
  assert.equal(q17.materials.rubric.text, '17评分标准');
  assert.equal(q17.materials.original.text, '17题干');
  for (const f of [q17.originalFiles[0], q17.materials.original.files[0], q17.materials.rubric.files[0]]) {
    assert.ok(f && typeof f === 'object');
    assert.ok(f.name && /17/.test(f.name));
    assert.equal(f.path, undefined, '分享包不能带本机文件路径');
  }
  const rawText = JSON.stringify(safe);
  assert.equal(rawText.includes('Users'), false);
  assert.equal(rawText.includes('私密'), false);
  assert.equal(rawText.includes('secret.example'), false);
  assert.equal(rawText.includes('sk-should-not-leave'), false);
});

test('子会话 config.weeklyParent 随分享包迁移，只留归属三项，导入后仍认得父任务与题号', () => {
  const h = harness();
  const child = WeeklyMode.childConfigForQuestion(RAW, RAW.questions[0], 'P1');
  assert.equal(child.ok, true);
  assert.equal(child.config.weeklyParent.parentId, 'P1');
  const safe = h.recordPackageSafeConfig(child.config);
  assert.equal(JSON.stringify(safe.weeklyParent), JSON.stringify({ parentId: 'P1', questionKey: '17', questionNo: '17' }));
  // 导入后会话形状：归属只在 config.weeklyParent
  const importedShape = { id: 'share-20261229-aaaa', config: safe, records: [{ no: '17-01' }] };
  assert.equal(importedShape.weeklyParent, undefined);
  assert.deepEqual({ ...WeeklyMode.weeklyParentOf(importedShape) }, { parentId: 'P1', questionKey: '17', questionNo: '17' });
  // 多余字段不泄露；空 parentId 的伪归属不导出
  const dirty = h.recordPackageSafeConfig({ weeklyParent: { parentId: ' P2 ', questionKey: '18', questionNo: 18, apiKey: 'sk-x', path: 'C:\\secret' } });
  assert.equal(JSON.stringify(dirty.weeklyParent), JSON.stringify({ parentId: 'P2', questionKey: '18', questionNo: '18' }));
  const none = h.recordPackageSafeConfig({ weeklyParent: { parentId: '   ', questionKey: '17' } });
  assert.equal(none.weeklyParent, undefined);
  // 普通单题/父任务没有 weeklyParent，不应凭空造出归属
  assert.equal(h.recordPackageSafeConfig({ weekly: RAW }).weeklyParent, undefined);
});

test('卷上的周测身份字段经 RecordsPackage 导出/导入后仍在，导入仍按归档语义清待办', () => {
  const rec = {
    no: '17-01', offlineScore: 18, offlineState: 'graded',
    paperKey: '17', weeklyParentId: 'P1', weeklyQuestionNo: '17',
    siteSubmitState: 'submitted', siteSyncPending: true, needsRecheck: true, recheckStale: true,
    recheckState: 'undecided', boxesNeedRedraw: true, tailConfirm: true, allReviewed: false,
    image: 'data:image/png;base64,AAAA', imageFile: 'x.png'
  };
  const exported = RecordsPackage.exportRecord(rec);
  assert.equal(exported.paperKey, '17');
  assert.equal(exported.weeklyParentId, 'P1');
  assert.equal(exported.weeklyQuestionNo, '17');
  assert.equal(exported.image, 'data:image/png;base64,AAAA');
  exported.siteSyncPending = true; // 模拟分享包里的旧待办标记
  const imported = RecordsPackage.importRecord(exported);
  assert.equal(imported.paperKey, '17');
  assert.equal(imported.weeklyParentId, 'P1');
  assert.equal(imported.weeklyQuestionNo, '17');
  assert.equal(imported.siteSyncPending, false);
  assert.equal(imported.needsRecheck, false);
  assert.equal(imported.recheckStale, false);
  assert.equal(imported.boxesNeedRedraw, false);
  assert.equal(imported.tailConfirm, false);
  assert.equal(imported.recheckState, 'archived');
  assert.equal(imported.allReviewed, true);
  assert.equal(imported.no, '17-01');
  // 导出/导入 handler 真的用了白名单函数；两处各一次
  assert.equal((main.match(/config: recordPackageSafeConfig\(s\.config\),/g) || []).length, 1);
  assert.equal((main.match(/config: recordPackageSafeConfig\(src\.config \|\| \{\}\),/g) || []).length, 1);
});

test('父任务配置经白名单往返后仍能被子会话创建器识别为周测父任务', () => {
  const h = harness();
  const safeParent = h.recordPackageSafeConfig({ subject: '语文', weekly: RAW });
  const normParent = WeeklyMode.normalizeWeeklyConfig(safeParent.weekly);
  assert.equal(normParent.ok, true);
  assert.equal(normParent.enabled, true);
  assert.deepEqual(normParent.questions.map(q => q.key), ['17', '18']);
  const child = WeeklyMode.childConfigForQuestion(safeParent, normParent.questions[1], 'share-parent-1');
  assert.equal(child.ok, true);
  assert.equal(child.config.weeklyParent.parentId, 'share-parent-1');
  assert.equal(child.config.weeklyParent.questionKey, '18');
  assert.equal(child.config.materials.rubric.text, '18评分标准');
  assert.equal(child.config.weekly.enabled, false, '子会话不能继承父任务的周测开关');
  assert.equal(child.config.totalPapers, 3, '子会话份数来自本题而不是父任务合计');
});
