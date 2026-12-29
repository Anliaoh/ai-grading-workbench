(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./weekly-mode.js'), require('./weekly-writeback.js'));
  else root.WeeklySiteBridge = factory(root.WeeklyMode, root.WeeklyWriteback);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (WeeklyMode, WeeklyWriteback) {
  'use strict';

  // 周测逐题写回的站点桥：把「账本里的待写回结果」接到「可回写的周测子会话记录」和
  // 现有的单题回评通道（zhixueReviewRescore）上。它只做三件事：找到持有该卷的目标子会话、
  // 调现有回写通道并把它的回执翻译成驱动器的三分口径（确认成功 / 确定没发出去 / 结果不明）、
  // 在每次切换会话后交还调用方恢复现场。它自己不写网站、不写账本、不碰文件。
  //
  // 回执翻译口径（与 weekly-writeback.js 的约定配套）：
  //   ok===true 且回读分与期望分一致        → { ok:true, proof }              → 账本 written（带写回证据）
  //   handled===false                       → { ok:false, notSent:true }      → 账本撤销占锁回 pending
  //   明确未提交（提交前的定位/校验/盘点拒绝）→ { ok:false, notSent:true }      → 同上
  //   提交后未确认/超时/抛错/回读分不符/无回执 → { ok:false }                    → 账本 unknown，绝不自动重发
  // 拿不准的一律算「结果不明」：宁可留给回读对账，也不重复提交网站分数。

  // 提交前就能确定「网站分数没有被这次调用改动」的错误码。
  // 这些分支都在 submitScoreToSite 之前返回，或是在发现上次提交仍在静默窗口里等待（没有重复提交）。
  const NOT_SENT_CODES = new Set([
    'record-not-found', 'score-record-mismatch',
    'score-contract-settled', 'score-contract-invalid',
    'site-review-identity-unbound', 'writeback-quarantined',
    'identity-invalid-row', 'review-select-failed', 'review-submit-settling'
  ]);
  const NOT_SENT_PREFIXES = ['identity-', 'review-inventory-', 'question-switch-'];

  function notSentCode(code) {
    const c = String(code == null ? '' : code).trim();
    if (!c) return false;
    if (NOT_SENT_CODES.has(c)) return true;
    return NOT_SENT_PREFIXES.some(p => c.indexOf(p) === 0);
  }

  function scoreMatches(a, b) {
    const x = Number(a), y = Number(b);
    return Number.isFinite(x) && Number.isFinite(y) && Math.abs(x - y) < 0.001;
  }

  function cleanText(value) { return String(value == null ? '' : value).trim(); }

  // 在某位父任务的周测子会话里，找到持有 item.questionKey 第 item.no 份答卷、且已按 item.score
  // 入账的子会话。找不到/对不上/不止一个都返回 ok:false + notSent 语义（调用方不得写网站）。
  function pickWeeklyChildForItem(children, item) {
    const list = Array.isArray(children) ? children : [];
    const q = item && typeof item === 'object' ? item : {};
    const key = cleanText(q.questionKey);
    const no = cleanText(q.no);
    if (!key || !no) return { ok: false, code: 'item-invalid', error: '周测待写回结果缺少题号或卷号' };
    const wantScore = Number(q.score);
    if (!Number.isFinite(wantScore)) return { ok: false, code: 'item-invalid', error: '周测待写回结果缺少有效分数' };
    const found = [];
    let problem = null;
    for (const child of list) {
      if (!child || !child.id) continue;
      const link = WeeklyMode.weeklyParentOf(child);
      if (!link) continue;
      if (cleanText(link.questionKey) !== key) continue;
      const recs = Array.isArray(child.records) ? child.records : [];
      const rec = recs.find(r => r && cleanText(r.no) === no);
      if (!rec) continue;
      const state = cleanText(rec.offlineState);
      const recScore = Number(rec.offlineScore);
      if (!(state === 'graded' || state === 'rescored')) {
        problem = { code: 'child-record-state', error: `第${key}题第${no}份在第${child.id}个子会话里还不是已判状态（${state || '未判'}），未写回` };
        continue;
      }
      if (!Number.isFinite(recScore) || !scoreMatches(recScore, wantScore)) {
        problem = { code: 'child-score-mismatch', error: `第${key}题第${no}份子会话已入账分数与待写回账本分数不一致，未写回`, childId: String(child.id), expected: recScore, actual: wantScore };
        continue;
      }
      found.push({
        ok: true, childId: String(child.id), questionKey: key,
        questionNo: cleanText(link.questionNo) || key, no, score: recScore, state
      });
    }
    if (found.length > 1) {
      return { ok: false, code: 'duplicate-child-records', error: `第${key}题第${no}份命中 ${found.length} 个子会话记录，无法判断以哪个为准，未写回`, childIds: found.map(f => f.childId) };
    }
    if (found.length === 1) return found[0];
    if (problem) return { ok: false, ...problem };
    return { ok: false, code: 'child-record-missing', error: `找不到持有第${key}题第${no}份已判卷的周测子会话，未写回` };
  }

  // 把现有单题回评通道的回执翻译为驱动器口径。expectedScore 是账本里待写回的目标分。
  function interpretWeeklyRescore(res, expectedScore) {
    if (!res || typeof res !== 'object') return { ok: false, error: '站点回评通道没有返回回执（结果不明）' };
    if (res.handled === false) {
      return { ok: false, notSent: true, code: 'weekly-site-unsupported', error: '当前站点不支持周测按题写回（仅智学网回评通道），未写回' };
    }
    if (res.ok === true) {
      const vs = Number(res.verifiedScore);
      if (!Number.isFinite(vs) || !scoreMatches(vs, expectedScore)) {
        return { ok: false, code: 'verified-score-mismatch', error: '站点回读分数与待写回目标分不一致，未确认为写回成功', verifiedScore: res.verifiedScore };
      }
      const proof = { kind: 'weekly-site-writeback', verifiedBy: cleanText(res.verifiedBy) || 'site-readback', verifiedScore: vs };
      if (res.row != null) proof.row = res.row;
      if (res.skipped === true) proof.skipped = true;
      return { ok: true, proof };
    }
    const code = cleanText(res.code);
    if (code === 'review-submit-unconfirmed') {
      // effect==='none' 由上游确认这次没有写出去；其余一律不明（不重试）。
      if (res.effect === 'none') return { ok: false, notSent: true, code, error: cleanText(res.error) || '提交没有发出去' };
      return { ok: false, code, error: cleanText(res.error) || '提交结果不明' };
    }
    if (res.effect === 'none') return { ok: false, notSent: true, code: code || undefined, error: cleanText(res.error) || '确定未提交' };
    if (notSentCode(code)) return { ok: false, notSent: true, code, error: cleanText(res.error) || code };
    // 明确写着「未写任何分数 / 未改动网站分数 / 没有重复提交 / 目标分已一致」的提交前拒绝（无 code 的老回执）。
    const msg = cleanText(res.error);
    if (/未写任何分数|未改动网站分数|没有重复提交|已取消提交|目标分已一致|回评定位超时/.test(msg)) {
      return { ok: false, notSent: true, code: code || undefined, error: msg };
    }
    return { ok: false, code: code || undefined, error: msg || '站点回评未确认成功（结果不明）' };
  }

  // 生成驱动器要的 write(item)。每次写回前用 openChild 把主进程当前会话切到目标子会话
  // （现有单题回评通道只认 currentSession），写完无论成败都由 restore 恢复回父任务现场。
  function createWeeklySiteWriter(options) {
    const o = options && typeof options === 'object' ? options : {};
    const children = Array.isArray(o.children) ? o.children : [];
    async function write(item) {
      const target = pickWeeklyChildForItem(children, item);
      if (!target.ok) return { ok: false, notSent: true, code: target.code, error: target.error };
      let res;
      try {
        await o.openChild(target.childId, {
          childId: target.childId, questionKey: item.questionKey, no: String(item.no),
          score: item.score, attempt: item.attempt, token: item.token
        });
        res = await o.rescore({
          childId: target.childId, questionKey: item.questionKey, no: String(item.no),
          score: item.score, attempt: item.attempt, token: item.token
        });
      } catch (err) {
        return { ok: false, code: 'weekly-site-writeback-threw', error: String((err && err.message) || err) };
      } finally {
        try { if (typeof o.restore === 'function') await o.restore(); } catch (e) {}
      }
      return interpretWeeklyRescore(res, item.score);
    }
    return { write, pick: item => pickWeeklyChildForItem(children, item) };
  }

  // 周测逐题写回入口（主进程 IPC 用）：把站点桥交给 weekly-writeback 驱动器执行。
  async function runWeeklySiteWriteback(options) {
    const o = options && typeof options === 'object' ? options : {};
    if (o.siteId != null && cleanText(o.siteId) !== 'zhixue') {
      return { ok: false, code: 'weekly-site-unsupported', error: '当前站点不支持周测按题写回（仅智学网回评通道），未写回' };
    }
    if (!WeeklyWriteback || typeof WeeklyWriteback.runWeeklyWriteback !== 'function') {
      return { ok: false, code: 'writeback-driver-missing', error: '缺少周测写回驱动器' };
    }
    if (typeof o.openChild !== 'function' || typeof o.rescore !== 'function') {
      return { ok: false, code: 'site-bridge-incomplete', error: '周测站点写回需要注入 openChild 与 rescore' };
    }
    const writer = createWeeklySiteWriter(o);
    return await WeeklyWriteback.runWeeklyWriteback({
      ledger: o.ledger, write: writer.write, questionKeys: o.questionKeys, maxAttempts: o.maxAttempts
    });
  }

  return { pickWeeklyChildForItem, interpretWeeklyRescore, createWeeklySiteWriter, runWeeklySiteWriteback, notSentCode };
});
