'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const main = fs.readFileSync(path.join(root, '02-旧软件-稳定版', 'main.js'), 'utf8');
const app = fs.readFileSync(path.join(root, '02-旧软件-稳定版', 'src', 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(root, '02-旧软件-稳定版', 'src', 'index.html'), 'utf8');

test('新任务默认 WorkBuddy 代理，但读取配置不覆盖老师已经选定的模式', () => {
  assert.match(main, /const DEFAULT_CONFIG = \{\s*\/\/[^\n]*\n\s*aiMode: 'wbproxy'/);
  assert.doesNotMatch(main, /if \(cfg\.aiMode === 'wbproxy' \|\| cfg\.aiMode === 'workbuddy'\) cfg\.aiMode = 'own'/);
  assert.match(app, /const mode = \(cfg && cfg\.aiMode\) \|\| 'wbproxy'/);
  assert.doesNotMatch(app, /\(cfg && cfg\.aiMode\) \|\| 'own'/);
});

test('向导和设置都让老师显式选择外部代理或内置执行，默认不强迫任一选项', () => {
  const wizard = html.slice(html.indexOf('<select id="wsAiMode">'), html.indexOf('</select>', html.indexOf('<select id="wsAiMode">')));
  const settings = html.slice(html.indexOf('<select id="aiMode">'), html.indexOf('</select>', html.indexOf('<select id="aiMode">')));
  for (const mode of ['wbproxy', 'own', 'deepseek', 'workbuddy']) {
    assert.match(wizard, new RegExp(`value="${mode}"`));
    assert.match(settings, new RegExp(`value="${mode}"`));
  }
  assert.doesNotMatch(wizard, /selected/, '默认选中项由配置决定，不在模板写死');
  assert.match(html, /一评和复核都使用老师选定的同一种模式/);
  assert.match(html, /WorkBuddy 代理（老师启动的子代理，免软件密钥）/);
  assert.match(app, /\$\('btnWakeWb'\)\.onclick = wakeWb;/);
});

test('外部代理是显式分支，只有 wbproxy 依赖 WorkBuddy；自带密钥和复用模型均归内置执行', () => {
  assert.match(app, /const apiModeNow = \(\) => !\!\(cfg && cfg\.aiMode && cfg\.aiMode !== 'wbproxy'\);/);
  assert.match(app, /if \(cfg && cfg\.aiMode && cfg\.aiMode !== 'wbproxy'\) return recheckRecordsViaAi\(nos, opts\)/);
  assert.match(app, /async function recheckRecordsViaAi\(nos, opts = \{\}\)/);
  const wake = main.slice(main.indexOf('async function wakeWorkbuddy()'), main.indexOf('function ensureDesktopShortcut()'));
  assert.doesNotMatch(wake, /legacyDisabled|legacy WorkBuddy implementation intentionally unreachable/);
  assert.match(app, /if \(apiModeNow\(\) && !apiAutoMode\) return \(cfg && cfg\.apiKey\) \? '启动独立 AI 判分（8路）' : '配置独立 AI 后开始判分（缺密钥）'/);
  assert.match(app, /if \(apiModeNow\(\)\) return \(cfg && cfg\.apiKey\) \? '进入独立 AI 二评' : '配置独立 AI 后进入二评（缺密钥）'/);
});

test('内置二评与外部二评都只接收批处理表单契约，不把另一执行体当必需依赖', () => {
  const launch = app.slice(app.indexOf('async function launchSecondRecheck()'), app.indexOf('// F244：主按钮触发回评比对'));
  assert.match(launch, /if \(apiModeNow\(\)\) \{[\s\S]*existingBatch: true, second: true, force: true/);
  assert.match(launch, /if \(!cfg \|\| !cfg\.apiKey\)[\s\S]*还没有配置独立 AI 的密钥/);
  assert.match(app, /if \(opts\.existingBatch\) \{[\s\S]{0,1200}else \{\s*start = await window\.api\.recheckBatchStart/);
  assert.match(app, /if \(apiModeNow\(\)\) return \(cfg && cfg\.apiKey\) \? '进入独立 AI 二评' : '配置独立 AI 后进入二评（缺密钥）'/);
  assert.match(app, /async function recheckRecordsViaAi\(nos, opts = \{\}\)[\s\S]{0,1800}window\.api\.recheckBatchStart/);
});

test('收分与子代理存活解耦：无人心跳时仍消费已落盘结论，但不派新卷', () => {
  const daemon = main.slice(main.indexOf('function startSessionAliveDaemon()'), main.indexOf('function sessionAliveTick', main.indexOf('function startSessionAliveDaemon()')));
  const poll = daemon.indexOf('try { runOfflinePoll(); }');
  const aliveGate = daemon.indexOf('if (aliveLanes >= 1) {');
  const dispatch = daemon.indexOf('try { runOfflineDispatch(); }');
  assert.ok(poll > 0 && aliveGate > poll && dispatch > aliveGate,
    '已有结果的收取应在在线路判断之外；只有派新活才受在线心跳门控');
  assert.match(daemon.slice(aliveGate, dispatch), /补卷核/);
  assert.doesNotMatch(daemon.slice(poll, aliveGate), /runOfflineDispatch\(\)/);
});
