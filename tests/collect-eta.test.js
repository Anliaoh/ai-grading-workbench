'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const app = fs.readFileSync(path.join(__dirname, '../02-旧软件-稳定版/src/app.js'), 'utf8');

test('collection ETA uses recent confirmed collect samples and median interval', () => {
  const a = app.indexOf('function collectEtaEstimate(');
  const b = app.indexOf('function collectionEtaCopy(', a);
  assert.ok(a > 0 && b > a);
  const fn = app.slice(a, b);
  assert.match(fn, /r\.collectCount && r\.collectCount\.confirmedAt/);
  assert.match(fn, /ms >= 300 && ms <= 15000/);
  assert.match(fn, /recent\.length < 3/);
  assert.match(fn, /sorted\[Math\.floor\(sorted\.length \/ 2\)\]/);
  assert.match(fn, /left \* medianMs \/ 1000/);
});

test('collection ETA gives a clock time only while actually collecting', () => {
  const a = app.indexOf('function collectionEtaCopy(');
  const b = app.indexOf('function renderEtaLegacy(', a);
  const fn = app.slice(a, b);
  assert.match(fn, /const txt = active\s*\?/);
  assert.match(fn, /typeof running !== 'undefined' && running && !\(typeof apiAutoPaused/);
  assert.match(fn, /预计 \$\{clock\} 完成过卷/);
  assert.match(fn, /点继续过卷后预计还需约/);
  const render = app.slice(app.lastIndexOf('function renderEta('));
  assert.equal((render.match(/collectionEtaCopy\(cvNow\)/g) || []).length, 1);
});
