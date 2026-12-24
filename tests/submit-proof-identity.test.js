'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// 提交回执的回归保护：本机内联截图绝不能充当“网站卷身份”，否则占位 0 分刚点下
// 就会被误判为网站已收分/已换卷，抢在新增阅卷记录出现前把本地记录标成已提交。
const source = fs.readFileSync(path.join(__dirname, '../02-旧软件-稳定版/src/app.js'), 'utf8');
const extract = name => {
  const start = source.indexOf('function ' + name + '(');
  assert.ok(start >= 0, 'missing ' + name);
  const end = source.indexOf('\n}', start);
  assert.ok(end > start);
  return source.slice(start, end + 2);
};
const ctx = {};
vm.runInNewContext(extract('tailUrlCoreLocal') + '\n' + extract('tailRecordHasIdentity'), ctx);

test('inline screenshot data is not a site paper identity', () => {
  assert.equal(ctx.tailUrlCoreLocal('data:image/png;base64,AAAA'), '');
  assert.equal(ctx.tailUrlCoreLocal('data:image/jpeg;base64,/9j/AAAA'), '');
  assert.equal(ctx.tailUrlCoreLocal('blob:https://www.zhixue.com/1234'), '');
  assert.equal(ctx.tailRecordHasIdentity({ paperSecret: '', paperUrl: 'data:image/png;base64,AAAA' }), false);
});

test('a real remote paper URL or known identity remains usable', () => {
  assert.equal(ctx.tailUrlCoreLocal('https://zhixue-sc.oss-cn-hangzhou.aliyuncs.com/x/paper.jpg?Expires=1'), 'https://zhixue-sc.oss-cn-hangzhou.aliyuncs.com/x/paper.jpg');
  assert.equal(ctx.tailRecordHasIdentity({ paperSecret: '', paperUrl: 'https://zhixue-sc.oss-cn-hangzhou.aliyuncs.com/x/paper.jpg' }), true);
  assert.equal(ctx.tailRecordHasIdentity({ paperSecret: 'ABC123' }), true);
  assert.equal(ctx.tailRecordHasIdentity({ sitePaperNo: 'P-18' }), true);
  assert.equal(ctx.tailRecordHasIdentity({ paperSecret: '', paperUrl: '' }), false);
});
