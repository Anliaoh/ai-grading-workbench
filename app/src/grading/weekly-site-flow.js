(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WeeklySiteFlow = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // 周测父任务「写完 AI 分 → 老师接管阅卷网站 → 逐份写回 → 回读确认」的状态口径。
  // 这里只做纯计算/文案，不碰 Electron、不碰文件、不访问网站；真正执行仍由主进程的
  // weekly-ledger-cycle（先对账再写回）完成，界面只负责按真实进度决定主按钮下一步。

  function num(v) {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }
  function arr(v) { return Array.isArray(v) ? v : []; }
  function clean(v) { return String(v == null ? '' : v).trim(); }

  function summarize(plan) {
    const p = plan && typeof plan === 'object' ? plan : {};
    const o = p.overall && typeof p.overall === 'object' ? p.overall : {};
    const lanes = arr(p.lanes);
    const ready = p.ok === true && p.enabled === true && lanes.length > 0;
    const ledger = p.ledger && typeof p.ledger === 'object' ? p.ledger : {};
    const snap = ledger.snapshot && typeof ledger.snapshot === 'object' ? ledger.snapshot : null;
    const ledgerLanes = snap ? arr(snap.lanes) : [];
    // 父任务只有一张老师核对清单：难卷、二评、抽检、尾卷都由主进程的只读汇总给出，
    // 不再用各题 offlineState 的旧累计值（它会把已定分的卷也算成“难卷”）。
    const review = p.review && typeof p.review === 'object' && p.review.counts && typeof p.review.counts === 'object'
      ? p.review.counts : {};
    let ledgerPending = 0, ledgerWriting = 0, ledgerUnknown = 0, ledgerWritten = 0;
    for (const lane of ledgerLanes) {
      if (!lane || typeof lane !== 'object') continue;
      ledgerPending += num(lane.pending);
      ledgerWriting += num(lane.writing);
      ledgerUnknown += num(lane.unknown);
      ledgerWritten += num(lane.written);
    }
    let tailRemaining = 0;
    for (const lane of lanes) {
      if (!lane || typeof lane !== 'object') continue;
      const total = Math.max(0, Number(lane.totalPapers != null ? lane.totalPapers : lane.total) || 0);
      const collected = Math.max(0, Number(lane.collected) || 0);
      // 经老师确认删除的重影卷已从本题应收集份数中扣除；它不是尚未采集的尾卷。
      const dropped = Math.max(0, Math.floor(Number(lane.dedupeDrops) || 0));
      tailRemaining += Math.max(0, total - collected - dropped);
    }
    return {
      ready,
      pending: num(o.pending),
      written: num(o.written),
      hard: num(o.undecided),
      scored: num(o.scored),
      collected: num(o.collected),
      target: num(o.target),
      ledgerReady: !!(snap && snap.ok !== false),
      ledgerPending, ledgerWriting, ledgerUnknown, ledgerWritten,
      reviewTotal: num(review.total), reviewHard: num(review.hard), reviewRecheck: num(review.recheck),
      reviewAudit: num(review.audit), reviewTail: num(review.tail), tailRemaining
    };
  }

  // 后台轮询只在还有机器工作时开启：AI 尚未判完，或账本还有待写回/写入中/回写未确认。
  // 只剩老师判分或留尾时机器无事可做，不能继续高频扫描会话拖慢老师改卷。
  function hasBackgroundWork(plan) {
    const s = summarize(plan);
    if (!s.ready) return false;
    const aiUnfinished = s.target > 0 && (s.scored + s.hard) < s.target;
    const siteWork = s.pending > 0 || s.ledgerPending > 0 || s.ledgerWriting > 0 || s.ledgerUnknown > 0;
    return aiUnfinished || siteWork;
  }

  function chooseAction(plan, state) {
    const p = plan && typeof plan === 'object' ? plan : {};
    const s = summarize(p);
    const lanes = arr(p.lanes);
    if (!s.ready) return null;
    const st = state && typeof state === 'object' ? state : {};
    const phase = clean(st.phase) || 'idle';
    // 老师手工定分后会直接成为 rescored，overall.pending 会先变成 0；但周测账本里
    // 新生成的题目结果仍在 pending/writing/unknown，必须继续走对账/写回，不能转头先去判难卷。
    const ledgerWork = s.ledgerPending + s.ledgerWriting + s.ledgerUnknown;
    if (s.pending > 0 || ledgerWork > 0) {
      const counts = { n: Math.max(s.pending, s.ledgerPending + s.ledgerWriting), pending: s.pending, unknown: s.ledgerUnknown };
      if (phase === 'writing') return { kind: 'weekly-writing', ...counts };
      if (phase === 'connecting' || st.loggedIn !== true) {
        return { kind: 'weekly-takeover', ...counts, connecting: phase === 'connecting' };
      }
      if (s.ledgerPending === 0 && s.ledgerWriting === 0 && s.ledgerUnknown > 0) {
        return { kind: 'weekly-reconcile', ...counts, n: s.ledgerUnknown };
      }
      return { kind: 'weekly-writeback', ...counts };
    }
    // 待老师在原卷上处理的卷进入父任务同一张核对页；不再让老师逐题跳子会话。
    // 尾卷是留尾区尚未提交的最后几份；它们可以主动抓回统一核对页，而“已判待写回”的
    // 卷不算尾卷。只有前面两轮（AI/老师定分）都完成、没有可写回项时才进入尾卷阶段。
    const gradingComplete = s.target > 0 && s.scored >= s.target;
    if (s.reviewTotal > 0) {
      return { kind: 'weekly-review', n: s.reviewTotal, hard: s.reviewHard, recheck: s.reviewRecheck,
        audit: s.reviewAudit, tail: s.reviewTail };
    }
    // 兼容旧结算数据：没有 review 汇总时才退回旧计数。
    if (s.hard > 0) return { kind: 'weekly-hard', n: s.hard, hard: s.hard };
    if (gradingComplete && s.tailRemaining > 0) {
      return { kind: 'weekly-tail', n: s.tailRemaining, connecting: phase === 'connecting' };
    }
    if (gradingComplete && s.tailRemaining === 0) return { kind: 'weekly-done', n: 0 };
    return { kind: 'weekly-dispatch', n: lanes.length };
  }

  function firstProblem(res) {
    if (!res || typeof res !== 'object') return '主进程没有返回写回结果';
    const steps = arr(res.stepErrors);
    if (steps.length) {
      const e = steps[0] || {};
      return clean(e.error) || clean(e.code) || '写回步骤失败';
    }
    const wb = res.writeback && typeof res.writeback === 'object' ? res.writeback : {};
    const rc = res.reconcile && typeof res.reconcile === 'object' ? res.reconcile : {};
    const syncFailures = [];
    for (const sync of [rc.recordSync, wb.recordSync]) {
      if (sync && typeof sync === 'object') syncFailures.push(...arr(sync.failures));
    }
    for (const list of [arr(wb.errors), arr(rc.errors), syncFailures]) {
      for (const e of list) {
        if (!e || typeof e !== 'object') continue;
        const text = clean(e.error) || clean(e.reason) || clean(e.code);
        if (text) return text;
      }
    }
    // 驱动器的 ok 只表示「没有协议级异常」；超时未确认、确定未提交、达到重试上限等都在各自的
    // 明细数组里。没有 errors 时也从这些明细取第一条真实原因，避免界面只显示「未知错误」。
    for (const list of [arr(wb.unknown), arr(wb.retryable), arr(wb.blocked), arr(rc.held)]) {
      for (const e of list) {
        if (!e || typeof e !== 'object') continue;
        const text = clean(e.error) || clean(e.reason) || clean(e.code);
        if (text) return text;
      }
    }
    return clean(res.error) || clean(res.code) || '未知错误';
  }

  function clip(text, max) {
    const s = clean(text).replace(/\s+/g, ' ');
    const n = Number(max) > 0 ? Number(max) : 120;
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
  }

  function outcomeText(res) {
    const r = res && typeof res === 'object' ? res : {};
    const wb = r.writeback && typeof r.writeback === 'object' ? r.writeback : {};
    const rc = r.reconcile && typeof r.reconcile === 'object' ? r.reconcile : {};
    const syncs = [rc.recordSync, wb.recordSync].filter(x => x && typeof x === 'object');
    let syncChanged = 0, syncFailures = 0;
    for (const x of syncs) {
      syncChanged += num(x.changed);
      syncFailures += arr(x.failures).length;
    }
    const counts = {
      written: arr(wb.written).length,
      unknown: arr(wb.unknown).length,
      retryable: arr(wb.retryable).length,
      blocked: arr(wb.blocked).length,
      reconciled: arr(rc.written).length,
      retried: arr(rc.retried).length,
      held: arr(rc.held).length,
      errors: arr(wb.errors).length + arr(rc.errors).length,
      stepErrors: arr(r.stepErrors).length,
      syncChanged,
      syncFailures
    };
    // retried 是「对账确认网站没有这行、已退回 pending」的中间数量：同一周期随后马上逐题写回。
    // 它本身不是失败；若本轮没写成，会体现在 writeback 的 unknown/retryable/blocked/errors 或 stepErrors 里。
    const unresolved = counts.unknown + counts.retryable + counts.blocked + counts.held + counts.errors + counts.stepErrors + counts.syncFailures;
    const ok = r.ok === true && unresolved === 0;
    if (ok) {
      const pieces = [];
      if (counts.written) pieces.push(`本轮写回 ${counts.written} 份`);
      if (counts.reconciled) pieces.push(`对账确认 ${counts.reconciled} 份`);
      if (counts.syncChanged) pieces.push(`本机子任务记录更新 ${counts.syncChanged} 份`);
      return { ok: true, counts, text: '周测成绩已写回：' + (pieces.length ? pieces.join('，') : '没有新的待写回结果') + '。' };
    }
    const bits = [];
    if (counts.written) bits.push(`本轮写回 ${counts.written} 份`);
    if (counts.reconciled) bits.push(`对账确认 ${counts.reconciled} 份`);
    if (counts.syncChanged) bits.push(`本机记录更新 ${counts.syncChanged} 份`);
    if (counts.unknown) bits.push(`${counts.unknown} 份回执未确认（不会自动重发，下一轮会先回读对账）`);
    if (counts.retryable) bits.push(`${counts.retryable} 份确定未提交，可重试`);
    if (counts.blocked) bits.push(`${counts.blocked} 份达到重试上限，已停止自动提交，请人工核对`);
    if (counts.held) bits.push(`${counts.held} 份对账仍未确认`);
    if (counts.syncFailures) bits.push(`${counts.syncFailures} 份已写回但本机记录更新失败`);
    if (counts.errors + counts.stepErrors) bits.push(`${counts.errors + counts.stepErrors} 项失败`);
    const head = (counts.written || counts.reconciled) ? '周测写回部分完成：' : '周测写回未完成：';
    const tail = '原因：' + clip(firstProblem(r), 120);
    return { ok: false, counts, text: head + (bits.length ? bits.join('；') + '。' : '') + tail };
  }

  function looksLikeLoginProblem(res) {
    const r = res && typeof res === 'object' ? res : {};
    const texts = [];
    const push = x => { if (x != null) texts.push(String(x)); };
    push(r.code); push(r.error);
    for (const e of [...arr(r.stepErrors), ...arr(r.errors)]) {
      if (!e || typeof e !== 'object') continue;
      push(e.code); push(e.error); push(e.reason);
    }
    for (const step of [r.writeback, r.reconcile]) {
      if (!step || typeof step !== 'object') continue;
      push(step.code); push(step.error);
      for (const list of [step.errors, step.unknown, step.retryable, step.blocked, step.held]) {
        for (const e of arr(list)) {
          if (!e || typeof e !== 'object') continue;
          push(e.code); push(e.error); push(e.reason);
        }
      }
    }
    const text = texts.filter(Boolean).join(' ');
    if (!text) return false;
    return /site-window-closed|window-closed|受控窗口未打开|窗口.{0,6}(关闭|未打开|已关|没开)|未登录|请.{0,5}登录|重新登录|登录页|扫码|滑块|验证码|teacher-verify|login-required|not-logged-in|grading-window/i.test(text);
  }

  return { summarize, hasBackgroundWork, chooseAction, outcomeText, looksLikeLoginProblem };
});
