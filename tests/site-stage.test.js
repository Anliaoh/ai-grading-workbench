'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const State = require('../02-旧软件-稳定版/src/grading/state.js');
global.GradingState = State;
const SiteStage = require('../02-旧软件-稳定版/src/site-stage.js');

const CASES = {
  unavailable: null,
  login: { ok: true, loginPage: true },
  'review-overlay': { ok: true, reviewOpen: true, ready: true, hasPaper: true },
  'task-list': { ok: true, taskList: true, ready: false },
  'all-done': { ok: true, taskList: true, allDone: true, ready: false },
  marking: { ok: true, ready: true, hasPaper: true },
  loading: { ok: true, ready: false }
};

test('every report stage is recognised explicitly and never re-derived from legacy booleans', () => {
  for (const name of SiteStage.STAGES) {
    // 故意给矛盾的旧布尔值：只要主进程报了合法 stage，渲染器就必须信 stage。
    assert.equal(SiteStage.stage({ ok: false, loginPage: true, taskList: true, stage: name }), name);
    assert.equal(SiteStage.is({ stage: name }, name), true);
  }
  assert.equal(SiteStage.isStageValid('marking'), true);
  assert.equal(SiteStage.isStageValid('ready'), false);
});

test('missing or unknown stage falls back to the single shared classifier', () => {
  // 旧主进程（没 stage 字段）仍能按同一套规则分类。
  assert.equal(SiteStage.stageOf({ ok: true, reviewOpen: true, ready: true, hasPaper: true }), 'review-overlay');
  assert.equal(SiteStage.stageOf({ ok: true, taskList: true, ready: false }), 'task-list');
  assert.equal(SiteStage.stageOf({ ok: true, taskList: true, allDone: true, ready: false }), 'task-list');
  assert.equal(SiteStage.stageOf({ ok: true, taskList: true, allDone: true, ready: true, hasPaper: false }), 'all-done');
  assert.equal(SiteStage.stageOf({ ok: true, allDone: true, ready: true, hasPaper: false }), 'all-done');
  assert.equal(SiteStage.stageOf({ ok: true, ready: true, hasPaper: false }), 'loading');
  assert.equal(SiteStage.stageOf({ ok: true, ready: true, hasPaper: true }), 'marking');
  assert.equal(SiteStage.stageOf({ ok: true, loginPage: true, taskList: true }), 'login');
  assert.equal(SiteStage.stageOf({ ok: false, loginPage: true }), 'unavailable');
  assert.equal(SiteStage.stageOf({ stage: 'bogus', ok: true, ready: true, hasPaper: true }), 'marking');
  assert.equal(SiteStage.stageOf(null), 'unavailable');
});

test('predicate table per stage', () => {
  const expected = {
    unavailable: { needsLogin: true, isLoggedIn: false, overlay: false, taskList: false, allDone: false, loading: false, marking: false, left: false, entry: false, nav: 'open-site' },
    login: { needsLogin: true, isLoggedIn: false, overlay: false, taskList: false, allDone: false, loading: false, marking: false, left: true, entry: false, nav: 'login-required' },
    'review-overlay': { needsLogin: false, isLoggedIn: true, overlay: true, taskList: false, allDone: false, loading: false, marking: false, left: false, entry: false, nav: 'dismiss-overlay' },
    'task-list': { needsLogin: false, isLoggedIn: true, overlay: false, taskList: true, allDone: false, loading: false, marking: false, left: true, entry: false, nav: 'enter-marking' },
    'all-done': { needsLogin: false, isLoggedIn: true, overlay: false, taskList: false, allDone: true, loading: false, marking: false, left: true, entry: true, nav: 'go-task-list' },
    marking: { needsLogin: false, isLoggedIn: true, overlay: false, taskList: false, allDone: false, loading: false, marking: true, left: false, entry: false, nav: 'ready' },
    loading: { needsLogin: false, isLoggedIn: true, overlay: false, taskList: false, allDone: false, loading: true, marking: false, left: false, entry: true, nav: 'go-task-list' }
  };
  for (const name of SiteStage.STAGES) {
    const st = { stage: name };
    const e = expected[name];
    const label = name + ': ';
    assert.equal(SiteStage.needsLogin(st), e.needsLogin, label + 'needsLogin');
    assert.equal(SiteStage.isLoggedIn(st), e.isLoggedIn, label + 'isLoggedIn');
    assert.equal(SiteStage.inReviewOverlay(st), e.overlay, label + 'overlay');
    assert.equal(SiteStage.inTaskList(st), e.taskList, label + 'taskList');
    assert.equal(SiteStage.isAllDone(st), e.allDone, label + 'allDone');
    assert.equal(SiteStage.isLoading(st), e.loading, label + 'loading');
    assert.equal(SiteStage.isMarking(st), e.marking, label + 'marking');
    assert.equal(SiteStage.leftAnswer(st), e.left, label + 'leftAnswer');
    assert.equal(SiteStage.needsTaskListEntry(st), e.entry, label + 'needsTaskListEntry');
    assert.equal(SiteStage.navigation(st), e.nav, label + 'navigation');
  }
  // “未读状态 / 报错”与“登录页”同为需要登录/重开，但 leftAnswer 只算真正的登录页。
  assert.equal(SiteStage.needsLogin(undefined), true);
  assert.equal(SiteStage.leftAnswer({ ok: false, loginPage: true }), false);
});

test('navigation transitions describe a complete, testable step machine', () => {
  const paths = {
    unavailable: ['open-site', 'login', 'marking'],
    login: ['login-required', 'task-list', 'marking'],
    'review-overlay': ['dismiss-overlay', 'marking'],
    'task-list': ['enter-marking', 'marking'],
    'all-done': ['go-task-list', 'task-list', 'marking'],
    marking: ['ready', 'marking'],
    loading: ['go-task-list', 'task-list', 'marking']
  };
  for (const name of SiteStage.STAGES) {
    const steps = paths[name];
    let action = SiteStage.navigation({ stage: name });
    assert.equal(action, steps[0], name + ' first action');
    for (let i = 1; i < steps.length; i++) {
      const nextStage = steps[i];
      assert.equal(SiteStage.canFollow(action, nextStage), true, `${name}: ${action} → ${nextStage} should be allowed`);
      action = SiteStage.navigation({ stage: nextStage });
    }
  }
  // 动作与落点不匹配时必须被判为不合法（例如还没关浮层就直接点任务列表里的题）。
  assert.equal(SiteStage.canFollow('enter-marking', 'review-overlay'), false);
  assert.equal(SiteStage.canFollow('dismiss-overlay', 'unavailable'), false);
  assert.equal(SiteStage.canFollow('unknown-action', 'marking'), false);
  // 收尾：全部动作的允许落点都在官方阶段集合里。
  for (const action of ['open-site', 'login-required', 'dismiss-overlay', 'enter-marking', 'go-task-list', 'ready']) {
    assert.ok(SiteStage.STAGES.some(s => SiteStage.canFollow(action, s)), action + ' has at least one landing stage');
  }
});
