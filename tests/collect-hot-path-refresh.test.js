'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const app = fs.readFileSync(path.join(__dirname, '../02-旧软件-稳定版/src/app.js'), 'utf8');
const slice = (from, to) => {
  const a = app.indexOf(from);
  const b = app.indexOf(to, a + from.length);
  assert.ok(a >= 0 && b > a, `missing slice: ${from}`);
  return app.slice(a, b);
};

test('collection hot path uses returned record/view instead of reloading full session twice per paper', () => {
  const confirm = slice('async function confirmCollectedByCount', 'async function readCollectInventory');
  assert.doesNotMatch(confirm, /refreshSession\s*\(/);
  assert.match(confirm, /rememberCollectRecord\(confirmed\.record\)/);
  const collect = slice('async function offlineCollectOnlyStep', 'async function offlineStep');
  assert.match(collect, /rememberCollectRecord\(saved\.record\)/);
  assert.doesNotMatch(collect, /await refreshSession\s*\(/);
  assert.doesNotMatch(collect, /collectedImagePrefetch/);
});

test('collection loop does not fetch the growing full session again on every paper', () => {
  const start = app.indexOf('function runGradingLoop(opts = {})');
  const end = app.indexOf('\nfunction ', start + 20);
  assert.ok(start >= 0 && end > start, 'missing runGradingLoop slice');
  const loop = app.slice(start, end);
  const at = loop.indexOf('(!collectFirstOn() || !lastFullRefreshAt)');
  assert.ok(at > 0, 'collecting loop must skip per-paper full refresh');
  assert.match(loop.slice(Math.max(0, at - 220), at + 180), /refreshSession\s*\(/);
});

test('collection does not render again merely for prepare baseline', () => {
  const collect = slice('async function offlineCollectOnlyStep', 'async function offlineStep');
  assert.match(collect, /rememberCollectRecord\(prepared\.record, false\)/);
  assert.match(app, /function rememberCollectRecord\(rec, render = true\)/);
});

test('scoring-result entry keeps single-item progress light and refreshes once at batch end', () => {
  const batch = slice('async function offlineRescoreBatchImpl', 'async function restoreMarkingView');
  assert.match(batch, /本批已写/);
  assert.doesNotMatch(batch.slice(0, batch.lastIndexOf('let pendingAfter')), /refreshSession\s*\(/);
  assert.match(batch.slice(batch.lastIndexOf('let pendingAfter')), /if \(!hasMorePending \|\| st\.stopped \|\| st\.fail\)[\s\S]*refreshSession\s*\(/);
});
