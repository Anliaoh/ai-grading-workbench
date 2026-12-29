'use strict';
// 周测子会话身份回归：session-new 只把 config 写进会话（childConfigForQuestion 把归属放在 config.weeklyParent），
// 真实子会话没有顶层 weeklyParent。路径隔离、身份补记、聚合与入账都必须认得 config 里的归属，
// 否则周测子会话会被当成旧单题落回共享目录，paperKey 也永远不会写上。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const os = require('node:os');
const path = require('node:path');
const ROOT = path.join(__dirname, '..', '02-旧软件-稳定版');
const SRC = path.join(ROOT, 'src', 'grading');
const WeeklyMode = require(path.join(SRC, 'weekly-mode.js'));
const OfflinePaths = require(path.join(SRC, 'offline-paths.js'));
const { createWeeklyLedger, syncGradedResults } = require(path.join(SRC, 'weekly-ledger.js'));
const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');

const RAW = { enabled: true, questions: [
  { no: '17', title: '17题', totalPapers: 4, keepTail: 1, fullScore: 20, rubric: '17标准' },
  { no: '18', title: '18题', totalPapers: 3, keepTail: 1, fullScore: 10, rubric: '18标准' }
] };

function realChildren() {
  const a = WeeklyMode.childConfigForQuestion(RAW, RAW.questions[0], 'P1');
  const b = WeeklyMode.childConfigForQuestion(RAW, RAW.questions[1], 'P1');
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  // 模拟 session-new 的真实形状：身份只在 config.weeklyParent，会话顶层没有 weeklyParent
  const c17 = { id: 'c17', config: a.config, records: [] };
  const c18 = { id: 'c18', config: b.config, records: [] };
  assert.equal(c17.weeklyParent, undefined);
  assert.equal(c17.config.weeklyParent.parentId, 'P1');
  assert.equal(c17.config.weeklyParent.questionKey, '17');
  return { c17, c18 };
}

test('childConfigForQuestion 产出只有 config.weeklyParent 的子会话，路径隔离仍命中 sessions/<id>/', () => {
  const { c17, c18 } = realChildren();
  const P = path.win32;
  const opts = { userDir: '/u', sessionsDir: '/s', path: P };
  const cp = OfflinePaths.resolveOfflinePaths(c17, opts);
  assert.equal(cp.scope, 'weekly-child');
  assert.equal(cp.isolated, true);
  assert.equal(cp.sessionId, 'c17');
  assert.equal(cp.root, P.join('/s', 'c17', 'offline'));
  assert.equal(cp.poolDir, P.join('/s', 'c17', 'offline', 'pool'));
  assert.equal(cp.wbproxyDir, P.join('/s', 'c17', 'wbproxy'));
  assert.equal(cp.recheckDir, P.join('/s', 'c17', 'wbproxy-recheck'));
  assert.equal(cp.parentId, 'P1');
  assert.equal(cp.questionKey, '17');
  assert.equal(cp.weeklyLedgerFile, '');
  assert.equal(OfflinePaths.isWeeklyChild(c17), true);
  assert.equal(OfflinePaths.isWeeklyParent(c17), false);
  const cp18 = OfflinePaths.resolveOfflinePaths(c18, opts);
  assert.equal(cp18.root, P.join('/s', 'c18', 'offline'));
  assert.notEqual(cp18.root, cp.root);
  assert.equal(cp18.questionKey, '18');
  // 父会话仍是 weekly-parent，有独立账本路径
  const pp = OfflinePaths.resolveOfflinePaths({ id: 'P1', config: { weekly: RAW } }, opts);
  assert.equal(pp.scope, 'weekly-parent');
  assert.equal(pp.weeklyLedgerFile, P.join('/s', 'P1', 'weekly', 'ledger.json'));
  // 旧夹具把归属写在顶层的仍然认
  const legacyShape = { id: 'c-old', weeklyParent: { parentId: 'P1', questionKey: '17' }, config: { weekly: { enabled: false } } };
  assert.equal(OfflinePaths.resolveOfflinePaths(legacyShape, opts).scope, 'weekly-child');
  // 缺 parentId 的伪归属不隔离
  assert.equal(OfflinePaths.resolveOfflinePaths({ id: 'c-bad', config: { weeklyParent: { parentId: '', questionKey: '17' } } }, opts).scope, 'legacy');
});

test('weeklyIdentityOf/backfillWeeklyIdentity 认得 config.weeklyParent，给真实子会话记录盖上 paperKey', () => {
  const begin = main.indexOf('function weeklyIdentityOf(s) {');
  const end = main.indexOf('function currentSession() {', begin);
  assert.ok(begin > 0 && end > begin);
  const ctx = {};
  vm.runInNewContext(main.slice(begin, end), ctx, { filename: 'main-weekly-identity-slice.js' });
  const h = ctx;
  const { c17 } = realChildren();
  c17.records = [{ no: '17-01' }, { no: '17-02', paperKey: '99', weeklyParentId: 'X', weeklyQuestionNo: '99' }];
  assert.deepEqual({ ...h.weeklyIdentityOf(c17) }, { parentId: 'P1', questionKey: '17', questionNo: '17' });
  assert.equal(h.backfillWeeklyIdentity(c17), 2);
  for (const r of c17.records) {
    assert.equal(r.paperKey, '17');
    assert.equal(r.weeklyParentId, 'P1');
    assert.equal(r.weeklyQuestionNo, '17');
  }
  assert.equal(h.backfillWeeklyIdentity(c17), 0);
  // 旧顶层形态仍认；父会话/缺字段返回 null
  assert.deepEqual({ ...h.weeklyIdentityOf({ weeklyParent: { parentId: 'P1', questionKey: '18' } }) }, { parentId: 'P1', questionKey: '18', questionNo: '18' });
  assert.equal(h.weeklyIdentityOf({ id: 'P1', config: { weekly: RAW } }), null);
  assert.equal(h.weeklyIdentityOf({ id: 'x', config: { weeklyParent: { parentId: 'P1' } } }), null);
  assert.equal(h.backfillWeeklyIdentity(null), 0);
});

test('真实 config-only 子会话被聚合、恢复查询和结果入账认得（不丢题、不混题）', () => {
  const { c17, c18 } = realChildren();
  c17.records = [{ no: '17-01', siteSubmitState: 'submitted' }, { no: '17-02', siteSubmitState: 'submitted' }];
  c18.records = [{ no: '18-01', siteSubmitState: 'submitted' }];
  const family = [c17, c18];
  const agg = WeeklyMode.aggregateWeeklyProgress(RAW, 'P1', family);
  assert.equal(agg.ok, true);
  const l17 = agg.lanes.find(l => String(l.key) === '17');
  const l18 = agg.lanes.find(l => String(l.key) === '18');
  assert.deepEqual(l17.children, ['c17']);
  assert.deepEqual(l18.children, ['c18']);
  assert.equal(l17.collected, 2);
  assert.equal(l18.collected, 1);
  // 别的父任务的子会话即使 config 形状一样也不能混入
  const stray = { id: 'other', config: { weeklyParent: { parentId: 'P2', questionKey: '17' } }, records: [{ no: 'x-01', siteSubmitState: 'submitted' }] };
  const agg2 = WeeklyMode.aggregateWeeklyProgress(RAW, 'P1', family.concat([stray]));
  assert.deepEqual(agg2.lanes.find(l => String(l.key) === '17').children, ['c17']);
  assert.equal(agg2.lanes.find(l => String(l.key) === '17').collected, 2);

  const ex = WeeklyMode.existingWeeklyChildren(RAW, 'P1', family.concat([stray]));
  assert.equal(ex.ok, true);
  assert.deepEqual(ex.lanes.find(l => String(l.key) === '17').childIds, ['c17']);
  assert.deepEqual(ex.lanes.find(l => String(l.key) === '18').childIds, ['c18']);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-child-config-'));
  const ledger = createWeeklyLedger({ raw: RAW, file: path.join(dir, 'weekly', 'ledger.json'), parentId: 'P1' });
  assert.equal(ledger.ok, true);
  c17.records = [{ no: '17-01', paperKey: '17', offlineState: 'graded', offlineScore: 18 }, { no: '17-02', offlineState: 'graded', offlineScore: 15 }];
  c18.records = [{ no: '18-01', offlineState: 'graded', offlineScore: 7 }];
  const out = syncGradedResults(ledger, { raw: RAW, parentId: 'P1', sessions: family.concat([stray]) });
  assert.equal(out.ok, true);
  assert.equal(out.applied, 3);
  assert.deepEqual(ledger.pending('17').list.map(x => [x.no, x.score, x.status]), [['17-01', 18, 'pending'], ['17-02', 15, 'pending']]);
  assert.deepEqual(ledger.pending('18').list.map(x => [x.no, x.score, x.status]), [['18-01', 7, 'pending']]);
});
