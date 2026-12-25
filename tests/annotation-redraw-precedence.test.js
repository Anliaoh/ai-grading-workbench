const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '..', '02-旧软件-稳定版', 'main.js'), 'utf8');

test('红框重画统一收件箱必须覆盖评分路的旧 annotate 快照', () => {
  const start = source.indexOf('function applyOfflineAnnotationResult(s, byNo)');
  const end = source.indexOf('\nfunction drainPendingAnnotations', start);
  assert.ok(start >= 0 && end > start, 'annotation ingestion function must exist');
  const body = source.slice(start, end);
  const lane = body.indexOf("offlineLaneAnnotateFile(k)");
  const inbox = body.indexOf('readJsonl(offlineAnnotateResultFile())');
  assert.ok(lane >= 0 && inbox >= 0, 'both annotation sources must be read');
  assert.ok(lane < inbox, 'stale lane snapshots must be laid down before the unified redraw inbox');
  assert.ok(body.includes('redrawAt') || body.includes('统一收件箱') || body.includes('新结果'));

  const score = body.indexOf('const scoreForBoxes');
  const clear = body.indexOf('delete r.boxesNeedRedraw', score);
  assert.ok(score >= 0 && clear > score, 'a redraw whose boxes total matches the new score must clear pending redraw');
});

test('诊断日志截断大字段并轮转，不把 data URL 原卷写进日志', () => {
  const start = source.indexOf('function tailDiag(step, detail)');
  const end = source.indexOf('\nipcMain.handle(\'tail-diag-write\'', start);
  const body = source.slice(start, end);
  assert.ok(body.includes('/^data:/i') && body.includes('data-url omitted'));
  assert.ok(body.includes('appendRotatingJsonl') && body.includes('4 * 1024 * 1024'));
  assert.ok(source.includes('appendRotatingJsonl(OFFLINE_RULES_HISTORY'));
  assert.ok(source.includes("appendRotatingJsonl(path.join(OFFLINE_ROOT, 'reason-drop.jsonl')"));
  assert.ok(source.includes('appendRotatingJsonl(histFile, snap, 3 * 1024 * 1024)'));
});

test('已写回的同类卷自动复核不被迟到旧结论重新标成待复核', () => {
  const normStart = source.indexOf('function normalizeSettledRecheckFlags(s)');
  assert.ok(normStart > 0);
  const norm = source.slice(normStart, source.indexOf('\nfunction buildView(s)', normStart));
  assert.ok(norm.includes('r.needsRecheck = false') && norm.includes("r.recheckState = 'changed'"));
  assert.ok(norm.includes('r.classifyRecheckAuto && r.classifyRecheckSynced'));
  assert.ok(norm.includes('Number(r.recheckScore) === Number(r.offlineScore)'));
  const conflict = source.indexOf('const autoRecheckSettled =');
  assert.ok(conflict > 0);
  const around = source.slice(conflict, conflict + 1200);
  assert.ok(around.includes('!autoRecheckSettled') && around.includes('normalizeSettledRecheckFlags(s)'));
  assert.ok(source.includes('if (normalizeSettledRecheckFlags(s)) saveSession(s)'));
  assert.ok(source.includes('rec.classifyRecheckSynced = true;'));
  assert.ok(source.includes('normalizeSettledRecheckFlags(s);'));
});
