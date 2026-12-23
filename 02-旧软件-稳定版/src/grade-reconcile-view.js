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

  // 只整理展示数据。这里不按分数/行号猜测归属，也不提供任何写入或解锁动作。
  // 本地记录没有学号/姓名时，界面必须保留这个事实；网站盘点失败时不能显示成空记录。
  function build(input) {
    const source = input || {};
    const issue = source.issue || {};
    const localRecords = Array.isArray(source.localRecords) ? source.localRecords : [];
    const inventory = source.inventory || {};
    const inventoryOk = inventory.ok === true;
    const inventoryRows = inventoryOk && Array.isArray(inventory.rows) ? inventory.rows : [];
    const local = localRecords.filter(r => r && typeof r === 'object').map((r, index) => ({
      order: index + 1,
      no: shortId(r.no),
      score: scoreLabel(r.offlineScore !== undefined && r.offlineScore !== null && r.offlineScore !== ''
        ? r.offlineScore : r.score),
      state: stateLabel(r)
    }));
    const site = inventoryRows.filter(r => r && typeof r === 'object').map(r => ({
      rowNo: Number.isFinite(Number(r.rowNo)) && Number(r.rowNo) > 0 ? Math.floor(Number(r.rowNo)) : '—',
      userCode: text(r.userCode) || '—',
      score: scoreLabel(r.totalScore !== undefined ? r.totalScore : r.score),
      id: shortId(r.id)
    })).sort((a, b) => {
      if (typeof a.rowNo !== 'number') return typeof b.rowNo === 'number' ? 1 : 0;
      if (typeof b.rowNo !== 'number') return -1;
      return a.rowNo - b.rowNo;
    });
    const inventoryTotal = inventoryOk && Number.isFinite(Number(inventory.totalCount))
      ? Math.floor(Number(inventory.totalCount)) : 0;
    const summary = text(issue.message) || (inventoryOk
      ? '本机有 ' + local.length + ' 条记录，网站上读到 ' + site.length + ' 条阅卷记录。这里只并排展示两本账，不自动判断归属，也不会改分。'
      : '本机有 ' + local.length + ' 条记录。网站阅卷记录尚未读到，暂时不能核对，请先确认网站已登录并停留在本次阅卷任务；这里只读展示，不会改分。');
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
      localHasIdentity: localRecords.some(r => r && r.siteIdentity && (r.siteIdentity.id || r.siteIdentity.userCode))
    };
  }

  return { build, scoreLabel, shortId };
});
