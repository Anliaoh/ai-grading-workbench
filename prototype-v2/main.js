/**
 * 新软件 Electron 主进程 —— IPC 桥接引擎，界面只管调用+显示。
 * 所有业务逻辑在 core/engine.js。
 */
const { app, BrowserWindow, ipcMain, dialog, clipboard } = require('electron');
const path = require('path');
const { Engine } = require('./core/engine');
const { TaskTable, listTasks } = require('./core/score-table');
const { readRubricFile, copyImage, readQuestionFile } = require('./core/upload');

const DATA_DIR = process.env.JY_DATA_DIR || path.join(app.getPath('userData'), 'data');
let engine = null;
let mainWin = null;
let siteWin = null;    // 软件自带的阅卷网站窗口——软件用它自动登录、老师可点开看

function getEngine() { if (!engine) engine = new Engine(DATA_DIR, Number(process.env.CDP_PORT) || 9222); return engine; }

// 建软件自带的网站窗口（启动时建好，默认隐藏），绑定给引擎
function createSiteWindow() {
  if (siteWin && !siteWin.isDestroyed()) return siteWin;
  const siteUrl = (getEngine().config().siteUrl) || 'https://www.sipd.cn/';
  siteWin = new BrowserWindow({
    width: 1280, height: 900, title: '阅卷网站（软件自动登录 · 老师可查看）',
    show: false, webPreferences: { nodeIntegration: false, contextIsolation: true }
  });
  siteWin.webContents.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Edg/120.0.0.0');
  siteWin.loadURL(siteUrl);
  // 绑定到引擎：软件所有环节操作这个窗口
  getEngine().bindWindow(siteWin.webContents);
  siteWin.on('closed', () => { siteWin = null; if (engine) { engine.windowWC = null; engine.cdp = null; } });
  return siteWin;
}

// 老师点"打开窗口看"：把软件自带的网站窗口显示出来
ipcMain.handle('showSiteWindow', async () => {
  const w = createSiteWindow();
  if (w.isMinimized()) w.restore();
  w.show(); w.focus();
  return { ok: true, note: '已打开阅卷网站窗口（软件正在用它自动登录和操作）' };
});

function createWindow() {
  mainWin = new BrowserWindow({ width: 1280, height: 860, webPreferences: { nodeIntegration: false, contextIsolation: true, preload: path.join(__dirname, 'preload.js') } });
  mainWin.loadFile(path.join(__dirname, 'src', 'index.html'));
  createSiteWindow();  // 启动时就建好自带浏览器窗口
}

app.whenReady().then(createWindow);
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });

// ---- IPC：通用 ----
ipcMain.handle('progress', () => getEngine().progress());
ipcMain.handle('config', () => getEngine().config());
ipcMain.handle('saveConfig', (e, cfg) => getEngine().saveConfig(cfg));
ipcMain.handle('copyText', (e, text) => { clipboard.writeText(String(text || '')); return { ok: true, chars: String(text || '').length }; });

// 上传环节：评分标准 → 存 config.rubric（指令会带上它）
ipcMain.handle('uploadRubric', async (e, file) => {
  const r = await readRubricFile(file);
  if (!r.ok) return r;
  const g = getEngine();
  const cfg = g.config();
  cfg.rubric = r.text;
  cfg.rubricFile = file;
  g.saveConfig(cfg);
  return { ok: true, chars: r.text.length, type: r.type, preview: r.text.slice(0, 200) };
});
// 上传环节：原卷图片 → 复制到数据 images 目录（老师手动补卷用）
ipcMain.handle('uploadImage', async (e, p) => {
  const imgDir = path.join(DATA_DIR, 'images');
  return copyImage(p.file, imgDir, p.name);
});
// 题目/原卷区：图片→复制成原卷；PDF/Word/文本→提取成题目材料存 config.materials.original
ipcMain.handle('uploadQuestion', async (e, file) => {
  const imgDir = path.join(DATA_DIR, 'images');
  const r = await readQuestionFile(file, imgDir);
  if (!r.ok) return r;
  if (r.type === 'text') {
    const g = getEngine(); const cfg = g.config();
    cfg.materials = cfg.materials || {};
    cfg.materials.original = (cfg.materials.original || '') + (cfg.materials.original ? '\n' : '') + r.text;
    cfg.materials.files = [...(cfg.materials.files || []), file];
    g.saveConfig(cfg);
    return { ok: true, type: 'text', chars: r.text.length };
  }
  return { ok: true, type: 'image', dest: r.dest };
});
// 弹出系统文件选择框（渲染进程调它选本地文件）
ipcMain.handle('pickFile', async (e, opts) => {
  const props = (opts && opts.multi) ? ['openFile', 'multiSelections'] : ['openFile'];
  const filters = (opts && opts.rubric)
    ? [{ name: '评分标准', extensions: ['txt', 'md', 'docx', 'pdf', 'json', 'csv'] }]
    : [{ name: '图片', extensions: ['jpg', 'jpeg', 'png', 'webp', 'bmp'] }];
  const r = await dialog.showOpenDialog(mainWin, { properties: props, filters });
  return { ok: !r.canceled, files: r.filePaths || [] };
});

// 环节1：记录（保存网站/账号/密码 + 登录）
ipcMain.handle('step1', async (e, cfg) => await getEngine().step1_login(cfg));
// 环节2：读任务列表
ipcMain.handle('step2', async () => await getEngine().step2_readTasks());
// 环节5/10：选任务 / 列表
ipcMain.handle('selectTask', async (e, p) => getEngine().selectTask(p.key, p.info));
ipcMain.handle('listTasks', async () => listTasks(path.join(DATA_DIR, 'tables')));
ipcMain.handle('currentStats', async () => getEngine().currentStats());
ipcMain.handle('currentRecords', async () => getEngine().currentRecords());
ipcMain.handle('setKeepTail', async (e, n) => { const g = getEngine(); if (g.table) g.table.setMeta({ keepTail: Number(n) || 0 }); return { ok: true }; });

// 环节3：建成绩表（回评下载补已阅卷三项）
ipcMain.handle('step3', async () => await getEngine().step3_buildTable());
// 环节4：过卷下载（发布任务）
ipcMain.handle('step4', async (e, count) => await getEngine().step4_feed(count));
// 环节6：一评准备批次 / 回填结果+回评提交
ipcMain.handle('step6Prepare', async () => {
  const r = await getEngine().step6_prepareFirst();
  if (r && r.ok && r.instruction) { clipboard.writeText(r.instruction); r.copied = true; }
  return r;
});
ipcMain.handle('step6Apply', async (e, p) => await getEngine().step6_applyResults(p.file, p.submit));
// 环节7：尾卷提交老师分数
ipcMain.handle('step7', async (e, items) => await getEngine().step7_tailSubmit(items));
// 环节8：成绩表比对
ipcMain.handle('step8', async () => await getEngine().step8_compare());
// 环节9：二评准备 / 回填
ipcMain.handle('step9Prepare', async () => {
  const r = await getEngine().step9_prepareSecond();
  if (r && r.ok && r.instruction) { clipboard.writeText(r.instruction); r.copied = true; }
  return r;
});
ipcMain.handle('step9Apply', async (e, p) => await getEngine().step9_applyResults(p.file, p.submit));
// 环节11：收工
ipcMain.handle('step11', async () => getEngine().step11_finish());
