'use strict';
// Phase 2：周测身份随卷持久化。子会话每一份卷记下所属父任务/题号 key，重启、导入、聚合与后续路由都靠它。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..', '02-旧软件-稳定版');
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');

function loadHelpers() {
  const begin = main.indexOf('function weeklyIdentityOf(s) {');
  const end = main.indexOf('function currentSession() {', begin);
  assert.ok(begin > 0 && end > begin, 'weekly identity helpers must exist before currentSession');
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(main.slice(begin, end), ctx);
  return ctx;
}

test('旧单题会话与周测父任务不写题目归属；子会话才有 identity', () => {
  const h = loadHelpers();
  assert.equal(h.weeklyIdentityOf({ id: 'plain', config: {} }), null);
  assert.equal(h.weeklyIdentityOf({ id: 'parent', config: { weekly: { enabled: true, questions: [] } } }), null);
  assert.equal(h.weeklyIdentityOf(null), null);
  assert.equal(h.weeklyIdentityOf({ weeklyParent: { questionKey: '1' } }), null); // 缺 parentId
  assert.equal(h.weeklyIdentityOf({ weeklyParent: { parentId: 'p' } }), null); // 缺 questionKey
  assert.deepEqual({ ...h.weeklyIdentityOf({ weeklyParent: { parentId: 'p-1', questionKey: '3', questionNo: '3' } }) }, { parentId: 'p-1', questionKey: '3', questionNo: '3' });
  // questionNo 缺失时退回 questionKey，不产生 undefined 字段
  assert.deepEqual({ ...h.weeklyIdentityOf({ weeklyParent: { parentId: 'p-1', questionKey: '4' } }) }, { parentId: 'p-1', questionKey: '4', questionNo: '4' });
});

test('backfillWeeklyIdentity 给子会话里每份卷盖上 paperKey/weeklyParentId/weeklyQuestionNo；幂等且纠正错 key', () => {
  const h = loadHelpers();
  const legacy = { id: 'legacy', records: [{ no: '1', score: 3 }] };
  const before = JSON.stringify(legacy);
  assert.equal(h.backfillWeeklyIdentity(legacy), 0);
  assert.equal(JSON.stringify(legacy), before);
  assert.equal('paperKey' in legacy.records[0], false);

  const parent = { id: 'p-1', config: { weekly: { enabled: true, questions: [] } }, records: [] };
  assert.equal(h.backfillWeeklyIdentity(parent), 0);

  const child = { id: 'c-2', weeklyParent: { parentId: 'p-1', questionKey: '2', questionNo: '2' },
    records: [{ no: 'A', score: 5 }, { no: 'B', score: 0, paperKey: '9', weeklyParentId: 'other', weeklyQuestionNo: '9' }] };
  assert.equal(h.backfillWeeklyIdentity(child), 2);
  for (const r of child.records) {
    assert.equal(r.paperKey, '2');
    assert.equal(r.weeklyParentId, 'p-1');
    assert.equal(r.weeklyQuestionNo, '2');
  }
  // 已有的分数字段不被改动
  assert.equal(child.records[0].score, 5);
  assert.equal(child.records[1].score, 0);
  // 第二次是幂等的
  assert.equal(h.backfillWeeklyIdentity(child), 0);
  // 没有 records / records 不是数组时不炸
  assert.equal(h.backfillWeeklyIdentity({ weeklyParent: { parentId: 'p', questionKey: '1' } }), 0);
  assert.equal(h.backfillWeeklyIdentity({ weeklyParent: { parentId: 'p', questionKey: '1' }, records: null }), 0);
});

test('新采集的记录在创建时即带上题目归属；只有周测子会话才写入这些字段', () => {
  const at = main.indexOf("const aiScore = (p.aiScore == null && p.score == null) ? null : Number(p.aiScore == null ? p.score : p.aiScore);");
  assert.ok(at > 0);
  const block = main.slice(at, main.indexOf('s.records.push(rec);', at));
  assert.ok(block.indexOf('const weeklyIdentity = weeklyIdentityOf(s);') > 0);
  assert.ok(block.indexOf('...(weeklyIdentity ? { paperKey: weeklyIdentity.questionKey, weeklyParentId: weeklyIdentity.parentId, weeklyQuestionNo: weeklyIdentity.questionNo } : {})') > 0);
  // 单题会话 weeklyIdentity 为 null，展开空对象，记录形状保持旧版一致（不写 undefined 字段）
  assert.ok(!/paperKey:\s*undefined/.test(block));
});

test('currentSession / session-open / weekly-plan 都会为老数据补记身份', () => {
  const cs = main.indexOf('function currentSession() {');
  const csBlock = main.slice(cs, main.indexOf('function sessionDataDir() {', cs));
  const hydrate = csBlock.indexOf('const s = hydrateSessionImages(readJson(sessionPath(cur.id), null));');
  const backfill = csBlock.indexOf('if (s) backfillWeeklyIdentity(s);');
  assert.ok(hydrate > 0 && backfill > hydrate, 'currentSession 读完会话后要先补周测身份');
  const so = main.indexOf("ipcMain.handle('session-open'");
  const soBlock = main.slice(so, main.indexOf("ipcMain.handle('session-delete'", so));
  assert.ok(soBlock.includes('if (!s.archived && !s.imported && backfillWeeklyIdentity(s) > 0) saveSession(s);'));
  assert.ok(soBlock.indexOf('backfillWeeklyIdentity(s) > 0') < soBlock.indexOf('writeJson(CURRENT_FILE, { id: s.id });') || soBlock.indexOf('backfillWeeklyIdentity(s) > 0') < soBlock.indexOf('return { ok: true, session: s, view: buildView(s) };'));
  const wp = main.indexOf("ipcMain.handle('weekly-plan'");
  const wpBlock = main.slice(wp, main.indexOf("ipcMain.handle('session-image'", wp));
  assert.ok(wpBlock.includes('if (child) { backfillWeeklyIdentity(child); sessions.push(child); }'));
});
