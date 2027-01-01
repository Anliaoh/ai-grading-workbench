(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TaskSelection = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function cleanNo(value) {
    return String(value == null ? '' : value).trim();
  }

  // 单题任务里，表格中老师填写/选择的题号才是本轮明确选择。
  // cfg.selectedTaskNo 可能是网站默认打开的题号，不能反过来覆盖单题表格。
  function canonicalSelectedTaskNo(config) {
    const c = config || {};
    const rows = Array.isArray(c.assignment) ? c.assignment : [];
    if (rows.length === 1) {
      const only = cleanNo(rows[0] && rows[0].no);
      if (only && only !== '总分') return only;
    }
    return cleanNo(c.selectedTaskNo);
  }

  function normalizeConfig(config) {
    const c = { ...(config || {}) };
    const rows = Array.isArray(c.assignment) ? c.assignment : [];
    const only = rows.length === 1 ? cleanNo(rows[0] && rows[0].no) : '';
    if (only && only !== '总分') c.selectedTaskNo = only;
    return c;
  }

  // 自动登录/受控窗口恢复可能只读到智学网默认题。只要当前任务已有明确的单题选择，
  // 页面默认题不得覆盖它；开始批改时再按 selectedTaskNo 切回老师选的题。
  function shouldPreserveChosenQuestion(config, foundItems) {
    const wanted = canonicalSelectedTaskNo(config);
    if (!wanted) return false;
    const items = Array.isArray(foundItems) ? foundItems : [];
    const first = items.find(x => cleanNo(x && x.no) && cleanNo(x.no) !== '总分');
    const siteNo = cleanNo(first && first.no);
    return !!siteNo && siteNo !== wanted;
  }

  function adapterStatusIsAuthoritative(status) {
    if (!status || status.ok === false || status.loginPage) return false;
    const total = Number(status.totalPapers || 0);
    if (!(total > 0)) return false;
    return !!(status.taskList || status.ready || status.hasPaper || status.hasEditor);
  }

  return { cleanNo, canonicalSelectedTaskNo, normalizeConfig, shouldPreserveChosenQuestion, adapterStatusIsAuthoritative };
});
