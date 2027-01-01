(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WeeklyWriteback = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // 周测逐题写回驱动器（Node/主进程侧，不直接碰 Electron 或网站）。
  // 真实写回/回读由调用方注入：write({questionKey,no,score,attempt,token})、readback({questionKey,no,score,attempt})。
  // 约定：
  //   write 返回 {ok:true}（confirmed !== false）→ 账本确认 written；
  //   write 返回 {notSent:true}（调用方能确定这次没有发出去）→ 撤销占锁回 pending，下次运行安全重排；
  //   其他任何情况（超时、异常、回执不明）→ 账本转 unknown，绝不自动重发；
  //   unknown 只能由 reconcileWeeklyUnknown 凭回读证据处理：现场有分→written，确认没有→pending。
  //   每份结果单次运行最多尝试一次；账本里累计 attempt 达到 maxAttempts 后停在 pending 并报 blocked。

  function validLedger(ledger) {
    return !!(ledger && ledger.ok !== false && typeof ledger.snapshot === 'function' && typeof ledger.pending === 'function'
      && typeof ledger.status === 'function' && typeof ledger.beginWriteback === 'function'
      && typeof ledger.confirmWriteback === 'function' && typeof ledger.markUnknown === 'function');
  }

  // 同一道题的阅卷记录天然按卷号相邻；没有站点行号排序时也按卷号自然顺序
  // 处理，避免按 Map 插入顺序在整张记录表里来回跳页。
  function naturalNo(a, b) {
    return String(a == null ? '' : a).localeCompare(String(b == null ? '' : b), 'zh-CN', { numeric: true });
  }

  function defaultOrder(items) {
    return items.slice().sort((a, b) => naturalNo(a && a.no, b && b.no));
  }

  async function runWeeklyWriteback(options) {
    const o = options && typeof options === 'object' ? options : {};
    const ledger = o.ledger;
    if (!validLedger(ledger) || typeof ledger.cancelWriteback !== 'function') {
      return { ok: false, code: 'ledger-required', error: '周测写回需要有效的账本' };
    }
    if (typeof o.write !== 'function') return { ok: false, code: 'write-required', error: '周测写回需要注入 write 适配器' };
    const maxAttempts = Math.max(1, Math.floor(Number(o.maxAttempts) || 3));
    const out = { ok: true, written: [], unknown: [], retryable: [], blocked: [], errors: [] };
    // 每份回执确认后立即通知调用方（主进程借此回填对应子会话记录），不再等整轮 197 份跑完才刷新界面。
    // 回调只做本地账本→记录的投影，失败隔离在 progressErrors 里，不影响已确认的网站回执或后续写回。
    const onProgress = typeof o.onProgress === 'function' ? o.onProgress : null;
    const snapshot = ledger.snapshot();
    const allKeys = (snapshot && Array.isArray(snapshot.lanes) ? snapshot.lanes : []).map(l => l.key);
    const keys = Array.isArray(o.questionKeys) ? o.questionKeys.map(String) : allKeys;
    for (const key of keys) {
      if (!allKeys.includes(key)) { out.errors.push({ questionKey: key, code: 'unknown-question' }); continue; }
      const pend = ledger.pending(key);
      if (!pend || !pend.ok) { out.errors.push({ questionKey: key, code: (pend && pend.code) || 'pending-failed' }); continue; }
      const pendingItems = pend.list.filter(x => x.status === 'pending').map(x => ({ ...x }));
      let orderedItems = defaultOrder(pendingItems);
      // 主进程可提供站点当前真实行序（按绑定身份映射，不按本地卷号猜行号）；
      // 排序失败时保留自然卷号顺序。只接受原待写项的完整排列，防止重复/漏项。
      if (typeof o.orderItems === 'function' && pendingItems.length > 1) {
        try {
          const custom = await o.orderItems({ questionKey: key, items: pendingItems.map(x => ({ ...x })) });
          if (Array.isArray(custom) && custom.length === pendingItems.length) {
            const byNo = new Map(pendingItems.map(x => [String(x.no), x]));
            const seen = new Set();
            const picked = [];
            for (const x of custom) {
              const no = String(x && x.no != null ? x.no : '');
              if (!byNo.has(no) || seen.has(no)) break;
              seen.add(no);
              picked.push(byNo.get(no));
            }
            if (picked.length === pendingItems.length) orderedItems = picked;
          }
        } catch (err) { /* 排序只是提速，不阻断已确认的写回路径 */ }
      }
      const queue = orderedItems.map(x => x.no);
      for (const no of queue) {
        const cur = ledger.status(key, no);
        if (!cur || !cur.ok) { out.errors.push({ questionKey: key, no, code: 'result-not-found' }); continue; }
        if (cur.entry.attempt >= maxAttempts) {
          out.blocked.push({ questionKey: key, no, attempts: cur.entry.attempt, reason: 'max-attempts' });
          continue;
        }
        const begun = ledger.beginWriteback(key, no);
        if (!begun || !begun.ok) { out.errors.push({ questionKey: key, no, code: (begun && begun.code) || 'begin-failed' }); continue; }
        let res;
        try {
          res = await o.write({ questionKey: key, no, score: begun.score, attempt: begun.attempt, token: begun.token });
        } catch (err) {
          res = { ok: false, unknown: true, error: String((err && err.message) || err) };
        }
        if (res && res.ok === true && res.confirmed !== false) {
          const proof = res.proof && typeof res.proof === 'object' ? { ...res.proof } : { kind: 'writeback' };
          const done = ledger.confirmWriteback(key, no, begun.token, proof);
          if (done && done.ok) {
            const item = { questionKey: key, no, score: begun.score, attempt: begun.attempt };
            out.written.push(item);
            if (onProgress) {
              try { await onProgress({ type: 'written', ...item }); }
              catch (err) {
                if (!Array.isArray(out.progressErrors)) out.progressErrors = [];
                out.progressErrors.push({ questionKey: key, no, error: String((err && err.message) || err) });
              }
            }
          } else out.errors.push({ questionKey: key, no, code: (done && done.code) || 'confirm-failed' });
          continue;
        }
        if (res && res.notSent === true) {
          const reason = String((res && res.error) || 'not-sent').trim() || 'not-sent';
          const undone = ledger.cancelWriteback(key, no, begun.token, reason);
          if (undone && undone.ok) out.retryable.push({ questionKey: key, no, attempt: begun.attempt, reason });
          else out.errors.push({ questionKey: key, no, code: (undone && undone.code) || 'cancel-failed' });
          continue;
        }
        const reason = String((res && (res.error || res.reason || (res.timedOut ? 'writeback-timeout' : ''))) || 'writeback-unconfirmed').trim() || 'writeback-unconfirmed';
        const unk = ledger.markUnknown(key, no, begun.token, reason);
        if (unk && unk.ok) out.unknown.push({ questionKey: key, no, score: begun.score, attempt: begun.attempt, reason });
        else out.errors.push({ questionKey: key, no, code: (unk && unk.code) || 'mark-unknown-failed' });
      }
    }
    out.ok = out.errors.length === 0;
    if (!out.ok) out.code = 'writeback-driver-errors';
    return out;
  }

  async function reconcileWeeklyUnknown(options) {
    const o = options && typeof options === 'object' ? options : {};
    const ledger = o.ledger;
    if (!validLedger(ledger) || typeof ledger.reconcile !== 'function') {
      return { ok: false, code: 'ledger-required', error: '对账需要有效的账本' };
    }
    if (typeof o.readback !== 'function') return { ok: false, code: 'readback-required', error: '对账需要注入 readback 适配器' };
    const key = String(o.questionKey || '');
    const no = String(o.no == null ? '' : o.no);
    const cur = ledger.status(key, no);
    if (!cur || !cur.ok) return { ok: false, code: (cur && cur.code) || 'result-not-found' };
    if (cur.entry.status !== 'unknown') return { ok: false, code: 'not-unknown', status: cur.entry.status };
    const entry = cur.entry;
    let ev;
    try {
      ev = await o.readback({ questionKey: key, no, score: entry.score, attempt: entry.attempt });
    } catch (err) {
      return { ok: false, code: 'readback-failed', error: String((err && err.message) || err) };
    }
    if (!ev || typeof ev.present !== 'boolean') {
      return { ok: false, code: 'readback-inconclusive', error: '回读没有给出明确的 present:true/false' };
    }
    if (ev.present === true && ev.score != null && Number(ev.score) !== Number(entry.score)) {
      // 老师定分的卷仍保持 unknown 等人工确认；只有明确标记为普通 AI 已判的卷
      //（main 里按 offlineState==='graded' 且无人工复核标记判定）才重新排队直接写回。
      if (ev.requeueOnMismatch === true) {
        const evidence = {
          present: true, requeue: true, score: Number(ev.score), expected: Number(entry.score),
          reason: 'readback-score-mismatch', ...(ev.note ? { note: String(ev.note) } : {})
        };
        const res = ledger.reconcile(key, no, evidence);
        if (!res || !res.ok) return res || { ok: false, code: 'reconcile-failed' };
        return { ...res, evidence };
      }
      return { ok: false, code: 'readback-score-mismatch', expected: entry.score, actual: Number(ev.score) };
    }
    const evidence = {
      present: ev.present,
      ...(ev.score != null ? { score: Number(ev.score) } : {}),
      ...(ev.note ? { note: String(ev.note) } : {})
    };
    const res = ledger.reconcile(key, no, evidence);
    if (!res || !res.ok) return res || { ok: false, code: 'reconcile-failed' };
    return { ...res, evidence };
  }

  return { runWeeklyWriteback, reconcileWeeklyUnknown };
});
