'use strict';
/* 智学网收集期只读过卷数量：提交前记下已阅数，提交后以阅卷页的已阅数增加为准。
 * 名单只在收齐后读取一次；按网站固定顺序（新提交在上）把尚无身份的原卷一次性对应到学生。
 * 这里不猜身份：已有绑定的行必须仍存在；未绑定行数与待绑定原卷数不等、出现非零分或重复身份就整体拒绝。
 */
(function (root) {
  const identityOf = (v) => {
    if (!v || typeof v !== 'object') return null;
    const id = String(v.id || '').trim();
    const userCode = String(v.userCode || '').trim();
    return id && userCode ? { id, userCode } : null;
  };

  function classifyReadCount(baseline, after) {
    const before = Number(baseline);
    const now = Number(after);
    if (!Number.isInteger(before) || before < 0 || !Number.isInteger(now) || now < 0) {
      return { ok: false, code: 'invalid-count', error: '网站已阅数无效' };
    }
    if (now < before) return { ok: false, code: 'read-count-regressed', error: `网站已阅数从 ${before} 变成 ${now}，请核对是否切换了任务或筛选` };
    if (now === before) return { ok: true, accepted: false };
    if (now > before + 1) return { ok: false, code: 'read-count-jumped', error: `网站已阅数从 ${before} 变成 ${now}，不是本次提交增加 1 份，请核对网站` };
    return { ok: true, accepted: true, readCount: now };
  }

  // 取原卷的同时，网站页面快照里已经带有当时的已阅量。只接受“同一份当前卷、页面可操作、
  // 0<=已阅数<=任务量”的完整快照；任何一项缺失都不拿它当基线，退回原有的稳定读取。
  // 这里只消除重复读取；提交后仍必须由 classifyReadCount 独立确认真正的 +1。
  function baselineFromCapture(meta, expectedNo) {
    const no = String(expectedNo || '').trim();
    if (!meta || typeof meta !== 'object' || meta.ok !== true || meta.ready !== true || !no) {
      return { ok: false, reason: 'capture-not-ready' };
    }
    if (String(meta.no || '').trim() !== no) return { ok: false, reason: 'capture-paper-changed' };
    const read = Number(meta.readCount);
    const total = Number(meta.totalPapers);
    if (!Number.isInteger(read) || read < 0 || !Number.isInteger(total) || total <= 0 || read > total) {
      return { ok: false, reason: 'capture-count-invalid' };
    }
    return { ok: true, readCount: read, totalPapers: total };
  }

  // 重启/断点恢复前先核对整条收集流水。只允许“前面都是已确认的卷，末尾最多一份待确认”。
  // 旧版 blocked/未知收据必须交回人工核对，绝不因为新流程不认识这个状态就把它删掉重交。
  function validateCollectionProgress(records) {
    if (!Array.isArray(records)) return { ok: false, code: 'invalid-input', error: '原卷收集记录格式不对' };
    const last = records.length - 1;
    for (let i = 0; i < records.length; i++) {
      const rec = records[i];
      if (!rec || !String(rec.no || '').trim()) return { ok: false, code: 'invalid-local-record', index: i, error: `第 ${i + 1} 份原卷缺少记录号` };
      const receipt = rec.collectReceipt;
      const phase = receipt && String(receipt.phase || '');
      if (receipt && !['prepared', 'accepted', 'done'].includes(phase)) {
        return { ok: false, code: 'legacy-receipt-blocked', index: i, error: `原卷 ${rec.no} 留有旧版“${phase || '未知'}”收据，必须先核对网站结果` };
      }
      const bound = !!(rec.siteIdentity && identityOf(rec.siteIdentity));
      const confirmed = rec.siteSubmitted === true && rec.siteSubmitState === 'submitted';
      if (rec.siteIdentity && !bound) return { ok: false, code: 'bound-identity-invalid', index: i, error: `原卷 ${rec.no} 已有的学生身份不完整` };
      if (bound) {
        if (!confirmed) return { ok: false, code: 'bound-not-submitted', index: i, error: `原卷 ${rec.no} 已有身份但不是已确认的提交` };
        if (phase === 'prepared') return { ok: false, code: 'legacy-receipt-inconsistent', index: i, error: `原卷 ${rec.no} 已有身份却仍是未确认的旧收据` };
        continue;
      }
      const count = rec.collectCount;
      if (count && count.confirmedAt && confirmed) {
        const baseline = Number(count.baseline);
        const seen = Number(count.readCount);
        if (!Number.isInteger(baseline) || baseline < 0 || seen !== baseline + 1) return { ok: false, code: 'count-proof-invalid', index: i, error: `原卷 ${rec.no} 的已阅数确认记录不一致` };
        continue; // 已确认但还没做收齐后的批量绑定。
      }
      if (i !== last) return { ok: false, code: 'earlier-unconfirmed', index: i, error: `前面第 ${i + 1} 份原卷还没有确认提交成功，不能跳过它继续收下一份` };
      if (count && rec.siteSubmitState === 'collecting' && !rec.siteSubmitted) {
        const baseline = Number(count.baseline);
        if (!Number.isInteger(baseline) || baseline < 0) return { ok: false, code: 'baseline-invalid', index: i, error: `原卷 ${rec.no} 的交卷前已阅数无效` };
        continue;
      }
      if (receipt && phase === 'prepared' && rec.siteSubmitState === 'prepared' && !rec.siteSubmitted) {
        const baseline = Number(receipt.beforeReadCount);
        if (!Number.isInteger(baseline) || baseline < 0) return { ok: false, code: 'baseline-invalid', index: i, error: `原卷 ${rec.no} 的旧版交卷前已阅数无效` };
        continue;
      }
      // 新流程只在本进程写完原卷、尚未保存基线前可能留下这一种空记录（显式标记 collectByCount）。
      // 它还没有点过 0 分，重启后可以安全地重新读取当前已阅数再开始；不带标记的旧 unknown 不得这样重试。
      if (!receipt && !count && rec.collectByCount === true && rec.siteSubmitState === 'unknown' && rec.siteSubmitted !== true
          && rec.offlineState === 'wait' && !rec.offlineProof) {
        continue;
      }
      return { ok: false, code: 'last-state-unknown', index: i, error: `原卷 ${rec.no} 处于未提交/失败等无法确认的状态，不能自动重交` };
    }
    return { ok: true };
  }

  function planBatchBind(records, rows) {
    if (!Array.isArray(records) || !Array.isArray(rows)) return { ok: false, code: 'invalid-input', error: '名单或原卷记录格式不对' };
    const seenIds = new Set();
    const seenCodes = new Set();
    for (const row of rows) {
      const who = identityOf(row);
      const score = Number(row && (row.totalScore != null ? row.totalScore : row.score));
      const rowNo = Number(row && row.rowNo);
      if (!who || !Number.isFinite(score) || !Number.isFinite(rowNo) || rowNo <= 0) return { ok: false, code: 'invalid-row', error: '网站名单中有缺少身份、分数或行号的记录' };
      if (seenIds.has(who.id) || seenCodes.has(who.userCode)) return { ok: false, code: 'duplicate-site-identity', error: '网站名单中出现重复的阅卷记录身份' };
      seenIds.add(who.id); seenCodes.add(who.userCode);
    }
    const rowById = new Map(rows.map(row => [String(row.id), row]));
    const claimedIds = new Set();
    const unbound = [];
    const seenLocalNos = new Set();
    for (const rec of records) {
      if (!rec || !String(rec.no || '').trim()) return { ok: false, code: 'invalid-local-record', error: '本地原卷缺少记录号' };
      const no = String(rec.no);
      if (seenLocalNos.has(no)) return { ok: false, code: 'duplicate-local-no', error: '本地存在重复的原卷记录号' };
      seenLocalNos.add(no);
      const bound = rec.siteIdentity ? identityOf(rec.siteIdentity) : null;
      if (rec.siteIdentity && !bound) return { ok: false, code: 'bound-identity-invalid', error: '本地原卷的已有绑定缺少有效身份' };
      if (!bound) {
        if (!rec.siteSubmitted || rec.siteSubmitState !== 'submitted') return { ok: false, code: 'local-not-confirmed', error: `原卷 ${no} 还未确认按已阅数提交成功` };
        unbound.push(rec);
        continue;
      }
      const row = rowById.get(bound.id);
      if (!row || String(row.userCode) !== bound.userCode) return { ok: false, code: 'bound-row-missing', error: `本地原卷 ${no} 原来绑定的网站学生已不在名单中` };
      if (claimedIds.has(bound.id)) return { ok: false, code: 'duplicate-local-binding', error: '两个本地原卷绑定到了同一名网站学生' };
      claimedIds.add(bound.id);
    }
    const unknownRows = rows.filter(row => !claimedIds.has(String(row.id)));
    if (unknownRows.length !== unbound.length) {
      return { ok: false, code: 'count-mismatch', error: `收齐后网站有 ${unknownRows.length} 条新记录，本地有 ${unbound.length} 份待核对原卷，数量不一致，未自动绑定` };
    }
    if (!unbound.length) return { ok: true, assignments: [], done: true };
    // 网站新提交的卷排在上面。本地按收卷先后排列，因此最早收集的未绑定原卷对应行号最大的那一条。
    unknownRows.sort((a, b) => Number(b.rowNo) - Number(a.rowNo));
    const assignments = unbound.map((rec, i) => {
      const row = unknownRows[i];
      if (Number(row.totalScore != null ? row.totalScore : row.score) !== 0) return null;
      return { no: String(rec.no), userCode: String(row.userCode), rowNo: Number(row.rowNo), identity: { id: String(row.id), userCode: String(row.userCode) } };
    });
    if (assignments.some(x => !x)) return { ok: false, code: 'unexpected-score', error: '新收集的网站记录中出现了非零分，已停止自动绑定，请先核对' };
    return { ok: true, assignments, done: false };
  }

  const api = { classifyReadCount, baselineFromCapture, validateCollectionProgress, planBatchBind };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.CollectCount = api;
})(typeof window !== 'undefined' ? window : globalThis);
