// 回归护栏：正确的回写隔离跨越主进程、渲染层和站点适配器，真实 Electron/智学网
// 无法在纯 Node 单测中启动；这里断言关键顺序与分支，身份不变式另由身份单测验证。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..', '02-旧软件-稳定版');
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
const app = fs.readFileSync(path.join(root, 'src', 'app.js'), 'utf8');
const adapter = fs.readFileSync(path.join(root, 'src', 'site-adapters', 'zhixue.js'), 'utf8');

test('quarantined graded records are excluded from plan and reported in view', () => {
  assert.match(main, /writebackQuarantine\.code === 'review-reread-failed'/);
  assert.match(main, /\(!r\.writebackQuarantine \|\| recoverableLegacyLock\(r\)\)/);
  assert.match(main, /r\.writebackQuarantine && !recoverableLegacyLock\(r\)/);
  assert.match(main, /quarantineCount: quarantined\.length/);
  assert.match(main, /writebackQuarantine: \(s\.records \|\| \[\]\)\.filter\(r => r && r\.writebackQuarantine\)/);
});

test('only a proven legacy re-read false lock self-heals; unknown quarantine stays blocked', () => {
  const guard = main.indexOf("code: 'writeback-quarantined'");
  const skip = main.indexOf('sel.currentScore != null && Math.abs');
  assert.ok(guard > 0 && skip > guard, '入口隔离必须早于旧的同分跳过分支');
  assert.match(main, /held && held\.code === 'review-reread-failed'/);
  assert.match(main, /const proof = fresh && fresh\.ok \? SiteReviewIdentity\.verifyBoundRow\(fresh\.rows, bound\) : null;/);
  assert.match(main, /proof && proof\.ok && proof\.rowNo > 0 && Math\.abs\(Number\(proof\.row\.score\) - score\) < 0\.001/);
  assert.match(main, /delete rec\.writebackQuarantine;[\s\S]{0,160}saveSession\(session\)/);
  assert.match(main, /verifiedBy: 'bound-identity-full-inventory-reconcile'/);
  const start = main.indexOf("if (rec.writebackQuarantine) {");
  const end = main.indexOf('try {', start);
  assert.ok(start > 0, '入口隔离仍在');
  assert.ok(end > start);
  const legacyBlock = main.slice(start, end);
  assert.doesNotMatch(legacyBlock, /submitScoreToSite|reviewSelect|-reviewConfirm/, '清锁只能基于新鲜只读盘点和关闭面板，不能提交或重改');
});

test('rescore submits once, confirms by bound identity, and ordinary failures stay retryable', () => {
  const start = main.indexOf('async function zhixueReviewRescore(');
  const end = main.indexOf('// 智学网「无主旧记录', start);
  assert.ok(start > 0 && end > start);
  const fn = main.slice(start, end);
  const bind = fn.indexOf('SiteReviewIdentity.verifyBoundRow(inv.rows, bound)');
  const submit = fn.indexOf('const submitted = await submitScoreToSite({ score, review: true, identity: bound })');
  const confirm = fn.search(/const confirm = await siteAdapterEval\('reviewConfirm', \{ row, score, identity: bound, timeoutMs: confirmTimeoutMs, expectedQuestionNo:[^}]+\}/);
  const success = fn.indexOf("verifiedBy: 'bound-identity-confirm-readback'");
  assert.ok(bind > 0 && submit > bind && confirm > submit && success > confirm, '顺序：绑定身份→提交→一次稳定回读→成功');
  assert.doesNotMatch(fn, /rec\.writebackQuarantine\s*=/, '普通一次回读失败不能再把整任务锁死');
  assert.doesNotMatch(fn, /return quarantine\(|verifyReviewOutcome|stableMs:\s*2100|closedAgain/, '不再做第二次打开与全表重盘');
  assert.match(fn, /if \(!submitted \|\| !submitted\.ok\) \{[\s\S]{0,420}ok: false, code: 'review-submit-unconfirmed'/);
  assert.match(fn, /if \(confirmProblem\) \{[\s\S]{0,420}ok: false, code: confirmProblem\.code/);
  const same = fn.indexOf('if (sel.currentScore != null && Math.abs(Number(sel.currentScore) - score) < 0.001)');
  const skipped = fn.indexOf('skipped: true', same);
  assert.ok(same > 0 && skipped > same && skipped - same < 1100, '同分只跳过一次打开，不做二次核对');
  assert.match(fn, /if \(rec\.writebackPending\) \{[\s\S]{0,700}verifyBoundRow\(fresh\.rows, bound\)/);
  assert.match(fn, /verifiedBy: 'bound-identity-pending-settled'/);
  assert.match(fn, /rec\.writebackPending = \{ at: new Date\(\)\.toISOString\(\), score, generation: GradingMachine\.generation\(rec\) \};[\s\S]{0,100}saveSession\(session\)/);
  assert.match(fn, /delete rec\.writebackPending;[\s\S]{0,120}saveSession\(session\);\s*return \{ handled: true, ok: true, reviewed: true, verifiedScore: Number\(confirm\.score\)/);
});

test('pending reconciliation reselects the bound row before submit and clears proved no-effect pending', () => {
  const start = main.indexOf('async function zhixueReviewRescore(');
  const end = main.indexOf('// 智学网「无主旧记录', start);
  const fn = main.slice(start, end);
  const pendingStart = fn.indexOf('if (rec.writebackPending) {');
  const pendingEnd = fn.indexOf('rec.writebackPending = { at: new Date().toISOString(), score, generation:', pendingStart);
  assert.ok(pendingStart > 0 && pendingEnd > pendingStart);
  const pendingBlock = fn.slice(pendingStart, pendingEnd);
  const freshCheck = pendingBlock.indexOf('verifyBoundRow(fresh.rows, bound)');
  const row = pendingBlock.indexOf('row = settled.rowNo;', freshCheck);
  const reselect = pendingBlock.indexOf("siteAdapterEval('reviewSelect'", row);
  const stable = pendingBlock.indexOf('reselected.scoreStable !== true', reselect);
  const identity = pendingBlock.indexOf('identity: bound', reselect);
  assert.ok(freshCheck > 0 && row > freshCheck && reselect > row && identity > row && stable > reselect,
    '新鲜盘点结束后必须重新按绑定身份定位并等稳定，不能直接提交');
  assert.match(pendingBlock, /verifiedBy: 'bound-identity-pending-reselected'/);
  const submitFailure = fn.slice(fn.indexOf('if (!submitted || !submitted.ok) {'), fn.indexOf('// 只做一次必要确认'));
  assert.match(submitFailure, /submitted\.effect === 'none' && rec\.writebackPending/);
  assert.match(submitFailure, /delete rec\.writebackPending;[\s\S]{0,60}saveSession\(session\)/);
});

test('renderer quarantines timeout and main quarantined result without ordinary failNote', () => {
  const q = app.indexOf('if (r && !r.ok && (r.quarantined || r.localUncertain))');
  const fail = app.indexOf('} else {\n      st.fail++;');
  assert.ok(q > 0 && fail > q, '隔离分支必须先于普通失败计数与 failNote');
  assert.match(app, /st\.integrityHeld = true;[\s\S]{0,500}break;/);
  assert.match(app, /quarantine: true, quarantineCode: r\.code/);
  assert.match(app, /async function offlineRescoreBatch\(limit\) \{[\s\S]{0,260}writebackQuarantineOf\(currentView\)/);
  assert.match(app, /Number\(plan\.quarantineCount\) > 0/);
  assert.match(app, /if \(st && st\.integrityHeld\)[\s\S]{0,360}return 'integrity-hold'/);
  assert.match(app, /const quarantineAtEntry = writebackQuarantineOf\(currentView\)/);
  assert.match(app, /const quarantineInLoop = writebackQuarantineOf\(currentView\)/);
  assert.match(app, /!writebackQuarantineOf\(currentView\)/);
  assert.match(app, /b\.textContent = `自动回写已锁定/);
  assert.match(app, /const active = c && Array\.isArray\(c\.writebackQuarantine\)[\s\S]{0,180}filter\(q => !\(q && q\.code === 'review-reread-failed'\)\)/);
  assert.ok(app.indexOf("function writebackQuarantineOf(v)") < app.indexOf("const held = writebackQuarantineOf(currentView)"));
});

test('a late timeout receipt cannot re-lock an already proven writeback', () => {
  const start = main.indexOf("ipcMain.handle('session-offline-score'");
  const end = main.indexOf("ipcMain.handle('session-hard-opinion'", start);
  assert.ok(start > 0 && end > start);
  const fn = main.slice(start, end);
  assert.match(fn, /const alreadySettledWriteback = rec\.offlineState === OFFLINE_RESCORED\s+&& !!\(rec\.offlineProof && rec\.offlineProof\.kind === 'writeback'\)/);
  assert.match(fn, /if \(p\.quarantine && !alreadySettledWriteback\) \{/);
  assert.match(fn, /if \(p\.quarantine && !alreadySettledWriteback\) saveSession\(s\);/);
  assert.match(fn, /delete rec\.writebackQuarantine;[\s\S]{0,260}delete rec\.writebackRetry;/);
});

test('stable readback remains identity-bound while waiting for the submitted score', () => {
  assert.match(adapter, /const holdMs = 2000;/);
  assert.match(adapter, /const identityHere = reviewPageHasIdentity\(wantIdentity\)/);
  assert.match(adapter, /if \(!loading && got != null && Math\.abs\(got - want\) < 0\.001\)[\s\S]{0,180}matchedAt/);
  assert.match(adapter, /if \(Date\.now\(\) - matchedAt >= holdMs\) \{[\s\S]{0,500}return \{ ok: true, row: liveRowNo/);
});
