(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WeeklySiteCycle = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // 周测结果维护周期（主进程 Node 侧纯编排，不碰 Electron、不碰网站、不碰文件）。
  //
  // 每轮固定两步：
  //   1) reconcile —— 只读回读对账：把 unknown 条目按网站当前阅卷记录表核对，
  //      同分→written，确认没有该行→才退回 pending；绝不提交分数。
  //   2) writeback —— 逐题写回：只处理 pending 条目，走单题回评通道，回执不明转 unknown。
  // 先对账再写回：刚被确认已在网站到账的 unknown 不会再进写回队列，避免重复提交。
  // 两步互相独立：对账失败（窗口未开/站点不支持/无未知项）不阻止待写回结果继续写回；
  // 任一步抛异常都收敛成该步的 { ok:false, code:'cycle-*-failed' }，不向上抛。
  // 只提供单轮编排；周期节拍与单飞互斥由调用方（主进程 IPC）负责。

  function failureText() {
    var parts = [];
    for (var i = 0; i < arguments.length; i++) {
      var x = arguments[i];
      if (x && x.error) parts.push(String(x.error));
    }
    return parts.join('；');
  }

  async function runWeeklySiteCycle(options) {
    const o = options && typeof options === 'object' ? options : {};
    const hasReconcile = typeof o.reconcile === 'function';
    const hasWriteback = typeof o.writeback === 'function';
    if (!hasReconcile || !hasWriteback) {
      return { ok: false, code: 'cycle-steps-missing', error: '周测维护周期缺少只读对账或逐题写回步骤，未执行' };
    }
    let reconcile = null;
    try {
      reconcile = await o.reconcile();
    } catch (err) {
      reconcile = { ok: false, code: 'cycle-reconcile-failed', error: String((err && err.message) || err) };
    }
    let writeback = null;
    try {
      writeback = await o.writeback();
    } catch (err) {
      writeback = { ok: false, code: 'cycle-writeback-failed', error: String((err && err.message) || err) };
    }
    const stepErrors = [];
    if (!(reconcile && reconcile.ok === true)) {
      stepErrors.push({ step: 'reconcile', code: (reconcile && reconcile.code) || 'weekly-reconcile-incomplete', error: (reconcile && reconcile.error) || '周测只读对账未成功' });
    }
    if (!(writeback && writeback.ok === true)) {
      stepErrors.push({ step: 'writeback', code: (writeback && writeback.code) || 'weekly-writeback-incomplete', error: (writeback && writeback.error) || '周测逐题写回未成功' });
    }
    let snapshot = null;
    if (writeback && writeback.snapshot) snapshot = writeback.snapshot;
    else if (reconcile && reconcile.snapshot) snapshot = reconcile.snapshot;
    const out = {
      ok: stepErrors.length === 0,
      reconcile: reconcile || null,
      writeback: writeback || null,
      snapshot
    };
    if (stepErrors.length) {
      out.code = stepErrors[0].code;
      out.error = failureText(reconcile, writeback);
      out.stepErrors = stepErrors;
    }
    return out;
  }

  return { runWeeklySiteCycle };
});
