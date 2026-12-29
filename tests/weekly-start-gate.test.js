'use strict';
// 周测启动硬闸：后端 weekly-plan 未返回 ready:true 时，渲染器不得写周测配置/建父子会话/落卷。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..', '02-旧软件-稳定版');
const app = fs.readFileSync(path.join(root, 'src', 'app.js'), 'utf8');
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');

function weeklyStartBlock() {
  const st = app.indexOf('async function workspaceStartWeekly(weekly) {');
  assert.ok(st > 0);
  const en = app.indexOf('\nfunction setupAnnotationDrawing() {', st);
  assert.ok(en > st);
  return app.slice(st, en);
}

test('workspaceStartWeekly 在写配置/建会话之前强制检查 weeklyPlan ready:true', () => {
  const block = weeklyStartBlock();
  const gate = block.indexOf('window.api.weeklyPlan({ weekly: weekly.norm })');
  const writeCfg = block.indexOf('await window.api.writeConfig(cfg);');
  const newParent = block.indexOf('await window.api.sessionNew({ config: cfg');
  assert.ok(gate > 0, '启动入口必须调用 weeklyPlan 预检');
  assert.ok(gate < writeCfg && gate < newParent, '预检必须在写配置和创建父会话之前');
  assert.ok(block.includes('weeklyGate.ok !== true || weeklyGate.ready !== true'), '必须要求 ok:true 且 ready:true');
  assert.ok(block.indexOf('return;', block.indexOf('weeklyGate.ok !== true || weeklyGate.ready !== true')) > 0, '未就绪必须直接返回，不得继续启动');
  assert.ok(block.includes('周测运行时尚未就绪，本次没有创建任何任务'));
  assert.ok(block.indexOf('window.api.writeConfig(cfg)') > block.indexOf('weeklyGate.ok !== true || weeklyGate.ready !== true'));
});

test('主进程 weekly-plan 在后端验收完成前仍固定 ready:false，不会误放行', () => {
  const st = main.indexOf("ipcMain.handle('weekly-plan'");
  const block = main.slice(st, main.indexOf("ipcMain.handle('session-image'", st));
  assert.ok(block.includes("ready: false, reason: 'weekly-runtime-not-wired'"));
  assert.ok(!/ready:\s*true/.test(block));
});

test('preload 暴露 weeklyPlan 供渲染器调用', () => {
  const preload = fs.readFileSync(path.join(root, 'preload.js'), 'utf8');
  assert.match(preload, /weeklyPlan:\s*\([^)]*\)\s*=>\s*ipcRenderer\.invoke\('weekly-plan'/);
});
