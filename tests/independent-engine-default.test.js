const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const main = fs.readFileSync(path.join(root, '02-旧软件-稳定版', 'main.js'), 'utf8');
const app = fs.readFileSync(path.join(root, '02-旧软件-稳定版', 'src', 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(root, '02-旧软件-稳定版', 'src', 'index.html'), 'utf8');

test('new and legacy configurations do not force WorkBuddy', () => {
  assert.match(main, /const DEFAULT_CONFIG = \{\s*\/\/[^\n]*\n\s*aiMode: 'own'/);
  assert.match(main, /if \(cfg\.aiMode === 'wbproxy' \|\| cfg\.aiMode === 'workbuddy'\) cfg\.aiMode = 'own'/);
  assert.match(app, /\(cfg && cfg\.aiMode\) \|\| 'own'/);
});

test('WorkBuddy is absent from normal wizard choices and the wake side effects are disabled', () => {
  assert.doesNotMatch(html, /<option[^>]+value="(?:wbproxy|workbuddy)"/);
  assert.doesNotMatch(html, /id="btnWakeWb"/);
  const wake = main.slice(main.indexOf('async function wakeWorkbuddy()'));
  const legacy = wake.indexOf('/* legacy WorkBuddy implementation');
  assert.ok(legacy > 0 && legacy < 1500);
  assert.match(wake.slice(0, legacy), /return \{ ok: false, copied: false, launched: false, legacyDisabled: true, error: 'WorkBuddy 自动接入已停用/);
});

test('second review still uses built-in AI for independent modes', () => {
  assert.match(app, /if \(cfg && cfg\.aiMode && cfg\.aiMode !== 'wbproxy'\) return recheckRecordsViaAi\(nos, opts\)/);
  assert.match(app, /async function recheckRecordsViaAi\(nos, opts = \{\}\)/);
  const launch = app.slice(app.indexOf('async function launchSecondRecheck()'), app.indexOf('// F244：主按钮触发回评比对'));
  assert.match(launch, /if \(apiModeNow\(\)\) \{[\s\S]*existingBatch: true, second: true, force: true/);
  assert.match(launch, /if \(!cfg \|\| !cfg\.apiKey\)[\s\S]*还没有配置独立 AI 的密钥/);
  assert.match(app, /if \(opts\.existingBatch\) \{[\s\S]{0,1200}else \{\s*start = await window\.api\.recheckBatchStart/);
  assert.match(app, /if \(apiModeNow\(\)\) return \(cfg && cfg\.apiKey\) \? '进入独立 AI 二评' : '配置独立 AI 后进入二评（缺密钥）'/);
  const hints = [...app.matchAll(/【二评已就绪】请重开一个 WorkBuddy 会话/g)];
  assert.equal(hints.length, 2, '两处副标题绘制都保留旧模式提示');
  for (const hit of hints) {
    const before = app.slice(Math.max(0, hit.index - 400), hit.index);
    assert.match(before, /apiModeNow\(\)/, '旧模式提示不能成为默认分支');
  }
});

test('independent mode reports its stopped state and requires a key before launch', () => {
  assert.match(app, /if \(apiModeNow\(\) && !apiAutoMode\) return \(cfg && cfg\.apiKey\) \? '启动独立 AI 判分（8路）' : '配置独立 AI 后开始判分（缺密钥）'/);
  assert.match(app, /if \(apiModeNow\(\) && !apiAutoMode\) \{[\s\S]{0,240}if \(!cfg \|\| !cfg\.apiKey\)/);
  assert.match(app, /独立 AI 待启动 · 待AI判/);
});
