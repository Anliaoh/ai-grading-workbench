'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..', '02-旧软件-稳定版');
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
const app = fs.readFileSync(path.join(root, 'src', 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'src', 'index.html'), 'utf8');

test('可选悬浮按钮缺失时不会中断主按钮绑定', () => {
  assert.match(app, /if \(\$\('btnWakeWb'\)\) \$\('btnWakeWb'\)\.onclick = wakeWb;/);
  assert.match(app, /\$\('btnStart'\)\.onclick = mainAction;/);
  // 所有无条件绑定 onclick/onchange 的元素必须是页面真实存在的，避免再次提前抛错。
  for (const m of app.matchAll(/^\s*\$\('([^']+)'\)\.(?:onclick|onchange)\s*=/gm)) {
    assert.ok(html.includes(`id="${m[1]}"`), `无条件绑定的 #${m[1]} 不存在`);
  }
});

test('抽检待核数、入口列表与核对进度使用同一份记录口径', () => {
  const start = main.indexOf('const auditSampledCount');
  const end = main.indexOf('// 老师没给过分的卷', start);
  assert.ok(start > 0 && end > start);
  const pending = main.slice(start, end);
  assert.match(pending, /const auditPendingNos = s\.archived \? \[\] : \(s\.records \|\| \[\]\)\.filter/);
  assert.match(pending, /r\.auditSampled/);
  assert.match(pending, /!r\.allReviewed && !r\.reviewedAt && r\.no/);
  assert.match(pending, /const pendingAudit = auditPendingNos\.length;/);
  assert.match(main, /const auditTotal = s\.archived \? 0 : auditSampledCount;/);
  assert.match(main, /const auditResolved = s\.archived \? 0 : Math\.max\(0, auditTotal - pendingAudit\);/);
  assert.match(main, /auditPool: s\.archived \? \[\] : auditPendingNos/);
  assert.doesNotMatch(main, /s\.gate\.items\.filter\(no => !s\.gate\.resolved\.includes\(no\)\)\.length/);
});

test('抽检说明同时给出抽中总数、已核数和剩余数', () => {
  assert.match(app, /const auditTotalShown = Math\.max\(0, Number\(v\.auditSampled/);
  assert.match(app, /const auditLeftShown = Number\(v\.pendingAudit \|\| 0\);/);
  assert.match(app, /const auditDoneShown = Math\.max\(0, auditTotalShown - auditLeftShown\);/);
  assert.match(app, /抽到的 \$\{auditTotalShown\} 份攒在这儿，已核 \$\{auditDoneShown\} 份，还剩 \$\{auditLeftShown\} 份没看/);
});

test('从主按钮进入抽检池时按抽检页显示，不误称难卷或判不了', () => {
  assert.match(app, /let reviewAuditMode = false;/);
  assert.match(app, /reviewAuditMode = !!\(reviewOnlyMode && auditPoolNos\.length && reviewItems\.length === auditPoolNos\.length/);
  assert.match(app, /reviewAuditMode \? '核对抽检卷'/);
  assert.match(app, /reviewAuditMode \? '抽检清单' : '难卷清单'/);
  assert.match(app, /if \(reviewOnlyMode && !reviewAuditMode\) \{\s*toast\(reviewBlockerMode/);
});
