/* 尾卷站点租约（纯逻辑，无 DOM/IPC）。
 *
 * 尾卷阶段原来用 reviewTailMode / tailDirectLoop / tailDirectBusy / tailWatchBusy /
 * tailWatchPaused / tailWatchRecovering / tailSiteSyncBusy / tailWatchMiss 八个散变量
 * 表示站点占用。异步任务互相 finally 复位，旧任务会把新任务的占用清掉。
 *
 * 这里把每一种占用变成一个带 token 的租约：
 *   - 独占槽（review/loop/fetch/watch/recover/sync）同一时刻只有一个 token；
 *   - pause 是可叠放的共享令牌，谁持有谁暂停后台看门狗，释放自己的不会动别人的；
 *   - 所有获取都返回唯一 token，续期/释放必须带 token；token 不对（过期/已被 reset
 *     清掉/属于别的持有者）时 release 无效，旧异步 finally 释放不了新 owner；
 *   - reset（切题/新任务）一次性清空全部租约并递增 epoch，同时作废所有旧 token。
 *
 * 本文件同时被渲染器 <script> 和 Node 单测加载。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.TailLease = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var slots = Object.create(null);
  var shared = Object.create(null);
  var state = { seq: 0, epoch: 1, miss: 0 };

  function now() { return Date.now(); }
  function get(slot) { return slots[slot] || null; }

  // 独占获取：槽已被占用时返回 0（调用方应视为“别人正在用站点”）。
  function acquire(slot, owner) {
    if (get(slot)) return 0;
    var token = ++state.seq;
    slots[slot] = {
      slot: slot, token: token, owner: String(owner || slot),
      epoch: state.epoch, at: now()
    };
    return token;
  }

  // 幂等获取：已占用则续期并返回现有 token（用于进入/重入同一阶段的入口）。
  function ensure(slot, owner) {
    var cur = get(slot);
    if (cur) { cur.at = now(); return cur.token; }
    return acquire(slot, owner);
  }

  // 续期：token 仍是当前有效租约才成功；长轮询每轮调用它，顺带检测被 reset/撤销。
  function renew(token) {
    var n = Number(token);
    if (!n) return false;
    for (var k in slots) {
      if (slots[k].token === n) { slots[k].at = now(); return true; }
    }
    if (shared[n]) { shared[n].at = now(); return true; }
    return false;
  }

  // 释放：只释放 token 自己当前持有的那个租约；过期 token 一律无效。
  function release(token) {
    var n = Number(token);
    if (!n) return false;
    for (var k in slots) {
      if (slots[k].token === n) { delete slots[k]; return true; }
    }
    if (shared[n]) { delete shared[n]; return true; }
    return false;
  }

  // 共享令牌（pause）：可多个同时持有，全部释放后才算不暂停。
  function acquireShared(slot, owner) {
    var token = ++state.seq;
    shared[token] = {
      slot: slot, token: token, owner: String(owner || slot),
      epoch: state.epoch, at: now()
    };
    return token;
  }
  function pause(owner) { return acquireShared('pause', owner); }
  function hasShared(slot) {
    for (var k in shared) if (shared[k].slot === slot) return true;
    return false;
  }

  function tokenOf(slot) { var cur = get(slot); return cur ? cur.token : 0; }
  function ownerOf(slot) { var cur = get(slot); return cur ? cur.owner : null; }
  function held(slot) { return !!get(slot); }
  function tokenAlive(token) {
    var n = Number(token);
    if (!n) return false;
    for (var k in slots) if (slots[k].token === n) return true;
    return !!shared[n];
  }
  function epoch() { return state.epoch; }

  // 按槽撤销（用户主动关页/停连续模式等场景）。异步流程的 finally 一律用 release(token)。
  function revoke(slot) {
    if (!get(slot)) return false;
    delete slots[slot];
    return true;
  }

  // 只撤销“本 epoch 内获取的”某个槽：旧异步完成时的收尾不会误伤 reset 后新开的租约。
  function releaseSlotForEpoch(slot, ep) {
    var cur = get(slot);
    if (cur && cur.epoch === Number(ep)) { delete slots[slot]; return true; }
    return false;
  }

  // 切题/重置：清空全部租约与计数、作废旧 token。新获取的 token 永远大于旧 token。
  function reset() {
    slots = Object.create(null);
    shared = Object.create(null);
    state.miss = 0;
    state.epoch++;
    return state.epoch;
  }

  function snapshot() {
    return {
      epoch: state.epoch, seq: state.seq, miss: state.miss,
      review: !!slots.review, loop: !!slots.loop, fetching: !!slots.fetch,
      watching: !!slots.watch, recovering: !!slots.recover, syncing: !!slots.sync,
      paused: hasShared('pause'),
      owners: {
        review: ownerOf('review'), loop: ownerOf('loop'), fetch: ownerOf('fetch'),
        watch: ownerOf('watch'), recover: ownerOf('recover'), sync: ownerOf('sync')
      }
    };
  }

  var api = {
    version: 1,
    acquire: acquire,
    ensure: ensure,
    renew: renew,
    release: release,
    acquireShared: acquireShared,
    pause: pause,
    hasShared: hasShared,
    tokenOf: tokenOf,
    ownerOf: ownerOf,
    held: held,
    tokenAlive: tokenAlive,
    epoch: epoch,
    revoke: revoke,
    releaseSlotForEpoch: releaseSlotForEpoch,
    reset: reset,
    snapshot: snapshot,
    // 与旧 tailStageOwnsSite() 同口径：进入尾卷/连续模式/正在抓卷时独占站点。
    stageOwns: function () { return !!(slots.review || slots.loop || slots.fetch); }
  };
  Object.defineProperties(api, {
    review: { get: function () { return !!slots.review; } },
    loop: { get: function () { return !!slots.loop; } },
    fetching: { get: function () { return !!slots.fetch; } },
    watching: { get: function () { return !!slots.watch; } },
    paused: { get: function () { return hasShared('pause'); } },
    recovering: { get: function () { return !!slots.recover; } },
    syncing: { get: function () { return !!slots.sync; } },
    miss: {
      get: function () { return state.miss; },
      set: function (v) { var n = Number(v); state.miss = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0; }
    }
  });
  return api;
});
