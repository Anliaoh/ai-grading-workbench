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
    var score = raw.totalScore != null ? Number(raw.totalScore) : NaN;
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

  return {
    normalizeRow: normalizeRow,
    normalizeRows: normalizeRows,
    identityOf: identityOf,
    rowKey: rowKey,
    verifyBoundRow: verifyBoundRow,
    bindNewRow: bindNewRow
  };
});
