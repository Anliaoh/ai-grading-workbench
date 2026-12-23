'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Lease = require(path.join(__dirname, '..', '02-旧软件-稳定版', 'src', 'tail-lease.js'));

test.beforeEach(() => { Lease.reset(); Lease.miss = 0; });

test('exclusive slot has a single owner token; second acquire is refused', () => {
  const a = Lease.acquire('fetch', 'owner-a');
  assert.ok(a > 0);
  assert.equal(Lease.fetching, true);
  assert.equal(Lease.ownerOf('fetch'), 'owner-a');
  assert.equal(Lease.acquire('fetch', 'owner-b'), 0);
  assert.equal(Lease.ownerOf('fetch'), 'owner-a');
  assert.equal(Lease.release(a), true);
  assert.equal(Lease.fetching, false);
  const b = Lease.acquire('fetch', 'owner-b');
  assert.ok(b > a);
  assert.equal(Lease.ownerOf('fetch'), 'owner-b');
});

test('ensure is idempotent and renews the existing token', () => {
  const a = Lease.ensure('review', 'tail-review');
  const b = Lease.ensure('review', 'tail-review');
  assert.equal(a, b);
  assert.equal(Lease.renew(a), true);
});

test('stale token cannot release the new owner after reset (old async finally)', async () => {
  const old = Lease.acquire('fetch', 'old-async');
  const epochBefore = Lease.epoch();
  let resolveOld;
  const oldFlow = new Promise((r) => { resolveOld = r; });
  const runOld = (async () => {
    try { await oldFlow; } finally { Lease.release(old); }
  })();
  Lease.reset();
  assert.equal(Lease.epoch(), epochBefore + 1);
  assert.equal(Lease.fetching, false);
  const fresh = Lease.acquire('fetch', 'new-async');
  assert.ok(fresh > old);
  // old async wakes up after reset and new owner acquired
  resolveOld();
  await runOld;
  assert.equal(Lease.fetching, true, 'new owner must still hold the slot');
  assert.equal(Lease.tokenOf('fetch'), fresh);
  assert.equal(Lease.renew(old), false, 'old token is dead after reset');
  assert.equal(Lease.release(old), false);
  assert.equal(Lease.release(fresh), true);
  assert.equal(Lease.fetching, false);
});

test('old async completion cannot release a new loop acquired in the same epoch', () => {
  const oldLoop = Lease.ensure('loop', 'tail-direct');
  const epoch = Lease.epoch();
  // user stops, then restarts: new lease token
  Lease.revoke('loop');
  const newLoop = Lease.ensure('loop', 'tail-direct');
  assert.notEqual(newLoop, oldLoop);
  assert.equal(Lease.tokenAlive(oldLoop), false);
  assert.equal(Lease.releaseSlotForEpoch('loop', epoch - 1), false);
  assert.equal(Lease.loop, true);
  assert.equal(Lease.tokenOf('loop'), newLoop);
});

test('releaseSlotForEpoch only revokes leases created in that epoch', () => {
  const ep = Lease.epoch();
  Lease.acquire('loop', 'a');
  assert.equal(Lease.releaseSlotForEpoch('loop', ep - 1), false);
  assert.equal(Lease.loop, true);
  assert.equal(Lease.releaseSlotForEpoch('loop', ep), true);
  assert.equal(Lease.loop, false);
  Lease.reset();
  Lease.acquire('loop', 'b');
  assert.equal(Lease.releaseSlotForEpoch('loop', ep), false, 'new epoch lease survives old epoch cleanup');
  assert.equal(Lease.loop, true);
});

test('pause is shared: each holder releases only its own token', () => {
  assert.equal(Lease.paused, false);
  const p1 = Lease.pause('advance');
  const p2 = Lease.pause('submit');
  assert.equal(Lease.paused, true);
  assert.equal(Lease.release(p1), true);
  assert.equal(Lease.paused, true, 'submit still pauses the watcher');
  assert.equal(Lease.release(p1), false, 'double release is a no-op');
  assert.equal(Lease.release(p2), true);
  assert.equal(Lease.paused, false);
});

test('reset revokes pause tokens and zeroes miss counter', () => {
  const p = Lease.pause('submit');
  Lease.miss = 3;
  Lease.reset();
  assert.equal(Lease.paused, false);
  assert.equal(Lease.miss, 0);
  assert.equal(Lease.release(p), false);
});

test('stageOwns mirrors legacy tailStageOwnsSite flags', () => {
  assert.equal(Lease.stageOwns(), false);
  const p = Lease.pause('submit');
  assert.equal(Lease.stageOwns(), false, 'pause alone is not a stage owner');
  const r = Lease.ensure('review', 'tail-review');
  assert.equal(Lease.stageOwns(), true);
  Lease.release(r);
  const l = Lease.ensure('loop', 'tail-direct');
  assert.equal(Lease.stageOwns(), true);
  Lease.release(l);
  const f = Lease.acquire('fetch', 'tail-direct-fetch');
  assert.equal(Lease.stageOwns(), true);
  Lease.release(f);
  Lease.release(p);
  assert.equal(Lease.stageOwns(), false);
});

test('snapshot exposes owners for diagnostics and never leaks mutable state', () => {
  Lease.ensure('review', 'tail-review');
  const s = Lease.snapshot();
  assert.equal(s.review, true);
  assert.equal(s.owners.review, 'tail-review');
  s.owners.review = 'hacked';
  assert.equal(Lease.ownerOf('review'), 'tail-review');
});
