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
  assert.match(main, /!r\.writebackQuarantine\)/);
  assert.match(main, /quarantineCount: quarantined\.length/);
  assert.match(main, /writebackQuarantine: \(s\.records \|\| \[\]\)\.filter\(r => r && r\.writebackQuarantine\)/);
});

test('post-submit unknown outcomes persist quarantine and cannot be retried as graded', () => {
  const guard = main.indexOf("code: 'writeback-quarantined'");
  const skip = main.indexOf('sel.currentScore != null && Math.abs');
  assert.ok(guard > 0 && skip > guard, '入口隔离必须早于旧的同分跳过分支');
  assert.match(main, /rec\.writebackQuarantine = entry;[\s\S]{0,160}saveSession\(session\)/);
  const start = main.indexOf('postSubmitStarted = true');
  const submit = main.indexOf('const submitted = await submitScoreToSite({ score, review: true, identity: bound })');
  assert.ok(start > 0 && submit > start, '提交调用开始前即进入不可自动重试阶段');
  for (const code of ['review-submit-unconfirmed', 'review-close-failed', 'review-inventory-failed',
    'review-row-location-missing', 'review-reread-failed', 'review-reread-mismatch',
    'review-close-after-reread-failed', 'review-post-submit-exception']) {
    assert.match(main, new RegExp(code.replaceAll('-', '\\-')), code + ' 必须走隔离处理');
  }
  assert.match(main, /const outcome = SiteReviewIdentity\.verifyReviewOutcome[\s\S]{0,620}return quarantine\(outcome\.code/);
  assert.match(main, /if \(postSubmitStarted\) return quarantine\('review-post-submit-exception'/);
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
});

test('final reread requires explicit stable window independent of commit confirmation', () => {
  assert.match(main, /stableMs: 2100/);
  assert.match(adapter, /const requestedStableMs = Number\(arg && arg\.stableMs\)/);
  assert.match(adapter, /Math\.ceil\(stableTargetMs \/ 70\)/);
  assert.match(adapter, /const readyForFinal = valueMatches && identityMatches && !reviewLoading\(\)/);
  assert.ok(adapter.indexOf('requestedStableMs') < adapter.indexOf('scoreReadyStreak++'));
});
