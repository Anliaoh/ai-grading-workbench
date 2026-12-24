const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..', '02-旧软件-稳定版');
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
const app = fs.readFileSync(path.join(root, 'src', 'app.js'), 'utf8');

test('任务列表的新分发量可以同步修正已有一份记录的当前会话，普通保存仍不能冲掉本轮份数', () => {
  const start = main.indexOf("ipcMain.handle('write-config'");
  const body = main.slice(start, main.indexOf("ipcMain.handle('wake-workbuddy'", start));
  assert.match(body, /cfg\.totalAuthority === 'task-list-distributed'/);
  assert.match(body, /delete norm\.totalAuthority/);
  assert.match(body, /!\(taskListTotal > 0 && Number\(norm\.totalPapers\) === taskListTotal\)/);
  assert.ok(body.indexOf('taskListTotal > 0') > body.indexOf('const keep ='));
});

test('对齐任务列表时等待后台忙锁，比较 config 与会话两份总数，带权威标记保存并刷新输入框', () => {
  const start = app.indexOf('async function syncSiteTaskList(force)');
  const end = app.indexOf('async function ', start + 20);
  const body = app.slice(start, end > start ? end : start + 6000);
  assert.match(body, /r && r\.busy && Date\.now\(\) < deadline/);
  assert.match(body, /const sessionTotal = Number\(currentSession && currentSession\.config && currentSession\.config\.totalPapers\)/);
  assert.match(body, /Number\(cfg\.totalPapers\) !== authoritativeTotal \|\| sessionTotal !== authoritativeTotal/);
  assert.match(body, /currentSession\.config\.totalPapers = cfg\.totalPapers/);
  assert.match(body, /\$\('totalPapers'\)\.value = cfg\.totalPapers/);
  assert.match(body, /cfg\.totalAuthority = 'task-list-distributed'/);
  assert.match(body, /delete cfg\.totalAuthority/);
});

test('开始过卷先拿到权威分发量，再读取并覆写配置，拿不到时不启动', () => {
  const start = app.indexOf('async function workspaceStart()');
  const body = app.slice(start, start + 3500);
  const syncAt = body.indexOf('await syncSiteTaskList(true)');
  const collectAt = body.indexOf('cfg = collectConfig()');
  assert.ok(syncAt > 0 && collectAt > syncAt);
  assert.ok(body.indexOf('!(lastTaskListAuthoritativeTotal > 0)') > syncAt);
  assert.ok(body.indexOf('cfg.totalPapers = lastTaskListAuthoritativeTotal') > collectAt);
  assert.ok(body.indexOf("await window.api.writeConfig(cfg)") > body.indexOf('cfg.totalPapers = lastTaskListAuthoritativeTotal'));
});
