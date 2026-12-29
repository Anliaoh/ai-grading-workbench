/* 周测站点写回结果回填（纯模块，Node/主进程侧）。
 *
 * 账本的 written 是「站点已确认」的证明；子会话的 graded 是「待写回」的本地状态。
 * 两者不是同一份数据：不把已验证的 written 结果同步回子记录，UI 会一直显示已判待写回，
 * 网站上的真分也可能在下一轮被当成待写回项重复处理。
 *
 * 本模块只做单向、幂等、带分数校验的回填：
 *   - 只处理本父任务、未归档、状态仍为 graded 的周测子会话记录；
 *   - 只认两种站点验证证据：周测写回回执（weekly-site-writeback + verifiedScore）
 *     和只读回读（readback + present:true + score）；分数必须同时等于账本与本地分数；
 *   - 状态迁移仍只走 GradingMachine.apply；不写文件、不访问网站。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./machine.js'), require('./weekly-mode.js'));
  else root.WeeklyResultSync = factory(root.GradingMachine, root.WeeklyMode);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (Machine, WeeklyMode) {
  'use strict';

  function text(v) { return String(v == null ? '' : v).trim(); }
  function validAt(v) { return typeof v === 'string' && v !== '' && Number.isFinite(Date.parse(v)); }
  function finite(v) { return v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)); }
  function sameScore(a, b) { return finite(a) && finite(b) && Math.abs(Number(a) - Number(b)) <= 1e-9; }

  // 返回 null 表示账本里的 proof 不足以证明「网站当前确有此分」。
  function verifiedSiteProof(proof, ledgerScore) {
    if (!proof || typeof proof !== 'object' || !finite(ledgerScore)) return null;
    if (proof.kind === 'weekly-site-writeback') {
      if (!finite(proof.verifiedScore) || !sameScore(proof.verifiedScore, ledgerScore)) return null;
      return { kind: proof.kind, verifiedScore: Number(proof.verifiedScore), verifiedBy: text(proof.verifiedBy) || 'site-readback' };
    }
    if (proof.kind === 'readback') {
      if (proof.present !== true || !finite(proof.score) || !sameScore(proof.score, ledgerScore)) return null;
      return { kind: proof.kind, verifiedScore: Number(proof.score), verifiedBy: 'weekly-readback' };
    }
    return null;
  }

  function syncWeeklyChildRecordsFromLedger(options) {
    const o = options && typeof options === 'object' ? options : {};
    const ledger = o.ledger;
    const children = Array.isArray(o.children) ? o.children : [];
    const out = { ok: true, changed: 0, changedChildren: [], synced: [], alreadySynced: 0, skipped: 0, unverified: [] };
    if (!Machine || typeof Machine.apply !== 'function' || !WeeklyMode || typeof WeeklyMode.weeklyParentOf !== 'function') {
      return { ...out, ok: false, code: 'weekly-result-sync-dependency-missing', error: '周测结果回填缺少状态机或周测模块' };
    }
    if (!ledger || ledger.ok === false || typeof ledger.status !== 'function') {
      return { ...out, ok: false, code: 'ledger-required', error: '周测结果回填需要有效的账本' };
    }
    const parentId = text(o.parentId);
    const at = validAt(o.at) ? o.at : new Date().toISOString();

    for (const child of children) {
      if (!child || !child.id || child.archived === true) continue;
      const link = WeeklyMode.weeklyParentOf(child);
      if (!link) continue;
      if (parentId && text(link.parentId) !== parentId) continue;
      const key = WeeklyMode.questionKey(link.questionKey || link.questionNo || '');
      if (!key) continue;
      const records = Array.isArray(child.records) ? child.records : [];
      let childChanged = false;
      for (const rec of records) {
        if (!rec || rec.no === null || rec.no === undefined || text(rec.no) === '') continue;
        if (rec.offlineState === 'rescored' && rec.weeklyResultSync && rec.weeklyResultSync.source === 'weekly-ledger') {
          out.alreadySynced++;
          continue;
        }
        if (rec.offlineState !== 'graded') continue;
        if (!finite(rec.offlineScore)) { out.skipped++; continue; }
        const paperKey = WeeklyMode.questionKey(rec.paperKey || '');
        if (paperKey && paperKey !== key) { out.skipped++; continue; }
        const no = text(rec.no);
        const cur = ledger.status(key, no);
        if (!cur || !cur.ok || !cur.entry) { out.skipped++; continue; }
        const entry = cur.entry;
        if (entry.status !== 'written') continue;
        if (!entry.proof || typeof entry.proof !== 'object') continue;
        if (!sameScore(entry.score, rec.offlineScore)) {
          out.skipped++;
          out.unverified.push({ childId: text(child.id), questionKey: key, no, code: 'score-mismatch' });
          continue;
        }
        const proof = verifiedSiteProof(entry.proof, entry.score);
        if (!proof) {
          out.skipped++;
          out.unverified.push({ childId: text(child.id), questionKey: key, no, code: 'site-proof-unverified' });
          continue;
        }
        const eventAt = validAt(entry.updatedAt) ? entry.updatedAt : at;
        const res = Machine.apply(rec, { type: 'writeback-success', score: Number(entry.score), kind: 'writeback', at: eventAt }, { at: eventAt });
        if (!res || !res.ok || !res.changed) {
          out.skipped++;
          out.unverified.push({ childId: text(child.id), questionKey: key, no, code: (res && res.reason) || 'machine-rejected' });
          continue;
        }
        // 状态机只负责状态与合法证明；这里另记站点回填来源，便于查看这份 writeback 证明从哪条账本回执来。
        rec.weeklyResultSync = {
          source: 'weekly-ledger',
          proofKind: proof.kind,
          verifiedScore: proof.verifiedScore,
          verifiedBy: proof.verifiedBy,
          ledgerUpdatedAt: validAt(entry.updatedAt) ? entry.updatedAt : '',
          syncedAt: at
        };
        childChanged = true;
        out.changed++;
        out.synced.push({ childId: text(child.id), questionKey: key, no, score: Number(entry.score), proofKind: proof.kind });
      }
      if (childChanged) out.changedChildren.push(text(child.id));
    }
    return out;
  }

  return { verifiedSiteProof, syncWeeklyChildRecordsFromLedger };
});
