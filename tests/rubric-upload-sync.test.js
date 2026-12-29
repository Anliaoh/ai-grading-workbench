'use strict';
// 回归：老师换题/换账号重新上传评分标准后，新答案文字必须同时更新输入框和 config.rubric。
// 旧实现只在输入框为空时填文字；旧题文字非空时，新 PDF 只进了 materials.rubric.files[0].text，
// config.rubric 仍是旧题答案，周测子会话的 rubric 就会整题错配。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '02-旧软件-稳定版');
const app = fs.readFileSync(path.join(ROOT, 'src', 'app.js'), 'utf8');

test('重新上传 rubric 文件会替换 rubricText 并把新文本写回配置', () => {
  const start = app.indexOf('async function pickMaterials(kind) {');
  const end = app.indexOf('// ---------- 题目确认', start);
  assert.ok(start > 0 && end > start, '找不到 pickMaterials');
  const body = app.slice(start, end);
  const rubricBranch = body.slice(body.indexOf("if (kind === 'rubric') {"), body.indexOf('} else if (!target.value.trim())'));
  assert.ok(rubricBranch.includes('target.value = firstText.text;'), '新评分标准文字必须直接替换旧 textarea 值');
  assert.ok(rubricBranch.includes('cfg = collectConfig();'), '替换后要重算配置');
  assert.ok(rubricBranch.includes('await window.api.writeConfig(cfg);'), '替换后要立即写配置');
});

test('collectConfig 同时同步 materials.rubric.text 与 cfg.rubric', () => {
  const at = app.indexOf('function collectConfig() {');
  assert.ok(at > 0);
  const body = app.slice(at, at + 3200);
  assert.ok(body.includes("materials.rubric.text = $('rubricText').value;"));
  assert.ok(body.includes("rubric: $('rubricText').value,"));
});
