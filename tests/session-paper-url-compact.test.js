'use strict';
// 周测采集同题越收越慢的回归：原图只落 images/，paperUrl 的 data:image/base64 不能再整张写进 session.json。
// 落盘压成稳定短指纹后，完整原图/指纹必须仍能归一到同一身份，旧 HTTP URL 口径不变。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..', '02-旧软件-稳定版');
const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
const app = fs.readFileSync(path.join(ROOT, 'src', 'app.js'), 'utf8');

function functionSource(source, name) {
  const start = source.indexOf('function ' + name + '(');
  assert.ok(start >= 0, '缺少函数 ' + name);
  const end = source.indexOf('\n}', start);
  assert.ok(end > start, '函数 ' + name + ' 结束位置异常');
  return source.slice(start, end + 2);
}

test('paperUrl 原图落盘只留稳定短指纹，不重复保存 base64，且加载后仍认同一张图', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grading-paper-compact-'));
  const sessionsDir = path.join(dir, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  const ctx = {
    fs, path, Buffer, Map, JSON, String, RegExp, Array, Object, Number, Math,
    SESSIONS_DIR: sessionsDir, SESSION_IMAGE_CACHE: new Map(),
    safeName: s => String(s)
  };
  vm.createContext(ctx);
  for (const fn of ['sessionImageExt', 'sessionImagesDirFor', 'paperUrlFingerprint', 'storeSessionImages',
    'hydrateSessionImages', 'sessionForDisk', 'tailUrlCore']) {
    vm.runInContext(functionSource(main, fn), ctx);
  }
  const b64 = Buffer.from('a fake paper screenshot repeated only for the regression test '.repeat(200)).toString('base64');
  const dataURL = 'data:image/png;base64,' + b64;
  const fp = ctx.paperUrlFingerprint(dataURL);
  assert.match(fp, /^data:image\/png;fingerprint,/);
  assert.equal(ctx.paperUrlFingerprint(fp), fp, '指纹必须幂等');
  assert.ok(fp.length < 120, '指纹必须足够短');
  assert.equal(ctx.paperUrlFingerprint('https://example.test/a.png?x=1'), 'https://example.test/a.png?x=1');

  const s = { id: 'same-question', records: [{ no: '17-img-a', paperUrl: dataURL, image: dataURL }] };
  ctx.storeSessionImages(s);
  assert.equal(s.records[0].paperUrl, fp);
  assert.equal(s.records[0].image, dataURL, '内存里仍保留完整原图给界面/判分用');
  assert.ok(s.records[0].imageFile);
  const disk = ctx.sessionForDisk(s);
  assert.equal(disk.records[0].image, undefined);
  assert.equal(disk.records[0].paperUrl, fp);
  assert.ok(JSON.stringify(disk).length < dataURL.length, '落盘 JSON 不应再包含整张原图 base64');

  const loaded = ctx.hydrateSessionImages(JSON.parse(JSON.stringify(disk)));
  assert.equal(loaded.records[0].image, dataURL, '从 images/ 恢复完整原图');
  assert.equal(loaded.records[0].paperUrl, fp);
  assert.equal(ctx.tailUrlCore(fp), '', '本地指纹不能被当成网站卷 URL');
  assert.equal(ctx.tailUrlCore(dataURL), '', '完整 data URL 也不能被当成网站卷 URL');
  assert.equal(ctx.tailUrlCore('https://example.test/a.png?sig=1'), 'https://example.test/a.png');
});

test('renderer 身份归一：完整 base64 与已落盘指纹相等，不同图不等', () => {
  const ctx = {
    URL, String, RegExp,
    window: { location: { href: 'https://www.zhixue.com/' } }
  };
  vm.createContext(ctx);
  vm.runInContext(functionSource(app, 'paperUrlFingerprint'), ctx);
  vm.runInContext(functionSource(app, 'normPaperUrl'), ctx);
  const a = 'data:image/png;base64,' + Buffer.from('paper image A').toString('base64');
  const b = 'data:image/png;base64,' + Buffer.from('paper image B').toString('base64');
  const fpA = ctx.paperUrlFingerprint(a);
  assert.equal(ctx.normPaperUrl(a), ctx.normPaperUrl(fpA));
  assert.notEqual(ctx.normPaperUrl(a), ctx.normPaperUrl(b));
  assert.equal(
    ctx.normPaperUrl('https://www.zhixue.com/p/a.png?Expires=1&x-oss-process=image/crop,x_1'),
    ctx.normPaperUrl('https://www.zhixue.com/p/a.png?Expires=2&x-oss-process=image/crop,x_1')
  );
});

test('新记录入口落盘前压指纹，避免采集热路径继续把原图塞进 session JSON', () => {
  assert.ok(main.includes("paperUrl: paperUrlFingerprint(String(p.paperUrl || '')),"));
  assert.ok(main.includes("dup.paperUrl = paperUrlFingerprint(String(p.paperUrl || dup.paperUrl || ''));"));
  assert.ok(main.includes('if (o.paperUrl) o.paperUrl = paperUrlFingerprint(o.paperUrl);'));
});
