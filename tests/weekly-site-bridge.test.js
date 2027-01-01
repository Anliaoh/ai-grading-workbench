'use strict';
// 周测逐题写回站点桥：子会话定位（只认 config.weeklyParent 真实形态）、回执三分类、驱动器端到端隔离测试。
// 全部用临时目录里的真实账本 + 假站点回执，不触真实网站、不碰真实会话。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const SRC = path.join(__dirname, '..', '02-旧软件-稳定版');
const WeeklyMode = require(path.join(SRC, 'src', 'grading', 'weekly-mode.js'));
const WeeklyLedger = require(path.join(SRC, 'src', 'grading', 'weekly-ledger.js'));
const Bridge = require(path.join(SRC, 'src', 'grading', 'weekly-site-bridge.js'));
const Writeback = require(path.join(SRC, 'src', 'grading', 'weekly-writeback.js'));

const RAW = { enabled: true, questions: [
  { no: '17', title: '17题', totalPapers: 4, keepTail: 1, fullScore: 20, rubric: '17标准' },
  { no: '18', title: '18题', totalPapers: 3, keepTail: 1, fullScore: 10, rubric: '18标准' }
] };

// 用真实的 childConfigForQuestion 生成子会话配置：weeklyParent 只在 config 里（与 session-new 落盘一致）。
function childrenFixture() {
  const parentCfg = { weekly: RAW, siteUrl: 'https://www.zhixue.com/' };
  const cfg17 = WeeklyMode.childConfigForQuestion(parentCfg, RAW.questions[0], 'P1');
  const cfg18 = WeeklyMode.childConfigForQuestion(parentCfg, RAW.questions[1], 'P1');
  assert.equal(cfg17.ok, true);
  assert.equal(cfg18.ok, true);
  return [
    { id: 'c17', config: cfg17.config, records: [
      { no: '17-01', paperKey: '17', offlineState: 'graded', offlineScore: 18 },
      { no: '17-02', paperKey: '17', offlineState: 'graded', offlineScore: 15 }
    ] },
    { id: 'c18', config: cfg18.config, records: [
      { no: '18-01', paperKey: '18', offlineState: 'graded', offlineScore: 7 }
    ] }
  ];
}

function seededLedger(t, children) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-site-bridge-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'ledger.json');
  const led = WeeklyLedger.createWeeklyLedger({ raw: RAW, file, parentId: 'P1' });
  assert.equal(led.ok, true);
  assert.equal(led.enabled, true);
  const synced = WeeklyLedger.syncGradedResults(led, { raw: RAW, parentId: 'P1', sessions: children || [] });
  assert.equal(synced.ok, true, JSON.stringify(synced));
  return { dir, file, led };
}

test('pickWeeklyChildForItem：按真实 config.weeklyParent 归属找到持卷子会话；缺失/分数不符/状态不对/重复都拒发', () => {
  const children = childrenFixture();
  const hit = Bridge.pickWeeklyChildForItem(children, { questionKey: '17', no: '17-01', score: 18 });
  assert.equal(hit.ok, true);
  assert.equal(hit.childId, 'c17');
  assert.equal(hit.questionKey, '17');
  assert.equal(hit.no, '17-01');
  assert.equal(hit.state, 'graded');

  const missing = Bridge.pickWeeklyChildForItem(children, { questionKey: '17', no: '17-99', score: 18 });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'child-record-missing');

  const badScore = Bridge.pickWeeklyChildForItem(children, { questionKey: '17', no: '17-01', score: 17 });
  assert.equal(badScore.ok, false);
  assert.equal(badScore.code, 'child-score-mismatch');

  const pending = {
    id: 'c17', config: children[0].config,
    records: [{ no: '17-01', paperKey: '17', offlineState: 'pending', offlineScore: 18 }]
  };
  const badState = Bridge.pickWeeklyChildForItem([pending], { questionKey: '17', no: '17-01', score: 18 });
  assert.equal(badState.ok, false);
  assert.equal(badState.code, 'child-record-state');

  // 同一题同一卷命中两个子会话记录：不猜，拒绝写回。（父任务归属由主进程传入的 children 集合保证）
  const twoSame = [children[0], { ...children[0], id: 'c17c' }];
  const conflict = Bridge.pickWeeklyChildForItem(twoSame, { questionKey: '17', no: '17-01', score: 18 });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'duplicate-child-records');
  assert.deepEqual(conflict.childIds, ['c17', 'c17c']);

  const invalid = Bridge.pickWeeklyChildForItem(children, { questionKey: '', no: '17-01', score: 18 });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, 'item-invalid');
  // 只带顶层老字段、没有 config.weeklyParent 的会话不算周测子会话
  const legacy = [{ id: 'x', weeklyParent: { parentId: 'P1', questionKey: '17', questionNo: '17' }, records: [{ no: '17-01', offlineState: 'graded', offlineScore: 18 }] }];
  assert.equal(Bridge.pickWeeklyChildForItem(legacy, { questionKey: '17', no: '17-01', score: 18 }).ok, true);
});

test('interpretWeeklyRescore：成功回执三分类（written / notSent / unknown），拿不准一律 unknown', () => {
  const okRes = Bridge.interpretWeeklyRescore({ handled: true, ok: true, reviewed: true, verifiedScore: 18, row: 3, verifiedBy: 'bound-identity-confirm-readback' }, 18);
  assert.equal(okRes.ok, true);
  assert.equal(okRes.proof.kind, 'weekly-site-writeback');
  assert.equal(okRes.proof.verifiedBy, 'bound-identity-confirm-readback');
  assert.equal(okRes.proof.verifiedScore, 18);
  assert.equal(okRes.proof.row, 3);

  const skipped = Bridge.interpretWeeklyRescore({ handled: true, ok: true, skipped: true, verifiedScore: 18, verifiedBy: 'bound-identity-stable' }, 18);
  assert.equal(skipped.ok, true);
  assert.equal(skipped.proof.skipped, true);

  const wrongRead = Bridge.interpretWeeklyRescore({ handled: true, ok: true, verifiedScore: 17, row: 3 }, 18);
  assert.equal(wrongRead.ok, false);
  assert.ok(!wrongRead.notSent);
  assert.equal(wrongRead.code, 'verified-score-mismatch');

  const unsupported = Bridge.interpretWeeklyRescore({ handled: false }, 10);
  assert.equal(unsupported.notSent, true);
  assert.equal(unsupported.code, 'weekly-site-unsupported');

  const none = Bridge.interpretWeeklyRescore({ handled: true, ok: false, effect: 'none', error: '提交失败' }, 10);
  assert.equal(none.notSent, true);

  for (const code of ['record-not-found', 'score-record-mismatch', 'score-contract-settled', 'score-contract-invalid',
    'site-review-identity-unbound', 'writeback-quarantined', 'identity-mismatch', 'identity-invalid-row',
    'review-inventory-failed', 'review-inventory-incomplete', 'review-select-failed', 'question-switch-timeout',
    'review-submit-settling']) {
    const r = Bridge.interpretWeeklyRescore({ handled: true, ok: false, code, error: code }, 10);
    assert.equal(r.notSent, true, code + ' 应视为确定未提交');
  }
  assert.equal(Bridge.interpretWeeklyRescore({ handled: true, ok: false, error: '智学网回评定位超时' }, 10).notSent, true);
  assert.equal(Bridge.interpretWeeklyRescore({ handled: true, ok: false, error: '智学网回评定位未确认稳定，已取消提交（未写任何分数）' }, 10).notSent, true);
  assert.equal(Bridge.interpretWeeklyRescore({ handled: true, ok: false, error: '目标分已一致，但退出阅卷记录表失败：unknown' }, 10).notSent, true);

  for (const res of [
    { handled: true, ok: false, code: 'review-submit-unconfirmed', effect: 'unknown', error: '提交没有确认成功' },
    { handled: true, ok: false, code: 'review-confirm-timeout', error: '回读超时' },
    { handled: true, ok: false, code: 'review-confirm-failed', error: '回读失败' },
    { handled: true, ok: false, code: 'review-confirm-score-mismatch', error: '回读值不符' },
    { handled: true, ok: false, error: '受控窗口未打开' },
    { handled: true, ok: false, error: '智学网回评分数无效' },
    { handled: true, ok: false, error: '网络异常' }
  ]) {
    const r = Bridge.interpretWeeklyRescore(res, 10);
    assert.equal(r.ok, false);
    assert.ok(!r.notSent, (res.code || res.error) + ' 不能算确定未提交');
  }
  const unconfirmedNone = Bridge.interpretWeeklyRescore({ handled: true, ok: false, code: 'review-submit-unconfirmed', effect: 'none' }, 10);
  assert.equal(unconfirmedNone.notSent, true);
  assert.equal(Bridge.interpretWeeklyRescore(null, 10).ok, false);
});

test('runWeeklySiteWriteback：成功→written（带回读证据）；提交前拒绝→pending；提交后不明→unknown；各自只做一次', async (t) => {
  const children = childrenFixture();
  const { led } = seededLedger(t, children);
  const timeline = [];
  const r1 = await Bridge.runWeeklySiteWriteback({
    ledger: led, children,
    openChild: async (childId, item) => { timeline.push('open:' + childId); assert.ok(item.questionKey && item.no && item.token); },
    rescore: async (item) => {
      timeline.push('rescore:' + item.no);
      if (item.no === '17-01') return { handled: true, ok: false, code: 'record-not-found', error: '找不到要回写的本地答卷，未改动网站分数' };
      if (item.no === '17-02') return { handled: true, ok: false, code: 'review-confirm-timeout', error: '智学网回评提交后等待回读超时' };
      return { handled: true, ok: true, reviewed: true, verifiedScore: item.score, row: 3, verifiedBy: 'bound-identity-confirm-readback' };
    },
    restore: async () => { timeline.push('restore'); }
  });
  assert.deepEqual(timeline, ['open:c17', 'rescore:17-01', 'restore', 'open:c17', 'rescore:17-02', 'restore', 'open:c18', 'rescore:18-01', 'restore']);
  assert.equal(r1.ok, true);
  assert.equal(r1.errors.length, 0);
  assert.equal(r1.written.length, 1);
  assert.equal(r1.written[0].questionKey, '18');
  assert.equal(r1.written[0].no, '18-01');
  assert.equal(r1.retryable.length, 1);
  assert.equal(r1.retryable[0].no, '17-01');
  assert.equal(r1.unknown.length, 1);
  assert.equal(r1.unknown[0].no, '17-02');
  assert.equal(r1.blocked.length, 0);

  const w = led.status('18', '18-01');
  assert.equal(w.ok, true);
  assert.equal(w.entry.status, 'written');
  assert.equal(w.entry.proof.kind, 'weekly-site-writeback');
  assert.equal(w.entry.proof.verifiedBy, 'bound-identity-confirm-readback');
  assert.equal(w.entry.proof.verifiedScore, 7);
  assert.equal(w.entry.proof.row, 3);
  const retry = led.status('17', '17-01');
  assert.equal(retry.entry.status, 'pending');
  assert.equal(retry.entry.attempt, 1);
  assert.ok(retry.entry.reason.includes('未改动网站分数'));
  const unk = led.status('17', '17-02');
  assert.equal(unk.entry.status, 'unknown');
  assert.equal(unk.entry.attempt, 1);

  // 第二次运行：只碰 pending 的 17-01；unknown 的 17-02 绝不自动重发；written 的不再碰。
  const calls2 = [];
  const r2 = await Bridge.runWeeklySiteWriteback({
    ledger: led, children,
    openChild: async (childId) => { calls2.push('open:' + childId); },
    rescore: async (item) => {
      calls2.push('rescore:' + item.no);
      if (item.no === '17-02') return { handled: true, ok: true, verifiedScore: 15, verifiedBy: 'should-not-happen' };
      return { handled: true, ok: true, skipped: true, verifiedScore: 18, row: 1, verifiedBy: 'bound-identity-stable' };
    },
    restore: async () => { calls2.push('restore'); }
  });
  assert.deepEqual(calls2, ['open:c17', 'rescore:17-01', 'restore']);
  assert.equal(r2.ok, true);
  assert.equal(r2.written.length, 1);
  assert.equal(r2.written[0].questionKey, '17');
  assert.equal(r2.unknown.length, 0);
  assert.equal(r2.retryable.length, 0);
  const w17 = led.status('17', '17-01');
  assert.equal(w17.entry.status, 'written');
  assert.equal(w17.entry.proof.kind, 'weekly-site-writeback');
  assert.equal(w17.entry.proof.verifiedBy, 'bound-identity-stable');
  assert.equal(w17.entry.proof.skipped, true);
  assert.equal(led.status('17', '17-02').entry.status, 'unknown');
  assert.equal(led.status('17', '17-02').entry.attempt, 1);

  // 第三次运行：没有 pending 了，什么都不做。
  const calls3 = [];
  const r3 = await Bridge.runWeeklySiteWriteback({
    ledger: led, children,
    openChild: async () => { calls3.push('open'); },
    rescore: async () => { calls3.push('rescore'); return { handled: true, ok: true, verifiedScore: 0 }; },
    restore: async () => { calls3.push('restore'); }
  });
  assert.deepEqual(calls3, []);
  assert.equal(r3.ok, true);
  assert.equal(r3.written.length + r3.unknown.length + r3.retryable.length + r3.blocked.length, 0);
});

test('异常与回读不符都算 unknown，绝不当作成功；打开子会话失败时不发写回且仍恢复现场', async (t) => {
  const children = childrenFixture();
  const seed = seededLedger(t, children);

  // openChild 抛错：rescore 不被调用，restore 仍被调用一次，账本 unknown
  const calls = [];
  const rOpen = await Bridge.runWeeklySiteWriteback({
    ledger: seed.led, children,
    openChild: async () => { calls.push('open'); throw new Error('打不开子会话'); },
    rescore: async () => { calls.push('rescore'); return { handled: true, ok: true, verifiedScore: 0 }; },
    restore: async () => { calls.push('restore'); }
  });
  assert.equal(rOpen.ok, true);
  assert.equal(rOpen.written.length, 0);
  assert.equal(rOpen.unknown.length, 3);
  assert.equal(calls.filter(x => x === 'rescore').length, 0);
  assert.equal(calls.filter(x => x === 'restore').length, 3);
  for (const k of ['17', '18']) {
    const lane = seed.led.pending(k);
    for (const item of lane.list) {
      const st = seed.led.status(k, item.no);
      assert.equal(st.entry.status, 'unknown', k + ' ' + item.no);
      assert.equal(st.entry.proof, null);
      assert.ok(st.entry.reason.includes('打不开子会话'), st.entry.reason);
    }
  }

  // rescore 抛错与回读分不符：unknown（不成功、不重排）
  const seed2 = seededLedger(t, children);
  const rThrow = await Bridge.runWeeklySiteWriteback({
    ledger: seed2.led, children, questionKeys: ['18'],
    openChild: async () => {},
    rescore: async () => { throw new Error('站点脚本断开'); },
    restore: async () => {}
  });
  assert.equal(rThrow.ok, true);
  assert.equal(rThrow.written.length, 0);
  assert.equal(rThrow.unknown.length, 1);
  assert.equal(seed2.led.status('18', '18-01').entry.status, 'unknown');
  assert.ok(seed2.led.status('18', '18-01').entry.reason.includes('站点脚本断开'));
  // 未选中的题 untouched
  assert.equal(seed2.led.status('17', '17-01').entry.status, 'pending');
  assert.equal(seed2.led.status('17', '17-01').entry.attempt, 0);

  const seed3 = seededLedger(t, children);
  const rWrongRead = await Bridge.runWeeklySiteWriteback({
    ledger: seed3.led, children, questionKeys: ['18'],
    openChild: async () => {},
    rescore: async (item) => ({ handled: true, ok: true, verifiedScore: item.score + 1, row: 2, verifiedBy: 'bound-identity-confirm-readback' }),
    restore: async () => {}
  });
  assert.equal(rWrongRead.written.length, 0);
  assert.equal(rWrongRead.unknown.length, 1);
  const st = seed3.led.status('18', '18-01');
  assert.equal(st.entry.status, 'unknown');
  assert.equal(st.entry.proof, null);
  assert.ok(st.entry.reason.includes('回读分数与待写回目标分不一致'));
});

test('找不到持卷子会话时确定不发（notSent 回 pending）；站点不支持/桥接参数缺失/账本无效直接拒', async (t) => {
  const children = childrenFixture();
  const seed = seededLedger(t, children);
  const calls = [];
  const r = await Bridge.runWeeklySiteWriteback({
    ledger: seed.led, children: [],
    openChild: async () => { calls.push('open'); },
    rescore: async () => { calls.push('rescore'); return { handled: false }; },
    restore: async () => { calls.push('restore'); }
  });
  assert.equal(r.ok, true);
  assert.equal(r.retryable.length, 3);
  assert.equal(r.unknown.length, 0);
  assert.deepEqual(calls, []);
  for (const no of ['17-01', '17-02']) {
    const st = seed.led.status('17', no);
    assert.equal(st.entry.status, 'pending');
    assert.equal(st.entry.attempt, 1);
    assert.ok(st.entry.reason.includes('找不到持有'));
  }
  assert.equal(seed.led.status('18', '18-01').entry.status, 'pending');

  const unsupported = await Bridge.runWeeklySiteWriteback({
    ledger: seed.led, children, siteId: 'yuejuan',
    openChild: async () => { calls.push('open'); }, rescore: async () => { calls.push('rescore'); }
  });
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.code, 'weekly-site-unsupported');
  assert.deepEqual(calls, []);

  const incomplete = await Bridge.runWeeklySiteWriteback({ ledger: seed.led, children, siteId: 'zhixue', openChild: async () => {} });
  assert.equal(incomplete.ok, false);
  assert.equal(incomplete.code, 'site-bridge-incomplete');

  const noLedger = await Bridge.runWeeklySiteWriteback({ ledger: null, children, openChild: async () => {}, rescore: async () => {} });
  assert.equal(noLedger.ok, false);
  assert.equal(noLedger.code, 'ledger-required');
});

test('超过 maxAttempts 停在 pending 并报 blocked：不再切会话、不再调用站点', async (t) => {
  const children = childrenFixture();
  const seed = seededLedger(t, children);
  const calls = [];
  const opts = {
    ledger: seed.led, children, questionKeys: ['18'], maxAttempts: 3,
    openChild: async () => { calls.push('open'); },
    rescore: async () => { calls.push('rescore'); return { handled: true, ok: false, code: 'review-inventory-failed', error: '盘点失败' }; },
    restore: async () => { calls.push('restore'); }
  };
  for (let i = 1; i <= 3; i++) {
    const out = await Bridge.runWeeklySiteWriteback(opts);
    assert.equal(out.retryable.length, 1, '第' + i + '次应可重排');
    assert.equal(out.blocked.length, 0);
    assert.equal(seed.led.status('18', '18-01').entry.attempt, i);
  }
  assert.equal(calls.filter(x => x === 'rescore').length, 3);
  const fourth = await Bridge.runWeeklySiteWriteback(opts);
  assert.equal(fourth.blocked.length, 1);
  assert.equal(fourth.blocked[0].no, '18-01');
  assert.equal(fourth.blocked[0].attempts, 3);
  assert.equal(fourth.blocked[0].reason, 'max-attempts');
  assert.equal(fourth.retryable.length, 0);
  assert.equal(calls.filter(x => x === 'rescore').length, 3);
  assert.equal(seed.led.status('18', '18-01').entry.status, 'pending');
});

function markUnknown(led, key, no, reason) {
  const b = led.beginWriteback(key, no);
  assert.equal(b.ok, true, 'beginWriteback ' + key + '/' + no);
  const u = led.markUnknown(key, no, b.token, reason || 'writeback-unconfirmed');
  assert.equal(u.ok, true, 'markUnknown ' + key + '/' + no);
  return b;
}

test('reconcileWeeklySiteUnknown：只读对账把 unknown 按回读证据转 written / 退 pending，不调用写回通道', async (t) => {
  const children = childrenFixture();
  const seed = seededLedger(t, children);
  markUnknown(seed.led, '17', '17-01');
  markUnknown(seed.led, '18', '18-01');
  let cur = 'P1';
  const opened = [], readbacks = [], restores = [];
  const out = await Bridge.reconcileWeeklySiteUnknown({
    ledger: seed.led, children,
    openChild: async (id) => { opened.push(id); cur = id; },
    readback: async (item) => {
      readbacks.push({ no: item.no, current: cur, childId: item.childId, child: item.child && item.child.id, score: item.score });
      if (item.no === '17-01') return { ok: true, present: true, score: 18, row: 3, note: 'zhixue-review-inventory' };
      if (item.no === '18-01') return { ok: true, present: false, note: 'inventory-says-missing' };
      throw new Error('不应回读非 unknown 结果');
    },
    restore: async () => { restores.push(cur); cur = 'P1'; }
  });
  assert.equal(out.ok, true);
  assert.deepEqual(opened, ['c17', 'c18']);
  assert.equal(restores.length, 2);
  assert.equal(cur, 'P1');
  assert.equal(readbacks.length, 2);
  assert.deepEqual(readbacks.map(x => x.current), ['c17', 'c18']);
  assert.deepEqual(readbacks.map(x => x.child), ['c17', 'c18']);
  assert.deepEqual(out.written.map(x => x.no), ['17-01']);
  assert.deepEqual(out.retried.map(x => x.no), ['18-01']);
  assert.equal(out.held.length, 0);
  const w = seed.led.status('17', '17-01').entry;
  assert.equal(w.status, 'written');
  assert.equal(w.proof.kind, 'readback');
  assert.equal(w.proof.present, true);
  assert.equal(w.proof.score, 18);
  assert.equal(w.proof.note, 'zhixue-review-inventory');
  const p = seed.led.status('18', '18-01').entry;
  assert.equal(p.status, 'pending');
  assert.equal(p.reason, 'readback-missing');
  assert.equal(p.attempt, 1);
  const untouched = seed.led.status('17', '17-02').entry;
  assert.equal(untouched.status, 'pending');
  assert.equal(untouched.attempt, 0);

  // 再跑一遍：已没有 unknown 可对账，不再回读、不再切会话
  readbacks.length = 0; opened.length = 0; restores.length = 0;
  const again = await Bridge.reconcileWeeklySiteUnknown({
    ledger: seed.led, children,
    openChild: async (id) => { opened.push(id); cur = id; },
    readback: async (item) => { readbacks.push(item.no); return { ok: true, present: true, score: 0 }; },
    restore: async () => { cur = 'P1'; }
  });
  assert.equal(again.ok, true);
  assert.equal(readbacks.length, 0);
  assert.equal(opened.length, 0);

  // 退 pending 的那题可重新进入写回队列；已 written 的 17-01 不再出现，17-02 也还在队列里
  const attempted = [];
  const wb = await Writeback.runWeeklyWriteback({
    ledger: seed.led,
    write: async (item) => { attempted.push(item.no); return { ok: true, confirmed: true }; }
  });
  assert.equal(wb.ok, true);
  assert.deepEqual(attempted.slice().sort(), ['17-02', '18-01']);
  assert.equal(seed.led.status('18', '18-01').entry.status, 'written');
  assert.equal(seed.led.status('18', '18-01').entry.attempt, 2);
  assert.equal(seed.led.status('17', '17-01').entry.attempt, 1);
});

test('reconcileWeeklySiteUnknown：分数不符/读回异常/找不到持卷子会话都保持 unknown，不猜', async (t) => {
  const children = childrenFixture();
  const seed = seededLedger(t, children);
  markUnknown(seed.led, '17', '17-01');
  markUnknown(seed.led, '17', '17-02');
  markUnknown(seed.led, '18', '18-01');
  let cur = 'P1';
  const rbCalls = [];
  const out = await Bridge.reconcileWeeklySiteUnknown({
    ledger: seed.led,
    children: children.slice(0, 1), // 没有 c18：18-01 找不到持卷子会话
    openChild: async (id) => { cur = id; },
    readback: async (item) => {
      rbCalls.push(item.no);
      if (item.no === '17-01') return { ok: true, present: true, score: 19, note: 'wrong-score' };
      if (item.no === '17-02') throw new Error('inventory exploded');
      return { ok: true, present: true, score: 7 };
    },
    restore: async () => { cur = 'P1'; }
  });
  assert.equal(out.ok, true);
  assert.equal(out.written.length, 0);
  assert.equal(out.retried.length, 0);
  assert.deepEqual(rbCalls, ['17-01', '17-02']);
  const byNo = Object.fromEntries(out.held.map(x => [x.no, x]));
  assert.equal(byNo['17-01'].code, 'readback-score-mismatch');
  assert.equal(byNo['17-02'].code, 'readback-failed');
  assert.equal(byNo['18-01'].code, 'child-record-missing');
  assert.equal(cur, 'P1');
  assert.equal(seed.led.status('17', '17-01').entry.status, 'unknown');
  assert.equal(seed.led.status('17', '17-02').entry.status, 'unknown');
  assert.equal(seed.led.status('18', '18-01').entry.status, 'unknown');

  // 回读返回 ok:false（如无身份绑定/盘点失败）：保留具体原因，仍 unknown
  const out2 = await Bridge.reconcileWeeklySiteUnknown({
    ledger: seed.led, children, questionKeys: ['17'],
    openChild: async () => {},
    readback: async () => ({ ok: false, code: 'site-review-identity-unbound', error: '没有绑定身份' }),
    restore: async () => {}
  });
  assert.equal(out2.ok, true);
  assert.equal(out2.held.length, 2);
  for (const h of out2.held) { assert.equal(h.code, 'site-review-identity-unbound'); assert.equal(h.error, '没有绑定身份'); }
  assert.equal(seed.led.status('18', '18-01').entry.status, 'unknown');
});

test('reconcileWeeklySiteUnknown：普通 AI 已判标记下旧分可重排，随后由 pending 通道写回目标分', async (t) => {
  const children = childrenFixture();
  const seed = seededLedger(t, children);
  markUnknown(seed.led, '17', '17-01');
  let cur = 'P1', opened = 0;
  const out = await Bridge.reconcileWeeklySiteUnknown({
    ledger: seed.led, children,
    openChild: async (id) => { opened++; cur = id; },
    readback: async () => ({ ok: true, present: true, score: 0, row: 17, note: 'site-old-zero', requeueOnMismatch: true }),
    restore: async () => { cur = 'P1'; }
  });
  assert.equal(out.ok, true);
  assert.equal(opened, 1);
  assert.equal(out.written.length, 0);
  assert.equal(out.held.length, 0);
  assert.deepEqual(out.retried.map(x => [x.no, x.code]), [['17-01', 'readback-score-mismatch']]);
  const entry = seed.led.status('17', '17-01').entry;
  assert.equal(entry.status, 'pending');
  assert.equal(entry.proof.kind, 'readback-score-mismatch');
  assert.equal(entry.proof.score, 0);
  assert.equal(entry.proof.expected, 18);
  const sent = [];
  const wb = await Writeback.runWeeklyWriteback({
    ledger: seed.led, questionKeys: ['17'],
    write: async (item) => { sent.push(item.no + ':' + item.score); return { ok: true, confirmed: true }; }
  });
  assert.equal(wb.ok, true);
  assert.deepEqual(sent.sort(), ['17-01:18', '17-02:15']);
  assert.equal(seed.led.status('17', '17-01').entry.status, 'written');
  assert.equal(cur, 'P1');
});

test('reconcileWeeklySiteUnknown：参数/站点校验与 questionKeys 限定', async (t) => {
  const children = childrenFixture();
  const seed = seededLedger(t, children);
  markUnknown(seed.led, '17', '17-01');
  markUnknown(seed.led, '18', '18-01');
  const base = {
    ledger: seed.led, children,
    openChild: async () => {},
    readback: async () => ({ ok: true, present: true, score: 0 }),
    restore: async () => {}
  };
  assert.equal((await Bridge.reconcileWeeklySiteUnknown({ ...base, siteId: 'yuejuan' })).code, 'weekly-site-unsupported');
  assert.equal((await Bridge.reconcileWeeklySiteUnknown({ ...base, ledger: null })).code, 'ledger-required');
  assert.equal((await Bridge.reconcileWeeklySiteUnknown({ ...base, readback: null })).code, 'site-bridge-incomplete');
  assert.equal((await Bridge.reconcileWeeklySiteUnknown({ ...base, openChild: null })).code, 'site-bridge-incomplete');

  const seen = [];
  const out = await Bridge.reconcileWeeklySiteUnknown({
    ...base, questionKeys: ['18'],
    readback: async (item) => { seen.push(item.no); return { ok: true, present: true, score: 7 }; }
  });
  assert.equal(out.ok, true);
  assert.deepEqual(seen, ['18-01']);
  assert.equal(seed.led.status('18', '18-01').entry.status, 'written');
  assert.equal(seed.led.status('17', '17-01').entry.status, 'unknown');
  assert.equal(seed.led.status('17', '17-02').entry.status, 'pending');
  const bad = await Bridge.reconcileWeeklySiteUnknown({ ...base, questionKeys: ['99'] });
  assert.equal(bad.ok, false);
  assert.equal(bad.errors[0].code, 'unknown-question');
});

test('reconcileWeeklySiteUnknown：只读对账有总时限，超时后保留未读 unknown，不阻塞后续安全写回', async (t) => {
  const children = childrenFixture();
  const seed = seededLedger(t, children);
  markUnknown(seed.led, '17', '17-01');
  markUnknown(seed.led, '17', '17-02');
  const readbacks = [];
  const out = await Bridge.reconcileWeeklySiteUnknown({
    ledger: seed.led, children, timeoutMs: 20,
    openChild: async () => {},
    readback: async (item) => {
      readbacks.push(item.no);
      await new Promise(resolve => setTimeout(resolve, 60));
      return { ok: true, present: true, score: item.score };
    }
  });
  assert.equal(out.ok, false);
  assert.equal(out.code, 'reconcile-timeout');
  assert.match(out.error, /保持 unknown/);
  assert.deepEqual(readbacks, ['17-01']);
  assert.equal(out.written.length, 1);
  assert.equal(seed.led.status('17', '17-01').entry.status, 'written');
  assert.equal(out.held.length, 1);
  assert.equal(out.held[0].no, '17-02');
  assert.equal(out.held[0].code, 'reconcile-timeout');
  assert.equal(seed.led.status('17', '17-02').entry.status, 'unknown');
});
