// 站点页面阶段的唯一读法：主进程 site-read-status 给出 stage，渲染器只按 stage 分支。
// 旧主进程（滚动更新时可能还跑着旧代码）没有 stage 字段时，回退到 GradingState.classifySiteStatus 的同一套规则。
// 渲染器不得再自行拼 st.ok / st.ready / st.taskList / st.reviewOpen 等布尔值来猜页面在哪一步。
(function (root, factory) {
  var api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.SiteStage = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  // 与 GradingState.classifySiteStatus 的返回值一一对应（顺序即文档）。
  var STAGES = ['unavailable', 'login', 'review-overlay', 'task-list', 'all-done', 'marking', 'loading'];

  function legacyClassify(st) {
    if (!st || !st.ok) return 'unavailable';
    if (st.loginPage) return 'login';
    if (st.reviewOpen) return 'review-overlay';
    if (st.taskList && !st.ready) return 'task-list';
    if (st.allDone) return 'all-done';
    if (st.ready && st.hasPaper) return 'marking';
    return 'loading';
  }

  function classify(st) {
    if (!st) return 'unavailable';
    if (STAGES.indexOf(st.stage) >= 0) return st.stage;
    if (root && root.GradingState && typeof root.GradingState.classifySiteStatus === 'function') {
      return root.GradingState.classifySiteStatus(st);
    }
    return legacyClassify(st);
  }

  function stageOf(st) { return classify(st); }
  function is(st, name) { return classify(st) === name; }
  function isStageValid(name) { return STAGES.indexOf(name) >= 0; }

  // “页面不在可用阅卷态”的两种：进程读不到状态 / 停在登录页。
  function needsLogin(st) {
    var s = classify(st);
    return s === 'unavailable' || s === 'login';
  }
  // 已经登录（页面可读）。这是旧代码 `st && st.ok && !st.loginPage` 的阶段版。
  function isLoggedIn(st) { return !needsLogin(st); }

  function inReviewOverlay(st) { return is(st, 'review-overlay'); }
  function inTaskList(st) { return is(st, 'task-list'); }
  function isAllDone(st) { return is(st, 'all-done'); }
  function isLoading(st) { return is(st, 'loading'); }
  function isMarking(st) { return is(st, 'marking'); }

  // 旧“已经离开了答题卡页”：任务列表 / 登录页 / 批改完成页。
  function leftAnswer(st) {
    var s = classify(st);
    return s === 'task-list' || s === 'login' || s === 'all-done';
  }

  // 登录后要回到任务列表重新点任务的两种页面（旧的 `!st.taskList && !st.ready`）。
  // review-overlay 不算：它要先关浮层，等阶段自己变成 task-list/marking，不能直接点任务列表。
  function needsTaskListEntry(st) {
    var s = classify(st);
    return s === 'loading' || s === 'all-done';
  }

  // 切题流程的显式路由：每个阶段唯一对应一个下一步动作，禁止各调用点再自行拼条件。
  function navigation(st) {
    var s = classify(st);
    if (s === 'unavailable') return 'open-site';
    if (s === 'login') return 'login-required';
    if (s === 'review-overlay') return 'dismiss-overlay';
    if (s === 'task-list') return 'enter-marking';
    if (s === 'marking') return 'ready';
    // loading / all-done：回任务列表重新点当前任务。
    return 'go-task-list';
  }

  // 每一步动作之后页面应该落到的阶段（用于日志、断言与测试；实际仍以 siteReadStatus 的 stage 为准）。
  var AFTER = {
    'open-site': ['login', 'task-list', 'marking', 'loading', 'review-overlay', 'all-done'],
    'login-required': ['task-list', 'marking', 'review-overlay', 'loading', 'all-done'],
    'dismiss-overlay': ['task-list', 'marking', 'all-done', 'loading'],
    'enter-marking': ['marking', 'loading', 'all-done', 'task-list'],
    'go-task-list': ['task-list', 'all-done', 'loading'],
    'ready': ['marking']
  };
  function canFollow(action, nextStage) {
    var allowed = AFTER[action];
    return !!allowed && allowed.indexOf(nextStage) >= 0;
  }

  return {
    STAGES: STAGES.slice(),
    stage: classify,
    stageOf: stageOf,
    classify: classify,
    is: is,
    isStageValid: isStageValid,
    needsLogin: needsLogin,
    isLoggedIn: isLoggedIn,
    inReviewOverlay: inReviewOverlay,
    inTaskList: inTaskList,
    isAllDone: isAllDone,
    isLoading: isLoading,
    isMarking: isMarking,
    leftAnswer: leftAnswer,
    needsTaskListEntry: needsTaskListEntry,
    navigation: navigation,
    canFollow: canFollow
  };
});
