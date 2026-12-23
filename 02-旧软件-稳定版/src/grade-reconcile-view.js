(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.GradeReconcileView = api;
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict';

  function text(value) {
    return value === null || value === undefined ? '' : String(value).trim();
  }

  function scoreLabel(value) {
    if (value === null || value === undefined || value === '') return '—';
    const n = Number(value);
    if (!Number.isFinite(n)) return '—';
    return String(Math.round(n * 100) / 100);
  }

  function shortId(value) {
    const id = text(value);
    if (!id) return '—';
    return id.length > 12 ? id.slice(0, 8) + '…' : id;
  }

  function stateLabel(record) {
    const raw = text(record.siteSubmitState || record.offlineState);
    const labels = {
      submitted: '已回写', rescored: '已回写', graded: '待回写', sent: '已发送',
      undecided: '待定分', 'hard-review': '难卷', wait: '未发送', pending: '待处理'
    };
    return labels[raw] || raw || '—';
  }

  function identityKey(raw) {
    if (!raw || typeof raw !== 'object') return '';
    const source = raw.identity && typeof raw.identity === 'object' ? raw.identity : raw;
    const id = text(source.id);
    const userCode = text(source.userCode);
    return id && userCode ? id + '\u0000' + userCode : '';
  }

  // 只整理展示数据并标明归属。归属只认稳定身份（记录 id + 考生编号）：
  // 本机绑定属于 AI 记录；没有本机绑定的行才可请老师看原卷给分。绝不按分数/行号猜归属。
  // 本地记录没有学号/姓名时，界面必须保留这个事实；网站盘点失败时不能显示成空记录。
  function build(input) {
    const source = input || {};
    const issue = source.issue || {};
    const localRecords = (Array.isArray(source.localRecords) ? source.localRecords : []).filter(r => r && typeof r === 'object');
    const inventory = source.inventory || {};
    const inventoryOk = inventory.ok === true;
    const inventoryRows = inventoryOk && Array.isArray(inventory.rows) ? inventory.rows : [];
    const localKeys = new Set(localRecords.map(r => identityKey(r.siteIdentity)).filter(Boolean));
    const manualByKey = {};
    const manualRecords = (Array.isArray(source.manualRecords) ? source.manualRecords : []).filter(r => r && typeof r === 'object');
    for (const m of manualRecords) {
      const key = identityKey(m);
      if (!key) continue;
      const status = text(m.status);
      if (status === 'verified' || status === 'submitting' || status === 'uncertain') {
        manualByKey[key] = { status, score: scoreLabel(m.score), reviewedAt: text(m.verifiedAt || m.reviewedAt || m.at) };
      }
    }
    const local = localRecords.map((r, index) => ({
      order: index + 1,
      no: shortId(r.no),
      score: scoreLabel(r.offlineScore !== undefined && r.offlineScore !== null && r.offlineScore !== ''
        ? r.offlineScore : r.score),
      state: stateLabel(r)
    }));
    const site = inventoryRows.filter(r => r && typeof r === 'object').map(r => {
      const fullId = text(r.id);
      const fullUserCode = text(r.userCode);
      const key = identityKey({ id: fullId, userCode: fullUserCode });
      const manual = key ? manualByKey[key] || null : null;
      let ownership = 'unattributed';
      let ownerLabel = '无本机归属';
      let action = key ? 'manual-grade' : 'none';
      if (!key) { ownership = 'invalid'; ownerLabel = '身份不完整'; action = 'none'; }
      else if (localKeys.has(key)) { ownership = 'local'; ownerLabel = '本机已绑定'; action = 'none'; }
      else if (manual && manual.status === 'verified') { ownership = 'manual-verified'; ownerLabel = '老师已核'; action = 'manual-correct'; }
      else if (manual) { ownership = 'manual-locked'; ownerLabel = '结果待确认·已锁定'; action = 'manual-view-locked'; }
      return {
        rowNo: Number.isFinite(Number(r.rowNo)) && Number(r.rowNo) > 0 ? Math.floor(Number(r.rowNo)) : '—',
        userCode: fullUserCode || '—',
        score: scoreLabel(r.totalScore !== undefined ? r.totalScore : r.score),
        id: shortId(fullId),
        fullId, identity: key ? { id: fullId, userCode: fullUserCode } : null,
        ownership, ownerLabel, action,
        manualScore: manual ? manual.score : '', manualStatus: manual ? manual.status : ''
      };
    }).sort((a, b) => {
      if (typeof a.rowNo !== 'number') return typeof b.rowNo === 'number' ? 1 : 0;
      if (typeof b.rowNo !== 'number') return -1;
      return a.rowNo - b.rowNo;
    });
    const inventoryTotal = inventoryOk && Number.isFinite(Number(inventory.totalCount))
      ? Math.floor(Number(inventory.totalCount)) : 0;
    const summary = text(issue.message) || (inventoryOk
      ? '本机有 ' + local.length + ' 条记录，网站上读到 ' + site.length + ' 条阅卷记录。这里不自动判断归属；没有本机归属的记录可点「看原卷给分」，由老师看过原卷后逐条给分。'
      : '本机有 ' + local.length + ' 条记录。网站阅卷记录尚未读到，暂时不能核对，请先确认网站已登录并停留在本次阅卷任务；这里只读展示，不会改分。');
    const countOwnership = kind => site.filter(r => r.ownership === kind).length;
    return {
      inventoryOk,
      inventoryError: inventoryOk ? '' : (text(inventory.error) || text(source.inventoryError) || '网站阅卷记录读取失败'),
      summary,
      local,
      site,
      localCount: local.length,
      siteCount: site.length,
      inventoryTotal,
      unattributedSite: Math.max(0, Math.floor(Number(issue.unattributedSite) || 0)),
      siteRemaining: Math.max(0, Math.floor(Number(issue.siteRemaining) || 0)),
      expectedTailPending: Math.max(0, Math.floor(Number(issue.expectedTailPending) || 0)),
      localHasIdentity: localRecords.some(r => r && r.siteIdentity && (r.siteIdentity.id || r.siteIdentity.userCode)),
      localBoundCount: countOwnership('local'),
      manualVerifiedCount: countOwnership('manual-verified'),
      manualLockedCount: countOwnership('manual-locked'),
      unownedCount: countOwnership('unattributed'),
      manualReviewEnabled: inventoryOk && site.some(r => r.action === 'manual-grade' || r.action === 'manual-correct' || r.action === 'manual-view-locked')
    };
  }

  return { build, scoreLabel, shortId };
});
