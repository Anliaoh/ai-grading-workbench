'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '02-旧软件-稳定版');
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');

function harness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grading-legacy-abstention-'));
  const offline = path.join(dir, 'offline');
  const p2 = path.join(offline, 'p2');
  fs.mkdirSync(p2, { recursive: true });
  const bytes = Buffer.from('legacy-image-content');
  fs.writeFileSync(path.join(p2, 'img-0674.jpg'), bytes);
  const sha = crypto.createHash('sha256').update(bytes).digest('hex');
  fs.writeFileSync(path.join(p2, 'batch.json'), JSON.stringify({
    items: [{ no: '422-pending', image: 'img-0674.jpg', imageSha256: sha }]
  }));
  const audit = [];
  const enqueued = [];
  const ctx = {
    fs, path, crypto, Map, Set, Date, String, Number, JSON, Buffer,
    OFFLINE_ROOT: offline,
    offlinePaths: () => ({ root: offline }),
    OFFLINE_WAIT: 'wait', OFFLINE_SENT: 'sent',
    offlinePartDir: lane => path.join(offline, 'p' + lane),
    readJson: (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; } },
    appendJsonl: (file, row) => audit.push({ file, row }),
    byNo_get: () => ({ offlineState: 'wait' }),
    enqueueBindingRecheck: (lane, no, image, digest) => enqueued.push({ lane, no, image, digest })
  };
  vm.createContext(ctx);
  const begin = main.indexOf('const _offlineImageDigestCache = new Map();');
  const end = main.indexOf('// —— 图片绑定失败的同类卷复核队列', begin);
  assert.ok(begin > 0 && end > begin);
  vm.runInContext(main.slice(begin, end), ctx);
  return { ctx, audit, enqueued, sha };
}

test('旧版明确弃权且没有绑定字段的行，仅转入既有难卷流程，不当作带分结果', () => {
  const { ctx, audit, enqueued } = harness();
  const legacy = { no: '422-pending', __lane: 2, decidable: false, score: null, doubt: '字迹多处涂改，交回老师定分' };
  assert.equal(ctx.resultImageBindingError(legacy), '');
  assert.equal(ctx.resultImageBindingError(legacy), '');
  assert.equal(audit.length, 1);
  assert.match(audit[0].file, /result-binding-legacy-abstention\.jsonl$/);
  assert.equal(audit[0].row.no, '422-pending');
  assert.equal(enqueued.length, 0);
});

test('中间版本弃权行带正确 image 文件名但没有 imageSha256，也只准转难卷、不准计分', () => {
  const { ctx, audit, enqueued } = harness();
  const legacy = { no: '422-pending', __lane: 2, image: 'img-0674.jpg', decidable: false, score: null, doubt: '（4）第一空字迹潦草，交回老师定分' };
  assert.equal(ctx.resultImageBindingError(legacy), '');
  assert.equal(ctx.resultImageBindingError(legacy), '');
  assert.equal(audit.length, 1);
  assert.equal(audit[0].row.image, 'img-0674.jpg');
  assert.equal(audit[0].row.hadDigest, false);
  assert.equal(enqueued.length, 0);
});

test('放行旧弃权行不会放宽带分或缺图/错哈希的绑定校验', () => {
  const { ctx, enqueued } = harness();
  assert.equal(ctx.resultImageBindingError({ no: '422-pending', __lane: 2, decidable: false, score: 0 }), 'result-image-binding-mismatch');
  assert.equal(ctx.resultImageBindingError({ no: '422-pending', __lane: 2, decidable: false, score: null, image: 'other.jpg' }), 'result-image-binding-mismatch');
  assert.equal(ctx.resultImageBindingError({ no: '422-pending', __lane: 2, decidable: false, score: null, imageSha256: 'bad' }), 'result-image-binding-mismatch');
  assert.equal(ctx.resultImageBindingError({ no: '422-pending', __lane: 2, decidable: false, score: null, image: 'img-0674.jpg', annotations: [{ point: '得分点2', score: 2 }] }), 'result-image-binding-mismatch');
  assert.equal(ctx.resultImageBindingError({ no: '422-pending', __lane: 2, score: 3 }), 'result-image-binding-mismatch');
  assert.ok(enqueued.length >= 1);
});
