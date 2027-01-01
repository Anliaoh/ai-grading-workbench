// 统一统计快照：主进程 buildView 的 canonical/snapshot 是显示口径的唯一写源。
// 渲染层只能整包应用主进程下发的字段；只有在旧版主进程没有 canonical 字段时，
// 才允许用 fallbackHard（基于渲染层旧 session）做只读兜底重算，绝不覆盖新主进程的口径。
// 纯函数、零依赖，浏览器挂 window.ViewSnapshot，Node 走 module.exports 做单元测试。
(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.ViewSnapshot = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var FIELDS = [
    'recheckTodo', 'boxRedraw', 'syncPending', 'changedReview', 'changedPending',
    'caseStale', 'pending', 'feedbackPending', 'done', 'todo', 'total', 'hard',
    'avgScore', 'siteDone', 'testMode', 'offlinePassedOnly', 'pendingJudgement'
  ];
  // pendingJudgement/testMode/offlinePassedOnly 需保留布尔或类型语义，单独处理。
  var NUMBER_FIELDS = FIELDS.filter(function (k) { return k !== 'pendingJudgement' && k !== 'testMode' && k !== 'offlinePassedOnly'; });

  function snapshotIsNewer(incoming, current) {
    if (!incoming || typeof incoming !== 'object') return false;
    if (!current) return true;
    if (String(incoming.sessionId || '') !== String(current.sessionId || '')) return true;
    var a = Number(incoming.revision);
    var b = Number(current.revision);
    if (!Number.isFinite(a)) return false;
    return !Number.isFinite(b) || a > b;
  }

  function isStale(st, view) {
    var cur = view && view.snapshot;
    if (st.snapshot) {
      if (cur && !snapshotIsNewer(st.snapshot, cur)) return true;
      return false;
    }
    // 旧主进程只在 payload 上带 revision，没有 snapshot 对象。
    if (st.revision != null && cur && Number(st.revision) < Number(cur.revision)) return true;
    return false;
  }

  // stats: session-stats 的轻量 payload（也可以是同形状的其他统计）。
  // options.fallbackHard(view) 只在 st.canonical 缺失时调用一次。
  // 返回 { applied, reason?, view? }；不修改传入的 view。
  function applyStats(view, st, options) {
    options = options || {};
    if (!st || st.ok !== true) return { applied: false, reason: 'invalid' };
    if (isStale(st, view)) return { applied: false, reason: 'stale' };
    var next = Object.assign({}, view || {});
    var hasField = function (k) { return st[k] !== undefined; };

    for (var i = 0; i < NUMBER_FIELDS.length; i++) {
      var k = NUMBER_FIELDS[i];
      if (hasField(k)) next[k] = st[k];
    }
    if (hasField('testMode')) next.testMode = !!st.testMode;
    if (hasField('offlinePassedOnly')) next.offlinePassedOnly = !!st.offlinePassedOnly;
    if (hasField('pendingJudgement')) next.pendingJudgement = st.pendingJudgement;

    if (st.canonical && typeof st.canonical === 'object') {
      // 新主进程：canonical 整包采用，pendingJudgement/hardTodo 也取主进程同一次统计的值。
      next.canonical = st.canonical;
      next.statusLabel = st.statusLabel;
      if (hasField('hardTodo')) next.hardTodo = st.hardTodo;
      else if (st.canonical.unscoredTeacher != null) next.hardTodo = st.canonical.unscoredTeacher;
      if (hasField('localDone')) next.localDone = st.localDone;
      if (hasField('passed')) next.passed = st.passed;
      if (hasField('speedDone')) next.speedDone = st.speedDone;
      else if (st.canonical.speedDone != null) next.speedDone = st.canonical.speedDone;
      if (st.offline) next.offline = st.offline;
      if (!hasField('pendingJudgement')) {
        next.pendingJudgement = st.canonical.awaitingTeacher != null
          ? Number(st.canonical.awaitingTeacher) || 0
          : Number(next.pendingJudgement) || 0;
      }
      if (st.snapshot) next.snapshot = st.snapshot;
      return { applied: true, view: next };
    }

    // 旧主进程兜底：没有 canonical 才允许从 currentSession 旧记录重算难卷数。
    var realHard;
    if (typeof options.fallbackHard === 'function') {
      realHard = Math.max(0, Number(options.fallbackHard(next)) || 0);
    } else {
      realHard = Math.max(0, Number(hasField('hardTodo') ? st.hardTodo : next.pendingJudgement) || 0);
    }
    next.pendingJudgement = realHard;
    next.hardTodo = realHard;
    if (next.canonical && typeof next.canonical === 'object') {
      var cvHard = Object.assign({}, next.canonical, {
        awaitingTeacher: realHard, unscoredTeacher: realHard, hardTodo: realHard
      });
      cvHard.tailPending = Math.max(0, Number(cvHard.todo || 0) - Number(cvHard.queued || 0)
        - Number(cvHard.awaitingRescore || 0) - realHard);
      next.canonical = cvHard;
    }
    if (st.snapshot) next.snapshot = st.snapshot;
    return { applied: true, view: next };
  }

  return {
    snapshotIsNewer: snapshotIsNewer,
    isStale: isStale,
    applyStats: applyStats
  };
});
