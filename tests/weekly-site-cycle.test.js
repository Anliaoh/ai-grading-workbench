'use strict';
// 周测维护周期的纯编排：固定先只读对账、再逐题写回；每步异常收敛不抛出；对账失败不阻止写回。
// 不碰 Electron、不碰网站、不碰文件。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Cycle = require(path.join(__dirname, '..', '02-旧软件-稳定版', 'src', 'grading', 'weekly-site-cycle.js'));

test('维护周期：导出 runWeeklySiteCycle，先只读对账再逐题写回，快照取周期后写回的', async () => {
  assert.equal(typeof Cycle.runWeeklySiteCycle, 'function');
  const order = [];
  const snapRecon = { marker: 'reconcile-snapshot' };
  const snapWb = { marker: 'writeback-snapshot' };
  const r = await Cycle.runWeeklySiteCycle({
    reconcile: async () => { order.push('reconcile'); return { ok: true, written: [{ no: '17-01' }], snapshot: snapRecon }; },
    writeback: async () => { order.push('writeback'); return { ok: true, written: [{ no: '17-02' }], snapshot: snapWb }; }
  });
  assert.deepEqual(order, ['reconcile', 'writeback']);
  assert.equal(r.ok, true);
  assert.equal(r.code, undefined);
  assert.equal(r.error, undefined);
  assert.equal(r.stepErrors, undefined);
  assert.equal(r.reconcile.written[0].no, '17-01');
  assert.equal(r.writeback.written[0].no, '17-02');
  assert.equal(r.snapshot, snapWb);
});

test('维护周期：写回结果没有快照时退回对账快照；两步都没有快照时为 null', async () => {
  const snapRecon = { marker: 'reconcile-snapshot' };
  let r = await Cycle.runWeeklySiteCycle({
    reconcile: async () => ({ ok: true, snapshot: snapRecon }),
    writeback: async () => ({ ok: true })
  });
  assert.equal(r.ok, true);
  assert.equal(r.snapshot, snapRecon);
  r = await Cycle.runWeeklySiteCycle({
    reconcile: async () => ({ ok: true }),
    writeback: async () => ({ ok: true })
  });
  assert.equal(r.ok, true);
  assert.equal(r.snapshot, null);
});

test('维护周期：对账返回失败时仍继续写回待写项，总结果标出第一步的错误', async () => {
  const order = [];
  const r = await Cycle.runWeeklySiteCycle({
    reconcile: async () => { order.push('reconcile'); return { ok: false, code: 'site-window-closed', error: '受控窗口未打开，未回读任何分数' }; },
    writeback: async () => { order.push('writeback'); return { ok: true, written: [{ no: '17-02' }], snapshot: { ok: true } }; }
  });
  assert.deepEqual(order, ['reconcile', 'writeback']);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'site-window-closed');
  assert.match(r.error, /受控窗口未打开/);
  assert.equal(r.stepErrors.length, 1);
  assert.equal(r.stepErrors[0].step, 'reconcile');
  assert.equal(r.stepErrors[0].code, 'site-window-closed');
  assert.equal(r.writeback.ok, true);
  assert.equal(r.writeback.written[0].no, '17-02');
  assert.deepEqual(r.snapshot, { ok: true });
});

test('维护周期：对账抛异常收敛为 cycle-reconcile-failed，写回照常执行', async () => {
  let wbCalled = false;
  const r = await Cycle.runWeeklySiteCycle({
    reconcile: async () => { throw new Error('库存读取炸了'); },
    writeback: async () => { wbCalled = true; return { ok: true, written: [{ no: '18-01' }], snapshot: { after: 'wb' } }; }
  });
  assert.equal(wbCalled, true);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'cycle-reconcile-failed');
  assert.equal(r.reconcile.ok, false);
  assert.equal(r.reconcile.code, 'cycle-reconcile-failed');
  assert.equal(r.reconcile.error, '库存读取炸了');
  assert.equal(r.writeback.ok, true);
  assert.deepEqual(r.snapshot, { after: 'wb' });
});

test('维护周期：写回抛异常收敛为 cycle-writeback-failed，对账结果保留且快照退回对账快照', async () => {
  const r = await Cycle.runWeeklySiteCycle({
    reconcile: async () => ({ ok: true, written: [{ no: '17-01' }], snapshot: { after: 'reconcile' } }),
    writeback: async () => { throw new Error('回评通道断了'); }
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'cycle-writeback-failed');
  assert.equal(r.reconcile.ok, true);
  assert.equal(r.reconcile.written[0].no, '17-01');
  assert.equal(r.writeback.ok, false);
  assert.equal(r.writeback.code, 'cycle-writeback-failed');
  assert.equal(r.writeback.error, '回评通道断了');
  assert.deepEqual(r.snapshot, { after: 'reconcile' });
});

test('维护周期：两步都失败时两个错误都记下，顶层 code 取对账步骤的', async () => {
  const r = await Cycle.runWeeklySiteCycle({
    reconcile: async () => ({ ok: false, code: 'ledger-not-found', error: '还没有周测结果账本' }),
    writeback: async () => ({ ok: false, code: 'ledger-not-found', error: '还没有周测结果账本' })
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'ledger-not-found');
  assert.equal(r.stepErrors.length, 2);
  assert.deepEqual(r.stepErrors.map(x => x.step), ['reconcile', 'writeback']);
  assert.equal(r.snapshot, null);
});

test('维护周期：缺步骤时直接拒绝，什么都不调用', async () => {
  let called = 0;
  const r1 = await Cycle.runWeeklySiteCycle();
  assert.equal(r1.ok, false);
  assert.equal(r1.code, 'cycle-steps-missing');
  assert.equal(typeof r1.error, 'string');
  const r2 = await Cycle.runWeeklySiteCycle({ reconcile: async () => { called++; return { ok: true }; } });
  assert.equal(r2.ok, false);
  assert.equal(r2.code, 'cycle-steps-missing');
  const r3 = await Cycle.runWeeklySiteCycle({ writeback: async () => { called++; return { ok: true }; } });
  assert.equal(r3.ok, false);
  assert.equal(r3.code, 'cycle-steps-missing');
  assert.equal(called, 0);
});
