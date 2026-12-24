'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createQueue } = require('../02-旧软件-稳定版/src/site-operation-queue.js');

test('自动回写和尾卷直判进入同一队列：前者未结束时后者不能操作网站', async () => {
  const queue = createQueue();
  const order = [];
  let releaseFirst;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  let markFirstStarted;
  const firstStarted = new Promise(resolve => { markFirstStarted = resolve; });
  const first = queue.run('writeback', async () => {
    order.push('writeback:start');
    markFirstStarted();
    await firstGate;
    order.push('writeback:end');
    return 'written';
  });
  const second = queue.run('tail-direct-submit', async () => {
    order.push('tail:start');
    return 'tail-written';
  });
  await firstStarted;
  assert.deepEqual(order, ['writeback:start']);
  assert.equal(queue.stats().active.owner, 'writeback');
  assert.equal(queue.stats().pending, 1);
  releaseFirst();
  assert.deepEqual(await Promise.all([first, second]), ['written', 'tail-written']);
  assert.deepEqual(order, ['writeback:start', 'writeback:end', 'tail:start']);
  assert.equal(queue.stats().busy, false);
});

test('队列严格串行且按 FIFO 执行，不依赖执行耗时', async () => {
  const queue = createQueue();
  let live = 0, maxLive = 0;
  const order = [];
  const job = (name, ms) => queue.run(name, async () => {
    live++; maxLive = Math.max(maxLive, live);
    order.push(name + ':start');
    await new Promise(r => setTimeout(r, ms));
    order.push(name + ':end');
    live--;
    return name;
  });
  const results = await Promise.all([job('writeback-1', 25), job('tail', 1), job('writeback-2', 5)]);
  assert.deepEqual(results, ['writeback-1', 'tail', 'writeback-2']);
  assert.equal(maxLive, 1);
  assert.deepEqual(order, ['writeback-1:start', 'writeback-1:end', 'tail:start', 'tail:end', 'writeback-2:start', 'writeback-2:end']);
});

test('一个回写任务抛错不会卡死后续尾卷提交', async () => {
  const queue = createQueue();
  const boom = queue.run('writeback', async () => { throw new Error('boom'); });
  const after = queue.run('tail-direct-submit', async () => 'ok');
  await assert.rejects(boom, /boom/);
  assert.equal(await after, 'ok');
  assert.equal(queue.stats().completed.at(-1).ok, true);
});

test('run 拒绝非函数任务且不会污染队列', async () => {
  const queue = createQueue();
  await assert.rejects(queue.run('bad'), /must be a function/);
  assert.equal(await queue.run(async () => 7), 7);
});
