/* 智学网无主旧记录的老师核对（纯逻辑，无 DOM/IPC）。
 *
 * 网站多出、且没有任何本机本地记录绑定的旧行，只有在老师看过原卷并手动给分后，
 * 才允许由“老师核对”通道写入。这里不按分数、行号或考生编号反推本机旧记录的归属；
 * 本地 AI 记录与老师核对记录是两本可审计的账簿。
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.SiteManualReview = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var VERIFIED = 'verified';
  var SUBMITTING = 'submitting';
  var UNCERTAIN = 'uncertain';

  function text(v) { return String(v == null ? '' : v).trim(); }

  function identityOf(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var source = raw.identity && typeof raw.identity === 'object' ? raw.identity : raw;
    var id = text(source.id != null ? source.id : source.rowId);
    var userCode = text(source.userCode != null ? source.userCode : source.studentCode);
    return id && userCode ? { id: id, userCode: userCode } : null;
  }

  function rowKey(raw) {
    var identity = identityOf(raw);
    return identity ? identity.id + '\u0000' + identity.userCode : '';
  }

  function normalizeScore(value, maxScore, step) {
    var max = Number(maxScore);
    var inc = Number(step);
    if (!Number.isFinite(max) || max <= 0) return { ok: false, code: 'manual-max-invalid', error: '本机题目满分设置无效，不能保存老师给分' };
    if (!Number.isFinite(inc) || inc <= 0) inc = 0.5;
    if (value === null || value === undefined || text(value) === '') return { ok: false, code: 'manual-score-missing', error: '请先填写老师给分' };
    var score = Number(value);
    if (!Number.isFinite(score)) return { ok: false, code: 'manual-score-invalid', error: '老师给分必须是数字' };
    if (score < 0 || score > max + 1e-9) return { ok: false, code: 'manual-score-range', error: '老师给分必须在 0–' + max + ' 分之间' };
    var units = score / inc;
    if (Math.abs(units - Math.round(units)) > 1e-8) return { ok: false, code: 'manual-score-step', error: '老师给分必须是 ' + inc + ' 分的整数倍' };
    return { ok: true, score: Math.round(score * 100) / 100 };
  }

  function normalizeRecord(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var identity = identityOf(raw);
    var maxScore = Number(raw.maxScore);
    if (!Number.isFinite(maxScore) || maxScore <= 0) return null;
    var scoreStep = Number(raw.scoreStep);
    if (!Number.isFinite(scoreStep) || scoreStep <= 0) scoreStep = 0.5; // 旧记录没有存步长时按历史0.5分步长兼容
    var scoreCheck = normalizeScore(raw.score, maxScore, scoreStep);
    if (!identity || !scoreCheck.ok) return null;
    var status = text(raw.status);
    if (status !== VERIFIED && status !== SUBMITTING && status !== UNCERTAIN) return null;
    var out = {
      identity: identity,
      score: scoreCheck.score,
      maxScore: maxScore,
      scoreStep: scoreStep,
      status: status,
      source: 'teacher-original-paper'
    };
    ['at', 'reviewedAt', 'verifiedAt', 'verifiedBy', 'note', 'evidenceSha256', 'evidenceMime',
      'failureCode', 'failureMessage', 'lastCheckedAt'].forEach(function (key) {
      if (raw[key] != null && text(raw[key]) !== '') out[key] = text(raw[key]);
    });
    if (raw.verifiedScore != null && Number.isFinite(Number(raw.verifiedScore))) out.verifiedScore = Number(raw.verifiedScore);
    if (raw.skipped === true) out.skipped = true;
    // 已经成功入账过的身份即使后来更正待确认，也不能被当成新增外部份数再加一次。
    if (raw.externalCounted === true) out.externalCounted = true;
    return out;
  }

  function records(session) {
    var list = session && Array.isArray(session.siteManualReviews) ? session.siteManualReviews : [];
    return list.map(normalizeRecord).filter(Boolean);
  }

  function verifiedCount(session) {
    return records(session).filter(function (r) { return r.status === VERIFIED; }).length;
  }

  function find(session, identity) {
    var key = rowKey(identity);
    if (!key) return null;
    var list = records(session);
    for (var i = 0; i < list.length; i++) if (rowKey(list[i]) === key) return list[i];
    return null;
  }

  function localBound(recordsList, identity) {
    var key = rowKey(identity);
    if (!key) return false;
    return (recordsList || []).some(function (rec) {
      return rec && rec.siteIdentity && rowKey(rec.siteIdentity) === key;
    });
  }

  /* 判断这条网站行是否可由老师手动核对。只有“没有本机 AI 记录绑定”的行才可进入；
   * 已经由老师核对过的同一行允许再次查看并更正，但上次提交后结果不确定时先锁定。 */
  function authorize(session, localRecords, inventoryRows, identity, options) {
    var wanted = identityOf(identity);
    if (!wanted) return { ok: false, code: 'manual-identity-unbound', error: '缺少网站记录的完整稳定身份，不能给分' };
    var hits = (inventoryRows || []).filter(function (row) {
      return rowKey(row) === rowKey(wanted);
    });
    if (hits.length !== 1) return { ok: false, code: 'manual-target-not-found', error: hits.length > 1 ? '网站出现重复身份，拒绝给分' : '当前网站阅卷记录中找不到这一条，可能换题或列表已变化' };
    if (localBound(localRecords, wanted)) {
      return { ok: false, code: 'manual-target-owned', error: '这条网站记录已经绑定本机 AI 记录，不能走无主旧记录老师给分通道' };
    }
    var existing = find(session, wanted);
    // 自动流程绝不能重试 SUBMITTING/UNCERTAIN；只有老师重新看原卷并明确提交时才允许核对后解除。
    if (existing && existing.status !== VERIFIED && !(options && (options.forEvidence === true || options.recoverLocked === true))) {
      return { ok: false, code: 'manual-review-locked', error: '这条记录上次提交后的结果尚未确认，已暂停自动写入；请重新查看原卷、核对网站实际分数后由老师确认处理', existing: existing };
    }
    return { ok: true, identity: wanted, row: hits[0], existing: existing || null };
  }

  /* 保存一条已完成的老师核对，按稳定身份更新；不触碰本地 records。 */
  function putRecord(session, raw) {
    if (!session || typeof session !== 'object') return { ok: false, error: '当前任务不存在' };
    var rec = normalizeRecord(raw);
    if (!rec) return { ok: false, error: '老师核对记录不完整，未保存' };
    if (!Array.isArray(session.siteManualReviews)) session.siteManualReviews = [];
    var key = rowKey(rec);
    var index = session.siteManualReviews.findIndex(function (r) { return rowKey(r) === key; });
    if (index >= 0) session.siteManualReviews[index] = rec; else session.siteManualReviews.push(rec);
    return { ok: true, record: rec };
  }

  /* 成功的老师核对份数只由 verified 回执决定；submitting/uncertain 绝不提前首次入账。
   * siteExternalRead 可能已有别处形成的外部基线。用已入账身份的集合只增加新身份，
   * 更正同一身份（即使中途待确认）不会重复加，也不会挤掉其他已核对身份。 */
  function syncExternalReadCount(session) {
    if (!session || typeof session !== 'object') return 0;
    if (!session.config || typeof session.config !== 'object') session.config = {};
    var hasAppliedKeys = Array.isArray(session.config.siteManualExternalAppliedKeys);
    var appliedKeys = hasAppliedKeys ? session.config.siteManualExternalAppliedKeys.map(text).filter(Boolean) : [];
    var applied = {};
    appliedKeys.forEach(function (key) { applied[key] = true; });
    var previous = Math.max(0, Math.floor(Number(session.config.siteExternalRead) || 0));
    var legacyApplied = !hasAppliedKeys ? Math.max(0, Math.floor(Number(session.config.siteManualExternalApplied) || 0)) : 0;
    if (!hasAppliedKeys && legacyApplied > 0) {
      // 旧版只记一个“已入账条数”的标量，旧 VERIFIED 已经算进了 siteExternalRead。
      // 升级时一次性把被这个标量覆盖的身份转成集合成员，只建立集合，不再加任何份数。
      var existing = records(session);
      var seeded = [];
      function seed(rec) {
        var key = rowKey(rec);
        if (!key || applied[key] || seeded.length >= legacyApplied) return;
        applied[key] = true; seeded.push(key); appliedKeys.push(key);
      }
      // externalCounted:true 是升级后本次成功写入才带的新标记，不占旧标量的额度。
      // 当前仍为 VERIFIED 的最确定是旧标量覆盖的身份；有历史确认痕迹的优先。
      existing.filter(function (r) { return r.status === VERIFIED && r.externalCounted !== true; }).forEach(seed);
      existing.filter(function (r) { return r.status !== VERIFIED && r.externalCounted !== true && (r.verifiedAt || r.verifiedScore != null); }).forEach(seed);
      // 极旧记录在更正时被整条覆盖，可能没留下确认痕迹；用旧标量剩余额度把已有身份补齐。
      // 只迁移已有身份，不用额度虚增已阅份数；后续真正的新身份才允许增加。
      existing.filter(function (r) { return r.status !== VERIFIED && r.externalCounted !== true; }).forEach(seed);
      if (seeded.length && Array.isArray(session.siteManualReviews)) {
        session.siteManualReviews.forEach(function (raw) {
          var rec = normalizeRecord(raw);
          if (rec && applied[rowKey(rec)]) raw.externalCounted = true;
        });
      }
      session.config.siteManualExternalAppliedKeys = appliedKeys;
    }
    var added = 0;
    records(session).forEach(function (rec) {
      if (rec.status !== VERIFIED || rec.externalCounted !== true) return;
      var key = rowKey(rec);
      if (key && !applied[key]) { applied[key] = true; appliedKeys.push(key); added++; }
    });
    if (added > 0 || !Array.isArray(session.config.siteManualExternalAppliedKeys)) {
      session.config.siteExternalRead = previous + added;
      session.config.siteManualExternalAppliedKeys = appliedKeys;
    }
    return Math.max(0, Math.floor(Number(session.config.siteExternalRead) || 0));
  }

  return {
    VERIFIED: VERIFIED, SUBMITTING: SUBMITTING, UNCERTAIN: UNCERTAIN,
    identityOf: identityOf, rowKey: rowKey, normalizeScore: normalizeScore,
    normalizeRecord: normalizeRecord, records: records, verifiedCount: verifiedCount,
    find: find, localBound: localBound, authorize: authorize, putRecord: putRecord,
    syncExternalReadCount: syncExternalReadCount
  };
});
