const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '02-旧软件-稳定版');
const html = fs.readFileSync(path.join(ROOT, 'src', 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(ROOT, 'src', 'app.js'), 'utf8');
const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');

test('周测模块先于 app.js 加载，第 4 步保留配置入口和逐题进度面板', () => {
  const weekly = html.indexOf('src="grading/weekly-mode.js"');
  assert.ok(weekly >= 0 && weekly < html.indexOf('src="app.js"'));
  for (const id of ['wsWeeklyOn', 'wsWeeklyJson', 'btnWeeklySave', 'weeklySummary']) assert.ok(html.includes(`id="${id}"`), id);
});

test('周测工作台入口按题创建子会话并调用同一真实过卷循环，不伪装成普通单题启动', () => {
  assert.match(app, /async function workspaceStart\(\)[\s\S]{0,180}weeklyWorkspaceState\(/);
  assert.match(app, /collectQuestionsInOrder\(\{[\s\S]{0,1700}runGradingLoop\(\)/);
  assert.match(app, /createChild: async \(childCfg, q\)[\s\S]{0,500}window\.api\.sessionNew/);
  assert.match(app, /function renderWeeklyParentSummary\([\s\S]{0,900}window\.api\.weeklyPlan/);
});

test('周测父子会话都不参与旧单题自动合并', () => {
  const at = main.indexOf('function mergeAbandonedSameQuestionSessions');
  assert.ok(at >= 0);
  assert.match(main, /cfg\.weekly && cfg\.weekly\.enabled[\s\S]{0,120}cfg\.weeklyParent/);
});
