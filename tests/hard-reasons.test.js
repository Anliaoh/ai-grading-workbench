'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const H = require('../02-旧软件-稳定版/src/grading/hard-reasons.js');

test('难卷结果必须同时给出不同的判分理由与具体难卷理由', () => {
  assert.equal(H.parse({ why: '得分点1作答正确，得2分', doubt: '第(3)问涂改重叠，无法确认最终比例' }).ok, true);
  assert.equal(H.parse({ why: '得分点1作答正确，得2分' }).code, 'missing-hard-reason');
  assert.equal(H.parse({ doubt: '第(3)问涂改重叠，无法确认最终比例' }).code, 'missing-hard-judge-reason');
  assert.equal(H.parse({ why: '无法确认最终比例', doubt: '无法确认最终比例。' }).code, 'duplicate-hard-reasons');
  assert.equal(H.parse({ why: '见doubt', doubt: '第(3)问涂改重叠' }).code, 'missing-hard-judge-reason');
  assert.equal(H.parse({ why: '同上', doubt: '第(3)问涂改重叠' }).code, 'missing-hard-judge-reason');
});

test('难卷双理由分字段保存与读取，旧记录仍可兼容', () => {
  const parsed = H.parse({ why: '得分点1作答正确，得2分', doubt: '第(3)问涂改重叠，无法确认最终比例' });
  const rec = { offlineJudgeWhy: parsed.judgeWhy, offlineHardWhy: parsed.hardWhy, offlineDoubt: parsed.hard };
  assert.deepEqual(H.view(rec), { judgeWhy: '得分点1作答正确，得2分', hardWhy: '第(3)问涂改重叠，无法确认最终比例' });
  assert.deepEqual(H.view({ offlineWhy: '能看清的作答按点得分', offlineDoubt: '第(4)问字迹潦草无法定分' }), {
    judgeWhy: '能看清的作答按点得分', hardWhy: '第(4)问字迹潦草无法定分'
  });
  assert.deepEqual(H.view({ offlineDoubt: '第(4)问字迹潦草无法定分' }), {
    judgeWhy: '', hardWhy: '第(4)问字迹潦草无法定分'
  });
});

test('周测核对页与待核对表同时渲染判分理由、难卷理由，不把其中一项当全部', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', '02-旧软件-稳定版', 'src', 'app.js'), 'utf8');
  const start = app.indexOf('function hardReasonTexts(rec) {');
  const end = app.indexOf('function renderHardOpinionBox(rec, hard) {');
  assert.ok(start > 0 && end > start);
  const env = new Function(`${app.slice(start, end)}; return { hardReasonTexts, hardReasonLines };`)();
  const rec = {
    offlineJudgeWhy: '得分点1作答正确，得2分；作图两条曲线基本完整，得2分',
    offlineHardWhy: '第(4)问作答字迹潦草，无法确认是否写出降低郁闭度'
  };
  assert.deepEqual(env.hardReasonLines(rec), [
    '判分理由：得分点1作答正确，得2分；作图两条曲线基本完整，得2分',
    '难卷理由：第(4)问作答字迹潦草，无法确认是否写出降低郁闭度'
  ]);
  assert.match(app, /判分理由：\$\{parts\.judge\}/);
  assert.match(app, /难卷理由：\$\{parts\.hard\}/);
  assert.match(app, /const reasonLines = hardReasonLines\(r\);/);
  assert.match(app, /const reasonHtml = reasonLines\.map\(x => esc\(x\)\)\.join\('<br>'\);/);
  assert.match(app, /判分理由：旧记录未单独保存（仅保留难卷理由）/);
  assert.doesNotMatch(app, /AI 判不了：\$\{esc\(r\.offlineDoubt \|\| r\.reason \|\| r\.recheckDoubt/);
});

test('难卷评分提示要求双理由且在不可判分支保存两份理由', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', '02-旧软件-稳定版', 'main.js'), 'utf8');
  assert.match(main, /必须同时写 why（判分理由/);
  assert.match(main, /r\.offlineJudgeWhy = hardReasons\.judgeWhy;\s+r\.offlineHardWhy = hardReasons\.hardWhy;/);
  assert.match(main, /"kind":"hard-result","decidable":false,"score":null,"why":"判分理由：逐点说明能确认的作答和暂判依据","doubt":"难卷理由：/);
});
