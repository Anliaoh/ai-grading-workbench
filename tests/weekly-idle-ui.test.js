'use strict';
// 尾卷/历史页不空转：尾卷留在同一核对页切换、历史页按需刷新、后台不扫不可见历史。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..', '02-旧软件-稳定版');
const app = fs.readFileSync(path.join(root, 'src', 'app.js'), 'utf8');
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');

test('历史页按需刷新：refreshSession 不再为不可见历史页扫描全部会话', () => {
  const body = app.slice(app.indexOf('async function refreshSession() {'), app.indexOf('// 轻量刷新：只回数字'));
  assert.match(body, /const recordsVisible = \$\('view-records'\) && \$\('view-records'\)\.classList\.contains\('active'\);/);
  assert.match(body, /if \(recordsVisible\) await renderSessionList\(\);/);
  assert.doesNotMatch(body, /^\s*await renderSessionList\(\);/m);
  const go = app.slice(app.indexOf('const goHistory = () => {'), app.indexOf("if ($('btnHistory'))"));
  assert.match(go, /switchView\('records'\)/);
  assert.match(go, /renderSessionList\(\)\.catch/);
});

test('历史卡片摘要按 mtime/size 缓存，未变的旧会话不重复解析', () => {
  const body = main.slice(main.indexOf("ipcMain.handle('session-list'"), main.indexOf('// 从历史记录里换一个会话来看'));
  assert.match(body, /SESSION_LIST_CACHE\.get\(fn\)/);
  assert.match(body, /const stamp = String\(st\.mtimeMs\) \+ ':' \+ String\(st\.size\)/);
  assert.match(body, /if \(cached && cached\.stamp === stamp\)/);
  assert.match(body, /SESSION_LIST_CACHE\.set\(fn, entry\)/);
});

test('后台节拍器：周测父任务不再空转主离线收分/rubric，rubric 仍由周测入口验收', () => {
  const rubric = main.slice(main.indexOf('function startRubricAiDaemon()'), main.indexOf('function offlinePartDir('));
  assert.ok(rubric.includes('weeklyRubricSync(s)'));
  assert.match(rubric, /周测父任务是五道子题的汇总器/);
  assert.match(rubric, /if \(s && s\.config && s\.config\.weekly && s\.config\.weekly\.enabled === true && !WeeklyMode\.weeklyParentOf\(s\)\) return;\s*\n\s*if \(!s \|\| s\.archived/);
  const aliveStart = main.indexOf('function startSessionAliveDaemon()');
  const alive = main.slice(aliveStart, aliveStart + 2600);
  assert.match(alive, /周测父任务只负责汇总五道子题/);
  assert.ok(alive.indexOf('!WeeklyMode.weeklyParentOf(s)) return;') < alive.indexOf('const now = Date.now();'));
});

test('尾卷需要老师判分：统一核对页隐藏「没问题」，只保留教师分入口', () => {
  const body = app.slice(app.indexOf('function renderReviewItem() {'), app.indexOf('function bindBusy('));
  assert.match(body, /const tailTeacherOnly = !!\(weeklyReviewModeNow\(\) && \(weeklyPendingTail \|\| isTailDirect\)\);/);
  assert.match(body, /tailTeacherOnly\s*\?\s*\(done \? '已提交教师分 '/);
  assert.match(body, /: '需要老师判分'\)/);
  assert.match(body, /\$\('reviewOk'\)\.hidden = tailTeacherOnly;/);
  assert.match(body, /\$\('reviewOk'\)\.disabled = tailLocked \|\| hard \|\| tailTeacherOnly;/);
  assert.match(body, /需要老师判分：对照评分标准看原卷/);
  assert.doesNotMatch(body, /const tailTeacherOnly[^;]*reviewOk[^;]*false/);
});

test('尾卷提交后原地读取下一份：不先关闭核对页，不闪回工作台', () => {
  const decide = app.slice(app.indexOf('async function weeklyReviewDecide('), app.indexOf('function showWeeklyTailSwitching()'));
  const tail = decide.slice(0, decide.indexOf('const ok = await applyDecision('));
  assert.match(tail, /showWeeklyTailSwitching\(\);/);
  assert.match(tail, /weeklyTailFetchNext\(\{ afterSubmit: true, planFresh: true \}\)/);
  assert.doesNotMatch(tail, /closeReview\(\)/);
  assert.doesNotMatch(tail, /await refreshWeeklyReview\(key\)/);
  const fetch = app.slice(app.indexOf('async function weeklyTailFetchNext('), app.indexOf('async function weeklySiteAutoTick()'));
  assert.match(fetch, /const stayInline = weeklyReviewModeNow\(\);/);
  assert.match(fetch, /if \(stayInline && weeklyReviewModeNow\(\)\) \{\s*const ok = await refreshWeeklyReview\('', \{ skipParentPlan: true \}\);\s*if \(ok && weeklyReviewModeNow\(\) && reviewItems\.length\) \{\s*renderReviewItem\(\);\s*focusWeeklyRubricForCurrent\(\);/);
  assert.match(app, /function showWeeklyTailSwitching\(\)/);
  assert.match(app, /正在切换到下一份尾卷，请稍候…/);
});

test('周测启动成功立即切回工作台：不在四步向导里假装没开始', () => {
  const body = app.slice(app.indexOf('async function workspaceStartWeekly('), app.indexOf('function setupAnnotationDrawing()'));
  const switched = body.indexOf("switchView('dashboard')");
  assert.ok(switched > body.indexOf('currentSession = parent.session; currentView = parent.view;'));
  assert.ok(body.indexOf("switchView('dashboard')") < body.indexOf('await window.api.weeklyBgStart'), '应先切到工作台，再启动后台采集并展示进度');
});
