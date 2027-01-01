/* 智学网回评的目标身份校验（纯逻辑，无 DOM/IPC）。
 *
 * “阅卷记录”的序号会随着新卷录入、他人阅卷而移动；已阅人数也不能证明
 * siteReadCount - 本地序号 属于哪位学生。这里只接受网站返回的稳定行 id
 * 与 userCode，序号仅作为定位后的核对信息，绝不参与身份推断。
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.SiteReviewIdentity = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function text(v) { return String(v == null ? '' : v).trim(); }

  function normalizeRow(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var id = text(raw.id != null ? raw.id : raw.rowId);
    var userCode = text(raw.userCode != null ? raw.userCode : raw.studentCode);
    // 网站原始行用 totalScore；盘点归一化后的内部行用 score。
    // 主进程盘点返回的是内部行，核验已绑定行与前后对比都必须能再次归一化。
    var rawScore = raw.totalScore != null ? raw.totalScore : raw.score;
    var score = rawScore != null ? Number(rawScore) : NaN;
    if (!id || !userCode || !Number.isFinite(score)) return null;
    var rowNo = Number(raw.rowNo);
    var row = { id: id, userCode: userCode, score: score };
    if (Number.isFinite(rowNo) && rowNo > 0) row.rowNo = rowNo;
    return row;
  }

  function normalizeRows(raw) {
    if (!Array.isArray(raw)) return [];
    return raw.map(normalizeRow).filter(Boolean);
  }

  function identityOf(raw) {
    if (!raw || typeof raw !== 'object') return null;
    // 绑定对象只保存身份，不含分数；不能拿“完整阅卷行”的校验要求来校验它。
    var source = raw.identity && typeof raw.identity === 'object' ? raw.identity : raw;
    var id = text(source.id != null ? source.id : source.rowId);
    var userCode = text(source.userCode != null ? source.userCode : source.studentCode);
    return id && userCode ? { id: id, userCode: userCode } : null;
  }

  function rowKey(raw) {
    var identity = identityOf(raw);
    return identity ? identity.id + '\u0000' + identity.userCode : '';
  }

  /* 核对网站实际返回的行是否仍是绑定给本地记录的那一份。 */
  function verifyBoundRow(raw, bound) {
    var expected = identityOf(bound);
    if (!expected) return { ok: false, code: 'identity-unbound', error: '本地记录没有绑定网站行身份，拒绝按序号猜目标' };
    var rows = normalizeRows(raw);
    var hits = rows.filter(function (row) { return row.id === expected.id && row.userCode === expected.userCode; });
    if (!hits.length) return { ok: false, code: 'identity-not-found', error: '网站阅卷记录里找不到已绑定的行，可能有换题/换任务/数据变化' };
    if (hits.length > 1) return { ok: false, code: 'identity-ambiguous', error: '网站阅卷记录里出现重复的绑定身份，拒绝继续' };
    return { ok: true, rowNo: hits[0].rowNo, row: hits[0] };
  }

  /* 一次正常交卷前后对比：只允许恰好多一条同一个账号的记录。 */
  function bindNewRow(before, after) {
    if (!Array.isArray(before) || !Array.isArray(after)) return { ok: false, code: 'identity-inventory-invalid', error: '交卷前后的阅卷记录盘点不完整，无法绑定身份' };
    var oldRows = normalizeRows(before);
    var nowRows = normalizeRows(after);
    // 任何一行缺少 id/userCode 或分数都不能被静默过滤，否则可能把畸形盘点当成“唯一新增”。
    if (oldRows.length !== before.length || nowRows.length !== after.length) return { ok: false, code: 'identity-inventory-invalid', error: '阅卷记录中存在缺少稳定身份的条目，无法安全绑定' };
    var oldKeys = {};
    oldRows.forEach(function (row) {
      var key = rowKey(row);
      if (oldKeys[key]) oldKeys.__duplicate = true;
      oldKeys[key] = true;
    });
    if (oldKeys.__duplicate) return { ok: false, code: 'duplicate-row-identity', error: '交卷前的阅卷记录已存在重复身份，无法建立可靠基线' };
    var nowKeys = {};
    nowRows.forEach(function (row) { nowKeys[rowKey(row)] = true; });
    if (oldRows.some(function (row) { return !nowKeys[rowKey(row)]; })) {
      return { ok: false, code: 'baseline-row-missing', error: '交卷前已有的阅卷记录在交卷后消失，可能是换题或记录被替换，拒绝把新行当作本次交卷' };
    }
    var fresh = nowRows.filter(function (row) { return !oldKeys[rowKey(row)]; });
    if (fresh.length !== 1) return { ok: false, code: fresh.length ? 'multiple-new-rows' : 'no-new-row', error: '交卷前后没有恰好新增一条阅卷记录，无法绑定身份' };
    var seenNew = {};
    var duplicate = false;
    nowRows.forEach(function (row) {
      var key = rowKey(row);
      if (seenNew[key]) duplicate = true;
      seenNew[key] = true;
    });
    if (duplicate) return { ok: false, code: 'duplicate-row-identity', error: '阅卷记录存在重复身份，无法确定新行' };
    var first = identityOf(fresh[0]);
    if (!first) return { ok: false, code: 'identity-missing', error: '新增阅卷记录缺少稳定身份' };
    return { ok: true, identity: first };
  }

  /* 尾卷在打开记录前没有全表基线。若当前记录都没有身份，网站快照中必须
   * 恰好只有一行未认领身份，才允许把它绑定到这份新尾卷；已有记录一个也
   * 不能少、不能重复、不能换人。存在多个未认领行时交回可核对的错误，
   * 不按页码/分数/时间猜测。 */
  function bindOnlyUnassignedRow(assigned, rows) {
    if (!Array.isArray(assigned) || !Array.isArray(rows)) return { ok: false, code: 'identity-inventory-invalid', error: '缺少已绑定身份或网站记录，无法绑定尾卷' };
    var nowRows = normalizeRows(rows);
    if (nowRows.length !== rows.length) return { ok: false, code: 'identity-inventory-invalid', error: '网站阅卷记录含缺少稳定身份的条目，无法绑定尾卷' };
    var known = {};
    var nowKeys = {};
    var duplicate = false;
    var i;
    for (i = 0; i < nowRows.length; i++) {
      var key = rowKey(nowRows[i]);
      if (nowKeys[key]) duplicate = true;
      nowKeys[key] = true;
    }
    if (duplicate) return { ok: false, code: 'duplicate-row-identity', error: '网站阅卷记录存在重复身份，拒绝绑定尾卷' };
    for (i = 0; i < assigned.length; i++) {
      var id = identityOf(assigned[i]);
      if (!id) return { ok: false, code: 'identity-unbound', error: '已有答卷的身份不完整，拒绝绑定尾卷' };
      var knownKey = id.id + '\u0000' + id.userCode;
      if (known[knownKey]) return { ok: false, code: 'duplicate-row-identity', error: '本地已有答卷重复绑定同一网站身份，拒绝绑定尾卷' };
      known[knownKey] = true;
      if (!nowKeys[knownKey]) return { ok: false, code: 'baseline-row-missing', error: '已有答卷对应的网站记录在当前名单中缺失，拒绝绑定尾卷' };
    }
    var unassigned = nowRows.filter(function (row) { return !known[rowKey(row)]; });
    if (unassigned.length !== 1) return { ok: false, code: unassigned.length ? 'multiple-unassigned-rows' : 'no-unassigned-row', error: unassigned.length ? '网站有 ' + unassigned.length + ' 条尚未归属的记录，无法唯一绑定这份尾卷' : '网站名单中没有尚未归属的记录，无法绑定这份尾卷' };
    return { ok: true, identity: identityOf(unassigned[0]) };
  }

  /* 回评只允许改动已绑定的那一行；重新全量盘点后核对整个列表。
   * 除了目标学生分数必须等于 targetScore，其余学生的分数和名单都必须原样保留。
   * 即使界面回读确认因翻页/重排而超时，调用方也能据此判断网站最终是否产生了越界副作用。 */
  function verifyReviewOutcome(before, after, bound, targetScore) {
    if (!Array.isArray(before) || !Array.isArray(after)) {
      return { ok: false, code: 'review-inventory-invalid', error: '回评前后的阅卷记录盘点不完整' };
    }
    var expected = identityOf(bound);
    if (!expected) return { ok: false, code: 'identity-unbound', error: '没有已绑定的学生身份，不能确认回评结果' };
    var want = Number(targetScore);
    if (!Number.isFinite(want)) return { ok: false, code: 'review-target-invalid', error: '回评目标分数无效' };
    var oldRows = normalizeRows(before);
    var nowRows = normalizeRows(after);
    if (oldRows.length !== before.length || nowRows.length !== after.length) {
      return { ok: false, code: 'review-inventory-invalid', error: '回评前后盘点含缺少稳定身份或分数的记录' };
    }
    var oldMap = {};
    var nowMap = {};
    var i;
    for (i = 0; i < oldRows.length; i++) {
      var oldKey = rowKey(oldRows[i]);
      if (oldMap[oldKey]) return { ok: false, code: 'duplicate-row-identity', error: '回评前阅卷记录已存在重复身份' };
      oldMap[oldKey] = oldRows[i];
    }
    for (i = 0; i < nowRows.length; i++) {
      var nowKey = rowKey(nowRows[i]);
      if (nowMap[nowKey]) return { ok: false, code: 'duplicate-row-identity', error: '回评后阅卷记录出现重复身份' };
      nowMap[nowKey] = nowRows[i];
    }
    var targetKey = rowKey(expected);
    if (!oldMap[targetKey]) return { ok: false, code: 'identity-not-found', error: '回评前盘点中找不到已绑定身份' };
    var missing = oldRows.filter(function (row) { return !nowMap[rowKey(row)]; });
    if (missing.length) {
      return { ok: false, code: 'review-row-missing', error: '回评后原有阅卷记录消失或被替换（缺少 ' + missing.length + ' 条），请立即核对网站名单' };
    }
    var added = nowRows.filter(function (row) { return !oldMap[rowKey(row)]; });
    if (added.length) {
      return { ok: false, code: 'review-rows-added', error: '回评后网站新增了 ' + added.length + ' 条阅卷记录（原 ' + oldRows.length + ' 条，现 ' + nowRows.length + ' 条），可能产生重复/多余成绩，请立即核对' };
    }
    if (Math.abs(nowMap[targetKey].score - want) >= 0.001) {
      return { ok: false, code: 'review-target-score-mismatch', error: '回评后绑定学生实际分数为 ' + nowMap[targetKey].score + '，目标为 ' + want, score: nowMap[targetKey].score };
    }
    var collateral = [];
    for (i = 0; i < oldRows.length; i++) {
      var row = oldRows[i];
      if (rowKey(row) === targetKey) continue;
      if (Math.abs(nowMap[rowKey(row)].score - row.score) >= 0.001) {
        collateral.push({ userCode: row.userCode, before: row.score, after: nowMap[rowKey(row)].score });
      }
    }
    if (collateral.length) {
      return { ok: false, code: 'review-other-score-changed', error: '回评改动了目标以外的 ' + collateral.length + ' 条学生成绩，请立即核对网站成绩', changed: collateral };
    }
    return { ok: true, row: nowMap[targetKey] };
  }

  return {
    normalizeRow: normalizeRow,
    normalizeRows: normalizeRows,
    identityOf: identityOf,
    rowKey: rowKey,
    verifyBoundRow: verifyBoundRow,
    bindNewRow: bindNewRow,
    bindOnlyUnassignedRow: bindOnlyUnassignedRow,
    verifyReviewOutcome: verifyReviewOutcome
  };
});
