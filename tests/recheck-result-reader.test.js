const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('../02-旧软件-稳定版/src/grading/recheck-result-reader.js');

const AT = 1798221627369;
const batch = (nos = ['1', '2']) => ({ createdAt: AT, items: nos.map(no => ({ no, image: `img-${no}.jpg` })) });
const row = (no, score, extra = {}) => ({ no, decidable: true, score, points: [], ...extra });

test('支持二评路实际写出的带 createdAt 的 JSONL，每份只计一次且取最后一行', () => {
  const text = [
    JSON.stringify(row('1', 2, { createdAt: AT })),
    JSON.stringify(row('2', 3, { createdAt: AT })),
    JSON.stringify(row('1', 4, { createdAt: AT })),
    ''
  ].join('\n');
  const r = R.readBatchResults(text, batch(), { mtimeMs: AT + 1000 });
  assert.equal(r.matched, true);
  assert.equal(r.stale, false);
  assert.deepEqual(r.rows.map(x => [x.no, x.score]), [['1', 4], ['2', 3]]);
});

test('支持不带逐行时间戳的 JSONL，但旧文件不能冒充本批结果', () => {
  const text = [row('1', 1), row('2', 2)].map(x => JSON.stringify(x)).join('\n');
  const fresh = R.readBatchResults(text, batch(), { mtimeMs: AT + 1000 });
  assert.equal(fresh.matched, true);
  assert.equal(fresh.rows.length, 2);
  const old = R.readBatchResults(text, batch(), { mtimeMs: AT - 60_000 });
  assert.equal(old.matched, false);
  assert.equal(old.stale, true);
  assert.deepEqual(old.rows, []);
});

test('支持标准 JSON 数组；批内卷号以外的残留行一律不认', () => {
  const text = JSON.stringify([row('1', 2), row('stale-other-task', 5)]);
  const r = R.readBatchResults(text, batch(), { mtimeMs: AT + 500 });
  assert.equal(r.matched, true);
  assert.deepEqual(r.rows.map(x => x.no), ['1']);
});

test('支持 {items,createdAt} 包装；外层或逐行时间戳不匹配则拒绝', () => {
  const good = JSON.stringify({ createdAt: AT, items: [row('1', 2)] });
  assert.deepEqual(R.readBatchResults(good, batch(), { mtimeMs: 1 }).rows.map(x => x.no), ['1']);
  const oldWrap = JSON.stringify({ createdAt: AT - 1, items: [row('1', 2)] });
  assert.equal(R.readBatchResults(oldWrap, batch(), { mtimeMs: AT + 1 }).matched, false);
  const oldRow = JSON.stringify(row('1', 2, { createdAt: AT - 1 }));
  const r = R.readBatchResults(oldRow, batch(), { mtimeMs: AT + 1 });
  assert.equal(r.matched, false);
  assert.equal(r.stale, true);
});

test('JSONL 正在追加、末尾半行尚不完整时，已经完整的行仍可即时入账', () => {
  const text = JSON.stringify(row('1', 2, { createdAt: AT })) + '\n{"no":"2","score":';
  const r = R.readBatchResults(text, batch(), { mtimeMs: AT + 1000 });
  assert.equal(r.matched, true);
  assert.equal(r.partial, true);
  assert.deepEqual(r.rows.map(x => x.no), ['1']);
});

test('主进程自动收件与实时进度共用绑定读取，不把过程票当入账依据', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const main = fs.readFileSync(path.join(__dirname, '../02-旧软件-稳定版/main.js'), 'utf8');
  assert.match(main, /RecheckResultReader\.readBatchResults/);
  assert.match(main, /recheck-batch-progress/);
  assert.match(main, /for \(const x of parsedResult\.rows\)/);
});

test('重启后已有部分二评结果的批次不会被半小时年龄门槛丢下', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const app = fs.readFileSync(path.join(__dirname, '../02-旧软件-稳定版/src/app.js'), 'utf8');
  const at = app.indexOf('async function resumeRecheckIfPending()');
  assert.ok(at >= 0);
  const fn = app.slice(at, at + 1800);
  assert.match(fn, /recheckBatchProgress/);
  assert.match(fn, /hasWork = done > 0/);
  assert.match(fn, /&& !hasWork\) return/);
});
