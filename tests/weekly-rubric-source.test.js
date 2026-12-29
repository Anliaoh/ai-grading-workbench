'use strict';
// 周测「标准答案先行」的参考答案投影回归：
// 实跑发现【标准答案核对指令】让总控读子会话 offline/rubric-source.json 的 text 字段，
// 但周测分发准备路径从未写过这份文件。这里锁住：
// ① prepareWeeklyChildStaticBatch 在子会话 offline 作用域里写 rubric-source.json；
// ② 写出的 rubric-source.json 带本题参考答案原文 text（materials 之外的第二条只读入口）；
// ③ 旧单题流程的 sourceKey 形状不变（不在 sourceKey 里加 text），升级不会误清已验收的 rubric。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..', '02-旧软件-稳定版');
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');

test('prepareWeeklyChildStaticBatch 在子会话 offline 作用域里写 rubric-source.json（否则核对指令指向不存在的文件）', () => {
  const begin = main.indexOf('function prepareWeeklyChildStaticBatch(child) {');
  const end = main.indexOf('async function weeklyDispatchForCurrentSession(payload) {', begin);
  assert.ok(begin > 0 && end > begin, '找不到 prepareWeeklyChildStaticBatch');
  const fn = main.slice(begin, end);
  assert.ok(fn.includes('writeOfflineRubricSource(child.config, child);'));
  // 必须在建批/生成指令之前写：核对指令要靠这份文件；且不改变已验收 rubric 的读取
  assert.ok(fn.indexOf('writeOfflineRubricSource(child.config, child);') < fn.indexOf('const bb = buildStaticGradeBatches(child);'));
  assert.ok(fn.includes('collectPrepareDispatchForSession(child, { save: (c) => saveWeeklyChildScoped(c || child) })'));
  // 真正调用时仍在 withOfflinePaths(child, ...) 作用域内
  assert.ok(main.includes('withOfflinePaths(child, () => prepareWeeklyChildStaticBatch(child))'));
});

function sourceHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-rubric-source-'));
  const rootDir = path.join(dir, 'sessions', 'child-19', 'offline');
  fs.mkdirSync(rootDir, { recursive: true });
  const paths = {
    root: rootDir,
    rubricSourceFile: path.join(rootDir, 'rubric-source.json'),
    rubricAiFile: path.join(rootDir, 'rubric.ai.json'),
    rubricAcceptedFile: path.join(rootDir, 'rubric-accepted.json'),
    rubricErrorFile: path.join(rootDir, 'rubric-error.json'),
    rubricFile: path.join(rootDir, 'rubric.json'),
    rubricOcrFile: path.join(rootDir, 'rubric.ocr.json'),
    rubricAssetsDir: path.join(rootDir, 'rubric-assets')
  };
  const ctx = {
    fs, path, console, Buffer, JSON, Date, Number, String, Array, Object, Math,
    offlinePaths: () => paths,
    readJson: (file, d) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return d; } },
    writeJson: (file, obj) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(obj, null, 2), 'utf8'); },
    readAcceptedRubric: () => null,
    _rubricAiErrorKey: ''
  };
  vm.createContext(ctx);
  const b = main.indexOf('function writeOfflineRubricSource(cfg, s, opts) {');
  const c = main.indexOf('function readAcceptedRubric(sessionId, cfg) {');
  const a = main.indexOf('function rubricTextOf(cfg) {');
  const d = main.indexOf('function currentTaskLabel() {', a);
  assert.ok(b > 0 && c > b && a > 0 && d > a);
  vm.runInContext(main.slice(b, c) + '\n' + main.slice(a, d), ctx);
  return { dir, rootDir, paths, ctx };
}

function childCfg(overrides) {
  return {
    subject: '生物学', selectedTaskNo: '19', maxScore: 12, scoreStep: 0.5,
    rubric: '19.【答案】本题考查群落的结构与演替。（每空 2 分）',
    materials: {
      rubric: { text: '19.【答案】本题考查群落的结构与演替。（每空 2 分）', files: [] },
      answer: { text: '', files: [] }
    },
    ...(overrides || {})
  };
}

test('写出的 rubric-source.json 带本题参考答案 text、会话/题号/满分，文本只来自本题材料', () => {
  const h = sourceHarness();
  const child = { id: 'child-19', config: childCfg() };
  const out = h.ctx.writeOfflineRubricSource(child.config, child);
  assert.equal(out.text, child.config.rubric);
  const disk = JSON.parse(fs.readFileSync(h.paths.rubricSourceFile, 'utf8'));
  assert.equal(disk.text, child.config.rubric);
  assert.equal(disk.sessionId, 'child-19');
  assert.equal(disk.questionNo, '19');
  assert.equal(disk.maxScore, 12);
  assert.equal(disk.scoreStep, 0.5);
  assert.ok(Array.isArray(disk.materials));
  assert.ok(disk.sourceKey, 'sourceKey 必须仍然存在');
  // sourceKey 不包含 text：形状与旧版逐字段一致（只看 sid/questionNo/maxScore/step/materials）
  const keyObj = JSON.parse(disk.sourceKey);
  assert.deepEqual(Object.keys(keyObj).sort(), ['materials', 'maxScore', 'questionNo', 'sid', 'step']);
  assert.equal(keyObj.sid, 'child-19');
  assert.equal(keyObj.questionNo, '19');
});

test('旧版 rubric-source.json 缺 text：同一 sourceKey 下补写 text，且不误清已验收 rubric 缓存', () => {
  const h = sourceHarness();
  const child = { id: 'child-19', config: childCfg() };
  const oldKey = JSON.stringify({ sid: 'child-19', questionNo: '19', maxScore: 12, step: 0.5, materials: [] });
  fs.writeFileSync(h.paths.rubricSourceFile, JSON.stringify({ schemaVersion: 1, sessionId: 'child-19', questionNo: '19', maxScore: 12, scoreStep: 0.5, materials: [], sourceKey: oldKey, at: '2026-12-01T00:00:00.000Z', note: 'old' }), 'utf8');
  fs.writeFileSync(h.paths.rubricAcceptedFile, JSON.stringify({ ok: true }), 'utf8');
  fs.writeFileSync(h.paths.rubricFile, JSON.stringify({ source: 'workbuddy-ai', status: 'ai-ready', sessionId: 'child-19', questionNo: '19', maxScore: 12 }), 'utf8');
  h.ctx.writeOfflineRubricSource(child.config, child);
  const disk = JSON.parse(fs.readFileSync(h.paths.rubricSourceFile, 'utf8'));
  assert.equal(disk.text, child.config.rubric);
  assert.equal(disk.sourceKey, oldKey, '同一材料/题号/sourceKey 不因补 text 而变化');
  assert.ok(fs.existsSync(h.paths.rubricAcceptedFile), '旧回执不能被补 text 误删');
  assert.ok(fs.existsSync(h.paths.rubricFile), '已验收 rubric.json 不能被补 text 误删');
});

test('只改参考答案正文：rubric-source.json 的 text 跟着更新，sourceKey 仍不含 text', () => {
  const h = sourceHarness();
  const child = { id: 'child-19', config: childCfg() };
  h.ctx.writeOfflineRubricSource(child.config, child);
  const first = JSON.parse(fs.readFileSync(h.paths.rubricSourceFile, 'utf8'));
  const changed = childCfg({ rubric: '19.【答案】修订后的评分要点：只认完整表述。', materials: { rubric: { text: '19.【答案】修订后的评分要点：只认完整表述。', files: [] }, answer: { text: '', files: [] } } });
  h.ctx.writeOfflineRubricSource(changed, child);
  const second = JSON.parse(fs.readFileSync(h.paths.rubricSourceFile, 'utf8'));
  assert.equal(second.text, '19.【答案】修订后的评分要点：只认完整表述。');
  assert.equal(second.sourceKey, first.sourceKey, 'sourceKey 保持旧形状，仅靠 text 比对触发更新');
});
