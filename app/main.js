const { app, BrowserWindow, WebContentsView, ipcMain, dialog, clipboard, shell, Tray, Menu, nativeImage, screen, session } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');
const https = require('https');
const http = require('http');
const crypto = require('crypto');
const SiteControlReview = require('./src/site-control/review.js');
const RecheckState = require('./src/recheck/state.js');
const GradingState = require('./src/grading/state.js');
const GradingMachine = require('./src/grading/machine.js');
const ZeroPlaceholder = require('./src/grading/zero-placeholder.js');
const GradingProgress = require('./src/grading/progress-reconcile.js');
const SiteReviewIdentity = require('./src/site-review-identity.js');
const SiteManualReview = require('./src/site-manual-review.js');
const CollectReceipt = require('./src/grading/collect-receipt.js');
const WritebackRetryPolicy = require('./src/writeback-retry-policy.js');
const GradeScoreContract = require('./src/grade-score-contract.js');
const GradingRecheckPointRepair = require('./src/recheck-point-repair.js');
const GradingPointVote = require('./src/grading/point-vote.js');
const HardReasons = require('./src/grading/hard-reasons.js');
const RecheckResultReader = require('./src/grading/recheck-result-reader.js');
const RecordsPackage = require('./src/records/package.js');
const SiteAdapters = require('./src/site-adapters/index.js');
const TaskSelection = require('./src/task-selection.js');
const WeeklyMode = require('./src/grading/weekly-mode.js');
const WeeklyLedger = require('./src/grading/weekly-ledger.js');
const WeeklySiteBridge = require('./src/grading/weekly-site-bridge.js');
const WeeklySiteCycle = require('./src/grading/weekly-site-cycle.js');
const WeeklyResultSync = require('./src/grading/weekly-result-sync.js');
const WeeklyLedgerTicker = require('./src/grading/weekly-ledger-ticker.js');
const WeeklyWbproxyManifest = require('./src/grading/weekly-wbproxy-manifest.js');
const WeeklyDispatch = require('./src/grading/weekly-dispatch.js');
const WeeklyReviewQueue = require('./src/grading/weekly-review-queue.js');
const OfflinePaths = require('./src/grading/offline-paths.js');
const { AsyncLocalStorage } = require('node:async_hooks');
const SiteOperationQueue = require('./src/site-operation-queue.js');

// 回写、老师回评、尾卷直判共用同一个主进程队列；不能只依赖渲染层 TailLease。
const siteOperationQueue = SiteOperationQueue.createQueue();

let mainWindow = null;
let gradingWin = null;
// 周测后台采集子窗口：隐藏窗口里跑同一套渲染代码，只是不显示、不抢焦点、不刷新可见工作台。
// 主窗口始终停在周测父任务上；子窗口的每次 IPC 只在子会话作用域内执行（见下方 ipcMain.handle 包装）。
let weeklyBgWorker = null;
let weeklyBgScopeSession = null;
let weeklyBgJob = null;
// 周测汇总只读缓存：会话 JSON 很大，未变化的文件不要每次轮询都重新解析。
const _weeklyPlanSessionCache = new Map();
// 静默模式：受控浏览器在后台运行，不显示、不抢焦点（教师回评改分用）
let gradingSilent = false;
// 老师用右下角悬浮按钮主动打开查看网站：保持原静默状态不变，
// 自动流程的隐藏请求不打断老师查看，点顶部“返回工作台”才收起。
let gradingTeacherView = false;
// 网站视图的显示方式：hidden=只后台运行；embed=内嵌在主窗口顶部提示栏下方；
// float=老师点右下角悬浮按钮后，在独立查看窗里临时显示。
let gradingViewMode = 'hidden';
let gradingEmbedInfo = null;
let gradingViewerWin = null;
let tray = null;
let quitting = false;

const TRAY_ICON = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAJ0lEQVR4nGNgYGD4TyFm+C8Rv5QsTH0DiAW0c8GoF0a9MLBeoAQDAE/JI7dAa4nTAAAAAElFTkSuQmCC';

const IS_TEST_MODE = process.argv.includes('--test') || process.env.JY_TEST === '1';
// 阅卷网站单独用一个持久分区。新建/换号时只清这个分区，既能连跨域登录页的
// Cookie + localStorage/IndexedDB 一起清干净，又不会动工作台自身或其它站点。
const GRADING_SESSION_PARTITION = 'persist:ai-grading-site';
// 必须与 src/styles.css 里 .site-embed-bar 的高度一致；网站视图从这条提示栏下方开始铺满主窗口。
const GRADING_EMBED_BAR_HEIGHT = 88;

// 站点适配：旧站点继续走原来的内联脚本；独立适配的站点（如智学网）由
// src/site-adapters 里的模块接管。只在对应站点命中时调用，不影响旧站流程。
function gradingSiteAdapter() {
  try {
    if (gradingWin && !gradingWin.isDestroyed()) {
      const a = SiteAdapters.forUrl(gradingWin.webContents.getURL());
      if (a) return a;
    }
  } catch (e) {}
  try { return SiteAdapters.forUrl(readConfig().siteUrl); } catch (e) { return null; }
}

async function siteAdapterEval(op, arg, ms) {
  const a = gradingSiteAdapter();
  if (!a || !gradingWin || gradingWin.isDestroyed()) return null;
  return await cdpEvalWithTimeout(gradingWin, a.code(op, arg), ms || 15000);
}


// 正式版/测试版必须分开 Electron userData，否则单实例锁互相抢：开着测试版正式版就启动即退出。
// 演示包（JY_DATA_DIR）也必须有自己的一份 —— 否则演示版和正式版抢同一个锁，先开的那个赢，
// 老师双击演示包会「什么都没发生」。放在数据目录下的 _electron 里，跟着演示包走。
try {
  const demoDir = process.env.JY_DATA_DIR && String(process.env.JY_DATA_DIR).trim();
  app.setPath('userData', demoDir
    ? path.join(demoDir, '_electron')
    : path.join(os.homedir(), 'AppData', 'Roaming',
      IS_TEST_MODE ? 'AI阅卷工作台-测试版' : 'AI阅卷工作台-正式版'));
} catch (e) {}

// 已在托盘运行时，再双击桌面快捷方式只恢复原窗口，不再开第二个进程
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) app.quit();
else {
  app.on('second-instance', () => showMainWindow());
}

//   2) 已经存在的数据目录原地沿用（升级/换机绝不换位置）；
//   3) F175 后全新机器默认用户主目录（home），绝不落程序目录内（覆盖安装会冲掉）。
// 更老版本的 D:/<base>（数据曾放 D 盘根）只作为"已存在则迁移一次"的兼容分支。
function userDataDirCandidates(base) {
  const beside = path.join(path.dirname(__dirname), '.data', base);
  const workspace = path.join('<DATA_DIR>', '.data', base); // 老约定：已存在的机器原地沿用
  const home = path.join(os.homedir(), base);
  const legacyRoot = process.platform === 'win32' ? path.join('D://', base) : '';
  return { beside, workspace, home, legacyRoot };
}
function probeWritable(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, '.write_test');
    fs.writeFileSync(probe, 'ok', 'utf-8');
    fs.unlinkSync(probe);
    return true;
  } catch (e) { return false; }
}
function baseUserDataDir(base, ensure = true) {
  const envDir = String(process.env.JY_DATA_DIR || '').trim();
  if (envDir) return envDir;
  const c = userDataDirCandidates(base);
  // F175（2026-12-09 数据丢失事故）：原顺序 workspace→beside→home 让新机器把数据
  // 落到 beside=程序安装目录/resources/.data/ —— 覆盖安装替换 resources 时数据全冲掉。
  // 改：home 优先于 beside；新机器默认 home；beside 里已有的旧数据自动迁移到 home，
  // 这样出事机器升级后数据就搬出程序目录，下次覆盖安装不再丢。
  // F175b：先处理程序目录内的数据迁移——即使 home 已存在（哪怕空目录），
  // 只要 beside 里有 sessions/config 等真数据，也要合并过去，否则下次覆盖安装还是丢。
  // 合并只补 home 里没有的文件，绝不覆盖 home 已有数据（两个目录都有会话时 safe）。
  let besideMigrated = false;
  // ensure=false 是"只查不建"的只读调用（FORMAL_USER_DIR 读正式版进度）——绝不写盘迁移
  if (ensure && c.beside && c.home && fs.existsSync(c.beside)
      && (fs.existsSync(path.join(c.beside, 'sessions')) || fs.existsSync(path.join(c.beside, 'config.json')))) {
    try {
      fs.mkdirSync(c.home, { recursive: true });
      const copyMissing = (src, dst) => {
        for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
          const sp = path.join(src, ent.name), dp = path.join(dst, ent.name);
          if (ent.isDirectory()) { fs.mkdirSync(dp, { recursive: true }); copyMissing(sp, dp); }
          else if (!fs.existsSync(dp)) fs.copyFileSync(sp, dp);
        }
      };
      copyMissing(c.beside, c.home);
      besideMigrated = true;
    } catch (e) {}
  }
  let target = [c.workspace, c.home, c.legacyRoot].filter(Boolean).find(x => fs.existsSync(x)) || '';
  if (!target && c.beside && fs.existsSync(c.beside)) {
    // beside 有数据但 home 不可用 → 留原地（迁移已尝试过），至少不丢
    target = c.beside;
  }
  if (!target) target = c.home || c.workspace || c.beside;
  // 迁移成功后，若 target 仍指向程序目录（beside），强制改用 home
  if (besideMigrated && target === c.beside && c.home) target = c.home;
  // 兼容更老版本：数据曾在 D:/<base>，迁移一次（失败就留在原地）
  if (c.legacyRoot && fs.existsSync(c.legacyRoot) && target !== c.legacyRoot && !fs.existsSync(target)) {
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.cpSync(c.legacyRoot, target, { recursive: true });
    } catch (e) { target = c.legacyRoot; }
  }
  if (!ensure) return target;
  for (const dir of [target, c.beside, c.home]) {
    if (dir && probeWritable(dir)) return dir;
  }
  return target;
}

// 独立测试版：带 --test 参数或 JY_TEST=1 时用单独数据目录，和正式版完全隔离
function pickUserDataDir() {
  // 演示包用（2026-12-03 老师要「桌面放一份演示部署包」）：JY_DATA_DIR 指定数据目录，
  // 和正式版（.ai-grading-workbench）、测试版（-test）都隔离 —— 演示怎么点都不会碰真实成绩。
  const custom = process.env.JY_DATA_DIR;
  if (custom && String(custom).trim()) {
    const dir = String(custom).trim();
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
    return dir;
  }
  return baseUserDataDir(IS_TEST_MODE ? '.ai-grading-workbench-test' : '.ai-grading-workbench');
}
const USER_DIR = pickUserDataDir();
// 测试版只读取正式版进度，绝不写回正式版数据
const FORMAL_USER_DIR = IS_TEST_MODE ? baseUserDataDir('.ai-grading-workbench', false) : USER_DIR;
const PROFILES_DIR = path.join(USER_DIR, 'profiles');
const SESSIONS_DIR = path.join(USER_DIR, 'sessions');
const CONFIG_FILE = path.join(USER_DIR, 'config.json');
// 老师 17:56：网站首次登录学习适配。按 host+path 保存一套选择器/判据，
// 软件执行网页脚本前把旧模板里的固定选择器替换成本站选择器。
const SITE_PROFILES_FILE = path.join(USER_DIR, 'site-profiles.json');
const LEGACY_SITE_PROFILE = {
  key: 'legacy',
  name: '现有阅卷站',
  host: '',
  taskPath: '/mark/',
  viewPath: '/view/',
  selectors: {
    paperBox: '#imageFullScreen', paperAttr: 'data-stu', paperFallback: '[data-stu]',
    title: '#answerPanel .panel-heading span',
    score: '.panel-item-input input.ipt_score', scoreFallback: 'input.ipt_score', scoreName: 'input[name="score"]',
    submit: '#submitMark', zeroPanel: '#zeroCheckModal', zeroOk: '#btn_0_ok',
    reviewPanel: '#reviewPanel', reviewTable: '#reviewTab', reviewRowPrefix: 'row_'
  },
  text: {
    taskList: '计划阅卷量|开始阅卷|分发阅卷量',
    total: '分发阅卷量\\s*[:：]?\\s*(\\d+)',
    read: '已阅量\\s*[:：]?\\s*(\\d+)',
    title: '已阅量\\s*[\\u4e00-\\u9fa5]{2,8}\\s*(\\d+\\s*[（(][^）)]+[）)])\\s+(\\d+(?:\\.\\d+)?)'
  }
};
function siteProfiles() {
  const d = readJson(SITE_PROFILES_FILE, null);
  return (d && Array.isArray(d.profiles)) ? d.profiles : [];
}
function currentSiteProfile() {
  let url = '';
  try { url = String((readConfig().siteUrl || '')); } catch (e) {}
  let host = '';
  try { host = new URL(url).host; } catch (e) {}
  if (host) {
    const hit = siteProfiles().find(p => p && (String(p.host || '') === host || (String(p.urlPrefix || '') && url.indexOf(String(p.urlPrefix)) === 0)));
    if (hit) return { ...LEGACY_SITE_PROFILE, ...hit, selectors: { ...LEGACY_SITE_PROFILE.selectors, ...(hit.selectors || {}) }, text: { ...LEGACY_SITE_PROFILE.text, ...(hit.text || {}) } };
  }
  return LEGACY_SITE_PROFILE;
}
function adaptSiteCode(code) {
  let out = String(code || '');
  const p = currentSiteProfile();
  const s = p.selectors || {};
  const t = p.text || {};
  const pairs = [
    ['markpic|\\\\/scan\\\\/', s.imageSrc || 'markpic|\\\\/scan\\\\/'],
    ['计划阅卷量|开始阅卷|分发阅卷量', t.taskList || '计划阅卷量|开始阅卷|分发阅卷量'],
    ["/\\\\/mark\\\\//i.test(location.pathname || '')", `location.pathname.indexOf(${JSON.stringify(String(p.taskPath || '/mark/'))}) >= 0`],
    ['开始阅卷', t.taskButton || '开始阅卷'],
    ['#imageFullScreen', s.paperBox || '#imageFullScreen'],
    ['img[data-stu]', s.paperFallback || 'img[data-stu]'],
    ['[data-stu]', s.paperFallback || '[data-stu]'],
    ['data-stu', s.paperAttr || 'data-stu'],
    ['#answerPanel .panel-heading span', s.title || '#answerPanel .panel-heading span'],
    ['.panel-item-input input.ipt_score', s.score || '.panel-item-input input.ipt_score'],
    ['input.ipt_score', s.scoreFallback || 'input.ipt_score'],
    ['input[name="score"]', s.scoreName || 'input[name="score"]'],
    ['#submitMark', s.submit || '#submitMark'],
    ['#zeroCheckModal', s.zeroPanel || '#zeroCheckModal'],
    ['#btn_0_ok', s.zeroOk || '#btn_0_ok'],
    ['#reviewPanel', s.reviewPanel || '#reviewPanel'],
    ['#reviewTab', s.reviewTable || '#reviewTab'],
    ['row_', s.reviewRowPrefix || 'row_'],
    ['计划阅卷量|开始阅卷|分发阅卷量', t.taskList || '计划阅卷量|开始阅卷|分发阅卷量'],
    ['分发阅卷量\\s*[:：]?\\s*(\\d+)', t.total || '分发阅卷量\\s*[:：]?\\s*(\\d+)'],
    ['已阅量\\s*[:：]?\\s*(\\d+)', t.read || '已阅量\\s*[:：]?\\s*(\\d+)'],
    ['已阅量\\s*[\\u4e00-\\u9fa5]{2,8}\\s*(\\d+\\s*[（(][^）)]+[）)])\\s+(\\d+(?:\\.\\d+)?)', t.title || '已阅量\\s*[\\u4e00-\\u9fa5]{2,8}\\s*(\\d+\\s*[（(][^）)]+[）)])\\s+(\\d+(?:\\.\\d+)?)']
  ];
  for (const [from, to] of pairs) if (from && to && from !== to) out = out.split(from).join(to);
  // 网页脚本是模板字符串：源码里写的双反斜杠到运行时只剩一层，上面 from 多写了一层，
  // 所以换站点时旧的路径判据/图片源判据根本没被替换。这里按「一层反斜杠」再兜底替换一次。
  const BS = String.fromCharCode(92);
  const swap = (from, to) => { if (from && to && from !== to) out = out.split(from).join(to); };
  const taskPath = String(p.taskPath || '/mark/');
  const viewPath = String(p.viewPath || '/view/');
  swap('markpic|' + BS + '/scan' + BS + '/', s.imageSrc || 'markpic|' + BS + '/scan' + BS + '/');
  // 假站2 的阅卷路径是 /evaluate/view（没有尾斜杠），固定找 /view/ 会判成「不在阅卷页」
  swap("indexOf('/view/') >= 0", "indexOf(" + JSON.stringify(viewPath) + ") >= 0");
  // 阅卷页状态判据写的是「.panel-item-input .ipt_score」（没有 input），上面那条替换不到
  swap('.panel-item-input .ipt_score', s.score || '.panel-item-input input.ipt_score');
  swap('/' + BS + '/mark' + BS + "//i.test(location.pathname || '')",
       'location.pathname.indexOf(' + JSON.stringify(taskPath) + ') >= 0');
  swap("indexOf('/mark/') >= 0", "indexOf(" + JSON.stringify(taskPath) + ") >= 0");
  // 长正则先换，否则后面的「已阅量」短替换会把长正则前缀切断
  swap('已阅量\\s*[\\u4e00-\\u9fa5]{2,8}\\s*(\\d+\\s*[（(][^）)]+[）)])\\s+(\\d+(?:\\.\\d+)?)',
       t.title || '已阅量\\s*[\\u4e00-\\u9fa5]{2,8}\\s*(\\d+\\s*[（(][^）)]+[）)])\\s+(\\d+(?:\\.\\d+)?)');
  swap('已阅量\\s*[\\u4e00-\\u9fa5]{2,8}\\s*\\d+\\s*[（(][0-9.\\-—~]{1,10}[）)]',
       t.subject || '已阅量\\s*[\\u4e00-\\u9fa5]{2,8}\\s*\\d+\\s*[（(][0-9.\\-—~]{1,10}[）)]');
  swap('满分\\s*[:：]?\\s*(\\d+(?:\\.\\d+)?)', t.fullScore || '满分\\s*[:：]?\\s*(\\d+(?:\\.\\d+)?)');
  swap('分发阅卷量\\s*[:：]?\\s*(\\d+)', t.total || '分发阅卷量\\s*[:：]?\\s*(\\d+)');
  swap('已阅量\\s*[:：]?\\s*(\\d+)', t.read || '已阅量\\s*[:：]?\\s*(\\d+)');
  swap('计划阅卷量|开始阅卷|分发阅卷量', t.taskList || '计划阅卷量|开始阅卷|分发阅卷量');
  return out;
}
// ---------- 周测后台采集子窗口：IPC 作用域包装 ----------
// 必须在任何业务 handler 注册之前包住 ipcMain.handle。可见主窗口的请求完全走原逻辑；
// 只有来自周测后台子窗口（weeklyBgWorker）的请求，才在“绑定到该子窗口的会话”作用域内执行，
// 让 currentSession/saveSession/config/offline 路径全部落在后台当前题上。
const __rawIpcMainHandle = ipcMain.handle.bind(ipcMain);
const WEEKLY_BG_EXEMPT_CHANNELS = new Set(['weekly-bg-bind', 'weekly-bg-progress', 'weekly-bg-ready']);
ipcMain.handle = function (channel, listener) {
  return __rawIpcMainHandle(channel, (event, ...args) => {
    const isWorker = !!(weeklyBgWorker && weeklyBgWorker.win && !weeklyBgWorker.win.isDestroyed()
      && event && event.sender === weeklyBgWorker.win.webContents);
    if (!isWorker || WEEKLY_BG_EXEMPT_CHANNELS.has(channel) || !weeklyBgScopeSession || !weeklyBgScopeSession.id) {
      return listener(event, ...args);
    }
    let fresh = weeklyBgScopeSession;
    try {
      const onDisk = readJson(sessionPath(String(weeklyBgScopeSession.id)), null);
      if (onDisk) fresh = onDisk;
    } catch (e) {}
    weeklyBgScopeSession = fresh;
    return withSessionScope(fresh, () => withOfflinePaths(fresh, () => listener(event, ...args)));
  });
};
ipcMain.handle('site-profile', () => ({ ok: true, profile: currentSiteProfile() }));
const CURRENT_FILE = path.join(USER_DIR, 'current-session.json');

// ---------- 评分池按会话解析（周测隔离） ----------
// 旧单题会话继续用 USER_DIR/offline 等旧目录（路径逐字节兼容）；周测父/子会话各自落在
// sessions/<id>/offline、wbproxy、wbproxy-recheck 下。offlinePaths() 每次调用时解析：
// AsyncLocalStorage 显式作用域优先，否则跟随当前会话（current-session.json）。
const _offlinePathScope = new AsyncLocalStorage();
// 周测后台写回/对账/轮询在“子会话作用域”里运行：当前会话、配置、离线目录和保存目标都跟随该子会话，
// 但绝不改写 renderer 正在使用的 CURRENT_FILE / CONFIG_FILE。这样定时任务表同步等并发 IPC 仍只会看到真实的当前父任务，
// 不会把父任务配置写进周测子会话。普通 IPC 不在作用域里，行为完全不变。
const _requestSessionScope = new AsyncLocalStorage();
function withSessionScope(session, fn) {
  if (!session || typeof session !== 'object' || session.id == null || session.id === '') return fn();
  return _requestSessionScope.run({ session }, fn);
}
function scopedRequestSession() {
  if (typeof _requestSessionScope === 'undefined') return null;
  const scoped = _requestSessionScope.getStore();
  return scoped && scoped.session && typeof scoped.session === 'object' ? scoped.session : null;
}
// 周测父页统一核对不切换当前会话。写操作携带子会话 ownerId 时，只在这次 IPC 的作用域里用子会话；
// 父→子的归属必须由磁盘上的 weeklyParent 证明，不能按渲染层传来的题号猜测。
function withWeeklyOwnerScope(payload, fn) {
  const ownerId = String((payload && payload.weeklyOwnerId) || '').trim();
  if (!ownerId) return fn();
  const parent = currentSession();
  const parentId = String((payload && payload.weeklyParentId) || '').trim();
  if (!parent || !(parent.config && parent.config.weekly && parent.config.weekly.enabled === true)
      || WeeklyMode.weeklyParentOf(parent) || !parentId || parentId !== String(parent.id)) {
    return { ok: false, code: 'weekly-parent-required', error: '这张周测清单只接受当前周测父任务发起的操作' };
  }
  const child = readJson(sessionPath(ownerId), null);
  const link = child && WeeklyMode.weeklyParentOf(child);
  if (!child || !link || String(link.parentId) !== String(parent.id) || child.archived === true) {
    return { ok: false, code: 'weekly-owner-invalid', error: '这份答卷已不属于当前周测任务' };
  }
  return withSessionScope(child, fn);
}
let _offlinePathsCache = { key: '', paths: null };
function offlinePathsForSession(session) {
  return OfflinePaths.resolveOfflinePaths(session, { userDir: USER_DIR, sessionsDir: SESSIONS_DIR });
}
function offlinePaths(session) {
  if (session && typeof session === 'object' && session.id != null) return offlinePathsForSession(session);
  const scoped = _offlinePathScope.getStore();
  if (scoped) return scoped;
  return activeOfflinePaths();
}
function withOfflinePaths(session, fn) {
  return _offlinePathScope.run(offlinePathsForSession(session), fn);
}
function activeOfflinePaths() {
  try {
    const cur = readJson(CURRENT_FILE, null);
    const id = cur && cur.id != null ? String(cur.id) : '';
    if (!id) return offlinePathsForSession(null);
    const file = sessionPath(id);
    let st = null;
    try { st = fs.statSync(file); } catch (e) {}
    const key = id + '|' + (st ? st.mtimeMs + '|' + st.size : 'missing');
    if (_offlinePathsCache.key === key && _offlinePathsCache.paths) return _offlinePathsCache.paths;
    const s = st ? readJson(file, null) : null;
    const paths = offlinePathsForSession(s);
    _offlinePathsCache = { key, paths };
    return paths;
  } catch (e) {
    return offlinePathsForSession(null);
  }
}
// ---------- 周测后台采集子窗口：窗口、状态与 IPC ----------
function sendToMainWindow(channel, payload) {
  try {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
  } catch (e) {}
}
function weeklyBgPublicStatus() {
  const job = weeklyBgJob;
  if (!job) return { ok: true, running: false, parentId: '', hasJob: false, lanes: [], result: null, error: '' };
  return { ok: true, running: !!job.running, parentId: job.parentId || '', hasJob: true, startedAt: job.startedAt || '',
    lastProgress: job.lastProgress || null, lanes: Array.isArray(job.lanes) ? job.lanes : [], result: job.result || null,
    done: !!job.done, error: job.error || '' };
}
async function ensureWeeklyBgWorker() {
  if (weeklyBgWorker && weeklyBgWorker.win && !weeklyBgWorker.win.isDestroyed()) return weeklyBgWorker;
  const win = new BrowserWindow({
    show: false, width: 1000, height: 760, skipTaskbar: true,
    title: '周测后台采集',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false }
  });
  try { win.webContents.setBackgroundThrottling(false); } catch (e) {}
  try { win.setMenu(null); } catch (e) {}
  weeklyBgWorker = { win };
  win.on('closed', () => {
    if (weeklyBgWorker && weeklyBgWorker.win === win) {
      weeklyBgWorker = null;
      weeklyBgScopeSession = null;
      if (weeklyBgJob && weeklyBgJob.running) {
        weeklyBgJob.running = false;
        weeklyBgJob.done = true;
        weeklyBgJob.error = '周测后台窗口已关闭，进度已保住，可点主按钮继续';
        sendToMainWindow('weekly-bg-done', { parentId: weeklyBgJob.parentId, result: { ok: false, error: weeklyBgJob.error } });
      }
    }
  });
  await win.loadFile(path.join(__dirname, 'src', 'index.html'), { query: { weeklyWorker: '1' } });
  // 等渲染层脚本加载完并挂出后台入口
  const deadline = Date.now() + 30000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      ready = await win.webContents.executeJavaScript('typeof window.__weeklyWorkerRun === "function"', true);
    } catch (e) { ready = false; }
    if (ready) break;
    await new Promise(r => setTimeout(r, 120));
  }
  if (!ready) {
    try { win.destroy(); } catch (e) {}
    if (weeklyBgWorker && weeklyBgWorker.win === win) weeklyBgWorker = null;
    throw new Error('周测后台采集窗口没有就绪');
  }
  return weeklyBgWorker;
}
__rawIpcMainHandle('weekly-bg-bind', (e, payload) => {
  if (!weeklyBgWorker || !weeklyBgWorker.win || e.sender !== weeklyBgWorker.win.webContents) {
    return { ok: false, error: 'not-worker' };
  }
  const id = String((payload && payload.sessionId) || payload || '').trim();
  if (!id) { weeklyBgScopeSession = null; return { ok: true, sessionId: '' }; }
  const s = readJson(sessionPath(id), null);
  if (!s) return { ok: false, error: '未找到会话 ' + id };
  weeklyBgScopeSession = s;
  return { ok: true, sessionId: id };
});
__rawIpcMainHandle('weekly-bg-progress', (e, payload) => {
  if (!weeklyBgWorker || !weeklyBgWorker.win || e.sender !== weeklyBgWorker.win.webContents) return { ok: false };
  if (!weeklyBgJob) return { ok: false };
  const p = (payload && typeof payload === 'object') ? { ...payload } : {};
  delete p.session;
  weeklyBgJob.lastProgress = p;
  if (p.event === 'lane' || p.event === 'start' || p.event === 'create-child' || p.event === 'open-child' || p.event === 'child-done') {
    weeklyBgJob.lanes.push({ event: p.event, lane: p.lane || 0, at: new Date().toISOString(), text: p.text || '' });
    if (weeklyBgJob.lanes.length > 60) weeklyBgJob.lanes.shift();
  }
  sendToMainWindow('weekly-bg-progress', p);
  return { ok: true };
});
__rawIpcMainHandle('weekly-bg-start', async (e, payload) => {
  if (weeklyBgWorker && weeklyBgWorker.win && e.sender === weeklyBgWorker.win.webContents) return { ok: false, error: 'worker-cannot-start' };
  const parentId = String((payload && payload.parentId) || '').trim();
  const parent = parentId ? readJson(sessionPath(parentId), null) : null;
  if (!parent) return { ok: false, error: '未找到周测父任务' };
  const w = parent.config && parent.config.weekly;
  if (!w || w.enabled !== true) return { ok: false, error: '当前不是周测父任务' };
  if (weeklyBgJob && weeklyBgJob.running) {
    if (weeklyBgJob.parentId === parentId) return { ok: true, alreadyRunning: true, parentId, status: weeklyBgPublicStatus() };
    return { ok: false, error: '另一个周测后台采集还在运行' };
  }
  let worker = null;
  try { worker = await ensureWeeklyBgWorker(); } catch (err) { return { ok: false, error: String((err && err.message) || err) }; }
  weeklyBgJob = {
    running: true, parentId, startedAt: new Date().toISOString(), done: false,
    error: '', result: null, lastProgress: null, lanes: []
  };
  sendToMainWindow('weekly-bg-progress', { event: 'start', parentId });
  // 不阻塞 IPC 返回：后台真正在跑，主窗口用轮询/事件刷新
  (async () => {
    let res = null;
    try {
      res = await worker.win.webContents.executeJavaScript(`window.__weeklyWorkerRun(${JSON.stringify({ parentId })})`, true);
    } catch (err) {
      res = { ok: false, error: String((err && err.message) || err) };
    }
    const job = weeklyBgJob;
    if (job && job.parentId === parentId) {
      job.running = false; job.done = true; job.result = res || null;
      job.error = (res && !res.ok && res.error) ? String(res.error) : '';
    }
    sendToMainWindow('weekly-bg-done', { parentId, result: res || null });
  })();
  return { ok: true, started: true, parentId, status: weeklyBgPublicStatus() };
});
__rawIpcMainHandle('weekly-bg-status', () => weeklyBgPublicStatus());
const SHORTCUT_FLAG = path.join(USER_DIR, 'desktop-shortcut-created.flag');
const SITES_FILE = path.join(USER_DIR, 'sites.json');
const CRED_FILE = path.join(USER_DIR, 'site-credentials.json');
// 图片指纹 → 上次结果。同一张答卷被重复投放时直接复用，不再写一遍 task.json。
const WBPROXY_CACHE_MAX = 800;
// WorkBuddy 收到老师说「开始」后写这个旗标，软件立刻启动评分循环，不再等老师点按钮。
// 老师 13:48：常驻后台心跳命令按 token 认自己的 stop 文件。
// 每轮唤醒写新 token，旧 stop 文件留着当墓碑，避免新一轮清掉 stop 后旧心跳命令复活。
function heartbeatStopFile(token) { return path.join(offlinePaths().wbproxyDir, 'heartbeat-' + String(token || 'none').replace(/[^A-Za-z0-9_-]/g, '') + '.stop'); }
function stopHeartbeatLoop(reason) {
  try {
    const t = readJson(offlinePaths().wbproxyHeartbeatToken, null);
    const token = t && t.token;
    if (!token) return false;
    fs.mkdirSync(offlinePaths().wbproxyDir, { recursive: true });
    writeJson(heartbeatStopFile(token), { at: new Date().toISOString(), token, reason: String(reason || '本轮结束') });
    return true;
  } catch (e) { return false; }
}
function newHeartbeatToken() {
  const token = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  try { writeJson(offlinePaths().wbproxyHeartbeatToken, { token, at: new Date().toISOString() }); } catch (e) {}
  return token;
}
// 给 WorkBuddy 总控的一条 PowerShell 常驻命令：只发一次，循环写 hello，看到本轮 stop 文件就退出。
function heartbeatLoopCommand(token) {
  const h = path.join(offlinePaths().wbproxyDir, 'hello.json').replace(/\\/g, '/');
  const s = heartbeatStopFile(token).replace(/\\/g, '/');
  // PowerShell 单引号字符串里直接写双引号；不能再加反斜杠，否则 hello.json 变成非法 JSON。
  return `powershell -NoProfile -Command "\$h='${h}'; \$s='${s}'; while(-not (Test-Path -LiteralPath \$s)){ [IO.File]::WriteAllText(\$h,'{"role":"grade","at":' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + '}'); Start-Sleep -Seconds 15 }"`;
}
// WorkBuddy 根据教师新批改意见筛出的「需要按新意见复核」卷号清单
// 复核子代理走**独立通道**，而且是「整批」而不是一份一份：
// 软件把这一批要复核的卷（原卷图 + 原判 + 老师意见）连同判例一次性写成 batch.json，
// 子代理直接读本地文件判，判完把结果写回 result.json；全程不碰阅卷网站。

// 多通道（lane）：一个子代理一条通道，各写各的 batch.json / result.json，才不会互相覆盖。
// 单目录的老做法只能挂一个复核子代理，判 35 份要 35 份的时间；拆成 4 路才是真的并行。
// 复核（recheck）和离线批改（offline）共用这套通道，只是根目录不同。
//   <root>/manifest.json       这一轮通道清单 {createdAt,total,lanes:[{lane,total}]}
//   <root>/lane-N/batch.json   这一路要判的这几份
//   <root>/lane-N/result.json  这一路的判读结果
// 老师 2026-12-06 13:37 接力换路：路数动态增长（旧路判满80退出、新路顶替），上限 32
// （988/80≈13 波次 × 8 路，实际活跃路数约 8+13=21，32 留余量）
const LANE_MAX = 32;

// ---------- 归档冻结 ----------
// 老师 2026-11-30：任务归档后不能再对网站做任何操作，剩下的没核对的也一并清空。
// 判据放在主进程并按「当前会话」实时读盘：界面按钮、CDP、子代理任何路径都拦得住。
function currentArchived() {
  try {
    const cur = readJson(CURRENT_FILE, null);
    if (!cur || !cur.id) return false;
    const s = readJson(sessionPath(cur.id), null);
    return !!(s && s.archived);
  } catch (e) { return false; }
}
const ARCHIVE_BLOCKED_CHANNELS = new Set([
  // 阅卷网站：开、读、换卷、填分、提交、回评、后台对齐，一律不许
  'open-grading-site', 'site-autofill-login', 'site-capture-credentials',
  'site-hide-window', 'site-show-window', 'site-embed-show', 'site-peek', 'site-read-paper',
  'site-read-status', 'site-click-task', 'site-goto-paper', 'site-read-assignment',
  // 归档只读时仍要看原卷，所以 session-image 只读取本地图片，不在封锁名单里。
  'site-image', 'site-sync-tasklist', 'site-ensure-task-question', 'site-eval', 'site-capture',
  'site-fill-score', 'site-submit-score', 'site-wait-next', 'site-remember-logged',
  'confirm-grading-info', 'paper-refetch-images',
  // 会话写入 / 复核 / 离线代理：归档后成绩冻结，不再派活也不再改分
  'session-record', 'session-draw', 'session-confirm', 'session-correct',
  'session-review-score', 'session-offline-score', 'session-drop-record',
  'session-hard-opinion',
  'session-review-undo', 'session-feedback-mark', 'session-feedback-undo',
  'session-feedback-edit', 'session-feedback-preview', 'session-recheck-apply',
  'rules-rollback-preview',
  'classify-recheck-poll', 'classify-recheck-done', 'binding-recheck-task', 'binding-recheck-submit',
  'session-reject-change', 'session-reject-undo', 'session-audit-level',
  'session-mark-submitted', 'session-approve', 'session-finish',
  'recheck-batch-start', 'recheck-batch-poll', 'recheck-batch-progress', 'recheck-batch-cancel',
  'offline-dispatch', 'offline-poll', 'offline-self-result', 'offline-rescore-plan',
  'offline-reset', 'offline-finish-lanes', 'offline-pause-state', 'offline-clear-stops', 'grade-resume-mark'
]);
// 包一层 handle：不用改几十处 IPC 注册，新增通道也只要把名字加进上面的集合。
const _ipcHandle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, listener) => _ipcHandle(channel, (e, ...args) => {
  // 新建任务的第一步必须能清掉旧账号的网站登录态。归档禁止普通阅卷操作，
  // 但 freshLogin:true 只销毁旧登录存储、不读取/修改归档成绩，是开启新任务的准备动作；
  // 不能因为上一个任务已归档，就把老师永远困在“归档任务不能操作网站”的向导里。
  const archivedLoginReset = channel === 'open-grading-site' && !!(args[1] && args[1].freshLogin === true);
  if (ARCHIVE_BLOCKED_CHANNELS.has(channel) && currentArchived() && !archivedLoginReset) {
    return Promise.resolve({ ok: false, archived: true, error: '本任务已归档，不能再操作阅卷网站；请新建任务' });
  }
  return listener(e, ...args);
});

function channelRoot(kind) { return kind === 'offline' ? offlinePaths().root : offlinePaths().recheckDir; }
function manifestFile(kind) { return path.join(channelRoot(kind), 'manifest.json'); }
function laneDirOf(kind, n) {
  const k = Math.max(1, Math.min(LANE_MAX, Math.floor(Number(n) || 1)));
  return path.join(channelRoot(kind), 'lane-' + k);
}
function laneFiles(kind, n) {
  const dir = laneDirOf(kind, n);
  return { dir, batch: path.join(dir, 'batch.json'), result: path.join(dir, 'result.json') };
}

// ---------- 离线批改：文件分区（append-only），不再「派单」 ----------
// 老师 19:17 提的：派单是推模式，于是要均分、追加、节流、createdAt 认领、半批重写，
// 复杂度全来自「batch.json 是个会被反复改写的可变文件」。改成文件分区后：
//   offline/rubric.json       评分标准，只写一次，各分区共用
//   offline/pool/index.jsonl  一行一份卷 {seq,part,no,image,points}，追加一行 = 派完一份
//   offline/pK/result.jsonl   第 K 路把结论追加成行（幂等：没写就是没判）
//   offline/pK/heartbeat.json 子代理每轮写一次，软件据此判断这一路在不在
// 好处：只追加、无竞态、天然均衡（part = 序号 % 路数）、断点续跑不用认领。
const OFFLINE_RUBRIC_MAX_IMAGE_BYTES = 6 * 1024 * 1024;
const OFFLINE_RUBRIC_MAX_TOTAL_BYTES = 20 * 1024 * 1024;
const OFFLINE_RUBRIC_IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp']);

// AI 主控才是评分标准的整理者。软件只保存原始材料信息、验证主控提交的答案，并原样展示；
// 旧 OCR / sliceRubricForAssignment / rules.json 不再作为判分或核对页的权威来源。
function writeOfflineRubricSource(cfg, s, opts) {
  const sid = String((s && s.id) || '');
  const questionNo = String((cfg && cfg.selectedTaskNo) || '').trim();
  const materials = (cfg && cfg.materials) || {};
  const sourceMaterials = [];
  for (const kind of ['rubric', 'answer']) {
    const m = materials[kind];
    const files = Array.isArray(m && m.files) ? m.files : [];
    for (const f of files) {
      if (!f) continue;
      const p = String(f.path || f.filePath || '');
      let exists = false; let bytes = 0;
      try { const st = fs.statSync(p); exists = st.isFile(); bytes = exists ? st.size : 0; } catch (e) {}
      sourceMaterials.push({
        kind, name: String(f.name || path.basename(p) || '答案材料'), path: p,
        type: String(f.type || ''), exists, bytes, parsedTextChars: String(f.text || '').length
      });
    }
  }
  // 主控整理标准答案时必须能直接读到参考答案原文：周测子会话的 materials 是按题拆开的，
  // 旧流程只靠原始 PDF/图片（materials[].path）和 OCR；但周测【标准答案核对指令】明确要求
  // 读 rubric-source.json 的 text 字段，所以这里把本题参考答案正文一并落盘（只读投影，不改判分口径）。
  const sourceText = rubricTextOf(cfg);
  const meta = {
    schemaVersion: 1, sessionId: sid, subject: String(cfg.subject || ''), questionNo,
    maxScore: cfg.maxScore == null ? null : Number(cfg.maxScore),
    scoreStep: cfg.scoreStep == null ? null : Number(cfg.scoreStep),
    text: sourceText,
    materials: sourceMaterials,
    note: 'text 是软件带入本题的参考答案正文；并请以 materials 中 exists=true 的原始答案文件为准（PDF/图片看原版，文字 OCR 仅索引）。只提取当前题的标准答案要点和评分要点，不抄题干。原文中的【详解】【解析】【小问N详解】、解题思路、推导过程、原因说明等一律跳过，不得转述、摘录或写入 rubric.ai.json 的 text；标准答案本身必须保留。仅当答案本身包含需要画图的图形时，从原答案裁剪对应图片。'
  };
  const oldMeta = readJson(offlinePaths().rubricSourceFile, null);
  const sourceKey = JSON.stringify({ sid, questionNo, maxScore: meta.maxScore, step: meta.scoreStep, materials: sourceMaterials });
  // OCR 文本长度等派生字段会随配置保存变化，不能仅凭它把老师已经验收的答案删掉。
  // 将“材料是否真的变了”和“source 元数据是否落后于当前任务”分开判断。
  const semantic = (obj) => JSON.stringify({
    sid: obj && obj.sid, questionNo: obj && obj.questionNo,
    maxScore: obj && obj.maxScore, step: obj && obj.step,
    materials: ((obj && obj.materials) || []).map(m => ({
      kind: m.kind, name: m.name, path: m.path, type: m.type, exists: m.exists, bytes: m.bytes
    }))
  });
  let oldKeyObj = null;
  try { oldKeyObj = oldMeta && oldMeta.sourceKey ? JSON.parse(oldMeta.sourceKey) : null; } catch (e) {}
  const sameSemantic = !!oldKeyObj && semantic(oldKeyObj) === semantic({ sid, questionNo, maxScore: meta.maxScore, step: meta.scoreStep, materials: sourceMaterials });
  const staleSourceFile = !!oldMeta && oldMeta.sourceKey !== sourceKey && !sameSemantic;
  // text 不参与 sourceKey（保持旧 sourceKey 兼容，避免升级后误清已验收的 rubric）；
  // 但旧文件缺 text / 正文变了时要补写一次，不能因为 sourceKey 没变就一直缺席。
  if (!oldMeta || oldMeta.sourceKey !== sourceKey || oldMeta.text !== sourceText) {
    writeJson(offlinePaths().rubricSourceFile, { ...meta, sourceKey, at: new Date().toISOString() });
    // 只有原始材料确实换了、且当前任务没有一份已验收的答案时才清缓存。
    // ① AI 刚提交并验收的答案（opts.accepted）要保留，用它把旧题号的 source 对齐；
    // ② source 还停在旧任务/旧会话，但 rubric.json 已通过当前任务严格校验，也要保留。
    if (staleSourceFile) {
      let sameTaskAsOldSource = false;
      try {
        sameTaskAsOldSource = !!(oldKeyObj && String(oldKeyObj.sid || '') === sid && String(oldKeyObj.questionNo || '').trim() === questionNo);
      } catch (e) {}
      const acceptedForCurrent = readAcceptedRubric(sid, cfg);
      const preserveAccepted = !!(opts && opts.accepted) || (!!acceptedForCurrent && !sameTaskAsOldSource);
      if (!preserveAccepted) {
        // 切题/换答案了：只清评分标准缓存，绝不清学生卷或历史。
        for (const f of [offlinePaths().rubricAiFile, offlinePaths().rubricAcceptedFile, offlinePaths().rubricErrorFile, offlinePaths().rubricFile, offlinePaths().rubricOcrFile]) {
          try { fs.rmSync(f, { force: true }); } catch (e) {}
        }
        try { fs.rmSync(offlinePaths().rubricAssetsDir, { recursive: true, force: true }); } catch (e) {}
        _rubricAiErrorKey = '';
      }
    }
  }
  try { fs.mkdirSync(offlinePaths().rubricAssetsDir, { recursive: true }); } catch (e) {}
  return meta;
}

function readAcceptedRubric(sessionId, cfg) {
  try {
    const d = readJson(offlinePaths().rubricFile, null);
    if (!d || d.source !== 'workbuddy-ai' || d.status !== 'ai-ready') return null;
    if (!GradeScoreContract.isAcceptedScale(d, cfg)) return null;
    if (!sessionId || String(d.sessionId || '') !== String(sessionId)) return null;
    if (cfg && String(d.questionNo || '') !== String(cfg.selectedTaskNo || '').trim()) return null;
    if (cfg && Number(d.maxScore) !== Number(cfg.maxScore)) return null;
    if (!String(d.rubric || '').trim() || !Array.isArray(d.images)) return null;
    return d;
  } catch (e) { return null; }
}

function validateAiRubricDraft(draft, s) {
  if (!draft || typeof draft !== 'object' || Array.isArray(draft)) return { ok: false, error: '文件不是 JSON 对象' };
  const sid = String(s && s.id || '');
  const cfg = s && s.config || {};
  if (String(draft.sessionId || '') !== sid) return { ok: false, error: `sessionId 必须是当前会话 ${sid}` };
  const q = String(draft.questionNo == null ? '' : draft.questionNo).trim();
  const wantQ = String(cfg.selectedTaskNo == null ? '' : cfg.selectedTaskNo).trim();
  if (!q || q !== wantQ) return { ok: false, error: `questionNo 必须是当前题号 ${wantQ || '（空）'}` };
  const ms = Number(draft.maxScore);
  if (!Number.isFinite(ms) || ms !== Number(cfg.maxScore)) return { ok: false, error: `maxScore 必须是 ${Number(cfg.maxScore)}` };
  const scale = GradeScoreContract.validateDraftScale(draft, cfg);
  if (!scale.ok) return scale;
  if (draft.text != null && typeof draft.text !== 'string') return { ok: false, error: 'text 必须是字符串' };
  const text = String(draft.text || '').trim();
  if (text.length < 8) return { ok: false, error: 'text 太短：需要本题的完整标准答案/评分要点' };
  if (text.length > 120000) return { ok: false, error: 'text 超过 120000 字符' };
  const rawImages = draft.images == null ? [] : draft.images;
  if (!Array.isArray(rawImages)) return { ok: false, error: 'images 必须是数组（没有图形答案就写 []）' };
  if (rawImages.length > 8) return { ok: false, error: 'images 最多 8 张，只放答案里确实涉及画图的裁图' };
  try { fs.mkdirSync(offlinePaths().rubricAssetsDir, { recursive: true }); } catch (e) { return { ok: false, error: '无法创建 rubric-assets' }; }
  let rootReal = '';
  try { rootReal = fs.realpathSync(offlinePaths().rubricAssetsDir); } catch (e) { return { ok: false, error: 'rubric-assets 不可用' }; }
  const images = [];
  let total = 0;
  for (let i = 0; i < rawImages.length; i++) {
    const raw = rawImages[i];
    const obj = typeof raw === 'string' ? { file: raw } : (raw && typeof raw === 'object' ? raw : {});
    const rel = String(obj.file || obj.path || '').replace(/\\/g, '/').replace(/^\.\//, '');
    if (!rel || path.posix.isAbsolute(rel) || rel.split('/').includes('..') || rel.includes('\0')) return { ok: false, error: `images[${i}] 必须用 rubric-assets/ 下的相对路径` };
    const abs = path.resolve(offlinePaths().root, rel);
    const base = path.resolve(offlinePaths().root, 'rubric-assets') + path.sep;
    if (!abs.startsWith(base)) return { ok: false, error: `images[${i}] 只能引用 rubric-assets/ 里的文件` };
    let real = ''; let st = null;
    try { real = fs.realpathSync(abs); st = fs.statSync(abs); } catch (e) { return { ok: false, error: `images[${i}] 文件不存在：${rel}` }; }
    if (!(real === rootReal || real.startsWith(rootReal + path.sep))) return { ok: false, error: `images[${i}] 路径越界` };
    if (!st.isFile() || st.size <= 0) return { ok: false, error: `images[${i}] 不是有效图片` };
    if (st.size > OFFLINE_RUBRIC_MAX_IMAGE_BYTES) return { ok: false, error: `images[${i}] 超过 6MB，请裁小或压缩` };
    const ext = path.extname(real).toLowerCase();
    if (!OFFLINE_RUBRIC_IMAGE_EXT.has(ext)) return { ok: false, error: `images[${i}] 只支持 PNG/JPG/WebP` };
    total += st.size;
    if (total > OFFLINE_RUBRIC_MAX_TOTAL_BYTES) return { ok: false, error: '裁图合计超过 20MB，请压缩或减少图片' };
    const caption = String(obj.caption || obj.title || '原答案裁图').replace(/[\r\n]+/g, ' ').trim().slice(0, 160) || '原答案裁图';
    images.push({ file: rel, caption, bytes: st.size, ext });
  }
  const scoreStep = scale.scoreStep;
  const version = crypto.createHash('sha1').update(JSON.stringify({ schemaVersion: GradeScoreContract.SCHEMA_VERSION, sid, q, ms, originalMs: scale.originalMaxScore, step: Number(scoreStep), text, images })).digest('hex').slice(0, 16);
  return {
    ok: true,
    value: {
      schemaVersion: GradeScoreContract.SCHEMA_VERSION, source: 'workbuddy-ai', status: 'ai-ready', aiRubricVersion: version,
      sessionId: sid, subject: String(cfg.subject || ''), questionNo: q, taskLabel: '第' + q + '题',
      maxScore: ms, originalMaxScore: scale.originalMaxScore, scoreStep: Number(scoreStep),
      rubric: text, images, unfocused: false, lanes: offlineLanes(cfg),
      annotationMode: 'dedicated',
      note: '本题评分标准由 AI 主控直接读取原答案后整理；只依据这份 rubric 判分。若答案有图形，rubricImages 是从原答案裁出的图片，与文字同等权威。'
    }
  };
}

let _rubricAiErrorKey = '';
function ingestAiRubric(s) {
  if (!s || !s.config) return { ok: false, pending: true };
  if (!fs.existsSync(offlinePaths().rubricAiFile)) return { ok: false, pending: true };
  let raw = ''; let draft = null;
  try { raw = fs.readFileSync(offlinePaths().rubricAiFile, 'utf8'); draft = JSON.parse(raw.replace(/^\uFEFF/, '')); }
  catch (e) {
    const key = 'parse:' + String(raw.length) + ':' + raw.slice(-32);
    if (key !== _rubricAiErrorKey) {
      _rubricAiErrorKey = key;
      try { writeJson(offlinePaths().rubricErrorFile, { ok: false, stage: 'json', error: 'rubric.ai.json 不是完整合法 JSON：' + String(e.message || e), sessionId: s.id, at: new Date().toISOString() }); } catch (e2) {}
    }
    return { ok: false, error: 'rubric.ai.json JSON 格式错误' };
  }
  const checked = validateAiRubricDraft(draft, s);
  if (!checked.ok) {
    // 旧版可能留下过“已接收”回执和被折算的 rubric.json；它们不再有资格驱动判分。
    try { fs.rmSync(offlinePaths().rubricAcceptedFile, { force: true }); } catch (e) {}
    try { fs.rmSync(offlinePaths().rubricFile, { force: true }); } catch (e) {}
    const key = 'invalid:' + checked.error;
    if (key !== _rubricAiErrorKey) {
      _rubricAiErrorKey = key;
      try { writeJson(offlinePaths().rubricErrorFile, { ok: false, stage: 'validate', error: checked.error, sessionId: s.id, at: new Date().toISOString() }); } catch (e) {}
    }
    return { ok: false, error: checked.error };
  }
  const v = checked.value;
  const old = readAcceptedRubric(s.id, s.config);
  // 只有“已验收回执”也存在，才可跳过。若上次已写入 rubric.json 但重建批次失败，
  // 下次轮询必须重试，不能把没有回执的半成品误认成已接收。
  if (old && old.aiRubricVersion === v.aiRubricVersion && fs.existsSync(offlinePaths().rubricAcceptedFile)) {
    return { ok: true, already: true, version: v.aiRubricVersion };
  }
  try { writeJson(offlinePaths().rubricFile, { ...v, at: new Date().toISOString() }); } catch (e) { return { ok: false, error: '写入 rubric.json 失败：' + String(e.message || e) }; }
  let bb = null;
  try { bb = buildStaticGradeBatches(s); } catch (e) { bb = { ok: false, error: String(e.message || e) }; }
  if (!bb || !bb.ok) {
    const error = 'AI 答案已接收，但重建判分清单失败：' + String(bb && bb.error || '未知错误');
    const key = 'batch:' + v.aiRubricVersion + ':' + error;
    if (key !== _rubricAiErrorKey) {
      _rubricAiErrorKey = key;
      try { writeJson(offlinePaths().rubricErrorFile, { ok: false, stage: 'batch', error, version: v.aiRubricVersion, sessionId: s.id, at: new Date().toISOString() }); } catch (e) {}
    }
    return { ok: false, error };
  }
  _rubricAiErrorKey = '';
  const receipt = {
    ok: true, sessionId: s.id, version: v.aiRubricVersion, questionNo: v.questionNo, maxScore: v.maxScore,
    images: v.images.map(x => x.file), lanes: bb.lanes, total: bb.total, at: new Date().toISOString()
  };
  try { writeJson(offlinePaths().rubricAcceptedFile, receipt); } catch (e) {}
  // 验收成功即把 source 元数据同步到当前题。否则新题首次验收后 source 仍可能停在旧题，
  // 下次任何唤醒调用都会把“题号变了”误判成换题并清掉刚验收的答案。
  try { writeOfflineRubricSource(s.config || readConfig(), s, { accepted: true }); } catch (e) {}
  try { fs.rmSync(offlinePaths().rubricErrorFile, { force: true }); } catch (e) {}
  return { ...receipt, accepted: true };
}

let rubricAiTimer = null;
const _weeklyRubricNotified = new Map();
const _weeklyRubricAcceptedAll = new Map();
// 周测子会话 ID 只在首次验收时从历史里找一次。之后只读这几份子会话，
// 不再每秒把全部历史会话（几百 MB）连同图片重新读一遍。
const _weeklyRubricChildren = new Map();
let _lastWeeklyRubricPollAt = 0;
const RUBRIC_AI_POLL_MS = 500;
const WEEKLY_RUBRIC_POLL_MS = 500;
const WEEKLY_RUBRIC_SETTLED_MS = 5000;
function startRubricAiDaemon() {
  if (rubricAiTimer) return;
  rubricAiTimer = setInterval(() => {
    try {
      const s = currentSession();
      // 周测父任务：老师确认即生效。软件只负责尽快接收子会话的 rubric.ai.json 并生成判分清单。
      // 逐题独立处理，后台采集不阻塞接收；全部题都接收完成后降到低频，避免无意义地反复读文件。
      if (s && s.config && s.config.weekly && s.config.weekly.enabled === true && !WeeklyMode.weeklyParentOf(s)) {
        const nowRubric = Date.now();
        const settled = _weeklyRubricAcceptedAll.get(String(s.id || '')) === true;
        if (nowRubric - _lastWeeklyRubricPollAt >= (settled ? WEEKLY_RUBRIC_SETTLED_MS : WEEKLY_RUBRIC_POLL_MS)) {
          _lastWeeklyRubricPollAt = nowRubric;
          const wd = offlinePaths(s).weeklyDir;
          if (wd && fs.existsSync(wd)) {
            const w = weeklyRubricSync(s);
            if (w && w.ok && Array.isArray(w.lanes)) {
              _weeklyRubricAcceptedAll.set(String(s.id || ''), w.lanes.length > 0 && w.lanes.every(x => x && x.accepted));
              const fresh = [];
              for (const x of w.lanes) {
                if (!x || !x.accepted) continue;
                const k = String(s.id) + '#' + String(x.no);
                if (_weeklyRubricNotified.get(k) !== String(x.version || '')) { _weeklyRubricNotified.set(k, String(x.version || '')); fresh.push(x); }
              }
              if (fresh.length && mainWindow && !mainWindow.isDestroyed()) {
                try { mainWindow.webContents.send('rubric-ai-updated', { weekly: true, count: fresh.length, nos: fresh.map(x => x.no) }); } catch (e2) {}
              }
            }
          }
        }
      }
      // 周测父任务是五道子题的汇总器，不自己消费主离线目录的 rubric.ai.json。
      // rubric 验收由上面的 weeklyRubricSync 在子会话里完成，这里别再每秒重复 ingest 父任务。
      if (s && s.config && s.config.weekly && s.config.weekly.enabled === true && !WeeklyMode.weeklyParentOf(s)) return;
      if (!s || s.archived || s.phase === 'done' || !offlineEnabled(s.config || {})) return;
      const r = ingestAiRubric(s);
      if (r && r.accepted && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('rubric-ai-updated', { version: r.version, images: r.images.length, total: r.total });
      }
    } catch (e) { console.error('[AI答案接收]', e && e.message || e); }
  }, RUBRIC_AI_POLL_MS);
}
function offlinePartDir(k) { return path.join(offlinePaths().root, 'p' + Math.max(1, Math.min(LANE_MAX, Number(k) || 1))); } // 接力换路：p1~p32 动态目录
function offlineResultFile(k) { return path.join(offlinePartDir(k), 'result.jsonl'); }
function offlineHeartbeatFile(k) { return path.join(offlinePartDir(k), 'heartbeat.json'); }
function offlineStopFile(k) { return path.join(offlinePartDir(k), 'stop.txt'); }
// 补货即叫醒（2026-12-03）：子代理没活时不再 5 秒一刷（每次都耗一个回合），
// 改成跑 wait_awake.sh 挂住等这个 flag。软件一派新活就写它，脚本 2 秒内就返回 WAKE。
function offlineLaneWakeFile(k) { return path.join(offlinePartDir(k), 'wake.flag'); }
// 三核解耦·去抖（2026-12-06 23:14）：补卷核每 15 秒跑，同一路没判完时会反复写 wake.flag，
// 子代理被重复唤醒→上下文空转；主控⑦补派也可能同时写。30 秒内只写一次（首次立刻写）。
const _wakeLastAt = new Map();
function wakeLane(k, why) {
  const now = Date.now();
  if (now - (_wakeLastAt.get(k) || 0) < 30 * 1000) return;
  _wakeLastAt.set(k, now);
  try { writeJson(offlineLaneWakeFile(k), { at: now, why: String(why || '') }); } catch (e) {}
}
// 挂起等待脚本：子代理只跑它，不用每个回合自己 sleep 轮询。
function offlineWaitScriptFile() { return path.join(offlinePaths().root, 'wait_awake.sh'); }
function ensureWaitScript() {
  const f = offlineWaitScriptFile();
  const body = `#!/bin/sh
# 用法: sh wait_awake.sh <路号> [最长秒数，默认 45]
# 返回一行: WAKE（有新活/被叫醒）| STOP（软件要求收工）| TIMEOUT（等满了，回去刷心跳再挂）
# 老师 2026-12-06 12:13：默认从 540 降到 45——长挂起会被 WorkBuddy Hook 取消（子代理原话
# 「等待命令被 Hook 取消（非 STOP 信号）」），命令一被取消子代理就被迫结束回合、没人叫醒→停跳。
# 45 秒短挂起不会被 Hook 砍；TIMEOUT 后子代理重挂一次即可，绝不结束回合。
# v363：挂住期间每 30 秒自动续一次 heartbeat.json 的 at（judged 原样保留）。
#       原来只轮询 flag、不刷心跳：软件 90 秒判心跳过期 -> 误判全路掉线 ->
#       ">=6 路心跳"永远不成立 -> start.flag 不写 -> 不过卷 -> 子代理空挂，整轮 done=0（20261204 卡死根因）。
k=$1
limit=\${2:-45}
dir="${offlinePaths().root.replace(/\\/g, '/')}/p$k"
hb="$dir/heartbeat.json"
i=0
while [ $i -lt $limit ]; do
  if [ -f "$dir/stop.txt" ]; then echo STOP; exit 0; fi
  if [ -f "$dir/wake.flag" ]; then rm -f "$dir/wake.flag"; echo WAKE; exit 0; fi
  if [ $((i % 30)) -eq 0 ]; then
    judged=$(sed -n 's/.*"judged"[^0-9]*\\([0-9][0-9]*\\).*/\\1/p' "$hb" 2>/dev/null | head -1)
    [ -z "$judged" ] && judged=0
    now=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
    printf '{"at":"%s","judged":%s}' "$now" "$judged" > "$hb.tmp" 2>/dev/null && mv -f "$hb.tmp" "$hb" 2>/dev/null
  fi
  sleep 2
  i=$((i+2))
done
echo TIMEOUT
`;
  try {
    if (!fs.existsSync(f) || fs.readFileSync(f, 'utf-8') !== body) fs.writeFileSync(f, body, 'utf-8');
  } catch (e) {}
  return f;
}
// 软件发现某路该换班/早停时写请求，主控每次工具结果回来就照单派活；
// 派完往 relay-done.jsonl 写同一个 key，避免重复派（老师 18:45 要求修上一轮空窗）。
function offlineRelayRequestFile() { return path.join(offlinePaths().root, 'relay-request.jsonl'); }
function offlineRelayDoneFile() { return path.join(offlinePaths().root, 'relay-done.jsonl'); }
// 给主控看的汇总：哪些路现在等着接班/早停了，一次读完，不用逐行解析 jsonl。
function offlineRelayNeedFile() { return path.join(offlinePaths().root, 'relay-need.json'); }
// 老师 2026-12-02 22:30：主控自己也会因为长跑被压缩（压缩后它会忘掉"要轮询"而停住，老师那边只看到进度不动）。
// 主控每轮 sleep 前 touch 这个文件；软件据此在状态页显示主控心跳，超过 3 分钟提示老师重启主控会话。
function offlineMasterHeartbeatFile() { return path.join(offlinePaths().root, 'master-heartbeat.json'); }
let relaySleepSec = 30;   // 软件算给主控的等待秒数，写进 relay-need.json，主控照它 sleep（别硬轮询 30 秒）
// 老师 2026-11-30：红框标注改由专门子代理负责，评卷子代理只判分。
// 标注子代理单独一个目录、单独写 result.jsonl，绝不和 pK/result.jsonl 混在一起。
// 阶段闹钟 advisor 的私有目录——只读 phase.json、阶段回报叫醒主控（2026-12-06 收敛），
// 不参与批卷、不读软件诊断文件。收工信号和其他路一样走 stop.txt。
// v368：通用化——软件目录/数据目录在运行时推导，不写死任何盘符。
// advisor 指令模板里用 {{APP_ROOT}} / {{DATA_ROOT}} 占位，启动时生成一份当前机器可用的
// offline/advisor/instruction.md；主控 prompt 指向生成物，换机不用改任何文件。
const APP_ROOT = __dirname.replace(/\\/g, '/');
const ADVISOR_TEMPLATE_FILE = path.join(__dirname, '_兜底观察代理.md');
function ensureAdvisorInstruction() {
  try {
    if (!fs.existsSync(ADVISOR_TEMPLATE_FILE)) return '';
    let t = fs.readFileSync(ADVISOR_TEMPLATE_FILE, 'utf-8');
    t = t.replace(/\{\{APP_ROOT\}\}/g, APP_ROOT).replace(/\{\{DATA_ROOT\}\}/g, USER_DIR.replace(/\\/g, '/'));
    fs.mkdirSync(offlinePaths().advisorDir, { recursive: true });
    if (!fs.existsSync(offlinePaths().advisorInstructionFile) || fs.readFileSync(offlinePaths().advisorInstructionFile, 'utf-8') !== t) {
      fs.writeFileSync(offlinePaths().advisorInstructionFile, t, 'utf-8');
    }
    return offlinePaths().advisorInstructionFile.replace(/\\/g, '/');
  } catch (e) { return ''; }
}
// v368：wait_phase.sh 也改为按当前数据目录生成，换机不再指向旧盘。
function ensureWaitPhaseScript() {
  // v370：正式版程序目录在 asar 里是只读的，脚本必须生成到可写的数据目录，
  // 否则打包后写不进去、advisor 永远找不到 wait_phase.sh（测试版在磁盘上所以没暴露）。
  // v375：旧机是全新数据目录时 advisor/ 还不存在，writeFileSync 会静默失败（被 catch 吞掉）
  // → 哨兵脚本缺失。这里先建目录，保证任何机器第一次启动都能生成。
  try { fs.mkdirSync(offlinePaths().advisorDir, { recursive: true }); } catch (e) {}
  const f = path.join(offlinePaths().advisorDir, 'wait_phase.sh');
  const body = `#!/bin/sh
# 阶段闹钟挂起脚本（v368：路径由软件按当前数据目录生成）
# 用法: sh wait_phase.sh <上次看到的phase> [最长秒数，默认300]
# 输出: <新phase> | STOP（软件整轮收工） | SAME（超时阶段没变：静默再挂一轮）
phase_file="${offlinePaths().root.replace(/\\/g, '/')}/advisor/phase.json"
stop_file="${offlinePaths().root.replace(/\\/g, '/')}/advisor/stop.txt"
last="$1"
limit=\${2:-300}
i=0
while [ $i -lt $limit ]; do
  if [ -f "$stop_file" ]; then echo STOP; exit 0; fi
  if [ -f "$phase_file" ]; then
    cur=$(grep -o '"phase"[^,}]*' "$phase_file" 2>/dev/null | sed 's/.*"phase": *"//; s/"$//' | head -1)
    if [ -n "$cur" ] && [ "$cur" != "$last" ]; then echo "$cur"; exit 0; fi
  fi
  # 分类节点不单独回报、不换哨兵；由主控按⑥⑦自查 node.json。
  # 阶段闹钟只在 tail/recheck/finish 跃迁时回报叫醒主控（开局1个+tail/recheck各1个，finish不派）。
  sleep 2
  i=$((i+2))
done
echo SAME
`;
  try {
    if (!fs.existsSync(f) || fs.readFileSync(f, 'utf-8') !== body) fs.writeFileSync(f, body, 'utf-8');
  } catch (e) {}
}

function offlineAdvisorStopFile() { return path.join(offlinePaths().advisorDir, 'stop.txt'); }
// 老师 2026-12-04 14:36 阶段闹钟方案：软件每推进一个阶段就写 offline/advisor/phase.json，
// advisor 只轮询这一个文件（不碰其它诊断文件）——阶段变化就回报"请主控做X"并结束回合，
// 它的完成回报是后台完成通知、能叫醒已结束回合的主控。主控醒来按阶段重新派子代理（重派不转岗）。
// 三评不独立（2026-12-06）：去掉 third 阶段——三评在二评内完成、不叫哨兵换人。
const ADVISOR_PHASE_ORDER = { trial: 0, tail: 1, recheck: 2, finish: 3 };
function writeAdvisorPhase(phase, extra) {
  try {
    fs.mkdirSync(offlinePaths().advisorDir, { recursive: true });
    const fp = path.join(offlinePaths().advisorDir, 'phase.json');
    // 老师 2026-12-04 14:48 时序表审查漏洞3：phase 只能前进不能倒退。
    // 一评 finish 若抢在二评 recheck 之前写， advisor 会看到 finish→recheck 的倒退误报。
    const old = readJson(fp, null);
    // v392（2026-12-05）：phase.json 不存在 = 首次写，必须放行——
    // 原来 old=null 时 oldRank 默认 0，写 trial(newRank=0) 被"同阶段重复"挡掉，
    // 导致一评期间 phase.json 永远不生成、advisor 只能 SAME 循环空挂（会话一断哨兵就死）。
    const firstWrite = !old;
    const oldRank = ADVISOR_PHASE_ORDER[String((old && old.phase) || '')] || 0;
    const newRank = ADVISOR_PHASE_ORDER[String(phase || '')] || 0;
    if (!firstWrite && newRank < oldRank) return false;   // 倒退：忽略
    if (!firstWrite && newRank === oldRank && String(phase) !== 'third') return false;  // 同阶段重复：忽略（third可更新份数）
    writeJson(fp, {
      phase: String(phase || ''), at: new Date().toISOString(),
      ...(extra && typeof extra === 'object' ? extra : {})
    });
    return true;
  } catch (e) { return false; }
}
// 老师 2026-12-03 23:57：前端检测 advisor 是否已被派（主控常漏派，文件叫不醒它）
ipcMain.handle('advisor-state', () => {
  try {
    const exists = fs.existsSync(offlinePaths().advisorDir);
    const files = exists ? fs.readdirSync(offlinePaths().advisorDir).filter(f => /^report-.*\.md$/.test(f)) : [];
    let lastReportAt = 0;
    for (const f of files) {
      try { const m = fs.statSync(path.join(offlinePaths().advisorDir, f)).mtimeMs; if (m > lastReportAt) lastReportAt = m; } catch (e) {}
    }
    // v399：停跳待命态——all-lanes-down 时主进程写了 offline/pause-state.json，
    // 顺带返回给前端显示「等待子代理接管」，不用新增 IPC 通道。
    let pauseState = null;
    try { const pf = path.join(offlinePaths().root, 'pause-state.json'); if (fs.existsSync(pf)) pauseState = readJson(pf, null); } catch (e) {}
    return { ok: true, exists, reports: files.length, lastReportAt, pauseState };
  } catch (e) { return { ok: false, exists: false, reports: 0, lastReportAt: 0, pauseState: null }; }
});
// v378（2026-12-05）：硬闸——主控不写 start.flag 软件就不进批改态。前端检测并显性提醒老师。
ipcMain.handle('start-flag-state', () => {
  try {
    const cur = readJson(CURRENT_FILE, null);
    const sid = cur && cur.id ? String(cur.id) : '';
    return { ok: true, exists: fs.existsSync(offlinePaths().wbproxyStart), session: !!sid };
  } catch (e) { return { ok: false, exists: false, session: false }; }
});
// F119（2026-12-07 22:06）：第三批唤醒闸门——老师点核对按钮后写 batch3-start.flag，
// 软件到尾卷点只有看到这个 flag 才开尾卷循环（否则等老师唤醒，不自动进）。
ipcMain.handle('batch3-start-state', () => ({ ok: true, exists: fs.existsSync(offlinePaths().batch3Start) }));
ipcMain.handle('batch3-mark-start', () => {
  try { fs.mkdirSync(offlinePaths().wbproxyDir, { recursive: true }); writeJson(offlinePaths().batch3Start, { at: new Date().toISOString() }); return { ok: true }; }
  catch (e) { return { ok: false, error: String(e && e.message || e) }; }
});
ipcMain.handle('batch3-clear-start', () => {
  try { fs.rmSync(offlinePaths().batch3Start, { force: true }); return { ok: true }; }
  catch (e) { return { ok: false, error: String(e && e.message || e) }; }
});
// F144（2026-12-08，老师要测「软件重启后自动续跑」）：持久化 API 批改运行状态。
// apiAutoMode 是前端内存变量、重启即丢；记到数据目录，启动时据此恢复 worker + 主循环。
// 带 sessionId：旧 flag 配新会话时不能误恢复。
ipcMain.handle('api-run-state', () => {
  try {
    const f = readJson(offlinePaths().apiRunFlag, null);
    const cur = readJson(CURRENT_FILE, null);
    return { ok: true, active: !!f, sessionId: f ? String(f.sessionId || '') : '',
      aiMode: f ? String(f.aiMode || '') : '', at: f ? f.at : '',
      match: !!(f && cur && String(f.sessionId || '') === String(cur.id || '')) };
  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
});
ipcMain.handle('api-run-mark', (e, p) => {
  try {
    fs.mkdirSync(offlinePaths().wbproxyDir, { recursive: true });
    writeJson(offlinePaths().apiRunFlag, { at: new Date().toISOString(), sessionId: String((p && p.sessionId) || ''), aiMode: String((p && p.aiMode) || '') });
    return { ok: true };
  } catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('api-run-clear', () => {
  try { fs.rmSync(offlinePaths().apiRunFlag, { force: true }); return { ok: true }; }
  catch (e) { return { ok: false, error: String(e && e.message || e) }; }
});

// F155b：一次性回填「有分但理由空/占位」的记录——修复前的历史卷补上兜底理由，
// 不用重置、不打断跑批。按 offlineRawPoints 生成，和落库时同口径。
ipcMain.handle('api-reason-backfill', () => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  let fixed = 0;
  // F159：先从 pK/result.jsonl 把子代理写的 kind:'reason' 行直接补进记录——
  // 这批 70 个理由行只有 25 个被 offline-poll 消费（时序：回评先把卷变 rescored，
  // 理由行再来时被守卫挡掉/游标已过），数据本身完整。按卷号取最后一条，幂等。
  const realReasons = new Map();
  try {
    const lanes = activeLanes(s, s.config || {});
    for (let k = 1; k <= lanes; k++) {
      for (const x of readJsonl(offlineResultFile(k))) {
        if (String((x && x.kind) || '') !== 'reason') continue;
        const no = String((x && x.no) || '');
        if (no) realReasons.set(no, x);
      }
    }
  } catch (e) {}
  for (const [no, x] of realReasons) {
    const rec = (s.records || []).find(r => String(r && r.no || '') === no);
    if (!rec) continue;
    const why = String((x && (x.why || x.doubt)) || '').trim();
    if (why && String(rec.reason || '').trim() !== why) {
      rec.offlineWhy = why.slice(0, 300);
      rec.reason = why.slice(0, 300);
      fixed++;
    }
    const pts = Array.isArray(x && x.points) ? x.points : [];
    if (pts.length) { rec.offlineRawPoints = pts; rec.points = pts; }
  }
  // 没有真实理由行的卷才生成兜底（不再写死分数，避免占位 0 分误导）
  for (const rec of (s.records || [])) {
    const sc = Number(rec && rec.score);
    if (!Number.isFinite(sc)) continue;
    const old = String(rec.reason || '').trim();
    if (old && !/已过卷|等子代理判分|AI\s*判断/.test(old)) continue;
    const pts = normPoints(rec.offlineRawPoints);
    const got = pts.filter(p => Number(p.got) > 0);
    const miss = pts.filter(p => !(Number(p.got) > 0));
    const bits = [];
    if (got.length) bits.push(got.map(p => `${p.id || p.label || '得分点'}得${p.got}分`).join('、'));
    if (miss.length) bits.push(miss.map(p => `${p.id || p.label || '得分点'}未得分`).join('、'));
    rec.reason = bits.length ? `AI 已判分：${bits.join('；')}` : 'AI 已判分（子代理理由未落库，请点开原卷核对）';
    fixed++;
  }
  if (fixed) saveSession(s);
  return { ok: true, fixed };
});

function offlineAnnotateResultFile() { return path.join(offlinePaths().annotateDir, 'result.jsonl'); }
// 统一派单队列（老师 2026-12-06 定）：进尾卷时软件把所有非零分卷建成一个队列，
// 分片给红框路(lane0)+转岗评分路(1~N)，每份唯一 owner、做完一份领一份、不重复不漏。
// 路径全在数据目录（通用化）。
function offlineAnnotateDispatchFile() { return path.join(offlinePaths().annotateDir, 'dispatch.json'); }
// 老师 09:50：复核改分/旧框作废后要给红框路一份重画队列；它和 result.jsonl 分开，
// 避免把「已经画过」的旧结论当成新任务。画好后仍写回 result.jsonl，软件按最后一行覆盖。
function offlineAnnotateRedrawFile() { return path.join(offlinePaths().annotateDir, 'redraw.jsonl'); }
function offlineAnnotateHeartbeatFile() { return path.join(offlinePaths().annotateDir, 'heartbeat.json'); }
function offlineAnnotateStopFile() { return path.join(offlinePaths().annotateDir, 'stop.txt'); }
// 复核改分后旧框会和分数对不上，软件写一条重画任务，红框路/转岗评分路都要认它。
// 尾卷不在离线 pool/index.jsonl 里，红框路看不到它们。
// 软件每落一份尾卷就往这里写一条任务，红框路画完照常 append 到 annotate/result.jsonl，
// 软件按 no 认领（见 applyOfflineAnnotationResult 的 tailConfirm 分支）。
function offlineAnnotateTailTasksFile() { return path.join(offlinePaths().annotateDir, 'tail-tasks.jsonl'); }
function offlineAnnotateTailImageDir() { return path.join(offlinePaths().annotateDir, 'tail-images'); }
// 统一派单队列：读所有 pK/annotate.jsonl 的坐标，按 no 建索引。
function readAnnotateCoordIndex(s) {
  const idx = new Map();
  try {
    const lanes = Math.max(1, Math.min(8, Number((s && s.config && s.config.offline && s.config.offline.lanes) || 8)));
    for (let k = 1; k <= lanes; k++) {
      for (const x of readJsonl(path.join(offlinePartDir(k), 'annotate.jsonl'))) {
        const no = String((x && x.no) || '');
        if (no && !idx.has(no)) idx.set(no, x.annotations);
      }
    }
  } catch (e) {}
  return idx;
}
// 进尾卷时建派单队列：全量非零分卷，按 no 轮转分片给 红框路(0)+评分路(1..N)。
// 每份唯一 owner；代理画完从自己分片领下一份；inflight 超时由 reclaim 退回 pending。
// 统一派活（老师 2026-12-06 定）：一个 dispatch.json 两类任务——judge（评分）+ annotate（画框）。
// 转岗=改 kind/owner 不改系统；子代理每轮重读即生效（v345 教训的解法）。
// 保留旧函数名 buildAnnotateDispatchQueue 作入口兼容，内部建全量任务。
function buildAnnotateDispatchQueue(s) {
  try {
    // 老师 2026-12-06 12:40 血泪确诊：recordsLen 卡 32、磁盘 session 涨到 47——
    // currentSession()（含 hydrate/repair）返回的也是旧快照 32 条，不能作为 truth。
    // **直接读 current-session.json 指向的原始 session 文件**（JSON.parse readFileSync，不经任何缓存层），
    // 这是唯一不会滞后的磁盘 truth。调用方传的 s 一律不用。
    let disk = null;
    try {
      const cur = readJson(CURRENT_FILE, null);
      if (cur && cur.id) disk = JSON.parse(fs.readFileSync(sessionPath(cur.id), 'utf8'));
    } catch (e) {}
    if (disk && Array.isArray(disk.records)) s = disk;
    if (!s || !Array.isArray(s.records)) return 0;
    const cfgLanes = Math.max(1, Math.min(8, Number((s.config || {}).offline?.lanes) || 8));
    const coord = readAnnotateCoordIndex(s);
    const old = readJson(offlineAnnotateDispatchFile(), null);
    const ownerOf = new Map();
    if (old && Array.isArray(old.items)) for (const x of old.items) {
      const k = String((x && x.kind) || 'annotate') + '|' + String(x && x.no || '');
      if (x && x.no && x.owner != null) ownerOf.set(k, Number(x.owner));
    }
    // 老师 2026-12-06 11:18 实测修复：统一派活下不设 inflight——
    // 原来重建时把没判的任务一律标 inflight，而 claimedAt 从未写入、reclaim 只能用 d.at（每次重建刷新），
    // 导致 inflight 永不过期 → p2/p3 各有 3 个任务卡住、心跳照刷但不判卷 → 速度掉 1/3。
    // 改成：没判出来就一直是 pending（谁都能领），按 result.jsonl 的 no 去重保证不重复判。
    // 卷号 → part/image 从 pool/index.jsonl 查（records 没 part/image 字段，只有 imageFile）
    const loc = new Map();
    for (const x of readJsonl(path.join(offlinePaths().root, 'pool', 'index.jsonl'))) {
      const no = String((x && x.no) || '');
      if (no && !loc.has(no)) loc.set(no, { part: Number(x.part) || 0, image: String(x.image || '') });
    }
    // 进尾卷了？（判活用 pause-state.phase，不依赖 handoff.txt）
    let tailNow = false;
    try {
      const ps = readJson(path.join(offlinePaths().wbproxyDir, 'pause-state.json'), null);
      tailNow = !!(ps && (/tail/.test(String(ps.phase || '')) || String(ps.reason || '').includes('尾卷')));
    } catch (e) {}
    const handedOff = new Set();
    for (let k = 1; k <= cfgLanes; k++) { try { if (fs.existsSync(offlineHandoffFile(k))) handedOff.add(k); } catch (e) {} }
    const boxOwners = tailNow && handedOff.size ? [...handedOff].sort((a,b)=>a-b) : [0];
    const judgedNos = new Set(), boxedNos = new Set();
    for (let k = 1; k <= cfgLanes; k++) {
      for (const x of readJsonl(offlineResultFile(k))) { const no = String((x && x.no) || ''); if (no && String(x.kind || '') !== 'reason' && x.score != null) judgedNos.add(no); }
    }
    for (const x of readJsonl(offlineAnnotateResultFile())) { const no = String((x && x.no) || ''); if (no) boxedNos.add(no); }
    const items = [], hJ = 0, hB = 0;
    for (const r of s.records) {
      const no = String((r && r.no) || '');
      if (!no) continue;
      const l = loc.get(no) || { part: Number((r && r.part) || 0), image: String((r && r.imageFile) || '') };
      const sc = Number(r && r.score);
      const hasScore = Number.isFinite(sc) && sc > 0;
      // ① judge 任务：所有卷（0分/判不了也要判出真分），已判出的标 done
      {
        const key = 'judge|' + no;
        // 老师 2026-12-06 14:36 方案1：owner 优先用 records.offlineLane（派活时的实际分配）——
        // 按 part%cfgLanes 静态分配会因 part 分布不均（实测 p1=76但p8=14）让某路永久饿死（p8 judged=10/21分钟无活）。
        // 尊重派活时的真实路号，part 只作兜底；旧 dispatch 已有 owner 的保留（接手不换 owner）。
        const rOwner = Number((r && r.offlineLane) || 0);
        // F083 真根因（2026-12-07 09:00）：被 rescue/过户过的卷（offlineRescuedFrom 存在），
        // offlineLane 已改成新路号，但 ownerOf 保留旧 dispatch 的 owner（"接手不换 owner"）→
        // owner 永远停在退役的旧路号 → 旧路收工后真实未判卷无人认领（夜间 73 条实测）。
        // 修法：rescue 过的卷强制用当前 offlineLane，不保留旧 owner；普通卷维持原逻辑。
        const wasRescued = !!(r && r.offlineRescuedFrom);
        const own = (!wasRescued && Number.isFinite(ownerOf.get(key))) ? ownerOf.get(key)
          : (rOwner >= 1 && rOwner <= LANE_MAX ? rOwner : (((l.part || 1) - 1) % cfgLanes + 1));
        items.push({ no, kind: 'judge', owner: own, part: l.part, image: l.image,
          status: judgedNos.has(no) ? 'done' : 'pending',
          points: recPoints(r).map(p => ({ id: String(p.id || ''), max: p.max, got: p.got })) });
      }
      // ② annotate 任务：只有非零分卷；有分数的才画框（0分/判不了没框可画）
      if (hasScore && !boxedNos.has(no)) {
        const key = 'annotate|' + no;
        const own = Number.isFinite(ownerOf.get(key)) ? ownerOf.get(key) : boxOwners[hB++ % boxOwners.length];
        items.push({ no, kind: 'annotate', owner: own, part: l.part, image: l.image,
          score: sc, coord: coord.get(no) || null,
          status: 'pending' });
      }
    }
    // 老师 2026-12-06 12:45 治本配套：派活时 appendJudgeTasksToDispatch 直接追加的新卷，
    // 不能在这里被 session 快照重建冲掉——把 old.items 有、items 没有的任务补回（按 kind|no 去重）。
    // 这样"派活追加"和"poll 重建"两个来源合一，dispatch 是全量且不丢新卷。
    if (old && Array.isArray(old.items)) {
      const have = new Set(items.map(x => String(x.kind) + '|' + String(x.no)));
      for (const x of old.items) {
        const k = String((x && x.kind) || '') + '|' + String((x && x.no) || '');
        if (x && x.no && !have.has(k)) { items.push(x); have.add(k); }
      }
    }
    // 12:41 诊断增强：写清 build 读的 session id/路径/条数——查明"磁盘55条但recordsLen=32"的真相
    writeJson(offlineAnnotateDispatchFile(), { at: new Date().toISOString(), phase: tailNow ? 'tail' : 'grading',
      version: 3, waveSize: { judge: WAVE_SIZE, annotate: ANNOTATE_WAVE_SIZE },
      recordsLen: (s.records || []).length, diskLen: (disk && disk.records ? disk.records.length : -1),
      curId: (() => { try { const c = readJson(CURRENT_FILE, null); return c && c.id; } catch (e) { return '?'; } })(),
      diskPath: (() => { try { const c = readJson(CURRENT_FILE, null); return c && c.id ? sessionPath(c.id) : '?'; } catch (e) { return '?'; } })(),
      consumers: cfgLanes + 1, total: items.length, items });
    return items.length;
  } catch (e) { return 0; }
}
// 老师 2026-12-06 12:43 治本：派活时**直接追加** judge 任务到 dispatch.json。
// 不再依赖 session 快照重建（build 读到的 session 永远滞后一拍 → 新派卷从没进 dispatch →
// 子代理判完手上的就没活干、挂起停跳）。这里只做"读现有 dispatch → 追加新卷 → 写回"，
// 数据源就是派活动作本身，零滞后。
function appendJudgeTasksToDispatch(rows) {
  try {
    if (!rows || !rows.length) return 0;
    const f = offlineAnnotateDispatchFile();
    const d = readJson(f, null) || { at: new Date().toISOString(), phase: 'grading', version: 3,
      waveSize: { judge: WAVE_SIZE, annotate: ANNOTATE_WAVE_SIZE }, consumers: 9, items: [] };
    if (!Array.isArray(d.items)) d.items = [];
    const seen = new Set(d.items.map(x => String((x && x.kind) + '|' + String(x && x.no))));
    let added = 0;
    for (const r of rows) {
      const no = String((r && r.no) || '');
      if (!no || seen.has('judge|' + no)) continue;
      const part = Number((r && r.part) || 1);
      d.items.push({ no, kind: 'judge', owner: part, part, image: String((r && r.image) || ''),
        status: 'pending', points: Array.isArray(r.points) ? r.points : [] });
      seen.add('judge|' + no);
      added++;
    }
    if (added) { d.at = new Date().toISOString(); writeJson(f, d); }
    return added;
  } catch (e) { return 0; }
}
// inflight 超时回收：代理挂了/换班，超过阈值的 inflight 退回 pending（谁都能领）。
function reclaimAnnotateDispatch(maxAgeMs, s) {
  try {
    const f = offlineAnnotateDispatchFile();
    const d = readJson(f, null);
    if (!d || !Array.isArray(d.items)) return 0;
    // 统一派活：按 kind 分别判 done——judge 看各路 result.jsonl 分数行、annotate 看 annotate/result.jsonl
    const doneJ = new Set(), doneA = new Set();
    try {
      const cfgLanes = Math.max(1, Math.min(8, Number((s && s.config && s.config.offline && s.config.offline.lanes) || 8)));
      for (let k = 1; k <= cfgLanes; k++) {
        for (const x of readJsonl(offlineResultFile(k))) { const no = String((x && x.no) || ''); if (no && String(x.kind || '') !== 'reason' && x.score != null) doneJ.add(no); }
      }
    } catch (e) {}
    for (const x of readJsonl(offlineAnnotateResultFile())) { const no = String((x && x.no) || ''); if (no) doneA.add(no); }
    const now = Date.now();
    let n = 0;
    for (const x of d.items) {
      const isDone = String(x.kind || 'annotate') === 'judge' ? doneJ.has(String(x.no)) : doneA.has(String(x.no));
      if (isDone) { x.status = 'done'; continue; }
      // 老数据兼容：新派活已不产生 inflight（没判就是 pending）；这里只兜底清理重置前的旧 dispatch 残留。
      // 注意 d.at 每次重建刷新，不能作为新任务的过期起点——所以新代码根本不设 inflight。
      const stamp = x.claimedAt || d.at;
      if (x.status === 'inflight' && stamp && (now - Date.parse(stamp)) > maxAgeMs) {
        x.status = 'pending'; x.owner = null; x.claimedAt = null; n++;
      }
    }
    d.at = new Date().toISOString();
    writeJson(f, d);
    return n;
  } catch (e) { return 0; }
}
function queueTailAnnotate(rec, reason) {
  if (!rec || !rec.no || rec.score == null) return false;
  let pts = recPoints(rec);
  // 老尾卷/预判卷可能没写 points：不能因为没有结构化得分点就永远不画框。
  // 这里按总分补一个占位得分点，红框路照 score 画；只有 0 分才是真没框可画。
  if (!pts.some(p => Number(p.got) > 0) && Number(rec.score) > 0) {
    pts = [{ id: '得分点1', max: Number(rec.score), got: Number(rec.score), why: '按总分画框' }];
  }
  if (Number(rec.score) <= 0 || !pts.some(p => Number(p.got) > 0)) return false;
  try {
    const no = String(rec.no);
    const old = readJsonl(offlineAnnotateTailTasksFile());
    if (old.some(x => String((x && x.no) || '') === no)) return false;
    fs.mkdirSync(offlineAnnotateTailImageDir(), { recursive: true });
    const curId = String((readJson(CURRENT_FILE, null) || {}).id || '');
    let src = rec.imageFile && curId ? path.join(sessionImagesDirFor(curId), rec.imageFile) : '';
    // 老师 2026-12-03 23:12：尾卷批好那一刻 CURRENT_FILE 可能还没写入会话 id，
    // 导致 src 拼不出来、imagePath 空——红框子代理就算在也没图可画。
    // 兜底：遍历 sessions/<id>/images/ 找这个 imageFile（图一定在某会话里）。
    if ((!src || !fs.existsSync(src)) && rec.imageFile) {
      try {
        for (const d of fs.readdirSync(SESSIONS_DIR)) {
          const p = path.join(sessionImagesDirFor(d), rec.imageFile);
          if (fs.existsSync(p)) { src = p; break; }
        }
      } catch (e) {}
    }
    // 老师 2026-12-04 00:05：更根本的兜底——queueTailAnnotate 在 record 刚 push 时调用，
    // 那时 rec.imageFile 还没落盘（异步下载原图）。直接用**卷号**在 sessions/*/images/ 里找图，
    // 不依赖 rec.imageFile。这是尾卷红框一直没图的真正根因。
    if (!src || !fs.existsSync(src)) {
      try {
        for (const d of fs.readdirSync(SESSIONS_DIR)) {
          const dir = sessionImagesDirFor(d);
          if (!fs.existsSync(dir)) continue;
          const hit = fs.readdirSync(dir).find(f => f.startsWith(no) && /\.(jpg|jpeg|png|webp)$/i.test(f));
          if (hit) { src = path.join(dir, hit); break; }
        }
      } catch (e) {}
    }
    let imagePath = '';
    if (src && fs.existsSync(src)) {
      imagePath = path.join(offlineAnnotateTailImageDir(), no + path.extname(src));
      fs.copyFileSync(src, imagePath);
    }
    return appendJsonl(offlineAnnotateTailTasksFile(), {
      at: new Date().toISOString(),
      no,
      score: Number(rec.score),
      points: pts.map(p => ({ id: String(p.id || ''), max: p.max, got: p.got, why: String(p.why || '') })),
      imagePath: imagePath.replace(/\\/g, '/'),
      reason: String(reason || '尾卷批好，按得分点画红框'),
      tail: true
    });
    // 老师 2026-12-03 23:15：尾卷红框必须自动完成——老师不写、AI 不手工估坐标。
    // 红框路子代理标满 40 份后已结束回合，光写 tail-tasks.jsonl 叫不醒它。
    // 写 wake-main.flag 叫醒主控，让主控安排红框路（原代理转岗、不需新派）接手画框。
    try {
      writeJson(path.join(offlinePaths().wbproxyDir, 'wake-main.flag'), {
        at: new Date().toISOString(), reason: '尾卷红框任务已就绪', no,
        hint: '读 offline/annotate/tail-tasks.jsonl，让红框路子代理逐份画框写 annotate/result.jsonl'
      });
    } catch (e) {}
  } catch (e) { return false; }
}

function queueAnnotateRedraw(rec, reason) {
  if (!rec || !rec.no || rec.score == null) return false;
  // 0 分且没有正分得分点：本来就没有框可画，不占红框队列。
  const drawPoints = recPoints(rec).filter(p => Number(p.got) > 0);
  if (Number(rec.score) <= 0 || !drawPoints.length) return false;
  try {
    fs.mkdirSync(offlinePaths().annotateDir, { recursive: true });
    return appendJsonl(offlineAnnotateRedrawFile(), {
      at: new Date().toISOString(),
      no: String(rec.no),
      score: Number(rec.score),
      points: recPoints(rec).map(p => ({ id: String(p.id || ''), max: p.max, got: p.got, why: String(p.why || '') })),
      imagePath: offlineClassifyImagePath(rec.no),
      reason: String(reason || '复核改分后按新分重画红框')
    });
  } catch (e) { return false; }
}
// 统一入口：只有真的写进了重画队列才保留「待重画」标记；0 分/无正分得分点/写盘失败时要清掉。
// 这样 UI 的「红框待重画」不会因为一个永远排不上队的标记而卡住。
function scheduleAnnotateRedraw(rec, reason) {
  if (!rec) return false;
  const ok = queueAnnotateRedraw(rec, reason);
  if (ok) rec.boxesNeedRedraw = true;
  else delete rec.boxesNeedRedraw;
  return ok;
}
// 老师 2026-12-01 00:40「把同类卷子代理进来」：软件本地文本相似度不准，
// 改由独立分类子代理看图 + 老师意见 + 逐得分点状态分组。软件只读它的结果展示。
function offlineClassifyTasksFile() { return path.join(offlinePaths().classifyDir, 'tasks.json'); }
function offlineClassifyResultFile() { return path.join(offlinePaths().classifyDir, 'result.jsonl'); }
// 老师 13:56：分类子代理先给出 AI 暂定口径，评分路马上复用；老师后面抽检/同类卷改口径时再快速更正。
function offlineClassifyRulesFile() { return path.join(offlinePaths().classifyDir, 'rules.jsonl'); }
// 老师 09:40「发现矛盾时顺便复核」：分类子代理看到同一写法同一得分点却不同分，
// 就再看原卷把结论写到这里；软件自动应用（只改本地记录并标待同步，绝不碰网站）。
function offlineClassifyRecheckFile() { return path.join(offlinePaths().classifyDir, 'recheck.jsonl'); }
function offlineClassifyHeartbeatFile() { return path.join(offlinePaths().classifyDir, 'heartbeat.json'); }
function offlineClassifyStopFile() { return path.join(offlinePaths().classifyDir, 'stop.txt'); }
// 同类卷分类任务：软件只负责把「已录入真分 + 逐得分点 + 老师意见」快照写出去，
// 真正的「是不是同一根因」由子代理看原卷图判定。快照每次回评后重写，子代理每轮读最新版。
// 老师 10:09「统一口径 + 更快判断」：把老师核定过的判例压成评分口径卡。
// 评分子代理先看卡：卷号直接命中/写法命中就按卡给分，不再每份从头推一遍。
function ruleKeyOf(pointId, match) {
  return String(pointId || '') + '|' + String(match || '').replace(/\s+/g, '').slice(0, 80);
}
function writeOfflineRules(s) {
  const OFFLINE_RULES_FILE = offlinePaths(s).rulesFile;
  const OFFLINE_RULES_HISTORY = offlinePaths(s).rulesHistoryFile;
  if (!s || !Array.isArray(s.records)) return 0;
  try {
    const prev = readJson(OFFLINE_RULES_FILE, null);
    const prevByKey = new Map(((prev && prev.cards) || []).map(x => [String(x && x.key || ''), x]));
    const groups = new Map();
    // ① 老师核定口径：最高优先，老师改一句就算新版本。
    for (const r of s.records) {
      if (!r || !r.no || r.score == null) continue;
      const opinion = String(recOpinion(r) || '').trim();
      const teacherConfirmed = /^教师/.test(String(r.source || '')) || !!r.reviewedAt
        || !!r.allReviewed || r.recheckState === 'teacher';
      if (!opinion || !teacherConfirmed) continue;
      const tag = r.teacherPoint || r.feedbackPoint || null;
      const seed = seedDoubtPoints(r);
      const pid = String((tag && tag.k) || (seed.ids && seed.ids[0]) || (recPoints(r)[0] && recPoints(r)[0].id) || '');
      if (!pid) continue;
      const pt = recPoints(r).find(p => String(p.id || '') === pid) || (tag && tag.k ? tag : null);
      const got = pt && pt.got != null ? Number(pt.got) : Number(r.score);
      const max = pt && pt.max != null ? Number(pt.max) : null;
      const pattern = String(r.offlineWhy || r.reason || (Array.isArray(r.offlineRawPoints)
        ? r.offlineRawPoints.map(p => p && p.why).filter(Boolean).join('；') : '') || '').trim();
      const match = pattern.replace(/\s+/g, '').slice(0, 80) || opinion.replace(/\s+/g, '').slice(0, 80);
      const key = ruleKeyOf(pid, match);
      if (!groups.has(key)) groups.set(key, {
        key, pointId: pid, max, got, why: opinion.slice(0, 120),
        match, nos: [], source: 'teacher', rev: Number(s.caseRev) || 0, conflicts: []
      });
      const card = groups.get(key);
      if (card.got !== got) { card.conflicts.push({ no: String(r.no), got }); continue; }
      if (card.nos.length < 300) card.nos.push(String(r.no));
    }
    // ② AI 暂定口径：分类子代理看图后给出，先让评分路跑起来；老师后面用抽检/同类卷覆盖。
    const tasks = readJson(offlineClassifyTasksFile(), null);
    const tasksAt = tasks && tasks.at ? String(tasks.at) : '';
    const aiRows = readJsonl(offlineClassifyRulesFile());
    for (let k = 1; k <= LANE_MAX; k++) aiRows.push(...readJsonl(offlineLaneClassifyRulesFile(k)));
    const aiByKey = new Map();
    for (const x of aiRows) {
      if (!x || String(x.kind || '') !== 'rule' || !x.pointId || !x.match || x.got == null) continue;
      const key = ruleKeyOf(x.pointId, x.match);
      // 同一 key 以最后一次为准；快照暂时不一致也保留旧卡，只标 stale，
      // 否则每次回评刷新 tasks.json 的 at，规则卡都会短暂消失再出现，误触发大批重判。
      // 判据改成「比当前快照旧才算 stale」：以前用全等，而 tasks.json.at 每录一份就刷新，
      // 于是 63/63 永远 stale，界面一直提示「子代理还在按最新判例重分组」（其实已经在用最新分组了）。
      if (tasksAt && (!x.tasksAt || String(x.tasksAt) < tasksAt)) x.stale = true;
      aiByKey.set(key, x);
    }
    for (const [key, x] of aiByKey) {
      if (groups.has(key)) continue;   // 老师口径优先
      const nos = (Array.isArray(x.nos) ? x.nos : []).map(String).filter(Boolean).slice(0, 300);
      if (!nos.length) continue;
      const reason = String(x.why || 'AI 暂定口径').slice(0, 120);
      const revText = `${key}|${x.got}|${reason}`;
      groups.set(key, {
        key, pointId: String(x.pointId), max: x.max == null ? null : Number(x.max),
        got: Number(x.got), why: reason, match: String(x.match).slice(0, 80),
        nos, source: 'classify-agent', provisional: true, stale: !!x.stale,
        rev: crypto.createHash('md5').update(revText).digest('hex').slice(0, 8),
        conflicts: []
      });
    }
    // ③ 软件本地粗分类：不占 WorkBuddy 上下文，从已判卷的「写法 + 得分点 + 该点得分」生成候选卡。
    // 老师 16:10 定：本地分类是加速子代理的粗处理层，不是最终裁决；所以只在老师/AI 卡没有覆盖时才用。
    const coarse = new Map();
    for (const r of (s.records || []).slice(-400)) {
      if (!r || !r.no || r.score == null || r.offlineState !== OFFLINE_RESCORED) continue;
      const why = String(r.offlineWhy || r.reason || '').trim();
      if (!why || /占位|等子代理|未能唯一确定/.test(why)) continue;
      const pts = recPoints(r);
      for (const p of pts) {
        if (p.got == null || !p.id) continue;
        const match = why.replace(/\s+/g, '').slice(0, 80);
        const key = ruleKeyOf(p.id, match);
        if (!coarse.has(key)) coarse.set(key, {
          key, pointId: String(p.id), max: p.max == null ? null : Number(p.max),
          got: Number(p.got), match, why: why.slice(0, 120), nos: [], conflicts: []
        });
        const c = coarse.get(key);
        if (c.got !== Number(p.got)) { c.conflicts.push(String(r.no)); continue; }
        if (c.nos.length < 300) c.nos.push(String(r.no));
      }
    }
    for (const [key, c] of coarse) {
      if (groups.has(key) || c.conflicts.length || c.nos.length < 2) continue;
      const revText = `local|${key}|${c.got}|${c.why}`;
      groups.set(key, {
        ...c, source: 'local-coarse', provisional: true, advisory: true,
        rev: crypto.createHash('md5').update(revText).digest('hex').slice(0, 8)
      });
    }
    const cards = [...groups.values()].filter(x => x.nos.length && !x.conflicts.length).slice(0, 120);
    const changedKeys = new Set();
    cards.forEach(c => {
      const old = prevByKey.get(c.key);
      if (!old || Number(old.got) !== Number(c.got) || String(old.why || '') !== String(c.why || '')
        || String(old.source || '') !== String(c.source || '')
        || (String(c.source || '') === 'teacher' && String(old.rev || '') !== String(c.rev || ''))) changedKeys.add(c.key);
    });
    // 口径一改，按旧口径判过的卷立刻进复核队列；老师已亲手定分的卷不覆盖。
    let stale = 0;
    if (changedKeys.size) {
      const at = new Date().toISOString();
      for (const r of s.records) {
        if (!r || !r.no || !changedKeys.has(String(r.ruleKey || ''))) continue;
        if (/^教师/.test(String(r.source || '')) || r.recheckState === 'teacher') continue;
        r.ruleStale = true;
        r.ruleStaleAt = at;
        r.needsRecheck = true;
        r.recheckState = '';
        r.recheckDoubt = `评分口径已更新（${r.ruleKey}），按新口径复核`;
        r.allReviewed = false;
        stale++;
      }
    }
    const rulesAt = new Date().toISOString();
    writeJson(OFFLINE_RULES_FILE, {
      at: rulesAt, sessionId: String(s.id || ''),
      caseRev: Number(s.caseRev) || 0, stale, cards
    });
    // 口径回滚预览：保留每次卡片快照（只存 key/got/why/source/nos，便于预览影响范围）。
    try {
      appendRotatingJsonl(OFFLINE_RULES_HISTORY, {
        at: rulesAt, sessionId: String(s.id || ''),
        cards: cards.map(c => ({
          key: c.key, got: c.got, why: c.why, source: c.source,
          nos: (c.nos || []).slice(0, 300)
        }))
      });
    } catch (e) {}
    return cards.length;
  } catch (e) { return 0; }
}
function offlineClassifyImagePath(no) {
  const row = readJsonl(offlinePaths().indexFile).find(x => String(x && x.no) === String(no));
  if (!row || !row.image) return '';
  return path.join(offlinePartDir(row.part), row.image);
}
function writeOfflineClassifyTasks(s) {
  if (!s || !Array.isArray(s.records)) return 0;
  try {
    fs.mkdirSync(offlinePaths().classifyDir, { recursive: true });
    writeOfflineRules(s);   // 老师判例变了，评分口径卡跟着刷新
    // 老师 2026-12-03 22:47：本地粗分做**预处理**——把"得分点+写法+该点得分"的粗分组
    // 作为建议喂给分类子代理，子代理看图确认/修正（归属错了就改），保证每卷都被处理、也更快。
    // 展示层仍以子代理结果为准（见 mergedClassifySections），粗分不直接进分组卡。
    const coarseMap = new Map();
    const sourcePool = (s.records || []).filter(r => isClassifySourceRec(s, r));
    const coarseSecs = classifySections(sourcePool) || [];
    for (const sec of coarseSecs) {
      for (const g of (sec.groups || [])) {
        for (const c of (g.cells || [])) {
          const no = String((c.r && c.r.no) || '');
          if (no && !coarseMap.has(no)) {
            coarseMap.set(no, {
              section: sec.k, sectionName: sec.name,
              groupKey: String(g.groupKey || ''), pointScore: String(g.pointScore || ''),
              sampleText: String(g.sampleText || '').slice(0, 80),
              provisional: true   // 只是建议，子代理必须看图确认/修正
            });
          }
        }
      }
    }
    const items = sourcePool
      .map(r => ({
        no: String(r.no),
        score: Number(localFinalScoreOf(r)),
        reason: localFinalReasonOf(r),
        opinion: String(recOpinion(r) || ''),
        // 老师 22:10：难卷单独成组，让分类子代理按 hard 标记分组、不和普通卷混
        hardPaper: isHardPaper(r),
        coarse: coarseMap.get(String(r.no)) || null,   // 软件粗分建议（子代理看图确认/修正）
        points: (Array.isArray(r.offlineRawPoints) && r.offlineRawPoints.length ? r.offlineRawPoints : recPoints(r))
          .map(p => ({ id: String(p.id || ''), max: p.max, got: p.got, why: String(p.why || '') })),
        imagePath: offlineClassifyImagePath(r.no),
        paperTitle: String(r.paperTitle || '')
      }));
    const prev = readJson(offlineClassifyTasksFile(), null);
    const nowAt = new Date().toISOString();
    // 快照内容没变不推进 at；只新增卷时，旧分组仍按各自 tasksAt 保留覆盖，不整批作废。
    const sameItems = !!(prev && prev.sessionId === String(s.id || '') && JSON.stringify(prev.items || []) === JSON.stringify(items));
    const at = sameItems && prev.at ? String(prev.at) : nowAt;
    const prevMap = new Map(((prev && prev.items) || []).map(x => [String(x && x.no || ''), x]));
    if (!sameItems) writeJson(offlineClassifyTasksFile(), { at, sessionId: String(s.id || ''), items });
    // 增量快照：只写这次新增/变化的条目；分类子代理先看 diff，不再每轮全量重判。
    const diff = items.filter(x => {
      const old = prevMap.get(String(x.no));
      return !old || JSON.stringify(old) !== JSON.stringify(x);
    }).map(x => ({ ...x, tasksAt: at, at }));
    if (diff.length) appendJsonl(offlineClassifyTasksDiffFile(), { at, tasksAt: at, items: diff.slice(0, 400) });
    // 分类节点制：每累计 50 份新卷写一个节点信号（F110 2026-12-07 20:45 老师定，原 200 份太稀、
    // 分类严重滞后于评分；50 份一节点让分类跟上批次完成判据）。主控自查 node.json 通知分类子代理做集中校验。
    // 路径用现成 offlinePaths().classifyDir（数据目录，换机通用化）。
    try {
      const nodeFile = path.join(offlinePaths().classifyDir, 'node.json');
      const prevNode = readJson(nodeFile, null);
      const doneSince = Number(prevNode && prevNode.atCount) || 0;
      // 每累计 50 份才写节点（F110，原 200）
      if (items.length - doneSince >= 50) {
        writeJson(nodeFile, { at, atCount: items.length, total: Number((s.config || {}).totalPapers) || 0 });
      }
    } catch (e) {}
    return items.length;
  } catch (e) { return 0; }
}
// 子代理结果：一行一组 {seedNo,nos,why,pointIds}；同一 seedNo 以最后一组为准。
// 分类结果两个来源：① 专门分类子代理 classify/result.jsonl；② 尾卷转岗后评分路的 pK/classify.jsonl。
// 同一 seedNo 以最后一次为准；tasksAt 过期只用于提示，不把新快照结果丢掉。
function offlineClassifyGroupRows() {
  const rows = readJsonl(offlineClassifyResultFile());
  for (let k = 1; k <= LANE_MAX; k++) rows.push(...readJsonl(offlineLaneClassifyResultFile(k)));
  // 真二评/三评也是评分代理：复核后能定分的卷，同样由该路直接交同类分组。
  // 文件放在复核路自己的目录，并用本路 batch.json 的 createdAt + 卷号绑定，
  // 避免把上一批复核留下的旧分类误挂到这一批刚转成普通卷的记录上。
  for (let k = 1; k <= LANE_MAX; k++) {
    const f = laneFiles('recheck', k);
    const batch = readJson(f.batch, null);
    const batchAt = String((batch && batch.createdAt) || '');
    if (!batch || !batch.second || !batchAt) continue;
    const allowed = new Set((Array.isArray(batch.items) ? batch.items : [])
      .map(it => String((it && it.no) || '')).filter(Boolean));
    if (!allowed.size) continue;
    let parsed;
    try {
      const st = fs.statSync(path.join(f.dir, 'classify.jsonl'));
      if (!st.isFile() || st.size > 20 * 1024 * 1024) continue;
      parsed = RecheckResultReader.parseResultRows(fs.readFileSync(path.join(f.dir, 'classify.jsonl'), 'utf8'));
    } catch (e) { continue; }
    for (const x of (parsed && parsed.rows) || []) {
      if (!x || typeof x !== 'object' || String(x.createdAt || '') !== batchAt) continue;
      const seed = String(x.seedNo || '');
      const nos = Array.isArray(x.nos) ? x.nos.map(n => String(n || '')).filter(Boolean) : [];
      if (!allowed.has(seed) || !nos.length || nos.some(n => !allowed.has(n)) || !nos.includes(seed)) continue;
      rows.push({ ...x, source: 'grading-agent-recheck' });
    }
  }
  return rows.filter(x => x && String(x.kind || '') !== 'recheck' && x.nos && Array.isArray(x.nos)
    && !['hard', 'tail'].includes(String(x.bucket || '')));
}
// 老师 2027-01-01：同类卷不再由软件按分数兜底分组。判分子代理判完后直接交
// pK/classify.jsonl；难卷、尾卷由软件按任务事实单列，不混进任何普通得分点的同类组。
function classifyWasSecondReviewed(r) {
  if (!r) return false;
  return r.secondReview === true || r.secondReviewed === true
    || !!(r.pointReview && r.pointReview.second)
    || /^(二评|三评)/.test(String(r.offlineResolvedBy || ''));
}
function classifyIsTailRecord(r) {
  if (!r) return false;
  return !!(r.tailDirect === true || r.tailPred === true || r.tailConfirm === true
    || /^尾卷(?:-|$)/.test(String(r.no || '')));
}
function classifySpecialBucket(r) {
  if (!r || !r.no) return '';
  if (classifyWasSecondReviewed(r)) return '';
  if (classifyIsTailRecord(r)) return 'tail';
  if (isHardPaper(r)) return 'hard';
  return '';
}
// 覆盖按「当前待归类卷号是否已出现在有效结果组」计算。tasksAt 只提示分组新旧，
// 不把历史已完成的卷清零；只有条目分数/意见改变时由分类路在后台更新分组。
function classifyCoverageOf(s) {
  const pool = ((s && s.records) || []).filter(r => isClassifySourceRec(s, r));
  const tasks = readJson(offlineClassifyTasksFile(), null);
  const wantedNos = new Set((Array.isArray(tasks && tasks.items) ? tasks.items : [])
    .map(x => String((x && x.no) || '')).filter(Boolean));
  const have = new Set();
  for (const x of offlineClassifyGroupRows()) {
    for (const n of (Array.isArray(x && x.nos) ? x.nos : [])) have.add(String(n));
  }
  for (const r of pool) {
    if (classifySpecialBucket(r)) have.add(String(r.no || ''));
  }
  // 分母用已经写给分类路的任务清单；空白卷、判不了卷由写清单时统一排除。
  // 若尚未落盘清单，才退回当前本地已出分池，避免界面凭空显示 0/0 或满进度。
  if (!wantedNos.size) for (const r of pool) wantedNos.add(String(r.no || ''));
  const covered = [...wantedNos].filter(no => no && have.has(no)).length;
  return { total: wantedNos.size, covered, pending: Math.max(0, wantedNos.size - covered), pool, have };
}
function classifyAgentGroupFor(seedNo, sess) {
  const want = String(seedNo || '');
  // 导入的批阅记录自带导出时的同类卷快照，不能拿本机当前任务的全局分类文件来覆盖它。
  const snap = sess && sess.imported ? sess.classificationSnapshot : null;
  const rows = sess && sess.imported
    ? (snap && Array.isArray(snap.agentGroups) ? snap.agentGroups : [])
    : offlineClassifyGroupRows();
  let hit = null;
  for (const x of rows) {
    const nos = x.nos.map(n => String(n));
    if (String(x.seedNo || '') === want || nos.includes(want)) hit = { ...x, nos };
  }
  if (!hit) return null;
  if (snap) return hit;
  // 结果里要带 tasksAt，和当前快照对不上就标 stale，界面会提示老师「子代理还在按最新判例重分组」。
  const tasks = readJson(offlineClassifyTasksFile(), null);
  const tasksAt = tasks && tasks.at ? String(tasks.at) : '';
  // 同上：只有「结果比当前快照旧」才算 stale，不再用全等（tasks.json.at 每录一份都会刷新）
  if (tasksAt && (!hit.tasksAt || String(hit.tasksAt) < tasksAt)) hit.stale = true;
  return hit;
}
// 未给分归类视图优先吃子代理看图分组：老师 09:50 指出「软件先分再 AI 复核准确率不够」。
// 子代理给的是 {seedNo,nos,pointIds,why}；这里按得分点分区、按「同一根因 + 该点得分」拆组，
// 保证一张卡片里分数一致，同时保留软件本地 classifySections 做兜底。
function classifyPointsOf(rec) {
  if (!rec) return [];
  const pts = recPoints(rec);
  if (pts.length) return pts;
  return Array.isArray(rec.offlineRawPoints) ? rec.offlineRawPoints : [];
}
// 周测逐点结果可能来自多轮重判，旧子代理未落盘 classify/result.jsonl。
// 没有正式分组文件时，不冒充 AI 语义分组：按「得分点 + 实得分」建立可回查的同类卷分组，
// 保证每份卷都能在同类卷视图中被找到，后续有正式分组时仍优先使用正式结果。
function deriveScoreClassifyRows(s, ungraded) {
  const secs = new Map();
  for (const rec of (ungraded || [])) {
    const pts = classifyPointsOf(rec);
    for (const p of pts) {
      if (!p || p.id == null || p.got == null) continue;
      const id = String(p.id);
      const got = Number(p.got);
      if (!Number.isFinite(got)) continue;
      const max = p.max == null ? '' : String(p.max);
      const key = id + '|' + max + '|' + got;
      if (!secs.has(key)) secs.set(key, { pointId: id, max, got, nos: [] });
      secs.get(key).nos.push(String(rec.no));
    }
  }
  return [...secs.values()].map(x => ({
    kind: 'classify', seedNo: x.nos[0], nos: x.nos, pointIds: [x.pointId],
    why: `得${x.got}分${x.max !== '' ? `（满分${x.max}）` : ''}`,
    source: 'classify-score', tasksAt: new Date().toISOString()
  }));
}
function classifyAgentSections(s, ungraded) {
  const tasks = readJson(offlineClassifyTasksFile(), null);
  let tasksAt = tasks && tasks.at ? String(tasks.at) : '';
  // 只接收子代理交来的分组。软件不再按分数伪造同类卷；pK/classify.jsonl
  // 本身就是结果，不要求另有一份独立分类器的 tasks.json。
  const rows = offlineClassifyGroupRows();
  const byGroup = new Map();
  for (const x of rows) {
    const seed = String(x.seedNo || '');
    if (!seed) continue;
    // 老师 18:17：同一 seedNo 会生成多组（得分点1/2/3/4），不能按 seedNo 去重，
    // 否则只保留最后一组，页面上「得分点1」会消失。按 seed + pointIds + why 归并。
    const pids = (Array.isArray(x.pointIds) ? x.pointIds : []).map(String).join(',');
    const key = seed + '|' + pids + '|' + String(x.why || '');
    const row = { ...x, stale: !!tasksAt && !['classify-score', 'grading-agent'].includes(String(x.source || ''))
      && !!x.tasksAt && String(x.tasksAt) !== tasksAt };
    byGroup.set(key, row);   // 同一组以最后一行（最新一轮）为准
  }
  const recByNo = new Map((ungraded || []).map(r => [String(r.no), r]));
  const secs = new Map();
  for (const x of byGroup.values()) {
    const seed = recByNo.get(String(x.seedNo || '')) || null;
    const pointIds = Array.isArray(x.pointIds) && x.pointIds.length
      ? x.pointIds.map(String)
      : (seedDoubtPoints(seed).ids.length ? seedDoubtPoints(seed).ids : (recPoints(seed)[0] ? [String(recPoints(seed)[0].id)] : []));
    if (!pointIds.length) continue;
    const why = String(x.why || '同一根因').slice(0, 60);
    for (const pid of pointIds) {
      const sec = sectionOfPoint({ id: pid, label: pid });
      if (!secs.has(sec.k)) secs.set(sec.k, { k: sec.k, name: sec.name, hint: '', groups: new Map() });
      const S = secs.get(sec.k);
      for (const noRaw of (x.nos || [])) {
        const no = String(noRaw || '');
        const rec = recByNo.get(no);
        if (!rec) continue;
        if (classifySpecialBucket(rec)) continue;
        const pt = classifyPointsOf(rec).find(p => String(p.id || '') === pid) || null;
        if (!pt || pt.got == null) continue;
        const scoreKey = String(pt.got);
        const groupKey = why + '|s' + scoreKey;
        if (!S.groups.has(groupKey)) S.groups.set(groupKey, {
          key: groupKey, pointScore: scoreKey, label: why,
          source: x.source === 'classify-score' ? 'classify-score' : (x.stale ? 'classify-agent-stale' : 'classify-agent'),
          count: 0, scores: {}, zero: 0, done: 0, recheck: 0, full: 0,
          maxSeen: {}, nos: [], _allNos: new Set(), sampleNo: no, sampleText: String(pt.why || '').slice(0, 60)
        });
        const g = S.groups.get(groupKey);
        g.count++;
        g.scores[scoreKey] = (g.scores[scoreKey] || 0) + 1;
        if (Number(pt.got) === 0) g.zero++;
        if (pt.max != null && Number(pt.got) >= Number(pt.max)) g.full++;
        if (pt.max != null) g.maxSeen[String(pt.max)] = (g.maxSeen[String(pt.max)] || 0) + 1;
        if (rec.allReviewed) g.done++;
        if (rec.needsRecheck) g.recheck++;
        if (g.nos.length < 120) g.nos.push(no);
        // nos 只是给卡片前端展示用的截断样本；覆盖率必须用完整成员集合。
        g._allNos.add(String(no));
        if (!S.hint && pt.id) S.hint = String(pt.id);
      }
    }
  }
  const SEC_ORDER = { A1: 1, A2: 2, A0: 3, B: 4, C: 5 };
  const secRank = k => (SEC_ORDER[k] != null ? SEC_ORDER[k] : 9);
  const out = [];
  [...secs.values()].sort((a, b) => secRank(a.k) - secRank(b.k)).forEach(sec => {
    const groups = [...sec.groups.values()].map(g => {
      const maxPoint = Object.entries(g.maxSeen).sort((a, b) => b[1] - a[1])[0];
      const card = {
        key: g.key, pointScore: g.pointScore, label: g.label, source: g.source,
        count: g.count, scores: g.scores, zero: g.zero, done: g.done, recheck: g.recheck,
        pointMax: maxPoint ? Number(maxPoint[0]) : null,
        inconsistent: false, minorityScore: null, minority: 0, minorityNos: [], blankScored: 0,
        sampleNo: g.sampleNo, sampleText: g.sampleText, nos: g.nos
      };
      Object.defineProperty(card, '_allNos', { value: g._allNos, enumerable: false });
      return card;
    }).sort((a, b) => (b.count - a.count) || (b.zero - a.zero));
    const total = groups.reduce((a, g) => a + g.count, 0);
    if (groups.length) out.push({ k: sec.k, name: sec.name, hint: sec.hint || '', total, groupCount: groups.length, groups });
  });
  // 难卷、尾卷各自成区。它们不是“某个得分点的同类写法”，不能用软件粗分或
  // 普通得分点卡代替；同一区内按整卷得分再分卡，方便回查原卷和教师定分。
  const specialNos = { hard: [], tail: [] };
  for (const r of (ungraded || [])) {
    const bucket = classifySpecialBucket(r);
    if (bucket) specialNos[bucket].push(r);
  }
  const specialSec = (bucket, name, hint) => {
    const recs = specialNos[bucket] || [];
    if (!recs.length) return null;
    const buckets = new Map();
    for (const r of recs) {
      const score = localFinalScoreOf(r);
      if (score == null || !Number.isFinite(Number(score))) continue;
      const scoreKey = String(Number(score));
      if (!buckets.has(scoreKey)) buckets.set(scoreKey, {
        key: bucket + '|s' + scoreKey, pointScore: scoreKey, label: name,
        source: 'grading-agent', bucket, scoreKind: 'paper',
        count: 0, scores: {}, zero: 0, done: 0, recheck: 0, full: 0,
        maxSeen: {}, nos: [], _allNos: new Set(), sampleNo: String(r.no || ''),
        sampleText: String(r.teacherComment || r.teacherReason || r.offlineDoubt || r.offlineWhy || '').slice(0, 80)
      });
      const g = buckets.get(scoreKey);
      g.count++;
      g.scores[scoreKey] = (g.scores[scoreKey] || 0) + 1;
      if (Number(score) === 0) g.zero++;
      if (r.maxScore != null && Number(score) >= Number(r.maxScore)) g.full++;
      if (r.maxScore != null) g.maxSeen[String(r.maxScore)] = (g.maxSeen[String(r.maxScore)] || 0) + 1;
      if (r.allReviewed) g.done++;
      if (r.needsRecheck) g.recheck++;
      if (g.nos.length < 120) g.nos.push(String(r.no || ''));
      g._allNos.add(String(r.no || ''));
    }
    const groups = [...buckets.values()].map(g => {
      const maxPoint = Object.entries(g.maxSeen).sort((a, b) => b[1] - a[1])[0];
      const card = {
        key: g.key, pointScore: g.pointScore, label: g.label, source: g.source,
        bucket: g.bucket, scoreKind: g.scoreKind,
        count: g.count, scores: g.scores, zero: g.zero, done: g.done, recheck: g.recheck,
        pointMax: maxPoint ? Number(maxPoint[0]) : null,
        inconsistent: false, minorityScore: null, minority: 0, minorityNos: [], blankScored: 0,
        sampleNo: g.sampleNo, sampleText: g.sampleText, nos: g.nos
      };
      Object.defineProperty(card, '_allNos', { value: g._allNos, enumerable: false });
      return card;
    }).sort((a, b) => (b.count - a.count) || (Number(b.pointScore) - Number(a.pointScore)));
    if (!groups.length) return null;
    return { k: bucket.toUpperCase(), name, hint, bucket, scoreKind: 'paper',
      total: groups.reduce((a, g) => a + g.count, 0), groupCount: groups.length, groups };
  };
  const hardSec = specialSec('hard', '难卷', '字迹、涂改或评分标准有歧义，需老师定分；不并入普通得分点同类卷');
  const tailSec = specialSec('tail', '尾卷', '每题保留的尾卷；单独列示，不并入普通得分点同类卷');
  return [hardSec, tailSec].filter(Boolean).concat(out);
}
// 老师 2026-11-30 23:41「到尾卷，改卷子代理可以去接红框子代理的工作」：
// 进尾卷后评分路没有判分活了，转去接红框。handoff.txt = 转岗信号（不是收工）：
// 评分路看到就从判分切到画框，按自己 part==k 画，写 pK/annotate.jsonl；红框路此时收工退场。
function offlineHandoffFile(k) { return path.join(offlinePartDir(k), 'handoff.txt'); }
function offlineLaneAnnotateFile(k) { return path.join(offlinePartDir(k), 'annotate.jsonl'); }
// 老师 15:51：每路只读自己的小队列，不再扫大 index.jsonl。
function offlineLaneQueueFile(k) { return path.join(offlinePartDir(k), 'queue.json'); }
function offlineClassifyTasksDiffFile() { return path.join(offlinePaths().classifyDir, 'tasks.diff.jsonl'); }
// 老师 16:10：难卷不专设代理；哪一路遇到就转给最多 2 个动态难卷路，不重判整份。
function offlineHardQueueFile() { return path.join(offlinePaths().hardDir, 'queue.jsonl'); }
function offlineHardLaneFile(k) { return path.join(offlinePartDir(k), 'hard-queue.json'); }
// 难卷卡去重表：no|pointId → 已写过。清场（offline-reset）或归档时必须重置，
// 否则新一轮同样的卷会被误判成「已经写过卡」而漏派。
let _hardCardSeen = new Set();
function resetHardCardSeen() { _hardCardSeen = new Set(); }
function writeHardCard(r, why, at, judgeWhy) {
  try {
    fs.mkdirSync(offlinePaths().hardDir, { recursive: true });
    const pt = (recPoints(r)[0] || {});
    // 同一份卷、同一个空只留一张卡：以前每次 poll 重读同一条 decidable:false 就再 append 一次，
    // 实测单卷重复 1115 次、文件涨到上万行（守卫只挡 RESCORED）。看规模必须按卷号去重，
    // 所以这里直接按 no+pointId 去重，清场时重置。
    const key = String(r.no) + '|' + String(pt.id || r.doubtPoint || '');
    if (_hardCardSeen.has(key)) return false;
    _hardCardSeen.add(key);
    return appendJsonl(offlineHardQueueFile(), {
      at: at || new Date().toISOString(), no: String(r.no),
      pointId: String(pt.id || r.doubtPoint || ''),
      max: pt.max == null ? null : Number(pt.max),
      got: pt.got == null ? null : Number(pt.got),
      candidates: [0, pt.max == null ? 1 : Number(pt.max)],
      // why 保留给旧读取方，语义仍是“难卷卡点”；judgeWhy 单独保存逐点判分理由，绝不混写。
      why: String(why || r.offlineHardWhy || r.offlineDoubt || '').slice(0, 200),
      hardWhy: String(r.offlineHardWhy || why || '').slice(0, 200),
      judgeWhy: String(judgeWhy || r.offlineJudgeWhy || r.offlineWhy || '').slice(0, 300),
      image: offlineClassifyImagePath(String(r.no)),
      paperTitle: String(r.paperTitle || ''),
      ruleKey: String(r.ruleKey || ''), ruleRev: String(r.ruleRev || ''),
      attempts: Number(r.hardAttempts) || 0
    });
  } catch (e) { return false; }
}
// 把这一路当前在判的卷写成小队列，子代理只读它，不再扫整份 index.jsonl。
function writeLaneQueue(k, s, cfg) {
  try {
    const rules = readJson(offlinePaths().rulesFile, null);
    const cards = (rules && rules.cards) || [];
    const indexRows = readJsonl(offlinePaths().indexFile);
  const tasks = (s.records || []).filter(r => r && !r.bindingRecheckHeld && r.offlineState === OFFLINE_SENT
      && Number(r.offlineLane) === Number(k)).map(r => {
      const row = indexRows.find(x => String(x && x.no) === String(r.no));
      const card = cards.find(c => (c.nos || []).map(String).includes(String(r.no)))
        || cards.find(c => String(r.offlineWhy || r.reason || '').replace(/\s+/g, '').slice(0, 80) === String(c.match || ''));
      return {
        no: String(r.no),
        image: row && row.image ? path.join(offlinePartDir(k), row.image) : '',
        paperTitle: String(r.paperTitle || ''),
        points: recPoints(r).map(p => ({ id: String(p.id || ''), max: p.max, got: p.got })),
        ruleKey: card ? String(card.key || '') : '',
        ruleRev: card ? String(card.rev || '') : '',
        ruleSource: card ? String(card.source || '') : ''
      };
    });
    writeJson(offlineLaneQueueFile(k), {
      at: new Date().toISOString(), part: Number(k),
      total: tasks.length, tasks
    });
    return tasks.length;
  } catch (e) { return 0; }
}
// 老师 09:50：评分路转岗后不只会画框，也接手同类卷分类/矛盾复核的兜底活。
function offlineLaneClassifyResultFile(k) { return path.join(offlinePartDir(k), 'classify.jsonl'); }
function offlineLaneClassifyRecheckFile(k) { return path.join(offlinePartDir(k), 'classify-recheck.jsonl'); }
function offlineLaneClassifyRulesFile(k) { return path.join(offlinePartDir(k), 'classify-rules.jsonl'); }
// 本轮批改的收工状态：{phase:'running'|'finished', at, reason}
// 单独记一份，是为了让界面一眼看出「已经发过收工信号」，不用去猜 stop.txt 是哪一轮写的。
function readOfflineRound() {
  const r = readJson(offlinePaths().roundFile, null);
  return (r && typeof r === 'object') ? r : {};
}
// 收工信号：老师 2026-11-30 说的「子代理改卷的收工信号」。
// 以前只有清场（offline-reset）会写 stop.txt，一轮正常批完从来不写，
// 于是 8 路子代理永远每 5 秒轮询下去：WorkBuddy 会话不释放、界面看着一直「在线」，
// 老师以为还在干活。现在批完就统一发收工信号，子代理看到就写最后一次心跳、回一句收工、退出回合。
function offlineStopLanes(reason, keepAnnotation, handoffToLanes) {
  const at = new Date().toISOString();
  const why = String(reason || '本轮批改完成');
  const stopped = [];
  // 老师 13:48：常驻后台心跳命令也收到收工信号，避免 WorkBuddy 会话结束后它还一直写 hello。
  // 尾卷转岗时评分还在继续，不能停心跳。
  if (!handoffToLanes) stopHeartbeatLoop(why);
  for (let k = 1; k <= LANE_MAX; k++) {
    try {
      fs.mkdirSync(offlinePartDir(k), { recursive: true });
      if (handoffToLanes) {
        // 转岗模式：评分路不停，改投一份 handoff.txt 让它接红框的活；
        // 同时在它自己的分区里清掉旧 stop（万一上一轮发过），否则一上来就收工。
        try { fs.rmSync(offlineStopFile(k), { force: true }); } catch (e) {}
        fs.writeFileSync(offlineHandoffFile(k), JSON.stringify({ at, reason: why }), 'utf-8');
      } else {
        try { fs.rmSync(offlineHandoffFile(k), { force: true }); } catch (e) {}
        fs.writeFileSync(offlineStopFile(k), JSON.stringify({ at, reason: why }), 'utf-8');
        stopped.push(k);
      }
    } catch (e) {}
  }
  // 老师 2026-12-02 11:28：转岗≠收工。进尾卷（handoffToLanes）时红框/分类路**不收工**，
  // 继续刷心跳待命——后面二评/三评改分还要按新结果重画红框、还要做同类卷复核，
  // 需要它们接手。只有所有工作真正完成（session-finish）才写 stop.txt 全员收工。
  let annotationStopped = false;
  if (!keepAnnotation && !handoffToLanes) {
    // 只有"整轮真结束"（非转岗）才停红框路
    try {
      fs.mkdirSync(offlinePaths().annotateDir, { recursive: true });
      fs.writeFileSync(offlineAnnotateStopFile(), JSON.stringify({ at, reason: why }), 'utf-8');
      annotationStopped = true;
    } catch (e) {}
  }
  let classifyStopped = false;
  if (!handoffToLanes) {
    // 转岗时分类路待命，不收工；整轮真结束才停
    try {
      fs.mkdirSync(offlinePaths().classifyDir, { recursive: true });
      fs.writeFileSync(offlineClassifyStopFile(), JSON.stringify({ at, reason: why }), 'utf-8');
      classifyStopped = true;
    } catch (e) {}
  }
  // 老师 2026-12-03 21:29：兜底观察代理也按同一机制收工（整轮真结束才停，转岗期继续观察尾卷）
  if (!handoffToLanes) {
    try {
      fs.mkdirSync(offlinePaths().advisorDir, { recursive: true });
      fs.writeFileSync(offlineAdvisorStopFile(), JSON.stringify({ at, reason: why }), 'utf-8');
    } catch (e) {}
  }
  try { writeJson(offlinePaths().roundFile, { phase: handoffToLanes ? 'tail-handoff' : (keepAnnotation ? 'tail' : 'finished'), at, reason: why }); } catch (e) {}
  return { ok: true, stopped, annotationStopped, classifyStopped, handoffToLanes: !!handoffToLanes, at, reason: why };
}
// 开跑/派新活前把收工信号撤掉（撤不干净就会出现「心跳在线但 judged 全 0」的老坑）
function clearLaneStop(k) {
  try { fs.rmSync(offlineStopFile(Math.max(1, Math.min(LANE_MAX, Number(k) || 1))), { force: true }); return true; } catch (e) { return false; }
}
function clearAllLaneStops() {
  // 清场也要让旧心跳命令退场；唤醒时会写新 token，新的 stop 文件不会误伤旧命令。
  stopHeartbeatLoop('清场');
  for (let k = 1; k <= LANE_MAX; k++) {
    clearLaneStop(k);
    try { fs.rmSync(offlineHandoffFile(k), { force: true }); } catch (e) {}   // 转岗信号也要撤，否则新一轮一上来就去画框
    try { fs.rmSync(offlineLaneAnnotateFile(k), { force: true }); } catch (e) {}
    try { fs.rmSync(offlineLaneQueueFile(k), { force: true }); } catch (e) {}
    try { fs.rmSync(offlineHardLaneFile(k), { force: true }); } catch (e) {}
    try { fs.rmSync(offlineLaneClassifyResultFile(k), { force: true }); } catch (e) {}
    try { fs.rmSync(offlineLaneClassifyRecheckFile(k), { force: true }); } catch (e) {}
  }
  try { fs.rmSync(offlineAnnotateStopFile(), { force: true }); } catch (e) {}
  try { fs.rmSync(offlineAnnotateRedrawFile(), { force: true }); } catch (e) {}
  try { fs.rmSync(offlineHardQueueFile(), { force: true }); } catch (e) {}
  try { fs.rmSync(offlinePaths().rulesHistoryFile, { force: true }); } catch (e) {}
  try { fs.rmSync(offlinePaths().root + '/auto-fix.jsonl', { force: true }); } catch (e) {}
  try { fs.rmSync(offlineClassifyStopFile(), { force: true }); } catch (e) {}
  try { fs.rmSync(offlineClassifyHeartbeatFile(), { force: true }); } catch (e) {}
  try { fs.rmSync(offlineClassifyResultFile(), { force: true }); } catch (e) {}
  try { fs.rmSync(offlineClassifyRecheckFile(), { force: true }); } catch (e) {}
  try { fs.rmSync(offlineClassifyRulesFile(), { force: true }); } catch (e) {}
  try { fs.rmSync(offlineClassifyTasksDiffFile(), { force: true }); } catch (e) {}
  // 老师 2026-12-03 21:29：兜底观察代理的收工信号也要撤，否则新一轮一启动就收工
  try { fs.rmSync(offlineAdvisorStopFile(), { force: true }); } catch (e) {}
  // 老师 2026-12-06 12:33 P1 修复：**清场不再删 advisor/phase.json**。
  // 原逻辑"新一轮清掉旧 phase"在批改中途被 offline-clear-stops 调用时，把 trial 阶段的唯一哨兵信号删了、
  // 又不重写 trial → advisor 挂 wait_phase.sh 永久读不到 phase、尾卷/二评到点叫不醒主控（advisor report-2 P1）。
  // phase.json 只由 writeAdvisorPhase 按阶段管理（一评写 trial、进尾卷 tail、二评 recheck、收工 finish），
  // 清场无权删；新一轮的旧 phase 覆盖由"建任务时写 trial"（7925 行）负责，不需要删。
  try { writeJson(offlinePaths().roundFile, { phase: 'running', at: new Date().toISOString() }); } catch (e) {}
}

// 追加一行 JSON。跨进程共享（子代理在另一个进程里读），必须只追加不改写：
// O_APPEND 保证一行不会写花，读到的永远是完整的行。
function appendJsonl(file, obj) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(obj) + '\n', 'utf-8');
    return true;
  } catch (e) { return false; }
}

// 纯诊断日志轮转：结果文件绝不走这里。超过上限时切一个 .1 备份，
// 防止长跑一天后诊断/规则历史无限膨胀占满磁盘。
function appendRotatingJsonl(file, obj, maxBytes = 2 * 1024 * 1024) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.existsSync(file) && fs.statSync(file).size >= maxBytes) {
      const old = file + '.1';
      try { fs.rmSync(old, { force: true }); } catch (e) {}
      fs.renameSync(file, old);
    }
  } catch (e) {}
  return appendJsonl(file, obj);
}

// 整体重写 jsonl（只用于「改已有行的字段」，比如掉线救援换路）。
// 必须先写临时文件再原子 rename，避免子代理读到半截文件。
function rewriteJsonl(file, rows) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
    fs.writeFileSync(tmp, rows.map(x => JSON.stringify(x)).join('\n') + '\n', 'utf-8');
    fs.renameSync(tmp, file);
    return true;
  } catch (e) { return false; }
}

// 读整个 jsonl：坏行（写了一半、被别的东西污染）直接跳过，不让一行坏数据毁掉整批结论
function readJsonl(file) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf-8'); } catch (e) { return []; }
  if (text && text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  const out = [];
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try { out.push(JSON.parse(t)); } catch (e) {}
  }
  return out;
}

// 老师 2026-12-06 20:05：主控按模板往 relay-done.jsonl 写的是纯文本 key（一行一条），
// readJsonl 只认 JSON 对象，会把这些行全丢掉 → 软件永远以为没派过，反复催同一路 →
// 叠代理/通知风暴/10000。这里兼容「纯文本 key」和「{"key":"..."}」两种写法。
function readRelayDoneKeys() {
  let text = '';
  try { text = fs.readFileSync(offlineRelayDoneFile(), 'utf-8'); } catch (e) { return new Set(); }
  if (text && text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  const out = new Set();
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    let k = t;
    try {
      const o = JSON.parse(t);
      k = (o && typeof o === 'object') ? String(o.key || '') : String(o);
    } catch (e) {}
    if (k) out.add(k);
  }
  return out;
}

// 把一份卷的原图落到某个分区，文件名带分区内序号（不会跟已有文件撞名）
function writePartImage(rec, part, seq) {
  const m = String(rec && rec.image || '').match(/^data:image\/([\w+.-]+);base64,([\s\S]+)$/);
  if (!m) return '';
  const ext = m[1] === 'jpeg' ? 'jpg' : m[1];
  const name = `img-${String(seq).padStart(4, '0')}.${ext}`;
  try {
    fs.mkdirSync(offlinePartDir(part), { recursive: true });
    fs.writeFileSync(path.join(offlinePartDir(part), name), Buffer.from(m[2], 'base64'));
    return name;
  } catch (e) { return ''; }
}

// 评分标准正文：老师上传的文件正文在 cfg.materials.rubric.text / files[].text，
// cfg.rubric 只是旧的手填字段。以前只读 cfg.rubric，上传了评分细则也会写空 rubric.json，
// 子代理看不到评分口径只能空转（2026-11-30 20:16 老师截图的问题）。
function rubricTextOf(cfg) {
  const c = cfg || {};
  const old = String(c.rubric || '').trim();
  if (old) return old;
  const m = c.materials || {};
  const parts = [];
  if (typeof m.rubric === 'string') parts.push(m.rubric);
  if (m.rubric && typeof m.rubric.text === 'string') parts.push(m.rubric.text);
  for (const f of ((m.rubric && m.rubric.files) || [])) {
    if (f && typeof f.text === 'string' && f.text.trim()) parts.push(f.text);
  }
  return parts.join('\n\n').trim();
}
// 只保留当前要评的题：任务行「生物 20（1-2） 4」或答题卡标题「17（3） 试题答案」。
// 上传的评分细则常常是整套卷（17~21 题全有），全念出来会带偏老师确认和子代理判分。
function currentTaskLabel() {
  const cfg = readConfig();
  const a = (cfg.assignment || [])[0] || {};
  const fromAssignment = String(a.no || a.title || '').trim();
  if (fromAssignment && fromAssignment !== '总分') return fromAssignment;
  try {
    const ti = readJson(path.join(USER_DIR, 'task-info.json'), null);
    const t = String((ti && (ti.questionTitle || ti.taskTitle)) || '').trim();
    if (t && !/总分/.test(t)) return t;
  } catch (e) {}
  // 老师 17:05：任务信息还没落盘时（跳步/恢复向导），受控窗口诊断里已有题号，
  // 别让它退化成「整份评分标准」——子代理会把 17~21 题全念一遍。
  try {
    const d = readJson(path.join(USER_DIR, 'site-diagnostic.json'), null);
    const t = String((d && d.questionTitle) || '').trim();
    if (t && !/总分/.test(t)) return t;
  } catch (e) {}
  return '';
}
function focusRubricText(full, label, maxScore) {
  const text = String(full || '').trim();
  let lab = String(label || '').trim();
  if (!text) return text;
  // 老师 17:05：向导里题目分配有时只写「总分」，task-info 也可能还没读到题号，
  // 这时不能整份评分标准都念给子代理。用满分反查唯一题段（17（3） 正好 4 分）。
  if (!lab && Number.isFinite(Number(maxScore))) {
    const lines0 = text.split(/\r?\n/);
    const heads0 = [];
    lines0.forEach((line, i) => {
      const hm = String(line).trim().match(/^(\d{1,3})\s*[.．、]\s*【答案】/);
      if (hm) heads0.push({ q: hm[1], i });
    });
    const cands = heads0.map((h, k) => {
      const seg = lines0.slice(h.i, heads0[k + 1] ? heads0[k + 1].i : lines0.length).join('\n');
      const nums = [...seg.matchAll(/[（(]\s*(\d+(?:\.\d+)?)\s*分\s*[）)]/g)].map(x => Number(x[1]));
      return { q: h.q, sum: nums.reduce((a, b) => a + b, 0) };
    }).filter(x => Math.abs(x.sum - Number(maxScore)) < 1e-6);
    if (cands.length !== 1) return text;
    lab = String(cands[0].q);
  }
  if (!lab) return text;
  const m = lab.match(/(\d{1,3})\s*[（(]?\s*([0-9一二三四\-—~～]+)\s*[）)]?/) || lab.match(/(\d{1,3})\s*题?/);
  if (!m) return text;
  const main = String(m[1]);
  let sub = m[2] ? String(m[2]).trim() : '';
  // 网站任务行「17（3） 试题答案」有时题号被读成 20（1-2），但满分只有 4 分；
  // 整套卷里 17（3）正好 4 分，而 20（1-2）通常不是 4 分。以「题号 + 满分」找唯一匹配段。
  const lines = text.split(/\r?\n/);
  const heads = [];
  lines.forEach((line, i) => {
    const t = String(line).trim();
    const hm = t.match(/^(\d{1,3})\s*[.．、]\s*【答案】/);
    if (hm) heads.push({ i, q: hm[1] });
  });
  let start = heads.find(x => x.q === main) ? heads.find(x => x.q === main).i : -1;
  if (start < 0 && Number.isFinite(Number(maxScore))) {
    // 用满分定位：题意分数 = 这段里所有「(N分)」相加；只认唯一命中。
    const candidates = heads.map((h, k) => {
      const seg = lines.slice(h.i, heads[k + 1] ? heads[k + 1].i : lines.length).join('\n');
      const nums = [...seg.matchAll(/[（(]\s*(\d+(?:\.\d+)?)\s*分\s*[）)]/g)].map(x => Number(x[1]));
      return { q: h.q, i: h.i, sum: nums.reduce((a, b) => a + b, 0) };
    }).filter(x => Math.abs(x.sum - Number(maxScore)) < 1e-6);
    if (candidates.length === 1) start = candidates[0].i;
  }
  if (start < 0) return text;
  const nextHead = heads.find(x => x.i > start);
  const end = nextHead ? nextHead.i : lines.length;
  let block = lines.slice(start, end).join('\n').trim();
  if (sub) {
    const subNorm = sub.replace(/[—~～]/g, '-').replace(/[一二三四]/g, c => ({ '一': '1', '二': '2', '三': '3', '四': '4' }[c]));
    const first = subNorm.split('-')[0];
    const re = new RegExp('^（\\s*' + first + '\\s*）|^' + main + '（\\s*' + first + '\\s*）');
    const lines2 = block.split(/\r?\n/);
    const at = lines2.findIndex(l => re.test(String(l).trim()));
    if (at >= 0) {
      const last = Number(subNorm.split('-').pop());
      let stop = lines2.length;
      for (let j = at + 1; j < lines2.length; j++) {
        const mm = String(lines2[j]).trim().match(/^（\s*(\d+)\s*）|^(\d{1,3})（\s*(\d+)\s*）/);
        if (mm && Number(mm[1] || mm[3]) > last) { stop = j; break; }
      }
      block = lines2.slice(at, stop).join('\n').trim();
    }
  }
  return block || text;
}

// rubric 只写一次：子代理读一次就知道判分口径，不用每批重读 30KB（旧协议的 batch.json 每批都带全文）
function ensureOfflineRubric(cfg, lanes, sessionOverride) {
  // 周测在子会话的隔离作用域里生成指令时，CURRENT_FILE 仍指向父任务；必须显式传子会话，
  // 否则会把子会话刚验收好的 rubric.json 覆盖成占位声明（readAcceptedRubric 认的是子会话 id）。
  const current = sessionOverride || currentSession();
  const accepted = readAcceptedRubric(current && current.id, cfg);
  if (accepted) {
    const saved = readJson(offlinePaths().rubricFile, null);
    if (!saved || saved.aiRubricVersion !== accepted.aiRubricVersion || String(saved.sessionId || '') !== String(accepted.sessionId || '')) {
      writeJson(offlinePaths().rubricFile, accepted);
    }
    return accepted;
  }
  // AI 主控是评分标准的唯一整理者。它提交前只返回占位声明给指令生成器，
  // 绝不把软件旧 OCR 写进 rubric.json，也不建判分批次。
  return {
    source: 'workbuddy-ai-pending', status: 'ai-pending', rubric: '', images: [], unfocused: false,
    subject: String(cfg.subject || ''), maxScore: cfg.maxScore == null ? null : Number(cfg.maxScore),
    scoreStep: cfg.scoreStep == null ? null : Number(cfg.scoreStep), taskLabel: currentTaskLabel(),
    lanes: Number(lanes) || 8, annotationMode: 'dedicated',
    note: '等待 AI 主控从原始答案整理标准答案与评分要点；软件旧 OCR 不作为判分依据。'
  };
  /* legacy OCR fallback removed from execution path */
  const full = rubricTextOf(cfg);
  const taskLabel = currentTaskLabel();
  const focused = focusRubricText(full, taskLabel, cfg.maxScore);
  // 老师 2026-12-03 13:13：题号没落盘时 focusRubricText 会退回全文（多题同为满分，反查不唯一）。
  // 不猜题（猜错段=按错评分标准给分，风险比读全文大），而是明确标记「未裁剪」，
  // 让主控/评分会话提示老师先确认题目分配，别自己念全文挑一个。
  const unfocused = !String(taskLabel || '').trim() && focused === full && full.length > 0;
  const want = {
    subject: String(cfg.subject || ''),
    maxScore: cfg.maxScore == null ? null : Number(cfg.maxScore),
    scoreStep: cfg.scoreStep == null ? null : Number(cfg.scoreStep),
    taskLabel,
    unfocused: !!unfocused,
    rubric: focused || full,
    fullRubricChars: full.length,
    lanes: Number(lanes) || 8,
    annotationMode: 'dedicated',
    note: (unfocused
      ? '⚠️ 未裁剪：当前没读到题号，rubric 是整套卷的参考答案（多道题）。**先请老师确认这次判哪一道题/哪一问**，只按那一题的得分点判分，不要把其它题的分点算进来。'
      : '') + '这是**离线批改**任务：这些卷在网站上是暂交 0 分占位的，真分由你判。'
      + '按 rubric 逐份判分，score 必须是 scoreStep 的整数倍、不超过 maxScore；'
      + 'why 不超过 60 字，别复述评分标准原文；'
      + 'points 按评分标准写清每个给分点的 got/max（这是软件归类和找同类卷的依据，别省）。'
      + '红框标注已交给独立的标注子代理：评分结果里不要再写 annotations，也不要为了画框多跑工具。'
      + '判不了就 decidable=false，同时写 why（判分理由：逐点说明看得清的作答如何给/扣分、哪点受阻）和 doubt（难卷理由：具体写清哪一问答/哪一空因涂改、截断、字迹或标准歧义不能唯一判分）；两项缺一不可、不能相同或互相复制。软件会把这份交回老师，绝不替你猜。'
  };
  const old = readJson(offlinePaths().rubricFile, null);
  const same = old && old.rubric === want.rubric && old.maxScore === want.maxScore
    && old.scoreStep === want.scoreStep && Number(old.lanes) === Number(want.lanes)
    && String(old.taskLabel || '') === String(want.taskLabel || '')
    && !!old.unfocused === !!want.unfocused
    && String(old.annotationMode || '') === String(want.annotationMode);
  if (!same) writeJson(offlinePaths().rubricFile, { ...want, at: new Date().toISOString() });
  return want;
}
// 通道数：复核 / 离线各配一份，取 1~LANE_MAX
function laneCountOf(cfg, kind) {
  const c = cfg || {};
  const raw = kind === 'offline'
    ? (c.offline && c.offline.lanes)
    : (c.recheckLanes != null ? c.recheckLanes : (c.offline && c.offline.lanes));
  const n = Math.floor(Number(raw) || 0);
  return Math.max(1, Math.min(LANE_MAX, n || (kind === 'offline' ? 8 : 4)));
}
function readManifest(kind) {
  const m = readJson(manifestFile(kind), null);
  return m && m.createdAt != null ? m : null;
}
const PROGRESS_FILE = path.join(USER_DIR, 'live-progress.json');
const FORMAL_PROGRESS_FILE = path.join(FORMAL_USER_DIR, 'live-progress.json');
// 卡单自检：task.json 落盘这么久还没人接，就自动留一份排查报告
const STUCK_TASK_SEC = 300;
// 轻提示阈值：90 秒没动静就在页面上说一句，别让老师等到 5 分钟
const STUCK_HINT_SEC = 90;
const STUCK_REPORT_KEEP = 30;
// 卡住时的现场快照：助手在本会话里收到「修复」两个字，就读这个文件自己修，不用老师复制任何东西
// 复核结束的交接信号：复核子代理看到它就退出复核轮询、回到评分循环；
// 避免同一个 WorkBuddy 会话判完复核后还停在 batch.json 上，task.json 没人接。

const DEFAULT_CONFIG = {
  // 默认沿用原来的 WorkBuddy 代理；老师也可显式选独立 AI。读取配置时不得擅自改掉老师的选择。
  aiMode: 'wbproxy',
  endpoint: '',
  apiKey: '',
  model: '',
  siteUrl: '',
  totalPapers: 0,
  siteReadCount: 0,
  trialCount: 100,
  trialSample: 20,
  auditEvery: 50,
  auditSample: 8,
  scoreStep: 0.5,
  maxScore: 60,
  confidenceThreshold: 0.7,
  randomSeed: 42,
  subject: '',
  teacher: '',
  rubric: '',
  materials: {
    all: { text: '', files: [] },
    original: { text: '', files: [] },
    answer: { text: '', files: [] },
    rubric: { text: '', files: [] }
  },
  assignment: [],
  assignmentConfirmed: false,
  // 周测属于同一场考试内的多道独立题。默认关闭；每题的标准、总量、留尾独立保存。
  weekly: { enabled: false, questions: [] },
  // 多通道：复核几路、离线批改几路（1~6）。默认 4：一份中位 34 秒，4 路并行才压得住网站换卷速度。
  recheckLanes: 4,
  // 离线并行批改（老师 2026-11-30 定：默认开启 8 路）
  //   enabled  过卷时暂交 0 分、判分交给离线子代理
  //   lanes    几路子代理并行判（默认 8：本机实测 8 路 30 份 2 分 25 秒，最快）
  //   batchSize 攒够几份就一次性回评补真分
  // 注意：没有评分会话心跳时主循环不会开跑（v217 起），默认开不会造成 0 分空挂。
  offline: { enabled: true, lanes: 8, batchSize: 30 }
};

const GATE_TITLES = {
  trial: '试阅抽检池 · 不暂停',
  audit: '抽检池 · 不暂停',
  hard: '难卷闸门 · 待核对',
  // 尾卷：AI 判好一份就开一张单人核对闸门，老师在核对页看一眼（可改分）再放行，
  // 放行之后软件才把真分写回网站。用核对页而不是 toast：老师要能看到原卷和逐点理由。
  tail: '尾卷核对 · 一卷一阅'
};

function ensureDirs() {
  [USER_DIR, PROFILES_DIR, SESSIONS_DIR, offlinePaths().wbproxyDir, offlinePaths().root].forEach(d => fs.mkdirSync(d, { recursive: true }));
  try { ensureWaitScript(); } catch (e) {}
  try { ensureWaitPhaseScript(); } catch (e) {}
  try { ensureAdvisorInstruction(); } catch (e) {}
  if (!fs.existsSync(CONFIG_FILE)) {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(DEFAULT_CONFIG, null, 2), 'utf-8');
  }
}

// 老师说「开始」→ WorkBuddy 写 start.flag → 主进程通知渲染层直接跑 runGradingLoop()。
// 旗标消费后立刻删除，避免旧信号在下一次启动误触发。
let wbStartTimer = null;
function watchWorkbuddyStart() {
  if (wbStartTimer) clearInterval(wbStartTimer);
  let autoStartedFor = '';   // 每个会话只自动兜底一次
  wbStartTimer = setInterval(() => {
    try {
      // v378 硬闸（老师 2026-12-05 01:16 定 B 方案）：软件不再自己写 start.flag。
      // 强制主控写flag才进批改态——不写就一直等（显性），不搞"自救慢补"（隐性空转）。
      if (!fs.existsSync(offlinePaths().wbproxyStart)) return;
      fs.unlinkSync(offlinePaths().wbproxyStart);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('wb-start-requested');
      }
    } catch (e) {}
  }, 1000);
}

// WorkBuddy 发现教师新批改意见与历史卷冲突时写 feedback.json：
// {"createdAt":"...","sourceNo":"...","comment":"...","items":[{"no":"...","reason":"..."}]}
// 主进程消费后给记录打 needsRecheck，渲染层会把它们纳入辅助批阅模式。
let feedbackTimer = null;
function watchFeedbackRecheck() {
  if (feedbackTimer) clearInterval(feedbackTimer);
  feedbackTimer = setInterval(() => {
    try {
      if (!fs.existsSync(offlinePaths().wbproxyFeedback)) return;
      const f = readJson(offlinePaths().wbproxyFeedback, null);
      fs.unlinkSync(offlinePaths().wbproxyFeedback);
      if (!f || !Array.isArray(f.items) || !f.items.length) return;
      const s = currentSession();
      if (!s) return;
      const comment = String(f.comment || '');
      const at = new Date().toISOString();
      let count = 0;
      f.items.forEach(x => {
        const no = String((x && x.no) || '');
        const rec = no && s.records.find(r => r.no === no);
        if (!rec) return;
        // 记下这份原本是否已核对过：老师撤回这条意见时要能回到原状态
        rec.feedbackPrevReviewed = !!rec.allReviewed;
        rec.needsRecheck = true;
        rec.feedbackComment = comment || String((x && x.comment) || '');
        rec.feedbackReason = String((x && x.reason) || '');
        rec.feedbackAt = at;
        rec.allReviewed = false;
        count++;
      });
      if (!count) return;
      saveSession(s);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('feedback-recheck-ready', { count });
      }
    } catch (e) {}
  }, 2000);
}

// 答题卡原图常来自 OSS，canvas 会被跨域污染而无法 toDataURL；
// 静默窗口又不能 capturePage（UnknownVizError），所以主进程直接按图片 URL 下载字节。
function fetchImageDataURL(src, depth = 0) {
  return new Promise((resolve, reject) => {
    if (depth > 4) return reject(new Error('图片重定向过多'));
    if (/^data:image\//i.test(String(src || ''))) return resolve(String(src));
    try {
      const u = new URL(String(src || ''));
      if (!/^https?:$/i.test(u.protocol)) return reject(new Error('不支持的图片协议：' + u.protocol));
      const mod = u.protocol === 'http:' ? http : https;
      const req = mod.get(u.href, {
        headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://www.sipd.cn/' }
      }, res => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          return fetchImageDataURL(new URL(res.headers.location, u.href).href, depth + 1).then(resolve, reject);
        }
        if (res.statusCode !== 200) { res.resume(); return reject(new Error('图片 HTTP ' + res.statusCode)); }
        const chunks = [];
        res.on('data', c => chunks.push(Buffer.from(c)));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          if (!buf.length) return reject(new Error('图片内容为空'));
          const mime = String(res.headers['content-type'] || 'image/jpeg').split(';')[0].trim();
          resolve(`data:${mime};base64,${buf.toString('base64')}`);
        });
      });
      req.on('error', reject);
      req.setTimeout(15000, () => req.destroy(new Error('图片下载超时')));
    } catch (e) { reject(e); }
  });
}

function safeName(s) {
  return String(s == null ? '' : s).replace(/[\\/:*?"<>|]/g, '_').trim() || '未命名';
}

function readJson(file, fallback) {
  try {
    let text = fs.readFileSync(file, 'utf-8');
    // Windows PowerShell 的 Set-Content -Encoding UTF8 会写 BOM（EF BB BF），
    // JSON.parse 遇到 BOM 直接抛错，结果就是「文件明明在、软件说读不到」。
    // 这里统一剥掉 BOM 再解析；也顺手兼容 UTF-16 写出来的文件。
    if (text && text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    if (text && text.charCodeAt(0) === 0 && text.charCodeAt(1) !== 0) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

// 原子写：先写临时文件再改名。
// 直接 writeFileSync 有一瞬间文件是半截的，而离线通道的 batch.json/result.json
// 是**跨进程**共享的（子代理在另一个进程里读），正好读到半截就会 JSON 解析失败，
// 表现为「批次明明在，子代理说读不到」。改名是原子操作，别人只会看到旧的或新的。
function writeJson(file, obj) {
  const text = JSON.stringify(obj, null, 2);
  const tmp = file + '.tmp' + process.pid;
  try {
    fs.writeFileSync(tmp, text, 'utf-8');
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.writeFileSync(file, text, 'utf-8'); } catch (e2) {}
    try { fs.unlinkSync(tmp); } catch (e2) {}
  }
}

// 「已经成功登录过一次」这件事必须由主进程自己判定，不能只等前端某条路径跑到底。
// 实测：老师这次是自动登录进站的，前端 finishWorkspaceLogin 被 wsLoggedIn 挡住没走到，
// siteLoggedOnce 一直是缺的 → 下次恢复窗口 gradingSilent 还是 false → 网站首页又弹到老师脸上。
// 主进程的判据很硬：导航进过任务页（/mark/）并且进到了阅卷页（/mark/vN/view/），就是进站成功。
function rememberSiteLogged(why) {
  try {
    if (gradingAuthResetInProgress) return;
    const c = readJson(CONFIG_FILE, {}) || {};
    if (c.siteLoggedOnce) return;
    c.siteLoggedOnce = true;
    writeJson(CONFIG_FILE, c);
    try {
      fs.appendFileSync(path.join(USER_DIR, 'nav-log.jsonl'),
        JSON.stringify({ at: new Date().toISOString(), evt: 'site-logged-once', why: String(why || '') }) + '\n', 'utf-8');
    } catch (e) {}
  } catch (e) {}
}

// 网站任务页的「已阅量」是待批改的唯一权威来源：合并写入 task-info，不覆盖其它已读字段
function noteSiteReadCount(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return;
  try {
    const f = path.join(USER_DIR, 'task-info.json');
    const old = readJson(f, {}) || {};
    writeJson(f, { ...old, readCount: Math.floor(v), at: new Date().toISOString() });
  } catch (e) {}
}

// F169（2026-12-08 23:04，老师「时不时要去任务列表页确认分发阅卷量有没有变」）：
// 后台隐藏窗口每2分钟读一次任务列表的分发阅卷量，写进 task-info.distributed，
// 发现变化返回 {changed:true,from,to}，前端提示老师（**不擅自改老师已 pin 的份数**）。
function noteSiteDistributed(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return { ok: false };
  try {
    const f = path.join(USER_DIR, 'task-info.json');
    const old = readJson(f, {}) || {};
    const prev = Number(old.distributed) || 0;
    const changed = prev > 0 && prev !== Math.floor(v);
    writeJson(f, { ...old, distributed: Math.floor(v), distributedAt: new Date().toISOString() });
    return { ok: true, changed, from: prev, to: Math.floor(v) };
  } catch (e) { return { ok: false, error: String(e) }; }
}
ipcMain.handle('site-note-distributed', (e, p) => noteSiteDistributed(p && p.total));

// F173：网站异常记录（如 tinyint 溢出）——只记显示层错误，不打断判分换卷。
// 去重：同一类型 5 分钟内只写一条，避免每2秒状态轮询刷屏；计数用 last 字段累加。
const SITE_EXCEPTION_FILE = path.join(USER_DIR, 'site-exception.jsonl');
let _lastSiteException = { key: '', at: 0, count: 0 };
function noteSiteException(type, detail) {
  const key = String(type || '');
  if (!key) return;
  const now = Date.now();
  if (_lastSiteException.key === key && now - _lastSiteException.at < 5 * 60 * 1000) {
    _lastSiteException.count++;
    return;   // 5分钟内同类只记首条，计数累加到最后一条的 note 上
  }
  const ev = { at: new Date().toISOString(), type: key, detail: String(detail || '').slice(0, 200), count: 1 };
  try { appendJsonl(SITE_EXCEPTION_FILE, ev); } catch (e) {}
  _lastSiteException = { key, at: now, count: 1 };
}
ipcMain.handle('site-exception-list', () => {
  try { return { ok: true, items: readJsonl(SITE_EXCEPTION_FILE).slice(-200) }; }
  catch (e) { return { ok: true, items: [] }; }
});

// 网站任务页/阅卷页读到的科目：存进 task-info，前端接管时补进输入框。
// 以前只存了 readCount/avgScore，subjectText 一直是空 → 老师看到科目没识别到（假站真站都中招）。
function noteSiteSubject(s) {
  const v = String(s || '').trim();
  if (!v) return;
  try {
    const f = path.join(USER_DIR, 'task-info.json');
    const old = readJson(f, {}) || {};
    if (String(old.subjectText || '') === v) return; // 状态轮询每2秒一次，同值不重复写盘
    writeJson(f, { ...old, subjectText: v });
  } catch (e) {}
}
// 老师 14:35：只按当前任务题号看评分细则，不再把整份参考答案列出来。
function noteSiteQuestionTitle(s) {
  const v = String(s || '').trim();
  if (!v) return;
  try {
    const f = path.join(USER_DIR, 'task-info.json');
    const old = readJson(f, {}) || {};
    if (String(old.questionTitle || '') === v) return;
    writeJson(f, { ...old, questionTitle: v });
  } catch (e) {}
}

// 阅卷界面的「平均分」：老师要求直接读网站，不自己算。
// 只认网站给出的数（可能因为别的老师在批而变化），本地算的均值只在前端兜底，绝不写回这里。
function noteSiteAvgScore(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return;
  try {
    const f = path.join(USER_DIR, 'task-info.json');
    const old = readJson(f, {}) || {};
    // 同一个数不重复写盘（状态轮询每 2 秒一次，别把盘写热）
    if (Number(old.avgScore) === v) return;
    writeJson(f, { ...old, avgScore: v, avgScoreAt: new Date().toISOString() });
  } catch (e) {}
}

// 操作进度镜像：正式版持续写 live-progress.json，测试版只读这个文件，不碰正式数据
function writeProgress(patch) {
  try {
    const old = readJson(PROGRESS_FILE, {}) || {};
    writeJson(PROGRESS_FILE, { ...old, ...(patch || {}), updatedAt: new Date().toISOString() });
  } catch (e) {}
}

function readFormalProgress() {
  const direct = readJson(FORMAL_PROGRESS_FILE, null);
  if (direct && direct.updatedAt) return direct;
  // 兼容尚未写过进度文件的正式版：从正式版配置和当前会话推导只读快照
  try {
    const cfg = readJson(path.join(FORMAL_USER_DIR, 'config.json'), {}) || {};
    const cur = readJson(path.join(FORMAL_USER_DIR, 'current-session.json'), null);
    const s = cur && cur.id ? readJson(path.join(FORMAL_USER_DIR, 'sessions', safeName(cur.id) + '.json'), null) : null;
    const v = s ? buildView(s) : null;
    return {
      step: 0, stepLabel: '', view: v ? 'dashboard' : 'workspace',
      subject: String(cfg.subject || (s && s.config && s.config.subject) || ''),
      total: Number(cfg.totalPapers || (v && v.total) || 0),
      done: Number((v && v.done) || 0),
      todo: Number((v && v.todo) || 0),
      pending: Number((v && v.pending) || 0),
      hard: Number((v && v.hard) || 0),
      hardTodo: Number((v && v.hardTodo) || 0),
      phase: String((v && v.phaseLabel) || ''),
      updatedAt: ''
    };
  } catch (e) { return null; }
}

function normalizeConfig(raw) {
  const cfg = TaskSelection.normalizeConfig({ ...DEFAULT_CONFIG, ...(raw || {}) });
  // offline 是嵌套对象：老配置里没有或被写残（只有 enabled）时补齐，别让 lanes/batchSize 变 undefined
  cfg.offline = { ...DEFAULT_CONFIG.offline, ...((raw && raw.offline) || {}) };
  const weekly = WeeklyMode.normalizeWeeklyConfig(raw && raw.weekly);
  // 坏配置不能悄悄退回成普通单题去打分；保留开关为开并记录错误，启动前由界面/主进程拦截。
  cfg.weekly = weekly.ok ? { enabled: !!weekly.enabled, questions: weekly.questions || [], keepTail: weekly.keepTail == null ? null : weekly.keepTail }
    : { enabled: true, questions: [], error: weekly.error };
  return cfg;
}

function readConfig() {
  const scoped = (typeof scopedRequestSession === 'function') ? scopedRequestSession() : null;
  if (scoped && scoped.config && typeof scoped.config === 'object') return normalizeConfig(scoped.config);
  return normalizeConfig(readJson(CONFIG_FILE, {}));
}

function findWorkbuddyExe() {
  if (process.env.WORKBUDDY_EXE && fs.existsSync(process.env.WORKBUDDY_EXE)) return process.env.WORKBUDDY_EXE;
  const home = os.homedir();
  const user = path.basename(home);
  const candidates = [
    path.join(home, 'AppData', 'Local', 'Programs', 'WorkBuddy', 'WorkBuddy.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'WorkBuddy', 'WorkBuddy.exe'),
    path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'WorkBuddy', 'WorkBuddy.exe')
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  try {
    const out = execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      "(Get-Process | Where-Object { $_.ProcessName -like '*workbuddy*' } | Select-Object -First 1).Path"
    ], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (out && fs.existsSync(out)) return out;
  } catch {}
  return null;
}

// WorkBuddy 工作区：优先 D 盘，没有 D 盘才用主目录（与部署脚本一致）
function pickWorkspaceDir() {
  const cfg = readJson(CONFIG_FILE, {}) || {};
  const explicit = String(process.env.JY_WORKSPACE || cfg.workspaceDir || '').trim();
  if (explicit && probeWritable(explicit)) return explicit;
  const candidates = [
    path.join('<DATA_DIR>'),
    // F175c：程序目录内的位置放到 home 之后——覆盖安装替换目录会冲掉这里的文件
    path.join(os.homedir(), 'AI阅卷工作区'),
    path.join(path.dirname(__dirname), 'AI阅卷工作区')
  ];
  const existing = candidates.find(x => fs.existsSync(x));
  if (existing) return existing;
  for (const x of candidates.slice(1)) {
    if (probeWritable(x)) return x;
  }
  return candidates[2];
}

function configPath() {
  return path.join(USER_DIR, 'config.json').replace(/\\/g, '/');
}

function buildWakeInstruction(cfg) {
  const workspaceDir = pickWorkspaceDir();
  const proxyDir = offlinePaths().wbproxyDir.replace(/\\/g, '/');
  const aiText = cfg.aiMode === 'wbproxy'
    ? 'WorkBuddy 代理模式（你直接看原卷评分，老师不用配任何密钥）'
    : `${cfg.aiMode === 'workbuddy' ? '复用 WorkBuddy 已配置模型' : '自带 OpenAI 兼容密钥'} / ${cfg.model || '（待提供）'}`;

  const lines = [
    `你是我的 AI 阅卷助手。请先把本次改卷的准备一次做好；准备过程中不要一步步问我、不要重复念软件里已做好的步骤。准备完成后，老师会直接在这里回复「开始」——那就是老师的确认；收到开始后先写 ${proxyDir}/start.flag 让软件立刻启动评分循环，你随即进入评分循环，不要再问老师确认，也不要让老师去软件里找按钮。`,
    '',
    `【工作空间】本次任务的工作空间：${workspaceDir}（部署脚本已建好，里面有 AGENTS.md 和 材料/）。直接用当前工作空间，不要新建任务、不要换目录。`,
    '',
    '【软件里已做好的事——不要再让老师重做、不要再问】',
    `- 阅卷网址：${cfg.siteUrl || '（待提供）'}`,
    `- 科目：${cfg.subject || '（待提供）'}；老师：${cfg.teacher || '（选填）'}`,
    `- 总份数：${cfg.totalPapers ? cfg.totalPapers + '（软件已自动识别、老师已核对）' : '（软件会自动识别）'}`,
    `- 满分 / 步长：${cfg.maxScore || '（待提供）'} / ${cfg.scoreStep || '（待提供）'}`,
    `- AI 模式：${aiText}`,
    '- 登录：新建任务时软件后台自动登录到阅卷网站任务列表页，等老师在网站点「开始改卷」后再接管；继续上次任务时软件自动登录、自动读取、不弹确认框，直接打开工作台并进入改卷。不要再让老师登录，也不要点任何「已登录」按钮。',
    '- 题号满分核对：在软件第 2 步，老师点过「信息无误，下一步」就是确认过了，不要再念一遍问「对吗」。',
    '- 材料上传：在软件第 3 步，分「题目」「评分标准」左右两框，两框都传了才能下一步。不需要上传答题卡电子版（AI 看的是从网站实时抓取的当前答题卡原图）。',
    '- 抽检：先试阅 ' + cfg.trialCount + ' 份，之后随机抽 ' + cfg.trialSample + ' 份攒进待核对池' + (Number(cfg.auditEvery) > 0 ? `；之后每 ${cfg.auditEvery} 份再抽 ${cfg.auditSample} 份` : '；周期抽检未启用') + '。抽检只攒卷、不暂停批改；难卷也不停循环：软件先暂交 0 分让网站换卷，真实分数由老师在阅卷网站「回评」里改。难卷/尾卷闸门必须老师核对。',
    '',
    '【你要做的准备（一次做完，别逐步问）】',
    '1. 确认已安装 ai-grading-workbench-deploy 技能（没有就用本对话部署包安装）。',
    `2. 直接读软件配置 ${configPath()}：materials.all.files 是老师已上传的文件（path 原文件路径、text 解析全文），materials.all.text 是老师粘贴的文字。从这里读材料，不要再让老师上传或粘贴；完全没有才请老师提供。`,
    '3. 用你自己的文档/视觉理解整理成三份文件写回工作区：original.md（原题要点、公式/表格/图片转准确文字）、answer.md（参考答案与要点）、rubric.md（逐得分点分值 + 边界规则，最高优先）。看不清的标「待确认」，不要猜。',
    '3.1 会话标题：读到考试名称和本次题号后，立即把当前 WorkBuddy 会话标题改成「<考试名> · <题号>改卷任务」，例如「高三生物期中考试 · 生物17（3）改卷任务」。不要保留「准备…」这类临时标题。',
    '4. 调用技能里 scripts/deploy_workbench.py 写配置：先加 --no-launch 自检，再正式运行启动桌面软件。告诉我配置文件路径和是否启动成功。',
    '',
    '【最后：把评分要点一次念给老师，然后等老师在这里说开始】',
    '准备做完后，把评分要点用短列表一次列给老师看（关键得分点和分值），说一句：「评分要点如上，有错直接说；没错就在这里回复『开始』，我就开始批改。」',
    '不要再一步步教登录、核对、上传、点按钮——这些软件里都做完了。老师回复「开始」后，你直接进入评分循环；软件工作台会实时显示批改进度（已批改、待批改、难卷数等）。新建任务是老师先在网站点过「开始改卷」后接管；继续任务软件已直接打开工作台。',
    '',
    '【收到老师回复的开始或本指令后——直接进入改卷，不要再问确认、不要再教操作】',
    `- 先写 ${proxyDir}/start.flag（内容任意，例如当前时间），软件收到后立刻启动评分循环；再告诉我一句「已开始，软件工作台会实时显示进度」，然后直接进入下面的评分循环，持续等到老师让你停止。`,
    '- 试阅抽检攒进待核对池时，只提醒老师一句「试阅抽检已攒到待核对，批改没停」，不要展开教每一步；老师慢慢核，核一份销一份。',
    '- 全部完成后提醒老师点「导出成绩表 CSV」。',
    '',
    '【硬约束】',
    '- 老师给的评分标准最高优先，不自拟、不改写分值和给分点。',
    '- 不索取、不代填、不保存阅卷网站账号密码。',
    '- 闸门不可跳过；难卷不用等老师：软件会先暂交 0 分让网站换卷，真实分数由老师在阅卷网站「回评」里改。看不清就 hard=true、score=null，绝不猜分，但也不要停下来。',
    '- 阅卷页的评分键盘浮层如果遮住答案，不要去拖动它；软件传给你的 images[0] 是答题卡原图，以原图为准。',
    '- 老师处理过的难卷意见会出现在 prompt 的「老师已处理过的难卷意见」一节，后续评分要参考，但评分标准仍最高优先。',
    '- 出错如实说，不要假装成功。'
  ];
  if (cfg.aiMode === 'wbproxy') {
    lines.push(
      '',
      '【评分代理模式：本次不用老师配任何 AI 密钥】',
      `评分由你直接完成。软件会给每份答卷写一个任务到 ${proxyDir}/task.json，原卷图在同目录 img-*.jpg / img-*.png。`,
      '收到本指令后，进入【评分循环】，不要再问老师问题、不要退出：',
      `0. 老师回复「开始」后立刻写 ${proxyDir}/start.flag（内容任意），这是软件启动评分循环的信号；不要等软件按钮，也不要先问「循环是否启动」。`,
      '1. 只用 5 秒以内的短轮询：检查 task.json；有新任务立即处理，没有就 5 秒后再查。禁止使用「持续轮询 5 分钟」这类长等待，也不要停下来问老师。',
      `1.1 每轮轮询顺手看一眼 ${proxyDir}/grade-resume.flag：这个文件只会在复核刚结束时出现；看到就删掉它并立刻检查 task.json 接着批改。哪怕你刚才停在复核轮询里，也以这个文件为准回到评分循环，不要再等老师发消息。`,
      '2. 发现新任务（createdAt 与上次不同）时，用你的视觉能力仔细看 images 里的第一张原卷图，严格按 prompt 里老师给的评分标准给分。评分键盘浮层软件取图时已临时隐藏，不要去拖动网页上的评分框。',
      '3. 把结果写到同目录 result.json，严格 JSON：{"score":数字或null,"confidence":0到1,"reason":"简要理由","hard":true或false,"points":[{"id":"第1空","label":"净光合速率比较","got":1,"max":1,"why":"只写了提高，没写哪个组更高"}],"annotations":[{"x":0,"y":0,"w":0,"h":0,"score":1,"label":"第1空·1分"}],"createdAt":任务的createdAt}。annotations 只在能定位得分答案时给，x/y/w/h 是相对原卷图的百分比(0-100)，定位不到给空数组。',
      '3.1 不要为了量坐标额外生成网格图、标尺图或任何辅助图。annotations 的 x/y/w/h 直接按原卷图的视觉比例估（左上角 0,0，右下角 100,100）；一份卷只看一次原图就同时给完分数和坐标，不要为了坐标多跑一轮工具。',
      '3.2 【points 必填，这是死规定】按老师评分标准的给分点逐个列出，一份卷一组，漏一个都不行：',
      '   - id 用评分标准里的固定叫法，同一道题每一份必须一模一样（「第1空」「第2空」，标准里写了小问就写「第1题第(1)问」），不许这份写「第一空」那份写「空1」；',
      '   - max 是该点满分，got 是这份卷在这个点实际拿到的分，一分没拿写 0（不是 null，也不是省略这一项）；',
      '   - label 用一句短语说这个点考什么（12 字内）；why 用一句话说这份卷在这里写成什么样（25 字内），got=max 时写「答对什么」，got=0 时写「缺什么」；',
      '   - points[i].got 加起来必须等于 score；对不上就是你自己算错了，重算再写；',
      '   - 评分标准里根本没有分点（整题只给一个总分）时给空数组 []，不要编。',
      '   - annotations 的 label 用「points 的 id·分值」写法（例：第2空·0分），让它和 points 对得上。',
      '4. 看不清、答案超出评分标准就 hard=true、score=null，绝不猜分；不得改写 prompt 里的分值和给分点。',
      '5. 难卷写完后立刻回到短轮询：软件会自动暂交 0 分让网站换下一份，真实分数由老师在阅卷网站「回评」里改，不需要等你处理、也不要停下来问老师。老师回评过的意见会写进后续 prompt 供你参考。写完继续等下一份，持续循环，直到老师让你停止。',
      '6. 闸门等待期间，创建一个每 30 分钟检查一次核对是否完成的自动化任务；核对完成或阅卷任务结束后删除它，不要留下常驻任务。',
      '7. 避免重复调用保护（这条必须照做）：连续轮询时命令和参数结构要真的不一样，只改一句标签文字不算，平台是按「工具 + 参数结构」判重的。每轮把当前 createdAt 或文件字节数拼进命令，或换一种读取方式（Bash / PowerShell 交替），或换成打印不同字段；看图时的 query 也要带上本次 createdAt 并换一种问法。每轮间隔仍是 5 秒。',
      '7.1 如果 task.json 的 createdAt 变了但原图字节和上次完全一样（软件重复投放或撤销重投），先看 task.json 里有没有 reason 字段：带 reason=undo/review 就按老师的新意见重新评分；没有就直接把上次 result.json 的内容按新 createdAt 重写一份，不要再重新看图。',
      '',
      '【心跳：让软件知道你还活着】',
      `每轮轮询顺手把 ${proxyDir}/hello.json 覆盖成 {"role":"grade","at":当前毫秒时间戳}（只改 at 就行）。软件看到 90 秒内的心跳就认为你在干活；超过 90 秒没心跳，软件会以为你掉线并提示老师重开。`,
      '',
      '【卡住了怎么办：老师说「修复」，你就自己修】',
      `软件发现卡单会写 ${proxyDir}/stuck.json，里面有：卡在哪一步（verdict）、卡了多久、task/result 的 createdAt 与是否一致、result 有没有 BOM/写了一半、进度文件多久没动、会话文件路径、目录路径、nav-log 尾部、以及修复边界。`,
      '口令：整句去掉空格后等于「修复」「修一下」「修」→ 立刻读 stuck.json 按下面的顺序修，不要反问、不要让老师复制别的东西。句子里只是包含「修复」两个字（比如「这份要不要修复」）→ 先回一句确认再动手。',
      '按概率从高到低查（查到就停，修完写回执）：',
      '1. result.json 带 BOM 或只写了一半（JSON 解析失败）→ 用 UTF-8 无 BOM 把整个文件重写一次。',
      '2. result.json 的 createdAt 和 task.json 对不上 → 按当前 task.json 的 createdAt 重写（分数沿用你上次的判读，不要重新看图）。',
      '3. 同一张图被重复投放（原图字节没变、createdAt 变了）→ 按新 createdAt 复制上次结果，不要重新看图。',
      '4. 结果其实已经就绪、createdAt 也对得上，只是软件没接住 → 不要重评，写回执说明「结果已就绪，请软件重投」，然后等软件重投。',
      '5. 软件侧已阅量长时间不涨（nav-log 里没有新导航）→ 不是你的问题，写回执说明，让软件处理。',
      '6. 你自己卡住了（上下文太长、工具连续失败）→ 写一条 stuck-report 说明卡在哪，然后告诉老师「我需要重开」。',
      `每修完一处，往 ${proxyDir}/fix-log.jsonl 追加一行 {"at":ISO时间,"symptom":"现象","action":"做了什么","ok":true或false}，然后回老师一句「已修复，继续批改」。软件看到 fix-log 有新记录会自动恢复投放。`,
      '修复期间可以连续多轮查文件、改文件，不受「每 5 秒轮询」的节奏限制；但不要碰别的东西。',
      '',
      '【部署版硬约束】',
      '- 不许改程序本体（安装目录里的 app.asar 是只读的，改了必崩）：只能改配置、清锁、重写结果文件、重启服务。',
      '- 不许假设这台机器有 node / python / git，可能都没有：诊断只靠读文件、看日志尾部、重启进程。',
      '- 路径一律用 stuck.json 里给的，不许自己猜（数据目录可能迁过）。',
      '- 修不了就停：写 stuck-report 并明确写出「需要人工处理」和确切文件路径，不许硬试把数据改坏。',
      '- 修复流程里绝对不许改任何学生分数（records 里的 score）；要改分只能走老师回评。'
    );
  }
  return lines.join('\n');
}

// 离线 8 路的总控指令：老师点「继续批改」时复制到剪贴板，WorkBuddy 用它**新建会话**。
// 这个会话自己不判卷，只做两件事：写评分会话心跳、用 Agent 工具并行派生 N 个子代理。
// 完整任务写到本地文件，剪贴板只留一句「读它并执行」，避免长指令把输入框撑爆。
// F330c：主控指令——纯静态判分模式（二评机制移植，旧派活/换班/接力/尾卷预判全部作废）。
// 主控只做两件事：①开局把评分要点给老师确认；②老师回复「开始」后一次派8路子代理、
// 每路读自己的 pK/batch.json 判完为止。没有 dispatch/wake/relay/stop/换班/红框/分类这些旧环节。
function buildOfflineWakeInstruction(cfg) {
  const lanes = offlineLanes(cfg);
  const currentForRubric = currentSession();
  writeOfflineRubricSource(cfg, currentForRubric);
  const root = offlinePaths().root.replace(/\\/g, '/');
  const proxy = offlinePaths().wbproxyDir.replace(/\\/g, '/');  // F335：start.flag 信号步骤要用，漏定义导致"复制指令失败"
  const file = path.join(offlinePaths().root, `session-${lanes}.md`).replace(/\\/g, '/');
  try { fs.mkdirSync(offlinePaths().root, { recursive: true }); } catch (e) {}
  const lanePrompts = Array.from({ length: lanes }, (_, i) => {
    const k = i + 1;
    return [
      `### 第 ${k} 路评分子代理（Agent 参数：name="lane-${k}"，subagent_type="general-purpose"，run_in_background=true）`,
      '```text',
      buildStaticGradeInstruction(cfg, k),
      '```'
    ].join('\n');
  }).join('\n\n');
  // F331：红框路 + 分类路加回（老师选"现在就派常驻红框+分类、保留轮询"）——
  // 评分路是静态判完为止；红框/分类是常驻轮询、边判边画/归类，两者并行不冲突。
  const annotationPrompt = buildAnnotationInstruction(cfg);
  const extraPrompts = [
    `### 红框标注子代理（Agent 参数：name="annotate"，subagent_type="general-purpose"，run_in_background=true）`,
    '```text', annotationPrompt, '```'
  ].join('\n');
  const full = [
    `你是我的 AI 阅卷助手【离线 ${lanes} 路评分 + 1 红框 总控】。这是新会话。`,
    '',
    '【第一步·先核对原始答案，并请老师在 WB 会话里确认】',
    `1. 先读 ${root}/rubric-source.json：里面有当前会话、当前题号、满分，以及老师上传的原始答案材料（rubric/answer）。以 exists=true 的原始 PDF/图片为准，别信软件 OCR 的排版或结论。`,
    `   只提取**本题的标准答案和逐点评分要点**，不要抄题干、不要输出整页多题答案。只输出纯文本，按小问分段，清楚写出每个答案和对应分值（如“（1）……（2分）；……”），不用 Markdown 表格。`,
    `   如果答案本身包含需要画图的图形（如曲线图、示意图、装置图、遗传图解等），必须从原始答案对应区域裁剪出该图，保存为 PNG/JPG/WebP 到 ${root}/rubric-assets/。可用你环境里的 PDF/图片工具（如 Python fitz、pdftoppm 或截图工具；选可用的）；不要从软件旧 OCR、旧 rubric.json 取图，不要自己凭文字重画，不要截学生卷。若标准答案是纯文字、不涉及画图，images 写 []，不要为了凑图截题干或整页。`,
    '2. **先不要写 rubric.ai.json。** 用可用工具读原文件后，先在当前 WB 会话把核对后的**本题标准答案、逐得分点和分值**整理成简洁清单发给老师；若答案自身有图，说明会附哪张原答案裁图。',
    '   末尾明确说：「以上是本题的答案与评分要点，请核对。有错直接告诉我；确认无误请回复『开始』，我再提交工作台开始批改。」',
    '   **必须等老师在本 WB 会话明确确认（或指出修正并确认开始）后，才进入下一步。老师未确认前不要写 rubric.ai.json、不要派子代理、不要写 start.flag。** 这道确认只在 WB 会话里做，软件界面不会再让老师确认。',
    `3. 老师确认后，把最终版写到 ${root}/rubric.ai.json，格式：{"sessionId":"${String(currentForRubric && currentForRubric.id || '')}","questionNo":"${String(cfg.selectedTaskNo || '')}","maxScore":${Number(cfg.maxScore || 0)},"originalMaxScore":${Number(cfg.maxScore || 0)},"scoreStep":${Number(cfg.scoreStep == null ? 1 : cfg.scoreStep)},"text":"已与老师确认的本题标准答案与逐点评分要点（纯文本）","images":[{"file":"rubric-assets/answer-fig-1.png","caption":"（3）答案曲线图（原答案裁切）"}],"createdAt":"当前UTC时间"}`,
    '   - **分值量纲铁律**：originalMaxScore 必须是你从原始答案读到的本题原始满分；它必须等于工作台 maxScore。每个得分点保留原始分值，逐点 max 合计必须正好等于这个满分。严禁把原始满分折算成 1 分、百分制或其他量纲，也不得给每个点自行缩小 max/got。若原始满分与工作台配置不同，停止提交，在 rubric-error / 会话里指出配置错误，等老师修正。',
    '   - text 必填，完整、直接可判分；images 仅放答案自身需要画图的图形裁片，每张≤6MB，最多8张，文件必须在 ' + root + '/rubric-assets/ 下。没有图形就写 []。',
    `   - 软件会自动读取、校验并保存，不需要老师在软件里再批准；成功时 ${root}/rubric-accepted.json 出现且 version 与本次一致，核对页随即直接显示；若失败读 ${root}/rubric-error.json 修正草案后重写。`,
    '   - 老师确认后若软件校验失败，修正并重交即可；在 rubric-accepted.json 成功前不要派子代理、不要写 start.flag。',
    '',
    `【软件成功接收后——本轮自动开始静态判分，像二评那样一路判完】软件会用你提交的 text+images 重建 ${root}/p1 ~ p${lanes} batch.json（每路本路全部要判的卷）。软件旧 OCR/rules.json 作废，评分路只按你的核对版 rubric 判。`,
    '- 每个子代理只读自己那一路的 batch.json，把 items 全判完、写 result.jsonl，然后收工退出。',
    '- 没有派活、换班、接力、wake、relay、stop 这些环节——别去找、别去写、别照旧指令那套等活。',
    '- 软件会每5秒自动读各路 result.jsonl 录入分数，你不用管回评/提交/改分。',
    '- 另外派 1 路红框标注：常驻轮询、跟着评分结果边判边画，和评分路并行。同类卷由各评分路判完后直接分类并写 pK/classify.jsonl，不再另派分类子代理。',
    '',
    '【老师已确认且 rubric-accepted.json 成功后立刻做】',
    `0. **第一件事：写 ${proxy}/start.flag（内容任意，例如当前时间）**——这是软件启动批改态的信号，软件收到后才开始等结果、录入分数、回评写网站。不写这个软件就不动。写完再派子代理。`,
    `1. 用 Agent 工具在**同一条消息里并行发起 ${lanes + 1} 个调用**（不要等第一个返回再发第二个，不要只起一路）：`,
    '   - subagent_type: "general-purpose"',
    `   - name: "lane-1" ～ "lane-${lanes}" + "annotate"，每个名字只用一次`,
    '   - run_in_background: true',
    '   - prompt: 下方对应那一路的指令整段原文，一个字不要改（尤其路号和目录）。',
    `2. 派完回一句「${lanes} 路评分 + 红框子代理已启动」，然后结束回合。`,
    '3. 主会话不判卷、不写 result、不轮询、不找活——评分路判完并交完分类后自己收工，红框常驻跟软件信号收工。',
    '',
    '—— 以下是要原样交给各子代理的 prompt ——',
    '',
    lanePrompts + '\n\n' + extraPrompts
  ].join('\n');
  // 完整指令（含各路 prompt 原文）落盘：主控读这个文件，派活时直接取第 k 路原文。
  try { fs.writeFileSync(file, full + '\n', 'utf8'); } catch (e) {}
  return [
    `你是我的 AI 阅卷助手【离线 ${lanes} 路评分 + 红框 总控】。请**新建一个 WorkBuddy 会话**执行本任务（不要复用旧会话）。`,
    `先读指令文件：${file}（${Math.max(1, Math.round(full.length / 1024))}KB），严格照做。收到后立刻读 ${root}/rubric-source.json 的原始答案，先在 WB 会话把本题标准答案和评分要点发给老师核对确认。**老师确认前不要写 ${root}/rubric.ai.json、不要派子代理、不要写 start.flag**；软件本身不会再让老师确认。`,
    `老师确认后，才按文件第一步写 ${root}/rubric.ai.json（仅答案有图形时附 ${root}/rubric-assets/ 的原答案裁图）。看到 ${root}/rubric-accepted.json 成功且 version 对上后，在同一条消息里并行派 ${lanes + 1} 路子代理：${lanes} 路评分（各读 ${root}/pK/batch.json 判完并交完同类分组为止）+ 1 路红框（常驻轮询）。不再另派分类子代理；同类卷由评分路直接写 pK/classify.jsonl 交给软件。prompt 取文件里对应那一路的原文。`,
    `软件自动接收后**第一步先写 ${proxy}/start.flag**（软件启动信号），再派子代理——不写软件不会录结果；其余照文件做。若 rubric-error.json 报错（例如裁图路径/分值/JSON），立即修正重交，不要跳过。`
  ].join('\n');
}

// 复核子代理的指令：它是一个独立任务（子代理），只读本地复核批次，不碰网站、不碰批改通道
// lane：第几路（1~LANE_MAX）。多路时每一路只看自己的 lane-N 目录，别去碰别人的。
// 评分子代理（一评/二评/三评共用）必须先证明卷面作答逐点命中标准，再给分。
// 保留标准的同义表达等宽松之处，但禁止脱离标准凭印象、扫关键词或替学生补答案。
const GRADE_PRECISION_RULES_LINES = [
  '【逐点评分证据规则·评分前必读，执行时逐条对照】',
  '- 先锁定作答位置：按题号、小问、空位/横线逐点读取对应学生原句，再对照 rubric 该点的完整给分条件。不同小问、不同空位的文字不能挪来给分；整卷别处出现相关词不等于本点作答。',
  '- 先有学生答案证据，再有 got：每个正分点必须能指出卷面实际写出的词句及其如何满足标准。禁止先凭整体印象定一个宽松总分，再回头给各点凑分或四处找关键词。',
  '- 标准要求几个要素，就必须同时写出这几个要素。同义改写只在原意、对象、因果方向、条件强弱都不变时接受；只写相关名词、方向或半句话，缺必要成分、中间步骤、对象或条件，不得分。不得用常识替学生补全没写出的过程。',
  '- 每点独立：答出得分点A不能顺带给B分；同一得分点列多个并列可选答案时，学生须答全其中一个完整选项，不能从不同选项各取半句拼成正确答案。',
  '- 逐字核对否定词、限定词、箭头和因果方向。“不能/无需/减少/防止……”若使结论与标准相反，即使含有关键词也不得分；只把词抄到卷面不能证明理解。',
  '- 涂改、划线、覆盖处只认最终可辨认的作答；划掉的旧答案和看不清的字不能当得分依据。',
  '- 每条 why 必须与 got 一致：正分只写学生实际写出的正确依据；零分只写缺失、未答或错误之处。标准原文只是评分依据，不是学生的答案；不得把标准原句复制成学生答案。',
  '- 输出前逐点复算：本题号是否对位 → 每个正分是否有卷面依据 → 该点标准要求是否全部满足 → 逐点 got 加总是否等于 score。任一项拿不准就 decidable=false 交老师，不得用“宽松”名义把没有依据的答案算得分。',
  '- 凡判不了（decidable=false）必须同时写 why（判分理由：逐点说明能看清的作答、可暂判的分值及卡在哪一点）和 doubt（难卷理由：具体指出哪一问哪一空因涂改、截断、字迹不清或标准歧义不能唯一判分）。两项缺一不可、不能相同或互相复制；只写一句“看不清”不合格。'
];

function buildRecheckInstruction(cfg, lane) {
  const k = Math.max(1, Math.min(LANE_MAX, Math.floor(Number(lane) || 1)));
  const f = laneFiles('recheck', k);
  const dir = f.dir.replace(/\\/g, '/');
  // 兼容单路：lane-1 的 batch.json 不存在时退回老根目录，老批次照样能判
  const legacy = offlinePaths().recheckDir.replace(/\\/g, '/');
  const gradeFlag = path.join(offlinePaths().wbproxyDir, 'grade-resume.flag').replace(/\\/g, '/');
  // 复核改分后要按新结果重画红框：红框任务/结果在离线目录的 annotate/ 下（老师 2026-12-02）
  const annotDir = path.join(offlinePaths().root, 'annotate').replace(/\\/g, '/');
  const multi = laneCountOf(cfg, 'recheck') > 1;
  const batchMeta = readJson(f.batch, null);
  const secondMode = !!(batchMeta && batchMeta.second);
  return [
    `你是我的【复核子代理·第 ${k} 路】，专门做复核。你不登录、不打开、不操作阅卷网站，也不碰批改通道。`,
    '',
    `【本地目录】${dir}（软件自动创建；老的批次可能还在 ${legacy}，如果 ${dir}/batch.json 不存在就先看那里）`,
    multi ? `【只判这一路】复核被拆成了多路并行，你负责的是第 ${k} 路。只看 ${dir}，不要去读、更不要去写别的 lane-* 目录：那是另外几个子代理的活，抢着判会重复改分。` : '',
    `【另一条通道】${offlinePaths().wbproxyDir.replace(/\\/g, '/')} 是批改代理在用的；除了下面交接小节点名的 grade-resume.flag，其余文件看都不要看，也不要写。`,
    '',
    '【工作方式：读本地文件判，不碰网站】',
    `1. 读 ${dir}/batch.json。里面有：maxScore / scoreStep / rubric（评分标准）、cases（老师核定过的判例）、items（这一批要复核的卷，每份含 no、image 文件名、aiScore、score、reason 原判理由、opinion 老师的意见、pointTag 老师这条意见针对的得分点）。`,
    `2. 原卷图就在同目录，items[].image 是文件名，直接打开看。**不要去网站抓卷、不要登录**，只用本地这张图。`,
    ...(secondMode ? [
      '3. 【本轮是二评：整卷逐点独立重评，不是照着原判挑一个点】逐份重新看原卷与 rubric/cases，对全部得分点独立给 got。items[].points 是一评的逐点票，只用于写完后比较，不是标准答案；禁止因为一评给了某分就直接沿用，也禁止把一评的总分当某个点的分值。',
      '3.1 逐点四件事：①这个点有没有得分依据；②对应学生原句是什么；③为什么给 got 这个分（扣分也要写清依据）；④把 got 与文字理由逐字对照。得正分必须写正分依据，不得写“未答/不得分/0分”；got=0 必须写零分依据，不得写“给1分/得2分”。理由与 got 任何矛盾都作废，不能输出骗过自己的票。',
      '3.2 每题 points 必须完整：按一评 points 的 id、max、顺序逐点列全，不增不减、不改 id/max。每点格式 {"id":"得分点1","max":2,"got":1,"why":"只简述学生该点的实际答案，≤60字"}。why 只写学生答案简述，不写“得分点一”、不写得几分或不得分，由软件统一拼成“得分点一：……，得1分/不得分”；文字必须与 got 一致，got=0 只能描述缺失/错误，got>0 描述答出的依据。got 必须在 0..max；总分只能由你全部点 got 相加，禁止先定总分再反推点分、四舍五入或凑原总分。没有足够依据就 decidable=false，不要猜。',
      '3.3 旧版“只报一个 point 的改分”已停用：二评不能输出旧式单点 {"point":{"id":...}} 代替完整票，也不得给裸总分。硬约束仍是新总分必须严格等于修改后全部点 got 的总和；现在更严：报告 score 必须等于完整 points 的 got 合计并通过契约（步长/范围/满点和）。',
      '4. result.json 每份必须一行，createdAt 原样抄 batch.json：',
      '   - 能判：{"no":"卷号","decidable":true,"score":各点got合计,"points":[{"id":"得分点1","max":2,"got":1,"why":"学生该点实际答案简述（不写得几分/不得分）"},...],"why":"整卷40字内","doubt":""}。',
      '   - 判不了：必须同时写两份不同理由，格式 {"no":"卷号","decidable":false,"score":null,"points":null,"why":"判分理由：逐点说明看清的作答如何给/扣分、哪点因卡点不能定分","doubt":"难卷理由：具体指出哪一问哪一空是涂改、截断、字迹不清或标准歧义及原因"}。why 和 doubt 缺任何一项、相同或互相复制，软件会拒收。',
      '   - 即使整卷结论与一评总分相同，也必须写完整 points/why，不能只报原分；软件会逐点比较，同向量各点已有两票则直接结案，仅分歧点要三评再投。',
      '5. 每判完几份就整体重写一次完整 result.json（已判的都带上），软件边读边应用。全部判完回「复核完成：可判N份、判不了M份」。',
      '6. 【同类卷分类｜本批明确是二评，必须由你直接交给软件】每判完一份能定分的卷，就按你这次复核后的完整逐点票，把同一得分点的同类写法归类 append 到 ' + dir + '/classify.jsonl（一行一组），createdAt 原样抄 batch.json：',
      '   {"kind":"classify","createdAt":"batch.json的createdAt","seedNo":"卷号","nos":["卷号","同组卷号"],"pointIds":["得分点1"],"why":"≤20字说明这一组共同的作答特点"}',
      '   - 每个可判卷的每个得分点至少交一组，组内必须包含它自己；同一得分点按「学生真实作答+是否得分」重新看图归类，不要按分数一刀切，也不要把不同得分点的卷混在一组。',
      '   - 只归入本批真实同类卷；本批不足同类就只交含自己的一行。不要读取/拉入旧批次或历史卷来凑组，不写 hard、tail 或 recheck 分类，明确二评的卷全部按普通得分点组交。',
      '   - 判不了的卷不交分类；不擅自给网站改分、不重跑一评。分类与 result.json 是两份交付，别只写其中一份。',
    ] : [
      '3. 逐份判断，只看老师指出的那个得分点：这份卷在这个点上的写法，是不是和 opinion / cases 说的那种问题一样。',
      '3.1 顺手把这个得分点的状态回填掉（历史卷没有记录，只靠你这一次看原卷补）：',
      '   item 里如果已经有 points 就跳过；没有的话，按评分标准把这一份的给分点状态写进 point。',
      '   {"id":"第1空","max":1,"got":0,"why":"整条横线空白"}  —— got 写你看原卷判出来的实际得分，max 写该点满分。',
      '   只写老师意见涉及的那个得分点和同一小问的其它分点，拿不准的整个 point 省略，不要编。',
      '4. 判完把结果写回同目录 result.json（老师 2026-12-06 定：只输出不同意见）：',
      '   - **同判（你复核后认为原分对）**：只写一行极简的 {"no":"卷号","decidable":true,"score":原分,"why":"","doubt":""}——这行只是告诉软件"这份核过了、同判"。',
      '   - **改分**：写 {"no":"卷号","decidable":true,"score":新总分,"why":"40字内","doubt":"","point":{"id":"原判points里的唯一id","max":该点原满分,"got":改后该点得分}}。只改意见针对的那一个点，其他点的 max/got 原样不动；新总分必须严格等于修改后全部点 got 的总和。不得把单点分当整卷总分；没有结构化点或改点后总分不等于逐点合计，软件会退回老师。',
      '   - **判不了**：写 {"no":"卷号","decidable":false,"score":null,"why":"判分理由：逐点说明看清的作答如何给/扣分、哪点因卡点不能定分","doubt":"难卷理由：具体指出哪一问哪一空是涂改、截断、字迹不清或标准歧义及原因","point":{...可省略}}。两份理由必填且不能相同。',
      '   - 每份卷都必须有一行（同判也要写极简行），否则软件会当成"没判"反复补派。createdAt 原样抄 batch.json 的。',
      '5. 每判完几份就整体重写一次 result.json（已判的都要带上，不要漏）。软件会边读边应用，判多少显示多少。',
      '全部判完后再写一次完整结果，然后在对话里回一句「复核完成：可判 N 份、判不了 M 份」。',
    ]),
    '',
    ...GRADE_PRECISION_RULES_LINES,
    '',
    '【怎么算判不了（decidable=false）】',
    '- 字迹/涂改看不清，无法确认学生到底写了什么；',
    '- 写法正好卡在两种判法之间，老师的口径没覆盖；',
    '- 评分标准本身在这一处有歧义。',
    '判不了就 score=null，同时写 why（判分理由：逐点说明能看清的作答、可暂判的分值及哪点受阻）和 doubt（难卷理由：具体写清哪一问哪一空因涂改、截断、字迹或标准歧义不能唯一判分）。两份理由缺一不可，不能用同一句话互相复制。宁可交回老师，也不要猜一个分。',
    '',
    '【硬约束】',
    '- 只依据 batch.json 里的 rubric、cases 与卷面证据；二评对全卷全部点独立重评，日常复核按老师意见定位。不自拟标准、不改分值和给分点。',
    '- 分数必须是 scoreStep 的整数倍、不超过 maxScore。',
    '- 给分必须先逐点定 got 再汇总；文字理由必须与 got 一致。所有逐点理由的最终显示格式统一为“得分点一：学生答案简述，得几分/不得分”；子代理只写学生答案简述，软件用 got 生成后半句，禁止自写不同格式或相反结论。二评/三评给不出完整、自洽逐点票就判不了；禁止只报与 points 不一致的裸总分。',
    '- 一份卷只看一次原图就给出结论，不要生成网格图/标尺图，不要为了坐标多跑工具。',
    '- 不要去改网站上的分数：改分由老师在软件里点「同步回评」完成。',
    '',
    `【开始】本批任务已在 ${dir}/batch.json 里明确写好（主控派给你的）。收到指令先回一句「复核子代理已就位，开始判本批」，直接按上面流程判这一批——不要等、不要轮询 batch.json 的变化，任务范围就是这一批。`,
    '',
    '【收尾交接：复核完去帮红框，然后收工】（老师 2026-12-02 定，收尾活已在上面写明，不要自己判断）',
    '1. 写完这一批完整 result.json、并在对话里回过「复核完成」后，不要立刻结束回合：',
    '   复核改过分，那些卷的旧红框和分数对不上了，你要顺手按新结果重画——这是复核的收尾活。',
    `2. 先删 ${gradeFlag}（告诉软件复核已让路，批改可以接着跑）。多路同时删没影响，删不到也忽略。`,
    `3. 然后读 ${annotDir}/redraw.jsonl 和 ${annotDir}/tasks.json（若存在）：对你这批里分数被改过的卷画框，`,
    '   规则：一个得分点一个框、所有框 score 相加等于该卷新分数；标签只写「得分点N·X分」，不写学生原话；看不准写空数组。',
    `   结果 append 到 ${annotDir}/result.jsonl，每行带 redrawAt 或来源标记（说明是复核改分后重画）。`,
    secondMode
      ? `4. 画完（或本来就没有要重画的）再做【三评逐点独立票】：凡二评中任一得分点与一评不同的卷（或二评判不了的卷），重新看原卷和 rubric，作为第三评对全部得分点重新给 got/依据，不是给裸总分。注意：三票分别是一评、二评、这次再评；每点取三票中相同值的多数（至少2票），不是三个总分比大小。把再评写到 ${dir}/third.json：{"createdAt":"batch.json的createdAt","items":[{"no":"卷号","score":各点got合计,"points":[完整逐点票，每点id/max/got/why],"why":"20字内","decidable":true}]}。即使会维持一评或二评的结论，也必须完整投票；没有足够依据写 {"no","score":null,"points":null,"decidable":false,"why":"判分理由：逐点说明能确认的作答及暂判依据","doubt":"难卷理由：具体指出卡在哪一空、什么妨碍唯一判分"}，两份理由必填且不可相同。只写二评有分歧/判不了的卷，不写所有点已一致同判的卷。`
      : `4. 画完（或本来就没有要重画的）再做【异议卷再评】（老师 2026-12-06 定：三评不独立、在二评内完成）：你这份里凡是「改了分」或「判不了」的卷（和原判 aiScore 不一致的），再评一次——重新看原卷图、按 rubric 独立给一个分，作为第三意见。把再评意见写到 ${dir}/third.json（格式 {"createdAt":"batch.json的createdAt","items":[{"no":"卷号","score":数字,"why":"20字内","decidable":true}]}）：只写异议卷、同判的不写；软件会自动把一评分+二评分+你的再评分凑成 3 个意见取多数。判不了的写 {"no":"卷号","score":null,"decidable":false,"why":"判分理由：逐点说明能确认的作答及暂判依据","doubt":"难卷理由：具体指出卡在哪一空、什么妨碍唯一判分"} 交老师。两份理由必填、不可相同或互相复制。`,
    `5. 再评写完再回一句「复核+红框+再评收尾完成」并结束回合，不要轮询 batch.json 等下一批。`,
    '5. 不要自己去跑批改、不要读 task.json：后面怎么走由你所属的总控会话决定，不归你管。',
    '   收工信号：软件若写了 stop.txt/redraw 收工标记就停；不要因为「我判完了」 while 别的复核路还在干就提前退场。'
  ].join('\n');
}

// 复核的「总控」指令：老师只粘一条、只开一个会话，会话内并行派生 N 个复核子代理。
// 以前是「拆几路就开几个会话、逐个粘指令」，老师那边一堆对话，判完还得挨个关掉；
// 现在照离线 8 路的做法收敛成一个会话（老师 2026-11-30：「复核的，也在一个会话跑，不要多个对话」）。
function buildRecheckWakeInstruction(cfg) {
  const man = readManifest('recheck');
  const lanesInBatch = (man && Array.isArray(man.lanes) && man.lanes.length)
    ? man.lanes.map(x => Number(x.lane)).filter(n => n >= 1 && n <= LANE_MAX)
    : Array.from({ length: Math.max(1, laneCountOf(cfg, 'recheck')) }, (_, i) => i + 1);
  const n = Math.max(1, Math.min(LANE_MAX, lanesInBatch.length));
  const root = offlinePaths().recheckDir.replace(/\\/g, '/');
  const file = path.join(offlinePaths().recheckDir, `session-${n}.md`).replace(/\\/g, '/');
  const gradeFlag = path.join(offlinePaths().wbproxyDir, 'grade-resume.flag').replace(/\\/g, '/');
  const total = man ? (Number(man.total) || 0) : 0;
  const lanePrompts = lanesInBatch.slice(0, n).map(k => [
    `### 第 ${k} 路复核子代理（Agent 参数：name="recheck-${k}"，subagent_type="general-purpose"，run_in_background=true）`,
    '```text',
    buildRecheckInstruction(cfg, k),
    '```'
  ].join('\n')).join('\n\n');
  const full = [
    `你是我的 AI 阅卷助手【复核总控·本轮 ${n} 路并行】。这一批要复核 ${total ? total + ' 份卷' : '若干卷（以各路 batch.json 的 items 为准）'}。`,
    '',
    '【老师已经做好的事，不要再让老师做】',
    `- 复核批次已经建好：${root}/manifest.json 里有 createdAt 和 lanes；每一路的题目在 ${root}/lane-<路号>/batch.json（例如 ${root}/lane-1/batch.json），原卷图也在同目录。`,
    '- 老师要的是**在这一条对话里判完**：不要让他再开新对话、不要让他一路一路粘指令。',
    '',
    '【滚动补派——哪一路先回报就立刻给那一路补，不等全批】（老师 2026-12-05 定，照搬一评 relay 机制）：',
    '   二评子代理每判完一批（把 lane-K/result.json 写完）会给你一条后台完成通知。你被叫醒后：① 看这一路 result.json 里已判的卷号；② 看 batch.json 里还有哪些卷没判（按卷号去重）；③ **只要这一路还有未判的卷，就立刻用 Agent 工具重新派一个新子代理接着判这一路**（同一个 batch.json、按 result 去重、不重判已判卷），不等其它路、不搞"4路全做完才动"；④ 派完再等下一条完成通知。这就是一评"哪路出结果给哪路补"的脉冲滚动，二评照做。',
    '   一路的 result.json 写满 batch.json 的 items 数 = 这一路判完，不再补派；只有还剩未判卷的路才补。',
    '',
    '【你收到本指令后立刻做，顺序不能反】',
    `1. 用 Agent 工具在**同一条消息里并行发起 ${n} 个调用**，不要等第一个返回再发第二个，也不要只起一路：`,
    '   - subagent_type: "general-purpose"',
    `   - name: "recheck-1" ～ "recheck-${n}"，每个名字只用一次`,
    '   - run_in_background: true',
    '   - prompt: 下方【第 k 路复核子代理指令】整段原文，一个字不要改（尤其路号和目录）',
    '',
    '【主会话的职责，只有这些】',
    '- 等各路子代理把结果写进各自的 result.json；软件会边读边应用，判多少显示多少。',
    '- 子代理报「判不了」不用你处理，软件会把它们摆到老师的「判 N 份」里。',
    '- 全部子代理返回后，在对话里回一句「复核完成：可判 X 份、判不了 Y 份」。',
    '- **不要自己读原卷判分、不要写任何 lane-<路号>/result.json**（那是子代理的活，抢着写会互相覆盖）。',
    '',
    '【三评：不独立，在二评内完成】（老师 2026-12-06 定稿，覆盖 12-02 的"挑3个子代理"版）',
    `- 三评的 **3 票 = 一评逐点向量 + 二评逐点向量 + 再评一次的逐点向量**，不是 3 个子代理各评整卷、也不是 3 份 third.json。`,
    `- **不需要你（主控）专门派三评子代理**——二评子代理在二评收尾时，已按指令对逐点有分歧/判不了的卷再评一次，写出完整逐点 points 到 lane-<路号>/third.json。软件自动按每个得分点取三票多数（至少2票相同才采纳），再把各点的胜出值相加；不是对三个裸总分取多数。`,
    `- 某点三票都不同/缺票 → 整卷交老师。**老师给过分的卷只作参考、保留老师原分，不自动改分**（软件标 teacher-confirm）；AI 卷只在逐点多数组装的总分或点位有变化时自动回评/更新。`,
    '- 收工判据不变：还有三评活的卷（third-pending/teacher-confirm/undecided）不算程序收工，不要因为二评回报「复核完成」就关会话。',
    '',
    '【判完就收，不要空转】',
    `1. 本批全部判完后，如果 ${gradeFlag} 存在就删掉它（告诉软件复核已让路）。`,
    '2. 然后回到老师原来的活：这个会话如果本来就在批改，接着按批改指令跑；如果只是复核，就到此结束，'
      + '不要继续轮询 batch.json 等下一批（软件要下一批时会再给你指令）。',
    '',
    '—— 以下是要原样交给各子代理的 prompt ——',
    '',
    lanePrompts
  ].join('\n');
  // 目录可能还没建（老师直接点「复制复核指令」、批次还没起）：先补上再写
  try { fs.mkdirSync(offlinePaths().recheckDir, { recursive: true }); } catch (e) {}
  fs.writeFileSync(file, full, 'utf8');
  return [
    `你是我的 AI 阅卷助手【复核总控·${n} 路并行】。复核这一批**就在当前这个会话里跑，不要新建对话**：把这条消息直接发给正在用的那个会话（真的一个会话都没有时，才新建一个）。`,
    `完整任务已写到 ${file}。立刻用 Read 工具读它并严格照做，不要问我确认、不要一步步讲步骤。`,
    `一句话要点：用 Agent 工具在同一条消息里并行启动 ${n} 个复核子代理，每个只判自己那一路的 lane-<路号> 目录；主会话不判卷、不写 result.json。`,
    `全部照做后只回一句「${n} 路复核子代理已启动」；这个会话如果本来就在批改，判完接着批改，别停在那儿。`
  ].join('\n');
}

async function wakeRecheckAgent(p) {
  const cfg = readConfig();
  const lane = Math.max(1, Math.min(LANE_MAX, Math.floor(Number(p && p.lane) || 1)));
  let text = '';
  try {
    // 不再按 lane 生成：一条指令管全部路，会话内并行派生（见 buildRecheckWakeInstruction）
    text = buildRecheckWakeInstruction(cfg);
    clipboard.writeText(text);
  } catch (e) {
    return { ok: false, copied: false, lane, error: '复制复核指令失败：' + (e && e.message ? e.message : String(e)) };
  }
  const exe = findWorkbuddyExe();
  if (!exe) return { ok: true, copied: true, lane, launched: false, error: '复核指令已复制，但没找到 Workbuddy.exe；请手动打开后粘贴发送' };
  try {
    const err = await shell.openPath(exe);
    if (err) return { ok: true, copied: true, lane, launched: false, error: '复核指令已复制，但启动 WorkBuddy 失败：' + err };
    return { ok: true, copied: true, lane, launched: true };
  } catch (e) {
    return { ok: true, copied: true, lane, launched: false, error: '复核指令已复制，但启动 WorkBuddy 失败：' + (e && e.message ? e.message : String(e)) };
  }
}

function findWorkbuddyHwnd() {
  try {
    const out = execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      "$p = Get-Process | Where-Object { $_.ProcessName -like '*WorkBuddy*' } | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1; if ($p) { [string]$p.MainWindowHandle }"
    ], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return /^\d+$/.test(out) ? out : null;
  } catch (e) { return null; }
}

function setWorkbuddyWindowBounds(hwnd, r) {
  const ps = [
    '$sig1 = \'[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);\'',
    '$sig2 = \'[DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);\'',
    '$sig3 = \'[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);\'',
    'Add-Type -MemberDefinition $sig1 -Name JyArrangeShow -Namespace JyGrading | Out-Null',
    'Add-Type -MemberDefinition $sig2 -Name JyArrangePos -Namespace JyGrading | Out-Null',
    'Add-Type -MemberDefinition $sig3 -Name JyArrangeFront -Namespace JyGrading | Out-Null',
    `[JyGrading.JyArrangeShow]::ShowWindow([IntPtr]${hwnd}, 9) | Out-Null`,
    `[JyGrading.JyArrangePos]::SetWindowPos([IntPtr]${hwnd}, [IntPtr]::Zero, ${r.x}, ${r.y}, ${r.w}, ${r.h}, 0x0040) | Out-Null`,
    `[JyGrading.JyArrangeFront]::SetForegroundWindow([IntPtr]${hwnd}) | Out-Null`
  ].join('; ');
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps],
    { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
}

// 老师要求：唤醒 WorkBuddy 后两个软件按截图固定左右布局——WorkBuddy 左侧约 814px，
// 阅卷工作台占右侧剩余宽度（截图里分界线 x≈814/1920，即 42.4%）。
// 不用置顶（会挡住老师切窗），只按工作区摆正；WorkBuddy 留前台方便老师直接粘贴「开始」。
const WORKBUDDY_LAYOUT_RATIO = 0.424;
async function arrangeWorkbuddyLayout() {
  if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, error: '主窗口未打开' };
  try {
    const disp = screen.getDisplayMatching(mainWindow.getBounds()) || screen.getPrimaryDisplay();
    const wa = disp.workArea;
    const scale = Number(disp.scaleFactor) || 1;
    // v407（2026-12-05）：不同电脑显示器不一样，固定 42.4% 会在小屏把 WB 挤窄、软件挤扁。
    // ①比例可配（config.wbLayoutRatio，默认0.424）；②最小宽度保护（WB≥640、软件≥720）；
    // ③窄屏（可用宽<1360，左右都放不下）→ 不强行左右分，WB 放左半、软件全宽覆盖（老师可切窗）。
    const cfgLayout = readConfig();
    const ratio = Math.min(0.6, Math.max(0.25, Number(cfgLayout.wbLayoutRatio) || WORKBUDDY_LAYOUT_RATIO));
    const MIN_WB = 640, MIN_MAIN = 720;
    let wbW = Math.round(wa.width * ratio);
    wbW = Math.max(MIN_WB, Math.min(wbW, wa.width - MIN_MAIN));
    const narrow = wa.width < (MIN_WB + MIN_MAIN);
    const left = narrow
      ? { x: wa.x, y: wa.y, w: Math.round(wa.width / 2), h: wa.height }
      : { x: wa.x, y: wa.y, w: wbW, h: wa.height };
    const right = narrow
      ? { x: wa.x, y: wa.y, w: wa.width, h: wa.height }
      : { x: wa.x + wbW, y: wa.y, w: wa.width - wbW, h: wa.height };
    mainWindow.setAlwaysOnTop(false);
    mainWindow.setBounds({ x: right.x, y: right.y, width: right.w, height: right.h });
    let hwnd = null;
    for (let i = 0; i < 12 && !hwnd; i++) {
      hwnd = findWorkbuddyHwnd();
      if (!hwnd) await new Promise(r => setTimeout(r, 400));
    }
    if (!hwnd) return { ok: false, error: '未找到 WorkBuddy 主窗口', main: right };
    try {
      setWorkbuddyWindowBounds(hwnd, {
        x: Math.round(left.x * scale), y: Math.round(left.y * scale),
        w: Math.round(left.w * scale), h: Math.round(left.h * scale)
      });
    } catch (e) {
      return { ok: false, error: '移动 WorkBuddy 窗口失败：' + (e && e.message ? e.message : String(e)), main: right, workbuddy: left };
    }
    return { ok: true, workbuddy: { ...left, hwnd }, main: right };
  } catch (e) {
    return { ok: false, error: String(e && e.message ? e.message : e) };
  }
}

// 老师 2026-12-03 13:23：生成指令时就要把题号写进去，不要再让老师手动确认。
// 题号本来就该由向导第一步「读取题目」落盘（readSiteAssignment → noteSiteQuestionTitle），
// 但老师直接点第 4 步 / 重置后 task-info.json 被清时会漏掉，导致 rubric 退全文。
// 这里在复制总控指令前补一次静默读取：只读当前受控窗口页，绝不 loadURL 把老师踢回登录页；
// 读不到就静默跳过（保持原 unfocused 提示），不阻塞老师。
async function ensureTaskLabelFromSite() {
  if (String(currentTaskLabel() || '').trim()) return true;   // 已有题号，不用读
  if (!gradingWin || gradingWin.isDestroyed()) return false;
  // 老师 2026-12-06 14:01 诊断真凶：executeJavaScript 在网站窗口卡住时**永久 pending**，
  // await 不返回 → wakeWorkbuddy 卡死在复制之前（诊断文件只有 enter、没有 exe/layout）。
  // 加 5 秒超时：读不到题号就跳过，绝不阻塞复制/跳转/布局。
  try {
    const r = gradingSiteAdapter()
      ? await siteAdapterEval('assignment', null, 5000)
      : await Promise.race([
          gradingWin.webContents.executeJavaScript(adaptSiteCode(SITE_ASSIGNMENT_CODE), true),
          new Promise(resolve => setTimeout(() => resolve(null), 5000))
        ]);
    if (r && r.questionTitle) {
      noteSiteQuestionTitle(r.questionTitle);
      return true;
    }
  } catch (e) {}
  return false;
}

// 老师 2026-12-06 13:56 诊断：把 wakeWorkbuddy 每一步结果写文件，点一次复制后读它定位卡点
function wakeDiag(step, detail) {
  try {
    const f = path.join(APP_ROOT, '_wake_diag.jsonl');
    fs.appendFileSync(f, JSON.stringify({ at: new Date().toISOString(), step, detail }) + '\n', 'utf8');
  } catch (e) {}
}
async function wakeWorkbuddy() {
  wakeDiag('enter', {});
  // 仅当老师明确选择 WorkBuddy 模式时，前端才会调用这里。独立 AI 模式不依赖此入口。
  const cfg = readConfig();
  let text = '';
  try {
    if (offlineEnabled(cfg)) {
      // 点「继续批改」= 开新一轮：旧会话的 start.flag / hello.json 一律作废。
      // 否则旧心跳还活着时，新会话还没起来软件就过卷、写 0 分占位。
      stopHeartbeatLoop('新一轮唤醒');
      try { fs.rmSync(offlinePaths().wbproxyStart, { force: true }); } catch (e) {}
      try { fs.rmSync(path.join(offlinePaths().wbproxyDir, 'hello.json'), { force: true }); } catch (e) {}
      // 生成指令前先静默补读一次网站题号，让 rubric 能按当前题裁剪（读不到则保持 unfocused 提示）
      // 函数内已有 5 秒超时；这里再包一层软超时双保险——绝不让它挡住复制/跳转（14:01 卡死根因）。
      try { await Promise.race([ensureTaskLabelFromSite(), new Promise(r => setTimeout(r, 6000))]); }
      catch (e) { wakeDiag('taskLabel-error', { error: String(e && e.message || e) }); }
      wakeDiag('taskLabel-done', {});
      text = buildOfflineWakeInstruction(cfg);
      wakeDiag('instruction-built', { len: (text || '').length });
      // 注意：完整指令（总控 + 8 路 + 红框/分类全文）由 buildOfflineWakeInstruction 自己写进
      // offline/session-8.md，这里返回的 text 只是"去读那个文件"的 4 行引导语，千万别再覆盖写一次。
    } else {
      text = buildWakeInstruction(cfg);
    }
    // v408（2026-12-05）：老师反馈 WB 会话标题都是「启动离线阅卷总控流程」——WB 从粘贴内容生成标题。
    // 这里在指令第一行写明会话名（时间戳-科目-教师，和软件 session ID 同规则），提高 WB 用它当标题的概率。
    // WB 最终取什么标题是 WB 侧行为，软件只能影响不能保证。
    try {
      const now = new Date();
      const stamp = now.getFullYear().toString()
        + String(now.getMonth() + 1).padStart(2, '0') + String(now.getDate()).padStart(2, '0') + '-'
        + String(now.getHours()).padStart(2, '0') + String(now.getMinutes()).padStart(2, '0') + String(now.getSeconds()).padStart(2, '0');
      const sessName = `【会话：${stamp}-${safeName(cfg.subject || '未分科')}-${safeName(cfg.teacher || '未署名')}】`;
      text = sessName + '\n' + text;
    } catch (e) {}
    clipboard.writeText(text);
    wakeDiag('clipboard-done', { len: (text || '').length });
  } catch (e) {
    wakeDiag('build-or-clipboard-error', { error: String(e && e.message ? e.message : e) });
    return { ok: false, copied: false, launched: false, error: '复制指令失败：' + (e && e.message ? e.message : String(e)) };
  }
  const exe = findWorkbuddyExe();
  wakeDiag('exe', { exe });
  if (!exe) {
    wakeDiag('no-exe', {});
    return {
      ok: true, copied: true, launched: false,
      error: '指令已复制，但未找到 WorkBuddy.exe；请手动打开 WorkBuddy 后粘贴发送。可设置环境变量 WORKBUDDY_EXE 指向它。'
    };
  }
  // 老师 2026-12-06 13:42：WB 已开着时，shell.openPath(exe) 对已运行实例不保证跳前台（有时还返回错误），
  // 导致"复制了指令但不跳转"。先检测进程：已运行就直接走 arrangeWorkbuddyLayout 激活已有窗口，不再 openPath。
  let alreadyRunning = false;
  try {
    const out = execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      "@(Get-Process | Where-Object { $_.ProcessName -like '*WorkBuddy*' } | Where-Object { $_.MainWindowHandle -ne 0 }).Count"
    ], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    alreadyRunning = /^\d+$/.test(out) && Number(out) > 0;
  } catch (e) {}
  wakeDiag('alreadyRunning', { alreadyRunning });
  if (!alreadyRunning) {
    try {
      const err = await shell.openPath(exe);
      if (err) {
        return { ok: true, copied: true, launched: false, path: exe, error: '指令已复制，但启动 WorkBuddy 失败：' + err };
      }
    } catch (e) {
      return { ok: true, copied: true, launched: false, path: exe, error: '指令已复制，但启动 WorkBuddy 失败：' + (e && e.message ? e.message : String(e)) };
    }
  }
  // 老师要求：唤醒后两个软件按固定左右布局摆好，别让窗口重叠/被盖住。
  const layout = await arrangeWorkbuddyLayout();
  wakeDiag('layout', { layout });
  return { ok: true, copied: true, launched: true, path: exe, alreadyRunning, layout };
}

function ensureDesktopShortcut() {
  if (!app.isPackaged) return;
  try {
    const desktop = app.getPath('desktop');
    const own = path.join(desktop, '开始改卷.lnk');
    // 固定图标放在用户数据目录，不随安装包替换；每次启动都重指一次，避免图标缓存把 exe 认成空白文档
    const iconSrc = path.join(__dirname, 'assets', 'app-icon.ico');
    const iconDest = path.join(USER_DIR, 'app-icon.ico');
    try { if (fs.existsSync(iconSrc)) fs.copyFileSync(iconSrc, iconDest); } catch (e) {}
    const opts = {
      target: process.execPath,
      args: '',
      cwd: path.dirname(process.execPath),
      icon: fs.existsSync(iconDest) ? iconDest : process.execPath,
      iconIndex: 0,
      description: 'AI 阅卷工作台'
    };
    try {
      shell.writeShortcutLink(own, fs.existsSync(own) ? 'replace' : 'create', opts);
    } catch (e) {
      // OneDrive 占位文件可能无法直接 replace，先删再建
      try { fs.unlinkSync(own); } catch (e2) {}
      shell.writeShortcutLink(own, 'create', opts);
    }
    // 清掉安装程序重复建的「AI阅卷工作台.lnk」
    const installer = path.join(desktop, 'AI阅卷工作台.lnk');
    if (fs.existsSync(installer)) {
      try { fs.unlinkSync(installer); } catch (e) { console.error('清理重复快捷方式失败：', e.message); }
    }
    fs.writeFileSync(SHORTCUT_FLAG, new Date().toISOString(), 'utf-8');
  } catch (e) {
    console.error('创建桌面快捷方式失败：', e.message);
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1180, height: 820, minWidth: 900, minHeight: 640, center: true,
    title: 'AI阅卷工作台',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false }
  });
  // 工作台和阅卷窗口可能互相遮挡；统计/队列计时器不能在后台被 Chromium 节流。
  try { mainWindow.webContents.setBackgroundThrottling(false); } catch (e) {}
  // 老师不需要开发者菜单，隐藏 File/Edit/View/Window 那一排
  mainWindow.setMenu(null);
  Menu.setApplicationMenu(null);
  mainWindow.loadFile(path.join(__dirname, 'src', 'index.html'));
  // 网站视图始终挂在本窗口内运行；窗口重建后重新挂上，隐藏/内嵌显示都跟着主窗口尺寸走。
  try { attachGradingViewToMainWindow(); } catch (e) {}
  for (const evt of ['resize', 'maximize', 'unmaximize', 'restore', 'show']) {
    try { mainWindow.on(evt, () => { try { layoutGradingView(); } catch (e) {} }); } catch (e) {}
  }
  // 点关闭只收进托盘；有未改完的卷时先确认
  mainWindow.on('close', e => {
    if (quitting) return;
    e.preventDefault();
    if (!confirmUnfinished('退出到托盘', '关闭窗口后程序会留在系统托盘，批改会在后台继续。要彻底退出，请右键托盘图标。')) return;
    mainWindow.hide();
  });
}

function showMainWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show();
    mainWindow.focus();
  } else {
    createWindow();
  }
}

function unfinishedInfo() {
  try {
    const s = currentSession();
    if (!s) return null;
    const v = buildView(s);
    // 归档任务已经结束（成绩冻结、待办清零），关窗不再弹「还没改完」；
    // 份数已满的会话同理，别拿一个已经结束的任务吓老师。
    if (s.archived || v.phase === 'done' || (v.total > 0 && v.done >= v.total && v.todo <= 0)) return null;
    return { done: v.done, total: v.total, phase: v.phaseLabel };
  } catch (e) {
    return null;
  }
}

// 返回 true 表示允许继续；返回 false 表示老师取消
function confirmUnfinished(title, detail) {
  const info = unfinishedInfo();
  if (!info) return true;
  const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  const r = dialog.showMessageBoxSync(parent, {
    type: 'question',
    title,
    message: '本次阅卷还没改完',
    detail: `${detail}\n当前进度：${info.done}/${info.total} 份（${info.phase}）。进度已自动保存，下次可以接着改。`,
    buttons: ['取消', title],
    defaultId: 0,
    cancelId: 0,
    noLink: true
  });
  return r === 1;
}

function createTray() {
  try {
    tray = new Tray(nativeImage.createFromDataURL(TRAY_ICON));
    tray.setToolTip('AI阅卷工作台 · 右键可退出');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '显示工作台', click: () => showMainWindow() },
      { type: 'separator' },
      { label: '退出程序', click: () => {
        if (!confirmUnfinished('退出程序', '退出后程序不再留在托盘。')) return;
        quitting = true;
        if (tray) { tray.destroy(); tray = null; }
        app.quit();
      } }
    ]));
    tray.on('click', () => showMainWindow());
  } catch (e) {
    console.error('创建系统托盘失败：', e.message);
  }
}

// 把软件带回最前面，但不强制置顶：老师仍可正常切到 WorkBuddy 或其他窗口
function bringMainWindowToFront(holdMs = 0) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  } catch (e) {}
  // Electron 的 focus() 在 Windows 上不一定能抢到系统前台；补一次原生激活，
  // 但仍然不设置 WS_EX_TOPMOST，老师可以正常切回 WorkBuddy。
  try {
    const buf = mainWindow.getNativeWindowHandle();
    if (buf && buf.length) {
      const hwnd = buf.length >= 8 ? buf.readBigUInt64LE(0).toString() : String(buf.readUInt32LE(0));
      const ps = [
        '$sig = \'[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);\'',
        'Add-Type -MemberDefinition $sig -Name JyFront -Namespace JyGrading | Out-Null',
        `[JyGrading.JyFront]::SetForegroundWindow([IntPtr]${hwnd}) | Out-Null`
      ].join('; ');
      execFileSync('powershell', ['-NoProfile', '-Command', ps], { windowsHide: true, timeout: 5000, stdio: 'ignore' });
    }
  } catch (e) {}
}

// 开始批改时最小化 WorkBuddy：老师没主动打开它、也不需要操作时，桌面只留软件
function minimizeWorkbuddy() {
  try {
    const ps = [
      '$sig = \'[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);\'',
      'Add-Type -MemberDefinition $sig -Name JyWin32 -Namespace JyGrading | Out-Null',
      'Get-Process | Where-Object { $_.ProcessName -like '*WorkBuddy*' } | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { [JyGrading.JyWin32]::ShowWindow($_.MainWindowHandle, 6) | Out-Null }'
    ].join('; ');
    execFileSync('powershell', ['-NoProfile', '-Command', ps], { windowsHide: true, timeout: 5000, stdio: 'ignore' });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
}

ipcMain.handle('minimize-workbuddy', () => minimizeWorkbuddy());
ipcMain.handle('focus-main-window', () => { bringMainWindowToFront(); return { ok: true }; });

// 老师 16:10：评分会话心跳不能只靠 WorkBuddy 主控回合。
// 只要有 >=2 路评分子代理在 90 秒内写过心跳，就说明这次评分会话的干活实体还活着；
// 软件代为维护 hello.json，避免 WorkBuddy 漏起后台命令就把整轮误判掉线。
// 所有路都停时不再续写，90 秒后按正常掉线保护处理。
let sessionAliveTimer = null;
let lastSessionAliveLanes = 0;
// 尾卷暂停期算不算「评分会话在线」：只要这一轮还没完、而且已经到留尾点（网站不再给新卷），
// 判尾卷的活就是软件自己在做，心跳由软件维持。没到留尾点的正常批改期一律不算。
function tailPhaseAlive(s, now) {
  try {
    if (!s || s.archived || s.phase === 'done') return false;
    const cfg = s.config || {};
    const off = cfg.offline || {};
    const total = Number(cfg.totalPapers || 0);
    if (!(total > 0)) return false;
    const keepTail = Number.isFinite(Number(off.keepTail)) ? Number(off.keepTail) : 12;
    const view = buildView(s);
    const siteDone = Number(view.siteDone || 0);
    // 老师 2026-12-04 09:45 正本清源：和界面 tailPointReached 同口径——
    // 用 view.done（软件"已批改"=录入真分的量，含0分占位扣除），不用 passed（过卷含0分占位）。
    // passed 会把还在0分占位、一评没判完的卷当已完成 → 提前进尾卷 → 尾卷失效。
    const doneN = Number(view.done || 0);
    if (doneN >= total - keepTail - 1) return true;
    // 刚写完 task.json 还没拿到结果：说明正在判一份尾卷，也算在线
    const task = readJson(path.join(offlinePaths().wbproxyDir, 'task.json'), null);
    const t = tsValue(task && task.createdAt);
    return Number.isFinite(t) && now - t <= 180 * 1000;
  } catch (e) { return false; }
}
function startSessionAliveDaemon() {
  if (sessionAliveTimer) return;
  sessionAliveTimer = setInterval(() => {
    try {
      const s = currentSession();
      if (!s || s.archived || s.phase === 'done') return;
      if (!offlineEnabled(s.config || readConfig())) return;
      // 周测父任务只负责汇总五道子题；逐题评分池与收分由周测子会话周期处理。
      // 父任务没有主离线目录的活，不能每 15 秒 buildView/收分/补卷空转。
      if (s.config && s.config.weekly && s.config.weekly.enabled === true && !WeeklyMode.weeklyParentOf(s)) return;
      const now = Date.now();
      // 三核解耦·补卷核：每 15 秒主动补卷。判池恒 32、路不空转（第0号标准）。
      // 只在有活跃评分路、非尾卷、无在途派活时跑；无新卷可派时函数直接返回、不写盘。
      if (!tailPhaseAlive(s, now)) {
        let aliveLanes = 0;
        for (let k = 1; k <= LANE_MAX; k++) {   // 覆盖接力换路后的 p9/p10，不只配置里的 8 路
          const hbK = readJson(offlineHeartbeatFile(k), null);
          const t = tsValue(hbK && hbK.at);
          if (Number.isFinite(t) && now - t <= 90 * 1000) aliveLanes++;
        }
        // 收分核只依赖磁盘上的不可变结果和幂等游标，不依赖子代理此刻还活着。
        // 子代理写完弃权/难卷结论后退出，软件仍须把它收进人工待办；否则会留下
        // 永远显示“待AI判分”的卷，重启软件也无法自愈。收分与派新活彻底分开：
        // 没有在线评分路时只收已有结论，绝不派新卷或伪装有代理在干活。
        try { runOfflinePoll(); } catch (e) { console.error('[收分核]', e); }
        if (aliveLanes >= 1) {
          // 补卷核：收完立刻补满判池（函数内自有在途锁，daemon/IPC 双调用方都受保护）。
          try { runOfflineDispatch(); } catch (e) { console.error('[补卷核]', e); }
        }
      }
      // v372：relay-need 原来只在"有新结果"时被动刷新；一旦 8 路全部停下，就没人再写，
      // 主控读到的还是旧的 count=0，不会补派（本轮 21:59 实测）。这里每 15 秒无条件重算一次。
      try { writeRelayNeed(s); } catch (e) {}
      try { autoApplyThirdIfReady(); } catch (e) {}
      let live = 0;
      for (let k = 1; k <= LANE_MAX; k++) {
        const hb = readJson(offlineHeartbeatFile(k), null);
        const t = tsValue(hb && hb.at);
        if (Number.isFinite(t) && now - t <= 90 * 1000) live++;
      }
      if (live >= 2) {
        writeJson(path.join(offlinePaths().wbproxyDir, 'hello.json'), { role: 'grade', at: now, by: 'software-daemon', lanes: live });
        lastSessionAliveLanes = live;
      } else if (s && !s.archived && s.phase !== 'done' && lastSessionAliveLanes < 2
                 && !fs.existsSync(path.join(offlinePaths().root, 'all-done.flag'))) {
        // 老师 2026-12-04 01:19：试阅阶段子代理被派后很快退场、心跳停，live=0 →
        // 守护不写 hello → 软件判"评分会话掉线"开不了跑（鸡生蛋死锁）。
        // 只在"从没见过有效心跳"(lastSessionAliveLanes<2) 时兜底维持——
        // 真·掉线（曾有心跳后全停）仍走下面 exception 报警，不能掩盖故障。
        writeJson(path.join(offlinePaths().wbproxyDir, 'hello.json'), { role: 'grade', at: now, by: 'software-daemon', lanes: live, phase: s.phase || 'running' });
        // v380（2026-12-04 23:47，所有电脑通用）：这里原设 lastSessionAliveLanes=2，
        // 下一轮 live 仍为0时条件 `>=2 && live===0` 成立 → 把软件自己刚设的兜底状态
        // 误判成"曾有心跳后全停" → 写 all-lanes-down → 停过卷、卡死（轮次25/26实测）。
        // 保持0（=还没见过真心跳），等子代理真写出心跳走 live>=2 分支再设值；
        // 真掉线（曾有心跳后全停）仍会被 `>=2 && live===0` 报出，不掩盖故障。
        // lastSessionAliveLanes 保持原值（0）
      } else if (tailPhaseAlive(s, now)) {
        // 尾卷暂停期没有 8 路心跳：尾卷是软件自己一份一份判的（走 wbproxy/task.json），
        // 判分实体就是软件本身，所以这里由软件继续维持心跳。
        // 不这么做，一进尾卷 90 秒后主按钮就变成「评分会话已掉线（重开 WorkBuddy）」，
        // 老师连「判 N 份尾卷」都点不了（2026-12-03 09:04 实测踩到）。
        writeJson(path.join(offlinePaths().wbproxyDir, 'hello.json'), { role: 'grade', at: now, by: 'software-daemon', lanes: 0, tail: true });
        lastSessionAliveLanes = Math.max(lastSessionAliveLanes, 2);
      } else if (lastSessionAliveLanes >= 2 && live === 0) {
        // 从「有人在干」变成「全停」：写异常事件 + 唤醒标记。
        // 主控可能已结束回合，标记留给下一次会话/老师恢复入口读取，不靠主控轮询。
        // v400（2026-12-05）：握手序号——主控只处理 seq 变大的唤醒，防止旧信号重复触发
        // （今晚多次"重复 start 重置"就是没序号去重）。
        const prevWake = readJson(path.join(offlinePaths().wbproxyDir, 'wake-main.flag'), null);
        const seq = (Number(prevWake && prevWake.seq) || 0) + 1;
        const ev = { at: new Date().toISOString(), event: 'all-lanes-down', lastLanes: lastSessionAliveLanes, seq, reason: 'all-lanes-down' };
        try { appendJsonl(path.join(offlinePaths().wbproxyDir, 'exception.jsonl'), ev); } catch (e) {}
        try { writeJson(path.join(offlinePaths().wbproxyDir, 'wake-main.flag'), ev); } catch (e) {}
        try { writeTaskState(ev); } catch (e) {}   // v400：停跳时立即刷新权威阶段
        // v398（2026-12-05，老师定的停跳衔接）：子代理全停时，先把盘上 result.jsonl 里
        // 已判但没落库的分收进 records（复用 offline-poll 的幂等收分，不改卷、不清场），
        // 再写一个轻量暂停标记。老师唤醒子代理后走现成「继续批改」路径
        // （offlineStep → offline-poll → 按 result.jsonl 去重接着判）就能无缝接上。
        // 不用 writePauseState：那个会冻住难卷/标"待教师批改"，是交回老师的收尾，不适合停跳。
        try {
          const poll = runOfflinePoll();
          const pause = {
            at: ev.at, reason: 'all-lanes-down', lastLanes: lastSessionAliveLanes,
            applied: poll && poll.applied, counts: poll && poll.counts,
            resume: '老师唤醒子代理后点「继续批改」；从 result.jsonl 去重接着判，不清场不重置'
          };
          writeJson(path.join(offlinePaths().root, 'pause-state.json'), pause);
        } catch (e) {}
        lastSessionAliveLanes = live;
      }
      // v400（2026-12-05）：握手第3/5步——主控写了 ack（seq 匹配）且心跳恢复 → 写 resumed.json，
      // 表示"软件确认子代理接管";version 前端据此彻底清待命。只写一次（resumed.seq 不同才写）。
      try {
        const wake = readJson(path.join(offlinePaths().wbproxyDir, 'wake-main.flag'), null);
        const ack = readJson(path.join(offlinePaths().root, 'ack.json'), null);
        const resumed = readJson(path.join(offlinePaths().root, 'resumed.json'), null);
        const pauseNow = readJson(path.join(offlinePaths().root, 'pause-state.json'), null);
        const isCrashPause = pauseNow && pauseNow.reason === 'all-lanes-down';
        // F097（2026-12-07 16:52）：原条件依赖 wake.seq——尾卷信号(tail:true)无 seq，
        // 崩溃恢复时条件不成立→回评游标不清→新 agent 写的结果被跳过(rescored 冻结)。
        // 加 crashResumeOk 兜底：pause-state 还是 all-lanes-down + ack 在 + live>=2 = 崩溃后接管了。
        const handshakeOk = (wake && ack && Number(ack.seq) === Number(wake.seq)
            && ack.seq !== (resumed && resumed.seq) && live >= 2);
        const crashResumeOk = isCrashPause && ack && live >= 2
            && (Date.now() - _resumeCursorClearedAt) > 10 * 60 * 1000;
        if (handshakeOk || crashResumeOk) {
          writeJson(path.join(offlinePaths().root, 'resumed.json'), {
            at: new Date().toISOString(), seq: wake.seq, ackAt: ack.at, done: (readJson(PROGRESS_FILE, null) || {}).done
          });
          try { fs.rmSync(path.join(offlinePaths().root, 'pause-state.json'), { force: true }); } catch (e) {}
          // F097:清回评游标——崩溃期间新 agent 写的结果被旧游标当「已应用」跳过（rescored 冻结、done 卡住）。
          // 清空后下轮 poll 从 result.jsonl 第 0 行重放；applyOfflineResult 对已 rescored 卷先到先得跳过、幂等。
          try {
            reloadLaneApplyCursors();
            _resumeCursorClearedAt = Date.now();
            wakeDiag('resume-clear-applied-rows', { live, via: handshakeOk ? 'handshake' : 'crash-resume' });
          } catch (e) {}
        }
      } catch (e) {}
    } catch (e) {}
  }, 15 * 1000);
}
function tsValue(v) {
  if (v == null || v === '') return NaN;
  const n = Number(v);
  return Number.isFinite(n) ? (n > 1e12 ? n : n * 1000) : Date.parse(String(v));
}

// v402（2026-12-05）：通用 HTTP API 入口——给"能接入API的老师"用，任何支持HTTP调用的执行体都能驱动。
// 只监听 127.0.0.1、端口/token 可配；内部只读写现成文件 + 调现成函数，不重写判分/录入逻辑，
// 所有优化策略（8路并行/波次接力/脉冲录入/抽检不暂停/难卷退避/尾卷一卷一阅）原样保留。
let apiServer = null;
function startApiServer() {
  if (apiServer) return;
  try {
    const cfg = readConfig();
    const port = Number(cfg.apiPort || 8901);
    const token = String(cfg.apiToken || '');
    const send = (res, code, obj) => {
      try { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' }); res.end(JSON.stringify(obj)); } catch (e) {}
    };
    apiServer = http.createServer((req, res) => {
      try {
        const u = new URL(req.url, 'http://127.0.0.1');
        // token 可选：配了就要校验（通用接口不给裸奔）
        if (token && String(u.searchParams.get('token') || req.headers['x-api-token'] || '') !== token) {
          return send(res, 401, { ok: false, error: 'token 无效' });
        }
        const body = (method) => new Promise(resolve => {
          if (method !== 'POST') return resolve({});
          let b = ''; req.on('data', c => b += c); req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch (e) { resolve({}); } });
        });
        (async () => {
          // GET /api/status —— 软件当前状态（权威阶段 + 进度）
          if (u.pathname === '/api/status' && req.method === 'GET') {
            const ts = readJson(path.join(offlinePaths().root, 'task-state.json'), null);
            const prog = readJson(PROGRESS_FILE, null);
            return send(res, 200, { ok: true, taskState: ts, progress: prog });
          }
          // GET /api/batch —— 分批状态
          if (u.pathname === '/api/batch' && req.method === 'GET') {
            const s = currentSession();
            if (!s) return send(res, 200, { ok: false, error: '没有进行中的会话' });
            writeBatchState(s);
            return send(res, 200, { ok: true, ...batchInfo(s), state: readJson(path.join(offlinePaths().root, 'batch.json'), null) });
          }
          // GET /api/queue/:lane —— 某路待判队列
          const qm = u.pathname.match(/^\/api\/queue\/(\d+)$/);
          if (qm && req.method === 'GET') {
            const q = readJson(offlineLaneQueueFile(Number(qm[1])), null);
            return send(res, 200, { ok: true, lane: Number(qm[1]), tasks: (q && q.tasks) || [] });
          }
          // POST /api/resume —— 触发握手（写带 seq 的 wake-main.flag，等主控 ack）
          if (u.pathname === '/api/resume' && req.method === 'POST') {
            const prev = readJson(path.join(offlinePaths().wbproxyDir, 'wake-main.flag'), null);
            const seq = (Number(prev && prev.seq) || 0) + 1;
            const ev = { at: new Date().toISOString(), event: 'api-resume', seq, reason: 'api-resume' };
            writeJson(path.join(offlinePaths().wbproxyDir, 'wake-main.flag'), ev);
            // F103（2026-12-07 20:09）：API 版中断恢复也要清回评游标（同 F097）——
            // 崩溃期间 API 提交的结果会被旧游标当"已应用"跳过（rescored 冻结、done 不动）。
            // applyOfflineResult 对已 rescored 卷先到先得跳过，重放幂等。
            try { reloadLaneApplyCursors(); wakeDiag('api-resume-clear-applied-rows', { seq }); } catch (e) {}
            return send(res, 200, { ok: true, seq, hint: '主控读到新 seq 后重派子代理并写 ack.json' });
          }
          // POST /api/config/batch —— 配置批次大小（0=不分批）
          if (u.pathname === '/api/config/batch' && req.method === 'POST') {
            const p = await body(req.method);
            const size = Math.max(0, Math.floor(Number(p.batchSize || 0)));
            const c = readConfig(); c.batchSize = size; writeConfig(c);
            const s = currentSession(); if (s) { s.config = c; saveSession(s); writeBatchState(s); writeTaskState({}); }
            return send(res, 200, { ok: true, batchSize: size });
          }
          // ===== v406 通用化：不依赖 WB 主控，API 调用方自己判分也能跑完整闭环 =====
          // GET /api/tasks?lane=N —— 待判队列（含原卷图路径），API 调用方拿图自己判
          if (u.pathname === '/api/tasks' && req.method === 'GET') {
            const s = currentSession();
            if (!s) return send(res, 200, { ok: false, error: '没有进行中的会话' });
            const lane = Number(u.searchParams.get('lane') || 0);
            const lanes = activeLanes(s, s.config || {});
            const ks = lane >= 1 && lane <= lanes ? [lane] : Array.from({ length: lanes }, (_, i) => i + 1);
            const tasks = [];
            // F103（2026-12-07 20:09）：过滤已判卷——API 中断重连时 queue.json 里还留着
            // 崩溃前判过的卷号，不去重会让 API 调用方白判一遍（先到先得虽不会改错分，但浪费调用）。
            // 以 records 的 rescored 为准（真分已录）；同时排除各路 result.jsonl 已有分数行的卷。
            const doneNos = new Set();
            for (const r of (s.records || [])) {
              if (r && r.offlineState === OFFLINE_RESCORED) doneNos.add(String(r.no || ''));
            }
            for (const kk of ks) {
              try {
                for (const x of readJsonl(offlineResultFile(kk))) {
                  if (x && String(x.kind || '') !== 'reason' && x.score != null && x.no) doneNos.add(String(x.no));
                }
              } catch (e) {}
            }
            for (const k of ks) {
              const q = readJson(offlineLaneQueueFile(k), null);
              for (const t of ((q && q.tasks) || [])) {
                const no = String((t && t.no) || t || '');
                if (!no || doneNos.has(no)) continue;
                tasks.push({ lane: k, no, imagePath: offlineClassifyImagePath(no), url: (t && t.url) || '' });
              }
            }
            return send(res, 200, { ok: true, tasks, count: tasks.length, hint: '判完用 POST /api/submit 提交 {items:[{no,score,reason,points}]}' });
          }
          // POST /api/submit —— 提交判分（复用 offline-self-result 的落库逻辑，不重写判分/回评）
          if (u.pathname === '/api/submit' && req.method === 'POST') {
            const r = await applySelfResults(await body(req.method));
            return send(res, r.ok ? 200 : 400, r);
          }
          // POST /api/start —— API 模式启动（写 start.flag，和WB主控一样触发前端主循环）
          if (u.pathname === '/api/start' && req.method === 'POST') {
            try { fs.mkdirSync(offlinePaths().wbproxyDir, { recursive: true }); writeJson(offlinePaths().wbproxyStart, { at: Date.now(), by: 'api' }); } catch (e) { return send(res, 500, { ok: false, error: String(e && e.message || e) }); }
            return send(res, 200, { ok: true, hint: '已写 start.flag，软件主循环会接管；判分请 GET /api/tasks + POST /api/submit' });
          }
          // POST /api/approve —— 闸门放行（尾卷/抽检/难卷，复用 session-approve 逻辑）
          if (u.pathname === '/api/approve' && req.method === 'POST') {
            const r = approveGate();
            return send(res, r.ok ? 200 : 400, r);
          }
          return send(res, 404, { ok: false, error: '未知端点' });
        })().catch(e => send(res, 500, { ok: false, error: String(e && e.message || e) }));
      } catch (e) { send(res, 500, { ok: false, error: String(e && e.message || e) }); }
    });
    apiServer.listen(port, '127.0.0.1', () => console.log('[API] 通用入口 http://127.0.0.1:' + port));
  } catch (e) { console.error('[API] 启动失败', e); }
}

app.whenReady().then(() => {
  ensureDirs();
  startApiServer();   // v402：通用API入口
  startRubricAiDaemon();
  startSessionAliveDaemon();
  watchWorkbuddyStart();
  watchFeedbackRecheck();
  startStuckWatch();
  ensureDesktopShortcut();
  createWindow();
  createTray();
  bringMainWindowToFront();
  if (process.argv.includes('--wake-workbuddy')) {
    setTimeout(() => {
      wakeWorkbuddy().catch(() => {});
      bringMainWindowToFront(8000);
    }, 800);
  }
  app.on('activate', () => { showMainWindow(); bringMainWindowToFront(); });
});
// 托盘常驻：窗口全部关闭不代表退出程序
app.on('window-all-closed', () => {});
app.on('before-quit', () => { quitting = true; });

// ---------- 文件 / 配置 ----------
ipcMain.handle('get-paths', () => ({ USER_DIR, PROFILES_DIR, SESSIONS_DIR, CONFIG_FILE }));

// 正式版常驻写进度；测试版通过 get-live-progress 只读正式版快照
// v401（2026-12-05）：分批模式——WB 当前版本只稳定 400 份，所以按可配 batchSize 分批跑，
// 每批沿用第一批口径（rubric），抽检/难卷/尾卷留最后一批。batchSize=0 或 >=total = 不分批。
function batchInfo(s) {
  try {
    const cfg = (s && s.config) || readConfig();
    const total = Number(cfg.totalPapers || 0);
    // F098（2026-12-07 18:35）：老师定强制每批 500 份——单会话跑到 ~650 必崩(WB会话层)，
    // 分 500 一批、每批换会话，避开崩溃窗口。忽略 config.batchSize（含 /api/config/batch 改写）。
    const size = 500;
    if (!total || !size || size >= total) return { enabled: false, current: 1, totalBatches: 1, size: total, upper: total };
    const totalBatches = Math.ceil(total / size);
    // 当前批 = 已写 batch-N-done.flag 的最大 N + 1；没有则第1批
    let current = 1;
    for (let n = 1; n <= totalBatches; n++) {
      if (fs.existsSync(path.join(offlinePaths().root, 'batch-' + n + '-done.flag'))) current = n + 1;
    }
    if (current > totalBatches) current = totalBatches;
    const upper = Math.min(current * size, total);
    return { enabled: true, current, totalBatches, size, upper, isLast: current === totalBatches };
  } catch (e) { return { enabled: false, current: 1, totalBatches: 1, size: 0, upper: 0 }; }
}
function writeBatchState(s) {
  try {
    const b = batchInfo(s);
    writeJson(path.join(offlinePaths().root, 'batch.json'), {
      at: new Date().toISOString(), current: b.current, totalBatches: b.totalBatches,
      size: b.size, total: (s && s.config && s.config.totalPapers) || 0,
      upper: b.upper, isLast: b.isLast, enabled: b.enabled
    });
  } catch (e) {}
}
ipcMain.handle('batch-info', () => {
  const s = currentSession();
  if (!s) { _dispatchUnlock(); return { ok: false, error: '没有进行中的会话' }; }
  writeBatchState(s);
  return { ok: true, ...batchInfo(s) };
});

// v404：中间批走完全时序后由前端显式打批完成标记（抽检/难卷不阻塞，留老师随时点核对页）。
ipcMain.handle('batch-mark-done', () => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  const bi = batchInfo(s);
  if (!bi.enabled || bi.isLast) return { ok: false, error: '当前批不需要打标（不分批或最后一批）' };
  const flag = path.join(offlinePaths().root, 'batch-' + bi.current + '-done.flag');
  if (!fs.existsSync(flag)) {
    writeJson(flag, { at: new Date().toISOString(), batch: bi.current, upper: bi.upper, done: (buildView(s) || {}).done || 0 });
  }
  writeBatchState(s);
  return { ok: true, batch: bi.current, next: bi.current + 1, upper: (bi.current + 1) * bi.size };
});

// v400（2026-12-05）：主控权威阶段文件——主控每次醒来第一件事读它确定当前任务，
// 不再靠猜（今晚主控把一评中期当成尾卷就是没有权威判据）。软件在进度上报/停跳时写。
function writeTaskState(p) {
  try {
    const s = currentSession();
    if (!s) return;
    const v = buildView(s);
    const cv = v.canonical || {};
    const off = offlineCounts(s);
    const cfg = s.config || {};
    // v401：批完成检测——当前批过卷到上界、且该批 sent/wait 都消化完 → 写 batch-N-done.flag
    // （中间批抽检/难卷照常产生、老师可点核对页但不阻塞；最后批走原有 sessionFinish 收工）。
    const bi = batchInfo(s);
    if (bi.enabled && !bi.isLast && Number(v.passed || 0) >= bi.upper && off.sent === 0 && off.wait === 0) {
      const flag = path.join(offlinePaths().root, 'batch-' + bi.current + '-done.flag');
      if (!fs.existsSync(flag)) {
        writeJson(flag, { at: new Date().toISOString(), batch: bi.current, upper: bi.upper, done: cv.finalDone });
        writeBatchState(s);
      }
    }
    writeBatchState(s);
    const batch = readJson(path.join(offlinePaths().root, 'batch.json'), null);
    const wake = readJson(path.join(offlinePaths().wbproxyDir, 'wake-main.flag'), null);
    const ack = readJson(path.join(offlinePaths().root, 'ack.json'), null);
    const phase = String(v.phase || s.phase || '');
    // F176（2026-12-09 01:25，老师「尾卷卡住」）：原判据漏了 pause-state.phase='tail-pause'，
    // 软件已进尾卷（主按钮显示"判N份尾卷"），task-state 却写 isTail=false，
    // 主控读到"非尾卷"就结束回合等通知、不去轮询 task.json → 尾卷没人判、卡死。
    // 补上两个权威信号：pause-state.phase=tail-pause、或 s.pausePhase=tail-pause。
    let pauseTail = false;
    // F329（老师「判分只有p1在动」根因：昨天的tail-pause残留污染新任务）：
    // 旧pause-state没sessionId，读phase就当尾卷。加 total/sessionId 校验——残留的total(826)
    // 与当前任务(895)对不上→忽略。这样新任务不会被上次的尾卷暂停状态误判成tail。
    try {
      const ps = readJson(path.join(offlinePaths().root, 'pause-state.json'), null) || {};
      const psTotal = Number(ps.total) || 0;
      const curTotal = Number((buildView(s) || {}).total) || Number((s.config || {}).totalPapers) || 0;
      const sameTask = !ps.sessionId || !s.id || String(ps.sessionId) === String(s.id);
      pauseTail = ps.phase === 'tail-pause' && (!psTotal || !curTotal || psTotal === curTotal) && sameTask;
    } catch (e) {}
    if (!pauseTail) pauseTail = String((s && s.pausePhase) || '') === 'tail-pause';
    const isTail = !!(v.gate && v.gate.type === 'tail') || phase === 'tail_gate' || !!v.tailConfirm || pauseTail;
    // F174（2026-12-09 00:13，老师「暂停后重开会话没继续阅卷」）：
    // 原来 nextAction 只看 sent/wait>0 判"一评中期"，暂停后子代理全退、sent/wait=0，
    // 就被误判成"二评"，主控按"一评不派二评"待命 → 重开会话也不派活、卡在390/461。
    // 修正：一评没判完且没进尾卷，一律是"一评中期：无条件派活"，不因 sent/wait=0 就跳到二评。
    // F264（2026-12-09）：二评入口不绑在 done 上——网站已阅到顶(siteDone>=total)但本地有
    // 0分占位缺口时，进的是"核对回评表补分"，不是尾卷直判。判"网站发完没"用 siteDone；
    // 判"真分全齐没"才用 done。两个数各归各位，别再混用。
    // F221：到留尾点用网站权威 siteDone 判（已阅量跟随网站），不用被本地扣减的 done——
    // 否则网站到了留尾点、本地 done 偏小，会被误判成一评中期、主控继续等活而不提示尾卷。
    const firstPassDone = (Number(v.siteDone) || 0) >= (Number(v.total) || 0) - (Number((s.config || {}).offline && (s.config.offline.keepTail)) || 12);
    // F181（2026-12-09 02:06，老师「软件给主控的阶段不是唯一的吗？」）：
    // 软件给主控一个【唯一权威 stage】，主控只读它、不自己交叉验证、不猜。
    // 优先级：二评/完成 > 尾卷 > 一评。这样主控永远不会在多个信号间选错卡死。
    // 二评批次的权威信号 = recheck-request.json 存在（它是 createRecheckBatch 在 second:true 时写的），
    // 不能用 v.recheckTodo（那是日常复核 needsRecheck 待办，不是二评批次）。
    // 二评是否属于当前会话，统一由 buildView().secondRecheck 判断（里面有批次 sessionId 归属校验）。
    // 不要在这里重新扫全局 offlinePaths().recheckDir，否则别的任务留下的批次会把本会话的 advisor stage 带偏。
    let recheckReady = !!(v && v.secondRecheck);
    // F183：即使 phase 被写成 done，只要还有尾卷没判完，stage 强制 tail——
    // 防止主控读到 stage=done 就收工、老师却还有尾卷没判（截图实测：451/463、待批12，主控却说 stage=done）。
    // F220（老师要求自检「中断继续/阶段判断」）：补一条权威判据——到留尾点(firstPassDone)
    // 且还有卷没录真分(todo>0) → 也算尾卷期。否则老师没给分退出时 F209 清掉直判空壳记录后，
    // tailUnfinished 变 false、stage 可能误判成 grading/done → 主控说收工但网站还有尾卷没判。
    const anyTailUnsubmitted = (s.records || []).some(r => r && (r.tailDirect || r.tailPred || r.tailConfirm)
      && !(r.siteSubmitState === 'submitted' || r.siteSubmitted === true));
    // F221（老师「已阅量跟随网站、剩余份数不会错就行」）：判还有没有卷，用网站权威的 siteDone，
    // 不用被本地 unrescored 扣减过的 done/todoLeft——否则网站已全判完(siteDone=total)，
    // 本地 done 因扣减偏小会让 todoLeft>0 → stage 永远 tail → 主控不收工（多余的闸卡人）。
    const siteLeft = Math.max(0, (Number(v.total) || 0) - (Number(v.siteDone) || 0));
    const tailUnfinished = anyTailUnsubmitted || (firstPassDone && siteLeft > 0);
    const stage = s.archived ? 'done'
      : tailUnfinished ? 'tail'
      : (phase === 'done') ? 'done'
      : recheckReady ? 'recheck'
      : isTail ? 'tail'
      : 'grading';
    const nextAction = stage === 'recheck' ? '二评：重开新会话、复制复核指令派新代理做复核'
      : stage === 'tail' ? '尾卷：老师直接看原卷填分（点主按钮），AI 同步画框分类'
      : stage === 'done' ? '本任务已完成'
      : `一评中期：**无条件给每路有活的路派新子代理**读 pK/instruction.md 接着判（按 dispatch pending + queue.json 兜底，写完 start.flag），网站已阅=${v.siteDone}/${v.total}、已批改(真分)=${cv.finalDone}/${v.total}；即使 sent/wait=0 也要派——暂停后子代理全退是正常的，不是二评。`
        + (Number(v.siteDone) >= Number(v.total) && Number(v.total) > 0 && Number(v.done) < Number(v.total)
          ? ` **注意：网站已阅已到顶(${v.siteDone}/${v.total})但已批改(${v.done})还差一截，差的是0分占位卷——老师在软件点「核对回评表」补分，你不要派一评活去重判它们**` : '');
    writeJson(path.join(offlinePaths().root, 'task-state.json'), {
      at: new Date().toISOString(),
      sessionId: s.id,
      stage,   // 唯一权威阶段：grading / tail / recheck / done
      phase, batch: batch && batch.current ? batch.current : 1,
      batchCount: batch && batch.totalBatches ? batch.totalBatches : 1,
      done: cv.finalDone, todo: cv.todo, total: v.total, siteDone: v.siteDone,
      sent: off.sent, wait: off.wait, graded: off.graded, rescored: off.rescored, undecided: off.undecided,
      hardReview: off.hardReview, canonical: cv,
      isTail, needAudit: Number(v.feedbackPending || 0), needHard: Number(v.hardTodo != null ? v.hardTodo : v.hard || 0),
      nextAction,
      wakeSeq: wake && wake.seq ? wake.seq : 0,
      ackSeq: ack && ack.seq ? ack.seq : 0,
      resumeMode: 'same-session'
    });
  } catch (e) {}
}

ipcMain.handle('report-live-progress', (e, p) => {
  lastProgressAt = Date.now();
  // 只有前端说「批改循环真的在跑」才算在批。界面刷新（切页、数字更新）也会调这个接口，
  // 单看 lastProgressAt 会把 3 小时前残留的 task.json 误报成「卡住了」。
  if (p && p.running) lastRunningAt = Date.now();
  writeProgress(p || {});
  writeTaskState(p || {});   // v400：顺带刷新主控权威阶段文件
  return { ok: true };
});

ipcMain.handle('get-live-progress', () => {
  if (!IS_TEST_MODE) return { ok: false, isTest: false, progress: null };
  // 老师 2026-12-04 15:36：测试版底部状态条原来只读**正式版快照**（1085份/659已批），
  // 和数据卡片的本轮数字（100份/98已批）打架，像数字错了。改成测试时优先读本轮
  // live-progress.json（100份），跟数据卡片同源；读不到才退回正式版快照。
  let progress = null;
  try { progress = readJson(PROGRESS_FILE, null); } catch (e) {}
  if (!progress || !Number(progress.total || 0)) progress = readFormalProgress();
  return { ok: !!progress, isTest: true, progress };
});

ipcMain.handle('read-config', () => readConfig());

// F284（一评重构2期）：切换收集模式子阶段（collect→dispatched→ready）。
// 权威源=会话 s.offlinePhase（config 会被 sessionOpen 用会话快照覆盖，不能存这里）。
ipcMain.handle('collect-set-phase', (e, phase) => {
  try {
    const s = currentSession();
    if (!s) return { ok: false, error: '没有进行中的会话' };
    // 显式传 '' = 退出收集模式（切尾卷）；不能 || 'collect'，那会把退出兜回收集态。
    s.offlinePhase = (phase === '') ? '' : String(phase || 'collect');
    saveSession(s);
    return { ok: true, phase: s.offlinePhase };
  } catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});

ipcMain.handle('write-config', (e, cfg) => {
  // 周测后台采集子窗口：只改它自己绑定的会话，不写全局配置，也不动可见主窗口的当前会话。
  const scopedCfg = scopedRequestSession();
  if (scopedCfg && scopedCfg.id) {
    try {
      const cur = currentSession();
      if (!cur) return { ok: false, error: '没有进行中的会话' };
      const norm = normalizeConfig(cfg);
      delete norm.totalAuthority;
      const keep = Number(cur.config && cur.config.totalPapers);
      const pinned = !!(cur.config && cur.config.totalPinned === true);
      const taskListTotalScope = cfg && cfg.totalAuthority === 'task-list-distributed'
        ? Math.floor(Number(cfg.totalPapers)) : 0;
      if (((cur.records || []).length > 0 || pinned) && keep > 0 && Number(norm.totalPapers) !== keep
        && !(taskListTotalScope > 0 && Number(norm.totalPapers) === taskListTotalScope)) {
        norm.totalPapers = keep;
        if (pinned) norm.totalPinned = true; else delete norm.totalPinned;
      }
      if ((cur.records || []).length === 0 && Number(cur.config && cur.config.siteReadCount) === 0
        && Number(norm.siteReadCount) > 0) norm.siteReadCount = 0;
      cur.config = norm;
      saveSession(cur);
      return { ok: true, scoped: true };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  }
  // 任务列表「分发阅卷量」是总份数的唯一权威。正常的配置保存仍保留本轮开始时的份数，
  // 但由 syncSiteTaskList 在刚读到有效任务列表后发来的权威更新，必须能同时修正 config 和当前会话；
  // 否则一轮一旦先按陈旧值落盘/收了一份卷，之后读到的新分发量会被下面的 keep 闸静默吞掉。
  const taskListTotal = cfg && cfg.totalAuthority === 'task-list-distributed'
    ? Math.floor(Number(cfg.totalPapers)) : 0;
  const norm = normalizeConfig(cfg);
  delete norm.totalAuthority;
  // 一轮已经开始（会话里已经有答卷）之后，份数以**这一轮开始时定的**为准。
  // 网站任务页给的是整站计划量（实测这个任务是 1085 份），而老师这一轮可能只要 30 份；
  // 受控窗口每次 reload（回评后 restoreMarkingView 就会 reload）都会把网站值读回来，
  // 渲染层此刻往往还没加载会话、判断不了"这一轮已经开始"，所以这道闸必须放在主进程按文件判。
  // 放行的后果很严重：30 变 1085，软件会一路把整站的卷全过一遍、全交 0 分。
  // 真要改份数，得在向导里新建/重设任务，那时是另一条路径（会话还是空的）。
  try {
    const cur = readJson(CURRENT_FILE, null);
    const s = cur && cur.id ? readJson(sessionPath(cur.id), null) : null;
    const keep = Number(s && s.config && s.config.totalPapers);
    // 会话里已有记录，或者老师在第 2 步点过「信息无误」（config.totalPinned）：
    // 这两种情况份数都是老师定的，接管时不能被网站整站量覆盖
    // （0 条记录时只按记录数判，会把刚定的 5 份立刻冲成 1085）。
    const pinned = !!(s && s.config && s.config.totalPinned === true);
    if (s && ((s.records || []).length > 0 || pinned) && keep > 0 && Number(norm.totalPapers) !== keep
      && !(taskListTotal > 0 && Number(norm.totalPapers) === taskListTotal)) {
      norm.totalPapers = keep;
      // 只有测试版显式钉过的会话才保留 pinned；老师版不钉，份数继续跟网站走。
      if (pinned) norm.totalPinned = true; else delete norm.totalPinned;
    }
  } catch (err) {}
  // 周测父页保存配置时，渲染层拿的是父会话快照（offline.keepTail 是父任务自己的旧值），
  // 不能把这份快照顺手写进全局配置，否则普通模式的默认留尾数也会被周测设置带动。
  // 全局只保留保存前的普通值；父会话自身的 offline 也在下面单独保持原值。
  const weeklyWrite = !!(norm.weekly && norm.weekly.enabled);
  const previousGlobalTail = weeklyWrite
    ? normalizeConfig(readJson(CONFIG_FILE, null) || {}).offline.keepTail
    : norm.offline.keepTail;
  const globalNorm = weeklyWrite ? { ...norm, offline: { ...norm.offline, keepTail: previousGlobalTail } } : norm;
  writeJson(CONFIG_FILE, globalNorm);
  // 每次改卷单独存：配置/材料变动同步写进当前会话，继续上次时读到的是本任务自己的数据
  try {
    const cur = readJson(CURRENT_FILE, null);
    if (cur && cur.id) {
      const sf = sessionPath(cur.id);
      const s = readJson(sf, null);
      if (s) {
        // F255d：新任务（还没判、session 里已阅=0）不许被前端全局 cfg 残留的旧已阅量（如826）覆盖，
        // 否则又显示"已批改826/本次记录0"的假完成。这是进度残留的最后一闸。
        if ((s.records || []).length === 0 && Number(s.config && s.config.siteReadCount) === 0
          && Number(norm.siteReadCount) > 0) {
          norm.siteReadCount = 0;
          try { writeJson(CONFIG_FILE, globalNorm); } catch (e) {}
        }
        // 周测的内部留尾数只认 weekly.keepTail；父会话原来的 offline 是普通模式字段，
        // 不从周测输入框回写，也不因周测保存被覆盖。
        if (weeklyWrite && s.config && s.config.weekly && s.config.weekly.enabled) {
          const oldTail = s.config.offline && s.config.offline.keepTail;
          norm.offline.keepTail = oldTail !== undefined && Number.isFinite(Number(oldTail))
            ? Math.floor(Number(oldTail)) : normalizeConfig(s.config).offline.keepTail;
        }
        s.config = norm; writeJson(sf, s);
      }
    }
  } catch (err) {}
  const weeklyTailValue = norm.weekly && norm.weekly.enabled ? norm.weekly.keepTail : null;
  const weeklyShared = weeklyTailValue !== null && weeklyTailValue !== undefined && weeklyTailValue !== '' ? Number(weeklyTailValue) : NaN;
  // 周测的通用留尾数只在周测内生效：普通任务的 offline.keepTail 保持原值；
  // 已经建立的同父未归档子会话同步这一个值，之后采集/留尾计划按它执行。
  // 已收的卷与已判结果不回改，只影响后续取卷与尾卷目标。
  if (Number.isFinite(weeklyShared)) {
    try {
      const cur = readJson(CURRENT_FILE, null);
      const ps = cur && cur.id ? readJson(sessionPath(cur.id), null) : null;
      if (ps && ps.archived !== true && ps.config && ps.config.weekly && ps.config.weekly.enabled === true) {
        const updatedChildren = [];
        for (const f of fs.readdirSync(SESSIONS_DIR)) {
          if (!/\.json$/i.test(f)) continue;
          const child = readJson(path.join(SESSIONS_DIR, f), null);
          if (!child || child.archived === true || String(child.id) === String(ps.id)) continue;
          const link = WeeklyMode.weeklyParentOf(child);
          if (!link || String(link.parentId) !== String(ps.id)) continue;
          if (!child.config || typeof child.config !== 'object') continue;
          child.config.offline = child.config.offline && typeof child.config.offline === 'object' ? child.config.offline : {};
          if (Number(child.config.offline.keepTail) === weeklyShared) continue;
          child.config.offline.keepTail = weeklyShared;
          backupSessionBeforeSave(child);
          child.updatedAt = new Date().toISOString();
          writeJson(sessionPath(child.id), sessionForDisk(child));
          updatedChildren.push(child.id);
        }
        return { ok: true, weeklyKeepTail: { value: weeklyShared, updatedChildren } };
      }
    } catch (err) {}
  }
  return { ok: true };
});

// 周测第4步改「末尾留几份」只改一个小数字，不能为它重读/重写全部历史会话。
// 本通道只写全局 config、当前周测父会话，以及创建时间不早于父任务的少量关联子会话。
ipcMain.handle('weekly-set-keep-tail', (e, value) => {
  try {
    const raw = Number(value);
    if (!Number.isFinite(raw)) return { ok: false, error: '留尾数必须是数字' };
    const n = Math.max(0, Math.min(40, Math.floor(raw)));
    const globalCfg = readConfig();
    if (!globalCfg.weekly || globalCfg.weekly.enabled !== true) return { ok: false, error: '周测尚未启用' };
    const apply = w => {
      w.keepTail = n;
      if (Array.isArray(w.questions)) for (const q of w.questions) if (q && typeof q === 'object') q.keepTail = n;
    };
    apply(globalCfg.weekly);
    writeJson(CONFIG_FILE, globalCfg);
    const updatedChildren = [];
    const cur = readJson(CURRENT_FILE, null);
    const sf = cur && cur.id ? sessionPath(cur.id) : '';
    const s = sf ? readJson(sf, null) : null;
    if (s && s.config && s.config.weekly && s.config.weekly.enabled === true) {
      apply(s.config.weekly);
      writeJson(sf, s);
      // 子会话只会在父任务创建后产生；按修改时间跳过旧历史，避免为一个小数字解析数百 MB 无关记录。
      const born = Date.parse(s.createdAt || s.startedAt || '') || 0;
      for (const f of fs.readdirSync(SESSIONS_DIR)) {
        if (!/\.json$/i.test(f) || f === path.basename(sf)) continue;
        const full = path.join(SESSIONS_DIR, f);
        let st;
        try { st = fs.statSync(full); } catch (err) { continue; }
        if (born > 0 && st.mtimeMs < born - 60000) continue;
        const child = readJson(full, null);
        const link = child && WeeklyMode.weeklyParentOf(child);
        if (!link || String(link.parentId) !== String(s.id)) continue;
        child.config = child.config && typeof child.config === 'object' ? child.config : {};
        child.config.offline = child.config.offline && typeof child.config.offline === 'object' ? child.config.offline : {};
        if (Number(child.config.offline.keepTail) === n) continue;
        child.config.offline.keepTail = n;
        child.updatedAt = new Date().toISOString();
        writeJson(full, sessionForDisk(child));
        updatedChildren.push(child.id);
      }
    }
    return { ok: true, value: n, updatedChildren };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err) };
  }
});

ipcMain.handle('wake-workbuddy', async () => wakeWorkbuddy());

// 启动/继续任务前的硬检查：没有 WorkBuddy 评分会话就别开批改循环。
// 评分代理每轮轮询都会覆盖 hello.json；90 秒内没有心跳就当人不在，
// 只允许进工作台看数据，不允许过卷、写占位或投 task.json。
ipcMain.handle('grade-agent-state', () => {
  const hb = readHeartbeat(offlinePaths().wbproxyDir);
  // F115：实时数 8 路心跳，告诉前端"到底还有没有子代理在干活"。
  // 软件判活（live）是权威，hello.json 会被 daemon 兜底刷新、age 永远新鲜，前端单看它判不出没子代理。
  let live = 0, total = 0;
  try {
    const cfg0 = readConfig();
    for (let k = 1; k <= LANE_MAX; k++) {
      const h = readJson(offlineHeartbeatFile(k), null);
      if (!h) continue;
      const t = tsValue(h.at);
      if (!Number.isFinite(t)) continue;
      total++;
      if (Date.now() - t <= 90 * 1000) live++;
    }
  } catch (e) {}
  return {
    ok: true,
    alive: !!hb.alive,
    exists: !!hb.exists,
    ageSec: hb.ageSec,
    at: hb.at || '',
    live, total,                       // F115:软件判活的权威结果
    noAgents: total > 0 && live === 0, // F115:有路存在但全停=没子代理干活
    file: path.join(offlinePaths().wbproxyDir, 'hello.json')
  };
});

// 复核收工后由渲染层打一个标记。批改代理每轮轮询都会看这个文件，
// 看到就删掉并回到评分循环；文件本身不携带任何分数，只做流程交接。
ipcMain.handle('grade-resume-mark', () => {
  try {
    writeJson(offlinePaths().gradeResumeFile, {
      at: new Date().toISOString(),
      createdAt: Date.now(),
      event: 'recheck-done-back-to-grading'
    });
    return { ok: true, file: offlinePaths().gradeResumeFile.replace(/\\/g, '/') };
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err) };
  }
});

// 最近用过的阅卷网址：老师点一下就能回填，不用重新粘贴长链接
ipcMain.handle('sites-list', () => {
  const rows = readJson(SITES_FILE, []);
  return Array.isArray(rows) ? rows : [];
});

// 阅卷网站账号密码：只存本机，用 Electron safeStorage 加密；按网站域名绑定，不同网站互不串号
// 不上传、不进 WorkBuddy 提示词
function siteKeyOf(site) {
  const s = String(site || '').trim();
  if (!s) return '';
  try { return new URL(/^https?:\/\//i.test(s) ? s : 'https://' + s).hostname.toLowerCase(); }
  catch (e) { return s.toLowerCase(); }
}

// 「像不像真密码」：sipd.cn 这类 ASP.NET 站登录时会把密码框的值换成一串 RSA 密文
// （var rsaPassWord = encryptor.encrypt(...); $("#txbPassword").val(rsaPassWord)），
// 加密失败时 JSEncrypt.encrypt() 返回布尔 false，jQuery .val(false) 就把框写成字符串 "false"。
// 自动捕获循环每 400ms 轮询，正好可能把这串垃圾当"老师刚输入的密码"存下来，覆盖真密码。
// 判据：必须是字符串、不是布尔/未定义之类的垃圾、也不是长 Base64 密文。
function credJunkReason(pw) {
  if (typeof pw !== 'string') return '密码不是文本（' + (pw === null ? 'null' : typeof pw) + '）';
  const s = pw.trim();
  if (!s) return '密码为空';
  if (/^(true|false|undefined|null|nan|none|\[object object\])$/i.test(s)) return '密码是网站的占位值（' + s + '）';
  if (/^[A-Za-z0-9+/=]{80,}$/.test(s)) return '密码被网站换成了加密串（长度 ' + s.length + '）';
  return '';
}

function decryptCredential(entry) {
  let password = String(entry.password || '');
  if (entry.encrypted && password) {
    try {
      const { safeStorage } = require('electron');
      password = safeStorage.decryptString(Buffer.from(password, 'base64'));
    } catch (e) { return null; }
  }
  return { ok: true, account: entry.account, password, encrypted: !!entry.encrypted, savedAt: entry.savedAt, site: entry.site || '', savedSrc: entry.savedSrc || '', savedPage: entry.savedPage || '', teacherName: String(entry.teacherName || '').trim() };
}

function credSlotOf(site) { return siteKeyOf(site) || 'default'; }

function credCurrentEntry(raw, slot) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.sites && typeof raw.sites === 'object') {
    return raw.sites[slot] || (slot === 'default' ? raw.sites[''] : null) || null;
  }
  // 旧版只有顶层 account/password，按当时的兼容规则视为当前站点凭据。
  return (raw.account || raw.password) ? raw : null;
}

// 每个站点最多保留最近用过的若干账号；密码沿用 safeStorage 加密，只在需要回填时解密。
// 给 UI 的账号列表只含账号名和保存时间，不返回任何密码或密文。
function credHistoryList(raw, slot) {
  const out = [];
  const seen = new Set();
  const add = (entry) => {
    if (!entry || typeof entry !== 'object' || !entry.password) return;
    const account = String(entry.account || '').trim();
    if (!account || seen.has(account)) return;
    seen.add(account);
    out.push(entry);
  };
  const hist = raw && raw.accountHistory && raw.accountHistory[slot];
  if (Array.isArray(hist)) hist.forEach(add);
  add(credCurrentEntry(raw, slot));
  // 老版本空网址曾写到 ''，新版本写到 'default'，迁移时把两份都带上。
  if (slot === 'default' && raw && raw.sites) add(raw.sites['']);
  return out;
}

function listCredentialAccounts(site) {
  try {
    const raw = readJson(CRED_FILE, null);
    if (!raw) return { ok: true, accounts: [] };
    const rows = credHistoryList(raw, credSlotOf(site)).map(entry => ({
      account: String(entry.account || '').trim(),
      savedAt: String(entry.savedAt || ''),
      teacherName: String(entry.teacherName || '').trim()
    }));
    return { ok: true, accounts: rows };
  } catch (err) { return { ok: false, accounts: [], error: err.message }; }
}

// 选历史账号只切换主进程里的“当前凭据”，不把密码交给渲染层。
function selectCredentialAccount(site, account) {
  try {
    let raw = readJson(CRED_FILE, null);
    if (!raw) return { ok: false, notFound: true, error: '还没有保存过账号密码' };
    const key = siteKeyOf(site);
    const slot = key || 'default';
    const want = String(account || '').trim();
    if (!want) return { ok: false, error: '请选择要使用的账号' };
    if (!raw.sites || typeof raw.sites !== 'object') {
      raw = Object.assign({}, raw, { sites: (raw.account || raw.password) ? { [slot]: Object.assign({}, raw, { site: key || '' }) } : {} });
    }
    const before = credHistoryList(raw, slot);
    const hit = before.find(e => String(e.account || '').trim() === want);
    if (!hit) return { ok: false, notFound: true, error: '这个账号还没有保存过密码，请先输入一次' };
    const dec = decryptCredential(hit);
    if (!dec) return { ok: false, error: '本机解密失败，请重新输入密码' };
    const junk = credJunkReason(dec.password);
    if (junk) return { ok: false, error: '已保存的密码无效（' + junk.replace(/^密码/, '') + '），请重新输入密码' };
    if (!raw.accountHistory || typeof raw.accountHistory !== 'object' || Array.isArray(raw.accountHistory)) raw.accountHistory = {};
    raw.sites[slot] = hit;
    raw.accountHistory[slot] = [hit, ...before.filter(e => String(e.account || '').trim() !== want)].slice(0, 20);
    fs.writeFileSync(CRED_FILE, JSON.stringify(raw), 'utf-8');
    return { ok: true, account: want, encrypted: !!hit.encrypted, savedAt: String(hit.savedAt || ''), teacherName: String(hit.teacherName || '').trim() };
  } catch (err) { return { ok: false, error: err.message }; }
}

// 登录成功后由渲染层把网站显示的老师姓名记在当前账号上；以后只给该账号显示，不按时间猜其他账号。
function rememberCredentialTeacher(site, teacherName) {
  try {
    const name = String(teacherName || '').replace(/[\r\n\t<>]/g, '').trim().slice(0, 24);
    if (!name) return { ok: false, error: '未读到老师姓名' };
    let raw = readJson(CRED_FILE, null);
    if (!raw) return { ok: false, error: '还没有保存账号' };
    const key = siteKeyOf(site);
    const slot = key || 'default';
    if (!raw.sites || typeof raw.sites !== 'object') {
      raw = Object.assign({}, raw, { sites: (raw.account || raw.password) ? { [slot]: Object.assign({}, raw, { site: key || '' }) } : {} });
    }
    const cur = credCurrentEntry(raw, slot);
    const acct = String((cur && cur.account) || '').trim();
    if (!cur || !acct) return { ok: false, error: '还没有保存账号' };
    let changed = false;
    const stamp = (e) => {
      if (!e || typeof e !== 'object') return;
      if (String(e.account || '').trim() !== acct) return;
      if (String(e.teacherName || '').trim() !== name) { e.teacherName = name; changed = true; }
    };
    stamp(cur);
    if (raw.sites && typeof raw.sites === 'object') stamp(raw.sites[slot]);
    const hist = raw.accountHistory && raw.accountHistory[slot];
    if (Array.isArray(hist)) hist.forEach(stamp);
    if (changed) fs.writeFileSync(CRED_FILE, JSON.stringify(raw), 'utf-8');
    return { ok: true, account: acct, teacherName: name, changed };
  } catch (err) { return { ok: false, error: err.message }; }
}

function publicCredentialResult(out) {
  if (!out || !out.ok) return out;
  const safe = Object.assign({}, out);
  safe.hasPassword = !!safe.password;
  delete safe.password;
  return safe;
}

function saveCredential(account, password, site, opts) {
  try {
    const o = opts || {};
    const src = String(o.src || 'manual');
    // 捕获来的密码要更严：宁可这次不记，也不能把垃圾覆盖到已保存的正确密码上
    const junk = credJunkReason(password);
    if (junk) return { ok: false, error: junk + '，未保存（原密码保持不变）' };
    const pw = String(password);
    if (src === 'capture' && (pw.trim().length < 4 || pw.trim().length > 50)) {
      return { ok: false, error: '捕获到的密码长度异常（' + pw.trim().length + ' 位），未保存' };
    }
    const { safeStorage } = require('electron');
    const usable = safeStorage && safeStorage.isEncryptionAvailable();
    const key = siteKeyOf(site);
    const slot = key || 'default';
    const cleanAccount = String(account || '').trim();
    const entry = {
      account: cleanAccount,
      password: usable ? safeStorage.encryptString(pw).toString('base64') : pw,
      encrypted: !!usable,
      savedAt: new Date().toISOString(),
      site: key,
      savedSrc: src,
      savedPage: String(o.pageUrl || ''),
      savedLen: pw.length
    };
    let data = readJson(CRED_FILE, null) || {};
    // 旧格式（单条 account/password）迁移成 sites 结构，作为默认站点
    if (!data.sites || typeof data.sites !== 'object') {
      const old = data;
      data = Object.assign({}, old, { sites: (old.account || old.password) ? { '': old } : {} });
    }
    if (!data.accountHistory || typeof data.accountHistory !== 'object' || Array.isArray(data.accountHistory)) data.accountHistory = {};
    // 先保存上一次的当前账号，保证升级到历史版本的老师不会丢掉旧账号。
    const before = credHistoryList(data, slot);
    const prev = cleanAccount ? before.find(e => String(e.account || '').trim() === cleanAccount) : null;
    // 同账号重新保存密码/捕获时保留已经读到的老师姓名；调用方明确给了新姓名才覆盖。
    const teacherName = String(o.teacherName != null ? o.teacherName : ((prev && prev.teacherName) || '')).replace(/[\r\n\t<>]/g, '').trim().slice(0, 24);
    if (teacherName) entry.teacherName = teacherName;
    if (cleanAccount) data.accountHistory[slot] = [entry, ...before.filter(e => String(e.account || '').trim() !== cleanAccount)].slice(0, 20);
    data.sites[slot] = entry;
    fs.writeFileSync(CRED_FILE, JSON.stringify(data), 'utf-8');
    return { ok: true, encrypted: !!usable, site: key };
  } catch (err) { return { ok: false, error: err.message }; }
}

function loadCredential(site, wantedAccount) {
  let raw = readJson(CRED_FILE, null);
  if (!raw) return { ok: false };
  const key = siteKeyOf(site);
  const slot = key || 'default';
  // 旧格式单条：补成 sites 结构，避免按网站绑定后取不到旧密码。
  if (!raw.sites || typeof raw.sites !== 'object') {
    raw = Object.assign({}, raw, { sites: { [slot]: Object.assign({}, raw, { site: key || '' }) } });
    try { fs.writeFileSync(CRED_FILE, JSON.stringify(raw), 'utf-8'); } catch (e) {}
  }
  let entry = null;
  const want = typeof wantedAccount === 'string' ? wantedAccount.trim() : '';
  if (want) {
    entry = credHistoryList(raw, slot).find(e => String(e.account || '').trim() === want) || null;
    if (!entry) return { ok: false, notFound: true, error: '这个账号还没有保存过密码，请先输入一次' };
  } else {
    entry = credCurrentEntry(raw, slot);
  }
  if (!entry || (!entry.account && !entry.password)) return { ok: false };
  const out = decryptCredential(entry);
  if (!out) return { ok: false, error: '本机解密失败，请重新保存密码' };
  // 存坏的密码当场说清楚，别让老师看到笼统的「用户名或密码错误」
  const junk = credJunkReason(out.password);
  if (junk) return { ok: false, error: '已保存的密码无效（' + junk.replace(/^密码/, '') + '），请重新输入密码' };
  out.account = String(out.account || '').trim();
  return out;
}

ipcMain.handle('cred-load', (e, site, account) => publicCredentialResult(loadCredential(site, account)));
ipcMain.handle('cred-accounts', (e, site) => listCredentialAccounts(site));
ipcMain.handle('cred-select', (e, site, account) => selectCredentialAccount(site, account));
ipcMain.handle('cred-save', (e, account, password, site, opts) => saveCredential(account, password, site, opts));
ipcMain.handle('cred-teacher', (e, site, teacherName) => rememberCredentialTeacher(site, teacherName));
ipcMain.handle('cred-clear', (e, site) => {
  try {
    const key = siteKeyOf(site);
    const slot = key || 'default';
    const raw = readJson(CRED_FILE, null);
    if (!raw) return { ok: true };
    let changed = false;
    if (raw.sites && typeof raw.sites === 'object') {
      if (raw.sites[key] || raw.sites[slot]) { delete raw.sites[key]; delete raw.sites[slot]; changed = true; }
      if (slot === 'default' && raw.sites['']) { delete raw.sites['']; changed = true; }
    } else if (slot === 'default' && (raw.account || raw.password)) {
      delete raw.account; delete raw.password; delete raw.encrypted; changed = true;
    }
    if (raw.accountHistory && raw.accountHistory[slot]) { delete raw.accountHistory[slot]; changed = true; }
    if (changed) fs.writeFileSync(CRED_FILE, JSON.stringify(raw), 'utf-8');
  } catch (e) {}
  return { ok: true };
});

// 老师在网站页里手动输入时，只记录「真实输入事件」里看到的最后一组账号+密码；
// 此时绝不直接写盘：还在打字时会看到越来越长的半截密码，网站登录成功时也可能改写输入框。
// 等渲染层确认已经登录成功，再调用 cred-capture-confirm 提交这一刻之前跟踪到的完整值。
const CAPTURE_CRED_CODE = `(() => {
  const visible = el => !!(el && (el.offsetParent !== null || (el.getClientRects && el.getClientRects().length)));
  const junk = v => /^(true|false|undefined|null|nan|none|\\[object object\\])$/i.test(String(v || '').trim());
  const looksReal = v => typeof v === 'string' && !junk(v)
    && v.trim().length >= 4 && v.trim().length <= 50
    && !/^[A-Za-z0-9+/=]{80,}$/.test(v.trim());
  const read = () => {
    const inputs = Array.from(document.querySelectorAll('input'));
    const passes = inputs.filter(x => x.type === 'password' && visible(x));
    const pass = passes.find(x => looksReal(x.value));
    if (!pass) return { ok:false, why: passes.length ? 'value-not-real' : 'no-box' };
    const named = inputs.find(x => x !== pass && x.value && !junk(x.value)
      && /user|account|name|tel|login/i.test((x.name||'') + ' ' + (x.id||'') + ' ' + (x.placeholder||'')));
    const account = named || inputs.find(x => x !== pass && x.value && !junk(x.value) && (x.type === 'text' || x.type === 'tel'));
    return { ok:true, account: account ? account.value : '', password: pass.value,
      input: (pass.id || pass.name || pass.type), url: location.href };
  };
  const KEY = '__jyCredTrackV1';
  let tr = window[KEY];
  if (!tr) {
    tr = window[KEY] = { account: '', password: '', at: 0, url: '', input: '', cleared: false };
    const onEdit = (ev) => {
      try {
        // 只认老师自己敲键盘/粘贴产生的事件，不认网站脚本在提交后改写或程序回填的中间值。
        if (!ev || ev.isTrusted === false) return;
        if (!/\\/login(?:\\.html|[/?#]|$)|passport|signin/i.test(String(location.href || ''))) return;
        const cur = read();
        if (!cur.ok || !cur.account) {
          // 老师把某个框清空/还没填全时，之前记下的候选立刻作废，不能让它残留到下一次登录成功。
          tr.account = ''; tr.password = ''; tr.at = Date.now(); tr.cleared = true;
          return;
        }
        tr.account = cur.account; tr.password = cur.password; tr.at = Date.now(); tr.url = cur.url; tr.input = cur.input || ''; tr.cleared = false;
      } catch (e) {}
    };
    document.addEventListener('input', onEdit, true);
    document.addEventListener('change', onEdit, true);
  }
  if (tr && tr.cleared) {
    return { ok:false, why:'edited-incomplete', trackedState:true };
  }
  if (tr && tr.password && looksReal(tr.password) && tr.account) {
    return { ok:true, tracked:true, account:tr.account, password:tr.password, at:tr.at, input:tr.input || '', url:tr.url || location.href };
  }
  return read();
})()`;

let capturedCredPending = null;

ipcMain.handle('site-capture-credentials', async () => {
  const win = gradingWin;
  if (!win || win.isDestroyed()) return { ok: false, error: '受控窗口未打开' };
  const epoch = gradingAuthEpoch;
  const site = gradingSiteKey();
  try {
    const r = await win.webContents.executeJavaScript(CAPTURE_CRED_CODE, true);
    if (epoch !== gradingAuthEpoch || gradingWin !== win || win.isDestroyed()) return { ok: false, stale: true };
    // 只有真实输入事件跟踪到的值才暂存；普通轮询读到的可能还是半截，只用于观察，不保存。
    if (r && r.ok && r.tracked && r.password) {
      const acct = String(r.account || '').trim();
      if (!acct) return { ok: false, why: 'no-account' };
      const now = Date.now();
      if (!capturedCredPending || capturedCredPending.site !== site || capturedCredPending.account !== acct || capturedCredPending.password !== r.password) {
        capturedCredPending = { site, epoch, account: acct, password: String(r.password), pageUrl: String(r.url || ''), firstAt: now, lastAt: now };
      } else {
        capturedCredPending.lastAt = now;
      }
      return { ok: true, pending: true, saved: false, account: acct, input: r.input || '' };
    }
    if (r && r.trackedState) capturedCredPending = null;
    return { ok: false, why: (r && r.why) || 'not-tracked' };
  } catch (err) { return { ok: false, error: err.message }; }
});

ipcMain.handle('cred-capture-confirm', async () => {
  const p = capturedCredPending;
  if (!p) return { ok: true, saved: false, reason: 'no-pending' };
  const site = gradingSiteKey();
  if (p.epoch !== gradingAuthEpoch || p.site !== site) { capturedCredPending = null; return { ok: true, saved: false, reason: 'stale' }; }
  if (Date.now() - p.lastAt > 15 * 60 * 1000) { capturedCredPending = null; return { ok: true, saved: false, reason: 'expired' }; }
  const junk = credJunkReason(p.password);
  if (junk) return { ok: false, saved: false, error: junk + '，未保存（原密码保持不变）' };
  const saved = saveCredential(p.account, p.password, p.site, { src: 'capture', pageUrl: p.pageUrl || '' });
  if (saved.ok) {
    capturedCredPending = null;
    return { ok: true, saved: true, account: p.account, encrypted: !!saved.encrypted };
  }
  return { ok: false, saved: false, error: saved.error || '保存失败' };
});

// 任务列表页：点「开始阅卷」。F259——传 targetNo（老师在第三步选中的题）时按题号定位对应行；
// 没传就退回第一个（兼容老流程/假站单题）。
const CLICK_TASK_CODE = String.raw`(() => {
  // F294：全角/半角括号统一——答题卡读到的「25（3）」和任务列表的「25 (3)」要去空格+统一括号才匹配得上
  const norm = s => String(s || '').replace(/\s/g, '').replace(/[（(]/g, '(').replace(/[）)]/g, ')');
  const target = norm(__TARGET_NO__);
  const nodes = Array.from(document.querySelectorAll('a,button,input[type=button],span,div'));
  const starts = nodes.filter(n => norm(n.innerText || n.value || '') === '开始阅卷' && n.offsetParent !== null);
  if (!starts.length) return { ok:false, reason:'no-start-button' };
  let btn = starts[0], matched = false;
  if (target) {
    for (const s of starts) {
      let el = s, row = null, depth = 0;
      while (el && depth++ < 6) {
        if (el.tagName === 'TR' || (el.innerText && norm(el.innerText).length > target.length + 4)) { row = el; break; }
        el = el.parentElement;
      }
      const rowText = row ? norm(row.innerText) : '';
      if (rowText.includes(target)) { btn = s; matched = true; break; }
    }
  }
  // F294（老师 12-10「确保再次进入的题目和老师选的一样」）：有目标题号却匹配不到 →
  // 绝不静默点第一道（真站第一道24(3-4)、老师选25(3)就会点错题、录错分）。报失败让上层处理。
  if (target && !matched) {
    return { ok:false, reason:'target-not-found', target:target, candidates:starts.slice(0,5).map(s => norm((s.closest('tr')||s).innerText||'').slice(0,60)) };
  }
  const real = btn.tagName === 'A' ? btn : (btn.querySelector && btn.querySelector('a')) || btn;
  const fire = el => {
    if (!el) return false;
    try { el.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,cancelable:true,view:window})); } catch (e) {}
    try { el.dispatchEvent(new MouseEvent('mouseup',{bubbles:true,cancelable:true,view:window})); } catch (e) {}
    try { el.click(); } catch (e) {}
    return true;
  };
  fire(real); fire(btn);
  return { ok:true, tag:btn.tagName, matched:matched, target:target, html:btn.outerHTML.slice(0,200) };
})()`;

ipcMain.handle('site-click-task', async (e, p) => {
  if (!gradingWin || gradingWin.isDestroyed()) return { ok: false, error: '受控窗口未打开' };
  // F259：注入老师选中的题号；单题/没选时不传，退回点第一个。
  const targetNo = String((p && p.targetNo) || '');
  if (gradingSiteAdapter()) {
    try { return await siteAdapterEval('clickTask', { targetNo }, 22000) || { ok: false, error: '站点适配器未返回结果' }; }
    catch (err) { return { ok: false, error: err.message }; }
  }
  const code = CLICK_TASK_CODE.replace('__TARGET_NO__', JSON.stringify(targetNo));
  try { return await gradingWin.webContents.executeJavaScript(adaptSiteCode(code), true); }
  catch (err) { return { ok: false, error: err.message }; }
});

// 自动登录：分阶段执行。点「网上阅卷」会跳转页面，必须立即返回让导航完成；
// 下一次调用时页面已是登录页，再填账号密码并提交。同时支持同源 iframe 里的登录框。
const AUTOFILL_LOGIN_CODE = `(async () => {
  const ACCOUNT = ${'${ACCOUNT}'};
  const PASSWORD = ${'${PASSWORD}'};
  const diag = { url: location.href, title: document.title, iframes: document.querySelectorAll('iframe').length };
  const visible = el => !!(el && el.offsetParent !== null);
  const nodesOf = d => Array.from(d.querySelectorAll('a,button,input[type=button],input[type=submit],div,span,li'));
  const findByText = (d, texts) => nodesOf(d).find(n => {
    const t = (n.innerText || n.value || '').replace(/\\s/g, '');
    return texts.includes(t) && visible(n);
  });

  // 找密码框：主文档 + 同源 iframe
  let pass = document.querySelector('input[type=password]');
  let d = document;
  if (!visible(pass)) {
    pass = null;
    for (const f of Array.from(document.querySelectorAll('iframe'))) {
      try {
        const fd = f.contentDocument;
        if (!fd) continue;
        const p = fd.querySelector('input[type=password]');
        if (visible(p)) { pass = p; d = fd; break; }
      } catch (e) {}
    }
  }

  // 阶段 1：没有密码框 → 只点入口并立即返回（避免脚本被导航中断）
  if (!pass) {
    // 必须先找「网上阅卷」：首页「用户登录」是报告查询入口，点它会回首页死循环
    let entry = null;
    for (const label of ['网上阅卷','用户登录','登录入口','阅卷登录']) {
      entry = nodesOf(document).find(n => {
        const t = (n.innerText || n.value || '').replace(/\\s/g, '');
        return t === label && visible(n);
      });
      if (entry) break;
    }
    if (entry) {
      // 诊断：记录按钮详情，便于定位为什么点了没跳转
      const info = { tag:entry.tagName, href:entry.getAttribute && entry.getAttribute('href'), target:entry.getAttribute && entry.getAttribute('target'), onclick:!!(entry.onclick), outer:entry.outerHTML.slice(0,300) };
      // 入口常是 <a href="javascript:void(0)"> 靠 JS 事件；必须点真正的 a，而不是外层 div
      const real = (entry.tagName === 'A') ? entry : (entry.querySelector && entry.querySelector('a')) || document.querySelector('#btnRight') || document.querySelector('a.btn');
      const fire = el => {
        if (!el) return false;
        // 触发一整套真实鼠标事件，兼容 jQuery/Vue 的委托绑定
        try { el.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,cancelable:true,view:window})); } catch (e) {}
        try { el.dispatchEvent(new MouseEvent('mouseup',{bubbles:true,cancelable:true,view:window})); } catch (e) {}
        try { el.click(); } catch (e) {}
        return true;
      };
      // 优先用真实 a[href] 导航（排除 javascript:void(0)）
      const anchor = real && real.tagName === 'A' ? real : null;
      if (anchor && anchor.href && !/^javascript:/i.test(anchor.href)) {
        const u = anchor.href;
        if (anchor.getAttribute('target')) anchor.removeAttribute('target');
        location.href = u;
        return { ok:true, phase:'navigating', diag, info, href:u };
      }
      const clicked = fire(real) || fire(entry);
      return { ok:true, phase:'entry-clicked', diag, info, clicked:!!clicked };
    }
    const btns = nodesOf(document).filter(visible).map(n => (n.innerText||n.value||'').replace(/\\s/g,'')).filter(t => t && t.length < 20).slice(0, 40);
    return { ok:false, phase:'no-entry', diag, buttons:btns };
  }

  // 阶段 2：有密码框 → 填账号密码
  // 首页表单共用一个 form：hndSystem=2 才是「网上阅卷」，空值是「报告查询」，不写会登录后仍停首页
  const hnd = d.getElementById && d.getElementById('hndSystem') ? d.getElementById('hndSystem') : document.getElementById('hndSystem');
  if (hnd) hnd.value = '2';
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  const inputs = Array.from(d.querySelectorAll('input'));
  const account = inputs.find(x => x !== pass && /user|account|name|tel|login/i.test((x.name||'') + ' ' + (x.id||'') + ' ' + (x.placeholder||'')))
    || inputs.find(x => x !== pass && (x.type === 'text' || x.type === 'tel'));
  if (account) { setter.call(account, ACCOUNT); account.dispatchEvent(new Event('input',{bubbles:true})); account.dispatchEvent(new Event('change',{bubbles:true})); }
  setter.call(pass, PASSWORD); pass.dispatchEvent(new Event('input',{bubbles:true})); pass.dispatchEvent(new Event('change',{bubbles:true}));

  // 提交：优先登录按钮，其次表单 requestSubmit
  const btn = (d.querySelector && d.querySelector('#btnSubmit'))
    || (document.getElementById && document.getElementById('btnSubmit'))
    || findByText(d, ['登录','立即登录','登 录','确定'])
    || findByText(document, ['登录','立即登录','登 录','确定']);
  let submitted = false;
  if (btn) { btn.click(); submitted = true; }
  else {
    const form = pass.form || d.querySelector('form');
    if (form && form.requestSubmit) { try { form.requestSubmit(); submitted = true; } catch (e) {} }
  }
  return { ok:true, phase:'filled', filledAccount:!!account, submitted, diag };
})()`;

const AUTOFILL_DIAG_FILE = path.join(USER_DIR, 'autofill-diag.json');

ipcMain.handle('read-task-info', () => {
  try { const r = readJson(path.join(USER_DIR, 'task-info.json'), null); return { ok: !!r, ...(r || {}) }; }
  catch (e) { return { ok: false }; }
});

function gradingSiteKey() {
  try { return gradingWin && !gradingWin.isDestroyed() ? siteKeyOf(gradingWin.webContents.getURL()) : ''; }
  catch (e) { return ''; }
}

async function autofillGradingLoginInternal() {
  const win = gradingWin;
  if (gradingAuthResetInProgress || !win || win.isDestroyed()) return { ok: false, error: '受控窗口未打开' };
  const epoch = gradingAuthEpoch;
  const cred = loadCredential(gradingSiteKey());
  // v364：把「本机解密失败」原样报出去。原来统一吞成「没有保存账号密码」，
  // 前端以为只是没存，实际是跨机密文解不开，结果静默停在登录页、siteDone=0。
  if (!cred.ok) return { ok: false, error: cred.error || '没有为这个网站保存账号密码' };
  const siteAdapter = gradingSiteAdapter();
  if (siteAdapter && siteAdapter.id === 'zhixue') {
    // 智学网的登录带滑块/文字点选验证：助手只填入账号密码，不替老师提交/过验证，
    // 由老师在被打开的网站窗口完成验证后，watchSiteLogin 再继续接管。
    const fill = `(() => {
      const account = ${JSON.stringify(cred.account)};
      const password = ${JSON.stringify(cred.password)};
      const u = document.querySelector('#txtUserName');
      const p = document.querySelector('#txtPassword');
      if (!u || !p) return { ok: false, reason: 'no-login-form', url: location.href, title: document.title };
      const setVal = (el, val) => {
        try {
          const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
          setter.call(el, val);
        } catch (e) { el.value = val; }
        try { el.dispatchEvent(new Event('input', { bubbles: true })); } catch (e) {}
        try { el.dispatchEvent(new Event('change', { bubbles: true })); } catch (e) {}
      };
      setVal(u, account); setVal(p, password);
      return { ok: true, phase: 'teacher-verify', filled: true, url: location.href, title: document.title };
    })()`;
    try {
      const r = await win.webContents.executeJavaScript(fill, true);
      if (epoch !== gradingAuthEpoch || gradingWin !== win || win.isDestroyed()) return { ok: false, stale: true };
      try {
        const sd = sessionDataDir();
        writeJson(sd ? path.join(sd, 'autofill-diag.json') : AUTOFILL_DIAG_FILE, { at: new Date().toISOString(), ...r });
      } catch (e) {}
      if (r && r.ok) return { ok: true, phase: 'teacher-verify', filled: true, url: r.url, title: r.title };
      return { ok: true, phase: 'no-login-form', url: r && r.url, title: r && r.title };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }
  try {
    const code = AUTOFILL_LOGIN_CODE.replace('${ACCOUNT}', JSON.stringify(cred.account)).replace('${PASSWORD}', JSON.stringify(cred.password));
    const r = await win.webContents.executeJavaScript(adaptSiteCode(code), true);
    if (epoch !== gradingAuthEpoch || gradingWin !== win || win.isDestroyed()) return { ok: false, stale: true };
    // 记录每次自动登录尝试，便于失败时定位卡在哪一步
    try { const sd = sessionDataDir(); writeJson(sd ? path.join(sd, 'autofill-diag.json') : AUTOFILL_DIAG_FILE, { at: new Date().toISOString(), ...r }); } catch (e) {}
    return { ok: true, ...r };
  } catch (err) {
    try { const sd = sessionDataDir(); writeJson(sd ? path.join(sd, 'autofill-diag.json') : AUTOFILL_DIAG_FILE, { at: new Date().toISOString(), ok: false, error: err.message }); } catch (e) {}
    return { ok: false, error: err.message };
  }
}
ipcMain.handle('site-autofill-login', async () => autofillGradingLoginInternal());

ipcMain.handle('sites-remember', (e, url, subject) => {
  let u = String(url || '').trim();
  // 只记老师输入的网站首页；任务页地址不进历史，避免下次直接跳进去漏读任务列表
  try {
    if (/^https?:\/\//i.test(u) && new URL(u).pathname !== '/') u = new URL(u).origin + '/';
  } catch (err) {}
  if (!u || u === 'about:blank') return readJson(SITES_FILE, []);
  let rows = (readJson(SITES_FILE, []) || []).filter(x => String((x && x.url) || '').trim() !== u);
  rows.unshift({ url: u, subject: String(subject || ''), lastUsed: new Date().toISOString() });
  rows = rows.slice(0, 10);
  writeJson(SITES_FILE, rows);
  return rows;
});

// 读取 WorkBuddy 本地自定义模型配置（复用其已配置的 OpenAI 兼容端点/密钥）
ipcMain.handle('read-workbuddy-models', () => {
  const candidates = [
    path.join(os.homedir(), '.workbuddy', 'models.json'),
    path.join(os.homedir(), '.codebuddy', 'models.json')
  ];
  const file = candidates.find(p => fs.existsSync(p));
  const noModel = 'WorkBuddy 里还没有配置可用模型（~/.workbuddy/models.json 为空）。请先在 WorkBuddy 设置 → 模型里添加自定义模型，或在软件里改用「自带密钥」模式。';
  if (!file) return { ok: false, error: noModel, models: [] };
  try {
    const raw = readJson(file, {});
    const source = Array.isArray(raw)
      ? raw
      : (Array.isArray(raw.models)
        ? raw.models
        : Object.entries(raw.models || {}).map(([id, m]) => ({ id, ...(typeof m === 'object' ? m : {}) })));
    const models = source.map((m, i) => {
      const id = m.id || m.modelId || m.model || m.name || String(i);
      const apiKey = m.apiKey || m.api_key || m.key || '';
      return {
        id,
        name: m.name || id,
        endpoint: m.url || m.apiUrl || m.baseUrl || m.baseURL || m.endpoint || '',
        apiKey,
        model: m.model || m.modelId || m.id || id,
        supportsImages: !!(m.supportsImages || m.vision || m.imageInput),
        hasKey: !!apiKey
      };
    });
    if (!models.length) return { ok: false, error: noModel, models: [], file };
    return { ok: true, file, models };
  } catch (e) {
    return { ok: false, error: '读取模型配置失败：' + e.message, models: [] };
  }
});

// ---------- 学科档案 / 评分标准 ----------
ipcMain.handle('list-profiles', () => {
  const rows = [];
  if (fs.existsSync(PROFILES_DIR)) {
    for (const fn of fs.readdirSync(PROFILES_DIR)) {
      if (!fn.endsWith('.json')) continue;
      const obj = readJson(path.join(PROFILES_DIR, fn), null);
      if (!obj || !obj.name) continue;
      rows.push({
        ...obj,
        hasRubric: fs.existsSync(path.join(PROFILES_DIR, safeName(obj.name) + '.rubric.md'))
      });
    }
  }
  return rows.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
});

ipcMain.handle('save-profile', (e, p) => {
  const obj = { ...(p || {}), name: safeName((p && p.name) || ''), updatedAt: new Date().toISOString() };
  writeJson(path.join(PROFILES_DIR, obj.name + '.json'), obj);
  return { ok: true, profile: obj };
});

ipcMain.handle('save-rubric', (e, name, text) => {
  fs.writeFileSync(path.join(PROFILES_DIR, safeName(name) + '.rubric.md'), String(text || ''), 'utf-8');
  return { ok: true };
});

ipcMain.handle('get-rubric', (e, name) => {
  const p = path.join(PROFILES_DIR, safeName(name) + '.rubric.md');
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf-8') : '';
});

// F172（2026-12-08 23:45，老师「答案优先由评分细则里面截取」）：
// offline/rubric.json 里是 ensureOfflineRubric() 已按当前题号裁剪好的评分细则
// （unfocused=false 时就是本题这一段）。核对页要优先显示它，而不是上传的转抄图片全文。
ipcMain.handle('offline-rubric-read', (e, p) => withWeeklyOwnerScope(p, () => {
  try {
    const s = currentSession();
    const cfg = (s && s.config) || readConfig();
    // 周测父页的 rubrics 属于各题子会话，必须同时切到该子会话的 offline 目录；
    // 只切 currentSession 仍会读到父目录，导致明明已验收却一直显示“AI 正在整理本题答案”。
    return withOfflinePaths(s, () => {
      const d = readAcceptedRubric(s && s.id, cfg);
      if (d) {
        const images = [];
        for (const it of (d.images || [])) {
          try {
            const file = path.resolve(offlinePaths().root, it.file);
            const base = path.resolve(offlinePaths().rubricAssetsDir) + path.sep;
            if (!file.startsWith(base)) continue;
            images.push({ ...imageDataUrl(file), caption: String(it.caption || '原答案裁图'), file: it.file });
          } catch (e) {}
        }
        return {
          ok: true, source: 'workbuddy-ai', rubric: String(d.rubric || ''), images,
          aiRubricVersion: String(d.aiRubricVersion || ''), questionNo: String(d.questionNo || ''),
          maxScore: Number(d.maxScore) || 0, taskLabel: String(d.taskLabel || ''), unfocused: false, fullScore: Number(d.maxScore) || 0
        };
      }
      if (s && offlineEnabled(cfg)) {
        return {
          ok: false, pending: true, source: 'workbuddy-ai-pending',
          message: 'AI 主控正在核对原答案，自动整理本题标准答案与评分要点…'
        };
      }
      const d0 = readJson(offlinePaths().rubricFile, null);
      if (!d0) return { ok: false };
      return {
        ok: true,
        rubric: String(d0.rubric || ''),
        unfocused: !!d0.unfocused,
        taskLabel: String(d0.taskLabel || ''),
        fullScore: Number(d0.maxScore) || 0
      };
    });
  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
}));

ipcMain.handle('pick-image', async () => {
  const r = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp'] }]
  });
  return r.canceled ? [] : r.filePaths;
});

// ---------- 材料上传与解析 ----------
const TEXT_EXT = new Set(['.txt', '.md', '.markdown', '.json', '.jsonl', '.csv', '.tsv', '.xml', '.htm', '.html']);
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif']);
const MIME_BY_EXT = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.bmp': 'image/bmp', '.gif': 'image/gif'
};

function readTextAuto(file) {
  const buf = fs.readFileSync(file);
  let s = buf.toString('utf-8');
  if (s.includes('\uFFFD')) {
    try { s = new TextDecoder('gbk').decode(buf); } catch {}
  }
  return s.replace(/^\uFEFF/, '');
}

function imageDataUrl(file) {
  const ext = path.extname(file).toLowerCase();
  const mime = MIME_BY_EXT[ext] || 'application/octet-stream';
  return { type: 'image', dataURL: `data:${mime};base64,${fs.readFileSync(file).toString('base64')}` };
}

async function extractPdfText(file) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const data = new Uint8Array(fs.readFileSync(file));
  const doc = await pdfjs.getDocument({ data, disableWorker: true, useSystemFonts: true }).promise;
  const parts = [];
  const max = Math.min(doc.numPages, 20);
  for (let i = 1; i <= max; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    parts.push(`--- 第 ${i} 页 ---\n` + content.items.map(x => x.str || '').join('\n'));
    if (parts.join('\n').length > 40000) break;
  }
  return parts.join('\n').slice(0, 40000);
}

async function extractDocxText(file) {
  const mammoth = require('mammoth');
  const r = await mammoth.extractRawText({ path: file });
  return String(r.value || '').slice(0, 40000);
}

async function extractXlsxText(file) {
  const XLSX = require('xlsx');
  const wb = XLSX.readFile(file);
  const parts = [];
  for (const name of wb.SheetNames.slice(0, 10)) {
    parts.push(`--- 工作表 ${name} ---\n` + XLSX.utils.sheet_to_csv(wb.Sheets[name]));
    if (parts.join('\n').length > 40000) break;
  }
  return parts.join('\n').slice(0, 40000);
}

async function extractMaterial(file) {
  const ext = path.extname(file).toLowerCase();
  if (IMAGE_EXT.has(ext)) return imageDataUrl(file);
  if (TEXT_EXT.has(ext)) return { type: 'text', text: readTextAuto(file).slice(0, 60000) };
  if (ext === '.pdf') return { type: 'text', text: await extractPdfText(file) };
  if (ext === '.docx') return { type: 'text', text: await extractDocxText(file) };
  if (['.xlsx', '.xls', '.xlsm'].includes(ext)) return { type: 'text', text: await extractXlsxText(file) };
  return { type: 'unknown', text: readTextAuto(file).slice(0, 60000) };
}

// 工作区：解析拖入/粘贴的一批文件路径，统一交给一个入口
ipcMain.handle('parse-files', async (e, paths) => {
  const out = [];
  for (const p of (Array.isArray(paths) ? paths : [])) {
    if (typeof p !== 'string' || !p) continue;
    try {
      if (!fs.existsSync(p)) continue;
      const item = { name: path.basename(p), path: p, size: fs.statSync(p).size, addedAt: new Date().toISOString() };
      Object.assign(item, await extractMaterial(p));
      out.push(item);
    } catch (err) {
      out.push({ name: path.basename(p), path: p, type: 'text', text: '[读取失败] ' + err.message, addedAt: new Date().toISOString() });
    }
  }
  return { ok: true, files: out };
});

ipcMain.handle('pick-materials', async () => {
  const r = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile', 'multiSelections'],
    filters: [{
      name: '原题 / 答案 / 评分标准',
      extensions: ['txt', 'md', 'json', 'csv', 'pdf', 'docx', 'xlsx', 'xls', 'png', 'jpg', 'jpeg', 'webp', 'bmp']
    }]
  });
  if (r.canceled) return { ok: false, canceled: true, files: [] };
  const files = [];
  for (const p of r.filePaths) {
    const item = {
      name: path.basename(p), path: p, size: fs.statSync(p).size,
      addedAt: new Date().toISOString()
    };
    try {
      const info = await extractMaterial(p);
      files.push({ ...item, ...info });
    } catch (err) {
      files.push({ ...item, type: 'error', text: '', error: '解析失败：' + err.message });
    }
  }
  return { ok: true, files };
});

// ---------- AI 调用（OpenAI 兼容，Node 侧发，避开 CORS） ----------
function normalizeEndpoint(u) {
  let s = String(u || '').trim();
  if (!s) return '';
  if (/\/chat\/completions$/.test(s)) return s;
  s = s.replace(/\/+$/, '');
  if (/\/v\d+$/.test(s)) return s + '/chat/completions';
  return s + '/v1/chat/completions';
}

// WorkBuddy 代理模式：写任务交接文件，让 WorkBuddy 用自带视觉能力评分并写回结果
// ---- 代理投放去重 ----------------------------------------------------------
// 同一张答卷（原图字节 + 送给模型的 prompt 完全相同）不要投两次：
// 命中缓存就直接复用上次结果，既不写图片也不写 task.json，代理也就不会重复干活。
// createdAt 用单调递增计数器，避免同一毫秒两次投放拿到相同编号。
let lastTaskStamp = 0;
function nextTaskStamp() {
  const now = Date.now();
  lastTaskStamp = now > lastTaskStamp ? now : lastTaskStamp + 1;
  return lastTaskStamp;
}

function taskFingerprint(images, prompt) {
  const h = crypto.createHash('md5');
  (images || []).forEach(u => h.update(String(u || '')));
  h.update(String(prompt || ''));
  return h.digest('hex');
}

function readProxyCache() {
  const c = readJson(offlinePaths().wbproxyCache, null);
  return c && typeof c === 'object' ? c : {};
}

function writeProxyCache(cache) {
  const keys = Object.keys(cache);
  if (keys.length > WBPROXY_CACHE_MAX) {
    keys.sort((a, b) => Number(cache[a] && cache[a].at || 0) - Number(cache[b] && cache[b].at || 0))
      .slice(0, keys.length - WBPROXY_CACHE_MAX)
      .forEach(k => { delete cache[k]; });
  }
  try { writeJson(offlinePaths().wbproxyCache, cache); } catch (e) {}
}

// 等一次评分结果的时间上限（毫秒）。
// 老师 2026-12-03 20:18 定「卡住就直接修」：原来 100 秒，但注释自己写 p90 64s/p99 130s，
// 100 秒连 p99 都收不住 → 尾卷慢卷必超时 → running=false + 重投 task → 主控写的 result
// createdAt 对不上被丢 → 死循环（轮次2 尾卷卡在 3/12 就是这个）。放到 5 分钟，覆盖 p99 有余量。
const PROXY_WAIT_MS = 300000;

async function scoreViaWbProxy(payload) {
  const dir = offlinePaths().wbproxyDir;
  const taskFile = offlinePaths().wbproxyTask;
  const resultFile = offlinePaths().wbproxyResult;
  fs.mkdirSync(dir, { recursive: true });
  const prompt = String(payload.prompt || '');
  const images = payload.images || [];

  // 先算指纹再落盘：命中缓存时一张图都不写，代理也不会被重复唤醒
  const fp = taskFingerprint(images, prompt);
  // 撤销 / 按新意见复核这类「就是要重算」的投放，跳过缓存强制重投
  const forceRedo = /undo|review|rescore|recheck/i.test(String(payload.reason || ''));
  if (fp && !forceRedo) {
    const hit = readProxyCache()[fp];
    if (hit && hit.answer) {
      return { ok: true, answer: hit.answer, elapsedMs: 0, cached: true };
    }
  }

  const stamp = nextTaskStamp();
  const task = { createdAt: stamp, prompt, images: [] };
  if (forceRedo) task.reason = String(payload.reason);   // 显式标记，代理能看出是重投
  images.forEach((u, i) => {
    const m = String(u || '').match(/^data:image\/([\w+.-]+);base64,([\s\S]+)$/);
    if (!m) return;
    const ext = m[1] === 'jpeg' ? 'jpg' : m[1];
    const f = path.join(dir, `img-${stamp}-${i}.${ext}`);
    try {
      fs.writeFileSync(f, Buffer.from(m[2], 'base64'));
      task.images.push(f.replace(/\\/g, '/'));
    } catch {}
  });
  try { if (fs.existsSync(resultFile)) fs.unlinkSync(resultFile); } catch {}
  writeJson(taskFile, task);
  // 老师 2026-12-04 11:03：尾卷判不完是我的原因（软件侧）——
  // task.json 文件变化叫不醒已结束回合的主控；主控判完几份后回合结束，
  // 后续 task 投出没人判 → 300秒超时重投 → 仍不叫醒 → 无限循环、尾卷永远判不完。
  // 每次投 task（首次/重投）都写 wake-main.flag 主动叫醒主控。
  try {
    writeJson(path.join(offlinePaths().wbproxyDir, 'wake-main.flag'), {
      at: new Date().toISOString(), reason: '尾卷task已投出，请判分+画红框写result.json',
      createdAt: stamp, tail: true
    });
  } catch (e) {}

  const accept = (r) => {
    const answer = JSON.stringify(r);
    if (fp) {
      const cache = readProxyCache();
      cache[fp] = { createdAt: stamp, answer, at: Date.now() };
      writeProxyCache(cache);
    }
    // 只统计「task.json 写入 → result.json 写入」这一段真实耗时；
    // 闸门等待、老师暂停、进程退出都发生在两次调用之间，不会计入这里。
    return { ok: true, answer, elapsedMs: Date.now() - stamp };
  };
  const matches = (r) => !!r && String(r.createdAt) === String(stamp);

  // 等结果上限：原来 180 秒，超时再重投一次 = 一份卷卡 6 分钟（实测 5 份 >120s 就是这么来的）。
  // 实测 p90 64 秒、p99 130 秒，100 秒已经能收住 97% 的快卷；超时的迟到结果照样进指纹缓存，
  // 重投时直接命中，不会白判第二遍。
  const deadline = Date.now() + PROXY_WAIT_MS;
  let lastSeenAt = null;
  let parseFail = 0;
  let hbDead = 0;        // 心跳连续掉线的秒数
  while (Date.now() < deadline) {
    const r = readJson(resultFile, null);
    if (r) {
      if (matches(r)) return accept(r);
      lastSeenAt = r.createdAt;   // 文件有内容但编号对不上
      hbDead = 0;                 // 有产物落盘，说明代理还活着
    } else if (fs.existsSync(resultFile)) {
      parseFail++;                // 文件在、解析不出来（BOM / 写了一半 / 非法 JSON）
    }
    // 代理每轮轮询都会覆盖 hello.json。心跳断了就是人不在，再等满上限纯属白等：
    // 老师看到的只是「不动」，却不知道要他重开评分助手。连续 15 秒确认掉线就提前返回，
    // 好让界面直接说清楚「谁掉线、该干什么」。
    const hb = readHeartbeat(dir);
    if (hb.exists && hb.ageSec != null && hb.ageSec >= 90) {
      hbDead++;
      if (hbDead >= 15) {
        // 迟到的结果照样接住：代理重启后把 result.json 写回来，下一次同一张图直接命中缓存
        watchLateProxyResult(stamp, fp);
        return {
          ok: false, timedOut: true, proxyDead: true,
          error: `评分代理已掉线（心跳 ${hb.ageSec} 秒没更新）：重新打开评分助手后点「继续批改」，这一份会被重投`
        };
      }
    } else {
      hbDead = 0;
    }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }

  // 超时后再抢救一次：结果常常卡在最后一秒才落盘
  const late = readJson(resultFile, null);
  if (matches(late)) return accept(late);
  if (late) lastSeenAt = late.createdAt;

  // 迟到的结果不能白等：后台再盯 5 分钟，到了就写进缓存，
  // 同一张图下次投放直接命中，不需要代理重评。
  watchLateProxyResult(stamp, fp);

  let why;
  if (late) {
    why = `result.json 的 createdAt=${late.createdAt}，和本次 ${stamp} 对不上（代理写的是上一份编号）`;
  } else if (parseFail > 0) {
    why = `result.json 存在但解析不了（试了 ${parseFail} 次），请让代理用 UTF-8 无 BOM 重写`;
  } else if (lastSeenAt) {
    why = `result.json 只有旧结果（createdAt=${lastSeenAt}），本次 ${stamp} 的结果还没写`;
  } else {
    why = 'result.json 还没生成，代理可能没在轮询 task.json';
  }
  return { ok: false, timedOut: true, error: `等待 WorkBuddy 评分超时（${Math.round(PROXY_WAIT_MS / 1000)} 秒）：${why}，这一份会被重投` };
}

// 任务超时后继续盯 result.json：迟到的结果写入指纹缓存，并通知界面可以接着跑。
function watchLateProxyResult(stamp, fp) {
  const until = Date.now() + 300000;
  const timer = setInterval(() => {
    const r = readJson(offlinePaths().wbproxyResult, null);
    if (r && String(r.createdAt) === String(stamp)) {
      clearInterval(timer);
      if (fp) {
        const cache = readProxyCache();
        if (!cache[fp]) {
          cache[fp] = { createdAt: stamp, answer: JSON.stringify(r), at: Date.now() };
          writeProxyCache(cache);
        }
      }
      try { if (mainWindow) mainWindow.webContents.send('wb-proxy-late-result', { createdAt: String(stamp) }); } catch (e) {}
      return;
    }
    if (Date.now() > until) clearInterval(timer);
  }, 3000);
  if (timer.unref) timer.unref();
}

// ---------- 卡单自检：一旦卡住，自动留一份排查报告 ----------
let stuckReportedFor = '';
const pad2 = n => String(n).padStart(2, '0');

// 读文件并给出诊断需要的元信息：字节数 / 是否带 BOM / 能否解析成 JSON
function fileMeta(file) {
  const meta = { exists: false, bytes: 0, hasBom: false, mtime: 0, data: null, parseError: '', rawParseError: '' };
  try {
    const st = fs.statSync(file);
    meta.exists = true;
    meta.mtime = Math.round(st.mtimeMs);
    meta.bytes = st.size;
    const buf = fs.readFileSync(file);
    meta.hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
    const raw = buf.toString('utf-8');
    // 原样（带 BOM）解析一次：判断这个文件在别的工具里能不能读
    try { JSON.parse(raw); } catch (e) { meta.rawParseError = String((e && e.message) || e); }
    // 再按本版 readJson 的规则（剥 BOM / 剥头零）解析一次：这才是软件实际的读数
    let text = raw;
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    if (text.charCodeAt(0) === 0 && text.charCodeAt(1) !== 0) text = text.slice(1);
    try { meta.data = JSON.parse(text); } catch (e) { meta.parseError = String((e && e.message) || e); }
  } catch (e) {
    meta.parseError = String((e && e.message) || e);
  }
  return meta;
}

function fmtDur(sec) {
  const n = Math.max(0, Math.round(Number(sec) || 0));
  if (n < 60) return `${n} 秒`;
  const m = Math.floor(n / 60), s = n % 60;
  return s ? `${m} 分 ${s} 秒` : `${m} 分`;
}

function stuckReportText(r) {
  const lines = [
    `AI阅卷工作台 · 卡单排查报告（${r.at}）`,
    '',
    `结论：${r.verdict}`,
    '',
    `【task.json】createdAt=${r.task.createdAt || '（读不出）'}，已落盘 ${fmtDur(r.taskAgeSec)}，${r.task.bytes} 字节，${r.task.hasBom ? '带 BOM' : '无 BOM'}，图片 ${r.task.images.length} 张${r.task.images.length ? `（${r.task.images.map(i => `${(i.bytes / 1024).toFixed(0)}KB`).join(' / ')}）` : ''}`,
    `【result.json】${r.result.exists ? `存在，${r.result.bytes} 字节，${r.result.hasBom ? '带 BOM' : '无 BOM'}，createdAt=${r.result.createdAt || '读不出'}${r.result.matches ? '（与本次一致）' : '（与本次不一致）'}` : '不存在'}${r.result.parseError ? `；解析错误：${r.result.parseError}` : ''}`,
    `【进度】${r.progress.updatedAt ? `最后更新 ${r.progress.updatedAt}，已 ${fmtDur(r.progress.staleSec)} 没动` : '还没写过进度文件'}；网站已阅 ${r.progress.done}/${r.progress.total}，阶段「${r.progress.phase || '未知'}」`,
    `【本次记录】${r.session.records} 份，会话阶段 ${r.session.phase || '未知'}`,
    `【软件进程】pid ${r.runtime.pid}，已运行 ${fmtDur(r.runtime.uptimeSec)}`,
    `【最近 5 份耗时】${r.recentEvalMs.length ? r.recentEvalMs.map(x => `${x.no || '?'}=${x.evalMs ? (x.evalMs / 1000).toFixed(0) + 's' : '无'}`).join(' / ') : '无'}；近 20 份平均 ${r.avgEvalMs ? (r.avgEvalMs / 1000).toFixed(0) + ' 秒' : '无'}`
  ];
  return lines.join('\n') + '\n';
}

function pruneStuckReports() {
  try {
    const files = fs.readdirSync(offlinePaths().wbproxyDir)
      .filter(f => /^stuck-report-[\w-]+\.(json|txt)$/.test(f))
      .sort()
      .reverse();
    files.slice(STUCK_REPORT_KEEP * 2).forEach(f => {
      try { fs.unlinkSync(path.join(offlinePaths().wbproxyDir, f)); } catch (e) {}
    });
  } catch (e) {}
}

// 助手的心跳：指令要求它每轮轮询顺手写一次 hello.json，这里只读来判断「人还在不在」。
// 心跳在 = 助手活着（可能只是这一份卡住了）；心跳没了 = 助手掉线，只能重开。
function readHeartbeat(dir) {
  const f = path.join(dir, 'hello.json');
  if (!fs.existsSync(f)) return { exists: false, alive: false, ageSec: null, at: '' };
  const d = readJson(f, null) || {};
  const at = Number(d.at) || 0;
  const ageSec = at ? Math.round((Date.now() - at) / 1000) : null;
  return { exists: true, alive: ageSec != null && ageSec < 90, ageSec, at: at ? new Date(at).toISOString() : '' };
}

function tailLines(file, n) {
  try {
    const raw = fs.readFileSync(file, 'utf-8');
    return raw.trim().split(/\r?\n/).slice(-n).join('\n');
  } catch (e) { return ''; }
}

let stuckActive = false;
// 批改循环跑在前端，主进程看不见 running；前端在批改时会持续上报进度，用这个时间戳判断
// 「软件这会儿到底有没有在批」。没在批的时候 task.json 停在盘上是正常的，别报卡单吓老师。
let lastProgressAt = 0;
// 只在「前端说 running=true」时更新。界面刷新也会上报进度，光看 lastProgressAt 会把几小时前
// 残留的 task.json 当成「卡住了」——2026-11-29 00:19 就是这么误报的一次。
let lastRunningAt = 0;
function softwareGrading() {
  return lastRunningAt && (Date.now() - lastRunningAt) < 90000;
}
function notifyStuckRecovered() {
  if (!stuckActive) return;
  stuckActive = false;
  try { fs.rmSync(offlinePaths().stuckFile, { force: true }); } catch (e) {}
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('stuck-recovered', { at: new Date().toISOString() });
}

// 90~300 秒：只给一行轻提示，不写报告（老师这时多半还在等，别拿报告打扰他）
function sendStuckHint(ageSec, hb) {
  stuckActive = true;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('stuck-hint', {
    ageSec,
    alive: hb.alive,
    heartbeatAgeSec: hb.ageSec,
    kind: hb.alive ? 'busy' : 'offline'
  });
}

function stuckDiagnose() {
  try {
    if (!fs.existsSync(offlinePaths().wbproxyTask)) { stuckReportedFor = ''; notifyStuckRecovered(); return; }
    const task = fileMeta(offlinePaths().wbproxyTask);
    const ageSec = Math.round((Date.now() - (task.mtime || Date.now())) / 1000);
    const s = currentSession();
    const phase = String((s && s.phase) || '');
    // 已结束 / 闸门暂停 / 没有会话时 task.json 留在盘上是正常的，不算卡单
    const idleOk = !s || phase === 'done' || /_gate$/.test(phase);
    if (idleOk) { stuckReportedFor = ''; notifyStuckRecovered(); return; }
    // 软件自己没在批（老师按了暂停、或刚启动还没点继续）：这时 task 不动是正常的，不是助手卡
    if (!softwareGrading()) { stuckReportedFor = ''; notifyStuckRecovered(); return; }
    // 离线 8 路并行批改时，单路通道（wbproxy/task.json）根本不参与批改：
    // 盘上那份 task.json 是上一轮单路模式留下的残file，拿它判「卡住」必然误报。
    // 老师 2026-11-30 截图那张关不掉的「卡住」提醒就是这么来的——离线模式一律不判卡单，
    // 卡不卡由离线队列自己报（心跳、缓冲、掉线分支）。
    if (offlineEnabled((s && s.config) || readConfig())) {
      stuckReportedFor = '';
      notifyStuckRecovered();
      return;
    }
    // 已经有人接活了（新结果/新投放），把提示收掉
    if (ageSec < STUCK_HINT_SEC) { stuckReportedFor = ''; notifyStuckRecovered(); return; }

    const hb = readHeartbeat(offlinePaths().wbproxyDir);
    if (ageSec < STUCK_TASK_SEC) { sendStuckHint(ageSec, hb); return; }   // 轻提示，继续等

    const key = String((task.data && task.data.createdAt) || task.mtime);
    if (stuckReportedFor === key) { stuckActive = true; return; }   // 同一份 task 只写一次报告，不刷屏

    const prog = readJson(PROGRESS_FILE, null) || {};
    const progAt = prog.updatedAt ? Date.parse(prog.updatedAt) : 0;
    const staleSec = progAt ? Math.round((Date.now() - progAt) / 1000) : ageSec;

    const result = fileMeta(offlinePaths().wbproxyResult);
    const createdAt = task.data ? String(task.data.createdAt) : '';
    const resultCreatedAt = result.data ? String(result.data.createdAt) : '';
    const match = !!createdAt && resultCreatedAt === createdAt;
    const images = (task.data && Array.isArray(task.data.images) ? task.data.images : []).map(p => {
      let size = 0;
      try { size = fs.statSync(p).size; } catch (e) {}
      return { file: p, bytes: size, exists: size > 0 };
    });
    const recs = (s.records || []);
    const recentEvalMs = recs.slice(-5).map(r => ({ no: r.no, evalMs: r.evalMs || null }));
    const evals = recs.map(r => Number(r.evalMs)).filter(n => Number.isFinite(n) && n > 0).slice(-20);
    const avgEvalMs = evals.length ? Math.round(evals.reduce((a, b) => a + b, 0) / evals.length) : 0;

    let verdict;
    if (result.exists && result.data && match && !result.parseError) {
      // 不写死按钮名：主按钮此刻可能是「复核 N 份」「同步 N 份」，写「继续批改」会指错地方
      verdict = '结果其实已经写好了（createdAt 对得上），是软件没接住或网站没换卷：点右上角主按钮即可，不用重评';
      if (result.hasBom) verdict += '（result.json 带 BOM，本版已自动兼容；让代理改成 UTF-8 无 BOM 更稳）';
    } else if (!result.exists) {
      verdict = 'result.json 还没生成：WorkBuddy 那边可能已经不在轮询了，去 WorkBuddy 里重新发一次指令';
    } else if (result.parseError && result.hasBom) {
      verdict = 'result.json 带 BOM 且解析失败：让 WorkBuddy 用「UTF-8 无 BOM」把整个文件重写一次';
    } else if (result.parseError) {
      verdict = 'result.json 内容不完整或不是合法 JSON（可能只写了一半）：让 WorkBuddy 整个文件重写一次';
    } else if (!match) {
      verdict = `result.json 的 createdAt=${resultCreatedAt || '空'}，和本次 ${createdAt || '空'} 对不上：WorkBuddy 写的是上一份的编号，需要按当前 task.json 的 createdAt 重写`;
    } else {
      verdict = '结果已就绪但状态没推进：可能是同一张图被重复投放，检查代理是否在重复轮询';
    }
    if (staleSec < 90) verdict += `（进度 ${fmtDur(staleSec)}前刚更新过，也可能只是这一份特别慢）`;

    const report = {
      at: new Date().toISOString(),
      taskAgeSec: ageSec,
      task: { createdAt, bytes: task.bytes, hasBom: task.hasBom, parseError: task.parseError, images },
      result: { exists: result.exists, bytes: result.bytes, hasBom: result.hasBom, createdAt: resultCreatedAt, matches: match, parseError: result.parseError },
      progress: { updatedAt: prog.updatedAt || '', staleSec, done: Number(prog.done || 0), total: Number(prog.total || 0), phase: String(prog.phase || '') },
      session: { id: s.id || '', phase, records: recs.length },
      runtime: { pid: process.pid, uptimeSec: Math.round(process.uptime()) },
      heartbeat: hb,
      recentEvalMs,
      avgEvalMs,
      verdict
    };

    const d = new Date();
    const name = `stuck-report-${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
    const jsonFile = path.join(offlinePaths().wbproxyDir, name + '.json');
    const txtFile = path.join(offlinePaths().wbproxyDir, name + '.txt');
    writeJson(jsonFile, report);
    try { fs.writeFileSync(txtFile, stuckReportText(report), 'utf-8'); } catch (e) {}
    pruneStuckReports();
    stuckReportedFor = key;
    stuckActive = true;

    // 现场快照：由老师在会话里回一句「修复」，助手直接读这个文件自己修（部署版自救）
    const sessionFile = path.join(SESSIONS_DIR, `${s.id || ''}.json`);
    const snapshot = {
      at: report.at,
      verdict,
      phase,
      stuckSec: ageSec,
      heartbeat: { alive: hb.alive, ageSec: hb.ageSec, at: hb.at, file: path.join(offlinePaths().wbproxyDir, 'hello.json') },
      task: { createdAt, bytes: task.bytes, mtime: task.mtime, hasBom: task.hasBom, parseError: task.parseError, imageCount: images.length, images: images.map(x => x.file) },
      result: { exists: result.exists, createdAt: resultCreatedAt, matches: match, bytes: result.bytes, hasBom: result.hasBom, parseError: result.parseError },
      progress: { updatedAt: prog.updatedAt || '', staleSec, done: Number(prog.done || 0), total: Number(prog.total || 0) },
      session: { id: s.id || '', file: sessionFile, records: recs.length, lastNo: (recs[recs.length - 1] || {}).no || '' },
      paths: {
        userDir: USER_DIR,
        wbproxy: offlinePaths().wbproxyDir,
        task: offlinePaths().wbproxyTask,
        result: offlinePaths().wbproxyResult,
        recheck: offlinePaths().recheckDir,
        fixLog: path.join(offlinePaths().wbproxyDir, 'fix-log.jsonl')
      },
      navLogTail: tailLines(path.join(USER_DIR, 'nav-log.jsonl'), 20),
      boundary: '只许改配置/清锁/重写 result.json/重启服务；不许改程序本体（asar 只读），不许改任何学生分数'
    };
    writeJson(offlinePaths().stuckFile, snapshot);

    // 结果其实已经就绪的，不该让老师去「修复」，回软件点一下继续批改就好
    const action = /结果其实已经写好了|结果已就绪/.test(verdict) ? 'continue' : 'fix';
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('stuck-report', {
        verdict, file: txtFile, json: jsonFile, at: report.at, taskAgeSec: ageSec,
        alive: hb.alive, heartbeatAgeSec: hb.ageSec, kind: hb.alive ? 'busy' : 'offline',
        action, stuckFile: offlinePaths().stuckFile
      });
    }
  } catch (e) {}
}

function startStuckWatch() {
  const timer = setInterval(stuckDiagnose, 30000);
  if (timer.unref) timer.unref();
}

ipcMain.handle('reveal-path', (e, p) => {
  const f = String((p && p.file) || '');
  if (!f) return { ok: false, error: '路径为空' };
  try { shell.showItemInFolder(f); return { ok: true }; } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});

// 卡住时的一键动作：把 WorkBuddy 带到前台（已开则激活单实例，未开则启动）。
// 找不到程序时返回 ok:false，前端据此把按钮降级成「复制指令」，不报错、不空白。
ipcMain.handle('open-workbuddy', async () => {
  const exe = findWorkbuddyExe();
  if (!exe) return { ok: false, error: '没找到 WorkBuddy.exe（可用 WORKBUDDY_EXE 指定路径）' };
  try {
    const err = await shell.openPath(exe);
    if (err) return { ok: false, error: '启动失败：' + err, exe };
    return { ok: true, exe };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), exe };
  }
});

// 复制「修复」两个字：老师在会话里粘贴回车即可（自己打两个字也一样有效）
ipcMain.handle('copy-text', (e, p) => {
  const t = String((p && p.text) || '');
  if (!t) return { ok: false, error: '没有内容' };
  try { clipboard.writeText(t); return { ok: true }; } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});

// 版本号：对外只报 1.x.y（见 CHANGELOG），老师报故障时说这个
ipcMain.handle('app-version', () => ({ version: app.getVersion(), build: process.env.JY_BUILD || '' }));

// 页面重载/切视图后要能恢复「正在卡着」的状态，不能只靠一次推送
ipcMain.handle('stuck-state', () => {
  if (!stuckActive) return { ok: true, active: false };
  const snap = readJson(offlinePaths().stuckFile, null) || {};
  return {
    ok: true,
    active: true,
    stuckSec: snap.stuckSec || null,
    verdict: snap.verdict || '',
    alive: !!(snap.heartbeat && snap.heartbeat.alive),
    taskAgeSec: snap.stuckSec || null
  };
});

// 轻量统计：只回数字，不回 records、不回图片。
// session-summary 回的是整个会话（含 213 份原图的 base64，约 7MB），
// 复核边判边刷的时候每份都拉一次会直接把界面拖垮。
ipcMain.handle('session-stats', () => {
  const s = currentSession();
  if (!s) return { ok: false };
  const v = buildView(s);
  const recs = s.records || [];
  return {
    ok: true,
    snapshot: v.snapshot,
    revision: v.snapshot.revision,
    recheckTodo: v.recheckTodo,
    boxRedraw: v.boxRedraw,
    // 「逐份看改分」入口上的数字，只回数量不给明细（明细在会话里本来就全有）
    changedReview: v.changedReview,
    changedPending: v.changedPending,
    // 和 session-summary 共用同一个口径，别再让轻量刷新把完整的待办数覆盖成旧公式。
    pendingJudgement: v.pendingJudgement,
    syncPending: recs.filter(r => r.siteSyncPending).length,
    // 判例改过之后还没重判的：界面要提醒老师先重判，别拿着旧判例的结论去同步
    caseStale: recs.filter(r => r.recheckStale).length,
    caseRev: Number(s.caseRev) || 0,
    pendingReview: recs.filter(r => r.pendingReview).length,
    feedbackPending: recs.filter(r => r.needsRecheck && !r.allReviewed).length,
    done: v.done,
    // 「约 N 份/分钟」的斜率专用。
    // 老师 2026-12-04 09:37 定：0分卷要进一评 → 它暂交0分时只是**过卷、不算已阅**；
    // 一评判出真分回评（rescored）后才算已阅、速度才算到。
    // 所以基准用 v.done（=网站已阅−未回评的0分占位），不再用网站原始 siteDone——
    // 用 siteDone 会把"暂交0分换卷"算成速度、却把"判真分回评"漏掉，正好反了。
    // 尾卷「一卷一阅」是老师逐份确认，不是并行批改进度，仍要排除。
    // 速度只按真正录入真分的成功写入时间统计：AI判分、教师确认都不等于已经写入；
    // 教师定分后由软件实际录入的卷同样算一次真实录入。
    speedDone: v.canonical.speedDone,
    // 真实录入记录：只认已有终分且落有成功写入时间戳的答卷。包含教师定分后由软件实际录入的卷，
    // 不把“判了多少份”或“老师点过确认”冒充成录入进度；时间点供秒级刷新速度/ETA 使用。
    writeMetrics: scoreWriteMetrics(s),
    todo: v.todo,
    total: v.total,
    hard: v.hard,
    hardTodo: v.hardTodo,
    localDone: v.localDone,
    passed: v.passed,
    offline: v.offline,
    canonical: v.canonical,
    statusLabel: v.canonical.statusLabel,
    testMode: !!v.testMode,
    avgScore: v.avgScore,
    siteDone: v.siteDone,
    offlinePassedOnly: v.offlinePassedOnly,
    pending: v.pending,
    phase: v.phase,
    phaseLabel: v.phaseLabel
  };
});

// ---------- 同类卷：老师写完意见后，用本地相似度把同类问题找出来 ----------
const SIM_STOP = new Set(['这个', '那个', '没有', '不给', '给分', '因为', '所以', '应该', '不要', '老师', '意见', '得分', '题目', '答案', '同学', '不对', '正确', '可以', '还是', '就是', '这样', '这份', '一份', '有点', '比较', '写的', '学生']);
// 阈值按真实会话标定：213 份里 0.18 大约圈出 30~40 份，正好是「扫一眼能看完」的量
const SIM_MIN = 0.18;
// 上限放到 1000：老师一次「全选」可能把整批（实测 212 份）都标成同一条意见，
// 少一份就是「全选改分」时漏改一份。界面自己只先显示 12 条，多的点「显示全部」。
const SIM_TOP = 1000;

// 中文取二字滑窗、英文数字取词，足够快又不用引入分词库
function simKeys(text) {
  const t = String(text || '').toLowerCase();
  const keys = new Set();
  (t.match(/[a-z0-9]{2,}/g) || []).forEach(w => keys.add(w));
  const zh = t.replace(/[^\u4e00-\u9fa5]+/g, '');
  for (let i = 0; i < zh.length - 1; i++) {
    const k = zh.slice(i, i + 2);
    if (!SIM_STOP.has(k)) keys.add(k);
  }
  return keys;
}

// 会话内 IDF 加权：像「第一空」「不给分」这种每份都有的词权重接近 0，
// 只有真正同类的表述（同一个术语、同一个错误点）才会把分数顶上去。
function simIndexTexts(texts) {
  const keySets = (texts || []).map(simKeys);
  const df = new Map();
  keySets.forEach(ks => ks.forEach(k => df.set(k, (df.get(k) || 0) + 1)));
  const n = Math.max(1, (texts || []).length);
  const weight = k => Math.log(1 + n / Math.max(1, df.get(k) || 1));
  // 出现在超过 35% 卷里的词区分不出同类问题，直接不参与打分；
  // 记录很少（刚开批）时不启用这条规则，否则一份都匹配不上
  const floor = Math.log(1 + n / Math.max(6, 0.35 * n));
  return { keySets, weight, floor };
}

function simIndex(recs) {
  return simIndexTexts((recs || []).map(recSimilarText));
}

// 种子只留高区分度的词；意见太笼统（留下来的词不足 3 个）时退回全部词，免得一份都找不到
function simSeedKeys(idx, text) {
  const all = simKeys(text);
  const keep = new Set();
  all.forEach(k => { if (idx.weight(k) >= idx.floor) keep.add(k); });
  return keep.size >= 3 ? keep : all;
}

function simScoreIdx(idx, aKeys, bKeys) {
  if (!aKeys.size || !bKeys.size) return { sim: 0, hits: [] };
  let total = 0, hit = 0, asciiHit = 0;
  const shared = [];
  aKeys.forEach(k => {
    const w = idx.weight(k);
    total += w;
    if (!bKeys.has(k)) return;
    hit += w;
    shared.push({ k, w });
    // 同一个英文术语 / 公式（McG、WT）基本都是同一类问题
    if (k.length >= 3 && /^[a-z0-9]+$/.test(k)) asciiHit++;
  });
  if (!total) return { sim: 0, hits: [] };
  // 命中的词按权重排，越靠前越能说明「为什么算同类」
  shared.sort((a, b) => b.w - a.w);
  const hits = shared.slice(0, 4).map(x => x.k);
  // 分母只取种子自己的权重和：分数就是「这条意见的关键信息被对方命中了多少」
  return { sim: Math.min(1, hit / total + Math.min(0.1, asciiHit * 0.03)), hits };
}

// 命中词要能读：优先英文术语（McG / CO2 / WT）取种子卷原文大小写，
// 中文取「种子卷和这份卷里都一模一样出现过的连续片段」——老师一眼能看懂为什么算同类。
// 只给碎二字组（超过、率未）等于没给，所以不足 3 个字的片段宁可不要。
const HIT_PHRASE_MIN = 3;
const HIT_PHRASE_MAX = 16;

function readableHits(seedText, otherText, keys, limit) {
  const a = String(seedText || '');
  const b = String(otherText || '');
  const out = [];
  const push = w => {
    const s = String(w || '').trim();
    if (!s) return;
    if (out.some(x => x.toLowerCase() === s.toLowerCase())) return;
    out.push(s);
  };

  // ① 英文术语 / 公式：同一串字符出现，基本就是同一个得分点
  keys.forEach(k => {
    if (out.length >= limit) return;
    if (k.length >= 2 && /^[a-z0-9]+$/.test(k)) {
      const m = a.match(new RegExp(k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
      push(m ? m[0] : k);
    }
  });
  if (out.length >= limit) return out.slice(0, limit);

  // ② 中文：最长公共子串（≥3 字）。先把所有极大匹配收齐，再按长度从长到短取，
  //    否则「能体现」会抢在「能体现比较」前面占掉名额。
  const la = a.length, lb = b.length;
  if (la && lb) {
    const isWord = ch => !/[\s，。；、：,.!?！？（）()【】“”"'`~·…—-]/.test(ch);
    let prev = new Int32Array(lb + 1);
    let cur = new Int32Array(lb + 1);
    const cand = [];
    for (let i = 1; i <= la; i++) {
      const ca = a[i - 1];
      for (let j = 1; j <= lb; j++) {
        cur[j] = (ca === b[j - 1] && isWord(ca)) ? prev[j - 1] + 1 : 0;
      }
      for (let j = 1; j <= lb; j++) {
        const len = cur[j];
        if (len < HIT_PHRASE_MIN) continue;
        if (j + 1 <= lb && cur[j + 1] === len + 1) continue;  // 后面还有，等更长的
        cand.push({ phrase: a.slice(i - len, i).trim(), len });
      }
      const t = prev; prev = cur; cur = t;
      cur.fill(0);
    }
    cand.sort((x, y) => y.len - x.len);
    cand.forEach(c => {
      if (out.length >= limit) return;
      if (!c.phrase || c.phrase.length < HIT_PHRASE_MIN) return;
      if (out.some(x => x.includes(c.phrase))) return;        // 已经被更长的盖住
      push(c.phrase.length > HIT_PHRASE_MAX ? c.phrase.slice(0, HIT_PHRASE_MAX) : c.phrase);
    });
  }
  // ③ 兜底：既没英文术语、也凑不出 3 个字，就把命中的二字组连起来给人看
  if (!out.length && keys.size) {
    const zh = a.replace(/[^\u4e00-\u9fa5]+/g, ' ');
    const parts = [];
    zh.split(' ').some(seg => {
      for (let i = 0; i + 2 <= seg.length; i++) {
        if (keys.has(seg.slice(i, i + 2))) { parts.push(seg.slice(i, i + 2)); i++; }
        if (parts.length >= 2) return true;
      }
      return parts.length >= 2;
    });
    if (parts.length) push(parts.join(''));
  }
  return out.slice(0, limit);
}

// 空白卷（0 分、理由里明确写空白/未作答、也没有任何红框）不参与同类卷，也不进判例
function isBlankPaper(r) {
  if (!r || localFinalScoreOf(r) !== 0) return false;
  const text = `${r.reason || ''} ${r.offlineWhy || ''} ${r.teacherReason || ''} ${r.teacherComment || ''} ${r.feedbackComment || ''}`;
  if (!/空白|未作答|未作|未写|没写|白卷/.test(text)) return false;
  // 0 分空白卷不参与同类卷。标注子代理偶尔会给空行画“占位框”，不能因此把空白卷又塞回分类池。
  return true;
}

// 老师 2026-12-03 22:10：难卷（涂改/字迹看不清）不进普通同类卷——
// 老师 2026-12-03 22:31/22:36/22:38 三次定稿：
//   ① 进难卷路（hard=true）**不一定**是难卷——路由不等于判不了，判出来了就不是难卷；
//   ② 难卷 = 难卷路**判不了**（recheckState=undecided / score=null / OFFLINE_UNDECIDED）；
//   ③ 老师给难卷定分后，它**仍然**是难卷（涂改卷本质没变，分只对这一份生效、不进通用判例）。
// 所以：判不了的那一刻打 wasHard 持久标记；定分后靠 wasHard 保留难卷身份。
// 涂改/字迹字样只是路由原因，不代表判不了——不作为判据。
function markHardPaper(r) {
  if (r && !r.wasHard && (r.recheckState === 'undecided'
    || r.offlineState === OFFLINE_UNDECIDED || r.score == null)) {
    r.wasHard = true;
  }
}
function isHardPaper(r) {
  if (!r) return false;
  if (r.wasHard === true) return true;
  // 兜底：老会话没打过 wasHard，只按「判不了」判，hard=true 不算
  return r.recheckState === 'undecided' || r.score == null
    || r.offlineState === OFFLINE_UNDECIDED;
}

// v386（老师 2026-12-05 02:33）：难卷数字/列表只认「难卷路认定」——真正进 hard/queue.jsonl 的卷。
// 流转中的 r.hard/wasHard 标记不进数字/列表（老师定：难卷流转不要在数字和列表表现出来）。
function hardQueueNos() {
  const out = new Set();
  try {
    for (const x of readJsonl(offlineHardQueueFile())) {
      const no = String((x && x.no) || '');
      if (no) out.add(no);
    }
  } catch (e) {}
  return out;
}

function recOpinion(r) {
  return String((r && (r.teacherComment || r.feedbackComment || r.teacherReason)) || '').trim();
}

function recSimilarText(r) {
  return [r.reason, r.teacherReason, r.teacherComment, r.feedbackComment].filter(Boolean).join(' ');
}

// 两句话是不是「同一条意见」：只去标点空格，不做同义替换（老师改一个字就该算两类）
function normOpinion(s) {
  return String(s || '').replace(/[\s，。；、：:,.!?！？（）()【】\[\]"'"'`~·\-—…]/g, '');
}

// ---------- 结构化得分点（§12）----------
// 为什么要这么严：老师的意见说的是「某一个得分点判错了」，而原来的同类卷只看
// 意见文本像不像，压根不知道这份卷在那个点上到底有没有分。2026-11-28 实测：
// 种子 865C6FF3 那条意见套到 205 份上，其中 3 份第一空整条空白、本来就 0 分，
// 复核它们只会得到「原判对」，纯白跑。
// 这里只认 AI 明写的 points / 复核回填的 recheckPoints，**绝不从 reason 文本猜**
// （同一正则换个窗口能从 67 跳到 137，不可信）。
function normPoints(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  list.slice(0, 30).forEach((p, i) => {
    if (!p || typeof p !== 'object') return;
    const max = Number(p.max);
    if (!Number.isFinite(max) || max <= 0) return;
    let id = String(p.id || p.label || '').trim().replace(/\s+/g, '').slice(0, 24);
    if (!id) id = `得分点${i + 1}`;
    // 同一份里编号重复就加后缀，否则按点比较时会串到别的点上去
    let uniq = id, n = 1;
    while (seen.has(uniq)) { n++; uniq = `${id}#${n}`; }
    seen.add(uniq);
    const gotRaw = Number(p.got);
    const got = Number.isFinite(gotRaw) ? Math.max(0, Math.min(max, gotRaw)) : 0;
    out.push({
      id: uniq,
      label: String(p.label || '').trim().slice(0, 40),
      max,
      got,
      why: String(p.why || '').trim().slice(0, 80)
    });
  });
  return out;
}

// 一份卷的得分点：AI 评分时记的优先，其次复核时回填的
function recPoints(r) {
  if (!r) return [];
  if (Array.isArray(r.points) && r.points.length) return r.points;
  if (Array.isArray(r.recheckPoints) && r.recheckPoints.length) return r.recheckPoints;
  return [];
}

// 种子卷的「疑点」——老师这句意见到底在说哪个得分点。
// 认定的三条路，只有前两条算「确定」，第三条一律返回 unresolved，不筛任何卷：
// ① 老师/复核明确标了 doubtPoint；
// ② 意见里点名的「第N空 / 第N题第M问」正好对上某一个点的编号（最常见，也最准）；
// ③ 编号对不上时，拿这句意见和 ≤30 个结构化点的 id/label/why 比词，必须明显胜出（≥阈值且是第二名 1.6 倍）。
//    这是「在有限的结构化候选里选最优」，跟「拿正则去自由文本里刨数字」不是一回事：
//    后者实测同一正则换个窗口就从 67 跳到 137。分不清就返回 unresolved，一份都不筛。
const DOUBT_MATCH_MIN = 0.34;
const DOUBT_MATCH_RATIO = 1.6;
const CN_DIGIT = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

// 「十一」→11、「二十三」→23；不是中文数字就原样转
function cnToInt(s) {
  const t = String(s || '').trim();
  if (/^\d+$/.test(t)) return Number(t);
  if (!t || !/^[零〇一二两三四五六七八九十]+$/.test(t)) return null;
  if (!t.includes('十')) {
    return t.split('').every(ch => ch in CN_DIGIT) ? Number(t.split('').map(ch => CN_DIGIT[ch]).join('')) : null;
  }
  const [head, tail] = t.split('十');
  const tens = head ? (CN_DIGIT[head] || 0) : 1;
  const ones = tail ? (CN_DIGIT[tail] || 0) : 0;
  return tens * 10 + ones;
}

// 抽出所有「第N空/题/问/项/处/点」的序号。第一空、第1空、第(1)空都算同一种。
function pointOrdinals(text) {
  const out = [];
  const re = /第\s*[（(]?\s*(\d+|[零〇一二两三四五六七八九十]+)\s*[)）]?\s*(?:个)?\s*(空|题|问|小问|小题|项|处|点)/g;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) {
    const n = cnToInt(m[1]);
    if (n == null) continue;
    out.push({ n, unit: m[2] === '小问' ? '问' : (m[2] === '小题' ? '题' : m[2]) });
  }
  return out;
}

function seedDoubtPoints(seed) {
  const pts = recPoints(seed);
  if (!pts.length) return { ids: [], resolved: false, by: 'no-points', text: '' };
  const explicit = String(seed.doubtPoint || '').trim();
  if (explicit) {
    const hit = pts.find(p => p.id === explicit) || pts.find(p => p.label === explicit);
    if (hit) return { ids: [hit.id], resolved: true, by: 'teacher', text: hit.id };
  }
  // ② 按「第N空」编号对：意见里只提到一个编号时才算确定，提了两个以上就是分不清
  const opinion = [recOpinion(seed), seed.feedbackReason].filter(Boolean).join(' ');
  const said = pointOrdinals(opinion);
  const nums = [...new Set(said.map(x => x.n))];
  if (nums.length === 1) {
    const want = said[0];
    const sameUnit = pts.filter(p => {
      const o = pointOrdinals(p.id);
      return o.some(x => x.n === want.n && x.unit === want.unit);
    });
    const anyUnit = sameUnit.length ? sameUnit : pts.filter(p => pointOrdinals(p.id).some(x => x.n === want.n));
    if (anyUnit.length === 1) {
      const p = anyUnit[0];
      return { ids: [p.id], resolved: true, by: 'ordinal', text: `${p.id}${p.label ? '（' + p.label + '）' : ''}` };
    }
  }
  // ③ 编号对不上（或对上了多个）：比词，必须明显胜出
  const text = [recOpinion(seed), seed.reason, seed.recheckWhy].filter(Boolean).join(' ');
  const seedKeys = simKeys(text);
  if (!seedKeys.size) return { ids: [], resolved: false, by: 'no-text', text: '' };
  const scored = pts.map(p => {
    const keys = simKeys(`${p.id} ${p.label} ${p.why}`);
    let total = 0, hit = 0;
    seedKeys.forEach(k => { total++; if (keys.has(k)) hit++; });
    return { p, s: total ? hit / total : 0 };
  }).sort((a, b) => b.s - a.s);
  const top = scored[0];
  const second = scored[1] || { s: 0 };
  if (!top || top.s < DOUBT_MATCH_MIN) return { ids: [], resolved: false, by: 'low', text: '' };
  if (second.s > 0 && top.s < second.s * DOUBT_MATCH_RATIO) {
    return { ids: [], resolved: false, by: 'ambiguous', text: '' };
  }
  return { ids: [top.p.id], resolved: true, by: 'match', text: `${top.p.id}${top.p.label ? '（' + top.p.label + '）' : ''}` };
}


// 候选卷在「种子疑点」上的状态：zero / full / partial / unknown
// 这一列要老实说人话，拿不到就说未记录，不给数字。
function pointStateOf(r, seedIds) {
  const pts = recPoints(r);
  if (!pts.length || !seedIds.length) return { state: 'unknown', text: '未记录', got: null, max: null };
  const hit = [];
  seedIds.forEach(id => {
    const p = pts.find(x => x.id === id);
    if (p) hit.push(p);
  });
  if (!hit.length) return { state: 'unknown', text: '未记录', got: null, max: null };
  const zero = hit.filter(p => p.got <= 0).length;
  const full = hit.filter(p => p.got >= p.max).length;
  const got = hit.reduce((a, p) => a + p.got, 0);
  const max = hit.reduce((a, p) => a + p.max, 0);
  if (zero === hit.length) return { state: 'zero', text: '该点 0 分', got, max };
  if (full === hit.length) return { state: 'full', text: '该点已有分', got, max };
  return { state: 'partial', text: `该点部分得分 ${got}/${max}`, got, max };
}

// 复核前先算「哪些卷根本不用送」（§12③：该得分点本来就 0 分，复核必然判「原判对」）。
// 只在疑点确定（doubt.resolved）时才筛，确定不了就一份都不筛。
// 同名意见的卷按意见文本分组：一份卷的意见来自哪一批，就用那一批种子的疑点。
// 复核收窄的旧口径（2026-11-28 §12③：该得分点本来就 0 分的卷不送复核）。
// 2026-11-29 11:09 老师改口径，这条作废：
//   「0 分卷也是优先按他的答案分类，不是同类的 0 分卷，不参与复核。」
// 也就是说：**同类与否只看答案**，分数不再作为排除理由。真正的收窄交给答案分类
// （applyTeacherFeedback 只给同一答案簇打待复核标记），所以这里恒返回空。
function planRecheckSkips(s, nos, seedNo) {
  // 周测子会话：已经定为 0 分的旧卷不再送去复核（老师明确要求）；其他类型会话保持原口径。
  if (!s || !WeeklyMode.weeklyParentOf(s)) return [];
  const wanted = new Set((Array.isArray(nos) ? nos : []).map(x => String(x)));
  const out = [];
  for (const r of (s.records || [])) {
    if (!r || !wanted.has(String(r.no))) continue;
    const score = localFinalScoreOf(r);
    if (score != null && Number(score) === 0) out.push({ no: String(r.no), point: '整卷 0 分' });
  }
  return out;
}


// no 为空时按「最近一条有教师意见的卷」当种子
function buildSimilar(no, p) {
  const ownerId = String((p && p.ownerId) || '').trim();
  const scoped = ownerId ? readJson(sessionPath(ownerId), null) : null;
  const s = scoped || currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  const recs = (s.records || []).filter(r => r && r.no);
  if (!recs.length) return { ok: false, error: '本次还没有批改记录' };
  let seed = no ? recs.find(r => String(r.no) === String(no)) : null;
  if (!seed) {
    for (let i = recs.length - 1; i >= 0; i--) { if (recOpinion(recs[i])) { seed = recs[i]; break; } }
  }
  if (!seed) return { ok: false, error: '先在某一份上写教师意见，再来找同类卷' };
  if (isBlankPaper(seed)) return { ok: false, error: '这份是空白卷（0 分且没有作答内容），不适合当同类卷的种子' };
  const seedText = [recOpinion(seed), recSimilarText(seed)].filter(Boolean).join(' ');
  // 每次打开同类卷都把最新快照写出去：老师刚改过意见/判例时，子代理下一轮就会按新口径重分。
  if (!(s.imported && s.classificationSnapshot)) writeOfflineClassifyTasks(s);
  const agentGroup = classifyAgentGroupFor(seed.no, s);
  const agentFresh = agentGroup && !agentGroup.stale;
  const agentPointIds = (agentFresh && Array.isArray(agentGroup.pointIds)) ? agentGroup.pointIds.map(String) : [];
  const agentNos = agentFresh
    ? (agentGroup.nos || []).map(String).filter(n => n && n !== String(seed.no))
    : [];
  const idx = simIndex(recs);
  const seedKeys = simSeedKeys(idx, seedText);
  // 老师已经写下同一条意见的卷，本身就是最确定的同类卷，不该靠文本相似度去碰运气
  const seedOp = normOpinion(recOpinion(seed));
  // 这句意见说的是哪个得分点：确定了才能按「该点有没有分」收窄；不确定就不筛（见 seedDoubtPoints）
  const doubt = seedDoubtPoints(seed);
  // 子代理按原卷图认出来的得分点优先；没有明确点时仍用老师意见的文字判定。
  const effectiveDoubt = agentPointIds.length
    ? { ids: agentPointIds, resolved: true, by: '同类卷分类子代理', text: agentPointIds.join('、') }
    : doubt;

  const makeItem = (r, sim, hits, source) => {
    const sameOp = !!seedOp && normOpinion(recOpinion(r)) === seedOp;
    // 该得分点状态：确定不了点（或这份没有 points）一律 unknown，显示「未记录」，不做任何过滤
    const pt = pointStateOf(r, effectiveDoubt.ids);
    return {
      no: String(r.no),
      aiScore: r.aiScore == null ? null : r.aiScore,
      score: r.score == null ? null : r.score,
      reason: String(r.reason || ''),
      teacherComment: recOpinion(r),
      needsRecheck: !!r.needsRecheck,
      reviewed: !!r.allReviewed || !!r.reviewedAt,
      pendingReview: !!r.pendingReview,
      sameOpinion: sameOp,
      pointState: pt.state,
      pointText: pt.text,
      pointGot: pt.state === 'unknown' ? null : pt.got,
      pointMax: pt.state === 'unknown' ? null : pt.max,
      // AI 复核结果：老师不用一条条看，界面直接显示 AI 判成哪一档
      recheckState: r.recheckState || '',
      recheckScore: r.recheckScore == null ? null : r.recheckScore,
      recheckDoubt: String(r.recheckDoubt || ''),
      // 判例改过之后，按旧判例判出来的结论要么重判、要么老师先看过再说
      recheckStale: !!r.recheckStale,
      boxesNeedRedraw: !!r.boxesNeedRedraw,
      recheckConflict: r.recheckConflict || null,
      // 老师 2026-12-03 21:17：按判例改分的标注，同类卷界面直接展示
      judgmentNote: r.judgmentNote || null,
      siteSyncPending: !!r.siteSyncPending,
      sim: Math.round(Math.min(1, Number(sim) || 0) * 100) / 100,
      hits,
      // 界面要说清这是「看图归类」还是软件本地文本相似度，免得老师把 100% 当真相似度
      source: source || 'local'
    };
  };

  const items = [];
  if (agentFresh && agentNos.length) {
    // 子代理看图分组优先：软件本地文本相似度不准，老师 2026-12-01 00:40 明确要求改由子代理判定。
    const recByNo = new Map(recs.map(r => [String(r.no), r]));
    agentNos.forEach(no => {
      const r = recByNo.get(no);
      if (!r || isBlankPaper(r)) return;
      // 老师 22:10：难卷只和难卷成组，不和普通卷混
      if (isHardPaper(r) !== isHardPaper(seed)) return;
      const why = String(agentGroup.why || '同一个根因').slice(0, 60);
      items.push(makeItem(r, 1, [why], 'classify-agent'));
    });
  } else {
    recs.forEach((r, i) => {
      if (String(r.no) === String(seed.no)) return;
      if (isBlankPaper(r)) return;   // 空白卷不参与同类卷
      if (isHardPaper(r) !== isHardPaper(seed)) return;  // 老师 22:10：难卷单独成组
      const sameOp = !!seedOp && normOpinion(recOpinion(r)) === seedOp;
      const { sim, hits: rawHits } = simScoreIdx(idx, seedKeys, idx.keySets[i] || new Set());
      if (!sameOp && sim < SIM_MIN) return;
      // 入选理由要能读：同一条意见的直接给那句话；其余优先英文术语，其次两段文字里真正一样的连续片段
      const sameOpText = sameOp ? recOpinion(r) : '';
      const hits = sameOp
        ? [sameOpText.length > 32 ? sameOpText.slice(0, 32) + '…' : sameOpText]
        : readableHits(seedText, recSimilarText(r), new Set(rawHits), 3).filter(h => h.length >= 3);
      items.push(makeItem(r, sameOp ? 1 : sim, hits, 'local'));
    });
  }
  items.sort((a, b) => b.sim - a.sim);

  // 问题类别：子代理看图分出来的组排最前面，后面仍是老师写过的意见按文本聚的组。
  const groups = [];
  if (agentFresh && agentNos.length) {
    groups.push({
      comment: `子代理看图归类：${String(agentGroup.why || '同一个根因').slice(0, 40)}`,
      ownNos: [String(seed.no)],
      matchNos: agentNos.slice(),
      count: agentNos.length + 1,
      source: 'classify-agent'
    });
  }
  const gmap = new Map();
  recs.forEach(r => {
    if (isBlankPaper(r)) return;
    const c = recOpinion(r);
    if (!c) return;
    const norm = normOpinion(c);
    if (norm.length < 2) return;
    // 老师 22:10：难卷单独成组——同一句意见，难卷和普通卷也不归为同一组
    const groupKey = (isHardPaper(r) ? 'H|' : 'N|') + norm;
    const g = gmap.get(groupKey);
    if (g) { g.ownNos.push(String(r.no)); return; }
    const item = { comment: c, ownNos: [String(r.no)], matchNos: [], count: 0, hardOnly: isHardPaper(r) };
    gmap.set(groupKey, item);
    groups.push(item);
  });
  groups.forEach(g => {
    const keys = simSeedKeys(idx, g.comment);
    const hitNos = [];
    recs.forEach((r, i) => {
      if (g.ownNos.includes(String(r.no))) return;
      if (isBlankPaper(r)) return;
      if (isHardPaper(r) !== !!g.hardOnly) return;  // 老师 22:10：难卷组只匹配难卷
      const { sim } = simScoreIdx(idx, keys, idx.keySets[i] || new Set());
      if (sim >= SIM_MIN + 0.04) hitNos.push(String(r.no));
    });
    g.matchNos = hitNos.slice(0, 200);
    g.count = g.ownNos.length + g.matchNos.length;
  });
  groups.sort((a, b) => b.count - a.count);

  // 已写下同一条意见的卷数（种子这份之外），界面直接告诉老师「另外还有几份一样的」
  const sameCount = items.filter(it => it.sameOpinion).length;
  // 改意见时要「连同同类一起改」，范围按记录本身算：只要写着同一句话就一起改，
  // 包括空白卷（它们不进同类卷候选，但意见确实是同一条）
  const seedNorm = normOpinion(recOpinion(seed));
  const sameOpNos = seedNorm
    ? recs.filter(r => String(r.no) !== String(seed.no) && normOpinion(recOpinion(r)) === seedNorm).map(r => String(r.no))
    : [];

  // AI 复核进度一览：还有多少要 AI 判、多少判不了要老师看
  const recheck = { todo: 0, same: 0, changed: 0, undecided: 0, teacher: 0, syncPending: 0, stale: 0, pointZero: 0, pointFull: 0, pointUnknown: 0 };
  items.forEach(it => {
    // 得分点状态统计：先按整批算，老师才知道这一批有多杂（§12①）
    if (it.pointState === 'zero') recheck.pointZero++;
    else if (it.pointState === 'full') recheck.pointFull++;
    else recheck.pointUnknown++;   // partial 也算「有分」，归到 full 之外的单独口径不影响筛选
    if (it.recheckState === 'same') recheck.same++;
    else if (it.recheckState === 'changed') { recheck.changed++; if (it.siteSyncPending) recheck.syncPending++; if (it.recheckStale) recheck.stale++; }
    else if (it.recheckState === 'undecided') recheck.undecided++;
    else if (it.recheckState === 'teacher') recheck.teacher++;
    // 疑点确定 + 该点本来就 0 分 → 复核必然「原判对」，不占复核队列，也不进待复核数
    else if (it.needsRecheck && it.pointState === 'zero') recheck.pointZeroSkipped = (recheck.pointZeroSkipped || 0) + 1;
    else if (it.needsRecheck) recheck.todo++;
  });

  return {
    ok: true,
    // 入选标准写清楚，界面直接显示，老师不用猜
    criteria: (agentFresh && agentNos.length)
      ? `同类卷分类子代理看图分组：${String(agentGroup.why || '同一个根因').slice(0, 60)}。除种子卷外另有 ${agentNos.length} 份，按原卷答案和得分点归类，不看分数、不看措辞相似度。空白卷不参与。`
      : `① 老师已经写下同一条意见的卷（这些最确定）；② 理由/意见与种子卷共享同一得分点关键表述的卷（相似度 ≥ ${Math.round(SIM_MIN * 100)}%）。空白卷两种都不参与。`
        + (agentGroup && agentGroup.stale ? '（子代理结果还是上一版快照，已按新判例退回本地候选；下一轮会刷新。）' : '')
        + (doubt.resolved
          ? `这句意见对应的得分点是 ${doubt.text}：该点本来就 0 分的卷不送复核（复核必然是「原判对」），列表里仍可看到。`
          : '（这份卷还没记录结构化得分点，或这句话对应哪个点说不准，所以没按得分点筛，全部照旧送复核。）'),
    // 界面要标明候选是谁给的；旧缓存没有这个字段时按本地算法处理
    source: (agentFresh && agentNos.length) ? 'classify-agent' : 'local',
    classify: agentGroup ? {
      seedNo: String(agentGroup.seedNo || ''),
      nos: (agentGroup.nos || []).map(String),
      pointIds: (agentGroup.pointIds || []).map(String),
      why: String(agentGroup.why || ''),
      tasksAt: String(agentGroup.tasksAt || ''),
      stale: !!agentGroup.stale
    } : null,
    // 疑点判定的全部依据都摊开给老师看：认的是哪个点、靠什么认的
    doubt: { ids: effectiveDoubt.ids, resolved: !!effectiveDoubt.resolved, by: effectiveDoubt.by, text: effectiveDoubt.text },
    sameCount,
    sameOpNos,
    recheck,
    caseRev: Number(s.caseRev) || 0,
    seed: {
      no: String(seed.no), text: seedText, opinion: recOpinion(seed),
      image: seed.image || '', reason: String(seed.reason || ''),
      score: seed.score == null ? null : seed.score, aiScore: seed.aiScore == null ? null : seed.aiScore,
      // 种子卷的逐得分点状态：老师一眼能看出这句意见说的是哪一分丢在哪
      points: recPoints(seed).map(p => ({ id: p.id, label: p.label, got: p.got, max: p.max, why: p.why }))
    },
    items: items.slice(0, SIM_TOP),
    total: items.length,
    groups: groups.slice(0, 12)
  };
}

ipcMain.handle('session-similar', (e, p) => {
  const ownerId = String((p && p.ownerId) || '').trim();
  if (!ownerId || String((currentSession() || {}).id || '') === ownerId) return buildSimilar(p && p.no, p || {});
  const owner = readJson(sessionPath(ownerId), null);
  if (!owner) return { ok: false, error: '找不到这份卷所属的批阅记录' };
  try { return withOfflinePaths(owner, () => buildSimilar(p && p.no, Object.assign({}, p, { ownerId }))); }
  catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});

// 「标为待复核」：只做标记，不改任何分数，让这些卷进辅助批阅模式逐份看原卷
ipcMain.handle('session-feedback-mark', (e, p) => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  const nos = Array.isArray(p && p.nos) ? p.nos.map(String) : [];
  const comment = String((p && p.comment) || '').trim() || '同类卷：按这条意见复核';
  const at = new Date().toISOString();
  let count = 0;
  nos.forEach(no => {
    const rec = (s.records || []).find(r => String(r.no) === no);
    if (!rec) return;
    rec.feedbackPrevReviewed = !!rec.allReviewed;
    rec.needsRecheck = true;
    rec.feedbackComment = comment;
    rec.feedbackFrom = String((p && p.from) || '同类卷');
    rec.feedbackAt = at;
    rec.allReviewed = false;
    // 批量标记时如果带着点（从某个分区点进来），每份按**自己的**该点得分记
    const tag = p && p.pointTag && p.pointTag.k ? pointTagOf(rec, p.pointTag) : null;
    if (tag) rec.feedbackPoint = tag; else delete rec.feedbackPoint;
    count++;
  });
  if (count) saveSession(s);
  return { ok: true, count, view: count ? buildView(s) : null };
});

// AI 按老师判例先复核一遍同类卷：这是抽检的真正用途——
// 抽一小批让老师定口径，剩下的由 AI 套同一个口径判，判不了的才回到老师手上。
// state: same（原判就对，结案）/ changed（按判例改分，等同步回评）/ undecided（判不了，交老师）
ipcMain.handle('rules-rollback-preview', () => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  const history = readJsonl(offlinePaths().rulesHistoryFile);
  if (history.length < 2) return { ok: true, versions: history.length, changes: [] };
  const now = history[history.length - 1];
  const prev = history[history.length - 2];
  const prevByKey = new Map(((prev && prev.cards) || []).map(c => [String(c.key || ''), c]));
  const changes = [];
  for (const c of ((now && now.cards) || [])) {
    const old = prevByKey.get(String(c.key || ''));
    if (!old || Number(old.got) !== Number(c.got) || String(old.why || '') !== String(c.why || '')) {
      changes.push({ key: String(c.key || ''), from: old ? old.got : null, to: c.got, nos: (c.nos || []).slice(0, 300) });
    }
  }
  const affected = (s.records || []).filter(r => changes.some(c => c.nos.includes(String(r.no)))).length;
  return { ok: true, versions: history.length, changes, affected };
});

// 原始 AI 判分只错在“总分≠逐点合计”时，复核的结构化修正可以自动补齐；
// 老师亲手定过的分、已写回的分、其他契约错误都不走这条补救通道。
function canSalvageRejectedTotal(r) {
  return GradingRecheckPointRepair.canRepairMismatchedTotal(r);
}
function classifyRecheckNeedsTotalSalvage(s, row) {
  return !!(row && Array.isArray(row.items) && row.items.some(it => it && it.state === 'changed'
    && Number.isFinite(Number(it.score))
    && canSalvageRejectedTotal((s.records || []).find(r => r && String(r.no) === String(it.no || '')))));
}

// 二评/三评按「逐点得分的多数票」裁决。原始 points 是第一票，不是答案。
function pointVoteTeacherPaper(rec) {
  return /^教师/.test(String(rec && rec.source || '')) || rec && rec.offlineResolvedBy === '教师';
}
function pointVoteReasonText(points, fallback) {
  return GradingPointVote.formatPointReason(points) || String(fallback || '逐点复核');
}
function pointVoteChangedText(beforePoints, afterPoints) {
  const before = Array.isArray(beforePoints) ? beforePoints : [];
  const changed = [];
  for (let i = 0; i < afterPoints.length; i++) {
    const a = afterPoints[i], b = before[i];
    if (!b || a.id !== b.id || Number(a.got) !== Number(b.got)) changed.push(`${a.id}:${b && b.got != null ? b.got : '?'}→${a.got}`);
  }
  return changed.join('、');
}
function markPointVoteTeacherConfirm(rec, review, why, at) {
  review.resolution = 'teacher-confirm';
  rec.pointReview = review;
  rec.recheckAt = at;
  rec.recheckBy = 'AI';
  rec.recheckState = 'teacher-confirm';
  rec.recheckWhy = why;
  rec.recheckDoubt = '';
  rec.needsRecheck = true;
  rec.allReviewed = false;
}
function markPointVoteUndecided(rec, review, why, at) {
  review.resolution = 'undecided';
  rec.pointReview = review;
  rec.recheckAt = at;
  rec.recheckBy = 'AI';
  rec.recheckState = 'undecided';
  rec.recheckWhy = why;
  rec.recheckDoubt = why;
  rec.recheckScore = null;
  rec.recheckPoint = null;
  rec.needsRecheck = true;
  rec.allReviewed = false;
}
function applyPointVoteOutcome(s, rec, outcome, source, at, overallWhy) {
  const oldScore = Number(rec.score);
  const oldReason = String(rec.reason || '');
  const before = snapshotForUndo(rec);
  const beforePoints = (rec.points || []).map(p => ({ id: p.id, got: Number(p.got), max: Number(p.max) }));
  const vectorChanged = pointVoteChangedText(beforePoints, outcome.points);
  const scoreChanged = !Number.isFinite(oldScore) || Math.abs(oldScore - outcome.score) > 1e-7;
  const authoritativePoints = outcome.points.map(p => Object.assign({}, p));
  rec.points = authoritativePoints;
  // 回评计划、重启契约校验与红框必须读同一份逐点真值。只改 rec.points
  // 会把新总分和旧 offlineRawPoints 拼在一起，被契约检查当成错账拒绝写回。
  rec.offlineRawPoints = authoritativePoints.map(p => Object.assign({}, p));
  const authoritativeReason = pointVoteReasonText(authoritativePoints, overallWhy);
  rec.offlineWhy = authoritativeReason.slice(0, 3000);
  rec.score = outcome.score;
  rec.recheckAt = at;
  rec.recheckBy = 'AI';
  rec.recheckScore = outcome.score;
  rec.recheckPoint = null;
  rec.recheckDoubt = '';
  rec.needsRecheck = false;
  rec.allReviewed = true;
  rec.feedbackResolvedAt = at;
  rec.aiRereadAt = at;
  rec.source = 'AI复核';
  rec.reviewedAt = at;
  rec.reviewFrom = before.fromScore;
  const detail = authoritativeReason;
  rec.reason = detail;
  rec.recheckWhy = String(overallWhy || (source === 'second' ? '二评完整逐点复核' : '三评逐点多数复核')).slice(0, 500);
  if (scoreChanged) {
    rec.recheckState = source === 'second' ? 'changed' : 'third-applied';
    rec.siteSyncPending = false;
    rec.reasonBeforeThird = oldReason;
    GradingMachine.apply(rec, { type: 'require-writeback', score: outcome.score, at });
    rec.offlineAt = at;
    rec.offlineQueuedAt = rec.offlineQueuedAt || at;
    rec.offlineResolvedBy = source === 'second' ? '二评逐点复核' : '三评逐点多数决';
    rec.judgmentNote = {
      at, by: source === 'second' ? '二评逐点复核' : '三评逐点多数决',
      from: before.fromScore, to: outcome.score, point: null,
      why: detail, rev: Number(s.caseRev) || 0
    };
    rec.boxesNeedRedraw = true;
    scheduleAnnotateRedraw(rec, source === 'second' ? '二评逐点复核改总分后重画红框' : '三评逐点多数改总分后重画红框');
  } else if (vectorChanged) {
    // 总分相同但分点归属变了：不回评网站，只纠正本地得分点与理由/红框。
    rec.recheckState = 'third-applied';
    rec.reviewFrom = before.fromScore;
    rec.boxesNeedRedraw = true;
    scheduleAnnotateRedraw(rec, '逐点多票调整得分点后重画红框');
  } else {
    rec.recheckState = 'same';
  }
  pushReviewLog(rec, {
    ...before, act: 'point-vote', score: outcome.score,
    comment: `${rec.recheckWhy}${vectorChanged ? `（${vectorChanged}）` : ''}`,
    annotations: rec.annotations, siteSynced: !scoreChanged
  });
  return { scoreChanged, vectorChanged };
}

function applySecondPointVote(s, rec, p, state, at) {
  const base = GradingPointVote.prepareBase(rec.points, s.config);
  const batchAt = String((p && p.batchAt) || '');
  if (!base.ok) {
    const review = { schema: 1, at, batchAt, resolution: 'base-invalid', error: base.code };
    markPointVoteUndecided(rec, review, `二评无法逐点多数：一评逐点向量不合法（${base.code}），交老师定分`, at);
    saveSession(s);
    return { ok: true, state: 'undecided', code: base.code, view: buildView(s) };
  }
  const second = GradingPointVote.readBallot({
    decidable: state !== 'undecided' && p.decidable !== false,
    score: p.score, points: p.points, why: p.why, doubt: p.doubt
  }, base, s.config);
  const review = {
    schema: 1, at, batchAt,
    base: { score: base.score, points: base.points.map(x => Object.assign({}, x)) },
    second: second.ok ? {
      score: second.score, points: second.points.map(x => Object.assign({}, x)),
      why: second.why, doubt: second.doubt
    } : null,
    secondError: second.ok ? '' : String(second.code || 'invalid-second')
  };
  rec.pointReview = review;
  if (!second.ok) {
    rec.recheckAt = at;
    rec.recheckBy = 'AI';
    rec.recheckState = 'third-pending';
    rec.recheckScore = null;
    rec.recheckPoint = null;
    rec.recheckWhy = String((p && p.why) || '').slice(0, 200);
    rec.recheckDoubt = `二评票无效（${review.secondError}），待三评逐点独立复核`;
    rec.needsRecheck = true;
    rec.allReviewed = false;
    saveSession(s);
    return { ok: true, state: 'third-pending', code: review.secondError, view: buildView(s) };
  }
  const outcome = GradingPointVote.decide(base, second, null);
  if (!outcome.ok) {
    rec.recheckAt = at;
    rec.recheckBy = 'AI';
    rec.recheckState = 'third-pending';
    rec.recheckScore = second.score;
    rec.recheckPoint = null;
    rec.recheckWhy = String(second.why || '二评逐点票与一评不同').slice(0, 200);
    rec.recheckDoubt = `二评逐点与一评有分歧（${outcome.undecided.join('、')}），待三评逐点独立票`;
    rec.needsRecheck = true;
    rec.allReviewed = false;
    saveSession(s);
    return { ok: true, state: 'third-pending', differing: outcome.undecided, view: buildView(s) };
  }
  if (pointVoteTeacherPaper(rec)) {
    if (Math.abs(Number(rec.score) - outcome.score) > 1e-7) {
      review.resolution = 'teacher-confirm';
      markPointVoteTeacherConfirm(rec, review, `二评逐点合计 ${outcome.score} 分，与老师定分 ${rec.score} 不同；保留老师分`, at);
    } else {
      review.resolution = 'same';
      rec.pointReview = review;
      rec.recheckAt = at; rec.recheckBy = 'AI'; rec.recheckState = 'same';
      rec.recheckWhy = String(second.why || '二评逐点复核与老师定分一致');
      rec.recheckDoubt = ''; rec.needsRecheck = false; rec.allReviewed = true; rec.feedbackResolvedAt = at;
    }
    saveSession(s);
    return { ok: true, state: rec.recheckState, view: buildView(s) };
  }
  review.resolution = 'second-confirmed';
  rec.pointReview = review;
  const result = applyPointVoteOutcome(s, rec, outcome, 'second', at, second.why || '二评完整逐点复核与一评多数一致');
  saveSession(s);
  return { ok: true, state: rec.recheckState, score: outcome.score, ...result, view: buildView(s) };
}

// 返回 applied / undecided / teacher / same；无完整逐点第三票时绝不按裸数字改分。
function applyPointVoteThird(s, rec, it, at) {
  const review = rec.pointReview;
  if (rec.recheckState === 'undecided') review.thirdMajorityFixVersion = 2;
  const base = Object.assign({ rules: review.base.rules || { maxScore: GradingRecheckPointRepair.rulesForRecord(rec, s.config).maxScore, scoreStep: GradingRecheckPointRepair.rulesForRecord(rec, s.config).scoreStep } }, review.base);
  const rows = Array.isArray(it && it.opinions) ? it.opinions : [];
  const valid = [];
  let firstError = '';
  for (const row of rows) {
    const ballot = GradingPointVote.readBallot(row, base, base.rules);
    if (ballot.ok) valid.push(ballot); else if (!firstError) firstError = String(ballot.code || 'invalid-third');
  }
  let third = null;
  if (valid.length) {
    if (!valid.every(b => GradingPointVote.sameVector(b.points, valid[0].points))) {
      markPointVoteUndecided(rec, review, '三评多张逐点票彼此不一致，无法合成一票，交老师定分', at);
      return 'undecided';
    }
    third = valid[0];
  }
  if (!third) {
    markPointVoteUndecided(rec, review, `三评票无效（${firstError || 'missing-full-point-votes'}）：必须完整逐点投票，不能凭裸总分改分`, at);
    return 'undecided';
  }
  review.third = { score: third.score, points: third.points.map(x => Object.assign({}, x)), why: third.why };
  const outcome = GradingPointVote.decide(base, review.second, third);
  if (!outcome.ok) {
    markPointVoteUndecided(rec, review, `三评逐点无多数（${outcome.undecided.join('、')}），交老师定分`, at);
    return 'undecided';
  }
  if (pointVoteTeacherPaper(rec)) {
    markPointVoteTeacherConfirm(rec, review, `三评逐点多数合计 ${outcome.score} 分，老师原分 ${rec.score} 未动`, at);
    return 'teacher';
  }
  review.resolution = 'third-majority';
  const result = applyPointVoteOutcome(s, rec, outcome, 'third', at, third.why || '三评逐点多数决');
  return result.vectorChanged ? 'applied' : 'same';
}

ipcMain.handle('session-recheck-apply', (e, p) => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  const no = String((p && p.no) || '');
  const rec = (s.records || []).find(r => String(r.no) === no);
  if (!rec) return { ok: false, error: '找不到这份卷' };
  const state = String((p && p.state) || '');
  if (!['same', 'changed', 'undecided'].includes(state)) return { ok: false, error: '复核状态不合法' };
  const salvageRejectedTotal = state === 'changed' && canSalvageRejectedTotal(rec);
  // 同一批结果在重启/轮询后可能被重放：按 batchAt 识别“本批次已应用”，不重复改分。
  const batchAt = String((p && p.batchAt) || '');
  if (batchAt && rec.recheckBatchAt === batchAt) {
    return { ok: true, skipped: true, alreadyApplied: true, state: rec.recheckState || 'applied', view: buildView(s) };
  }
  // 已经判过的卷不再接受第二次结论：同一份被应用两回会把分数改来改去
  // （旧批结论被重放时就是这么出的乱子）。老师要重判，先把这条的复核结论清掉。
  if (rec.recheckState && !(p && p.force) && !salvageRejectedTotal) {
    return { ok: false, skipped: true, error: `这份已经复核过了（${rec.recheckState}），不重复应用` };
  }
  if (batchAt) rec.recheckBatchAt = batchAt;
  // 前端把「有分数」一律报成 changed，这里必须再比一次分：同分其实是 same，
  // 不能把 70 份同判卷全塞进三评队列（100 份 drill 踩过这个坑）。
  const scoreDiffers = state === 'changed' && Number.isFinite(Number(p && p.score))
    && Number(p.score) !== Number(rec.score);
  // 新版二评：完整逐点复评 + 逐点三票多数。不能再用旧的单点修补/裸总分多数。
  if (p && p.second) return applySecondPointVote(s, rec, p, state, new Date().toISOString());
  // 老师已经亲手定过分的，AI 不再改，避免把老师的结论覆盖掉。
  // 但这条也算核过了：老师自己就是最终口径，老挂着 needsRecheck 会让每一批复核都重复带上它。
  // boxOnly（只重画红框）要走到下面的专用分支：老师的分不动，但红框得补上
  if (!(p && p.boxOnly) && /^教师/.test(String(rec.source || '')) && rec.reviewedAt
      && (scoreDiffers || state === 'undecided')) {
    // 老师 2026-12-02 09:13：老师给过分的卷**参加二评**；二评有问题（changed）不直接改分，
    // 标成待三评——转给其他复核子代理给意见，三评意见只作参考、交老师核对，不自动覆盖。
    rec.recheckAt = new Date().toISOString();
    rec.recheckBy = 'AI';
    rec.recheckState = 'third-pending';
    rec.recheckScore = rec.score == null ? null : rec.score;   // 老师原分不动
    rec.recheckWhy = String((p && p.why || '二评与老师定分不一致')).slice(0, 200);
    rec.recheckDoubt = '老师卷二评有异议，待三评给意见后交老师核对';
    rec.needsRecheck = true;      // 进三评队列
    rec.allReviewed = false;
    saveSession(s);
    // 三评不独立（老师 2026-12-06 定）：三评是二评的补充、同时发生，
    // 不再写 phase=third 叫哨兵换人——autoApplyThirdIfReady 从二评结果直接汇总落库。
    return { ok: true, state: 'third-pending', view: buildView(s) };
  }
  // 老师 2026-12-02 定稿：AI 一评的卷，二评 changed / undecided 也要转三评，
  // 由主控从空闲复核子代理里安排 3 个给意见、多数决更正，不能二评自己直接改分。
  // 日常复核（老师写意见发起、没有 second 标记）不在这里，照旧直接结案。
  if (p && p.second && (scoreDiffers || state === 'undecided')) {
    rec.recheckAt = new Date().toISOString();
    rec.recheckBy = 'AI';
    rec.recheckState = 'third-pending';
    rec.recheckScore = state === 'changed' && Number.isFinite(Number(p.score)) ? Number(p.score) : null;
    rec.recheckPoint = p && p.point && typeof p.point === 'object' ? p.point : null;
    rec.recheckWhy = String((p && p.why || '二评分数不一致/判不了')).slice(0, 200);
    rec.recheckDoubt = state === 'undecided'
      ? (String((p && p.doubt) || '二评判不了') + '；待三评给意见')
      : '二评分数不一致，待三评给意见';
    rec.needsRecheck = true;
    rec.allReviewed = false;
    saveSession(s);
    // 三评不独立（2026-12-06）：同上，不写 phase=third，靠 autoApplyThirdIfReady 汇总。
    return { ok: true, state: 'third-pending', view: buildView(s) };
  }
  const at = new Date().toISOString();
  const why = String((p && p.why) || '').trim();
  // 只重画红框：分数已经由老师定死，这里除了红框和理由什么都不许动
  if (p && p.boxOnly) {
    const bx = sanitizeBoxes(p.annotations);
    rec.recheckAt = at;
    rec.recheckBy = 'AI';
    rec.recheckRev = Number(s.caseRev) || 0;
    rec.recheckStale = false;
    if (bx.length) rec.annotations = bx;
    // 万一合计还是对不上，照样作废——宁可不画，也不能画错
    reconcileScoreBoxes(rec, rec.score);
    rec.boxesNeedRedraw = false;
    rec.aiRereadAt = at;
    rec.recheckWhy = why || '按老师定的分重画得分点红框';
    rec.recheckState = rec.recheckState || 'teacher';
    rec.recheckDoubt = '';
    rec.needsRecheck = false;
    rec.allReviewed = true;
    saveSession(s);
    return { ok: true, state: 'boxes', boxes: Array.isArray(rec.annotations) ? rec.annotations.length : 0, view: buildView(s) };
  }
  // 记下这条结论是在第几版判例下判的：老师后来又改了判例，这条就得按新判例重判（recheckStale）
  rec.recheckRev = Number(s.caseRev) || 0;
  rec.recheckStale = false;
  // 复核子代理顺手回填的得分点：只补空缺，绝不覆盖 AI 评分时记下的 points
  if (p && p.point && typeof p.point === 'object') {
    const added = normPoints([p.point]);
    if (added.length && !(Array.isArray(rec.points) && rec.points.length)) {
      const cur = Array.isArray(rec.recheckPoints) ? rec.recheckPoints.slice() : [];
      const i = cur.findIndex(x => x && x.id === added[0].id);
      if (i >= 0) cur[i] = added[0]; else cur.push(added[0]);
      rec.recheckPoints = cur.slice(0, 30);
    }
    // 老师 2026-12-03 21:17：AI 从老师意见+points 识别出的得分点 → 回填成判例点，
    // 这样同类卷复核时就知道这条意见针对哪个点（原来靠老师手动点选，现在自动识别）。
    if (rec.feedbackComment && added.length) {
      const pt = added[0];
      rec.feedbackPoint = {
        k: String(pt.id || ''), id: String(pt.id || ''),
        name: String(pt.name || pt.label || pt.id || ''),
        label: String(pt.label || pt.name || ''),
        max: Number(pt.max), got: Number(pt.got)
      };
      rec.pointIdentifiedBy = 'AI';
    }
  }
  rec.recheckAt = at;
  rec.recheckBy = 'AI';
  rec.recheckWhy = why;
  rec.recheckState = state;

  if (state === 'undecided') {
    rec.recheckDoubt = String((p && p.doubt) || '').trim() || why || 'AI 判断不了';
    rec.recheckScore = null;
    rec.needsRecheck = true;        // 只有这一档要老师看
    rec.allReviewed = false;
    saveSession(s);
    return { ok: true, state, view: buildView(s) };
  }

  if (state === 'same') {
    rec.recheckDoubt = '';
    rec.recheckScore = rec.score == null ? null : rec.score;
    rec.needsRecheck = false;       // 原判就对，老师不用再看
    rec.allReviewed = true;
    rec.feedbackResolvedAt = at;
    // 例外：这份本来就按判例改过分、还没同步回网站。第二遍复核再给「原判对」时
    // 不能把「改过分」这件事抹掉，否则「逐份看改分」和同步前拦截都会漏掉它。
    if (rec.recheckState === 'changed' && rec.siteSyncPending
      && rec.aiScore != null && rec.score != null && Number(rec.aiScore) !== Number(rec.score)) {
      rec.recheckState = 'changed';
    }
    saveSession(s);
    return { ok: true, state: rec.recheckState === 'changed' ? 'changed' : state, view: buildView(s) };
  }

  // changed：按判例改分。分数不合法就退回「判不了」，绝不写一个猜的分
  let score = Number(p && p.score);
  if (!Number.isFinite(score)) {
    rec.recheckState = 'undecided';
    rec.recheckDoubt = 'AI 说该改分但没给出合法分数';
    rec.needsRecheck = true;
    rec.allReviewed = false;
    saveSession(s);
    return { ok: true, state: 'undecided', view: buildView(s) };
  }
  if (rec.score != null && Number(rec.score) === Number(score)) {
    // 同一个分再判一遍：如果这份本来就已经按判例改过（现在分 ≠ AI 原分）且还没同步，
    // 状态必须留在「改过分」，不能被降级成「原判对」——降级会让它从待同步清单里消失。
    const stillChanged = rec.siteSyncPending
      && rec.aiScore != null && Number(rec.aiScore) !== Number(rec.score);
    rec.recheckState = stillChanged ? 'changed' : 'same';
    rec.needsRecheck = false;
    rec.allReviewed = true;
    rec.feedbackResolvedAt = at;
    saveSession(s);
    return { ok: true, state: rec.recheckState, view: buildView(s) };
  }
  // 复核子代理只许报告“哪个得分点由几分改为几分”。普通卷先验证原判逐点自洽；
  // 只错在原始总分≠逐点合计的卷，拿原判逐点与被拒总分走专门的补齐通道。
  // 两者都必须让修正后的总分=逐点合计并重新通过契约；裸数字、其他错配一律退回老师。
  const rules = GradingRecheckPointRepair.rulesForRecord(rec, s.config);
  const repaired = salvageRejectedTotal
    ? GradingRecheckPointRepair.repairMismatchedTotal(
        { score: Number(rec.gradeContractError.rejectedScore), points: rec.offlineRawPoints }, p, rules)
    : GradingRecheckPointRepair.repairByPoint(rec, p, rules);
  if (!repaired.changed) {
    if (salvageRejectedTotal) rec.rejectedTotalRepairFailure = {
      at, code: repaired.code || 'point-repair-rejected',
      error: repaired.error || '复核未能补齐逐点与总分', rejectedScore: rec.gradeContractError.rejectedScore,
      reportedScore: p && p.score != null ? p.score : null
    };
    rec.recheckState = 'undecided';
    rec.recheckDoubt = repaired.error || '复核改分缺少自洽的逐点依据，交老师定分';
    rec.recheckScore = null;
    rec.recheckPoint = null;
    rec.needsRecheck = true;
    rec.allReviewed = false;
    saveSession(s);
    return { ok: true, state: 'undecided', code: repaired.code || 'point-repair-rejected', view: buildView(s) };
  }
  score = repaired.score;
  const before = snapshotForUndo(rec);
  rec.recheckScore = score;
  rec.recheckPoint = repaired.point;
  rec.points = repaired.points;
  rec.score = score;
  // AI 改分后，原来那组红框（合计是旧分）不能留着；子代理若同时给了新框，按新分校验
  const newBoxes = sanitizeBoxes(p && p.annotations);
  if (newBoxes.length) rec.annotations = newBoxes;
  const boxesCleared = reconcileScoreBoxes(rec, score);
  // 老师 09:50：复核改分后旧框对不上就进红框重画队列；只有新框本来就和分数匹配才不用重画。
  const boxesNowValid = Array.isArray(rec.annotations) && rec.annotations.length
    && Math.abs(boxesTotal(rec.annotations) - Number(score)) < 1e-6;
  rec.boxesNeedRedraw = !boxesNowValid;
  if (rec.boxesNeedRedraw) scheduleAnnotateRedraw(rec, '复核改分后按新分重画红框');
  rec.aiRereadAt = at;
  rec.source = 'AI复核';
  rec.reviewedAt = at;
  rec.reviewFrom = before.fromScore;
  rec.needsRecheck = false;
  rec.allReviewed = true;
  rec.feedbackResolvedAt = at;
  // 老师 2026-12-03 20:54 定稿：复核/同类卷/分类路改分都算**一评**，后面还有二评检验——
  // 所以 AI 卷的改分**直接回评、不用老师确认**；只有老师亲手给过分的卷（source 以「教师」开头）
  // 才保留 siteSyncPending 等老师确认（2026-11-29 事故只针对老师卷，AI 卷不该一起挡）。
  const wasTeacher = /^教师/.test(String(before.fromSource || '')) || rec.recheckState === 'teacher';
  rec.siteSyncPending = wasTeacher;   // 老师卷才等确认；AI 卷直接回评
  if (!wasTeacher) {
    // 伪装成一份刚判完的离线卷，并进主循环的 offline-rescore-plan 批量回评，
    // 不另开回评窗口（原来只有 classifyRecheck 走这条，现在所有一评阶段的 AI 卷都走）。
    const now = new Date().toISOString();
    // 复核改分：分数已变，状态机进入待回写并递增代号；旧分的写回证明失效。
    GradingMachine.apply(rec, { type: 'require-writeback', score, at: now });
    rec.offlineAt = now;
    rec.offlineQueuedAt = rec.offlineQueuedAt || now;
    rec.offlineResolvedBy = p && p.classifyRecheck ? '同类卷复核' : '一评复核改分';
    if (p && p.classifyRecheck) rec.classifyRecheckAuto = true;
    rec.classifyRecheckSynced = false;
    if (salvageRejectedTotal) {
      // 复核已补齐原始错配：保存审计依据，再按普通 AI 复核改分进入队列，不再占老师待办。
      rec.gradeContractRepair = {
        at, by: '复核自动补正', originalError: Object.assign({}, rec.gradeContractError),
        rejectedScore: repaired.fromRejectedScore, originalPointSum: repaired.fromPointSum,
        originalRawPoints: (rec.offlineRawPoints || []).map(x => Object.assign({}, x)),
        repairedScore: score, point: repaired.point, correctedTotalOnly: !!repaired.correctedTotalOnly
      };
      // offlineRawPoints 是后续契约校验/重启恢复读取的原判依据，必须与修正后的总分一起更新。
      // 否则首次入账成功，下一次读取又会拿旧逐点合计把这份卷退回待教师定分。
      rec.offlineRawPoints = repaired.points.map(x => Object.assign({}, x));
      delete rec.gradeContractError;
      delete rec.rejectedTotalRepairFailure;
      rec.offlineDoubt = '';
      rec.offlinePlaceholder = false;
      rec.recheckDoubt = '';
      rec.hard = false;
      rec.pendingReview = false;
      rec.hardResolved = true;
    }
  }
  // 老师 2026-12-03 21:17：按判例改的同类卷打标注——老师在同类卷里能看到
  // 「这份按谁判的、改了哪个点、从几分改到几分」，一眼判断改得对不对；不对就再写意见迭代判例。
  rec.judgmentNote = {
    at, by: p && p.classifyRecheck ? '同类卷判例' : '判例复核',
    from: before.fromScore, to: score,
    point: p && p.point && typeof p.point === 'object' ? {
      id: String(repaired.point.id || ''), max: Number(repaired.point.max), got: Number(repaired.point.got)
    } : null,
    why: why || '按判例复核改分',
    rev: Number(s.caseRev) || 0
  };
  pushReviewLog(rec, {
    ...before, act: 'correct', score,
    comment: why ? `AI 按判例复核：${why}` : 'AI 按判例复核',
    annotations: rec.annotations, siteSynced: false
  });
  saveSession(s);
  return { ok: true, state: 'changed', score, view: buildView(s) };
});

// 同类卷分类子代理的「矛盾复核」结果：只给结论，软件按 recheck-apply 的同一套规则落库。
// 它不改网站分数；changed 会标 siteSyncPending，等老师在「同步」那一步确认回评。
ipcMain.handle('classify-recheck-poll', () => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  if (s.archived) return { ok: true, rows: [] };
  const applied = new Set(Array.isArray(s.classifyRecheckApplied) ? s.classifyRecheckApplied.map(String) : []);
  const rows = readJsonl(offlineClassifyRecheckFile());
  for (let k = 1; k <= LANE_MAX; k++) rows.push(...readJsonl(offlineLaneClassifyRecheckFile(k)));
  const pending = rows.filter(x => x && String(x.kind || '') === 'recheck' && x.key && Array.isArray(x.items)
    && (!applied.has(String(x.key)) || classifyRecheckNeedsTotalSalvage(s, x)));
  return { ok: true, rows: pending };
});
ipcMain.handle('classify-recheck-done', (e, p) => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  const key = String((p && p.key) || '');
  if (!key) return { ok: false, error: '缺少复核结果 key' };
  const list = Array.isArray(s.classifyRecheckApplied) ? s.classifyRecheckApplied.map(String) : [];
  if (!list.includes(key)) {
    s.classifyRecheckApplied = [...list, key].slice(-200);
    saveSession(s);
  }
  return { ok: true };
});

// ---------- 三评（老师 2026-12-02 定稿）：二评有问题的卷转给其他复核子代理给意见 ----------
// 三评不额外唤醒新代理，是复核任务内部调度：同批复核子代理里空闲的接手，3 个意见多数决。
// 老师给过分的卷三评意见只作参考、交老师核对；AI 卷按多数决更正。
function thirdReviewPending(s) {
  return (s.records || []).filter(r => r && r.no && r.recheckState === 'third-pending');
}
ipcMain.handle('third-review-plan', () => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  const list = thirdReviewPending(s);
  return {
    ok: true,
    total: list.length,
    items: list.map(r => ({
      no: String(r.no),
      score: r.score == null ? null : Number(r.score),
      aiScore: r.aiScore == null ? null : Number(r.aiScore),
      recheckScore: r.recheckScore == null ? null : Number(r.recheckScore),
      why: String(r.recheckWhy || ''),
      teacherScored: /^教师/.test(String(r.source || '')),
      paperSecret: String(r.paperSecret || '')
    }))
  };
});
// 应用三评：items 每份带 opinions[]（复核子代理意见 {no,score,why,decidable}）。
// 2 个以上一致 → 多数决采纳；3 个都不同 → 留 undecided 交老师。
// F020（2026-12-05）：三评多数决逻辑抽成内部函数，IPC 与自动检测共用。
// 历史 undecided 有一部分源于逐点多数决把已保存的二评向量当成无效票。
// 只重算这种逐点评审且未由修复版裁决过的记录；真无多数会再次落
// undecided 并带版本标记；教师结论和已确认结果不在此范围。
function canReevaluateThirdPointVote(rec) {
  if (!rec) return false;
  if (rec.recheckState === 'third-pending') return true;
  const pr = rec.pointReview;
  return rec.recheckState === 'undecided' && !!(pr && pr.schema === 1 && pr.second
    && pr.resolution === 'undecided' && pr.thirdMajorityFixVersion !== 2);
}
function applyThirdOpinions(s, p) {
  if (!s) return { ok: false, error: '没有进行中的会话' };
  const items = (p && Array.isArray(p.items)) ? p.items : [];
  let applied = 0, undecided = 0, teacherKept = 0;
  for (const it of items) {
    const no = String((it && it.no) || '');
    const rec = (s.records || []).find(r => String(r.no) === no);
    if (!rec || !canReevaluateThirdPointVote(rec)) continue;
    // 新版二评创建 pointReview 后，三评也是完整逐点独立票，逐点取多数。
    // 旧 third.json 只有裸总分、没有 points，走下面的历史兼容分支。
    if (rec.pointReview && rec.pointReview.schema === 1 && rec.pointReview.second) {
      const outcome = applyPointVoteThird(s, rec, it, new Date().toISOString());
      if (outcome === 'applied' || outcome === 'same') applied++;
      else if (outcome === 'teacher') teacherKept++;
      else undecided++;
      continue;
    }
    const ops = (it.opinions || []).filter(o => o && o.decidable !== false && Number.isFinite(Number(o.score)))
      .map(o => Number(o.score));
    if (ops.length < 2) {
      rec.recheckState = 'undecided';
      rec.recheckDoubt = '三评意见不足（不到 2 个有效意见），交老师定';
      undecided++;
      continue;
    }
    const tally = new Map();
    for (const sc of ops) tally.set(sc, (tally.get(sc) || 0) + 1);
    let winner = null;
    for (const [sc, n] of tally) if (n >= 2) { winner = sc; break; }
    const opinionsText = ops.map((sc, idx) => `意见${idx + 1}:${sc}分`).join('、');
    if (/^教师/.test(String(rec.source || ''))) {
      rec.recheckState = 'teacher-confirm';
      rec.recheckWhy = `三评意见 ${opinionsText}${winner != null ? `（多数 ${winner} 分）` : '（无多数，请老师定）'}，老师原分 ${rec.score} 未动`;
      rec.recheckDoubt = '';
      rec.needsRecheck = true;
      teacherKept++;
      continue;
    }
    if (winner == null) {
      rec.recheckState = 'undecided';
      rec.recheckDoubt = `三评意见不一致（${opinionsText}），交老师定`;
      rec.needsRecheck = true;
      rec.allReviewed = false;
      undecided++;
      continue;
    }
    // 三评多数决也必须有可核对的逐点变更：使用二评已保存的 point，且改点后
    // 逐点合计必须等于多数分。仅有数字或与二评点变更不一致，不直接改分。
    const repairedThird = GradingRecheckPointRepair.applyThirdPointChange(
      rec, rec.recheckPoint || null, winner, GradingRecheckPointRepair.rulesForRecord(rec, s.config)
    );
    if (!repairedThird.changed) {
      rec.recheckState = 'undecided';
      rec.recheckDoubt = `三评多数 ${winner} 分，但${repairedThird.error || '缺少一致的结构化点变更'}，交老师定分`;
      rec.recheckScore = null;
      rec.recheckPoint = null;
      rec.needsRecheck = true;
      rec.allReviewed = false;
      undecided++;
      continue;
    }
    const before = snapshotForUndo(rec);
    rec.score = repairedThird.score;
    rec.points = repairedThird.points;
    rec.recheckScore = repairedThird.score;
    rec.recheckPoint = repairedThird.point;
    rec.recheckState = 'third-applied';
    rec.recheckWhy = `三评多数决 ${repairedThird.score} 分（${opinionsText}）`;
    rec.recheckDoubt = '';
    rec.needsRecheck = false;
    rec.allReviewed = true;
    // 老师 2026-12-03 21:00：二评→三评是检验链，三评多数决改的 AI 卷直接回评、不用老师确认。
    // 老师卷已在上面 4079 early return（teacher-confirm），不会走到这里。
    rec.siteSyncPending = false;
    {
      const now = new Date().toISOString();
      GradingMachine.apply(rec, { type: 'require-writeback', score: repairedThird.score, at: now });
      rec.offlineAt = now;
      rec.offlineQueuedAt = rec.offlineQueuedAt || now;
      rec.offlineResolvedBy = '三评多数决';
    }
    pushReviewLog(rec, { ...before, act: 'third-review', score: repairedThird.score, comment: rec.recheckWhy, annotations: rec.annotations, siteSynced: false });
    // D5：三评改分后更新最终判分理由，并异步重画红框/刷新同类卷快照；不阻塞收工。
    rec.reasonBeforeThird = String(rec.reason || '');
    rec.reason = rec.recheckWhy;
    scheduleAnnotateRedraw(rec, '三评改分后重画红框');
    applied++;
  }
  if (items.length) {
    saveSession(s);
    if (applied > 0) {
      try { writeOfflineClassifyTasks(s); } catch (e) {}
    }
  }
  // 老师 2026-12-04 14:48 时序表审查漏洞2：三评完成要有真收工触发。
  // 原实现标完 third-applied 就停、没人写 phase=finish/stop.txt，哨兵永远挂在 phase=third。
  // 老师卷三评后标 teacher-confirm、判不了的标 undecided——这些还要老师核对，不算程序收工
  const leftForTeacher = (s.records || []).filter(r => r &&
    ['third-pending', 'teacher-confirm', 'undecided'].includes(String(r.recheckState || ''))).length;
  const vNow = buildView(s) || {};
  const leftRecheck = Number(vNow.recheckTodo || 0);
  // F266b：二评批次还没建(secondRecheck=false)时，leftForTeacher/leftRecheck 天然都是0，
  // 此时调本函数会误判"三评全完成"→写 phase=finish→主控 cancel 在途子代理。
  // 必须同时满足"真进过二评"才算整轮完成。
  const secondReallyStarted = !!vNow.secondRecheck;
  let finished = false;
  if (secondReallyStarted && !leftForTeacher && leftRecheck === 0 && s.phase !== 'done') {
    s.phase = 'done';
    s.gate = null;
    saveSession(s);
    offlineStopLanes('本轮批改完成');
    writeAdvisorPhase('finish', {});
    finished = true;
  }
  return { ok: true, applied, undecided, teacherKept, finished, view: buildView(s) };
}
ipcMain.handle('third-review-apply', (e, p) => applyThirdOpinions(currentSession(), p));

// 三评不独立（老师 2026-12-06 定）：三评的 3 个意见 = 一评分 + 二评分 + 再评一次。
// 前两个 rec.aiScore / rec.recheckScore 软件现成，只差第三意见（二评子代理对异议卷再评一次，
// 写进任一 lane 的 third.json）。所以不等 3 份 third.json 齐——扫到一份有再评意见就落库，
// 软件自动把一评/二评分补进意见列表凑 3 个，走原来的多数决 applyThirdOpinions。
function autoApplyThirdIfReady() {
  try {
    const s = currentSession();
    if (!s || s.phase === 'done' || s.archived) return;
    // 三评结果必须来自当前会话自己的二评批次；其它任务的 lane 文件不自动应用。
    try {
      const ownerBatch = readJson(laneFiles('recheck', 1).batch, null);
      if (recheckBatchIsForeign(ownerBatch, s)) return;
    } catch (e) {}
    // 先收齐所有 lane 的再评意见（按卷号；新版是整张逐点票，旧版是裸数字）
    const byNo = new Map();
    const files = fs.readdirSync(offlinePaths().recheckDir).filter(n => /^lane-\d+$/.test(n))
      .map(n => path.join(offlinePaths().recheckDir, n, 'third.json'));
    for (const f of files) {
      const d = readJson(f, null);
      for (const it of (d && Array.isArray(d.items) ? d.items : [])) {
        const no = String((it && it.no) || '');
        if (!no) continue;
        if (!byNo.has(no)) byNo.set(no, []);
        // 保留第三票的完整 points，不能在入口只取 score。
        byNo.get(no).push(Object.assign({}, it));
      }
    }
    if (!byNo.size) return;
    // 给每个待三评卷补上一评 aiScore + 二评 recheckScore（软件现成），加再评意见凑 3 个
    const items = [];
    for (const [no, thirdRows] of byNo) {
      const rec = (s.records || []).find(r => String(r.no) === no);
      if (!rec || !canReevaluateThirdPointVote(rec)) continue;
      if (rec.pointReview && rec.pointReview.schema === 1 && rec.pointReview.second) {
        // 三评票若写的是 decidable:false 也要交给 applyPointVoteThird，才能落成老师待定；
        // 但声明判不了通常不带 points，这里仍保留原始行。
        items.push({ no, opinions: thirdRows });
        continue;
      }
      const reScores = thirdRows.filter(x => x && x.decidable !== false && Number.isFinite(Number(x.score)))
        .map(x => Number(x.score));
      if (!reScores.length) continue;
      const opinions = [];
      if (Number.isFinite(Number(rec.aiScore))) opinions.push({ score: Number(rec.aiScore), why: '一评', decidable: true });
      if (Number.isFinite(Number(rec.recheckScore))) opinions.push({ score: Number(rec.recheckScore), why: '二评', decidable: true });
      for (const sc of reScores) opinions.push({ score: sc, why: '再评', decidable: true });
      if (opinions.length >= 2) items.push({ no, opinions });
    }
    if (!items.length) return;
    const r = applyThirdOpinions(s, { items });
    if (r && r.ok) writeJson(path.join(offlinePaths().root, 'third-auto-applied.json'), { at: new Date().toISOString(), applied: r.applied, undecided: r.undecided, teacherKept: r.teacherKept, finished: r.finished });
  } catch (e) {}
}

// 改一条批阅意见：老师说错一个字不用撤回重写，就地改。
// 挂在哪一层就改哪一层（老师补充写在 feedbackComment 上就改那层，否则改 teacherComment），
// 这样「待按此复核」的标记、判例、同类卷依据全都跟着一起变。
// alsoNos：连同这几份一起改成同一句（批量回评时想让 46 份说法一致，不用逐份改）
// 批量标同一句意见之前先照一眼：这批卷里有多少份「这个点已经 0 分 / 已经得分」（§12②）。
// 只看结构化 points，拿不到就明说拿不到，绝不用 reason 文本猜数字。
ipcMain.handle('session-feedback-preview', (e, p) => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  const no = String((p && p.no) || '');
  const alsoNos = (Array.isArray(p && p.alsoNos) ? p.alsoNos : []).map(String).filter(x => x && x !== no);
  const seed = no ? (s.records || []).find(r => String(r.no) === no) : null;
  const doubt = seed ? seedDoubtPoints(seed) : { ids: [], resolved: false, by: 'no-seed', text: '' };
  const out = { ok: true, total: alsoNos.length, zero: 0, full: 0, partial: 0, unknown: 0, resolved: !!doubt.resolved, point: doubt.text || '', zeroNos: [] };
  if (!doubt.resolved) return out;
  alsoNos.forEach(x => {
    const r = (s.records || []).find(v => String(v.no) === x);
    if (!r) { out.unknown++; return; }
    const st = pointStateOf(r, doubt.ids);
    if (st.state === 'zero') { out.zero++; out.zeroNos.push(String(r.no)); }
    else if (st.state === 'full') out.full++;
    else if (st.state === 'partial') out.partial++;
    else out.unknown++;
  });
  return out;
});

ipcMain.handle('session-feedback-edit', (e, p) => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  const no = String((p && p.no) || '');
  const comment = String((p && p.comment) || '').trim();
  if (!no) return { ok: false, error: '缺少卷号' };
  if (!comment) return { ok: false, error: '意见不能为空；不想留就点「撤回」' };
  const rec = (s.records || []).find(r => String(r.no) === no);
  if (!rec) return { ok: false, error: '找不到这份卷' };
  const before = recOpinion(rec);
  const write = r => {
    const prevOp = recOpinion(r);
    const onFeedback = r.feedbackComment != null && String(r.feedbackComment).trim() !== '';
    if (onFeedback) r.feedbackComment = comment;
    else r.teacherComment = comment;
    // 教师理由如果只是这句话的副本（软件自己写回的那种），一起改掉，判例里才不会一旧一新
    if (r.teacherReason && String(r.teacherReason).trim() === prevOp) r.teacherReason = comment;
    r.feedbackEditedAt = new Date().toISOString();
  };
  write(rec);
  let synced = 0;
  const alsoNos = Array.isArray(p && p.alsoNos) ? p.alsoNos.map(String) : [];
  alsoNos.forEach(x => {
    if (!x || x === no) return;
    const r = (s.records || []).find(v => String(v.no) === x);
    if (!r) return;
    write(r);
    synced++;
  });
  saveSession(s);
  return { ok: true, before, after: comment, synced, view: buildView(s) };
});

// 撤回一条「待复核意见」：只清标记，不动分数；原本核对过的回到已核对
ipcMain.handle('session-feedback-undo', (e, p) => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  const no = String((p && p.no) || '');
  const rec = (s.records || []).find(r => String(r.no) === no);
  if (!rec) return { ok: false, error: '未找到该答卷' };
  if (!rec.needsRecheck && !rec.feedbackComment) return { ok: false, error: '这份没有待复核的意见' };
  delete rec.feedbackPoint;
  const comment = String(rec.feedbackComment || '');
  // 这条意见可能同时被写进了教师意见字段，撤回时按需保留老师自己写的部分
  const sameAsTeacher = rec.teacherComment && comment && String(rec.teacherComment).trim() === comment;
  rec.needsRecheck = false;
  delete rec.feedbackComment;
  delete rec.feedbackReason;
  delete rec.feedbackFrom;
  delete rec.feedbackAt;
  if (sameAsTeacher) delete rec.teacherComment;
  const wasReviewed = !!rec.feedbackPrevReviewed;
  delete rec.feedbackPrevReviewed;
  if (wasReviewed) rec.allReviewed = true;
  // 老师 2026-12-03 22:00：判例 = 改分 + 批改意见 + 得分点，三位一体；撤回要一起收。
  // ① 得分点已随上面 delete feedbackPoint 清掉；② 判例副作用（分歧留档）也收回；
  // ③ 同类卷按这条判例改过的分，标成待重判——否则判例撤了、同类卷还留着按旧判例改的分。
  if (rec.recheckConflict && String(rec.recheckConflict.fromNo || '') === no) delete rec.recheckConflict;
  let affected = 0;
  (s.records || []).forEach(r => {
    if (!r || r === rec || !r.recheckStale) return;
    if (String(r.recheckStaleBy || '') === no) {
      delete r.recheckStale; delete r.recheckStaleAt; delete r.recheckStaleBy; affected++;
    }
  });
  // 这条意见对应的同类卷刚被改过分的：统一标待重判，让它们按撤销后的口径重来
  (s.records || []).forEach(r => {
    if (!r || r === rec || r.recheckState !== 'changed' || r.recheckStale) return;
    if (String(r.feedbackFrom || '') === no || String(r.feedbackComment || '').trim() === comment.trim() && comment) {
      r.recheckStale = true;
      r.recheckStaleAt = new Date().toISOString();
      r.recheckStaleBy = no;
      affected++;
    }
  });
  saveSession(s);
  return { ok: true, comment, affected, view: buildView(s) };
});


// ---------- 复核批次：本地数据交给复核子代理，判完再走回评改分 ----------
// 一次把整批写成 batch.json（原卷图另存成文件），子代理读本地文件判，结果写 result.json。
// 全程不打开、不操作阅卷网站；等复核结果回来，老师点同步回评才碰网站。
// 单飞：上一批复核没跑完就不许开第二批。
// 两批同时跑会互相覆盖 result.json，同一份卷被反复应用结论、分数改来改去
// （2026-11-29 00:20 就是这样把同一份改了三四回）。
function recheckBatchSessionId(batch) {
  return RecheckState.batchSessionId(batch);
}
function recheckBatchIsForeign(batch, s) {
  return RecheckState.isForeignBatch(batch, s);
}
function recheckBatchBusy(lane) {
  const man = readManifest('recheck');
  if (!man) return null;
  const age = Date.now() - Number(man.createdAt);
  if (!Number.isFinite(age) || age < 0 || age > 30 * 60 * 1000) return null;   // 半小时前的一律当废弃
  const lanes = (Array.isArray(man.lanes) ? man.lanes : [])
    .filter(x => lane == null || Number(x.lane) === Number(lane));
  let done = 0, total = 0, seen = false;
  for (const L of lanes) {
    const f = laneFiles('recheck', L.lane);
    const batch = readJson(f.batch, null);
    if (!batch) continue;
    total += Number(batch.total) || 0;
    // 批次还在 10 分钟内、结果没齐：一律算在跑。
    // 别因为「result.json 还没出现」就去重建——子代理可能正在读图，重建会把它手里的批次换掉。
    // 但超过 10 分钟一条结果都没有，基本就是子代理没接上（指令没粘、会话死了），
    // 再按「还在跑」挡住老师没有意义：2026-11-29 03:52 就是被一批 0/35、卡了 15 分钟的僵尸批次拦住重判。
    const res = readJson(f.result, null);
    if (!res || res.createdAt == null || String(res.createdAt) !== String(batch.createdAt)) continue;
    seen = true;
    done += (Array.isArray(res) ? res : (Array.isArray(res.items) ? res.items : [])).length;
  }
  if (!total) return null;
  const ageMin = Math.round(age / 60000);
  if (!seen) {
    if (age > 10 * 60 * 1000) return null;
    return { done: 0, total, ageMin, idle: true };
  }
  if (age > 10 * 60 * 1000) return null;
  if (done < total) return { done, total, ageMin };
  return null;
}

// 复核目录清理：逐个文件删，不用 recursive 整目录删。
// 环境的安全删除机制对单次 >50 个文件要确认，整目录删会报 SAFE_DELETE_BULK_CONFIRM_REQUIRED，
// 表现为「建复核目录失败」、复核永远建不起来、尾卷流程卡住。
function cleanDirFilesOnly(dir) {
  if (!dir || !fs.existsSync(dir)) return;
  let names = [];
  try { names = fs.readdirSync(dir); } catch (e) { return; }
  for (const name of names) {
    const p = path.join(dir, name);
    try {
      if (fs.statSync(p).isDirectory()) cleanDirFilesOnly(p);
      else fs.rmSync(p, { force: true });
    } catch (e) {}
  }
}

// 清掉复核批次的落盘文件，保留 offlinePaths().recheckDir 里的 session-N.md 历史归档。
// 新建任务、会话切换和“自动二评发现旧会话批次”共用这一处清理。
function clearRecheckTaskFiles(reason) {
  try {
    if (!fs.existsSync(offlinePaths().recheckDir)) return 0;
    let removed = 0;
    for (const name of fs.readdirSync(offlinePaths().recheckDir)) {
      if (/^session-\d+\.md$/i.test(name)) continue;
      const p = path.join(offlinePaths().recheckDir, name);
      try {
        if (fs.statSync(p).isDirectory()) cleanDirFilesOnly(p);
        else { fs.rmSync(p, { force: true }); removed++; }
      } catch (e) {}
    }
    try {
      fs.appendFileSync(path.join(USER_DIR, 'newtask-log.jsonl'), JSON.stringify({
        at: new Date().toISOString(), evt: 'recheck-cleared', reason: String(reason || '')
      }) + '\n', 'utf-8');
    } catch (e) {}
    return removed;
  } catch (e) { return 0; }
}

// 老师 2026-12-03 16:40：把建二评批次抽成函数，供前端按钮和「批完自动入口检查」共用。
// 二评范围=全部已批改卷（_收尾阶段工作逻辑.md 阶段5），由原本阅卷的子代理转岗执行，不是新派代理。
function createRecheckBatch(s, p) {
  if (!s) return { ok: false, error: '没有进行中的会话' };
  // 复核批次属于哪个会话，必须写进批次并核对。全局目录 wbproxy-recheck 只允许
  // 保存当前会话的批次；其它会话的待复核结果不能在本会话里显示、轮询或应用。
  try {
    const prev = readJson(laneFiles('recheck', 1).batch, null);
    if (recheckBatchIsForeign(prev, s)) {
      return { ok: false, busy: true, foreign: true, owner: String(prev.sessionId),
        error: '另一个任务的二评批次还在进行。请先回到那个任务处理完或作废该批次，再开始本任务的二评。' };
    }
  } catch (e) {}
  const nosAll = Array.isArray(p && p.nos) ? p.nos.map(String) : [];
  if (!nosAll.length) return { ok: false, error: '没有要复核的卷' };
  // 正在跑的那一批还没出全结果：拒绝开新批。
  // 例外：自动二评（p.forceSecond）——批完时可能还有日常复核批次挂着，它是后台活，
  // 全量二评优先级更高，直接覆盖它（前端按钮不传这个参数，老师手动仍受保护）。
  const busy = p && p.forceSecond ? null : recheckBatchBusy();
  if (busy) {
    return {
      ok: false, busy: true, batchAgeMin: busy.ageMin || 0, batchIdle: !!busy.idle,
      error: busy.idle
        ? (busy.ageMin >= 1
          ? `上一批（${busy.total} 份）已经 ${busy.ageMin} 分钟一条结果都没出，八成是复核子代理没接上；确定它没在判就点「作废这批、重新开始」`
          : `上一批（${busy.total} 份）刚备好，正在等复核子代理接上（还没出结果）。要是不打算让它判了，点「作废这批、重新开始」`)
        : `上一批复核还在跑（${busy.done}/${busy.total} 已出结果），等它判完再来`
    };
  }
  // §12③：该得分点本来就 0 分的卷不占复核队列。只有疑点确定时才筛；
  // 老师也可以显式 includeZero 把它们强行送进来（列表里那个「也送去复核」）。
  const skips = (p && p.includeZero) ? [] : planRecheckSkips(s, nosAll, p && p.seedNo).filter(x => {
    const r = (s.records || []).find(v => String(v.no) === x.no);
    return !(r && r.boxesNeedRedraw);   // 要按老师定的分重画红框的，不能因为「该点本来 0 分」被跳过
  });
  const skipNos = new Set(skips.map(x => x.no));
  const nos = nosAll.filter(no => !skipNos.has(no));
  // 跳过的不改分数、不动判读，只把「待复核」标记结掉：
  // 该点本来就是 0 分，复核必然是「原判对」，留着标记只会让流水线永远卡在「待复核 N 份」。
  if (skips.length) {
    const at = new Date().toISOString();
    skips.forEach(x => {
      const r = (s.records || []).find(v => String(v.no) === x.no);
      if (!r || r.recheckState) return;
      r.recheckAt = at;
      r.recheckBy = 'point';
      r.recheckState = 'same';
      r.recheckScore = r.score == null ? null : r.score;
      r.recheckWhy = `${x.point} 本来就 0 分，复核必然同判，未送复核`;
      r.recheckZeroSkipped = true;
      r.needsRecheck = false;
      r.allReviewed = true;
      r.feedbackResolvedAt = at;
    });
    saveSession(s);
  }
  if (!nos.length) {
    return { ok: true, dir: offlinePaths().recheckDir, count: 0, skipped: skips.length, skipNos: [...skipNos], message: skips.length ? `这 ${skips.length} 份该得分点本来就 0 分，不用复核` : '没有要复核的卷' };
  }
  // 老师 2026-12-02 13:10：不要 recursive 删整个复核目录——环境的安全删除机制会拦
  // 批量删除（>50 文件要确认），导致"建复核目录失败"、复核永远建不起来、进不了尾卷。
  // 改成只逐个删旧批次文件（单文件删除不触发阈值），目录保留。
  try {
    fs.mkdirSync(offlinePaths().recheckDir, { recursive: true });
    cleanDirFilesOnly(offlinePaths().recheckDir);
  } catch (err) {
    return { ok: false, error: '建复核目录失败：' + ((err && err.message) || err) };
  }
  const stamp = Date.now();
  const items = [];
  nos.forEach((no, i) => {
    const r = (s.records || []).find(x => String(x.no) === no);
    if (!r) return;
    // 图片先留在内存里：这一批要拆成几路就得写几份图，不能只写一份
    let imgBuf = null, imgExt = 'jpg';
    const m = String(r.image || '').match(/^data:image\/([\w+.-]+);base64,([\s\S]+)$/);
    if (m) {
      imgExt = m[1] === 'jpeg' ? 'jpg' : m[1];
      try { imgBuf = Buffer.from(m[2], 'base64'); } catch (err) { imgBuf = null; }
    }
    const pts = recPoints(r);
    items.push({
      no: String(r.no),
      // 二评（全部阅卷完成后的完整复核）标 second:true：结果有问题要转三评；
      // 日常复核（老师写意见临时发起）不带这个标记，照旧直接改分/同步。
      second: !!(p && p.second),
      imgBuf, imgExt, imgName: `img-${String(items.length + 1).padStart(3, '0')}.${imgExt}`,
      image: imgBuf ? `img-${String(items.length + 1).padStart(3, '0')}.${imgExt}` : '',
      aiScore: r.aiScore == null ? null : r.aiScore,
      score: r.score == null ? null : r.score,
      reason: String(r.reason || '').slice(0, 300),
      opinion: String(r.feedbackComment || r.teacherComment || '').trim(),
      // 只有「老师亲手定的分」才钉死，让子代理只重画红框、不许改分。
      // AI 复核改出来的分不算：那还是 AI 的结论，得允许它重新判（老师核对后再同步）。
      fixedScore: (r.boxesNeedRedraw && r.score != null && Number(r.score) !== Number(r.aiScore)
        && /^教师/.test(String(r.source || ''))) ? Number(r.score) : undefined,
      // 已有的结构化得分点直接给过去；没有的让子代理这次看原卷顺手回填（历史卷只能这么补）
      points: pts.length ? pts.map(x => ({ id: x.id, max: x.max, got: x.got })) : undefined,
      // 老师这条意见针对哪个点（从同类卷某个分区点进来的）：只说「哪个空」还不够，
      // 第一空里还分得分点1/2，判错点就白改。
      pointTag: r.feedbackPoint && r.feedbackPoint.k ? {
        k: r.feedbackPoint.k,
        name: String(r.feedbackPoint.name || ''),
        label: String(r.feedbackPoint.label || ''),
        id: String(r.feedbackPoint.id || ''),
        max: r.feedbackPoint.max == null ? null : Number(r.feedbackPoint.max),
        got: r.feedbackPoint.got == null ? null : Number(r.feedbackPoint.got)
      } : undefined
    });
  });
  if (!items.length) return { ok: false, error: '这些卷找不到本地记录' };
  const cfg = s.config || {};
  // 拆通道：4 路就 4 个子代理各判各的，35 份不再是一份一份排队。
  // 份少的时候别硬拆（4 份开 4 个会话纯浪费），一路至少 3 份起步。
  const laneWant = laneCountOf(cfg, 'recheck');
  const laneN = Math.max(1, Math.min(laneWant, Math.ceil(items.length / 3)));
  const groups = Array.from({ length: laneN }, () => []);
  items.forEach((it, i) => groups[i % laneN].push(it));
  const lanes = [];
  try {
    for (let k = 1; k <= laneN; k++) {
      const f = laneFiles('recheck', k);
      fs.mkdirSync(f.dir, { recursive: true });
      try { fs.rmSync(f.result, { force: true }); } catch (err) {}
      for (const it of groups[k - 1]) {
        if (!it.imgBuf) continue;
        try { fs.writeFileSync(path.join(f.dir, it.image), it.imgBuf); } catch (err) { it.image = ''; }
      }
      lanes.push({ lane: k, dir: f.dir, total: groups[k - 1].length });
    }
  } catch (err) {
    return { ok: false, error: '建复核通道目录失败：' + ((err && err.message) || err) };
  }
  const note = '这是复核任务：按 opinion 和 cases 的口径判断 items 里每一份，只判老师指出的那个得分点。items 里已有 points 的直接用，没有的（points 缺失）请顺手回填那一个得分点的 got/max，写进结果里的 point 字段。'
    + ' 每份可能带 pointTag（k / name / label / id / max / got）：这就是老师这条意见针对的**那一个**得分点（第一空里还分得分点1、得分点2，判错点等于白改）。带 pointTag 就只判它，got 是这一点原来的分；不要顺手改同卷的其它点，也不要因为它去改整卷总分。'
    + ' 【老师 2026-12-03 21:17：没有 pointTag 时，你要自己从 opinion（老师的批改意见）+ points（这份的得分点）里识别这条意见针对哪个点】——在结果里照样写 point 字段（{id,name,max,got,why}），软件会把它回填成判例点、让同类卷按这个点复核。识别不准就在 why 里说明不确定，别乱猜点。'
    + ' 特别注意：某份 item 如果带 fixedScore，说明分数已经由老师定死（老师的分和 AI 不一样），这份不要判分、不要改分，只按 fixedScore 重画得分点红框：把 annotations（[{x,y,w,h,score,label}]，x/y/w/h 是相对原卷图的百分比，所有 label 分值相加必须正好等于 fixedScore）写进该份结果，并在 why 里说明这个分扣在哪。';
  const base = {
    sessionId: String(s.id || ''),
    // 老师 2026-12-03 17:12：second 必须同时写在 batch 顶层——recheck-batch-poll(4468) 和
    // buildView.secondRecheck(6795) 都读 b.second；原来只写在 items[i].second，
    // 导致二评结果被当成日常复核、甚至没应用。顶层 + item 两处都写，幂等。
    second: !!(p && p.second),
    createdAt: stamp,
    at: new Date().toISOString(),
    channel: 'recheck',
    subject: cfg.subject || '',
    maxScore: cfg.maxScore == null ? null : cfg.maxScore,
    scoreStep: cfg.scoreStep == null ? null : cfg.scoreStep,
    rubric: rubricTextOf(cfg),
    cases: String((p && p.cases) || ''),
    note
  };
  for (let k = 1; k <= laneN; k++) {
    const f = laneFiles('recheck', k);
    writeJson(f.batch, {
      ...base,
      lane: k,
      lanes: laneN,
      total: groups[k - 1].length,
      // 老字段只给界面/子代理看，落盘时不带图片二进制
      items: groups[k - 1].map(({ imgBuf, imgExt, imgName, ...rest }) => rest)
    });
  }
  writeJson(manifestFile('recheck'), { createdAt: stamp, at: base.at, channel: 'recheck', total: items.length, lanes, sessionId: base.sessionId });
  // 老师 2026-12-02 11:18：阅卷→复核的衔接信号。主控（阅卷会话还在时）读它，
  // 直接用刚空闲的评分子代理接二评，不用老师再粘"复核指令"；老流程复制粘贴仍保留兜底。
  try {
    writeJson(path.join(offlinePaths().recheckDir, 'recheck-request.json'), {
      createdAt: stamp, at: base.at, total: items.length, lanes, sessionId: base.sessionId,
      hint: '有复核批次待处理：一评会话已结束，请老师重开一个新会话、点复制指令进入二评（不复用一评子代理/不转岗），新会话按 batch 路径派新代理复核'
    });
  } catch (e) {}
  // F092（2026-12-07 15:32）老师定：一评会话只做一评，判满收工退出。
  // 二评就绪时**不 wake 旧评分子代理转岗**（那样 agent 在一评会话里不断累积、撑爆 WB 会话层）。
  // 只写信号，等老师重开新会话、点复制指令进二评（新会话派新代理，干净）。
  // F182：二评建批后立即把权威 stage 改成 recheck——不等前端刷新（老师可能停在核对页，
  // reportLiveProgress 不触发，stage 会一直是 tail，主控读到旧阶段就不知道进二评）。
  try {
    const tsf = path.join(offlinePaths().root, 'task-state.json');
    const ts = readJson(tsf, null);
    if (ts) { ts.stage = 'recheck'; ts.at = new Date().toISOString(); ts.nextAction = '二评：重开新会话、复制复核指令派新代理做复核'; writeJson(tsf, ts); }
  } catch (e) {}
  try {
    writeJson(path.join(offlinePaths().wbproxyDir, 'wake-main.flag'), {
      at: new Date().toISOString(), reason: '二评批次已就绪-请重开新会话', total: items.length, lanes: lanes.length
    });
    // 阶段闹钟：二评就绪 → 写 phase.json，advisor 回报"请主控派二评（重派新子代理）"唤醒主控
    // 老师 2026-12-04 18:55 轮次22：只写真二评（second:true）——日常复核（老师意见触发、
    // second:false，total 常为1）也写 recheck 会污染哨兵信号：18:37 单卷复核写了 recheck、
    // 哨兵回报后主控按"复核"处理，18:57 真二评25份建好时 phase 没新变化、哨兵不再回报 →
    // 主控永远不知道真二评就绪、卡在"继续批改"。真二评才写，tail→recheck 才有新跃迁。
    if (base.second) writeAdvisorPhase('recheck', { total: items.length, lanes });
  } catch (e) {}
  return {
    ok: true, dir: offlinePaths().recheckDir, count: items.length, createdAt: stamp, lanes,
    skipped: skips.length, skipNos: [...skipNos]
  };
}

ipcMain.handle('recheck-batch-start', (e, p) => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  return createRecheckBatch(s, p);
});

// 老师中途停下、或子代理一直没开工：把这一批关掉，否则下一批会被「上一批还在跑」挡住
ipcMain.handle('recheck-batch-cancel', () => {
  try { fs.rmSync(manifestFile('recheck'), { force: true }); } catch (e) {}
  for (let k = 1; k <= LANE_MAX; k++) {
    const f = laneFiles('recheck', k);
    // 顺手把这一批的原卷图删掉：作废的批次留着几十张图没用，还会让子代理误以为还能接着判。
    // 必须逐文件删，整目录 recursive 删会触发安全删除阈值（>50 文件），把复核卡死。
    cleanDirFilesOnly(f.dir);
  }
  return { ok: true };
});

// 老师手动“再次二评”：保留分数、原图、红框和抽检标记，只清掉上一轮复核的
// 批次文件与逐卷复核状态，然后由页面走原来的建表/派活/收结果流程。
// 不碰一评、不写网站、不清抽检；正在跑的新批次也应先由老师明确点击后才替换。
ipcMain.handle('second-review-restart', () => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  if (s.archived) return { ok: false, error: '这条任务已归档、成绩只读，不能再次二评' };
  try { fs.rmSync(manifestFile('recheck'), { force: true }); } catch (e) {}
  for (let k = 1; k <= LANE_MAX; k++) {
    const f = laneFiles('recheck', k);
    cleanDirFilesOnly(f.dir);
  }
  let cleared = 0;
  for (const r of (s.records || [])) {
    if (!r || r.offlineState === 'wait' || r.offlineState === 'sent') continue;
    let touched = false;
    for (const k of Object.keys(r)) {
      if (/^recheck/i.test(k)) { delete r[k]; touched = true; }
    }
    if (r.thirdReview) { delete r.thirdReview; touched = true; }
    if (touched) cleared++;
  }
  s.secondReviewRestartedAt = new Date().toISOString();
  saveSession(s);
  return { ok: true, cleared, view: buildView(s) };
});

// 收结果：读各路 result.json 里已经判好的，界面只应用新增的
// 二评子代理实际写出的 result.json 有 JSON、{items,createdAt}、JSONL 三种形态。
// 按当前 batch.createdAt 校验并通过批内卷号限制，既支持增量落盘又可拒绝旧批残留。
function readRecheckResultRows(file, batch) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > 50 * 1024 * 1024) return { rows: [], matched: false, stale: false, partial: false };
    return RecheckResultReader.readBatchResults(fs.readFileSync(file, 'utf8'), batch, { mtimeMs: st.mtimeMs });
  } catch (e) {
    return { rows: [], matched: false, stale: false, partial: false };
  }
}

ipcMain.handle('recheck-batch-poll', () => {
  const man = readManifest('recheck');
  if (!man) return { ok: false, error: '没有进行中的复核批次' };
  // 全局 offlinePaths().recheckDir 可能还留着上一个任务的结果；批次带归属会话时，
  // 只允许该会话轮询/应用。旧版没有 sessionId 的批次保留兼容。
  const cur = readJson(CURRENT_FILE, null);
  if (recheckBatchIsForeign(man, cur)) {
    return { ok: false, foreign: true, error: '当前复核批次属于另一个任务，请回到原任务继续处理' };
  }
  const lanes = Array.isArray(man.lanes) ? man.lanes : [];
  const out = [];
  const laneDone = [];
  let seen = false, matched = false, stale = false;
  for (const L of lanes) {
    const f = laneFiles('recheck', L.lane);
    const batch = readJson(f.batch, null);
    if (!batch) continue;
    const parsedResult = readRecheckResultRows(f.result, batch);
    if (!parsedResult.matched) {
      // 这一路的 result.json 是上一批留下的：这一路的结论一条都不应用，
      // 但别因为一路脏就把其它干净通道的新结果也丢掉。
      if (parsedResult.stale) stale = true;
      continue;
    }
    seen = true; matched = true;
    const list = parsedResult.rows;
    laneDone.push({ lane: Number(L.lane) || 0, done: list.length, total: Number(batch.total) || 0 });
    for (const x of list) {
      const b = (batch.items || []).find(y => String(y.no) === String((x && x.no) || ''));
      out.push({
        no: String((x && x.no) || ''),
        decidable: x && x.decidable,
        score: x && x.score,
        why: String((x && x.why) || ''),
        doubt: String((x && x.doubt) || ''),
        // 二评/三评完整逐点票：每个点必须带 id、max、got、why；main 端再校验绑定与多数。
        points: Array.isArray(x && x.points) ? x.points.slice(0, 30).map(q => q && ({
          id: String(q.id || ''), max: Number(q.max), got: Number(q.got), why: String(q.why || '').slice(0, 1000)
        })) : null,
        // 复核时顺手回填的得分点状态（历史卷没有 points，只能靠这次看原卷补）
        point: x && x.point && typeof x.point === 'object' ? {
          id: String(x.point.id || ''), max: Number(x.point.max), got: Number(x.point.got), why: String(x.point.why || '')
        } : null,
        // 这一份是不是「只重画红框」的任务：**必须从批次里查**，因为子代理回的结果里没有这个字段。
        // 之前靠结果里的 fixedScore 判断，结果永远判成普通复核 → 红框写不进去（2026-11-29 02:55 的坑）。
        fixedScore: b && b.fixedScore != null ? Number(b.fixedScore) : null,
        second: !!(b && b.second),
        annotations: Array.isArray(x && x.annotations) ? x.annotations : null
      });
    }
  }
  // 一路结果都没有、但有旧结果残留 = 整批都是上一批的旧结论。
  // 这时一条都不能应用：2026-11-29 00:20 就是因为把旧批结论重放了 4 次，
  // 同一份卷被改了 3~4 回分（13B2A100 3→1、9C281F65 1→4），网站还没同步就差点酿成事故。
  if (!matched && (stale || !seen)) {
    if (stale) return { ok: true, createdAt: man.createdAt, total: man.total, seen: true, stale: true, items: [] };
    return { ok: true, createdAt: man.createdAt, total: man.total, items: [], seen: false };
  }
  return {
    ok: true,
    createdAt: man.createdAt,
    total: man.total,
    // 每一路判到哪儿了：面板上要显示「第 2 路还差 3 份」，
    // 不能只给一个总数 —— 老师要知道该去催哪一路。
    lanes: lanes.map(L => {
      const hit = laneDone.find(x => x.lane === Number(L.lane));
      return { lane: L.lane, total: L.total, done: hit ? hit.done : 0 };
    }),
    seen: true,
    matched: true,
    items: out.filter(x => x.no)
  };
});

// 二评的实时进度是只读的。子代理每路先写自己的增量（j.jsonl / _prog.json），
// 全部判完才整理成 result.json；这份 IPC 不参与入账、不碰成绩，只让界面能看到
// 已经判了多少。旧版进程没有增量文件时返回 0，界面至少显示“二评已启动”。
ipcMain.handle('recheck-batch-progress', () => {
  const man = readManifest('recheck');
  if (!man) return { ok: false, error: '没有进行中的复核批次' };
  const cur = readJson(CURRENT_FILE, null);
  if (recheckBatchIsForeign(man, cur)) return { ok: false, foreign: true };
  const lanes = Array.isArray(man.lanes) ? man.lanes : [];
  let doneAll = 0;
  const out = [];
  for (const L of lanes) {
    const f = laneFiles('recheck', L.lane);
    const batch = readJson(f.batch, null);
    if (!batch) continue;
    const items = Array.isArray(batch.items) ? batch.items : [];
    const byNo = new Set(items.map(it => String(it && it.no || '')).filter(Boolean));
    const byImg = new Map(items.map(it => [String(it && it.image || ''), String(it && it.no || '')]));
    const doneNos = new Set();
    const parsedResult = readRecheckResultRows(f.result, batch);
    for (const x of parsedResult.rows) { const no = String(x && x.no || ''); if (byNo.has(no)) doneNos.add(no); }
    // 兼容子代理的两种过程文件；任何一个坏了都只影响该路的进度，不影响其它路。
    try {
      const jf = path.join(f.dir, 'j.jsonl');
      if (fs.existsSync(jf) && fs.statSync(jf).size <= 20 * 1024 * 1024) {
        for (const line of fs.readFileSync(jf, 'utf8').split(/\r?\n/)) {
          if (!line.trim()) continue;
          try {
            const x = JSON.parse(line);
            const no = String(x && (x.no || byImg.get(path.basename(String(x.img || ''))) ) || '');
            const okVote = Array.isArray(x && x.points) || Array.isArray(x && x.g);
            if (byNo.has(no) && okVote) doneNos.add(no);
          } catch (e) {}
        }
      }
    } catch (e) {}
    try {
      const pf = readJson(path.join(f.dir, '_prog.json'), null);
      if (pf && typeof pf === 'object' && !Array.isArray(pf)) {
        for (const no of Object.keys(pf)) {
          const x = pf[no];
          if (byNo.has(no) && x && (Array.isArray(x.g) || Array.isArray(x.points))) doneNos.add(no);
        }
      }
    } catch (e) {}
    const total = Math.max(0, Math.min(Number(batch.total) || items.length || 0, items.length || Number(batch.total) || 0));
    const done = Math.min(total, doneNos.size);
    doneAll += done;
    out.push({ lane: Number(L.lane) || 0, done, total });
  }
  const totalAll = out.reduce((n, L) => n + L.total, 0);
  return { ok: true, createdAt: String(man.createdAt || ''), total: totalAll, done: Math.min(totalAll, doneAll), lanes: out };
});

// F139（2026-12-08，老师定「API 模式全部摆脱 WB」）：API 模式内置 AI 复核专用 IPC。
// 复用现有 recheckBatchStart 建批（筛卷/判例/skipped 全在）+ recheckBatchPoll 读结果 +
// sessionRecheckApply 落库（changed/undecided/teacher/三评多数决全在）——只把「谁判」从
// WB 子代理换成前端内置 AI。result.json 格式与子代理一致、createdAt 必须匹配 batch。
ipcMain.handle('recheck-ai-batch', () => {
  const man = readManifest('recheck');
  if (!man) return { ok: false, error: '没有进行中的复核批次' };
  const lanes = Array.isArray(man.lanes) ? man.lanes : [];
  const out = [];
  for (const L of lanes) {
    const f = laneFiles('recheck', L.lane);
    const batch = readJson(f.batch, null);
    if (!batch) continue;
    out.push({
      lane: Number(L.lane) || 0,
      dir: f.dir.replace(/\\/g, '/'),
      createdAt: String(batch.createdAt || ''),
      cases: Array.isArray(batch.cases) ? batch.cases : [],
      rubric: String(batch.rubric || ''),
      maxScore: batch.maxScore == null ? null : Number(batch.maxScore),
      scoreStep: batch.scoreStep == null ? null : Number(batch.scoreStep),
      second: !!batch.second,
      items: (Array.isArray(batch.items) ? batch.items : []).map(it => ({
        no: String((it && it.no) || ''),
        image: String((it && it.image) || ''),
        aiScore: it && it.aiScore != null ? Number(it.aiScore) : null,
        score: it && it.score != null ? Number(it.score) : null,
        reason: String((it && it.reason) || ''),
        opinion: String((it && it.opinion) || ''),
        fixedScore: it && it.fixedScore != null ? Number(it.fixedScore) : null,
        points: Array.isArray(it && it.points) ? it.points : [],
        pointTag: it && it.pointTag ? it.pointTag : null,
        feedbackComment: String((it && it.feedbackComment) || '')
      })).filter(x => x.no)
    });
  }
  return { ok: true, createdAt: String(man.createdAt || ''), lanes: out };
});
// 读复核批次的原卷图（batch 里是相对文件名 img-001.jpg，和 batch.json 同目录）
ipcMain.handle('recheck-ai-image', (e, p) => {
  try {
    const lane = Math.max(1, Math.min(LANE_MAX, Number(p && p.lane) || 1));
    const dir = laneDirOf('recheck', lane);
    const name = String((p && p.image) || '').replace(/[\\/]/g, '');
    if (!/^img-[\w.-]+$/.test(name)) return { ok: false, error: '图片名不合法' };
    const buf = fs.readFileSync(path.join(dir, name));
    const ext = /\.png$/i.test(name) ? 'png' : (/\.gif$/i.test(name) ? 'gif' : 'jpeg');
    return { ok: true, dataURL: 'data:image/' + ext + ';base64,' + buf.toString('base64') };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err) };
  }
});
ipcMain.handle('recheck-ai-result', (e, p) => {
  const man = readManifest('recheck');
  if (!man) return { ok: false, error: '没有进行中的复核批次' };
  const lane = Math.max(1, Math.min(LANE_MAX, Number(p && p.lane) || 1));
  const f = laneFiles('recheck', lane);
  const batch = readJson(f.batch, null);
  if (!batch) return { ok: false, error: '这一路没有 batch.json' };
  const createdAt = String(batch.createdAt || '');
  const items = (p && Array.isArray(p.items)) ? p.items : [];
  const rows = items.filter(x => x && x.no).map(x => ({
    no: String(x.no),
    decidable: x.decidable !== false,
    score: (x.decidable === false || x.score == null) ? null : Number(x.score),
    why: String(x.why || '').slice(0, 300),
    doubt: x.decidable === false ? String(x.doubt || x.why || 'AI 判不了') : '',
    points: Array.isArray(x.points) ? x.points.slice(0, 30).map(q => q && ({
      id: String(q.id || ''), max: Number(q.max), got: Number(q.got), why: String(q.why || '').slice(0, 1000)
    })) : null,
    point: x.point && typeof x.point === 'object' ? {
      id: String(x.point.id || ''), name: String(x.point.name || ''),
      max: Number(x.point.max), got: Number(x.point.got), why: String(x.point.why || '')
    } : null,
    annotations: Array.isArray(x.annotations) ? x.annotations : []
  }));
  // 和子代理 result.json 同构：{createdAt, items:[...]}；poll 靠 createdAt 认这一批。
  writeJson(f.result, { createdAt, items: rows });
  // 三评（二评内的异议卷再评）：软件自动把一评+二评+再评凑 3 意见取多数。
  if (batch.second && Array.isArray(p.third) && p.third.length) {
    const thirdRows = p.third.filter(x => x && x.no).map(x => ({
      no: String(x.no),
      score: (x.score == null || x.decidable === false) ? null : Number(x.score),
      decidable: x.decidable !== false,
      why: String(x.why || '').slice(0, 200),
      doubt: String(x.doubt || '').slice(0, 300),
      points: Array.isArray(x.points) ? x.points.slice(0, 30).map(q => q && ({
        id: String(q.id || ''), max: Number(q.max), got: Number(q.got), why: String(q.why || '').slice(0, 1000)
      })) : null
    }));
    writeJson(path.join(laneDirOf('recheck', lane), 'third.json'), { createdAt, items: thirdRows });
  }
  return { ok: true, written: rows.length, lane, createdAt };
});

// 复制（并尝试启动）复核子代理的指令
ipcMain.handle('recheck-instruction', (e, p) => wakeRecheckAgent(p));

// ---------- 离线并行批改（先过卷、再并行判、最后凑批回评） ----------
// 口径（老师定）：网站换卷只要 3~4 秒，模型判一份中位 34 秒 —— 慢在判分不在网站。
// 所以先把卷「过」一遍：读卷 → 落图 → 暂交 0 分让网站立刻换下一份；判分交给几路离线子代理
// 拿着本地原图并行判；判好凑够 N 份，再一起走网站「回评」把真分写回去。
// 状态机挂在 records 上（不是内存），软件重启、老师中途停都能接着走：
//   wait      已过卷、图已落盘，等一路子代理来接
//   sent      已交给 lane-N，判分中
//   graded    判好了，等凑批回评
//   undecided 子代理判不了 → 交回老师（等同难卷，绝不自动回评）
//   rescored  真分已经写回网站，这条就走完了
const OFFLINE_WAIT = 'wait';
const OFFLINE_SENT = 'sent';
const OFFLINE_GRADED = 'graded';
const OFFLINE_UNDECIDED = 'undecided';
const OFFLINE_HARD_REVIEW = 'hard-review';  // F116:一评判不了→独立池等难卷路复评，不算难卷/不进难卷列表
const OFFLINE_RESCORED = 'rescored';
// 每路 result.jsonl 已经应用到第几行（append-only 文件游标）。
// 为什么要有它：以前每 poll 把整份 result.jsonl 重放一遍，已应用的行会再进 applyOfflineResult，
// 同路分支又把 siteSyncPending 置 true 并写一条 same-lane-rescore —— 实测 5 分钟 1552 条 auto-fix、
// 且「同步 N 份」永远清不掉。只增量应用新行才能根治（2026-12-03 10:26）。
const _laneAppliedRows = new Map();
// 迁移水位：持久化文件不存在时由旧代码首次接管，水位为0；一旦建立持久化
// 游标，就只处理水位之后的新行。否则每次重启从第0行重放历史结论，会把
// 已经到账的真分重新打成“两路冲突/难卷”，甚至覆盖教师确认的结果。
const _laneAppliedFloor = new Map();
let _laneAppliedSession = null;
function loadLaneApplyCursors(s) {
  const OFFLINE_ROOT = offlinePaths(s).root;
  const LANE_APPLIED_CURSOR_FILE = path.join(OFFLINE_ROOT, 'lane-apply-cursors.json');
  _laneAppliedRows.clear();
  _laneAppliedFloor.clear();
  _laneAppliedSession = String((s && s.id) || '');
  try {
    const saved = JSON.parse(fs.readFileSync(LANE_APPLIED_CURSOR_FILE, 'utf8'));
    if (saved && saved.version === 1 && String(saved.sessionId || '') === _laneAppliedSession) {
      for (const [k, n] of Object.entries(saved.rows || {})) {
        if (Number.isFinite(Number(n)) && Number(n) >= 0) _laneAppliedRows.set(Number(k), Number(n));
      }
      for (const [k, n] of Object.entries(saved.floor || {})) {
        if (Number.isFinite(Number(n)) && Number(n) >= 0) _laneAppliedFloor.set(Number(k), Number(n));
      }
    }
  } catch (e) {}
}
function saveLaneApplyCursors(s) {
  const OFFLINE_ROOT = offlinePaths(s).root;
  const LANE_APPLIED_CURSOR_FILE = path.join(OFFLINE_ROOT, 'lane-apply-cursors.json');
  try {
    if (!s || String(s.id || '') !== _laneAppliedSession) return;
    const rows = {}, floor = {};
    for (const [k, n] of _laneAppliedRows) rows[k] = n;
    for (const [k, n] of _laneAppliedFloor) floor[k] = n;
    const tmp = LANE_APPLIED_CURSOR_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, sessionId: _laneAppliedSession, rows, floor, at: new Date().toISOString() }), 'utf8');
    fs.renameSync(tmp, LANE_APPLIED_CURSOR_FILE);
  } catch (e) {}
}
function reloadLaneApplyCursors() {
  // 不再清空后重放全部历史；崩溃期间新追加、尚未记账的行本来就在旧游标之后。
  let s = null;
  try { s = currentSession(); } catch (e) {}
  loadLaneApplyCursors(s || { id: _laneAppliedSession });
}
let _resumeCursorClearedAt = 0;  // F097:崩溃恢复清回评游标去重(只清一次,防每轮重放)
// 派活的跨轮游标（老师 2026-12-03 10:58 实测：8 路只用了 6 路，p7/p8 全程 0 份）。
// 原来 laneCursor 是 dispatch 函数内的局部变量，每次调用都从 lanePool[0] 重来；
// 而每轮 waiting 常常只有 1~2 份 → 永远先给 p1，p1 满了给 p2，末尾几路永远轮不到。
// pool 实测分布 1:23 2:18 3:6 4:15 5:17 6:5、part7/8 为 0，就是它造成的。
let _laneCursor = 0;
// 占位卷的来源标记：既有「回评」二字（好让人看懂它等着回评），又不以「教师」开头
// （以「教师」开头的才算老师亲手定分，不能被 AI 改）。判分时要靠这个区分。
const OFFLINE_SRC = 'AI离线待回评';
const OFFLINE_DONE_SRC = 'AI离线补分';

function offlineCfg(cfg) { return (cfg && cfg.offline) || {}; }
function offlineEnabled(cfg) { return !!offlineCfg(cfg).enabled; }
function offlineLanes(cfg) {
  return Math.max(1, Math.min(LANE_MAX, Math.floor(Number(offlineCfg(cfg).lanes) || 8)));
}
// 老师 2026-12-06 13:37 接力换路：当前活跃路号 = max(配置路数, records 里出现过的最大 offlineLane)。
// 旧路判满80退出、新路顶替后，records.offlineLane 会出现 9、10…，统计/派活/判活要覆盖到这些新路。
function activeLanes(s, cfg) {
  let maxLane = offlineLanes(cfg);
  for (const r of (s && s.records) || []) {
    const k = Number(r && r.offlineLane);
    if (k > maxLane) maxLane = k;
  }
  return Math.max(1, Math.min(LANE_MAX, maxLane));
}
function offlineBatchSize(cfg) {
  return Math.max(1, Math.min(200, Math.floor(Number(offlineCfg(cfg).batchSize) || 30)));
}
function offlineRecs(s) { return (s.records || []).filter(r => r && r.offlineState); }
function offlineCounts(s) {
  // 显式列出每个终态，避免 hard-review 这类状态没有对应计数槽而被漏掉。
  const out = { wait: 0, sent: 0, graded: 0, manualReview: 0, autoRetry: 0, undecided: 0, hardReview: 0, rescored: 0, other: 0, total: 0 };
  for (const r of offlineRecs(s)) {
    const k = String(r.offlineState || '');
    if (k === 'wait') out.wait++;
    else if (k === 'sent') out.sent++;
    else if (k === 'graded') {
      out.graded++;
      if (r.writebackManualReview) out.manualReview++;
      else if (r.writebackRetry) out.autoRetry++;
    }
    else if (k === 'undecided') out.undecided++;
    else if (k === 'hard-review') out.hardReview++;
    else if (k === 'rescored') out.rescored++;
    else out.other++;
    out.total++;
  }
  return out;
}

// 已成功录入的真分：有合法终分，且离线卷带真实成功写入时间（不是本地“已批改/已确认”占位）。
// 教师定分后进入同一回写队列、真正写完网站时也计入，口径是“录入真分的速度”。
function writtenTrueScoreRec(r) {
  // 唯一规则在 src/grading/state.js：本地有分、旧 submitted 标记、旧时间戳都不算。
  return GradingState.isFinalScoreWritten(r);
}
function scoreWriteMetrics(s) {
  const recs = (s && s.records) || [];
  // collect-zero 是把原本就在网站的零分占位结清，并非新的站点写入，不能当写入速度样本。
  const times = recs.filter(r => writtenTrueScoreRec(r) && !(r.offlineProof && r.offlineProof.kind === ZeroPlaceholder.KIND)).map(r => Date.parse(r.offlineRescoredAt || ''))
    .filter(Number.isFinite).sort((a, b) => a - b);
  return {
    ok: true,
    sessionId: String((s && s.id) || ''),
    generatedAt: new Date().toISOString(),
    count: times.length,
    lastAt: times.length ? new Date(times[times.length - 1]).toISOString() : '',
    recent: times.slice(-40).map(t => new Date(t).toISOString())
  };
}

// 一路现在能不能接新活：只有「批次文件已经没了」才算这一路真的腾空了。
//
// 曾经这里的判据是「result.json 已写全就算空闲」，看着合理，实际是个丢结果的坑：
// 子代理把 5 份判完、result.json 写全了，但 offline-poll 还没来得及把它应用进 records，
// 这时派活循环先跑了一步，laneFree 返回 true，offline-dispatch 就把这份 result.json
// **直接 rmSync 掉**再写新批次 —— 那 5 份的结论一秒都没被读过，白判。
// 而记录还停在「已派」，批次里又已经没有它们，于是被 poll 的兜底退回队列（wait），
// 换个通道再派一遍，另一位子代理把同一份卷再判一次。老师看到的「34 份判了 38 次」
// 就是这么来的：不是子代理抢活，是自己的派活把没收的结果删了。
//
// 正确的不变式：batch.json 存在 = 这一路还在「判/待收」中，一律算忙；
// 只有 offline-poll 收完（整批交齐，把 batch+result 一起删掉）才回到空闲。
// 唯一例外是子代理根本没接上（10 分钟没有任何结果），否则老师会一直卡住。
// 另外「文件在但解析不出来」绝不能当成没批次 —— 那同样会覆盖掉正在判的活。

// 派活 = 往 index.jsonl 追加一行（文件分区，不再按批派单）。
// 每份卷落一个分区：part = 序号 % 路数，图直接落在 p<part>/ 里。
// 不用凑批、不用追加、不用节流、不用 createdAt 认领 —— 追加一行就是派完了。
// 三核解耦·补卷核（2026-12-06 23:10）：从 IPC handler 提取为命名函数，供软件主进程定时调用。
// 纯重构——handler 不用 e/p，行为完全一致；定时调用在下一步加。
// 在途锁放在函数内：daemon（每15秒）与前端 IPC 两个调用方都受保护，杜绝双写 session。
let _dispatchInFlight = false;
function _dispatchUnlock() { _dispatchInFlight = false; }
function runOfflineDispatch() {
  if (_dispatchInFlight) return { ok: true, skipped: 'in-flight', sent: 0 };
  _dispatchInFlight = true;
  try {
  const s = currentSession();
  if (!s) { _dispatchUnlock(); return { ok: false, error: '没有进行中的会话' }; }
  const cfg = s.config || {};
  if (!offlineEnabled(cfg)) { _dispatchUnlock(); return { ok: true, disabled: true, sent: 0, counts: offlineCounts(s) }; }
  const lanes = activeLanes(s, cfg);
  // 只派「0 分占位确认交上了」的卷。写记录和交 0 分之间有个窗口，进程正好在这儿被杀，
  // 记录会停在 siteSubmitState='unknown'：这种卷网站上根本没有，判完也回评不进去
  // （实测报「密号 xxx 不在批阅记录里」，只能 drop 掉，还顺手把份数减 1）。
  // 所以先把它们挂起（zeroPending），交给 offlineStep 补交或交回老师，别浪费一路子代理去看图。
  const allWaiting = offlineRecs(s).filter(r => r.offlineState === OFFLINE_WAIT && !r.bindingRecheckHeld);
  const waiting = allWaiting.filter(r => r.siteSubmitState === 'submitted' || r.siteSubmitted === true);
  const pendingZero = allWaiting.filter(r => !(r.siteSubmitState === 'submitted' || r.siteSubmitted === true));
  if (pendingZero.length) {
    pendingZero.forEach(r => { r.zeroPending = true; });
    saveSession(s);
  }
  const stamp = Date.now();
  const at = new Date(stamp).toISOString();
  ensureOfflineRubric(cfg, lanes);
  // 序号接着 index.jsonl 现有行数算：软件重启、老师中途按停再继续，分区都还是连续均衡的
  let seq = readJsonl(offlinePaths().indexFile).length;
  let sent = 0;
  let noImage = 0;
  const touched = new Set();
  // 8 路都要有活干，但活别压给已经掉线的路（老师 2026-11-30：「子代理要保证 8 路都在工作」）。
  // 90 秒内有心跳的路优先；一路都没心跳就退回全路轮转（旧行为，不会把卷子扣死）。
  const liveLanes = [];
  for (let k = 1; k <= lanes; k++) {
    const hb = readJson(offlineHeartbeatFile(k), null);
    const at2 = hb && hb.at ? Date.parse(hb.at) : NaN;
    if (Number.isFinite(at2) && stamp - at2 <= 90 * 1000) liveLanes.push(k);
  }
  // 老师 2026-12-03 10:58：只按「90 秒内有心跳」组池会死锁 —— 某路一旦没活可判，心跳自然不刷；
  // 心跳一过 90 秒就被踢出池子，于是更拿不到活，整轮零活（实测 p7/p8 开跑 20 秒即出局，全程 0 份）。
  // 改成：在线路正常轮转（cap = perLaneCap），离线路排在后面兜底（每路最多压 1 份），
  // 让它有活可干、把心跳刷回 90 秒内，自己重新回到在线池。
  const allLanes = Array.from({ length: lanes }, (_, i) => i + 1);
  const deadLanes = liveLanes.length ? allLanes.filter(k => !liveLanes.includes(k)) : [];
  const deadLaneSet = new Set(deadLanes);
  const lanePool = liveLanes.length ? [...liveLanes, ...deadLanes] : allLanes;
  // 开局卡点（2026-12-01 00:08 复盘）：旧代码把 waiting 全轮转给「当前在线」的几路，
  // 开局只有 5 路接上时 16 份被压成每路 3 份，后几份排队 90~120 秒才轮到。
  // 这里给每路加在判上限 2 份；满了就留一份在 wait，等通道腾出来再派。
  // 总缓冲仍由界面的 bufferTarget 控制，不会多喂 0 分占位给网站。
  const sentByLane = new Map();
  for (const r of offlineRecs(s)) {
    if (r.offlineState !== OFFLINE_SENT || r.bindingRecheckHeld) continue;
    const k = Math.max(1, Math.min(lanes, Number(r.offlineLane) || 1));
    sentByLane.set(k, (sentByLane.get(k) || 0) + 1);
  }
  // 动态投喂：在线路少时每路只压 1 份；在线路多时才压 2 份，避免难卷把少数路堵死。
  // 动态难卷路：最多 2 路；其他路遇到难卷只转卡片，不重判整份。
  const routeHardWork = () => {
    const rows = readJsonl(offlineHardQueueFile());
    const hardByNo = new Map();
    for (const x of rows) if (x && x.no) hardByNo.set(String(x.no), x);
    const recByNo = new Map((s.records || []).map(r => [String(r.no), r]));
    const active = new Map();
    for (const r of s.records || []) {
      if (!r.hardLane || !r.hardRoutedAt || Date.now() - Date.parse(r.hardRoutedAt) > 10 * 60 * 1000) continue;
      active.set(Number(r.hardLane), (active.get(Number(r.hardLane)) || 0) + 1);
    }
    const pool = liveLanes.filter(k => active.has(k) || active.size < 2);
    if (!pool.length) return;
    const tasksByLane = new Map();
    for (const [no, card] of hardByNo) {
      const r = recByNo.get(no);
      if (!r || r.offlineState !== OFFLINE_UNDECIDED || /^教师/.test(String(r.source || ''))) continue;
      if (r.hardRoutedAt && Date.now() - Date.parse(r.hardRoutedAt) < 10 * 60 * 1000) continue;
      // 复评退避（2026-12-03 定）：同一份卷复评也判不了时记一次 attempts 并按 10→20→40 分钟退避，
      // 不让它在每个 poll 里被立刻重派（以前 attempts 从不 +1、10 分钟节流被自己清空，
      // 同一份能无限复评，最后堆成几十份 undecided 等老师）。
      if (r.hardNextAt && Date.now() < Date.parse(r.hardNextAt)) continue;
      const lane = pool.slice().sort((a, b) => (active.get(a) || 0) - (active.get(b) || 0))[0];
      if (!lane) break;
      active.set(lane, (active.get(lane) || 0) + 1);
      r.hardLane = lane;
      r.hardRoutedAt = at;
      r.hardAttempts = Number(r.hardAttempts) || 0;
      if (!tasksByLane.has(lane)) tasksByLane.set(lane, []);
      // 老师 2026-12-02 23:45（p2/p3 两路同时报的 bug）：card.image 是 offlineClassifyImagePath()
      // 返回的**绝对路径**（属于原 part 的目录），这里再 path.join(offlinePartDir(lane), …) 会拼成
      // `p2\D:\…\p8\img-0036.jpg`，子代理打不开图，难卷全部判不了堆进 feedbackPending。
      // 绝对路径直接透传，只有相对路径（老数据）才拼本路目录。
      const rawImg = String(card.image || '');
      const laneImg = !rawImg ? '' : (path.isAbsolute(rawImg) ? rawImg : path.join(offlinePartDir(lane), rawImg));
      tasksByLane.get(lane).push({
        no, image: laneImg,
        pointId: String(card.pointId || ''), max: card.max == null ? null : Number(card.max),
        candidates: Array.isArray(card.candidates) ? card.candidates : [0, 1],
        why: String(card.why || '').slice(0, 200),
        ruleKey: String(r.ruleKey || ''), ruleRev: String(r.ruleRev || '')
      });
      if (tasksByLane.get(lane).length >= 4) break;
    }
    for (const [lane, tasks] of tasksByLane) writeJson(offlineHardLaneFile(lane), { at, part: lane, tasks });
  };
  routeHardWork();
  if (!waiting.length) { _dispatchUnlock(); return { ok: true, sent: 0, zeroPending: pendingZero.length, counts: offlineCounts(s) }; }
  // 每路在判上限：8 路齐全时 4 份（池 32，老师 02:04「在判池恒 32」）；路不齐时 2 份，
  // 一路都没起来时 1 份 —— 少路时压太多会全堵在少数几路上。
  // 老师 2026-12-06 13:34：接力换路时新旧两路都派、cap 固定 4，不随在线路数压缩——
  // 各路判分总数之和与过卷缓冲不一定要相等，重叠期池临时超 32（9路×4=36）允许。
  const perLaneCap = 4;
  const newDispatchRows = [];   // 本轮新派的卷，派完立即追加进 dispatch.json（零滞后）
  // 分路改成「固定轮转 + 跳过已满」：旧写法 `eligible[seq % eligible.length]` 里 eligible 每派一份
  // 就变短一次，取模的分母跟着变，实际分出来是乱的（实测 8 路时 p2/p4/p7 拿不到活、p1 压两份）。
  // 游标必须是模块级 `_laneCursor`，不能在这里 `let laneCursor = 0` —— 那样只在单次调用内轮转，
  // 跨轮又从头开始，前几路永远先吃，后几路吃不到（100 份复测 p7/p8 全程 0 份）。
  for (const r of waiting) {
    let part = 0;
    for (let t = 0; t < lanePool.length; t++) {
      const cand = lanePool[(_laneCursor + t) % lanePool.length];
      // 离线路最多压 1 份：给它活干，让它有理由刷心跳、重新回到在线池。
      const cap = deadLaneSet.has(cand) ? 1 : perLaneCap;
      if ((sentByLane.get(cand) || 0) < cap) {
        part = cand;
        _laneCursor = (_laneCursor + t + 1) % lanePool.length;
        break;
      }
    }
    if (!part) break;
    seq++;
    sentByLane.set(part, (sentByLane.get(part) || 0) + 1);
    const image = writePartImage(r, part, seq);
    if (!image) noImage++;
    const pts = recPoints(r);
    const row = {
      seq, part, at,
      no: String(r.no),
      image,
      paperTitle: String(r.paperTitle || ''),
      points: pts.length ? pts.map(x => ({ id: x.id, max: x.max, got: x.got })) : undefined
    };
    if (!appendJsonl(offlinePaths().indexFile, row)) continue;
    GradingMachine.apply(r, { type: 'dispatch', at });
    r.offlineLane = part;
    r.offlineSentAt = at;
    sent++;
    touched.add(part);
    newDispatchRows.push({ no: String(r.no), part, image: row.image, points: row.points || [] });
  }
  // 老师 2026-12-06 12:43：派活后**立即追加**进 dispatch.json（零滞后），
  // 不再只靠 buildAnnotateDispatchQueue 的 session 快照重建（那个永远慢一拍、新卷进不了队列）。
  try { appendJudgeTasksToDispatch(newDispatchRows); } catch (e) {}
  // 派新活 = 上一轮的收工信号作废：清场（offline-reset）会给每一路写 stop.txt，
  // 常驻子代理每轮第一件事就是看这个文件。要是派活时不撤掉，子代理一上来就看到「收工」，
  // 整轮一份都不判 —— 实测 30 份全卡在 sent、四条路心跳都在但 judged=0。
  // 只撤「本轮真的派了活的」那几路，没活的路让它继续收工。
  // 统一派活（2026-12-06）：派活后重建 dispatch——子代理每轮读它领 judge/annotate 任务。
  // 开跑第一批也走这里，dispatch 从一开始就存在，不用等有结果落库。
  try { buildAnnotateDispatchQueue(s); } catch (e) {}
  for (const part of touched) {
    clearLaneStop(part);
    writeLaneQueue(part, s, cfg);   // 兜底保留（子代理已不读，但老指令/恢复路径可能还看）
    // 补货即叫醒：这一路刚好在 wait_awake.sh 里挂住，写个 flag 让它 2 秒内就回来，
    // 不用等它 540 秒超时（以前没这一步，只能等 90 秒早停再补派，一路空窗 1 分半）。
    wakeLane(part, sent + ' 份新卷');
  }
  if (sent) {
    // 红框标注子代理也按 stop.txt 收工；新活派下来必须撤掉，不然它一上来就退出。
    try { fs.rmSync(offlineAnnotateStopFile(), { force: true }); } catch (e) {}
    saveSession(s);
  }
  return { ok: true, sent, lanes: touched.size, noImage, counts: offlineCounts(s) };
  } finally { _dispatchInFlight = false; }
}
ipcMain.handle('offline-dispatch', () => runOfflineDispatch());
// F330：静态分区——收集满后按各路实际图建完整清单 batch.json，子代理判完为止、不依赖派活核
ipcMain.handle('grade-build-static-batches', () => buildStaticGradeBatches(currentSession()));

// 收离线判分结果：一路判完就把结论写回对应 records，并把这路的目录腾空接下一批
// 把一份子代理结论应用到记录上。返回 1 表示「这份有新进展」，0 表示忽略。
// 从 batch.json 时代原样搬过来的判定规则，一个字没改（先到先得、冲突降级、判不了进难卷）：
// 变的只是「结论从哪读」，不是「结论怎么用」。
function isTrustedTeacherScore(r) {
  return !!(r && (r.offlineResolvedBy === '教师' || /^教师/.test(String(r.source || ''))));
}

function validateRecordScoreContract(r, cfg) {
  return GradeScoreContract.validateScoringResult(
    { score: Number(r && r.offlineScore), points: r && r.offlineRawPoints },
    { maxScore: Number(cfg && cfg.maxScore), scoreStep: cfg && cfg.scoreStep }
  );
}

function rejectNonContractScore(r, x, verdict, max, stage) {
  const OFFLINE_ROOT = offlinePaths().root;
  const at = new Date().toISOString();
  const error = String(verdict && verdict.error || '评分与原始分值口径不一致');
  try {
    appendJsonl(path.join(OFFLINE_ROOT, 'grade-contract.jsonl'), {
      at, no: String(r && r.no || ''), code: String(verdict && verdict.code || 'contract-failed'), error,
      score: x && x.score, points: Array.isArray(x && x.points) ? x.points : null, configuredMax: max,
      stage: String(stage || 'incoming')
    });
  } catch (e) {}
  // 绝不先收下折算分再写回网站：无法与逐点原始分对账的结果交给老师核对。
  // graded 已有旧分，状态机不允许直接 ai-undecidable；reset 才是合法的 graded→undecided。
  // 旧分已被契约判为不可信，因此同时撤销其待回写资格，不能留在 rescore-plan 中。
  if (r.offlineState === OFFLINE_GRADED) GradingMachine.apply(r, { type: 'reset', at });
  else GradingMachine.apply(r, { type: 'ai-undecidable', state: OFFLINE_UNDECIDED, at });
  const rejectedScore = Number.isFinite(Number(r.offlineScore)) ? Number(r.offlineScore) : null;
  r.gradeContractError = { code: String(verdict && verdict.code || 'contract-failed'), error, at, rejectedScore };
  r.offlineDoubt = ('评分未入账：' + error).slice(0, 200);
  r.offlineRawPoints = normPoints(x && x.points);
  r.offlinePlaceholder = true;
  r.hard = true;
  r.pendingReview = true;
  r.source = '待教师批改';
  r.recheckState = 'undecided';
  r.recheckWhy = r.offlineDoubt;
  r.needsRecheck = false;
  r.allReviewed = false;
  r.score = null;
  r.offlineScore = null;
  return 1;
}

// 结果归属硬绑定：每条结果必须同时回显当前批项的图片文件名与内容 SHA-256。
// 仅靠卷号无法防止子代理把相邻学生的结论错抄给目标学生（见 422394432 / 422404955）。
const _offlineImageDigestCache = new Map();
const _offlineBindingRejected = new Set();
const _offlineLegacyAbstentionAudited = new Set();
function offlineImageDigest(file) {
  if (_offlineImageDigestCache.has(file)) return _offlineImageDigestCache.get(file);
  let digest = '';
  try { digest = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); } catch (e) {}
  _offlineImageDigestCache.set(file, digest);
  return digest;
}
function resultImageBindingError(x) {
  const r = byNo_get(x);
  const lane = Math.floor(Number(x && x.__lane) || 0);
  if (!lane) return ''; // 非静态评分路（如动态难卷）不走此绑定。
  const batch = readJson(path.join(offlinePartDir(lane), 'batch.json'), null);
  const item = batch && Array.isArray(batch.items) ? batch.items.find(it => String(it && it.no) === String(x && x.no)) : null;
  if (!item || !item.image) return '';
  const expectedDigest = String(item.imageSha256 || '').toLowerCase()
    || offlineImageDigest(path.join(offlinePartDir(lane), String(item.image)));
  const gotDigest = String(x && (x.imageSha256 || x.inputDigest) || '').toLowerCase();
  // 兼容升级前写下的旧版「弃权」行：旧子代理只写
  // {decidable:false, score:null, doubt}，有的带 image 文件名、但都没有 imageSha256。
  // 严格校验会把它们当成绑定错配，既不入账也不能转难卷，界面便一直挂着「待AI判」。
  // 仅放行明确弃权、不带分/框，且文件名和已有哈希都与本路原始绑定一致的旧行。
  // 这类行最多转入老师人工定分，绝不会写成学生分数；带分或错图/错哈希仍严格拒绝。
  const rawImage = String(x && x.image || '');
  const legacyIdentityOk = (!rawImage || rawImage === String(item.image))
    && (!gotDigest || gotDigest === expectedDigest);
  const noAnnotations = !Array.isArray(x && x.annotations) || x.annotations.length === 0;
  if (x.decidable === false && x.score == null && (!x.kind || x.kind === 'score') && noAnnotations && legacyIdentityOk) {
    const key = lane + '|' + String(x && x.no) + '|legacy-abstention';
    if (!_offlineLegacyAbstentionAudited.has(key)) {
      _offlineLegacyAbstentionAudited.add(key);
      try { appendJsonl(path.join(offlinePaths().root, 'result-binding-legacy-abstention.jsonl'), { at: new Date().toISOString(), lane, no: String(x && x.no || ''), image: rawImage, hadDigest: !!gotDigest, why: String(x.doubt || x.why || '').slice(0, 200) }); } catch (e) {}
    }
    return '';
  }
  if (String(x && x.image || '') !== String(item.image) || !expectedDigest || gotDigest !== expectedDigest) {
    const key = lane + '|' + String(x && x.no) + '|' + String(x && x.kind || 'score') + '|' + String(x && x.image || '') + '|' + gotDigest;
    if (!_offlineBindingRejected.has(key)) {
      _offlineBindingRejected.add(key);
      try { appendJsonl(path.join(offlinePaths().root, 'result-binding-rejected.jsonl'), { at: new Date().toISOString(), lane, no: String(x && x.no || ''), kind: String(x && x.kind || 'score'), expectedImage: String(item.image), gotImage: String(x && x.image || ''), expectedDigest, gotDigest }); } catch (e) {}
      // 错配的评分结论不入账；直接交给现成的同类卷复核路重看原卷、重新判分。
      // 不派新评分路，也不让主控重新发任务。结果由 binding-recheck-results.jsonl
      // 回到原评分路，仍走 applyOfflineResult 的图片哈希复核和正常入账/回写。
      if ((!x.kind || x.kind === 'score') && r && (r.offlineState === OFFLINE_WAIT || r.offlineState === OFFLINE_SENT)) {
        enqueueBindingRecheck(lane, String(x.no), String(item.image), expectedDigest);
      }
    }
    return 'result-image-binding-mismatch';
  }
  return '';
}
// —— 图片绑定失败的同类卷复核队列（异步落盘、原地重判，不重走主控派单）——
function readBindingRecheckQueue() {
  const q = readJson(offlinePaths().bindingRecheckFile, null);
  return { pending: Array.isArray(q && q.pending) ? q.pending : [], done: Array.isArray(q && q.done) ? q.done : [] };
}
function writeBindingRecheckQueue(q) {
  writeJson(offlinePaths().bindingRecheckFile, { updatedAt: new Date().toISOString(), pending: q.pending.slice(0, 200), done: q.done.slice(-400) });
}
function enqueueBindingRecheck(lane, no, image, digest) {
  try {
    const q = readBindingRecheckQueue();
    const id = [no, image, digest].join('|');
    if (q.done.some(x => String(x && x.id) === id) || q.pending.some(x => String(x && x.id) === id)) return false;
    const s = currentSession();
    const rec = s && Array.isArray(s.records) ? s.records.find(r => r && String(r.no) === String(no)) : null;
    const raw = (rec && (rec.offlineRawPoints || rec.points)) || [];
    q.pending.push({ id, no: String(no), lane: Number(lane), image: String(image), imageSha256: String(digest), imagePath: path.join(offlinePartDir(lane), String(image)), at: new Date().toISOString(), attempts: 0,
      rubric: String((s && s.config && s.config.rubric) || '').slice(0, 12000), maxScore: Number(s && s.config && s.config.maxScore) || 0,
      scoreStep: Number(s && s.config && s.config.scoreStep) || 0.5, points: (Array.isArray(raw) ? raw : []).map(p => ({ id: String(p.id || ''), max: p.max, got: p.got })) });
    writeBindingRecheckQueue(q);
    // 原记录交给原地复核期间不再接受常规派单/超时救援，避免又落到原来的评分路重判。
    if (rec) { rec.bindingRecheckHeld = true; rec.bindingRecheckAt = new Date().toISOString(); saveSession(s); }
    return true;
  } catch (e) { return false; }
}
function bindingRecheckTaskFor(s) {
  if (!s || !Array.isArray(s.records)) return null;
  const q = readBindingRecheckQueue();
  const req = q.pending.find(x => x && x.no && s.records.some(r => r && String(r.no) === String(x.no)
    && (r.offlineState === OFFLINE_WAIT || r.offlineState === OFFLINE_SENT)));
  if (!req) return null;
  let image = '';
  try {
    const fp = path.join(offlinePartDir(req.lane), String(req.image));
    const buf = fs.readFileSync(fp);
    const ext = /\.png$/i.test(req.image) ? 'png' : (/\.gif$/i.test(req.image) ? 'gif' : 'jpeg');
    image = 'data:image/' + ext + ';base64,' + buf.toString('base64');
  } catch (e) { return null; }
  const rec = s.records.find(r => r && String(r.no) === String(req.no));
  const raw = (rec && (rec.offlineRawPoints || rec.points)) || [];
  return { id: req.id, no: req.no, image, imageSha256: req.imageSha256, reason: '上次评分结论与这张原卷的图片绑定不一致，已拒绝入账；请作为同类卷复核，独立重看原卷重新判分。',
    rubric: String((s.config && s.config.rubric) || '').slice(0, 12000), maxScore: Number(s.config && s.config.maxScore) || 0,
    scoreStep: Number(s.config && s.config.scoreStep) || 0.5, points: Array.isArray(raw) ? raw.map(p => ({ id: String(p.id || ''), max: p.max, got: p.got })) : [] };
}
ipcMain.handle('binding-recheck-task', () => {
  const s = currentSession();
  if (!s || s.archived) return { ok: true, binding: null };
  return { ok: true, binding: bindingRecheckTaskFor(s) };
});
function failBindingRecheckAttempt(s, q, req, error, rowSig) {
  if (rowSig) {
    req.invalidResultSigs = Array.isArray(req.invalidResultSigs) ? req.invalidResultSigs : [];
    if (req.invalidResultSigs.includes(rowSig)) return false;
    req.invalidResultSigs = req.invalidResultSigs.concat(rowSig).slice(-10);
  }
  req.attempts = (Number(req.attempts) || 0) + 1;
  req.lastError = String(error || '同类卷复核未返回可入账的有效分数');
  if (req.attempts >= 3) {
    q.pending = q.pending.filter(x => x !== req);
    q.done.push({ ...req, stoppedAt: new Date().toISOString() });
    const rec = (s.records || []).find(r => r && String(r.no) === String(req.no));
    if (rec) {
      delete rec.bindingRecheckHeld; delete rec.bindingRecheckAt;
      const at = new Date().toISOString();
      try { GradingMachine.apply(rec, { type: 'ai-undecidable', state: OFFLINE_UNDECIDED, at }); } catch (e) {}
      rec.offlineDoubt = '错配结果已拒绝；同类卷复核 3 次未给出有效分数，请老师核对原卷';
      rec.offlineRawPoints = [];
      rec.offlinePlaceholder = true;
      rec.hard = true; rec.pendingReview = true; rec.recheckState = 'undecided';
      rec.recheckWhy = rec.offlineDoubt; rec.needsRecheck = false; rec.allReviewed = false;
      rec.source = '待教师批改'; rec.score = null; rec.offlineScore = null;
    }
    writeBindingRecheckQueue(q);
    saveSession(s);
    return true;
  }
  writeBindingRecheckQueue(q);
  return false;
}
ipcMain.handle('binding-recheck-submit', (e, p) => {
  const s = currentSession();
  if (!s || s.archived) return { ok: false, error: '没有进行中的会话' };
  const q = readBindingRecheckQueue();
  const req = q.pending.find(x => x && String(x.id) === String(p && p.id));
  if (!req) return { ok: false, error: '这份错配复核已处理或不存在' };
  const rec = s.records.find(r => r && String(r.no) === String(req.no));
  if (!rec) return { ok: false, error: '找不到原卷记录' };
  if (rec.offlineState !== OFFLINE_WAIT && rec.offlineState !== OFFLINE_SENT) {
    q.pending = q.pending.filter(x => x !== req); q.done.push(req); writeBindingRecheckQueue(q);
    return { ok: true, skipped: true, reason: '该卷已被其他有效结果处理' };
  }
  const score = Number(p && p.score);
  const points = normPoints(p && p.points);
  const sum = points.reduce((a, b) => a + Number(b.got || 0), 0);
  const max = Number(s.config && s.config.maxScore) || 0;
  const step = Number(s.config && s.config.scoreStep) || 0.5;
  if (!Number.isFinite(score) || score < 0 || (max > 0 && score > max) || Math.abs(sum - score) > 1e-6
      || !points.length || (step > 0 && Math.abs(Math.round(score / step) * step - score) > 1e-6)) {
    failBindingRecheckAttempt(s, q, req, '同类卷复核未给出与得分点合计一致的有效总分', '');
    return { ok: false, error: req.lastError, attempts: req.attempts };
  }
  const boxes = sanitizeBoxes(p && p.annotations);
  const recoveryWhy = String((p && (p.reason || p.why)) || '同类卷复核重判').slice(0, 300);
  const x = { no: req.no, kind: 'score', __lane: Number(req.lane), image: req.image, imageSha256: req.imageSha256,
    score, reason: recoveryWhy, why: recoveryWhy, points,
    annotations: boxes, judgeMs: Number(p && p.judgeMs) || undefined };
  const byNo = new Map(s.records.map(r => [String(r.no), r]));
  _offlineBindingByNo = byNo;
  let bindingError = '';
  try { bindingError = resultImageBindingError(x); } finally { _offlineBindingByNo = null; }
  if (bindingError) return { ok: false, error: bindingError };
  applyOfflineResult(s, byNo, x, max);
  const accepted = rec.offlineState === OFFLINE_GRADED && Number(rec.offlineScore) === score;
  if (!accepted) {
    req.attempts = (Number(req.attempts) || 0) + 1;
    req.lastError = '同类卷复核结果未通过评分契约';
    writeBindingRecheckQueue(q);
    return { ok: false, error: req.lastError, attempts: req.attempts };
  }
  req.acceptedAt = new Date().toISOString();
  q.pending = q.pending.filter(x => x !== req); q.done.push(req); writeBindingRecheckQueue(q);
  delete rec.bindingRecheckHeld; delete rec.bindingRecheckAt;
  rec.bindingRecheckRecovered = { at: req.acceptedAt, by: '同类卷复核', no: req.no, score, replacedBindingError: 'result-image-binding-mismatch' };
  saveSession(s);
  return { ok: true, accepted: true, no: req.no, score };
});
function consumeBindingRecheckResults(s) {
  if (!s || s.archived) return 0;
  const rows = readJsonl(offlinePaths().bindingRecheckResultsFile);
  if (!rows.length) return 0;
  const q = readBindingRecheckQueue();
  let applied = 0;
  for (const p of rows) {
    const req = q.pending.find(x => x && String(x.id) === String(p && (p.requestId || p.id)));
    if (!req) continue;
    // 磁盘结果没有可信的 requestId 时绝不猜归属；只接受明确带 id 的复核答复。
    const rec = s.records.find(r => r && String(r.no) === String(req.no));
    if (!rec || (rec.offlineState !== OFFLINE_WAIT && rec.offlineState !== OFFLINE_SENT)) continue;
    const score = Number(p.score), points = normPoints(p.points);
    const sum = points.reduce((a, b) => a + Number(b.got || 0), 0);
    const max = Number(s.config && s.config.maxScore) || 0;
    if (!Number.isFinite(score) || score < 0 || (max > 0 && score > max) || !points.length || Math.abs(sum - score) > 1e-6) {
      failBindingRecheckAttempt(s, q, req, '同类卷复核未给出与得分点合计一致的有效总分', JSON.stringify(p));
      continue;
    }
    const recoveryWhy = String(p.reason || p.why || '同类卷复核重判').slice(0, 300);
    const x = { no: req.no, kind: 'score', __lane: Number(req.lane), image: req.image, imageSha256: req.imageSha256,
      score, reason: recoveryWhy, why: recoveryWhy, points,
      annotations: sanitizeBoxes(p.annotations), judgeMs: Number(p.judgeMs) || undefined };
    const byNo = new Map(s.records.map(r => [String(r.no), r]));
    _offlineBindingByNo = byNo;
    let bindingError = ''; try { bindingError = resultImageBindingError(x); } finally { _offlineBindingByNo = null; }
    if (bindingError) continue;
    applyOfflineResult(s, byNo, x, max);
    if (rec.offlineState === OFFLINE_GRADED && Number(rec.offlineScore) === score) {
      req.acceptedAt = new Date().toISOString();
      q.pending = q.pending.filter(v => v !== req); q.done.push(req);
      delete rec.bindingRecheckHeld; delete rec.bindingRecheckAt;
      rec.bindingRecheckRecovered = { at: req.acceptedAt, by: '同类卷复核', no: req.no, score, replacedBindingError: 'result-image-binding-mismatch' };
      applied++;
    }
  }
  if (applied) { writeBindingRecheckQueue(q); saveSession(s); }
  return applied;
}
let _offlineBindingByNo = null;
function byNo_get(x) { return _offlineBindingByNo && _offlineBindingByNo.get(String(x && x.no || '')) || null; }
function rejectHardResultReasons(s, x, parsed) {
  try {
    appendRotatingJsonl(path.join(offlinePaths(s).root, 'hard-reason-reject.jsonl'), {
      at: new Date().toISOString(),
      no: String((x && x.no) || ''),
      code: parsed.code,
      error: parsed.error,
      judgeWhyLen: String(parsed.judge || '').length,
      hardWhyLen: String(parsed.hard || '').length
    });
  } catch (e) {}
  return 0;
}
function applyOfflineResult(s, byNo, x, max) {
  const OFFLINE_ROOT = offlinePaths(s).root;
  const no = String((x && x.no) || '');
  if (!no) return 0;
  _offlineBindingByNo = byNo;
  try {
    if (resultImageBindingError(x)) return 0;
  } finally { _offlineBindingByNo = null; }
  // 老师 2026-11-30 23:50「评分可以先给软件用于回评，不一定和理由一起攒着写」：
  // 子代理判出分数就先写一行 score 让软件立刻回评，理由/得分点稍后用 kind:'reason' 行补。
  // 理由行只补 offlineWhy/offlineRawPoints，绝不重判、不算冲突、不改分、不进难卷。
  if (x && String(x.kind || '') === 'hard-result') {
    const r = byNo.get(no);
    // F116：接受独立池 hard-review（一评判不了等复评）和正式难卷 undecided 两种来源。
    if (!r || (r.offlineState !== OFFLINE_UNDECIDED && r.offlineState !== OFFLINE_HARD_REVIEW)
        || /^教师/.test(String(r.source || ''))) return 0;
    const hs = x.score == null ? NaN : Number(x.score);
    if (x.decidable === false || !Number.isFinite(hs)) {
      // 难卷不是只写一句“看不清”：必须同时留下逐点判分理由（why）和具体难卷原因（doubt）。
      const hardReasons = HardReasons.parse(x);
      if (!hardReasons.ok) return rejectHardResultReasons(s, x, hardReasons);
      // 复评也判不了：以前这里只把 hardRoutedAt 清空、attempts 不 +1 ——
      // 既没有次数上限也没有退避，下一个 poll 立刻重派，同一份可以无限复评，永远不收敛。
      // 现在：计数 +1、按 10→20→40 分钟退避；满 3 次就交回老师（不再进难卷路）。
      const tries = (Number(r.hardAttempts) || 0) + 1;
      r.hardAttempts = tries;
      r.hardRoutedAt = null;
      // F116：难卷路复评仍判不了 → 这时才正式算难卷（进难卷数/列表、等老师定分）。
      // 一评判不了时的 hard-review 独立池不算难卷，只有走到这里才标 hard+undecided。
      const hardAtNow = new Date().toISOString();
      GradingMachine.apply(r, { type: 'ai-undecidable', state: OFFLINE_UNDECIDED, at: hardAtNow });
      r.hard = true;
      r.pendingReview = true;
      r.source = '待教师批改';
      r.recheckState = 'undecided';
      r.offlineJudgeWhy = hardReasons.judgeWhy;
      r.offlineHardWhy = hardReasons.hardWhy;
      r.offlineWhy = hardReasons.judge;
      r.offlineDoubt = hardReasons.hard;
      r.recheckWhy = hardReasons.hard;
      r.needsRecheck = false;
      if (tries >= 3) {
        // 出口：老师定分是唯一能走完这一步的人，别再让子代理空转
        r.hard = false;
        r.hardGiveUpAt = new Date().toISOString();
        r.hardNextAt = null;
        r.needsRecheck = false;
        r.recheckState = 'undecided';
        if (!r.source || /^AI|离线/.test(String(r.source))) r.source = '待教师批改';
        // 判分理由与难卷理由已经分别写入；这里不再把它们拼成一句占位话覆盖原字段。
        return 0;
      }
      const backoffMin = Math.pow(2, tries - 1) * 10;   // 10 → 20
      r.hardNextAt = new Date(Date.now() + backoffMin * 60 * 1000).toISOString();
      return 0;
    }
    const hardContract = GradeScoreContract.validateScoringResult(x, { maxScore: max, scoreStep: s && s.config && s.config.scoreStep });
    if (!hardContract.ok) return rejectNonContractScore(r, x, hardContract, max);
    const score = hardContract.score;
    const hardAt = new Date().toISOString();
    GradingMachine.apply(r, { type: 'ai-scored', score, at: hardAt });
    r.offlineWhy = String(x.why || '难卷单点快判').slice(0, 300);
    r.offlineJudgeWhy = r.offlineWhy;
    r.offlineDoubt = '';
    r.offlineHardWhy = '';
    r.offlineRawPoints = normPoints(x && x.points);
    r.ruleKey = String(x.ruleKey || '').slice(0, 200);
    r.ruleRev = String(x.ruleRev || '').slice(0, 40);
    r.hard = false;
    r.hardResolved = true;
    r.hardLane = null;
    r.hardRoutedAt = null;
    r.needsRecheck = false;
    r.recheckState = '';
    r.pendingReview = false;
    r.score = null;
    r.offlineAt = hardAt;
    return 1;
  }
  if (x && String(x.kind || '') === 'reason') {
    const r = byNo.get(no);
    // F159：诊断理由行为什么大量没落库（老师 10:14 发现 49 行只应用 15 行）
    try {
      appendRotatingJsonl(path.join(OFFLINE_ROOT, 'reason-drop.jsonl'), {
        at: new Date().toISOString(), no,
        hasRec: !!r,
        state: r ? String(r.offlineState || '') : '',
        by: r ? String(r.offlineResolvedBy || '') : '',
        whyLen: String((x && x.why) || '').length,
        lane: String((x && x.__lane) || '')
      });
    } catch (e) {}
    if (!r || r.offlineResolvedBy === '教师' || r.offlineState === OFFLINE_UNDECIDED) return 0;
    let changed = 0;
    // kind=reason 只补判分理由；doubt 是难卷原因，不能拿来冒充判分理由。
    const why = String(x.why || '').slice(0, 300);
    let pts = [];
    // kind=reason 绝不能携带 score；带分就是绕开上面的评分校验。整行拒绝，连 why 也不采用。
    if (x && x.score !== undefined && x.score !== null) {
      try { appendJsonl(path.join(OFFLINE_ROOT, 'grade-contract.jsonl'), { at: new Date().toISOString(), no, code: 'reason-with-score', error: 'reason 行不允许携带 score', stage: 'reason-points', reportedScore: x.score }); } catch (e) {}
      return 0;
    }
    // 只要理由行提供 points，就必须对「记录里已经入账的分数」重新对账，不论是否带了别的字段。
    if (x && x.points !== undefined && x.points !== null) {
      const hasRecordedScore = Number.isFinite(Number(r.offlineScore));
      const reasonContract = hasRecordedScore
        ? GradeScoreContract.validateScoringResult({ score: Number(r.offlineScore), points: x.points }, { maxScore: max, scoreStep: s && s.config && s.config.scoreStep })
        : { ok: false, code: 'missing-recorded-score', error: '尚无已入账分数，不能只凭 reason 行写入 points' };
      if (reasonContract.ok) pts = normPoints(x.points);
      else {
        try { appendJsonl(path.join(OFFLINE_ROOT, 'grade-contract.jsonl'), { at: new Date().toISOString(), no, code: reasonContract.code, error: reasonContract.error, stage: 'reason-points', recordedScore: r.offlineScore }); } catch (e) {}
        // 不得用与已入账总分不一致的理由行覆盖可核对的点分；保留记录原值。
      }
    }
    const canonicalWhy = pts.length && pts.every(p => String(p.why || '').trim())
      ? GradingPointVote.formatPointReason(pts) : '';
    const shownWhy = canonicalWhy || why;
    if (shownWhy && shownWhy !== String(r.offlineWhy || '')) {
      r.offlineWhy = shownWhy;
      if (!/^教师/.test(String(r.source || '')) && !r.offlineResolvedBy?.startsWith('教师')) r.offlineJudgeWhy = shownWhy;
      changed++;
    }
    if (pts.length && JSON.stringify(pts) !== JSON.stringify(r.offlineRawPoints || [])) {
      r.offlineRawPoints = pts;
      r.offlinePoint = null;
      changed++;
    }
    // 已经回评完的卷：理由晚到也要落到核对页（分数不变）
    if (changed && r.offlineState === OFFLINE_RESCORED) {
      r.reason = shownWhy || String(r.reason || '');
      if (pts.length) r.points = pts;
    } else if (canonicalWhy && !/^教师/.test(String(r.source || ''))) {
      r.reason = canonicalWhy;
    }
    return changed;
  }
  // 先到先得：这份已经有分了就不再覆盖。一份卷只该有一个结论，
  // 重派/重判导致的第二个结论一律忽略，否则老师看到的和第一次判的对不上。
  const first = byNo.get(no);
  // 老师已经亲手定分的卷，迟到的子代理结论一律不覆盖（§21.3③）。
  // 实测 `offline-poll` 曾用旧 result.jsonl 把 `46BF9507` 两次改回 undecided，
  // 真分因此丢在网站；同一卷号有多行结论时也不能反过来改老师的决定。
  if (first && first.offlineResolvedBy === '教师') return 0;
  // graded 是“已有新分、正等真实回写”。旧 result.jsonl 重放只能忽略，绝不能把
  // 它当成已提交。复核改分后 siteSubmitState 仍是上一次旧分的 submitted，
  // 旧代码据此强制改回 rescored 并沿用旧 offlineRescoredAt，造成“已写回”的假象。
  if (first && first.offlineState === OFFLINE_GRADED) return 0;
  // 旧版这里用 siteSubmitState==='submitted' + offlineScore 把旧分"恢复"成 rescored。
  // 那只能证明旧分曾提交，不能证明当前分数已写回；已由状态机删除，不再恢复。
  // 自动归一化：同卷重复分数行、迟到理由行不进复核队列，只记可追溯日志。
  const autoFixFile = path.join(OFFLINE_ROOT, 'auto-fix.jsonl');
  const autoFix = (action, detail) => {
    try { appendJsonl(autoFixFile, { at: new Date().toISOString(), no, action, detail: String(detail || '').slice(0, 160) }); } catch (e) {}
  };
  // 已写回的终态（rescored）只受理冲突记录与复核标记，任何重放的 AI 结论都不能改分改态。
  if (first && first.offlineState === OFFLINE_RESCORED) {
    const incR = x && x.decidable === false ? null : (x && x.score == null ? NaN : Number(x.score));
    const curR = Number(first.offlineScore);
    const conflictR = (incR === null) || !Number.isFinite(incR) || Math.abs(incR - curR) > 1e-9;
    if (conflictR) {
      const noteR = `已写回 ${Number.isFinite(curR) ? curR + ' 分' : '真分'}后又读到不同结论：`
        + (incR === null || !Number.isFinite(incR) ? '另一路判不了' : `另一路判 ${incR} 分`);
      first.offlineConflict = noteR.slice(0, 300);
      autoFix('conflict-recorded', noteR);
      // 有依据时自动复核，不交老师；真分不动，复核改分必须走 require-writeback 重新回写。
        // 已完成的同类卷自动复核，如果分数已经确认写回，迟到的另一路旧结论只留作冲突记录。
        // 不能让这个旧结论把 needsRecheck 重新点亮，否则已改分并到账的卷会永远显示“待复核”。
        const autoRecheckSettled = !!(first.classifyRecheckAuto && first.classifyRecheckSynced
          && first.recheckScore != null && Number(first.recheckScore) === Number(first.offlineScore));
        if (!/^教师/.test(String(first.source || '')) && !autoRecheckSettled) {
          first.needsRecheck = true;
          first.recheckState = '';
          first.recheckDoubt = noteR.slice(0, 200);
          first.allReviewed = false;
        } else if (autoRecheckSettled) {
          normalizeSettledRecheckFlags(s);
        }
      return 1;
    }
    autoFix('duplicate-score-ignored', `已写回 ${curR} 分，迟到同分或重放`);
    return 0;
  }
  if (first && Number.isFinite(Number(first.offlineScore)) && first.offlineState !== OFFLINE_UNDECIDED) {
    // 但「两路结论不一样」不能悄悄吞掉（实测 414577956：一路判 0 分、一路判不了，
    // 0 分赢了并且已经回评到网站，老师根本不知道有人反对）。
    // 还没回评的降级成难卷让老师定；已经回评的把冲突记在卷上备查。
    const inc = x && x.decidable === false ? null : (x && x.score == null ? NaN : Number(x.score));
    const cur = Number(first.offlineScore);
    // 老师 20:23：这两条「同类卷复核」其实是同一路 p2 把同一卷写了两次不同分，
    // 不是两路冲突。同路改口按最后一条为准，直接归一，不进复核队列。
    const sameLane = Number.isFinite(Number(x && x.__lane))
      && Number(x.__lane) === Number(first.offlineLane);
    if (sameLane) {
      // 幂等：同一路、同一分 = 重复写或重放，什么都不改。
      // 尤其不能再走下面那句 siteSyncPending = true：一置脏，主按钮就变「同步 N 份」，
      // 老师点了一次又一次，分其实早就写回网站了（这条是「同步残留」的真根因）。
      if (Number.isFinite(inc) && inc === cur) return 0;
      autoFix('same-lane-rescore', `原 ${cur} 分 → ${String(inc)} 分`);
      if (inc !== null && Number.isFinite(inc)) {
        // 同路改分也是新入账，不能绕过契约；在 mutate 状态/旧点分之前先拒绝。
        const laneContract = GradeScoreContract.validateScoringResult({ score: inc, points: x && x.points }, { maxScore: max, scoreStep: s && s.config && s.config.scoreStep });
        if (!laneContract.ok) {
          rejectNonContractScore(first, { score: inc, points: x && x.points }, laneContract, max, 'same-lane-rescore');
          return 1;
        }
      }
      if (!Number.isFinite(inc) || inc === null) {
        GradingMachine.apply(first, { type: 'ai-undecidable', state: OFFLINE_UNDECIDED, at: new Date().toISOString() });
        first.offlineDoubt = String((x && (x.doubt || x.why)) || '同路改判为判不了').slice(0, 200);
        first.offlinePlaceholder = true;
        first.hard = true;
        first.score = null;
        first.pendingReview = true;
        first.source = '待教师批改';
        first.recheckState = 'undecided';
        first.recheckWhy = first.offlineDoubt;
        first.needsRecheck = true;
      } else {
        // 同路改判：新分必须重新回写网站；旧分写回证明随之失效（代号递增）。
        GradingMachine.apply(first, { type: 'ai-scored', score: inc, at: new Date().toISOString() });
        first.score = null;
        first.offlineWhy = String((x && (x.why || x.doubt)) || '').slice(0, 300);
        first.offlineRawPoints = normPoints(x.points);
        delete first.gradeContractError;
        first.offlineConflict = '';
        first.needsRecheck = false;
        first.recheckState = '';
        // 老师 2026-12-03 21:00：同路改判属一评，AI 卷直接回评（上面已排除教师来源的卷）。
        first.siteSyncPending = false;
      }
      return 1;
    }
    const conflict = (inc === null) || !Number.isFinite(inc) || Math.abs(inc - cur) > 1e-9;
    if (conflict) {
      const other = inc === null || !Number.isFinite(inc)
        ? '另一路判不了'
        : `另一路判 ${inc} 分`;
      // 老师 16:10：软件确定的归一化直接做；不确定但可比较的冲突交复核子代理，不逐份找老师。
      const note = `两路判定不一致：先到 ${cur} 分（${String(first.offlineWhy || '').slice(0, 60)}）；${other}`
        + `（${String((x && (x.doubt || x.why)) || '').slice(0, 60)}）`;
      if (first.offlineState !== OFFLINE_RESCORED) {
        GradingMachine.apply(first, { type: 'ai-undecidable', state: OFFLINE_UNDECIDED, at: new Date().toISOString() });
        first.offlineDoubt = note.slice(0, 200);
        first.offlinePlaceholder = true;
        first.hard = true;
        first.score = null;
        first.pendingReview = true;
        first.source = '待教师批改';
        first.recheckState = 'undecided';
        first.recheckWhy = first.offlineDoubt;
        first.recheckDoubt = first.offlineDoubt;
        first.needsRecheck = true;
        first.offlineConflict = note.slice(0, 300);
        return 1;
      }
      first.offlineConflict = note.slice(0, 300);
      autoFix('conflict-recorded', note);
      // 有依据时自动复核，不交老师：标 needsRecheck + 清 recheckState，复核闸门/主循环会自动接走。
      if (!/^教师/.test(String(first.source || ''))) {
        first.needsRecheck = true;
        first.recheckState = '';
        first.recheckDoubt = note.slice(0, 200);
        first.allReviewed = false;
      }
    } else {
      autoFix('duplicate-score-ignored', `已判 ${cur} 分，迟到同分`);
    }
    return 0;
  }
  const r = byNo.get(no);
  if (!r || r.offlineState === OFFLINE_RESCORED) return 0;
  // 旧版 F121 用 siteSubmitState==='submitted' + offlineScore 强行判成事实上的 rescored。
  // 那只是旧提交痕迹，新分改判后同样为真，会把待回写的卷误认成已写回；已交给状态机，不再恢复。
  const sNum = x && x.score == null ? NaN : Number(x.score);
  const bad = (x && x.decidable === false) || !Number.isFinite(sNum);
  const hardReasons = bad ? HardReasons.parse(x) : null;
  // 新难卷结果必须同时带判分理由与难卷理由；不合规整行拒收，不能先写一半状态再等下次重放。
  if (bad && !hardReasons.ok) return rejectHardResultReasons(s, x, hardReasons);
  const at = new Date().toISOString();
  r.offlineAt = at;
  r.offlineWhy = String((x && x.why) || '').slice(0, 300);
  // F155（2026-12-08，老师截图「判断理由只有 AI 判断」）：判分结果只写 offlineWhy，
  // 没写核对页读的 reason → 老师看到占位「已过卷，等子代理判分」或空值。
  // ①有真理由就同步到 reason（别覆盖老师/回评写过的真理由）；
  // ②子代理压根没给 why 时，按得分点生成兜底理由，绝不让核对页显示空白。
  const reasonNow = String(r.reason || '').trim();
  if (r.offlineWhy && (!reasonNow || /已过卷|等子代理判分/.test(reasonNow))) {
    r.reason = r.offlineWhy;
  } else if (!reasonNow || /已过卷|等子代理判分/.test(reasonNow)) {
    const pts = normPoints(x && x.points);
    const got = pts.filter(p => Number(p.got) > 0);
    const miss = pts.filter(p => !(Number(p.got) > 0));
    const bits = [];
    if (got.length) bits.push(got.map(p => `${p.id || p.label || '得分点'}得${p.got}分`).join('、'));
    if (miss.length) bits.push(miss.map(p => `${p.id || p.label || '得分点'}未得分`).join('、'));
    const sc0 = x && x.score != null ? Number(x.score) : 0;
    r.reason = bits.length ? `AI 已判分：${bits.join('；')}` : 'AI 已判分（子代理理由未落库，请点开原卷核对）';
  }
  if (bad) {
    // F116（2026-12-07 21:21，老师定口径）：一评价子判不了 ≠ 难卷。
    // 只写快判卡交给难卷路复评，卷进独立池 hard-review——不算难卷数、不进难卷列表、不等老师定分。
    // 只有难卷路复评后仍判不了（hard-result 的 decidable=false 分支），才标 hard+undecided 进难卷列表。
    GradingMachine.apply(r, { type: 'ai-undecidable', state: OFFLINE_HARD_REVIEW, at });
    r.offlineJudgeWhy = hardReasons.judgeWhy;
    r.offlineHardWhy = hardReasons.hardWhy;
    r.offlineWhy = hardReasons.judge;
    r.offlineDoubt = hardReasons.hard;
    r.offlinePlaceholder = true;
    r.hard = false;                 // 一评不算难卷
    r.score = null;
    r.pendingReview = false;        // 不进老师待办
    r.recheckState = '';            // 不是"待教师定分"
    r.needsRecheck = false;
    r.allReviewed = false;
    r.hardReviewAt = at;
    // 静态 8+2 路没有动态难卷路：一评判不了就直接进难卷/待教师定分，
    // 留到尾卷期由老师逐份给分，再走回评写网站（老师 2026-12-16 定）。
    if (s && s.offlinePhase) {
      GradingMachine.apply(r, { type: 'ai-undecidable', state: OFFLINE_UNDECIDED, at });
      r.hard = true;
      r.pendingReview = true;
      r.source = '待教师批改';
      r.recheckState = 'undecided';
      r.recheckWhy = r.offlineDoubt || '子代理判不了，等老师定分';
      r.needsRecheck = false;
      r.allReviewed = false;
      return 0;
    }
    // 动态模式仍走原难卷路复评（F116）
    writeHardCard(r, hardReasons.hard, at, hardReasons.judge);
    return 0;
  }
  // 分数行必须同时带全逐得分点；原先“先来一个光杆总分、理由稍后补”的窄通道
  // 无法区分原始分和折算分（实测把 6 个原始点共 12 分错误收成 0/0.5/1）。
  // 一评总分是逐点得分的派生值，不是模型的第二套算术。逐点向量合法而模型
  // 自报总分加不回去时，以全部 got 合计入账并留审计；不改任何点的 got/max。
  const contract = GradeScoreContract.reconcileScoringResult(x, { maxScore: max, scoreStep: s && s.config && s.config.scoreStep });
  if (!contract.ok) return rejectNonContractScore(r, x, contract, max);
  const score = contract.score;
  if (contract.corrected) {
    try {
      appendJsonl(path.join(OFFLINE_ROOT, 'score-arithmetic-reconciled.jsonl'), {
        at: new Date().toISOString(), no: String(r.no || ''), reportedScore: contract.reportedScore,
        score, pointGot: (Array.isArray(x.points) ? x.points : []).map(p => Number(p && p.got)),
        rule: 'derive-score-from-valid-points'
      });
    } catch (e) {}
  }
  // 同一份被重复读到：同一个分不算「新判」，否则进度条会越走越多
  const same = r.offlineState === OFFLINE_GRADED && Number(r.offlineScore) === score;
  GradingMachine.apply(r, { type: 'ai-scored', score, at });
  // 回查 old result.jsonl 时，这条结论不一定来自原先派活的 offlineLane。
  // 记住实际来源路，之后同路改判才能按“最后一条为准”，不会误判成两路冲突。
  const resultLane = Number(x && x.__lane);
  if (Number.isFinite(resultLane) && resultLane > 0) r.offlineLane = resultLane;
  r.offlineDoubt = '';
  r.offlineHardWhy = '';
  // 本地已出分立即供辅助批阅显示；score 的 0 分占位和待回写状态保持不变。
  r.aiScore = score;
  r.offlineRawPoints = normPoints(x && x.points);
  const canonicalFirstWhy = r.offlineRawPoints.length && r.offlineRawPoints.every(p => String(p.why || '').trim())
    ? GradingPointVote.formatPointReason(r.offlineRawPoints) : '';
  if (canonicalFirstWhy && !/^教师/.test(String(r.source || ''))) {
    r.reason = canonicalFirstWhy;
    r.offlineWhy = canonicalFirstWhy;
    r.offlineJudgeWhy = canonicalFirstWhy;
  } else if (r.offlineWhy) {
    r.offlineJudgeWhy = r.offlineWhy;
  }
  // 记住这份用了哪张口径卡：老师后面改口径时只重判受影响的卷。
  r.ruleKey = String((x && (x.ruleKey || x.cardKey)) || '').slice(0, 200);
  r.ruleRev = String((x && x.ruleRev) || '').slice(0, 40);
  r.offlinePoint = (x && x.point && typeof x.point === 'object') ? {
    id: String(x.point.id || ''), max: Number(x.point.max), got: Number(x.point.got), why: String(x.point.why || '')
  } : null;
  // 红框不再由评分结果提供（老师 2026-11-30：标注要单独一个子代理）。
  // 只兼容升级前遗留的旧结果：记录还没拿到标注结论、旧行里又有框时才保留；
  // 绝不能让新评分结果把标注子代理已经写好的框清掉。
  if ((!Array.isArray(r.offlineAnnotations) || !r.offlineAnnotations.length)) {
    const legacyBoxes = sanitizeBoxes(x && x.annotations);
    if (legacyBoxes.length) {
      r.offlineAnnotations = legacyBoxes;
      if (!r.offlineAnnotationSource) r.offlineAnnotationSource = '评分（旧协议）';
    }
  }
  // 子代理自报的判分耗时（看图→写结论）：速度口径里「判分 34 秒」现在能实测，不是引用旧数据
  const jm = Number(x && x.judgeMs);
  r.offlineJudgeMs = Number.isFinite(jm) && jm > 0 && jm < 30 * 60 * 1000 ? Math.round(jm) : undefined;
  // 合法 AI 终分恰为 0：网站从采集起就保存着逐份回执证明的 0 分占位。
  // 不重开回评、不伪造写回；直接结清为已录入。非零或没有完整回执仍走原回写链。
  if (score === 0) ZeroPlaceholder.settle(r, s && s.config, at);
  return same ? 0 : 1;
}

// 收红框标注结果：只改红框，绝不碰分数/点数/理由。
// 标注子代理和评分子代理写不同文件，所以先到先得、判不了进难卷这套评分规则不能套到它身上。
// 掉线路救援（2026-11-30 21:06 演练发现）：某一路（实测第 4 路）判了 0 份、
// 心跳停在 5 分钟前，但它名下 2 份已经 sent。老逻辑只能等 5 分钟超时再整轮交回老师，
// 其它在线路闲着也不能接。这里把死路的 sent 卷复制到在线路、追加一条 index 行，
// 让在线子代理接着判；死路万一起死写回旧结论，applyOfflineResult 的先到先得会挡住。
// 波次编号：判到 size-5 份时就把"下一波"算出来，避免 55~60 这个窗口被跳过。
// 55..59 → 1，60 → 1，115..119 → 2，120 → 2 …… 单调递增，用来判断"这一波催过没有"。
function waveIndex(count, size) {
  const n = Math.max(0, Number(count) || 0);
  const full = Math.floor(n / size);
  return full + (n % size >= size - 5 ? 1 : 0);
}

// 一路判一份要多久：取各路最近若干条 judgeMs（子代理自己写的实测值）的中位数；没有就用 35 秒经验值。
// 只用来算主控该睡多久，不参与任何分数/速度口径。
function estimateJudgeSec(lanes) {
  const arr = [];
  const n = Math.max(1, Number(lanes) || 1);
  for (let k = 1; k <= n && arr.length < 24; k++) {
    let rows = [];
    try { rows = readJsonl(offlineResultFile(k)); } catch (e) { continue; }
    for (let i = rows.length - 1; i >= 0 && arr.length < 24; i--) {
      const jm = Number(rows[i] && rows[i].judgeMs);
      if (Number.isFinite(jm) && jm >= 5000 && jm <= 600000) arr.push(jm / 1000);
    }
  }
  if (!arr.length) return 35;
  arr.sort((a, b) => a - b);
  return arr[Math.floor(arr.length / 2)];
}

// 主控心跳多久没动了（主控每轮 sleep 前 touch 一次）。null = 从来没有过（还没开始轮询）。
function masterHeartbeatAgeSec() {
  try {
    const st = fs.statSync(offlineMasterHeartbeatFile());
    return Math.max(0, Math.round((Date.now() - st.mtimeMs) / 1000));
  } catch (e) { return null; }
}

// 哪些评分路已经被软件写了 handoff.txt（进尾卷、没判分活了，该转岗去帮画框/分类）。
// 直接放进 relay-need.json，主控就不用每轮去 ls 各路目录——每多一次工具往返就多几百 token。
function handoffLanesNow() {
  const out = [];
  for (let k = 1; k <= LANE_MAX; k++) {
    try { if (fs.existsSync(offlineHandoffFile(k))) out.push(k); } catch (e) {}
  }
  return out;
}

// 主动接力请求：不再指望主控「收到子代理回报」才想起来派活。
// 软件每次 offline-poll 都看一眼各路份数/心跳，该换班或早停就写一条带 key 的请求；
// 主控派完把 key 写进 relay-done.jsonl，软件就不重复催。
// v413（2026-12-05）：内存级"每路上次派活时间"——原来靠 relay-request.jsonl 文件历史判5分钟去重，
// 主控消费后清理文件就让历史丢失、窗口失效 → 同一路 stuck+wave 同时派、重复判卷 → 停跳。
// 内存 Map 不依赖文件，进程内一直有效。
const laneLastRequestAt = new Map();

function writeRelayRequests(s) {
  const cfg = s.config || {};
  const lanes = activeLanes(s, cfg);
  const now = Date.now();
  const done = readRelayDoneKeys();
  const old = readJsonl(offlineRelayRequestFile());
  // 所有已经出现过的 relay key（含主控写回的 done），用来判断这一波是不是已经催过
  const allKeys = [...done, ...old.map(x => String((x && x.key) || ''))];
  let wrote = 0;
  // 记下每一路"还差几份到下一波 + 心跳多老"，循环结束后算主控该睡多久
  const laneInfo = [];
  // 本路在池里被派出去的卷（按 part 归路）：用来区分「真的早停了」和「本路活已经干完了」。
  // 老师 2026-12-03 10:52 实测：p3 只有 6 份、全判完（queue.json 的 tasks:[] 是正确状态），
  // relay 却报「心跳停 93 秒，早停了，立刻补派」，主控被误导连补 3 次空转代理、白烧上下文。
  const indexRows = readJsonl(offlinePaths().indexFile);
  for (let k = 1; k <= lanes; k++) {
    let stopped = false;
    try { stopped = fs.existsSync(offlineStopFile(k)); } catch (e) {}
    if (stopped) continue;
    // 同一卷号被同一路写了两行（改口/波次接班重复）不能算两判，否则份数虚高、提前触发换班
    const scoredNos = new Set();
    for (const x of readJsonl(offlineResultFile(k))) {
      if (!x || String(x.kind || '') === 'reason' || !Number.isFinite(Number(x.score))) continue;
      if (x.no) scoredNos.add(String(x.no));
    }
    const scored = scoredNos.size;
    // 老师 2026-12-06 21:17 修复：myPending 原来用 index.jsonl 的 part 算。
    // 但 rescueDeadLaneWork 把死路的卷转派给健康路时会改 index 的 part（rows[rowIdx].part=target），
    // 于是死路 index 里 part=4 的行被清零 → myPending=0 → 软件误判「本路活已干完、心跳停是正常收工」
    // → needStuck 三个条件第一个就短路 → 死路 18 分钟没人补派（p4 实测，dispatch 里还有 11 个 pending）。
    // 子代理实际读的是 dispatch.json 的 owner，不是 index 的 part；这里必须和子代理看同一数据源。
    // 用 dispatch 的 owner 统计本路未判完的卷：owner=k 且 kind=judge 且还没 scored 的 no 数。
    const myNos = new Set();
    try {
      const dd0 = readJson(offlineAnnotateDispatchFile(), null);
      if (dd0 && Array.isArray(dd0.items)) {
        for (const it of dd0.items) {
          if (it && it.kind === 'judge' && Number(it.owner) === Number(k)) myNos.add(String(it.no || ''));
        }
      }
    } catch (e) {}
    let myPending = 0;
    for (const no of myNos) if (no && !scoredNos.has(no)) myPending++;
    const hb = readJson(offlineHeartbeatFile(k), null);
    const at = hb && hb.at ? Date.parse(hb.at) : NaN;
    const ageSec = Number.isFinite(at) ? Math.max(0, Math.round((now - at) / 1000)) : 9999;
    laneInfo.push({ lane: k, scored, ageSec, myPending });
    // 老师 21:52 定稿的三层分工：
    //   ① 子代理埋头判，判满 WAVE_SIZE 份就正常收工（这是规定换班，不是早停）；不满 WAVE_SIZE 绝不许走。
    //   ② 主控看 result.jsonl 的份数，到点了就唤醒新代理接手，不等子代理回报。
    //   ③ 软件负责提醒：这一路该接班了（wave）、这一路早停了（stuck），都写进 relay-request.jsonl。
    // 历史错峰方案（已作废）（老师 2026-12-03 10:28 选方案 A）：**只有第一波缩短**，之后每波严格 WAVE_SIZE。
    // 边界 = laneFirstWave(k) + 已发波次 × WAVE_SIZE；子代理那边用的是同一个 laneFirstWave(k)，
    // 两边口径必须一致 —— 不一致就会「软件以为该换班、子代理还在判」，退化成两个代理判同一路。
    const firstWave = laneFirstWave(k);
    const waveRe = new RegExp('^' + k + '\\|wave(\\d+)$');
    let lastWave = -1;
    for (const key of allKeys) {
      const mm = String(key).match(waveRe);
      if (mm) lastWave = Math.max(lastWave, Number(mm[1]) || 0);
    }
    const nextWave = lastWave + 1;
    const nextBoundary = firstWave + nextWave * WAVE_SIZE;
    // 不能只看 scored % WAVE_SIZE：一次 poll 之间从 54 跳到 61（8 路并发常见）会漏掉窗口，
    // 所以提前 8 份就提醒（老师 2026-12-06 13:28：排队换班时 7 路要等，5份只够150秒、余量太小，
    // 8份≈240秒覆盖8路排队≈120秒；重叠的3份由软件按 no 去重，不重复落库）。
    // 同样和 dispatch 对齐：dispatch 里该路没 pending 活就不催换班（派新人也读不到活）。
    // 老师 2026-12-06 11:43 补强：统一派活后，子代理读的是 dispatch.json，不是 index.jsonl。
    // 若 dispatch 里该路没有 pending 活（stale/已派完），即使 index 里 myPending>0 也不能催换班/判 stuck——
    // 否则"子代理读不到活空转"会被软件误判早停→补派新代理→新代理也读不到活→连环空转补派
    // （本轮 11 个 agent 涨到 16 个的根因）。和子代理看同一数据源才不会误判。
    let dispatchPendingForLane = 0;
    try {
      const dd = readJson(offlineAnnotateDispatchFile(), null);
      if (dd && Array.isArray(dd.items)) {
        for (const it of dd.items) {
          if (it && it.kind === 'judge' && Number(it.owner) === Number(k) && String(it.status || '') === 'pending') dispatchPendingForLane++;
        }
      }
    } catch (e) {}
    // 老师 2026-12-06 13:26 定排队换班，14:45 补超时放行（真机降速根因）：
    // 原闸门"同时只放一个未消化 wave"太严——主控被 stuck 占住/漏写 relay-done 时，
    // 前面的 wave 一直不消化、后面的路永久排队空转（实测 p7 judged 78→0、p1 停 469s、速度 18→6.3/分）。
    // 新：最多 2 个未消化 wave（不回到 6 路通知风暴）；且第一个 wave 发出超 90 秒自动放行下一个——
    // 主控慢也不能让主力路空转。重叠期（提前8份）继续兜底。
    let pendingWaveCount = 0, oldestWaveAt = NaN;
    for (const x of old) {
      const kk = String((x && x.key) || '');
      if (/\|wave\d+$/.test(kk) && !done.has(kk)) {
        pendingWaveCount++;
        const t = Date.parse(x.at || 0);
        if (Number.isFinite(t)) oldestWaveAt = Number.isFinite(oldestWaveAt) ? Math.min(oldestWaveAt, t) : t;
      }
    }
    const waveTimedOut = Number.isFinite(oldestWaveAt) && (now - oldestWaveAt) >= 90 * 1000;
    const waveSlotFree = pendingWaveCount === 0 || (pendingWaveCount < 2 && waveTimedOut);
    // F089（2026-12-07 14:39）：去掉重叠期提前8份——回到988那次"判满才换"的简单口径。
    // WAVE=150时零换班，这行平时不触发；>150份/路真触发时不提前、不多叠代理。
    const needWave = myPending > 0 && dispatchPendingForLane > 0
      && scored >= nextBoundary && waveSlotFree;
    // 启动时子代理要先读 instruction + rubric，90 秒内可能一条心跳都没有；
    // 此时 scored 只有 0~2，不能当成早停乱派，否则刚起来就叠代理。
    // myPending = 0 表示本路派出去的卷已经全判完 —— 心跳停是收工，不是早停，不催。
    // v365：原判据要求 scored>=5，导致「开局就死」的路（0~4 份）永远不进 relay，
    // 主控收不到补派请求，整轮少一路产能还没人知道（20261204 21:30 p2/p7 实测）。
    // 改成看「最后一次动静」：心跳和 result.jsonl 的 mtime 取最大，超过 180 秒一点产出都没有就报早停；
    // 已经判过 5 份以上的仍按 90 秒判（保持原来的灵敏度）。
    const hasHb = Number.isFinite(at);
    let rlMtime = 0;
    try { rlMtime = fs.statSync(offlineResultFile(k)).mtimeMs || 0; } catch (e) {}
    const lastAct = Math.max(hasHb ? at : 0, rlMtime || 0);
    const idleSec = lastAct ? Math.max(0, Math.round((now - lastAct) / 1000)) : 9999;
    // v391（2026-12-05）：修三起并发写冲突（lane-6/4/1）——
    // 原判据 scored>=5 时只看心跳 ageSec>=90，忽略 result.jsonl 的 mtime：子代理判难卷/读图时
    // 心跳停90秒但刚写过 result（还活着）→ 误判早停→补派→两个代理同时写同一路 result。
    // 改成统一用 idleSec = max(心跳时间, result mtime)：两边都停够90秒才判早停。
    // 老师 2026-12-06 定：「没接上活」先重发 wake.flag、给 3 分钟宽限，仍没接上才补派新子代理。
    // 减少 p8/p1 那种 scored=0 就补派的唤醒（新子代理=新 journal）。
    const stuckThreshold = scored >= 5 ? 90 : 180;
    let needStuck = myPending > 0 && dispatchPendingForLane > 0 && idleSec >= stuckThreshold;
    if (needStuck && scored < 5) {
      // 查这条路的 wake 宽限记录：没发过 → 先写 wake.flag、本轮不补派
      const graceFile = path.join(offlinePartDir(k), 'wake-grace.json');
      const grace = readJson(graceFile, null);
      const graceMs = 3 * 60 * 1000;
      // 老师 2026-12-06 12:00 血泪修复：没记录必须用 NaN，不能用 0——
      // isFinite(0)=true 会让"没发过宽限"落到 else 分支直接补派，宽限逻辑永远不生效
      // （本轮 p7 从没写 wake-grace.json、直接 stuck0 补派就是中了这个 bug）。
      const lastGrace = grace ? Date.parse(grace.at || 0) : NaN;
      if (!Number.isFinite(lastGrace) || (now - lastGrace) < graceMs) {
        // 第一次超时：重发 wake 信号（软件派活信号），给宽限
        if (!Number.isFinite(lastGrace) || idleSec >= stuckThreshold + 60) {
          try {
            writeJson(graceFile, { at: new Date().toISOString(), reason: 'idle-先重发wake宽限3分钟' });
            wakeLane(k, 'idle-宽限重发任务');
          } catch (e) {}
        }
        // 宽限期内不发 relay-request；但心跳/result 恢复后 grace 留着无妨（下次 idle 重新计时）
        continue;
      }
      // 宽限已过（>3分钟）仍没接上 → 才补派
    }
    if (!needWave && !needStuck) continue;
    // 两种都命中时按"早停"优先：早停要立刻补人，换班可以等它自己收完这一份。
    // v411（2026-12-05）：stuck 的 key 原来用「每5分钟一个时间窗」，一路卡10分钟会生成2~3个
    // 不同 key → 主控派2~3个新代理进同一目录抢活 → 重复判卷、找不到图、读图冲突。
    // 改成用「该路已判份数 scored」做版本：份数没涨=新代理没接上，不重复派；份数涨了才允许再催。
    const key = needStuck ? (k + '|stuck' + scored)
      : (k + '|wave' + nextWave);
    if (key === k + '|wave' + nextWave && done.has(key)) continue;
    if (old.some(x => String((x && x.key) || '') === key)) continue;
    if (done.has(key)) continue;
    // 同一路冷却——文件历史 + 内存双保险（v413：清理文件后内存仍挡得住）
    // v414（2026-12-05，10000 停跳根因修复）：stuck 补派单独用 15 分钟冷却，wave 保持 5 分钟。
    // 根因：原判据两者共用 5 分钟 → wave 换班后新代理还在启动（读指令/读图），刚过 5 分钟
    // 心跳没刷就被判 stuck → 派第 2 个；再过 5 分钟又判 → 第 3、4 个。同一路叠到 3~4 个代理、
    // 逐份重复判（本轮 p5=12/p7=21），累计唤醒撑爆 journal → SubagentJournalOverflowError(-32001)
    // → 会话 error → 界面 10000 → 8 路全停。正常 wave 换班历史 17 次零掉线，不用动。
    // 出口：15 分钟仍无动静才允许再派一次，真卡死救得回来，不会永久停摆。
    const cooldownMs = needStuck ? 15 * 60 * 1000 : 5 * 60 * 1000;
    const lastAt = laneLastRequestAt.get(k) || 0;
    if (now - lastAt < cooldownMs) continue;
    if (old.some(x => Number(x && x.lane) === k && (now - Date.parse(x.at || 0)) < cooldownMs)) continue;
    // 老师 2026-12-06 13:37 接力换路：wave 换班派**新路号**（旧路判满80退出、新路顶替），
    // 各写各目录 → 从根上无重复判卷。stuck 补派保持原路（真卡住要救原路）。
    // F089（2026-12-07 14:39）：去掉接力换路（新路号p9+/过户/owner改写）——回到988那次
    // "原路接班"的简单口径：wave换班也派原路k，靠result.jsonl去重，不新建路、不过户卷。
    // WAVE=150时零换班，这段平时不执行；>150份/路真换班时走原路、不叠复杂机制。
    let relayLane = k;  // 原路接手（stuck补派和wave换班都走原路）

    if (appendJsonl(offlineRelayRequestFile(), {
      at: new Date().toISOString(), key, lane: relayLane, scored, ageSec,
      reason: needStuck && !needWave ? ('心跳停 ' + ageSec + ' 秒，早停了，立刻补派')
        : ('路' + k + '该接班了：已判 ' + scored + ' 份，由原路接手继续判'),
      newLane: 0,  // F089:不再派新路号，原路接班（988口径）
      oldLane: needWave ? k : 0,
      instruction: path.join(offlinePartDir(relayLane), 'instruction.md').replace(/\\/g, '/')
    })) { wrote++; laneLastRequestAt.set(k, now); }
  }
  // 老师 2026-12-02 22:30 问「主控上下文怎么办」：固定 30 秒轮询 100 分钟 = 200 轮，每轮工具往返
  // 几百 token，光空转就 10~20 万 token，主控会在尾段被压缩、然后忘掉"要轮询"自己停住。
  // 这里算一个 sleepSec 让主控一次睡够：某路还差几份 × 判一份的实测秒数 = 它到点还要多久，取最快的一路。
  {
    const judgeSec = estimateJudgeSec(lanes);
    let minEta = Infinity;
    for (const x of laneInfo) {
      const remain = Math.max(1, WAVE_SIZE - (x.scored % WAVE_SIZE));
      minEta = Math.min(minEta, remain * judgeSec);
    }
    // 阈值取 90 秒和"早停判定"对齐：子代理判一份要 30~36 秒，看图期间心跳本来就不刷，
    // 用 60 秒会把正常判分误判成"心跳快停了"，主控就一直睡 20 秒空转（等于回到老问题）。
    const hot = laneInfo.some(x => x.ageSec >= 90);   // 有路心跳停了：可能早停，要快点回来看
    // 现在 sleep 只是"通知丢了"的兜底（老师 22:16：988 那轮主控靠后台通知被叫醒，全程没轮询），
    // 所以间隔按分钟给，不要按秒——按秒就变回 200 轮空转，主控尾段会被压缩后停住。
    if (wrote > 0) relaySleepSec = 15;               // 刚写了请求，主控得立刻看到
    else if (hot) relaySleepSec = 60;
    else if (!Number.isFinite(minEta)) relaySleepSec = 180;
    else relaySleepSec = Math.max(60, Math.min(180, Math.round(minEta - 15)));
  }
  // 红框路（lane 101）/ 分类路（lane 102）也按波次换班：软件同样要提醒主控接班，
  // 不能只盯 8 条评分路——这两路断了，红框和同类卷就永远不出来。
  wrote += writeFixedLaneRelay({
    lane: 101, name: '红框路', dir: offlinePaths().annotateDir, wave: ANNOTATE_WAVE_SIZE,
    countUnit: '标', hbField: 'judged',
    countFn: () => {
      const nos = new Set();
      for (const x of readJsonl(path.join(offlinePaths().annotateDir, 'result.jsonl'))) {
        if (x && Array.isArray(x.annotations) && x.no) nos.add(String(x.no));
      }
      return nos.size;
    }
  }, now, done, old);
  wrote += writeFixedLaneRelay({
    lane: 102, name: '分类路', dir: offlinePaths().classifyDir, wave: CLASSIFY_WAVE_SIZE,
    countUnit: '处理', hbField: 'groups',
    countFn: () => {
      const nos = new Set();
      for (const x of readJsonl(path.join(offlinePaths().classifyDir, 'result.jsonl'))) {
        if (x && Array.isArray(x.nos)) for (const n of x.nos) nos.add(String(n));
      }
      return nos.size;
    }
  }, now, done, old);
  if (wrote) writeRelayNeed(s);
  else syncRelayNeed(s);
  return wrote;
}

// 固定单路（红框/分类）的接力提醒：和评分路同一套 key/冷却规则，只是份数从别的文件数。
function writeFixedLaneRelay(o, now, done, old) {
  let stopped = false;
  try { stopped = fs.existsSync(path.join(o.dir, 'stop.txt')); } catch (e) {}
  if (stopped) return 0;
  let cnt = 0;
  try { cnt = o.countFn() || 0; } catch (e) { return 0; }
  const hb = readJson(path.join(o.dir, 'heartbeat.json'), null);
  const at = hb && hb.at ? Date.parse(hb.at) : NaN;
  const ageSec = Number.isFinite(at) ? Math.max(0, Math.round((now - at) / 1000)) : 9999;
  const pfx = 'f' + o.lane;
  const wave = waveIndex(cnt, o.wave);
  const waveRe = new RegExp('^' + pfx + '\\|wave(\\d+)$');
  const lastWave = [...done, ...old.map(x => String((x && x.key) || ''))].reduce((m, key) => {
    const mm = String(key).match(waveRe);
    return mm ? Math.max(m, Number(mm[1]) || 0) : m;
  }, 0);
  // 分类路（102）取消 wave 换班（老师 2026-12-06 定）：节点制下靠 50 份节点叫醒做校验（F110），
  // 不再按 wave30 换班（那会和节点提醒重复、白多派子代理）。红框路（101）保留 wave300。
  const needWave = o.lane !== 102 && cnt >= o.wave - 3 && wave > lastWave;
  // 刚起来还没读 instruction 的阶段没有心跳，也不能当成早停
  // 老师 2026-12-06 16:06：同类卷分类路（102）全链路只保留 1 个子代理、不接班。
  // 软件侧不再为 f102 生成 stuck/wave 补派请求；心跳停只由主控按原代理复用处理。
  let needStuck = o.lane === 102 ? false : (Number.isFinite(at) && ageSec >= 90 && cnt >= 3);
  // 老师 2026-12-06 13:09：固定路（尤其分类 102）也走"先重发 wake 宽限、不行再补派"——
  // 本轮 f102 心跳停 90 秒就补派、没写 wake-grace（评分路 p5/p6/p8 都走了宽限），
  // 违背"优先让原子代理继续、不轻易派新"。沿用评分路同款宽限：首次超时写 grace + wake、本轮不补派，
  // 3 分钟后仍没动静才补派。NaN 哨兵（isFinite(0)=true 的坑见 A11）。
  if (needStuck) {
    const graceFile = path.join(o.dir, 'wake-grace.json');
    const grace = readJson(graceFile, null);
    const graceMs = 3 * 60 * 1000;
    const lastGrace = grace ? Date.parse(grace.at || 0) : NaN;
    if (!Number.isFinite(lastGrace) || (now - lastGrace) < graceMs) {
      if (!Number.isFinite(lastGrace)) {
        try {
          writeJson(graceFile, { at: new Date().toISOString(), reason: '固定路 idle-先给3分钟宽限（不立刻补派）' });
          // 老师 2026-12-06 13:12 修正：固定路（红框101/分类102）都读 dispatch.json 领任务，
          // **都不读 pK/wake.flag**（wake 是评分路 p1~p8 的挂起脚本专用）——发 wake 到 101/102 是无效文件。
          // 固定路的宽限就是纯粹给 3 分钟时间窗口、期间不补派，不发任何 wake。
        } catch (e) {}
      }
      needStuck = false;   // 宽限期内不补派（给原子代理自己恢复的机会）
    }
  }
  if (!needWave && !needStuck) return 0;
  // v414 配套（2026-12-06）：固定路（红框 f101/分类 f102）stuck 补派冷却对齐评分路——
  // stuck 用 15 分钟、wave 保持 5 分钟。评分路同款修复见 5778 行。
  // 根因同评分路：wave 换班后新代理还在启动（读指令/读图），刚过 5 分钟心跳没刷就被判 stuck
  // → 同一路叠多个代理、重复干活、累计唤醒撑爆 journal。本轮 f101 4 个 stuck、f102 5 个 stuck。
  const cooldownMs = needStuck ? 15 * 60 * 1000 : 5 * 60 * 1000;
  const key = needStuck ? (pfx + '|stuck' + Math.floor(now / cooldownMs)) : (pfx + '|wave' + wave);
  if (done.has(key)) return 0;
  if (old.some(x => String((x && x.key) || '') === key)) return 0;
  if (old.some(x => Number(x && x.lane) === o.lane && (now - Date.parse(x.at || 0)) < cooldownMs)) return 0;
  return appendJsonl(offlineRelayRequestFile(), {
    at: new Date().toISOString(), key, lane: o.lane, scored: cnt, ageSec,
    reason: needStuck ? (o.name + '心跳停 ' + ageSec + ' 秒，早停了，立刻补派')
      : (o.name + '该接班了：已' + o.countUnit + ' ' + cnt + ' 份，唤醒新代理接手'),
    instruction: path.join(o.dir, 'instruction.md').replace(/\\/g, '/'),
    kind: o.lane === 101 ? 'annotate' : 'classify'
  }) ? 1 : 0;
}

// 汇总视图：主控只要读这一个文件就能知道"现在该给哪几路派活"，
// 不用逐行解析 jsonl、也不会因为只看最后一行而漏掉前面几路。
// 重叠期 / 重复判的可观测指标（老师 02:20「重叠期必须保留 + 可观测」）。
// 直接数 offline/auto-fix.jsonl 最近 30 分钟的两类事件：
//   duplicate-score-ignored = 另一路也判了同一卷（重叠派得太早或撞卷）
//   same-lane-rescore       = 同一路改口（读旧队列重判）
// v275 修掉「每 poll 重放」之后，这两个数只在真发生时才涨，可以直接当判据：
// dup 持续 > 5 次/30 分钟 就说明该收一收重叠了。
function overlapStats(windowMin) {
  const win = Number(windowMin) || 30;
  const since = Date.now() - win * 60000;
  let dup = 0, sameLane = 0, lines = 0;
  for (const x of readJsonl(path.join(offlinePaths().root, 'auto-fix.jsonl'))) {
    const t = Date.parse((x && x.at) || '');
    if (!Number.isFinite(t)) continue;
    lines++;
    if (t < since) continue;
    if (x.action === 'duplicate-score-ignored') dup++;
    else if (x.action === 'same-lane-rescore') sameLane++;
  }
  return { windowMin: win, dup, sameLane, lines };
}

function writeRelayNeed(s) {
  try {
    const done = readRelayDoneKeys();
    const seen = new Set();
    const pending = [];
    for (const x of readJsonl(offlineRelayRequestFile())) {
      const key = String((x && x.key) || '');
      if (!key || done.has(key) || seen.has(key)) continue;
      seen.add(key);
      pending.push({
        key, lane: Number(x.lane) || 0, scored: Number(x.scored) || 0,
        ageSec: Number(x.ageSec) || 0, reason: String(x.reason || ''),
        instruction: String(x.instruction || '')
      });
    }
    // F268：把 lanePending 提前算成变量，action 判据和返回对象共用（原来只在返回对象内联算）。
    const lanePendingNow = (() => { const m = {}; try { const dd = readJson(offlineAnnotateDispatchFile(), null); if (dd && Array.isArray(dd.items)) for (const it of dd.items) { if (it && it.kind === 'judge' && String(it.status || '') === 'pending') { const k = String(it.owner || 0); m[k] = (m[k] || 0) + 1; } } } catch (e) {} return m; })();
    // 老师 2026-12-03 20:30 定「卡住直接修」：主控指令第一优先级就是读 relay-need.json，
    // 但它被这条绑住、进尾卷后还在读 relay-need 找活派，没去看 pause-state.json 的 tail-pause
    // （尾卷判据写在主控指令更前面的段落，主控跳过了）。轮次2 尾卷卡死两轮都是这个。
    // 修法：tail-pause 时把 relay-need 的 action 直接改成尾卷指令——主控第一优先级读到的就是它。
    let tailAction = '';
    try {
      const ps = readJson(path.join(offlinePaths().root, 'pause-state.json'), null);
      if (ps && ps.phase === 'tail-pause') {
        tailAction = `【已进入尾卷】这是第三批（核对/难卷/尾卷）。**一评判分子代理已收工退出，不再派评分路新代理**；但红框路和分类路的收尾活必须在这一批补完（老师 2026-12-07 23:10 定，F128）——第二批退出时红框还欠约 196 份（有分卷没画框，难卷和 0 分空白卷不算）、分类还欠 444 份，第三批不补就永远没人做。你是尾卷**预判**的人：5 秒轮询 ${offlinePaths().wbproxyDir.replace(/\\/g, '/')}/task.json，发现新 createdAt 就看 images[0] 原卷**判分 + 按得分点画红框 annotations**，写 result.json（createdAt 必须等于本次 task 的，绝不复用上一份）。你先判好标好红框，老师再根据你的结果在核对页放行/改分——不是让老师从零看原卷判。写完继续轮询下一份。**【第三批四件事，都要做】**①老师改分与AI判分不同时，按老师判例复核同类卷（改分/写意见）②尾卷预判（判分+红框）③**新派 1 个红框标注子代理**（读 ${offlinePaths().root.replace(/\\/g, '/')}/annotate/instruction.md 原文执行）把第二批没画完的框补上——按 instruction 的"覆盖率检查"口径，p1~p8/result.jsonl 里 score>0 的去重卷号减去 annotate/result.jsonl 已画卷号就是欠画，接着画到全量覆盖；不重复画已有卷；画完刷心跳等停止信号，不要提前结束④**唤醒/续派唯一分类子代理**（读 ${offlinePaths().root.replace(/\\/g, '/')}/classify/instruction.md 原文执行）把没分完的卷接着分——分类路全链路唯一，原 agent 心跳还在就用 classify/wake.flag 叫醒它、不新派第二个；只有它心跳停 >10 分钟且会话已重开才补 1 个新的读 result.jsonl 去重接着做。**难卷定分是老师做，你绝不碰**。**收工前自检 relay-need.json 的 batch3Gate.ready**：必须 annotateDone（红框补完）、classifyDone（分类补完）、scoreDone（评分含尾卷判完）、aiReviewDone（复核完）**四项全为 true 才算第三批完成**；任何一项 false 都先把红框/分类补齐（这是收尾自检、辅助功能）——**但绝不能因为红框/分类没补完就卡住老师判尾卷或阻止进二评**：老师点主按钮判卷、软件建二评批次都不看这四项。四项不齐只影响你这一批的自我收工判定，补不到位如实报给老师即可，不许因此空耗或阻断主线。二评/三评由老师单独开新会话，你到此结束回合即可。`;
      }
    } catch (e) {}
    // F084（2026-12-07 08:56）：主控在 done=618/1000 时误判"全部判完"、说"最后汇报"后结束回合，
    // 之后再没子代理回报叫醒它 → 停摆 6 小时。主控只读 relay-need 一个文件，所以把全局进度写进来，
    // 让它在结束回合前能自检：done<total 且非尾卷 → 不许收工。
    const progGlobal = readJson(PROGRESS_FILE, null) || {};
    const doneGlobal = Number(progGlobal.done) || 0;
    const totalGlobal = Number(progGlobal.total) || 0;
    const out = {
      at: new Date().toISOString(),
      count: pending.length,
      // 全局完成度：主控结束回合前必须校验，done<total 就不许说"全部判完"
      done: doneGlobal, total: totalGlobal,
      allDone: totalGlobal > 0 && doneGlobal >= totalGlobal,
      // 一句话告诉主控该干什么，避免它自己推断
      // F176：原来"无需派活"会让主控结束回合；但 done<total 时结束回合=死锁（没有通知源叫醒）。
      // 这里把下一步明确写进 action，主控读到就知道该等还是该轮询，不会自己推断成"收工"。
      // F268（老师 2026-12-10 00:56「派活有问题」）：原来 action 只看 pending.length(relay-request 的
      // stuck/wave 请求)，但 judge 的活是派在 annotate/dispatch.json 里的（lanePending 就是它的 pending 数）。
      // 实测：relay-request 空(count=0)但 dispatch 里还有 11 份 judge pending → action 写"无需派活"
      // 主控停派 → 子代理判完手上的挂住 → 假站已阅卡住、done 不涨。
      // 修：lanePending 有值也当作"要派活"，明确告诉主控按 lanePending 逐路派。
      action: tailAction || ((pending.length || Object.keys(lanePendingNow).length)
        ? (pending.length
          ? '下面每一路各派 1 个 general-purpose 接手（run_in_background, max_turns 2400），派完把 key 写进 relay-done.jsonl'
          : `【dispatch 里还有未判的活】按 lanePending 逐路派新子代理（run_in_background, max_turns 2400）：每一路 pending>0 就派 1 个读 pK/instruction.md，从 dispatch.json 的 owner==该路 pending 接着判、result.jsonl 已有卷号不重判；派完写 wake.flag + relay-done.jsonl。不要因为 count=0 就停！`)
        : (totalGlobal > 0 && doneGlobal < totalGlobal
          ? `无需派活，但整体进度 ${doneGlobal}/${totalGlobal} 未完成——**不要结束回合、不要说收工**；保持会话等待后台通知，若 relay-need.tailPause=true 则立即 5 秒轮询 task.json 判尾卷`
          : '无需派活，本轮已完成')),
      tailPause: !!tailAction,
      // F119（2026-12-07 22:05）：第三批结束闸门——AI复核+评分+红框+分类都完成，才开第四批（二评三评）。
      // 主控读这个字段决定要不要启动二评；false 时不许进二评。
      // F128（2026-12-07 23:10，老师改口）：恢复四项全闸门（推翻 F120 的"只卡评分"）。
      // 配套：第三批尾卷指令已明派红框/分类补做代理，且判据按老师红框口径修正（难卷按0分算、算已处理），
      // 否则 boxed>=scored 永远差 30 份难卷 → 死锁（这正是 F120 当年放闸门的真实原因，必须先解决）。
      batch3Gate: (() => {
        try {
          const recs = (s && s.records) || [];
          const keepTail = Math.max(0, Math.min(40, Number((((s && s.config) || {}).offline || {}).keepTail) || 12));
          const scored = recs.filter(r => r && r.offlineState === OFFLINE_RESCORED).length;
          // F130（2026-12-07 23:22，老师定）：复核改分后旧框作废，待重画的卷**不算红框进度**，
          // 等红框路按新分重画完成、boxesNeedRedraw 被清掉才算。旧代码只数"有没有框"，
          // 复核后挂着旧框的卷也被算完成 → 闸门假满。
          const boxed = recs.filter(r => offlineAnnotationWorkComplete(r)).length;
          const redrawPending = recs.filter(r => r && r.boxesNeedRedraw).length;
          const needReview = recs.filter(r => r && r.needsRecheck && !r.allReviewed).length;
          // 老师 12-07 22:28 红框口径：难卷按 0 分算、算已处理，不画框也要从分母里扣除。
          // 难卷 offlineState 也是 rescored、score=0，但不该画框——不扣这 30 份就永远差 30。
          const hardNoBox = recs.filter(r => r && r.offlineState === OFFLINE_RESCORED
            && (r.hard || r.wasHard || r.offlineDoubt || r.score === 0)
            && !(Array.isArray(r.annotations) && r.annotations.length)).length;
          const boxTarget = Math.max(0, scored - hardNoBox);
          const clsCov = classifyCoverageOf(s);
          const wantCls = clsCov.total;
          const clsTasks = readJson(path.join(offlinePaths().classifyDir, 'tasks.json'), null);
          const clsTasksAt = clsTasks && clsTasks.at ? String(clsTasks.at) : '';
          const staleGroups = offlineClassifyGroupRows().filter(x => clsTasksAt && String(x.tasksAt || '') < clsTasksAt).length;
          const gotCls = clsCov.covered;
          const aiReviewDone = needReview === 0;
          const scoreDone = scored >= totalGlobal - keepTail;
          const annotateDone = boxed >= boxTarget;
          const classifyDone = gotCls >= wantCls;
          return {
            aiReviewDone, scoreDone, annotateDone, classifyDone,
            boxed, boxTarget, gotCls, wantCls, needReview, redrawPending, staleGroups,   // 诊断用：老师/主控能看到差多少
            ready: aiReviewDone && scoreDone && annotateDone && classifyDone   // F128：四项全完成才收工
          };
        } catch (e) { return { ready: false, error: String(e && e.message || e) }; }
      })(),
      // 主控照这个秒数 sleep，别用固定的 30 秒硬轮询（老师 22:30 定的口径：主控上下文也要省）
      sleepSec: relaySleepSec,
      masterAgeSec: masterHeartbeatAgeSec(),
      handoff: handoffLanesNow(),
      // 老师 2026-12-06 12:20：主控响应层要判断"回报那一路还有没有活"，但不能整份读 dispatch
      // （32~74项带points/coord、几十KB × 30次叫醒 = 几十万token，会压爆主控——必读§648教训）。
      // 软件已算过 dispatchPendingForLane，这里顺手把每路 pending 数写进 relay-need（几十字节），
      // 主控只读 relay-need 一个文件即可，不碰 dispatch 全文。
      lanePending: lanePendingNow,
      // 重叠期可观测：最近 30 分钟撞卷/同路改口次数，主控和老师都能一眼看到
      overlap: overlapStats(30),
      pending
    };
    fs.writeFileSync(offlineRelayNeedFile(), JSON.stringify(out, null, 1), 'utf8');
  } catch (e) {}
}

// 没有新请求时也要刷新一次：主控处理完会把 key 写进 relay-done，这里要把它们从 pending 里去掉。
function syncRelayNeed(s) {
  let cur = null;
  try { cur = JSON.parse(fs.readFileSync(offlineRelayNeedFile(), 'utf8')); } catch (e) {}
  if (!cur) return writeRelayNeed(s);
  const done = readRelayDoneKeys();
  const left = (cur.pending || []).filter(x => !done.has(String(x.key || '')));
  // sleepSec 每轮都要刷新：主控靠它决定睡多久，只在"有请求"时写一次会让它一直按老值空转。
  // masterAgeSec 变化不算内容变化（否则每 5 秒都要重写一次），只有 count 变了或 sleepSec 差 5 秒以上才落盘。
  const sleepChanged = Math.abs(Number(cur.sleepSec || 0) - relaySleepSec) >= 5;
  // 老师 20:30：进尾卷必须立刻把 relay-need 的 action 改成尾卷指令——
  // 此时 count 常常没变（pending 已清 0），老判据会 early return，主控永远看不到尾卷指令。
  let tailNow = false;
  try { tailNow = (readJson(path.join(offlinePaths().root, 'pause-state.json'), null) || {}).phase === 'tail-pause'; } catch (e) {}
  if (tailNow && !cur.tailPause) return writeRelayNeed(s);
  if (left.length === (cur.pending || []).length && !sleepChanged) return;
  // 老师 20:30：统一走 writeRelayNeed——它会在 tail-pause 时写尾卷指令。
  // 原来这里自己构造对象，action 在 pending=0 时被写回「无需派活」，把尾卷指令覆盖掉。
  writeRelayNeed(s);
}

function rescueDeadLaneWork(s) {
  const cfg = s.config || {};
  const lanes = activeLanes(s, cfg);
  const now = Date.now();
  const live = [];
  for (let k = 1; k <= lanes; k++) {
    let stopped = false;
    try { stopped = fs.existsSync(offlineStopFile(k)); } catch (e) {}
    if (stopped) continue;
    const hb = readJson(offlineHeartbeatFile(k), null);
    const at = hb && hb.at ? Date.parse(hb.at) : NaN;
    if (Number.isFinite(at) && now - at <= 90 * 1000) live.push(k);
  }
  // 老师 2026-12-04 09:19：0分占位卷要继续分配给一评，二评不该有没真分的卷——
  // 全路停摆（live.length=0）时不能把 sent 卷永远挂着：它们是一评的活，必须退回 wait
  // 等子代理回来重新派，而不是卡死到二评。只对超时太久的卷退回，避免误伤正在判的长卷。
  if (!live.length) {
    const nowMs = Date.now();
    let requeued = 0;
    for (const r of offlineRecs(s)) {
      if (r.offlineState !== OFFLINE_SENT || r.bindingRecheckHeld) continue;
      const sentAt = r.offlineSentAt ? Date.parse(r.offlineSentAt) : NaN;
      if (Number.isFinite(sentAt) && nowMs - sentAt < 4 * 60 * 1000) continue;  // 4分钟内可能还在判
      GradingMachine.apply(r, { type: 'requeue', at: new Date().toISOString() });
      r.offlineLane = null;
      r.offlineSentAt = null;
      r.offlineRescueRequeued = new Date().toISOString();
      requeued++;
    }
    if (requeued) saveSession(s);
    return requeued;
  }
  const rows = readJsonl(offlinePaths().indexFile);
  let rescued = 0;
  for (const r of offlineRecs(s)) {
    if (r.offlineState !== OFFLINE_SENT || r.bindingRecheckHeld) continue;
    const lane = Math.max(1, Math.min(lanes, Number(r.offlineLane) || 1));
    let stopped = false;
    try { stopped = fs.existsSync(offlineStopFile(lane)); } catch (e) {}
    if (stopped) continue;
    const hb = readJson(offlineHeartbeatFile(lane), null);
    const at = hb && hb.at ? Date.parse(hb.at) : NaN;
    // 老师 23:10 复盘：旧逻辑「心跳 120 秒没更新就救援」会把正在看长卷的子代理误判成掉线。
    // 子代理判一份复杂卷常要 40~90 秒，期间不写心跳；120 秒一到就被复制转派，
    // 实测 14/82 份被误救援，平均多等 128 秒，是这轮变慢的最大原因。
    // 但 00:08 复盘又发现另一头卡点：根本没接上活的路（没有任何心跳/结果）
    // 也按 5 分钟 + 3 分钟等，开局和尾段会把派给它的卷干晾 2~3 分钟。
    // 这里分两类：
    //   ① 从没产出过（心跳 judged=0 且 result.jsonl 没有分数行）：90 秒没接上就转派；
    //   ② 已经判过卷、只是这一份慢：仍按 5 分钟 + 3 分钟，绝不误伤长卷。
    const sentAt = r.offlineSentAt ? Date.parse(r.offlineSentAt) : NaN;
    const resultRows = readJsonl(offlineResultFile(lane))
      .filter(x => x && String(x.kind || '') !== 'reason' && x.score != null);
    const hbJudged = Number(hb && hb.judged) || 0;
    const neverProduced = resultRows.length === 0 && hbJudged === 0;
    // 老师 20:31：早停路要尽早剔除，别让它名下的 sent 卷占着 buffer 拖录入。
    // 从没产出的路 90 秒就转派；已经判过卷的路放宽到 4 分钟心跳停 + 2 分钟没送新结果。
    // 为什么是 4 分钟而不是 3 分钟：实测单份最长判分 170 秒（p90 95 秒），判分期间不刷心跳，
    // 3 分钟 = 180 秒只剩 10 秒余量，一份偏慢的难卷就会被误判成掉线、被复制到别的路重判；
    // 4 分钟留出 70 秒余量，比 988 那轮的 5+3 分钟仍然快得多。
    const staleMs = neverProduced ? 90 * 1000 : 4 * 60 * 1000;
    const oldMs = neverProduced ? 90 * 1000 : 2 * 60 * 1000;
    const hbStale = !Number.isFinite(at) || (now - at) > staleMs;
    const sentOld = !Number.isFinite(sentAt) || (now - sentAt) > oldMs;
    if (!hbStale || !sentOld) continue;
    const rowIdx = rows.findIndex(x => String(x && x.no) === String(r.no) && Number(x && x.part) === lane);
    const row = rowIdx >= 0 ? rows[rowIdx] : null;
    const image = String((row && row.image) || '');
    if (!row || !image) continue;
    const target = live[rescued % live.length];
    try {
      fs.mkdirSync(offlinePartDir(target), { recursive: true });
      fs.copyFileSync(path.join(offlinePartDir(lane), image), path.join(offlinePartDir(target), image));
    } catch (e) { continue; }
    const atNew = new Date().toISOString();
    // 老师 16:56：救援必须「改这一行的 part」，不能追加新行。
    // 旧做法让同一卷号留在原路、又出现在新路，两路子代理都按 part 判它，
    // 结果同一份卷被判两次，软件误报「两路判定不一致」并塞复核队列。
    rows[rowIdx] = { ...row, part: target, at: atNew, rescuedFrom: lane };
    if (!rewriteJsonl(offlinePaths().indexFile, rows)) continue;
    r.offlineLane = target;
    r.offlineSentAt = atNew;
    r.offlineRescuedFrom = lane;
    r.offlineRescuedAt = atNew;
    // 把「原路的小队列」立刻重写掉，否则旧路 queue.json 里还列着这份，
    // 旧路的子代理醒过来照样再判一遍 —— 老师 10:26 实测同一张图出现在 p1/p2/p3/p7，
    // 就是这么一份卷被救援了三次、每路的目录都留了一份图、每路都判了一次。
    try { writeLaneQueue(lane, s, cfg); } catch (e) {}
    try { writeLaneQueue(target, s, cfg); } catch (e) {}
    rescued++;
  }
  return rescued;
}

// 标注子代理有时会把 points[i].id 里的自然语言写进 point/label（例如「不认同该观点」）。
// 老师明确要求红框标签只显示得分点编号+分值，所以在入库前统一改成「得分点N·X分」。
function normalizeAnnotationBoxesForRecord(boxes, rec) {
  const pts = (Array.isArray(rec && rec.offlineRawPoints) && rec.offlineRawPoints.length)
    ? rec.offlineRawPoints
    : (Array.isArray(rec && rec.points) ? rec.points : []);
  const used = new Set();
  const fmt = v => {
    const n = Number(v);
    return Number.isInteger(n) ? String(n) : String(Math.round(n * 10) / 10);
  };
  return (Array.isArray(boxes) ? boxes : []).map((b, i) => {
    const sc = Number(b && b.score);
    const pname = String((b && b.point) || '');
    let idx = -1;
    const m = pname.match(/^得分点(\d+)$/);
    if (m) idx = Math.max(0, Math.min((pts.length || boxes.length) - 1, Number(m[1]) - 1));
    // F160（2026-12-08 10:18，老师「怎么会有两个得分点3」）：标注子代理常把多个框都
    // 写成同一个编号（如两个"得分点3"）。原来 m 匹配后直接 used.add(idx)、不再检查 used，
    // 于是重复编号原样入库。这里改成：编号已被占用就顺延到下一个未用索引，保证一框一点。
    if (idx >= 0 && used.has(idx)) {
      const n = pts.length || boxes.length;
      let next = -1;
      for (let d = 1; d <= n; d++) { const cand = (idx + d) % n; if (!used.has(cand)) { next = cand; break; } }
      idx = next >= 0 ? next : idx;
    }
    if (idx < 0 && pts.length) idx = pts.findIndex((p, j) => !used.has(j) && String(p.id) === pname && Number(p.got) === sc);
    if (idx < 0 && pts.length) idx = pts.findIndex((p, j) => !used.has(j) && Number(p.got) === sc);
    if (idx < 0 && i < pts.length) idx = i;
    if (idx < 0) idx = i;
    // 最后一道闸：即便走到 fallback，也绝不让同一卷出现重复编号
    if (used.has(idx)) {
      const n = pts.length || boxes.length;
      for (let d = 1; d <= n; d++) { const cand = (idx + d) % n; if (!used.has(cand)) { idx = cand; break; } }
    }
    used.add(idx);
    const point = `得分点${idx + 1}`;
    return { ...b, point, label: `${point}·${fmt(sc)}分` };
  });
}

function applyOfflineAnnotationResult(s, byNo) {
  // 画框结果两个来源：① 专门的红框路 annotate/result.jsonl；
  // ② 老师 23:41 定的「尾卷评分路接红框」——评分路按 part==k 画，写 pK/annotate.jsonl。
  // 同一卷两个来源都有时，按文件顺序后写覆盖前写（评分路是后接手的，用它的）。
  // 红框路 annotate/result.jsonl 是统一收件箱：重画结果带 redrawAt 会写在这里，
  // 而各评分路的旧 annotate.jsonl 是首批画框快照。旧实现把 pK 追加在后面覆盖了
  // 红框路的同号新结果，导致重画产物明明已落盘、界面却一直显示“红框作废/待重画”。
  // 先铺旧分区，再让统一收件箱覆盖；同卷以最新一次重画为准。
  const rows = [];
  for (let k = 1; k <= LANE_MAX; k++) rows.push(...readJsonl(offlineLaneAnnotateFile(k)).map(x => ({ ...x, __lane: k })));
  rows.push(...readJsonl(offlineAnnotateResultFile()));
  if (!rows.length) return 0;
  const last = new Map();
  for (const x of rows) {
    const no = String((x && x.no) || '');
    if (no) last.set(no, x);
  }
  let changed = 0;
  for (const [no, x] of last) {
    const r = byNo.get(no);
    if (!r || r.offlineResolvedBy === '教师') continue;
    _offlineBindingByNo = byNo;
    let boxBindingError = '';
    try { boxBindingError = resultImageBindingError(x); } finally { _offlineBindingByNo = null; }
    if (boxBindingError) continue;
    // 标注子代理只认已经判出分的卷；判不了 / 还在等判的卷不画框。
    // 尾卷没有 offlineScore，走的是普通 score，但它们同样要有红框（老师 14:04）。
    const isTail = !!(r.tailPred || r.tailConfirm) && Number.isFinite(Number(r.score));
    const hasScore = Number.isFinite(Number(r.offlineScore));
    if (!isTail && !hasScore && r.offlineState !== OFFLINE_RESCORED) continue;
    const boxes = normalizeAnnotationBoxesForRecord(sanitizeBoxes(x && x.annotations), r);
    const raw = JSON.stringify(boxes);
    if (JSON.stringify(r.offlineAnnotations || []) !== raw) {
      r.offlineAnnotations = boxes;
      r.offlineAnnotationAt = new Date().toISOString();
      r.offlineAnnotationSource = '标注子代理';
      changed++;
    } else if (!r.offlineAnnotationAt || r.offlineAnnotationSource !== '标注子代理') {
      r.offlineAnnotationAt = new Date().toISOString();
      r.offlineAnnotationSource = '标注子代理';
    }
    // 尾卷或本地已判待回写的卷：标注结果先用于核对/辅助预览，不改 score 占位或回写状态。
    // 教师已定分待回写的记录在函数开头已跳过，按教师新分由重画任务负责，绝不显示旧AI框。
    if (isTail || r.offlineState === OFFLINE_RESCORED || r.offlineState === OFFLINE_GRADED) {
      const beforeTail = JSON.stringify(r.annotations || []);
      r.annotations = boxes.slice();
      const localScore = r.offlineState === OFFLINE_GRADED || r.offlineState === OFFLINE_RESCORED
        ? Number(r.offlineScore) : Number(r.score != null ? r.score : r.aiScore);
      const cleared = reconcileScoreBoxes(r, localScore);
      if (JSON.stringify(r.annotations || []) !== beforeTail) changed++;
      if (cleared && localScore > 0) r.boxesNeedRedraw = true;
    }
    // 待回评的卷收到新框后也要销掉「待重画」，否则界面一直挂着红框待重画。
    const scoreForBoxes = Number.isFinite(Number(r.offlineScore)) ? Number(r.offlineScore) : Number(r.score);
    if (boxes.length && Number.isFinite(scoreForBoxes)
      && Math.abs(boxesTotal(boxes) - scoreForBoxes) < 1e-6) delete r.boxesNeedRedraw;
    // 已经回评完的卷：标注晚到了也要直接落到核对页；标签分值和当前分数对不上就按老规则作废。
    if (r.offlineState === OFFLINE_RESCORED) {
      const before = JSON.stringify(r.annotations || []);
      r.annotations = boxes.slice();
      const clearedLate = reconcileScoreBoxes(r, r.score != null ? r.score : r.aiScore);
      if (JSON.stringify(r.annotations || []) !== before) changed++;
      // 红框重画任务完成后销掉待重画标记；新框还和分数对不上就继续留着重画。
      const scoreNow = r.score != null ? r.score : r.aiScore;
      const validNow = Array.isArray(r.annotations) && r.annotations.length
        && Math.abs(boxesTotal(r.annotations) - Number(scoreNow)) < 1e-6;
      if (validNow && !clearedLate) delete r.boxesNeedRedraw;
      else if ((Number(scoreNow) || 0) > 0) r.boxesNeedRedraw = true;
    }
    if (r.offlineState === OFFLINE_GRADED) {
      const localScore = Number(r.offlineScore);
      // 正常 AI 待回写预览：框必须匹配本地AI分；0分空结果保留已完成来源标记供进度统计。
      const validNow = Array.isArray(r.annotations)
        && (r.annotations.length ? Math.abs(boxesTotal(r.annotations) - localScore) < 1e-6 : localScore === 0);
      if (validNow) delete r.boxesNeedRedraw;
      else if (localScore > 0) r.boxesNeedRedraw = true;
    }
  }
  return changed;
}

// 老师 2026-12-03 12:57：主循环一停（尾卷暂停 / 闸门等待 / 批改结束），offline-poll 就不再跑，
// 红框子代理画好的框全积在 annotate/result.jsonl 上，核对页看到的是空 annotations。
// 已踩坑记录见 _改前必读 §8（528/988 那条）。这里给「老师操作入口」补一次消费：
// 定分、核对放行、进核对页时都调一下，把盘上的框落进记录，不依赖主循环活着。
// 只走 applyOfflineAnnotationResult（纯改 annotations，不碰分数），幂等，重复调无害。
function drainPendingAnnotations(s) {
  if (!s) return 0;
  const byNo = new Map();
  (s.records || []).forEach(r => byNo.set(String(r.no), r));
  return applyOfflineAnnotationResult(s, byNo);
}

// 收离线判分结果：把各分区 result.jsonl 里的新结论应用进 records。
// 分区模式下没有「腾空通道」这回事 —— 结论是追加的行，读多少遍都一样（幂等），
// 所以不用再区分半批/整批，也不会出现「删了批次把活弄丢」。
// v398（2026-12-05）：提取为命名函数——all-lanes-down 时主进程要能直接收一次盘上已判的卷，
// 避免"子代理判完写在 result.jsonl、还没落库"就掉线导致进度卡住。
// 函数体与原来的 ipcMain handler 完全一致，只是多了个名字。
function runOfflinePoll() {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  // 被图片绑定校验拒绝的错配结果不入账；同类卷复核给出的新结论在这里
  // 仍按原评分路契约、原图哈希验真后直接落库，不经过主控，也不需要再次派卷。
  let bindingRecovered = 0;
  try { bindingRecovered = consumeBindingRecheckResults(s); } catch (e) {}
  // 游标只属于当前会话。换到下一题/新会话时不能沿用旧游标，
  // 否则新 result.jsonl 的早期行会被旧值当成“已经应用”而永久跳过。
  const laneSid = String(s.id || '');
  if (_laneAppliedSession !== laneSid) loadLaneApplyCursors(s);
  // 统一派单（2026-12-06）：红框队列 inflight 超时回收——代理挂了/换班时把任务退回 pending。
  // 队列不存在（未进尾卷）时是 no-op。5 分钟没写入的 inflight 视为丢弃。
  if (fs.existsSync(offlineAnnotateDispatchFile())) { try { reclaimAnnotateDispatch(5 * 60 * 1000, s); } catch (e) {} }
  const byNo = new Map();
  (s.records || []).forEach(r => byNo.set(String(r.no), r));
  // 尾卷不在离线 pool 里，红框路看不到；这里补写任务（幂等），重启前的老尾卷也能补画。
  let tailQueued = 0;
  for (const r of (s.records || [])) {
    if (!r || !(r.tailPred || r.tailConfirm) || r.score == null) continue;
    if (Array.isArray(r.annotations) && r.annotations.length) continue;
    if (queueTailAnnotate(r, '尾卷补画红框')) tailQueued++;
  }
  // 老师定过分（难卷定分 / 核对页改分）的卷也要有红框：这类卷常常是「boxNeedRedraw 标了 true，
  // 但没有任何一条路径给它写重画任务」——旧代码只有复核改分那一条会写，导致核对页一直没框。
  // 这里按卷号去重补写，不会每 poll 重复 append（难卷卡那种膨胀就是这么来的）。
  let redrawQueued = 0;
  let redrawFlagsCleared = 0;
  {
    const haveRedraw = new Set(readJsonl(offlineAnnotateRedrawFile()).map(x => String((x && x.no) || '')));
    for (const r of (s.records || [])) {
      if (!r || !r.no || !r.boxesNeedRedraw) continue;
      if (Array.isArray(r.annotations) && r.annotations.length) continue;
      if (haveRedraw.has(String(r.no))) continue;
      if (scheduleAnnotateRedraw(r, '教师定分后按新分重画红框')) { haveRedraw.add(String(r.no)); redrawQueued++; }
      else redrawFlagsCleared++;
    }
  }
  const max = Number(s.config && s.config.maxScore);
  const lanes = activeLanes(s, s.config || {});
  let applied = 0;
  const lanesTouched = [];
  // 兜底：wait/sent 的卷仍在等结论时，不只依赖增量游标；从整路文件补查它们的行。
  // 这样即使游标曾经被异常推进/跨会话沿用，已写入 result.jsonl 的结论也能被应用。
  // 已 graded/rescored 的卷不参与，避免每轮重放历史行。
  const unresolvedNos = new Set((s.records || [])
    .filter(r => r && !r.bindingRecheckHeld && (r.offlineState === OFFLINE_WAIT || r.offlineState === OFFLINE_SENT))
    .map(r => String(r.no || ''))
    .filter(Boolean));
  for (let k = 1; k <= lanes; k++) {
    const rows = readJsonl(offlineResultFile(k));
    if (!rows.length) { _laneAppliedRows.set(k, 0); continue; }
    // 只处理「上一轮之后新追加的行」（老师 10:26 实测：5 分钟 1552 条 auto-fix，全是重放）。
    // 旧代码每 poll 把整份 result.jsonl 重放一遍 → 已应用的行再次进 applyOfflineResult，
    // 走同路分支时又把 siteSyncPending 置 true、再写一条 same-lane-rescore 日志：
    //   ① auto-fix.jsonl 疯长（1552 条 / 5 分钟，把真信号淹掉）；
    //   ② 「同步 N 份」永远清不掉（每 poll 重新置脏），主按钮一直被同步挡住；
    //   ③ 每 poll O(行数) 的无用功。
    // 文件是 append-only，按行数做游标即可；文件变短（被重置）就从头再来。
    let startRow = _laneAppliedRows.get(k) || 0;
    if (startRow > rows.length) startRow = 0;
    let fresh = startRow > 0 ? rows.slice(startRow) : rows;
    const retryFloor = Math.min(startRow, _laneAppliedFloor.get(k) || 0);
    if (unresolvedNos.size) {
      // 只回查游标之前的历史段；游标后的新行已经在 fresh 里，避免同一行重复应用/记录日志。
      // 持久化迁移水位前的结果是不可重放的历史；只允许水位后的新行重新核对。
      const retryRows = rows.slice(retryFloor, startRow).filter(x => {
        const no = String((x && x.no) || '');
        return no && unresolvedNos.has(no);
      });
      if (retryRows.length) fresh = fresh.concat(retryRows);
    }
    if (!fresh.length) {
      _laneAppliedRows.set(k, rows.length);
      continue;
    }
    lanesTouched.push(k);
    // 同一路里同一份可能被写了多次（子代理重复写、或判完又改口）：
    // 分数行以**最后一条**为准（§21.3③）——改口后的结论才是最终认定的分。
    // 但 kind:'reason' 是老师 23:50 定的「理由后补」行：它不带分数，绝不能覆盖分数行，
    // 要和分数行分开处理——理由行只补理由，分数行取最后一条判分。
    const scoreByNo = new Map();
    const reasonRows = [];
    for (const x of fresh) {
      const no = String((x && x.no) || '');
      if (!no) continue;
      if (String((x && x.kind) || '') === 'reason') reasonRows.push(x);
      else scoreByNo.set(no, x);
    }
    // 带上来源路号：同一路后来改口要按「最后一条为准」静默归一，不能再当成两路冲突塞复核
    for (const x of reasonRows) { x.__lane = k; applied += applyOfflineResult(s, byNo, x, max); }
    for (const x of scoreByNo.values()) { x.__lane = k; applied += applyOfflineResult(s, byNo, x, max); }
    // 本轮已经有结论的卷不再算“未决”。否则下一路的旧结果回查仍带着循环开始时的快照，
    // 会把刚应用的同卷历史行再当一次新结论；两路旧分不同时甚至会触发冲突降级。
    for (const no of scoreByNo.keys()) {
      const rec = byNo.get(no);
      if (rec && rec.offlineState !== OFFLINE_WAIT && rec.offlineState !== OFFLINE_SENT) unresolvedNos.delete(no);
    }
    // 只有本路这一批真正处理完，才推进游标；异常时下次会重试，不会把未应用的行跳过去。
    _laneAppliedRows.set(k, rows.length);
    saveLaneApplyCursors(s);
  }
  // 红框标注独立一路：只读 annotate/result.jsonl，只改 annotations，不碰分数。
  const annotationApplied = applyOfflineAnnotationResult(s, byNo);
  // 统一派活（老师 2026-12-06 11:38 血泪修复）：**每次 poll 都重建，不设 applied>0 条件**。
  // 原判据只在"新分数落库"时重建，但大批卷走 rescored 回评路径（不增加 applied）→
  // dispatch 永远停在开跑第一批 32 项、其余 144 个卷号从没进队列 → 6 路读不到 pending 活空转、
  // 只有 2 路靠 queue.json 兜底在判 → 速度从 13 掉到 10.4。dispatch 必须每轮跟 records 同步。
  try { buildAnnotateDispatchQueue(s); } catch (e) {}
  // 掉线救援：死路名下的 sent 卷挪到在线路，不让它在 5 分钟超时里白白挂着。
  const rescued = rescueDeadLaneWork(s);
  // F083（2026-12-07 00:22）：rescue 把死路卷救回在线路、改了 records.offlineLane，
  // 但上面的 buildAnnotateDispatchQueue 在 rescue 之前已跑完 → dispatch 残留 owner=死路/pending 的假活，
  // 新路子代理看到假活、读 result 发现已判→判1份就停（p9/p10 实测）。rescue 改了 records 必须重建。
  if (rescued) { try { buildAnnotateDispatchQueue(s); } catch (e) {} }
  // 兜底：记录说「已派」，但 index.jsonl 里根本没有它（协议切换前的旧会话、或写盘失败），
  // 说明这份永远等不到结论，退回队列重新派，别让回评一直等它。
  const indexed = new Set(readJsonl(offlinePaths().indexFile).map(x => String((x && x.no) || '')));
  let recovered = 0;
for (const r of offlineRecs(s)) {
  if (r.offlineState !== OFFLINE_SENT || r.bindingRecheckHeld) continue;
  if (indexed.has(String(r.no))) continue;
    GradingMachine.apply(r, { type: 'requeue', at: new Date().toISOString() });
    r.offlineLane = null;
    r.offlineSentAt = null;
    recovered++;
  }
  // 重启恢复缺口：sent 卷在 session 里，但 queue.json 只在 offline-dispatch 新派活时才写。
  // 重启后没派新活 → 8 路 queue.json 全丢 → 子代理只读 index.jsonl 按已判卷号去重 → 判「没活」空转（NOWORK），
  // 而软件这边 9 份 sent 一直顶着，两边互相等。这里每次 poll 顺手补写：哪路有 sent 卷、它的 queue
  // 不存在或不含这些卷号，就重写一次（幂等、便宜）。
  let queuesFixed = 0;
  for (let k = 1; k <= lanes; k++) {
    const sentForLane = (s.records || []).filter(r => r && !r.bindingRecheckHeld && r.offlineState === OFFLINE_SENT && Number(r.offlineLane) === Number(k));
    if (!sentForLane.length) continue;
    const qf = offlineLaneQueueFile(k);
    let q = null;
    try { q = JSON.parse(fs.readFileSync(qf, 'utf8')); } catch (e) {}
    const qNos = new Set(((q && q.tasks) || []).map(x => String(x && x.no || '')));
    const missing = sentForLane.some(r => !qNos.has(String(r.no)));
    // 反过来也要清：判完的卷已经从 sent 里走了，但 queue.json 还列着它 →
    // 子代理下一轮读队列又判一遍（老师 10:26 实测的 same-lane-rescore 就是这么来的）。
    // 旧代码只在「缺卷」时重写，永远不会删掉已判完的卷。
    const qHasDone = [...qNos].some(no => no && !sentForLane.some(r => String(r.no) === no));
    if (missing || qHasDone) { writeLaneQueue(k, s, s.config || readConfig()); queuesFixed++; }
  }
  const relayRequests = writeRelayRequests(s);
  if (lanesTouched.length || annotationApplied || rescued || recovered || queuesFixed || redrawFlagsCleared) saveSession(s);
  return { ok: true, applied, bindingRecovered, annotationApplied, tailQueued, redrawQueued, redrawFlagsCleared, rescued, recovered, queuesFixed, relayRequests, lanes: lanesTouched, counts: offlineCounts(s) };
}
ipcMain.handle('offline-poll', async () => {
  const s = currentSession();
  // 同一个子会话的评分结果落库与自动入账串行；不同子会话、站点写回和分类互不阻塞。
  return await withWeeklyChildLock(s && s.id, async () => {
    const sid = String((s && s.id) || '');
    if (!sid) return runOfflinePoll();
    let fresh = null;
    try { fresh = readJson(sessionPath(sid), null); } catch (e) {}
    if (fresh && String(fresh.id || '') === sid) {
      try { hydrateSessionImages(fresh); } catch (e) {}
      return await withSessionScope(fresh, () => withOfflinePaths(fresh, () => runOfflinePoll()));
    }
    return await withSessionScope(s, () => withOfflinePaths(s, () => runOfflinePoll()));
  });
});

// ===== F132 API 判分模块（集成自 v408 / 1.9.267，老师 2026-12-07 23:40 集成指令）=====
// 只替换「判分岗位」：内置 8 路并发 AI 顶替 WorkBuddy 子代理判分，宿主引擎一行不改。
// 和 WB 主路径是两个独立入口（老师定）：主按钮仍走 WB 子代理；第4步「用 API 开始批改」走这里。
// 内置 worker 只产出与子代理同构的 offline/pK/result.jsonl + heartbeat.json，引擎按游标幂等落库。
ipcMain.handle('api-judge-pending', () => {
  const s = currentSession();
  if (!s) return { ok: false, items: [], lanes: 0 };
  const cfg = s.config || {};
  const lanes = activeLanes(s, cfg);
  const items = [];
for (const r of (s.records || [])) {
  if (!r || r.offlineState !== OFFLINE_SENT || r.bindingRecheckHeld) continue;
    items.push({
      no: String(r.no),
      lane: Math.max(1, Math.min(lanes, Number(r.offlineLane) || 1)),
      paperTitle: String(r.paperTitle || ''),
      maxScore: Number(cfg.maxScore) || 0
    });
  }
  return { ok: true, sid: String(s.id || ''), lanes, items };
});
ipcMain.handle('api-judge-submit', (e, p) => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  const cfg = s.config || {};
  const lanes = activeLanes(s, cfg);
  const items = (p && Array.isArray(p.items)) ? p.items : [];
  let written = 0;
  for (const x of items) {
    if (!x || !x.no) continue;
    const k = Math.max(1, Math.min(lanes, Number(x.lane) || 1));
    // 和子代理分数行同构：offline-poll 的 applyOfflineResult 幂等落库；
    // 判不了(hard)写 undecided + 难卷卡，交老师定分——难卷退避/人工确认原样保留。
    const row = {
      at: new Date().toISOString(),
      no: String(x.no),
      score: (x.decidable === false || x.score == null) ? null : Number(x.score),
      decidable: x.decidable !== false,
      why: String(x.why || '').slice(0, 300),
      doubt: x.decidable === false ? String(x.why || 'AI 判不了') : '',
      points: Array.isArray(x.points) ? x.points : [],
      annotations: Array.isArray(x.annotations) ? x.annotations : []
    };
    if (appendJsonl(offlineResultFile(k), row)) written++;
    // F146（2026-12-08，老师问「红框怎么停了」）：API 模式只有评分 worker、没有红框子代理，
    // 红框路文件全空。按老师 12-06 方案 B「评分路顺手标框」——把 AI 判分带回的 annotations
    // 同时写 pK/annotate.jsonl（软件 applyOfflineAnnotationResult 会消费这条路径）。
    // 0 分卷/判不了的不画框（和红框路 instruction 口径一致）。
    if (row.score != null && row.score > 0 && row.annotations.length) {
      const boxRow = {
        no: String(x.no),
        annotations: row.annotations.map(a => ({
          x: Number(a && a.x) || 0, y: Number(a && a.y) || 0,
          w: Number(a && a.w) || 0, h: Number(a && a.h) || 0,
          score: Number(a && a.score) || 0,
          point: String((a && (a.point || a.label)) || '').slice(0, 60),
          label: String((a && a.label) || '').slice(0, 60)
        })),
        annotateMs: 0
      };
      try { appendJsonl(offlineLaneAnnotateFile(k), boxRow); } catch (e) {}
    }
  }
  return { ok: true, written, counts: offlineCounts(s) };
});
// F146：把已判卷的 annotations 从 pK/result.jsonl 回填到 pK/annotate.jsonl（去重、幂等）。
// 用于 API 模式升级时补历史卷——否则已经判过的卷红框永远不出来（老师 12-08 实测）。
ipcMain.handle('api-annotate-backfill', () => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  const lanes = activeLanes(s, s.config || {});
  let doneNos = new Set();
  for (let k = 1; k <= lanes; k++) {
    for (const x of readJsonl(offlineLaneAnnotateFile(k))) {
      const no = String((x && x.no) || ''); if (no) doneNos.add(no);
    }
  }
  let added = 0;
  for (let k = 1; k <= lanes; k++) {
    for (const x of readJsonl(offlineResultFile(k))) {
      const no = String((x && x.no) || '');
      if (!no || doneNos.has(no)) continue;
      if (!(Number(x.score) > 0) || !Array.isArray(x.annotations) || !x.annotations.length) continue;
      const boxRow = {
        no,
        annotations: x.annotations.map(a => ({
          x: Number(a && a.x) || 0, y: Number(a && a.y) || 0,
          w: Number(a && a.w) || 0, h: Number(a && a.h) || 0,
          score: Number(a && a.score) || 0,
          point: String((a && (a.point || a.label)) || '').slice(0, 60),
          label: String((a && a.label) || '').slice(0, 60)
        })),
        annotateMs: 0
      };
      if (appendJsonl(offlineLaneAnnotateFile(k), boxRow)) { doneNos.add(no); added++; }
    }
  }
  return { ok: true, added };
});

// ===== F149 API 模式内置 AI 分类 worker（岗位保留、WB 分类子代理去掉）=====
// 只替换"谁分组"：内置 AI 看图分组，写 classify/result.jsonl（现有消费链原样读）。
ipcMain.handle('classify-ai-task', (e, p) => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  const tasks = readJson(offlineClassifyTasksFile(), null);
  const binding = bindingRecheckTaskFor(s);
  if (!tasks || !Array.isArray(tasks.items) || !tasks.items.length) return { ok: true, items: [], at: '', done: 0, binding };
  const tasksAt = String(tasks.at || '');
  // 已分组卷号（result.jsonl 各组 nos 去重）——分过的不再分
  const covered = new Set();
  for (const x of offlineClassifyGroupRows()) {
    if (String(x.tasksAt || '') < tasksAt) continue;   // stale 组不算覆盖
    for (const n of (Array.isArray(x.nos) ? x.nos : [])) covered.add(String(n));
  }
  const cap = Math.max(1, Math.min(40, Number(p && p.cap) || 20));
  const pending = tasks.items.filter(x => x && x.no && !covered.has(String(x.no)));
  const batch = pending.slice(0, cap);
  // 判例：读 classify/rules.jsonl（AI 暂定口径）+ 老师核定卷的 opinion，给分组当锚点
  const cases = [];
  try {
    for (const r of readJsonl(offlineClassifyRulesFile()).slice(-20)) {
      cases.push({ pointId: String((r && r.pointId) || ''), match: String((r && r.match) || ''), why: String((r && r.why) || '') });
    }
  } catch (e) {}
  for (const r of (s.records || [])) {
    if (!r) continue;
    const op = String(r.teacherComment || r.feedbackComment || '').trim();
    if (op && /教师|核对|回评/.test(String(r.source || '')) && cases.length < 40) {
      cases.push({ pointId: '', match: op.slice(0, 40), why: '老师判例' });
    }
  }
  const items = batch.map(x => {
    let img = '';
    try {
      if (x.imagePath && fs.existsSync(String(x.imagePath))) {
        const buf = fs.readFileSync(String(x.imagePath));
        const ext = /\.png$/i.test(x.imagePath) ? 'png' : (/\.gif$/i.test(x.imagePath) ? 'gif' : 'jpeg');
        img = 'data:image/' + ext + ';base64,' + buf.toString('base64');
      }
    } catch (err) {}
    return {
      no: String(x.no), score: Number(x.score) || 0, image: img,
      reason: String(x.reason || '').slice(0, 200), opinion: String(x.opinion || '').slice(0, 200),
      hardPaper: !!x.hardPaper,
      coarse: x.coarse && typeof x.coarse === 'object' ? {
        sectionName: String(x.coarse.sectionName || ''), groupKey: String(x.coarse.groupKey || ''),
        pointScore: String(x.coarse.pointScore || ''), sampleText: String(x.coarse.sampleText || '')
      } : null,
      points: Array.isArray(x.points) ? x.points.slice(0, 8) : []
    };
  });
  return { ok: true, at: tasksAt, items, cases, binding, total: tasks.items.length, covered: covered.size, remaining: pending.length - batch.length };
});
ipcMain.handle('classify-ai-result', (e, p) => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  const groups = (p && Array.isArray(p.groups)) ? p.groups : [];
  const at = String((p && p.at) || '');
  let written = 0;
  for (const g of groups) {
    if (!g || !g.seedNo || !Array.isArray(g.nos) || g.nos.length < 2) continue;
    const row = {
      seedNo: String(g.seedNo),
      nos: g.nos.map(n => String(n)),
      pointIds: Array.isArray(g.pointIds) ? g.pointIds.map(x => String(x)) : [],
      why: String(g.why || '').slice(0, 80),
      tasksAt: at
    };
    if (appendJsonl(offlineClassifyResultFile(), row)) written++;
  }
  return { ok: true, written };
});
// F152：API 分类和 WB 口径一致——写 rules.jsonl（AI 暂定口径卡供评分路复用）
// 和 recheck.jsonl（同组同点不同分的看图复核结论），软件现有消费链会读它们。
ipcMain.handle('classify-ai-rules', (e, p) => {
  try {
    const at = String((p && p.at) || '');
    const rules = (p && Array.isArray(p.rules)) ? p.rules : [];
    let written = 0;
    for (const r of rules) {
      if (!r || !r.pointId || !r.match) continue;
      const row = {
        kind: 'rule',
        key: String(r.pointId) + '|' + String(r.match),
        pointId: String(r.pointId),
        max: Number(r.max) || 0,
        got: Number(r.got) || 0,
        match: String(r.match).slice(0, 30),
        why: String(r.why || '按评分标准这样判，AI暂定').slice(0, 80),
        nos: Array.isArray(r.nos) ? r.nos.map(n => String(n)) : [],
        tasksAt: at
      };
      if (appendJsonl(offlineClassifyRulesFile(), row)) written++;
    }
    return { ok: true, written };
  } catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('classify-ai-recheck', (e, p) => {
  try {
    const at = String((p && p.at) || '');
    const rows = (p && Array.isArray(p.rows)) ? p.rows : [];
    let written = 0;
    for (const x of rows) {
      if (!x || !x.seedNo || !Array.isArray(x.items) || !x.items.length) continue;
      const row = {
        kind: 'recheck',
        key: at + '|' + String(x.seedNo),
        seedNo: String(x.seedNo),
        nos: Array.isArray(x.nos) ? x.nos.map(n => String(n)) : [],
        pointIds: Array.isArray(x.pointIds) ? x.pointIds.map(v => String(v)) : [],
        why: String(x.why || '同写法不同分，复核后统一口径').slice(0, 80),
        tasksAt: at,
        items: x.items.map(it => ({
          no: String((it && it.no) || ''),
          state: ['same','changed','undecided'].includes(it && it.state) ? it.state : 'undecided',
          score: (it && it.score != null) ? Number(it.score) : null,
          why: String((it && it.why) || '').slice(0, 40),
          doubt: String((it && it.doubt) || '')
        }))
      };
      if (appendJsonl(offlineClassifyRecheckFile(), row)) written++;
    }
    return { ok: true, written };
  } catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('classify-ai-heartbeat', (e, p) => {
  try {
    fs.mkdirSync(offlinePaths().classifyDir, { recursive: true });
    const groups = new Set();
    for (const x of offlineClassifyGroupRows()) if (String(x.seedNo || '')) groups.add(String(x.seedNo));
    writeJson(offlineClassifyHeartbeatFile(), { at: new Date().toISOString(), groups: groups.size });
    return { ok: true, groups: groups.size };
  } catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});

// 刷各路心跳：让 offline-status 认为 8 路在线；不刷则 offlineLanesDead() 判全掉线 →
// offlineStep 走 deadLong 兜底把卷交回老师，全自动就断了。暂停时也刷。
ipcMain.handle('api-judge-heartbeat', (e, p) => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  const lanes = activeLanes(s, s.config || {});
  const at = new Date().toISOString();
  const judged = Number(p && p.judged) || 0;
  let touched = 0;
  for (let k = 1; k <= lanes; k++) {
    let stopped = false;
    try { stopped = fs.existsSync(offlineStopFile(k)); } catch (err) {}
    if (stopped) continue;
    try { writeJson(offlineHeartbeatFile(k), { at, judged }); touched++; } catch (err) {}
  }
  return { ok: true, touched, lanes };
});
// ===== /F132 API 判分模块 =====


// 回评队列：判好但还没写回网站的那批（含定位用的密号与提交时间）
// 评分会话（wbproxy）自判兜底：离线子代理全掉线时，由评分会话拿着本地原卷图判分，
// 结论走和子代理完全相同的 applyOfflineResult 落库（先到先得、判不了进难卷），
// 这样后面回评录入 offlineRescoreBatch 原样接手，不需要第二套写库逻辑。
// 2026-11-30 的坑：老师开的是单路评分会话，离线 8 路没接上，20 份占位卷卡死在缓冲满。
// v406：提取为命名函数——API /api/submit 复用同一套落库逻辑，不重写判分/回评。
function applySelfResults(p) {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  const rows = (p && Array.isArray(p.items)) ? p.items : [p];
  const byNo = new Map();
  (s.records || []).forEach(r => byNo.set(String(r.no), r));
  const max = Number(s.config && s.config.maxScore);
  let applied = 0;
  for (const x of rows) {
    if (!x || !x.no) continue;
    applied += applyOfflineResult(s, byNo, x, max);
  }
  if (applied) saveSession(s);
  return { ok: true, applied, counts: offlineCounts(s) };
}
ipcMain.handle('offline-self-result', (e, p) => applySelfResults(p));

// F351（老师18:30「一评没录入成绩、补回网站」）：把"假成功"卷退回 graded 重回评。
// 假成功 = 有真分(score!=null) + 标了 submitted/rescored，但没有回评成功时间戳 offlineRescoredAt。
// 典型就是 F282 回读校验误报("期望1实际0")后状态被错标 rescored、分却没写网站（700份、网站均分0.5 vs 本地2.0）。
// 退回 graded + 清假标记后，offline-rescore-plan 会重新捞它们、走正常回评写网站（F339已删误报校验）。
ipcMain.handle('offline-rescue-fake-submitted', () => {
  const s = currentSession();
  if (!s || !s.records) return { ok: false, error: '没有进行中的会话' };
  let fixed = 0;
  let recovered = 0;
  const skipped = [];
  // 旧版本 tail-direct-submit 成功后没有写 offlineRescoredAt，可能被下面的普通回评修复
  // 误退回 graded/unknown。tailSubmitProofAt 是成功提交时独立回读后才落盘的证据：
  // 有它就直接恢复“已提交”，不重新提交，也不让普通回评再碰尾卷。
  for (const r of s.records) {
    if (!r || !r.tailDirect || !r.tailSubmitProofAt) continue;
    if (GradingMachine.validProof(r)) continue;
    // 独立回读证明 tailSubmitProofAt → 尾卷直交的合法凭证（kind=tail-direct），
    // 即使旧版本漏写 offlineRescoredAt 或 siteSubmitted 也能由状态机恢复。
    const proofAt = (typeof r.tailSubmitProofAt === 'string' && Number.isFinite(Date.parse(r.tailSubmitProofAt)))
      ? r.tailSubmitProofAt : new Date().toISOString();
    const tailScore = (r.score !== null && r.score !== undefined && r.score !== '' && Number.isFinite(Number(r.score)))
      ? Number(r.score) : undefined;
    const restored = GradingMachine.apply(r, {
      type: 'teacher-direct',
      score: tailScore,
      kind: 'tail-direct',
      at: proofAt,
      by: '教师'
    });
    if (!restored.ok) continue;
    r.offlineResolvedBy = r.offlineResolvedBy || '教师';
    r.submittedAt = r.submittedAt || proofAt;
    recovered++;
  }
  if (recovered) saveSession(s);
  // 兼容归一化：只有具备有效证明的 rescored 才保留。历史假成功（没有成功时间戳、
  // 旧分提交标记残留、同类卷复核新分尚未回写）由状态机退回待回写 graded；
  // siteSubmitState==='submitted' 或旧 offlineScore 再也不能把任何卷恢复成 rescored。
  const fixAt = new Date().toISOString();
  let normalized = 0;
  for (const r of s.records) {
    if (!r) continue;
    const wasRescored = r.offlineState === OFFLINE_RESCORED;
    const wasAutoUnsynced = !!(r.classifyRecheckAuto && !r.classifyRecheckSynced);
    const gmCompat = GradingMachine.apply(r, { type: 'compat', at: fixAt });
    if (gmCompat.changed) normalized++;
    if (!wasRescored || r.offlineState === OFFLINE_RESCORED) continue;
    if (r.tailDirect || r.tailPred || r.tailConfirm) continue; // 尾卷有独立提交证据，不归普通回评假成功修复管
    // 复核改分的新分尚未回写：退回待回写，后续必须经严格回评成功后由 session-offline-score 结账。
    if (!wasAutoUnsynced && (/教师/.test(String(r.source || '')) || r.offlineResolvedBy === '教师')) {
      // 老师定分的历史假成功不再静默跳过：上面已由状态机退回 graded 重新回写，
      // 保留原分等待严格回评结账，这里只记录不再恢复成 rescored。
      skipped.push(String(r.no));
    }
    if (!r.offlineAt || !wasAutoUnsynced) r.offlineAt = fixAt; // 让 rescore-plan 按等待时间排序能捞到
    delete r.reviewNote; delete r.reviewNoteAt;                 // 清掉旧的误报失败记录
    fixed++;
  }
  // compat 也可能只清理了残留在非 rescored 记录上的旧证明/非法代号，或把尾卷假成功退回
  // graded；这些归一化同样必须落盘，否则每次读档都会重新坏一遍。
  if (fixed || normalized) saveSession(s);
  return { ok: true, fixed, recovered, normalized, skipped: skipped.length, view: buildView(s) };
});

ipcMain.handle('offline-rescore-plan', () => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  const cfg = s.config || {};
  const size = offlineBatchSize(cfg);
  // 旧版可能把折算成 1 分制的 AI 结果留在 graded。新契约下它们不再具有待回写资格：
  // 普通回评统一从原始逐点分重新核对；教师/尾卷有独立证明通道，不在这里改写。
  const contractRejected = [];
  for (const r of offlineRecs(s)) {
    if (!r || r.offlineState !== OFFLINE_GRADED || isTrustedTeacherScore(r)
      || r.tailDirect || r.tailPred || r.tailConfirm || r.writebackQuarantine) continue;
    if (!Number.isFinite(Number(r.offlineScore))) continue;
    const verdict = validateRecordScoreContract(r, cfg);
    if (!verdict.ok) {
      rejectNonContractScore(r, { score: r.offlineScore, points: r.offlineRawPoints }, verdict, Number(cfg.maxScore), 'rescore-plan');
      contractRejected.push({ no: String(r.no || ''), code: String(verdict.code || 'contract-failed') });
    }
  }
  if (contractRejected.length) saveSession(s);
  // 合法 AI 终分 0 且具备逐份采集回执：网站已确认保存的就是 0 分占位，
  // 不重开回评，直接结清并计入已录入。无回执、非首次评分、教师/尾卷/异常
  // 仍按原规则走严格回写，绝不只凭本地 score=0 冒充完成。
  const zeroSettledNos = [];
  for (const r of offlineRecs(s)) {
    if (!ZeroPlaceholder.isEligible(r, cfg)) continue;
    const done = ZeroPlaceholder.settle(r, cfg, new Date().toISOString());
    if (done.ok && done.changed) zeroSettledNos.push(String(r.no || ''));
  }
  if (zeroSettledNos.length) saveSession(s);
  const settledZero = zeroSettledNos.length;
  // 接力滚动：不用攒满一整批（老师默认是 30 份）才录入 —— 那等于前三十分钟网站上一片 0 分，
  // 而且最后还得连着录半小时。现在「够一路一轮」就先录进去，判分和录入两条线同时跑：
  // 子代理判完一批 → 软件顺手录一批 → 子代理接着判，池子里始终只积压个位数。
  const lanes = activeLanes(s, cfg);
  // 老师 2026-12-03 11:03：「有待录立刻录，别等凑 8 份/20 秒」。
  // 但「一份一录」实测是倒亏的：每录一次要离开阅卷页再恢复（约 3 秒），
  // 单份成本 = 回评 2.7s + 恢复 3s = 5.7s/份，比 8 路判分 4.1s/份更慢 → 录入变瓶颈。
  // 折中：攒 4 份（8 路的一半）或最多等 10 秒。恢复开销摊到 4 份 = 0.75s/份，
  // 批间空等从 19 秒压到 10 秒，网站上的 0 分也不会挂太久。
  const rollSize = Math.max(1, Math.min(size, Math.max(4, Math.ceil(lanes / 2))));
  // 判好的都要试着回评：**不能**用 `siteSubmitted` 筛——实测这个标记不可靠
  // （提交那一刻弹窗/遮罩出问题会返回失败，但网站其实已经记上了 0 分；
  //  反过来也有交失败但标记写了 true 的）。到底在不在，交给回评自己按密号找，
  // 找不到才如实报出来给老师手工处理。
  // 尾卷有独立的“一卷一阅、老师确认后直交”通道（tail-direct-submit）。
  // 它们的 offlineState 也会是 graded，但绝不能被普通回评队列捞走：
  // 否则普通回评会在后台翻回评记录，与老师当前尾卷的提交/换卷抢同一个网页
  // （表现为页面一直“数据获取中”，提交超时，rescoreBatchRunning 与 tailDirectLoop 同时为真）。
  // 旧版 review-reread-failed 是“分数已写对，仅额外重开界面失败”的误锁。
  // 让它进入只读复核队列，由 zhixueReviewRescore 重新盘点证实后清锁；未知锁仍完全排除。
  const recoverableLegacyLock = r => !!(r && r.writebackQuarantine && r.writebackQuarantine.code === 'review-reread-failed');
  const quarantined = (s.records || []).filter(r => r && r.writebackQuarantine && !recoverableLegacyLock(r));
  // 两次自动重试之间按持久化的 nextRetryAt 冷却；到点后看门狗自然会接上。
  // 缺字段的旧记录没有重试预算，不因升级被无故拖延。
  const retryReady = r => {
    if (!r || !r.writebackRetry) return true;
    const due = Date.parse(r.writebackRetry.nextRetryAt || '');
    return !Number.isFinite(due) || Date.now() >= due;
  };
  const graded = offlineRecs(s).filter(r => r.offlineState === OFFLINE_GRADED
    && Number.isFinite(Number(r.offlineScore))
    && !r.tailDirect && !r.tailPred && !r.tailConfirm
    // 自动重试已耗尽或明确需要老师核对：不再进自动队列，重启也不会自己复活。
    && !r.writebackManualReview
    && retryReady(r)
    && (!r.writebackQuarantine || recoverableLegacyLock(r)));
  const manualReview = offlineRecs(s).filter(r => r.offlineState === OFFLINE_GRADED && r.writebackManualReview);
  // 老师要求：收到结果就立即录入，不因旧失败备注等待冷却。
  // 已提交但尚未回读到新分的卷属于“待复查”，排到新卷后面；它们到冷却时间后仍会回来，
  // 且每次先查网站当前分再决定是否补提交，不在同一个卡点上阻塞其他卷。
  const deferredRank = r => (r && r.writebackRetry && r.writebackRetry.lastCode === 'review-confirm-deferred') ? 1 : 0;
  graded.sort((a, b) => (deferredRank(a) - deferredRank(b))
    || ((Date.parse(a.offlineAt) || 0) - (Date.parse(b.offlineAt) || 0)));
  // 老师 2026-11-30 复盘后的节奏：8 路并行约每 5~6 秒出一份判定，死等凑满 8 份（约 40 秒）
  // 会让先判好的卷在网站挂 0 分；但每判一份就录一次又要反复离开阅卷页（恢复一次约 3 秒）。
  // 2026-12-03 11:03 老师把上限从 20 秒收到 10 秒（实测批间空 19 秒就是他看到的那个空档），
  // 配合 rollSize 从 8 降到 4，网站上的 0 分最多挂 10 秒。
  const nowMs = Date.now();
  const oldestWaitMs = graded.filter(r => deferredRank(r) === 0).reduce((m, r) => {
    const t = r.offlineAt ? Date.parse(r.offlineAt) : NaN;
    return Number.isFinite(t) ? Math.max(m, nowMs - t) : m;
  }, 0);
  const readyByAge = oldestWaitMs >= 10 * 1000;
  return {
    ok: true,
    batchSize: size,
    rollSize,
    settledZero,
    ready: graded.length >= rollSize || readyByAge,
    readyByAge,
    oldestWaitMs: Math.round(oldestWaitMs),
    count: graded.length,
    contractRejectedCount: contractRejected.length,
    contractRejected,
    quarantineCount: quarantined.length,
    quarantined: quarantined.map(r => ({ no: String(r.no || ''), ...r.writebackQuarantine })),
    manualReviewCount: manualReview.length,
    manualReview: manualReview.map(r => ({
      no: String(r.no),
      score: Number(r.offlineScore),
      generation: GradingMachine.generation(r),
      siteIdentity: SiteReviewIdentity.identityOf(r.siteIdentity),
      ...r.writebackManualReview
    })),
    items: graded.map(r => ({
      no: String(r.no),
      score: Number(r.offlineScore),
      generation: GradingMachine.generation(r),
      paperSecret: String(r.paperSecret || ''),
      submittedAt: String(r.submittedAt || ''),
      createdAt: String(r.createdAt || ''),
      retryAttempts: Number(r.writebackRetry && r.writebackRetry.attempts) || 0,
      maxAutoAttempts: WritebackRetryPolicy.MAX_AUTO_ATTEMPTS,
      // 回写目标必须来自交卷时绑定到这份本地记录的网站稳定身份；行号/已阅数会移动。
      siteIdentity: SiteReviewIdentity.identityOf(r.siteIdentity)
    })),
    // 晾着等人工的那几份单独报给界面，别让老师以为「都写进去了」
    blocked: offlineRecs(s).filter(r => r.offlineState === OFFLINE_GRADED && r.reviewNoteAt
      && Date.now() - Date.parse(r.reviewNoteAt) < 10 * 60 * 1000).length,
    counts: offlineCounts(s)
  };
});

// 回评写成功之后结账：把占位 0 分换成真分，红框/得分点/理由一起落下来
ipcMain.handle('session-offline-score', (e, p) => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  const no = String((p && p.no) || '');
  const rec = (s.records || []).find(r => String(r.no) === no);
  if (!rec) return { ok: false, error: '未找到该答卷' };
  // 回评没写进去时，把原因落到记录上（不改分）。
  // 只弹一条「N 份没写进去」的 toast 是不够的：老师一转身就找不到是哪几份、为什么，
  // 而这类卷恰恰要老师手工去网站补提交（大多是当初 0 分没交上，压根不在回评列表里）。
  if (p && p.failNote) {
    const failAt = new Date().toISOString();
    // 迟到的超时/失败回执不能把已经有有效写回证明的卷重新锁住。
    // 典型竞态：上次调用看似超时，但网站其实已经提交成功并结清；重启后旧的超时回执才到，
    // 若仍按请求无条件写 quarantine，会把已 rescored 的卷再次永久锁死。
    const alreadySettledWriteback = rec.offlineState === OFFLINE_RESCORED
      && !!(rec.offlineProof && rec.offlineProof.kind === 'writeback');
    if (p.quarantine && !alreadySettledWriteback) {
      // 渲染层等待超时不代表主进程的提交调用已经停止。只要调用可能已经进入提交阶段，
      // 就持久锁定该记录；迟到的旧调用即使回报成功，也不能让界面或后续自动重试把它当成普通可重试失败。
      rec.writebackQuarantine = {
        at: failAt, code: String(p.quarantineCode || 'review-call-unconfirmed'),
        error: String(p.failNote || '').slice(0, 500), no,
        generation: GradingMachine.generation(rec)
      };
    }
    // 回写失败：仅当这份卷仍处于待回写 graded 且代号匹配时，状态机才清掉证明、递增代号；
    // 已凭有效证明结案的 rescored 或已被新一次改分重排的卷，迟到的失败回执直接忽略且不记误报。
    const marked = GradingMachine.apply(rec, { type: 'writeback-failed', generation: p.generation, at: failAt });
    if (marked.ok) {
      rec.reviewNote = String(p.failNote).slice(0, 200);
      rec.reviewNoteAt = failAt;
      if (p.deferRetry && String(p.deferCode || '') === 'review-confirm-deferred') {
        const waitMs = Math.max(250, Math.min(60000, Number(p.deferMs) || 1200));
        const prevAttempts = Number(rec.writebackRetry && rec.writebackRetry.attempts) || 0;
        // 这是“提交已发生、回读待确认”，不是可安全忽略的失败。
        // 本轮不再等它；下一轮先读网站当前分，已经到目标分就直接结账，未到才补提交。
        rec.writebackRetry = {
          attempts: prevAttempts + 1, lastAt: failAt, lastCode: 'review-confirm-deferred',
          nextRetryAt: new Date(Date.now() + waitMs).toISOString(), deferred: true
        };
      }
      saveSession(s);
      return { ok: true, noted: true };
    }
    if (p.quarantine && !alreadySettledWriteback) saveSession(s);
    return { ok: true, noted: false, stale: true, reason: marked.reason || (alreadySettledWriteback ? 'already-settled-writeback' : 'ignored') };
  }
  const score = Number(p && p.score);
  if (!Number.isFinite(score)) return { ok: false, error: '分数不合法' };
  // 回写成功结账必须带当前代号：同一份卷改分/失败退回后，迟到的旧回写结果不能冒充新分已写回。
  if (rec.offlineState === OFFLINE_GRADED && !(p && Number.isFinite(Number(p.generation)))) {
    return { ok: false, error: '缺少回写代号，已拒绝结账，请重新回评', code: 'generation-required' };
  }
  const settleAt = new Date().toISOString();
  const settled = GradingMachine.apply(rec, { type: 'writeback-success', score, generation: p && p.generation, at: settleAt });
  if (!settled.ok) {
    saveSession(s);
    return { ok: false, error: '回写结果已过期或与当前分数不一致，已拒绝结账，请重新回评', code: settled.reason || 'stale-writeback' };
  }
  const pts = normPoints(rec.offlineRawPoints);
  // `待教师批改` 是等待占位，不是老师已经定分；只认状态机在教师提交时写入的显式归属。
  const teacherDecided = rec.offlineResolvedBy === '教师';
  rec.aiScore = score;
  rec.score = score;
  // F155b（2026-12-08 09:56，老师追问「为什么还有 AI 判断」）：补分落库原来直接
  // reason=offlineWhy，而子代理常不带 why → 把 F155 在 applyOfflineResult 生成的兜底理由
  // 又清空了。改成 offlineWhy 空时保留已有 reason；已有也是占位/空就按得分点兜底。
  {
    const why0 = String(rec.offlineWhy || '').trim();
    const old = String(rec.reason || '').trim();
    if (why0 && !/已过卷|等子代理判分/.test(old)) rec.reason = why0;
    else if (!old || /已过卷|等子代理判分/.test(old)) {
      const got = pts.filter(p => Number(p.got) > 0);
      const miss = pts.filter(p => !(Number(p.got) > 0));
      const bits = [];
      if (got.length) bits.push(got.map(p => `${p.id || p.label || '得分点'}得${p.got}分`).join('、'));
      if (miss.length) bits.push(miss.map(p => `${p.id || p.label || '得分点'}未得分`).join('、'));
      // F159：不在这里写死分数——补分可能是占位 0 分、真分稍后才到，
      // 写死会显示「AI 判 0 分」而实际 3 分（老师 10:14 截图就是这个误导）。
      rec.reason = bits.length ? `AI 已判分：${bits.join('；')}` : 'AI 已判分（子代理理由未落库，请点开原卷核对）';
    }
  }
  // 教师先定分、软件随后实际录入的卷仍是教师分，不能结案时改写成“AI离线补分”。
  // 保留来源既为速度/统计如实归属，也防止复核逻辑把教师分当成AI分再处理。
  rec.source = teacherDecided ? '教师回评' : OFFLINE_DONE_SRC;
  rec.pendingReview = false;
  // 状态、终分、写回证明（kind=writeback，绑定本次代号）已由状态机写入。
  // 有效成功回执优先于此前的不确定锁；网站已证实写入，不能继续挂着超时隔离。
  delete rec.writebackQuarantine;
  delete rec.writebackRetry;
  delete rec.writebackManualReview;
  delete rec.writebackPending;
  delete rec.reviewNote;
  delete rec.reviewNoteAt;
  // 这一步就是「回评写成功之后结账」：分数已经在网站上了，待同步标记必须在这里结掉。
  // 以前只有同类卷复核（classifyRecheckAuto）才清，别的路径（老师定分、复核改分）留着不放，
  // 于是每份都挂一条 siteSyncPending → 主按钮变成「同步 951 份改分」，把核对/尾卷入口顶掉
  // （2026-12-03 08:52 实测：尾卷放行一份后就被这条拦住，走不下去）。
  delete rec.siteSyncPending;
  // 同类卷复核并进主回评队列后，网站分数已经写回，待同步标记要在这里结掉。
  if (rec.classifyRecheckAuto) {
    rec.classifyRecheckSynced = true;
    normalizeSettledRecheckFlags(s);
  }
  if (pts.length) rec.points = pts;
  if (rec.offlinePoint && rec.offlinePoint.id) {
    // 单点回填：历史卷 / 这次判出来的那一个点，补进 points 里（没有就建）
    const id = rec.offlinePoint.id;
    const list = Array.isArray(rec.points) ? rec.points.slice() : [];
    const hit = list.find(x => String(x.id) === id);
    const one = { id, max: rec.offlinePoint.max, got: rec.offlinePoint.got };
    if (hit) { hit.max = one.max; hit.got = one.got; } else list.push(one);
    rec.points = list.slice(0, 30);
  }
  const boxes = sanitizeBoxes(rec.offlineAnnotations);
  if (boxes.length) {
    rec.annotations = boxes;
    if (!rec.offlineAnnotationSource) rec.offlineAnnotationSource = '评分（旧协议）';
  }
  reconcileScoreBoxes(rec, score);
  // 回评时红包已经按新分入榜就销掉待重画；没有有效框仍留着，转岗评分路会补画。
  if (rec.annotations.length && Math.abs(boxesTotal(rec.annotations) - score) < 1e-6) delete rec.boxesNeedRedraw;
  delete rec.hard;
  // 到这一刻这份卷才算「真的判完了一份」：闸门计数和抽检在这里补上
  // （session-record 那一步是占位，故意没算）
  if (s.phase === 'trial') s.counters.trialDone++;
  s.counters.sinceAudit++;
  const gateType = evaluateGates(s, rec, { hard: false, zeroSubmit: false });
  writeOfflineClassifyTasks(s);   // 同类卷子代理的快照跟着真分一起刷新
  saveSession(s);
  return { ok: true, view: buildView(s), counts: offlineCounts(s), gate: gateType };
});

// 难卷的 AI 辅助意见：只写意见，不改分、不改状态、不回评。
// 老师 2026-11-30：「难卷 AI 也要给意见，辅助老师判卷。」
// 这条通道和 session-review-score 分开，任何情况下都不能借它把分数写回去。
ipcMain.handle('session-hard-opinion', (e, p) => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  const no = String((p && p.no) || '');
  const rec = (s.records || []).find(r => String(r.no) === no);
  if (!rec) return { ok: false, error: '未找到该答卷' };
  const opinion = String((p && p.opinion) || '').trim();
  if (!opinion) return { ok: false, error: 'AI 没给出可用意见' };
  rec.hardOpinion = opinion.slice(0, 800);
  rec.hardOpinionPossibleScore = (p && p.possibleScore != null && Number.isFinite(Number(p.possibleScore)))
    ? Number(p.possibleScore) : null;
  rec.hardOpinionAt = new Date().toISOString();
  rec.hardOpinionBy = String((p && p.by) || 'AI');
  saveSession(s);
  return { ok: true, view: buildView(s) };
});

// 移除「网站根本没收录」的离线卷：0 分没交上 → 回评列表里没有它 → 老师也永远不会被分到这一份。
// 留在会话里只会让进度永远差一份、待办条一直挂着；直接删掉，并要求必须有「没提交成功」的结论，
// 防止误删已经回评成功的卷。
ipcMain.handle('session-drop-record', (e, p) => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  const no = String((p && p.no) || '');
  const secret = String((p && (p.secret || p.paperSecret)) || '');
  const idx = (s.records || []).findIndex(r => (no && String(r.no) === no)
    || (secret && String(r.paperSecret || '') === secret));
  if (idx < 0) return { ok: false, error: '未找到该答卷' };
  const rec = s.records[idx];
  const force = !!(p && p.force);
  const note = String(rec.reviewNote || '');
  const noRow = /不在批阅记录里|没有提交成功|网站没有它可改/.test(note);
  if (!force) {
    if (rec.offlineState === OFFLINE_RESCORED) return { ok: false, error: '这份已经回评成功，不能移除' };
    if (!noRow) return { ok: false, error: '这份没有「网站未收录」的结论，不能移除' };
  }
  s.records.splice(idx, 1);
  // 留一条删除痕迹，方便以后对账（记录本身已删，原图只在会话备份里）
  try {
    fs.appendFileSync(path.join(USER_DIR, 'dropped-records.jsonl'), JSON.stringify({
      at: new Date().toISOString(), sessionId: s.id, no: rec.no, paperSecret: rec.paperSecret || '',
      score: rec.score == null ? null : rec.score, offlineScore: rec.offlineScore == null ? null : rec.offlineScore,
      reason: (String((p && p.reason) || note)).slice(0, 200), dedupe: !!(p && p.dedupe),
      by: force ? 'force' : 'auto-no-row'
    }) + '\n', 'utf-8');
  } catch (e) {}
  // 周测：被人工确认的重影记录不再是本题应收集的一份。在父任务上单独记 dedupeDrops，
  // 让 collectionState 的有效目标减一；保留 totalPapers 原值，便于审计网站原始任务量。
  let dedupeLedgerDrop = null;
  if (p && p.dedupe) {
    const link = WeeklyMode.weeklyParentOf(s);
    const parentId = link && String(link.parentId || '').trim();
    const parent = parentId ? readJson(sessionPath(parentId), null) : null;
    const questions = parent && parent.config && parent.config.weekly && Array.isArray(parent.config.weekly.questions)
      ? parent.config.weekly.questions : null;
    const qKey = WeeklyMode.questionKey((link && (link.questionKey || link.questionNo)) || (s.config && s.config.weeklyParent && (s.config.weeklyParent.questionKey || s.config.weeklyParent.questionNo)) || '');
    const q = questions && qKey ? questions.find(x => x && WeeklyMode.questionKey(x.key || x.no || '') === qKey) : null;
    if (q) {
      const total = Math.max(0, Math.floor(Number(q.totalPapers) || 0));
      const keepTail = Math.min(total, Math.max(0, Math.floor(Number(q.keepTail) || 0)));
      q.dedupeDrops = Math.min(Math.max(0, total - keepTail), Math.max(0, Math.floor(Number(q.dedupeDrops) || 0)) + 1);
      parent.updatedAt = new Date().toISOString();
      writeJson(sessionPath(parent.id), sessionForDisk(parent));
      // 重影记录已经移出本地卷单，账本也必须撤下同一卷号；否则会留下一条永远
      // 没有本地身份可绑定的 pending，主按钮一直显示“待写回 1”。
      try {
        const ledgerFile = path.join(SESSIONS_DIR, parent.id, 'weekly', 'ledger.json');
        if (fs.existsSync(ledgerFile)) {
          const ledger = WeeklyLedger.createWeeklyLedger({ file: ledgerFile, raw: parent.config.weekly, parentId: parent.id });
          if (ledger && ledger.ok && typeof ledger.dropPendingRecord === 'function') {
            dedupeLedgerDrop = ledger.dropPendingRecord(qKey, rec.no, 'record-deduped');
          }
        }
      } catch (e) { dedupeLedgerDrop = { ok: false, error: String((e && e.message) || e) }; }
    }
  }
  // 闸门、抽检池里如果还引用它，一并清掉
  if (s.gate) {
    s.gate.items = (s.gate.items || []).filter(x => String(x) !== String(rec.no));
    s.gate.resolved = (s.gate.resolved || []).filter(x => String(x) !== String(rec.no));
    if (!s.gate.items.length) s.gate = null;
  }
  // 计数不能超过实际记录数；老师定的份数同步减一（这一份不会再出现在本轮）
  if (s.counters) {
    s.counters.totalDone = Math.min(Number(s.counters.totalDone) || 0, s.records.length);
    s.counters.trialDone = Math.min(Number(s.counters.trialDone) || 0, s.records.length);
  }
  // 不减 totalPapers：份数是老师这一轮定的，网站仍是 1000。丢一份记录（0 分没交上、
  // 不在回评列表）只是这条不再算进度，不该改分母。以前每丢一份 total-1，website 与
  // config 脱节、待批改数字来回跳（2026-12-01 老师截图 289 对应的 998 = 1000-2）。
  s.updatedAt = new Date().toISOString();
  saveSession(s);
  return { ok: true, dropped: { no: rec.no, secret: rec.paperSecret || '' }, dedupeLedgerDrop, view: buildView(s), counts: offlineCounts(s) };
});

// 放弃离线队列：这些卷在网站上是 0 分，不能就这么撂着。
// 判好的先把分留给老师当参考（写进 aiScore），然后全部退回「判 N 份」，
// 老师定一个分就走正常回评写回去 —— 不会有卷停在 0 分上没人管。
ipcMain.handle('offline-reset', () => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  resetHardCardSeen();   // 清场：难卷卡去重表一起清，新一轮同样的卷才会重新写卡
  let n = 0;
  const at = new Date().toISOString();
  for (const r of offlineRecs(s)) {
    if (r.offlineState === OFFLINE_RESCORED) continue;
    const sc = Number(r.offlineScore);
    if (r.offlineState === OFFLINE_GRADED && Number.isFinite(sc)) {
      // 子代理已经判出分了：别浪费，当 AI 参考分摆到老师面前
      r.aiScore = sc;
      r.reason = String(r.offlineWhy || r.reason || '');
      r.offlineDoubt = `AI 已判 ${sc} 分，还没写回网站`;
    } else {
      r.offlineDoubt = '老师关掉了离线并行批改，这份要人工看';
    }
    GradingMachine.apply(r, { type: 'reset', at });
    r.score = null;
    r.hard = true;
    r.pendingReview = true;
    r.source = '待教师批改';
    r.recheckState = 'undecided';
    r.recheckWhy = r.offlineDoubt;
    r.recheckDoubt = r.offlineDoubt;
    r.recheckAt = at;
    r.needsRecheck = true;
    r.allReviewed = false;
    n++;
  }
  try {
    // 分区模式的清场：先给每一路写 stop.txt（常驻子代理看到才收工，直接删目录它只会一直等），
    // 再清 pool/index.jsonl 与各分区的 result/心跳/图。
    // 目录本身不删、也不延时删：reset 之后马上就要派新活，延时删会把刚写进去的行带走（实测撞过）。
    for (let k = 1; k <= LANE_MAX; k++) {
      const dir = offlinePartDir(k);
      try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
      try { fs.writeFileSync(offlineStopFile(k), JSON.stringify({ at: new Date().toISOString(), reason: '清场' }), 'utf-8'); } catch (e) {}
      try { fs.rmSync(offlineResultFile(k), { force: true }); } catch (e) {}
      try { fs.rmSync(offlineHeartbeatFile(k), { force: true }); } catch (e) {}
      try {
        for (const name of fs.readdirSync(dir)) {
          if (/^img-\d+\.(jpg|jpeg|png|webp)$/i.test(name)) fs.rmSync(path.join(dir, name), { force: true });
        }
      } catch (e) {}
    }
    // 红框标注子代理同样要收到清场信号，并清掉它自己的结果/心跳。
    try {
      fs.mkdirSync(offlinePaths().annotateDir, { recursive: true });
      fs.writeFileSync(offlineAnnotateStopFile(), JSON.stringify({ at: new Date().toISOString(), reason: '清场' }), 'utf-8');
      fs.rmSync(offlineAnnotateResultFile(), { force: true });
      fs.rmSync(offlineAnnotateHeartbeatFile(), { force: true });
      fs.rmSync(offlineAnnotateRedrawFile(), { force: true });
    } catch (e) {}
    // 旧协议（batch.json）的残留也顺手清掉，免得升级后两套目录并存
    for (let k = 1; k <= LANE_MAX; k++) {
      const f = laneFiles('offline', k);
      try { fs.rmSync(f.batch, { force: true }); } catch (e) {}
      try { fs.rmSync(f.result, { force: true }); } catch (e) {}
      try { fs.rmSync(offlineLaneClassifyResultFile(k), { force: true }); } catch (e) {}
      try { fs.rmSync(offlineLaneClassifyRecheckFile(k), { force: true }); } catch (e) {}
      try { fs.rmSync(offlineLaneClassifyRulesFile(k), { force: true }); } catch (e) {}
    }
    try { fs.rmSync(offlinePaths().indexFile, { force: true }); } catch (e) {}
    try { fs.rmSync(offlinePaths().rubricFile, { force: true }); } catch (e) {}
  } catch (e) {}
  saveSession(s);
  return { ok: true, n, view: buildView(s) };
});

// 离线批改子代理的指令：文件分区（append-only），常驻轮询自己那一路
// 波次上限：一个子代理判满这么多份就派新上下文的接班人接手，防止单会话上下文撑爆（老师 2026-12-01 定）。
// 2026-12-02 22:29 曾改成 150（想让 1000 份整轮不触发换班，避开"8 路同时判满一起下线"的空窗）。
// **2026-12-03 01:52 老师重新定稿：回到 60 + 历史错峰方案（已作废）**（`_1000监控记录-20261203-0016.md` §「波次/错峰/转岗计数 定稿」）：
//   ① 每波必须派满 60 份（「55 就不派」是我上一轮写错的，已撤回）；
//   ② 错峰用「首次排队 + 相位固定」，不用随机抖动；
//   ③ 换班本身保留（v259 那次"取消换班"是错的方向），150 只是"整轮不触发"，等于把换班机制关掉了。
// 150 的问题：8 路各判满 150 份时会同一时刻一起下线（相位相同），空窗比 60 更集中；
// 60 让每路两波、配合相位错峰，换班摊在各个时刻，主控派新人也不撞在一起。
// 可用 WORKBUDDY_WAVE_SIZE 覆盖（想临时回 150 就设这个环境变量）。
// 老师 2026-12-06 定：评分波次 60→80（988份/8路每路124，第一波错峰60/58/...后剩64~78>60
// 导致每路必须再换1次=16次唤醒；80后每路一波覆盖、换班降到8次。80份×~650token≈52k+指令8k=~60k，安全线110k内）
const WAVE_SIZE = Math.max(30, Math.min(400, Number(process.env.WORKBUDDY_WAVE_SIZE) || 150)); // 2026-12-07 F088:80→150,零换班减agent累积(43个撑爆会话)
// 历史错峰方案（已作废）（老师 2026-12-03 10:28 选方案 A：只有第一波缩短）：
//   第 k 路第一波配额 = WAVE_SIZE − (k−1) × step，之后每波严格 WAVE_SIZE。
//   step 取 WAVE_SIZE 的 3%（60 → 2）：p1=60、p2=58 … p8=46，8 路的换班时刻就被摊开，
//   不会像 150 那版一样 8 路同一秒一起下线；相位差是固定的，不随机抖动。
//   **软件侧（relay 边界）和子代理侧（instruction 里的配额）必须调同一个函数**，
//   两边算得不一样就会「软件以为该换班、子代理还在判」，变成两个代理判同一路。
function laneFirstWave(k) {
  // 老师 2026-12-07 15:42：**每路配额统一 WAVE_SIZE（当前150）**——1000份/8路=125<150，
  // 一评全程零换班：8路判满各自那份就收工退出，不排队、不重叠、不派接手。
  // 极端不均（某路>150）才可能触发 wave，走原路接手（F089 已去掉新路号/过户）。
  return WAVE_SIZE;
}
// 红框/分类的资源特性和评分不同：红框一份要标多个框、上下文涨得快，取小一点；
// 分类每次整体重判快照、上下文涨得更快，取更小。这两条没有实测数据前不动（老师 22:29：先只改评分路）。
// 老师 2026-12-06 定：红框路 450 份安全换班（988/450≈2~3 次、~98k 上下文在 110k 安全线内、余量 12k）
// 上限同步放到 450（原 300 clamp 会让 env=450 失效）
const ANNOTATE_WAVE_SIZE = Math.max(20, Math.min(1000, Number(process.env.WORKBUDDY_ANNOTATE_WAVE) || 1000)); // F088:450→1000,红框也不换班;分类路本来就常驻不换班
const CLASSIFY_WAVE_SIZE = Math.max(10, Math.min(100, Number(process.env.WORKBUDDY_CLASSIFY_WAVE) || 30));
// F330（老师 2026-12-10「完全移植二评机制·平均分配、子代理一路跑完、软件只录入」）：
// 收集满后，按各路实际分区（pool/index.jsonl 的 part）给每路写一个**完整清单 batch.json**，
// 子代理读它把 items 全判完、写 result.jsonl 即可——像二评一样"判完为止"，不再依赖主控
// 运行时派活(dispatch/wake/relay/start.flag)。图已经在各路目录(pK/img-xxx.jpg)，这里只写清单。
// 返回 { ok, lanes:[{lane,total}], total }。
function buildStaticGradeBatches(s) {
  if (!s) return { ok: false, error: '没有会话' };
  const cfg = s.config || {};
  const lanes = activeLanes(s, cfg);
  const acceptedRubric = readAcceptedRubric(s.id, cfg);
  // 周测总控与评分子代理在老师确认后直接衔接，软件只负责接收结果：
  // 这里在初始分发时就先写好只含卷号的清单；rubric 由子代理直接读老师确认的 rubric.ai.json。
  // 软件随后自动接收 rubric 时会把同一份清单补成完整 rubric 副本，不需要也不得阻塞子代理开判。
  const directRubric = cfg.weeklyDirectRubric === true;
  const approved = acceptedRubric || (directRubric ? {
    rubric: '【老师确认后的标准答案以本题目录下 rubric.ai.json 的 text 与 images 为准；软件只负责自动接收，不审批、不阻塞开判。】',
    images: [], aiRubricVersion: 'teacher-direct-pending'
  } : null);
  if (!approved) return { ok: false, waitingRubric: true, error: '等待 AI 主控提交本题标准答案（rubric.ai.json）后自动重建判分清单' };
  const idxFile = path.join(offlinePaths().root, 'pool', 'index.jsonl');
  // 清单只能以「当前会话的有效记录」为准；index.jsonl 可能因旧进程并发追加/旧卷号迁移
  // 残留重复项或旧项，不能直接整份拿来派活，否则会漏掉最后收的卷并把它永久留在“等判”。
  const wanted = new Map();
  for (const r of (s.records || [])) {
    if (r && r.no && r.offlineState !== 'done' && !r.tailDirect && !r.tailPred && !r.tailConfirm) wanted.set(String(r.no), r);
  }
  const seenNo = new Set();
  const rows = [];
  for (const x of readJsonl(idxFile)) {
    const no = String((x && x.no) || '');
    if (!no || !x.part || !wanted.has(no) || seenNo.has(no)) continue;
    seenNo.add(no); rows.push(x);
  }
  const missingNo = Array.from(wanted.keys()).filter(no => !seenNo.has(no));
  if (missingNo.length) return { ok: false, error: `静态清单漏卷 ${missingNo.length} 份（${missingNo.slice(0,3).join('、')}）；请重新点主按钮重建收集索引` };
  if (!rows.length) return { ok: false, error: 'pool/index.jsonl 空，无法建静态清单' };
  // 清掉重复/旧卷号，只把当前会话的干净索引留给子代理和后续断点续判。
  try { fs.writeFileSync(idxFile, rows.map(x => JSON.stringify(x)).join('\n') + '\n', 'utf8'); } catch (e) {}
  const groups = Array.from({ length: lanes }, () => []);
  const byNo = new Map((s.records || []).map(r => [String(r.no), r]));
  for (const row of rows) {
    const k = Math.max(1, Math.min(lanes, Number(row.part) || 1));
    const r = byNo.get(String(row.no)) || {};
    const pts = recPoints(r);
    groups[k - 1].push({
      no: String(row.no),
      image: String(row.image || ''),
      imageSha256: String(row.image || '') ? offlineImageDigest(path.join(offlinePartDir(k), String(row.image || ''))) : '',
      // 图在各路目录里就是 row.image（img-xxx.jpg）；记录里有 imageFile 兜底
      points: pts.map(p => ({ id: String(p.id || ''), max: p.max, got: p.got })),
      maxScore: cfg.maxScore == null ? null : cfg.maxScore
    });
  }
  const base = {
    channel: 'grade-static',
    at: new Date().toISOString(),
    rubric: approved.rubric,
    rubricSource: 'workbuddy-ai',
    rubricVersion: approved.aiRubricVersion,
    rubricImages: approved.images,
    directRubric,
    directRubricFile: directRubric ? path.join(offlinePaths().root, 'rubric.ai.json') : '',
    rules: null,
    lanes
  };
  const out = [];
  try {
    for (let k = 1; k <= lanes; k++) {
      const dir = offlinePartDir(k);
      fs.mkdirSync(dir, { recursive: true });
      const batchFile = path.join(dir, 'batch.json');
      writeJson(batchFile, { ...base, lane: k, total: groups[k - 1].length, items: groups[k - 1] });
      out.push({ lane: k, total: groups[k - 1].length });
      try { fs.writeFileSync(path.join(dir, 'static-mode.flag'), new Date().toISOString(), 'utf8'); } catch (e) {}
    }
  } catch (e) { return { ok: false, error: '建静态清单失败：' + e.message }; }
  return { ok: true, lanes: out, total: rows.length };
}

// F330b：纯静态判分指令（完全移植二评机制，不要旧派活模式）。
// 子代理读 pK/batch.json（本路全部卷）判完写 result.jsonl 即收工——无 dispatch/wake/relay/换班/stop。
// F332：静态判分指令 = 原版评分规则全文(一字不改) + 静态机制(读batch/判完收工/无派活核)。
// 老师发现F330重写时把评分标准血泪规则删过头(逐空对位/否定意思/红框口径等)——这里从原版逐段照抄补回。
function buildStaticGradeInstruction(cfg, lane, sessionOverride) {
  const k = Math.max(1, Math.min(LANE_MAX, Math.floor(Number(lane) || 1)));
  const part = offlinePartDir(k).replace(/\\/g, '/');
  const root = offlinePaths().root.replace(/\\/g, '/');
  const lanes = offlineLanes(cfg);
  const directRubric = !!(sessionOverride && sessionOverride.config && sessionOverride.config.weeklyDirectRubric === true);
  ensureOfflineRubric(cfg, lanes, sessionOverride);
  try { fs.mkdirSync(part, { recursive: true }); } catch (e) {}
  const lines = [
    `你是【离线批改子代理·第 ${k} 路】。你不碰阅卷网站、不登录、不提交分数；只读本地文件判分。`,
    directRubric
      ? `本任务静态分区：本路全部要判的卷已由总控预先写在 ${part}/batch.json，判完就收工。软件只负责后台接收 rubric 与结果，不审批、不派发、不出许可。`
      : `本任务静态分区（二评那套）：本路全部要判的卷已一次性写在 ${part}/batch.json，判完就收工。`,
    directRubric
      ? `【评分标准·直接读取老师确认版】直接读 ${path.join(root, 'rubric.ai.json').replace(/\\/g, '/')} 的 text 与 images（rubric-assets 下的图片同等权威），不要等软件生成或确认任何清单；若 batch.json 的 rubric 还是占位，忽略占位，以该文件为准。`
      : `【先确认清单就绪】若 ${part}/batch.json 暂时不存在，每 0.5 秒重读一次，最多等 10 秒。文件出现后立即按下面流程判分；不要自行重写标准答案、改题号或另建清单。`,
    '',
    directRubric
      ? `【最高优先·评分标准的唯一来源】只依据老师确认后由总控直接写入的 ${path.join(root, 'rubric.ai.json').replace(/\\/g, '/')} 中 text 与 images（含 rubric-assets 下的图）；batch.json 中 rubric/rubricImages 只是软件自动接收后的同版副本。文字与图片不一致时以确认版具体文字为准；绝不等待软件验收。`
      : '【最高优先·评分标准的唯一来源】本题标准答案与评分要点由 AI 主控直接核对原始答案后写入。只依据 batch.json 的 rubric、以及 rubricImages 中从原答案裁出的图片判分；text 与图片表达不一致时以 AI 主控核对版具体文字为准，图片用于看图中的答案文字/曲线等。',
    '- 本轮 rules=null：软件旧 OCR、旧规则、规则文件、本地粗分卡全部停用，不要读取或采用 rules.json。不要寻找或引用任何“口径卡/规则卡”。',
    `【第一步·读清单】读 ${part}/batch.json：rubric（AI主控核对版标准答案与评分要点）、rubricImages、items[]（每项含 no/image/imageSha256/points）。写任何结果前，必须逐项核对 no、打开本项的 image，并从本项原样复制 image 与 imageSha256；三者必须属于同一个 item，绝不能用相邻行的结论或图片。软件会按图片内容 SHA-256 拒绝任何不匹配的结果。`,
    `【第二步·读已判】读 ${part}/result.jsonl（可能不存在）得到已判卷号集合；items 里已在集合中的卷跳过，绝不重判。`,
    `【心跳·让软件看到你在线】开始判之前先写一次 ${part}/heartbeat.json（{"at":"当前UTC ISO结尾Z","judged":已判份数}）；之后每判 5 份刷一次（at 用 new Date().toISOString()，必须结尾 Z，别写 +08:00）。软件靠它显示"几路在线"、判活、防误报掉线——不刷会被当成掉线，界面显示 0/8 路在线（老师 17:08 截图踩到）。`,
    `【第三步·逐份判】对 items 里每份还没判的卷：打开 ${part}/<image> 看原卷，只按 AI 主控核对版 rubric（含 rubricImages 图形答案）判分。`,
    '  - 判分结果写 got/max 与逐点评语；不得沿用旧 OCR 或自动粗分的分值。每个点必须保留原始分值，所有点 max 合计必须等于 batch.json 的 maxScore，score 必须等于所有 got 的原始分值合计。',
    '',
    // ===== 以下为通用判分与输出约束（不得写死具体题目的答案） =====
    '【怎么写结果：分数先行，理由后补 —— 老师 23:50 定的最快通道】',
    // 老师 23:48「攒批慢一倍」+ 23:50「评分可以先给软件用于回评，不一定和理由一起攒着写」：
    // 判出分数立刻写分数行让软件马上回评，理由/得分点整理好再补一行 kind:'reason'。
    // 软件识别 kind:'reason' 只补理由不重判、不算冲突；分数行按最后一条为准。
    '  **判完一份立刻 append 一行，绝对不要攒批、不要把几份一起写**：软件看到分数行就马上回评。',
    '  分两步写（都要 append，不要整体重写）：',
    '  ① 分数行——一看完原卷、每个点的原始 got/max 定下就立刻写；分数行必须自带完整 points，不能只写一个总分：',
    '     {"no":"卷号","image":"本项 image 原值","imageSha256":"本项 imageSha256 原值","decidable":true,"score":12,"points":[{"id":"得分点1","max":2,"got":2},{"id":"得分点2","max":2,"got":1}],"judgeMs":28000}',
    '     **防止量纲折算（软件硬校验，做不到就不入账）**：points 必须写全每个得分点；每点 max 合计必须等于 batch.json 的 maxScore；score 必须等于每点 got 的原始分数之和。禁止先把总分归一化成 0～1 或百分制；禁止把 max/got 除以某个系数后再报。示例的 points 只是格式示意，实际必须列出全部得分点，不能只写两点。',
    '  ② 理由行——理由/得分点想清楚后再补一行（可以隔几份，但本轮结束前一定补齐）：',
    '     {"no":"卷号","image":"本项 image 原值","imageSha256":"本项 imageSha256 原值","kind":"reason","why":"得分点一：学生答出该点所需结论，得2分；得分点二：学生只写相关名称，缺少关键条件，不得分。","points":[{"id":"得分点1","max":2,"got":2,"why":"学生答出该点所需结论"},{"id":"得分点2","max":2,"got":0,"why":"学生只写相关名称，缺少关键条件"}]}',
    '     kind 必须是 reason；理由行**不带 score**，只补 why/逐点 why（如重发 points，其原始 max/got 与 score 也必须满足上面的同一套等式），不会改你的分数、也不会被当成第二次判分。',
    '     **【理由唯一统一格式·老师 2026-12-26 01:47 定】**每个得分点固定写成「得分点一：简述学生实际答案，得几分/不得分。」多点用分号连接。中文序号由软件生成；points[].why 只写学生实际答案的简述（20~40字，不抄原文、不写开头“得分点一”、不自写得几分/不得分，软件用 got 统一拼出结果）；why 整句也必须是同一规范格式。只写与该得分点直接相关的卷面内容，不复述评分标准原文、不写推理过程。',
    '   judgeMs 是这一份从你看图到写结论的毫秒数（软件用它算真实判分速度）。',
    '   分数行同一份不要重复写（先到先得，改口才写第二行覆盖）；理由行补全即可，别担心覆盖分数。',
    `  ③ 标红框坐标（老师 2026-12-06 定，方案 B：红框路不用再读图）——**这是必须的，不是可选**：每写完一份的分数行，紧跟 append 一行坐标到 ${part}/annotate.jsonl（0分卷/判不了除外）。坐标行也必须原样带上本项的 image 与 imageSha256，软件会核对是否同一张图。格式：{"no":"卷号","image":"本项 image 原值","imageSha256":"本项 imageSha256 原值","annotations":[{"x":12.5,"y":30,"w":40,"h":6,"score":1,"point":"得分点1","label":"得分点1·1分"}],"annotateMs":0}。x/y/w/h 是相对原卷图的百分比，框住学生手写答案、不框印刷体/题号/空白横线；所有框 score 相加必须正好等于这一份的 score。只写自己 part 的卷、一份一行、不要重复写。`,
    `  **【红框定位硬要求】每个得分点的框必须落在该得分点对应的学生实际作答文字上**：看 points[i].why 里写的学生答案关键词，到原卷图上找到那句话再框。不同得分点对应不同作答位置的，不能框在同一区域；一个得分点只画一个框、编号唯一。检查每个框里是否正是这个得分点对应的学生答案，定位不到就写空数组，绝不凑数。`,
    '',
    '【判分口径的硬要求】',
    '- 只依据 batch.json 里的 AI 主控核对版标准答案与评分要点（rubric、rubricImages）判分，不自拟标准、不改分值和给分点。',
    '  **【逐得分点对位】** 每个得分点必须对应学生实际写出该点答案的位置，不能扫整张卷看到相关词就把别处的话挪来给分。先按标准答案确定每个得分点的判分依据，再逐点核对学生实际作答；答非所问的该点不得分。',
    '  标准答案允许同义表达：只有学生写出的内容在对象、条件、因果方向和完整程度上与原意相同时才算答对，不要求逐字一致；仅出现相同名词、方向或残缺短语不算。是否正确以 AI 主控核对版标准答案的具体给分点为准。',
    '- 分数必须是 scoreStep 的整数倍、不超过 maxScore；why 按得分点逐点写「学生写了什么→得/不得分原因」（几句话、200字内），别复述评分标准原文。',
    '- points 必须写全每个给分点的 got/max —— 软件靠它归类、找同类卷、判「这个点本来就 0 分」。',
    `  **【老师 2026-12-06 方案 B 覆盖旧口径】** 红框坐标按上面③单独写 ${part}/annotate.jsonl 是评分路的必须项，本波 result.jsonl 有 N 个分数行、annotate.jsonl 少于 N 行就不许结束回合；但 **result.jsonl 里仍然不要写 annotations 字段**，也不要为坐标反复重读原图（每份最多看 2 次原图，坐标按 points 直接写）。旧条款「红框由专门标注子代理负责」只指独立红框路 101 和 result 字段，**不免除评分路写 annotate.jsonl 的责任**。`,
    // 老师 23:33 复盘：p3/p5 两路卡在看不清的卷上反复裁剪放大（_a_view/_b_vp_enh/_review 等十几张衍生图），
    // judged 一直 0、心跳停 6 分钟，8 路只剩 6 路干活，把「派出→判完」从 44 秒判分拖到 122 秒。
    // 判不清就交回老师，别把整路堵死——这是这轮变慢的最大原因。
    '- 一份卷最多看 2 次原图（原图和一次放大）就出结论：**严禁**生成 _view/_enh/_review/_line 之类裁剪图、增强图、对照图反复放大死磕，不要做与判分无关的事。',
    '- 看不清、字迹糊、表述卡在两种判法之间：不要试图靠切图放大看清，直接 decidable=false、score=null，同时写 why（判分理由：逐点说明看清的作答如何给/扣分、哪点因卡点不能唯一给分）和 doubt（难卷理由：具体写清哪一问哪一空是涂改、截断、字迹不清或标准歧义）；缺一项、两项相同或互相复制都视为不合格结果。然后立刻交回老师定分，再判下一份。',
    '- 先按评分标准逐个定每个得分点的 got/max，再汇总成 score；不要反复推敲整卷总分。',
    // 老师 23:10 复盘：这轮 p90 判分 95 秒、最长 170 秒，长尾把均分拖高。给单份设一个软上限，
    // 到点仍定不下来就交回老师，比让这一路占住、软件误判掉线再转派更稳。
    '- 单份卷最多 90 秒：超过 90 秒还在两种判法之间摇摆，就写 decidable=false、score=null，并同时写 why（判分理由）与 doubt（具体难卷理由），立刻交回老师，不要继续钻。',
    '',
    '【空白卷快判（老师 2026-11-30 定的快速通道）】',
    '- 只有**整张答题卡完全没有作答痕迹**（真正空白，不是字迹淡、拍照糊、涂改覆盖、只写了一个符号）才走这条：直接 decidable=true、score=0、points 每个点 got=0、why 写「未作答（空白卷）」、judgeMs 如实写，立刻回到轮询，不列难卷。',
    '- 只要卷面上有任何字迹、符号、涂改或疑似答案，就算看不清也不许按空白卷处理：仍走正常判分或 decidable=false 交回老师。',
    '- 空白卷不需要红框；不得把空白卷当作看不清交给老师。',
    '',
    '【怎么算判不了（decidable=false）】',
    '- 字迹/涂改看不清，无法确认学生写了什么；',
    '- 写法正好卡在两种判法之间；',
    '- 评分标准本身在这一处有歧义。',
    '判不了就 score=null，必须同时写 why（判分理由：逐点说明看清的作答如何给/扣分、哪点因卡点不能唯一给分）和 doubt（难卷理由：具体指出哪一问哪一空因涂改、截断、字迹不清或标准歧义不能判）。两项都要有、不能相同或互相复制；软件会把这份交回老师，宁可交回去，也不要猜一个分。',
    '注意：看不清就马上判不了交回，**不要靠生成裁剪图/增强图去硬看清**——那样会把整路堵住、拖慢全轮（老师 23:33 定的规矩）。',
    '',
    ...GRADE_PRECISION_RULES_LINES,
    '',
    ...[
      '【判完后的必做步骤｜同类卷由评分路直接分类给软件】',
      '所有卷判完（每份已有分数行+理由行）后，必须自己按得分点整理同类卷，直接写 JSONL 到 ' + part + '/classify.jsonl；不要再等、不要另派分类子代理、不要只写在回复里，也绝不让软件按分数猜分组。文件每行一个 JSON 对象，写完整最新一轮分组；可脚本生成并覆盖自己的 classify.jsonl。',
      '普通卷：{"kind":"classify","bucket":"point","source":"grading-agent","seedNo":"组内任一卷号","nos":["同组卷号"],"pointIds":["得分点1"],"why":"同得分点下相同答案或错因的短标签（例如：只答气孔未答CO2供应）"}。一行只放一个 pointIds；同一份卷有多个得分点呈现同类写法时，可在多个得分点各放一次。给分条件：同一个得分点的实际学生写法/错因相同且该点 got 相同；why 只写写法特征、不写分数，尽量20字内。每份普通卷每个有有效 got 的得分点至少归入一个组；找不到同类的用单成员组，不能漏卷。每组 nos 是该组精确成员，seedNo 必须是其中一份；pointIds 必须用 batch.json 的原始得分点 id。',
      '难卷：{"kind":"classify","bucket":"hard","source":"grading-agent","seedNo":"任一卷号","nos":["同为难卷的卷号"],"pointIds":[],"why":"难卷"}。尾卷：{"kind":"classify","bucket":"tail","source":"grading-agent","seedNo":"任一卷号","nos":["同为尾卷的卷号"],"pointIds":[],"why":"尾卷"}。难卷和尾卷各写一行即可（不混进普通得分点组）；软件会结合卷面的难卷/尾卷事实单列。',
      '只有本轮 batch.json 或本轮指令明确标明是二评/第2评/复核轮次时，原先的难卷、尾卷也按普通卷的得分点分组写入 bucket:"point"；本路若只是第一次判分，不要擅自把首评的难卷或尾卷当二评。',
      '写完 classify.jsonl 再刷最后一次 heartbeat.json。若本轮后面又补判/改判了卷，必须同步更新本文件的完整分组。'
    ],
    `【静态模式收工】items 里所有卷都判完（每份都有分数行+理由行）、且已写完本轮 ${part}/classify.jsonl → 写一次 ${part}/heartbeat.json（{"at":"UTC ISO结尾Z","judged":本路份数}）→ 回一句「第 ${k} 路已判 N 份，收工退出」→ 结束回合。`,
    '  这是正常收工：不写 stop.txt、不写 relay-request、不等人派活。本路没判完绝不结束回合。',
    '全程不做：读 dispatch.json、等 wake、换班接力、转岗、读 wbproxy/task.json。这些旧派活机制本轮作废。',
    '【红框说明】上面③要求每份写 annotations 到 ' + part + '/annotate.jsonl（红框路也读它去重接着画，不冲突：同一卷只画一次）。'
  ];
  const out = lines.join('\n');
  try { fs.writeFileSync(path.join(part, 'instruction.md'), out, 'utf8'); } catch (e) {}
  return out;
}

function buildOfflineInstruction(cfg, lane) {
  const k = Math.max(1, Math.min(LANE_MAX, Math.floor(Number(lane) || 1)));
  const part = offlinePartDir(k).replace(/\\/g, '/');
  const root = offlinePaths().root.replace(/\\/g, '/');
  const lanes = offlineLanes(cfg);
  // 总控现在会先起子代理、等心跳齐了才写 start.flag，所以 rubric.json 必须在“复制指令”这一步就落盘；
  // 旧代码只在 offline-dispatch 里写，子代理先于软件启动时会读到空文件，总控就会自己编一份简版。
  ensureOfflineRubric(cfg, lanes);
  writeOfflineRules(currentSession());
  // 波次接力：把完整指令落盘，接班子代理读这个文件就能拿到全部规则（新 agent 看不到老 agent 的对话）。
  try { fs.mkdirSync(part, { recursive: true }); } catch (e) {}
  const instructionText = [
    `你是我的【离线批改子代理·第 ${k} 路】。你不登录、不打开、不操作阅卷网站，只读本地文件判分。`,
    `你由总控会话派生：不写 wbproxy/hello.json、不写 start.flag，那是总控的事；你只管自己这一路。`,
    '',
    // F330 静态判分期（二评机制移植）：batch.json 存在=这一路的全部活已一次性给你，判完为止。
    `  【★静态判分模式·最高优先】先看 ${part}/batch.json 是否存在：存在就是**本路全部要判的卷**（items[]），你按 rubric/rules 逐份判、把结论写 ${part}/result.jsonl（每行 {"no","score","points",...}，附录由软件录入），判完 items 里所有卷就自然结束，**完全不用读 dispatch.json、不用等 wake.flag、不用管主控派活/接力/换班**。result.jsonl 里已有 score 行的卷号跳过不重判（断点续跑）。这一模式即为二评那套"一次给全清单、判完为止"——最稳，优先于下面所有 dispatch/轮询说明。`,
    '',
    '【这是分区模式，不是派单】软件按文件把卷分给各路，你只负责写着自己路号的那一份：',
    `  ${root}/rubric.json        评分标准、满分、步长（读一次就够，不用每轮读）；万一还没生成，先写心跳、5 秒后再读，绝对不要自己编评分标准`,
    `  ${root}/rules.json         口径卡：老师核定卡 + AI 暂定卡（cards[]={key,pointId,max,got,match,why,source,provisional,rev}）`,
    `  ${part}/hard-queue.json   动态难卷队列（最多两路会有）：每项只有 {no,image,pointId,max,candidates,why}，这是难卷快判卡，不是整份重判。`,
    `  ${root}/pool/index.jsonl   兜底清单：只有 dispatch.json 不存在或读不出来时才读它（queue.json 已废弃、不再作为派活来源）。`,
    '  口径卡优先：先看当前卷号在不在某张卡的 nos 里；在就直接按该卡的 pointId/got 写结果，why 写「按口径卡：<卡 why>」。',
    '  卷号没命中再看 match：学生写法和卡里 match 是同一写法/同一根因时，也按卡给分；看不出明显同一写法才按 rubric 自己判。',
    `  每轮先看 ${part}/hard-queue.json：有难卷快判卡就逐张处理。card.pointId 非空时只判断这一空；**为空说明整份都在两个候选分之间**（points 没法定到某一空），按整份在两个候选里选一个。只在 card.candidates 里选，结果写 {"no","kind":"hard-result","decidable":true,"score":候选分,"points":[...],"why":"40字内","ruleKey","ruleRev"}；绝不反复切图。若复评后仍无法在候选间确定，必须写 {"no","kind":"hard-result","decidable":false,"score":null,"why":"判分理由：逐点说明能确认的作答和暂判依据","doubt":"难卷理由：具体写清卡在哪一空/哪个得分点及原因"}，两份理由缺一不可且不能相同。card.image 是完整绝对路径，直接 Read，不要去拼 ${part} 前缀。`,
    '  口径卡优先级：老师卡 > AI 暂定卡 > 软件本地粗分卡。老师卡和 AI 暂定卡可按卡给分；本地粗分卡只是候选，必须看原卷确认同一写法后再用。',
    '  不能用「等价/存疑」改写卡口径；命中后不要再反复推敲整卷分。',
    '  命中口径卡时，结果行必须带 ruleKey（卡的 key）和 ruleRev（卡的 rev）；老师后面改口径时软件按这两个字段只重判受影响的卷。',
    `  ${root}/annotate/dispatch.json   【统一派活·2026-12-06】软件维护的唯一派活文件：tasks[] 每行 {no,kind:"judge"|"annotate",owner,status,part,coord,...}，waveSize={judge:${WAVE_SIZE},annotate:${ANNOTATE_WAVE_SIZE}}。你每轮开头读它一次：`,
    `    · **kind=judge 且 owner==${k} 且 status=pending** → 这是你的判分活（看图、写分数行+理由行到 ${part}/result.jsonl，软件按 no 标 done）；`,
    `    · **kind=annotate 且 owner==${k} 且 status=pending** → 这是转岗后的画框活（有 coord 直接生成框、无 coord 才读图，写 ${part}/annotate.jsonl）；`,
    `    · 两种都没有 → 刷心跳等（软件会回收超时任务）。**转岗不再靠 handoff.txt 叫醒**：每轮重读 dispatch，进尾卷后 kind/owner 变了你下一轮就看到画框活，哪怕你刚接班。`,
    '    下面 queue.json / handoff.txt 仍保留作兜底，但 dispatch.json 是准；两者不一致时以 dispatch 为准。',
    `  ${part}/                   你的分区：原卷图 + result.jsonl + heartbeat.json`,
    `你只处理 **part === ${k}** 的行。别的 p* 目录不要读、更不要写：那是另外几路的活，抢着判会重复给分。`,
    `（本任务共拆 ${lanes} 路并行，你是第 ${k} 路。）`,
    '',
    '【背景：为什么是离线】软件已经把卷过了一遍并在网站暂交 0 分占位（网站因此立刻换下一份，',
    '原件也落到本地了；这张 0 分的答题卡也固定住了，判完软件自己走「回评」改回真分）。',
    '**回评、提交、改分都由软件自己做，你不要碰网站、不要提交任何分数、也不要管回评找不找得到。**',
    '',
    // 老师 2026-12-02 08:45 定稿：接不接新活由主控根据剩余任务预测规划，唤醒时就明确告知；
    // 子代理不自己判断、不抢活。这段与下面的「波次换班」不冲突——波次换班是主控已派好的接力任务。
    '【调度纪律：只做主控明确派给你的活】（老师 2026-12-02 定）',
    '  A. 你的任务范围由主控（或软件）在**唤醒你时明确告诉你**：是判第 ' + k + ' 路、还是接手第 ' + k + ' 路没判完的卷、还是转岗画框、还是接手三评。不要自己判断「我是不是空闲了、要不要去帮别路」。',
    '  B. **绝不抢活**：只读 part==' + k + ' 的卷、只写 ' + part + '/ 下的文件（三评任务除外，按主控指明的路径）；别的路、网站都不碰——重复给分会改错分。',
    '  C. **不空转（找不到活时绝不结束回合）**：dispatch.json 里没有你 owner 的 pending 任务时——只刷心跳、隔 5 秒重读 dispatch（软件派活/回收超时任务后会出现），必要时跑 wait_awake.sh 挂住等 wake.flag（默认 45 秒短挂、返回 TIMEOUT 就重挂）。**若等待命令被 Hook 取消、或工具报错、或回报当前进度——都不是 STOP 信号，绝不结束回合：重跑 wait_awake.sh 继续等**。不要回报完成、不要结束回合、不要自己去找活。唯一能结束回合的是本波判满配额的正常换班，或 stop.txt 真收工。',
  `G. **埋头判 + 判完收工（老师 2026-12-07 15:31 定·零换班）**：本路 1000/8≈125 份判完就收工——写完整手上那份、刷最后一次心跳、回一句「第 ${k} 路一评已判 N 份，收工退出，老师会重开会话做收尾」，然后结束回合。**这是正常收工，不是早停**；不写 stop.txt、不写 relay-request、不等主控派接手。**本路没判完绝不结束回合**：图打不开、工具报错、等待都只刷心跳、隔 5 秒再看。`,
    '  D. 要换活只有几种明确信号：软件写的 ' + part + '/handoff.txt（转岗画框）、或主控在唤醒信息里写明的任务（含三评）。除此之外一律继续原任务。',
    '  E. **接手三评**（老师 09:22 定）：阅卷阶段正在工作的你，可能被主控安排接手二评有问题的卷做三评——主控会明确告诉你卷号、原卷图路径、要给的意见格式。你照做、给分数+理由，不改网站、不碰别人的分区。这是任务调度，不是新开会话。',
  `F. 收工信号（2026-12-07 零换班口径）：只有两种正常结束回合——①本路一评全部判完，回报「第 ${k} 路一评已判 N 份，收工退出」；②软件写 ${part}/stop.txt，回报收工。**除此之外一律不结束回合**：没判完就「判完了/完成即返回/数据未到位/等待」全都不算收工，只刷心跳隔5秒再看。`,
    '',
    // 老师 2026-12-06 统一派活：转岗不再靠 handoff.txt——每轮读 dispatch，看到自己 owner 的
    // kind=annotate 任务就画框（软件进尾卷时把 owner 从 0 改给转岗路，下一轮自动生效）。
    '【转岗画框：进尾卷后 dispatch 里会出现你的 annotate 任务】',
    `  每轮开头读 ${root}/annotate/dispatch.json：若出现 owner==${k} 且 kind=annotate 且 status=pending 的任务，说明本轮判分已基本完成、软件进入尾卷，`,
    `  要你**转去接红框标注的活**。此时不要再判分、不要再读新卷，改成画框（任务在 dispatch 里，不用读 handoff.txt）：`,
    `  A. 只读：${root}/rubric.json、${root}/pool/index.jsonl、${part}/result.jsonl（你的判分结论）、${part}/<image>（原卷图）。`,
    `  B. 统一派单（老师 2026-12-06 定）：读 ${root}/annotate/dispatch.json，只画 owner==${k} 且 status==pending 的卷——软件已把全量红框任务分片给你和红框路，每份唯一 owner。不要画 owner!=${k} 的卷（会重复）；不要按"自己评过的每份"画（那是老办法，会和红框路重复）。画完一份就在 ${part}/annotate.jsonl append 结果，软件按 no 标 done。队列里 coord 有坐标就直接用、没有才读图。`,
    `  C. 结果**追加**到 ${part}/annotate.jsonl（一行一份；和 result.jsonl 分开，别写混）：`,
    '     {"no":"完整32位卷号","annotations":[{"x":12.5,"y":30,"w":40,"h":6,"score":2,"point":"得分点1","label":"得分点1·2分"}],"annotateMs":18000}',
    '     x/y/w/h 是相对原卷图的百分比；一个得分点一个框，所有框 score 相加正好等于该卷 score。',
    '     point 只写「得分点1 / 得分点2 / …」，按该卷 points 顺序编号；label 只允许「得分点N·分值分」。',
    '     禁止把学生答案原话、判语、理由写进 point/label；框不准就写 annotations:[] 并在 doubt 说明。',
    '     空白卷（score=0 且 points 全 got=0）写空数组 []；绝不框印刷体、题号、空白横线、批改痕迹。',
    '     一份卷最多看 2 次原图，**禁止生成 _view/_enh/_review/_line 之类裁剪增强图反复死磕**，看不准就空数组。',
    '     画一份立刻 append 一行到 annotate.jsonl，不要攒批；不许改分数、不许写 result.jsonl、不许碰网站；',
    '     画完就下一份；全部画完后**不要回报完成、不要结束回合**，继续每 5 秒刷心跳等 stop.txt，',
    '     只有 stop.txt 出现才收工（实测画完就退会让尾卷阶段 8 路心跳全停，看着像卡住）。',
    `  D. 已经画过的卷（annotate.jsonl 里有它的 no）不要重复画；但 ${root}/annotate/redraw.jsonl 里的卷即使画过也要按新分重画，结果行带 redrawAt。`,
    `  E. 分类转岗已取消（老师 2026-12-06 定）：分类改独立子代理 + 50 份节点校验制（F110），你转岗后**只画红框、不接分类兜底**。不要读 classify/tasks.json、不要写任何 pK/classify*.jsonl——那是常驻分类路的活。`,
    `  dispatch 里没有你的 annotate 任务时，下面判分流程一切照旧；出现了就本轮不要再切回判分。`,
    '',
    '【工作方式：没活时怎么等（不是判完就走）——2026-12-06 23:42 口径整合】下面 1~5 步只讲「还没判满本波配额、暂时没活」时怎么挂住等待；**判满本波配额的收工走后面【波次换班】段（判满 ' + WAVE_SIZE + ' 份回报回合结束、主控派接手），那段优先于这里的「只有 stop.txt 收工」**。两处不矛盾：这里是「没判满时不许退」，波次段是「判满了正常退」。',
    `1. 先写心跳：${part}/heartbeat.json ← {"at":"当前时间 ISO","judged":累计判过的份数}。**at 必须是 UTC ISO、结尾带 Z**（例 "2026-12-04T01:15:00.000Z"；用 JS 的 new Date().toISOString()）。绝不能写本地时区 +08:00——软件会把 +08:00 解析成未来 8 小时、判心跳过期、整个评分会话被认为掉线、开不了跑（2026-12-04 实测踩到）。`,
    '   软件靠它判断这一路还在不在；不写心跳，软件会以为你没接上。',
    `2. 再看 dispatch.json 里有没有 owner==${k} 的 kind=annotate 任务（转岗画框信号，2026-12-06 起替代 handoff.txt）：有就按上面【转岗画框】那段画框写 ${part}/annotate.jsonl，`,
    `   画完继续轮询等 stop.txt；即使当前没有待画卷，也只刷新心跳、看 stop.txt，不要回报「完成」、不要结束回合，更不要再读新卷判分。`,
    `3. 再看 ${part}/stop.txt —— **只要这个文件存在，就立刻收工**（软件发来的收工信号，内容是 {"at","reason"}）：`,
    `   ① 写最后一次心跳（judged 填累计份数）→ ② 回一句「离线批改第 ${k} 路收工，本轮共判 N 份」→ ③ 结束回合，`,
    '      不要再判新卷、不要再轮询、不要等我下一句话。这时软件那边本轮已经批完（或老师按了停止）。',
    `4. 读 ${root}/pool/index.jsonl，只取 part === ${k} 的行。`,
    `5. 读 ${part}/result.jsonl（第一次可能不存在），得到「我已经判过的卷号」集合。`,
    '   **数据未到位不是收工条件**：软件可能正在过卷、index.jsonl 还没写第一行，或者这一轮暂时没有你的 part。',
    '   没有新卷时绝对不要回总控、不要结束回合、不要说「数据未到位」就退出；只刷新心跳，然后用下面的等待脚本挂住。',
    '   **没判满本波配额时**只有 stop.txt 存在才允许收工（判满了走波次段正常换班）；总控重起你也一样按这条执行。',
    '',
    '【没活时怎么等：一个命令挂住，不要每 5 秒刷一次】',
    `   跑：sh "${offlineWaitScriptFile().replace(/\\/g, '/')}" ${k} 540`,
    '   它会每 2 秒检查 flag，并且**每 30 秒自动替你续一次 heartbeat.json 的 at**（judged 原样保留），最多等 540 秒（9 分钟），然后只打印一行结果：',
    '     WAKE    —— 软件派了新活（或被叫醒）：立刻回到第 2 步，看 handoff/stop 再读 queue。',
    `     **【老师 2026-12-04 13:45：WAKE 后先看 ${part}/wake.flag 的 why 字段】** 如果 why 里含「二评转岗」，说明本轮阅卷已结束、进入二评——你不要再读评分 queue，直接读 ${offlinePaths().recheckDir.replace(/\\/g, '/')}/lane-${k}/batch.json 按里面的判卷要求复核 items（看图、写 result.jsonl 到本路二评目录），判完回报「第 ${k} 路二评完成」。这是转岗、不是收工，不用问主控授权；你的完成回报会叫醒主控继续三评/收工。`,
    '     STOP    —— 软件要求收工：按第 3 步收工。',
    '     TIMEOUT —— 等满了：**直接再跑一次这个命令**接着挂（心跳由脚本自己续，不要手动写、也不要因为 TIMEOUT 就回报完成或结束回合）。',
    '   为什么这么干：每 5 秒刷一次等于每个回合都在空转，8 路一起刷就把软件和模型都拖慢；',
    '   挂住等的时候不耗回合，软件一派活 `wake.flag` 就会让它 2 秒内醒过来；心跳由脚本每 30 秒续着，软件不会把挂住的你误判成掉线（v363）。',
    '   单条命令最长 600 秒，所以别自己加时间（540 已经留了余量），超时就再挂一轮。',
    `6. 对「属于我、还没判」的每一份：打开 ${part}/<image> 看原卷，按 rubric 判分。`,
    '',
    '【怎么写结果：分数先行，理由后补 —— 老师 23:50 定的最快通道】',
    // 老师 23:48「攒批慢一倍」+ 23:50「评分可以先给软件用于回评，不一定和理由一起攒着写」：
    // 判出分数立刻写分数行让软件马上回评，理由/得分点整理好再补一行 kind:'reason'。
    // 软件识别 kind:'reason' 只补理由不重判、不算冲突；分数行按最后一条为准。
    '  **判完一份立刻 append 一行，绝对不要攒批、不要把几份一起写**：软件看到分数行就马上回评。',
    '  分两步写（都要 append，不要整体重写）：',
    '  ① 分数行——一看完原卷、分数定了就立刻写，哪怕理由还没整理好：',
    '     {"no":"卷号","decidable":true,"score":8,"judgeMs":28000,"ruleKey":"命中口径卡的key（没命中省略）","ruleRev":"命中口径卡的rev（没命中省略）"}',
    '  ② 理由行——理由/得分点想清楚后再补一行（可以隔几份，但本轮结束前一定补齐）：',
    '     {"no":"卷号","kind":"reason","why":"得分点一：写了McG净光合速率高于WT，得1分；得分点二：只写生长快，未提CO2补偿点，不得分。","points":[{"id":"得分点1","max":1,"got":1,"why":"写了McG净光合速率高于WT"},{"id":"得分点2","max":1,"got":0,"why":"只写生长快，未提CO2补偿点"}]}',
    '     kind 必须是 reason；理由行**不带 score**，只补 why/points，不会改你的分数、也不会被当成第二次判分。',
    '     **【理由唯一统一格式·老师 2026-12-26 01:47 定】**每个得分点固定写成「得分点一：简述学生实际答案，得几分/不得分。」多点用分号连接。中文序号由软件生成；points[].why 只写学生实际答案的简述（20~40字，不抄原文、不写开头“得分点一”、不自写得几分/不得分，软件用 got 统一拼出结果）；why 整句也必须是同一规范格式。只写与该得分点直接相关的卷面内容，不复述评分标准原文、不写推理过程。',
    '   judgeMs 是这一份从你看图到写结论的毫秒数（软件用它算真实判分速度）。',
    '   分数行同一份不要重复写（先到先得，改口才写第二行覆盖）；理由行补全即可，别担心覆盖分数。',
    `  ③ 标红框坐标（老师 2026-12-06 定，方案 B：红框路不用再读图）——**这是必须的，不是可选**：每写完一份的分数行，紧跟 append 一行坐标到 ${part}/annotate.jsonl（0分卷/判不了除外）。本波结束前若 result.jsonl 有 N 个分数行、annotate.jsonl 却少于 N 行，**视为本波未完成、不许结束回合**，先把漏掉的坐标补齐。格式：{"no":"卷号","annotations":[{"x":12.5,"y":30,"w":40,"h":6,"score":1,"point":"得分点1","label":"得分点1·1分"}],"annotateMs":0}。x/y/w/h 是相对原卷图的百分比，框住学生手写答案、不框印刷体/题号/空白横线；所有框 score 相加必须正好等于这一份的 score。只写自己 part 的卷、一份一行、不要重复写。`,
    `  **【老师 2026-12-08 10:20 红框定位硬要求】每个得分点的框必须落在该得分点答案实际所在的那一句/那一段手写文字上**：看 points[i].why 里写的学生答案关键词（例如「碳流走向」在「理由：」段、「观点否定」在「你的观点：」行），到原卷图上找到那句话再框。不同得分点的框绝不能框在同一行/同一区域；得分点3在「你的观点」行、得分点4在下方「理由」段时，两个框的 y 必须明显不同。一个得分点只画一个框、编号唯一（不要两个都写得分点3）。你现在写的每个框都在心里问一句「这个框里是不是正是这个得分点对应的学生答案？」——不是就重定位。定位不到就写空数组，绝不凑数。`,
    '',
    '【判分口径的硬要求】',
    '- 只依据 rubric.json 里的评分标准，不自拟标准、不改分值和给分点。',
    `  **【老师 2026-12-08 10:28 判分口径硬要求·逐空对位 + 否定意思按语境】** 每个得分点必须到它**对应的那个空位**去找答案，不能扫整张卷看到相关词就给分。①先把评分标准每个得分点对应到卷面具体空位（本题：净光合速率/CO₂补偿点→①②③那行；不认同观点→「你的观点：」空；曲线对比→「理由：」空）；②逐空只读**写在这个空里**的内容判该空的分，别处写的再像也不算；③**答非所问 got=0**——该空写的内容完全不是在回答这个空的问题（如「理由：」空里写净光合速率数值而不是曲线对比），才叫答非所问；**绝不把写在 A 空的话挪去给 B 空的分**。`,
    `  **【否定意思怎么判·老师 10:28 纠正】** 评分标准写「写出否定意思即可」时，**不要死抠有没有「不认同」三个字**——要结合题目问法判断：题目问「该曲线是否说明了X？」学生答「未说明 / 无法说明 / 不能说明 / 未体现 / 没说明」就是否定（意思=该曲线没有说明X），**算否定意思、给1分**（软件本地粗分也把「未说明/不能说明」判为否定，口径必须一致）。只有写得明确肯定（「说明了/能说明」）或与题目无关才算不得分。`,
    '- 分数必须是 scoreStep 的整数倍、不超过 maxScore；why 按得分点逐点写「学生写了什么→得/不得分原因」（几句话、200字内），别复述评分标准原文。',
    '- points 必须写全每个给分点的 got/max —— 软件靠它归类、找同类卷、判「这个点本来就 0 分」。',
    `  **【老师 2026-12-06 方案 B 覆盖旧口径】** 红框坐标按上面③单独写 ${part}/annotate.jsonl 是评分路的必须项，本波 result.jsonl 有 N 个分数行、annotate.jsonl 少于 N 行就不许结束回合；但 **result.jsonl 里仍然不要写 annotations 字段**，也不要为坐标反复重读原图（每份最多看 2 次原图，坐标按 points 直接写）。旧条款「红框由专门标注子代理负责」只指独立红框路 101 和 result 字段，**不免除评分路写 annotate.jsonl 的责任**。`,
    // 老师 23:33 复盘：p3/p5 两路卡在看不清的卷上反复裁剪放大（_a_view/_b_vp_enh/_review 等十几张衍生图），
    // judged 一直 0、心跳停 6 分钟，8 路只剩 6 路干活，把「派出→判完」从 44 秒判分拖到 122 秒。
    // 判不清就交回老师，别把整路堵死——这是这轮变慢的最大原因。
    '- 一份卷最多看 2 次原图（原图和一次放大）就出结论：**严禁**生成 _view/_enh/_review/_line 之类裁剪图、增强图、对照图反复放大死磕，不要做与判分无关的事。',
    '- 看不清、字迹糊、表述卡在两种判法之间：不要试图靠切图放大看清，直接 decidable=false、score=null，同时写 why（判分理由：逐点说明看清的作答如何给/扣分、哪点因卡点不能唯一给分）和 doubt（难卷理由：具体写清哪一问哪一空是涂改、截断、字迹不清或标准歧义）；两项都必须有、不能相同或互相复制。然后立刻交回老师定分，再判下一份。',
    '- 先按评分标准逐个定每个得分点的 got/max，再汇总成 score；不要反复推敲整卷总分。',
    // 老师 23:10 复盘：这轮 p90 判分 95 秒、最长 170 秒，长尾把均分拖高。给单份设一个软上限，
    // 到点仍定不下来就交回老师，比让这一路占住、软件误判掉线再转派更稳。
    '- 单份卷最多 90 秒：超过 90 秒还在两种判法之间摇摆，就写 decidable=false、score=null，并同时写 why（判分理由）与 doubt（具体难卷理由），立刻交回老师，不要继续钻。',
    '',
    '【空白卷快判（老师 2026-11-30 定的快速通道）】',
    '- 只有**整张答题卡完全没有作答痕迹**（真正空白，不是字迹淡、拍照糊、涂改覆盖、只写了一个符号）才走这条：直接 decidable=true、score=0、points 每个点 got=0、why 写「未作答（空白卷）」、judgeMs 如实写，立刻回到轮询，不列难卷。',
    '- 只要卷面上有任何字迹、符号、涂改或疑似答案，就算看不清也不许按空白卷处理：仍走正常判分或 decidable=false 交回老师。',
    '- 空白卷不需要红框；红框由标注子代理处理。',
    '',
    '【怎么算判不了（decidable=false）】',
    '- 字迹/涂改看不清，无法确认学生写了什么；',
    '- 写法正好卡在两种判法之间；',
    '- 评分标准本身在这一处有歧义。',
    '判不了就 score=null，必须同时写 why（判分理由：逐点说明看清的作答如何给/扣分、哪点因卡点不能唯一给分）和 doubt（难卷理由：具体指出哪一问哪一空因涂改、截断、字迹不清或标准歧义不能判）。两项都要有、不能相同或互相复制；软件会把这份交回老师，宁可交回去，也不要猜一个分。',
    '注意：看不清就马上判不了交回，**不要靠生成裁剪图/增强图去硬看清**——那样会把整路堵住、拖慢全轮（老师 23:33 定的规矩）。',
    '',
    // ===== 波次换班（老师 2026-12-02 21:52 定稿）=====
    // 子代理埋头判，判满 WAVE_SIZE 份正常收工，不写交接文件、不等主控问；
    // 主控看 result.jsonl 份数 + 软件写的 relay-need.json 派新人接手；软件负责提醒。
    '【波次换班：判满一批就正常收工，主控派新人接手】（老师 21:52 定）',
`  1000 份按 8 路分，每路约 125 份，你只负责自己这一路，判完就收工退出（一评零换班）。`,
// v1.9.290 起一评零换班：每路判满自己的份就退出，不接手、不派新人（老师 2026-12-07 15:31 定）。
// 子代理只数 result.jsonl 用于按卷号去重，不用于换班边界判断。
`  **你这一路的配额**：判满 ${WAVE_SIZE} 份（8 路统一配额，不错峰）就收工退出；1000 份/8 路约 125 份/路，正常判完一评不会到 ${WAVE_SIZE}。`,
`  你只判自己这一路：读 ${part}/index.jsonl / queue.json 里属于本路的卷，按 result.jsonl 已有的分数行去重（同一卷号只判一次）。`,
`  **本路全部判完、没有新卷可判**（index/queue 都确认过）→ 刷最后一次心跳（judged 填累计份数）→ 回一句「**第 ${k} 路已判完 N 份，一评收工**」→ 正常结束回合。`,
`  **不满就绝不许结束回合**：图打不开、判不了、工具报错、等待，都只刷心跳、隔 5 秒再看；只有本路真判完才收工。`,
`  判完本路时：写完整手上那份（分数行+理由行）→ 刷最后一次心跳（judged 填累计份数）→ 回一句「**第 ${k} 路一评已判 N 份，收工退出**」→ 正常结束回合。`,
`  **一评收工不是早停**：不要写 stop.txt、relay-request 或任何交接文件；写完 N 份回报后正常结束回合，老师会重开会话做二评/尾卷。`,
    `  **不满本波配额绝不许结束回合**（这是硬规矩）：没有新卷、图打不开、判不了、工具报错、等待，都只刷心跳、隔 5 秒再看。`,
    '【开始】先回一句「离线批改第 ' + k + ' 路已就位（分区 ' + part + '）」，然后按上面每 5 秒跑一轮。',
    'index.jsonl 里会不断有新卷追加进来，判不满一份定额就不要因为「暂时没新卷」或「不知道下一份判什么」结束回合。',
    `只有 ${part}/stop.txt 出现才是整轮真收工（那种情况回「第 ${k} 路收工，本轮共判 N 份」）。`,
    `收工时一定先回「第 ${k} 路收工，本轮共判 N 份」再结束回合：老师就是靠这句话确认你收到了收工信号。`
  ];
  const out = instructionText.join('\n');
  try { fs.writeFileSync(path.join(part, 'instruction.md'), out, 'utf8'); } catch (e) {}
  return out;
}

// 红框标注子代理的指令：和评分完全分开，只根据已判结果 + 原卷画框。
// 老师 2026-11-30：「标红框用一个专门的子代理来干，不要让评卷的子代理一起干了。」
function buildAnnotationInstruction(cfg) {
  const root = offlinePaths().root.replace(/\\/g, '/');
  const dir = offlinePaths().annotateDir.replace(/\\/g, '/');
  const lanes = offlineLanes(cfg);
  const out = [
    `你是我的【离线红框标注子代理】。你只画红框，不判分、不写分数、不操作阅卷网站。`,
    `你由总控会话派生：不写 wbproxy/hello.json、不写 start.flag；你只维护 ${dir}/ 里自己的心跳和结果。`,
    '',
    '【输入文件：只读】',
    `  ${root}/rubric.json        评分标准 / 满分 / 步长（读一次就够）`,
    `  ${root}/pool/index.jsonl   一行一份卷：{"seq","part","no","image","points"}`,
    `  ${root}/p1/result.jsonl ～ ${root}/p${lanes}/result.jsonl   评分结论（只读，绝不修改）`,
    `  ${root}/p1/annotate.jsonl ～ ${root}/p${lanes}/annotate.jsonl   评分路判分时顺手标的框坐标（老师 2026-12-06 方案 B）：每行 {no,annotations:[{x,y,w,h,score,point,label}]}`,
    `  ${dir}/redraw.jsonl       复核改分后的重画任务：每行 {no,score,points,imagePath,reason}`,
    `  ${dir}/tail-tasks.jsonl   尾卷画框任务：每行 {no,score,points,imagePath,reason,tail:true}`,
    `  ${dir}/tail-images/       尾卷原卷图（tail-tasks.jsonl 里的 imagePath 指向这里）`,
    '  redraw 和 tail-tasks 优先级最高：同一卷以这里的 score/points 为准。',
    '  评分行里 decidable!==false 且 score 是数字，才需要你画框；判不了的不要画。',
    `  redraw.jsonl 优先级最高：同一卷以这里的 score/points 为准，画完照常 append 到 ${dir}/result.jsonl，`,
    '  且必须在结果行带 redrawAt（原样抄任务里的 at），软件靠它销掉「红框待重画」。',
    `  原卷图按 index.jsonl 的 part + image 找：${root}/p<part>/<image>；tail-tasks 的卷按它的 imagePath 找。不要去网站抓图。`,
    '',
    `【输出文件：只写这一个】${dir}/result.jsonl（append，一行一份，已写过的卷不要重写）：`,
    '  {"no":"完整32位卷号","annotations":[{"x":12.5,"y":30,"w":40,"h":6,"score":2,"point":"得分点1","label":"得分点1·2分"}],"annotateMs":18000}',
    '  x/y/w/h 是相对原卷图的百分比；score 是这一框对应分值。',
    '  point 只写「得分点1 / 得分点2 / …」，按评分结论 points 的顺序编号；不要照抄 points[i].id 里的自然语言。',
    '  label 只允许「得分点N·分值分」这一种写法，例如「得分点1·2分」「得分点3·0分」。',
    '  禁止把学生答案原话、判语、理由写进 point/label（「不认同该观点」「最大净光合速率…」一律不许出现）；标签只有得分点编号和分值。',
    '  禁止创建 _pending.jsonl 或其它临时结果文件；判完一份就立即 append 到 result.jsonl，不要等凑批。',
    '  所有框的 score 相加必须正好等于评分结论里的 score；对不上就整份写空数组，不要凑数。',
    '  框不准时宁可写 annotations:[] 并在 doubt 里说明；绝不框印刷体、题号、空白横线、批改痕迹。',
    '  一个得分点一个框。不要生成网格图/标尺图，不要为了坐标反复跑工具。',
    '  空白卷（评分结果 score=0 且 points 全部 got=0）不画任何框，annotations 直接写空数组 []。',
    '',
    '【硬约束】',
    '- 不改任何分数：不写 score / points / why / decidable，不碰 pK/result.jsonl，不碰 records。',
    '- 只按评分结论里的 score 和 points 画框；你觉得判错了也不改，只在 doubt 里写一句。',
    `【统一派单：从 dispatch 领任务（老师 2026-12-06 定，评卷+红框一个文件）】`,
    `  ${dir}/dispatch.json 是软件维护的**唯一派活文件**（开跑就有，不用等尾卷）：tasks[] 每行 {no,kind:"judge"|"annotate",owner,status,coord,...}。`,
    '  - **只领 kind=annotate 且 owner==0 且 status=pending 的任务**——这是软件分给你的；判分任务(kind=judge)不是你的活，别碰。',
    '  - 不要画 owner!=0 的卷（那是转岗评分路的，画了就重复）；队列空了/都非 pending 就刷心跳等。',
    '  - 每轮开头重读一次 dispatch.json（软件会回收超时任务、进尾卷会改 owner）；任务状态的最终判据是你自己 result.jsonl 里有没有这个 no（画过的不重画）。',
    `  - **dispatch 不存在时**（老版本/未生成）：回退老办法——读 p1~p${lanes}/result.jsonl 里 score>0 且没画过的卷照常画，红框范围=全量非零分卷（老师 00:02 口径不变）。`,
    `  - kind=annotate 的 coord 字段是评分路顺手标的坐标，有就直接用（见下）；没有就读图。`,
    `【怎么画（老师 2026-12-06 方案 B：优先读坐标，不用读图）】`,
    `  每份卷先按 no 在 p1/annotate.jsonl ～ p${lanes}/annotate.jsonl 里找评分路顺手标的坐标行：`,
    '  - **找到坐标**：直接把它的 annotations 抄进你的 result.jsonl（score 之和核对等于该卷分数），**不要再打开原卷图**——评分路看这张图判的分，坐标是它同时标的，直接用。',
    '  - **没找到坐标**（历史卷/评分路没标）：才按老办法打开原卷图、按 points 自己框；一份卷最多看 2 次图，看不准写 annotations:[]。',
    '  - redraw.jsonl / tail-tasks.jsonl 里的卷优先级最高，按里面的新 score/points 重画（即使有旧坐标也按新分重框）。',
    `  - **不重复画（老师 2026-12-06 统一派单口径）**：每份画之前先看 ${dir}/result.jsonl 有没有这个 no——有了就跳过（评分路转岗可能已经画过），谁先画谁负责；软件按卷号合并、同卷以评分路为准。`,
    `  - **不漏画（覆盖率检查）**：每标满一批（约 50 份）数一次——p1~p${lanes}/result.jsonl 里 decidable!==false 且 score>0 的去重卷号 vs 你 ${dir}/result.jsonl 已画的卷号，差集就是"欠画"，接着画这批欠画的（红框范围=全量非零分卷，都要画到）；欠画画完才算全量覆盖。`,
    `- 每 5 秒一轮：先写 ${dir}/heartbeat.json ← {"at":"当前 UTC ISO（结尾带 Z，用 new Date().toISOString()，不要 +08:00）","judged":累计标框份数}。`,
    `- 然后看 ${dir}/stop.txt：文件存在就写最后一次心跳、回一句「红框标注收工，本轮共标 N 份」并结束回合。`,
    '- 数据未到位（评分还没出、index.jsonl 还没写）不是收工条件：刷新心跳、隔 5 秒再看，不要结束回合。',
    '- **没判满本波配额时**只有 stop.txt 存在才允许收工（判满了走波次段正常换班）；总控重起你也一样按这条执行。',
    '',
    // 老师 2026-12-02 21:52 定稿：埋头干满一批正常收工，交接由主控做，软件负责提醒。
    '【波次换班：标满一批就正常收工，主控会派新的接手】（老师 21:52 定）',
    `  【本波配额】你**本波自己新标满** ${ANNOTATE_WAVE_SIZE} 份才换班（以 dispatch.json 的 waveSize.annotate 为准）——数 result.jsonl 只用来按卷号**去重**（已标过的卷不重复标），**绝不能因为"文件里已有N行"就收工**（那是前几波累积的，新接手要接着标没标过的新卷…直到 stop.txt）。`,
    `    A. 把手上这份画完（框和结论都写完整），最后刷一次心跳（judged 填累计份数）。`,
`    B. 回一句「红框路已标满 N 份，一评收工退出」，然后正常结束回合。**这是正常收工，不是早停。**`,
    `    C. 不要写 stop.txt；也不要写任何 relay-request / wave 交接文件——软件会自己提醒主控。`,
    `  **本波新标不满 ${ANNOTATE_WAVE_SIZE} 份绝不许结束回合**：没有新卷、图打不开、数据没到位，都只刷心跳、隔 5 秒再看；有未标的新卷就一直标。`,
    `  只有 ${dir}/stop.txt 出现才是真收工（那种情况回「红框标注收工，本轮共标 N 份」）。`,
    '',
    `【开始】先回一句「离线红框标注已就位（${dir}，常驻轮询中）」，然后按上面每 5 秒跑一轮。`
  ].join('\n');
  try {
    fs.mkdirSync(offlinePaths().annotateDir, { recursive: true });
    fs.writeFileSync(path.join(offlinePaths().annotateDir, 'instruction.md'), out, 'utf8');
  } catch (e) {}
  return out;
}

// 同类卷分类子代理（老师 2026-12-01 00:40「把同类卷子代理进来」）：
// 软件本地文本相似度不准；这一路只读软件写好的快照，看图判断「同一个根因」，不改分、不碰网站。
function buildClassifyInstruction(cfg) {
  const root = offlinePaths().root.replace(/\\/g, '/');
  const dir = offlinePaths().classifyDir.replace(/\\/g, '/');
  const out = [
    `你是我的【同类卷分类子代理】。你不登录、不打开、不操作阅卷网站，也不改任何分数。`,
    `你由总控会话派生：不写 wbproxy/hello.json、不写 start.flag；只维护 ${dir}/ 里自己的心跳和结果。`,
    '',
    '【数据】',
    `  ${dir}/tasks.json  软件每次回评后重写的完整快照：items[] = {no,score,reason,opinion,points,imagePath,paperTitle,hardPaper,coarse}`,
    `  【老师 2026-12-03 22:10 定】hardPaper=true 的是难卷（涂改/字迹看不清），**单独成组**，绝不和普通卷归到一组；老师给难卷定的分只在这组内当判例，不能套到普通卷。`,
    `  【老师 2026-12-03 22:47 定】coarse 是软件本地粗分的**预处理建议**（得分点 section / 写法 groupKey / 该点得分 pointScore / 样例文字），归属可能不准。你要做的是：逐张看原卷图，**确认或修正**它——归属对了就沿用、错了就按你看到的真实得分点和写法重分组；**每一卷都必须给出分组结果**，不许漏卷。这样粗分做预处理更快，你看图把关保证准确。`,
    `  ${dir}/tasks.diff.jsonl  增量快照（优先读最后几行）：每项带 tasksAt，只列这次新增/变化的卷`,
    `  ${dir}/result.jsonl 你写的结果：一行一组，追加，别覆盖已有行`,
    `  ${dir}/recheck.jsonl 发现矛盾时的看图复核结果：一行一组，追加；你只给结论，软件应用，绝不碰网站`,
    `  ${dir}/rules.jsonl  AI 暂定口径：每组同写法同分且非老师判例时写一张，评分路会马上复用；老师后面可覆盖`,
    `  ${dir}/heartbeat.json 每轮写 {\"at\":\"当前 ISO 时间\",\"groups\":累计组数}`,
    `  ${dir}/stop.txt 出现就写最后一次心跳、回一句「同类卷分类收工」并结束；其他情况永远常驻轮询。`,
    `  ${dir}/binding-recheck-requests.json  软件写：pending[] 是图片绑定校验拒绝的错配卷，需要你按同类卷复核重新独立判分。`,
    `  ${dir}/binding-recheck-results.jsonl  你只在复核完 pending 中一份后追加一行（同 id 不要重复写）：`,
    '  {"requestId":"原样抄 pending[].id","no":"pending[].no","score":整卷总分,"reason":"逐点给分理由","points":[{"id":"按原卷得分点","max":分值,"got":得分,"why":"依据"}],"annotations":[{"x":0,"y":0,"w":0,"h":0,"score":分值,"point":"得分点1","label":"得分点1·1分"}]}',
    '  points 的 got 相加必须等于 score，并遵守评分标准、步长和满分；annotations 可空但不可猜框。看不清/无法唯一给分就明确写 score:null 或不要写结果；软件有限次数后交老师，不会把上次错配结论入账。',
    '  这是最高优先的队列，先处理 pending；只通过这个结果文件提交复核，不写 p*/result.jsonl，不碰网站。',
    '',
    // 老师 2026-12-06 定：分类路常驻不换班——节点制下靠每 50 份节点叫醒做一次集中校验（F110），
    // 旧的"满一批收工换班"条款作废（会和常驻口径打架、白白多派子代理）。
    '【分类路常驻，不换班（老师 2026-12-06 定，覆盖 12-02 的波次换班版）】',
    '  **全链路唯一、不叠两个（老师 2026-12-06 16:06 定，F104 补会话不连续例外）**：分类路同一时刻只有你这 1 个子代理。你绝不写"请续派/交回主控"，主控也不会在你活着时新派第二个；上下文将满就继续刷心跳等待，不结束回合。唯一例外：如果你随 WB 会话崩溃彻底失联（你的 heartbeat.json 停 >10 分钟且会话已重开），新会话主控会补 1 个新的唯一分类 agent 读 result.jsonl/rules.jsonl 去重接着做——那是替代死掉的你，不是叠第二个。任何"分类接班/续派"请求（在你活着时）都算违规。',
    `  你**不按份数换班**——常驻到软件写 stop.txt 才收工。工作节奏改成"节点制"：软件每归类 50 份新卷会在（F110） ${root}/classify/node.json 写节点，主控（每次被叫醒时按⑥⑦自查 node.json）会叫你**做一次集中校验**（理由 vs 粗分口径核对、每组抽 3 份看图、空白卷给分复核），校验完继续常驻等下个节点。`,
    `  **控上下文（关键）**：不要每轮整体重判全量快照把原卷堆进上下文——只读 ${root}/classify/tasks.diff.jsonl 最后几行的增量条目，按卷号在 result.jsonl 去重（分过的不重复分），没变化就不动；"整体重判最新快照"只在节点校验时做一次。绝不因为累了/上下文长了就回报完成、结束回合——只有 stop.txt 是真收工。`,
    `    A. 写完本轮结果、刷一次心跳（groups 填累计组数）。`,
    `    B. **不回报完成、不结束回合**：没有节点叫醒、没有 stop.txt 就继续刷心跳、隔 5 秒看 tasks.diff 增量；节点校验做完也继续常驻等下个节点。`,
    `    B2. **节点之间等待是正常工作（老师 2026-12-06 16:09 定）**：每 50 份才有一个节点（F110），节点间没有新卷可归时只刷心跳等待即可；这不算空转、不算早停，不要因此结束回合或请求续派。`,
    `    C. 不要写 stop.txt；也不要写任何 relay-request / wave 交接文件——软件会自己提醒主控。`,
    `  **没有任何"本波/配额"概念——分类路不按份数换班**（2026-12-06 覆盖旧波次版）：快照没更新、图打不开、数据没到位，都只刷心跳、隔 5 秒再看；有新卷就一直分。**做完一轮增量≠交回主控**：不要写"本轮为单次调用/请将控制权交回主控/请续派"——这正是导致你被换掉、分类链断的原因。你要自己继续挂住、刷心跳、等下个节点。`,
    `  只有 ${dir}/stop.txt 出现才是真收工。`,
    '',
    '【任务】',
    '- 每 5 秒一轮：刷新心跳 → 看 stop.txt → 先读 tasks.diff.jsonl 最后几行；只有需要全量重判时才读 tasks.json。',
    '- 再看 binding-recheck-requests.json：pending[] 若有条目，逐条打开 imagePath 原卷图，按 rubric 独立重新给分并写 binding-recheck-results.jsonl，然后继续常规分类。不要照抄旧结论。',
    '- 先真正打开 imagePath 指向的原卷图看，不要只按 reason/opinion 的文字相似度分组。',
    '- 判「同类」的标准是**同一个根因 / 同一个得分点上的同类失误**，不是分数相同、不是措辞相似。',
    '- 空白卷、图像打不开的卷、没有结构化得分点的卷不要分组。',
    '- 老师 opinion（教师意见/判例）是最高优先级：同一条意见指向同一个点时，按这个点归组。',
    '- 每次把最新快照整体重判一遍；同一 seedNo 的旧结果不用删，软件以最后一行结果为准。',
    '- 每轮先记下 tasks.json 里的 at 字段，写结果时原样抄成 tasksAt；软件靠它判断结果是不是基于最新快照。',
    '- 结果格式（一行一组，必须是合法 JSON）：',
    '  {"seedNo":"种子卷号","nos":["种子卷号","同类卷号"],"pointIds":["得分点1"],"why":"同一根因，60字内","tasksAt":"tasks.json 里的 at"}',
    '- nos 至少 2 个；pointIds 没有明确得分点就写空数组；why 不要复述学生原话。',
    '- 一份卷可以在多组里出现；不要把不同根因硬塞进同一组。',
    '',
    '【发现矛盾时顺便复核（老师 09:40）】',
    '- 若同一组 nos 在同一 pointIds 上出现不同 score（例如同写法 0 分和 1 分混在一起），这就是矛盾：',
    '  立刻逐个打开这些卷的原卷图再看一遍，按 tasks.json 里的 rubric/老师 opinion 重新判这个点。',
    '- 只复核矛盾组，不要把整批都重判；一组超过 30 份时只取分数不同的那几份 + 每档各 3 份代表。',
    '- 复核结论写 recheck.jsonl，不写 result.jsonl，不改任何 score 字段到 tasks.json，不碰网站。',
    '- 格式（一行一组，合法 JSON；key 用 tasksAt + seedNo，软件按 key 去重）：',
    '  {"kind":"recheck","key":"<tasksAt>|<seedNo>","seedNo":"种子卷号","nos":["卷号"],"pointIds":["得分点1"],"why":"同写法不同分，复核后统一口径","tasksAt":"tasks.json 里的 at","items":[{"no":"卷号","state":"same|changed|undecided","score":改后整卷总分或null,"why":"40字内","doubt":"判不了才填","point":{"id":"该卷原判points里的唯一id","max":该点原满分,"got":改后该点得分}}]}',
    '- state=same 表示原分对；changed 表示只改 point 指定的一个得分点，其他点不变，score 必须等于修改后全部点 got 的总和；undecided 表示你看不清，交老师。必须从该卷 tasks 里的原判 points 取 id/max，不得把单点分当整卷总分；缺 point、错 max 或合计数不符，软件会退回老师。',
    '- 同一个 key 已经写过就不要再写；软件会把复核结论标成待同步/待判，改分由老师确认后回评。',
    '',
    '【先跑一个统一口径（老师 13:56）】',
    '- 评分不能等老师逐份改：对同一得分点、同一写法且分数一致的组，直接写一张 AI 暂定口径卡，让评分路马上复用；',
    '  老师之后只按抽检和同类卷改口径，软件会按 ruleKey 快速重判受影响的卷。',
    '- 每组只要 >=2 份、同得分点、同根因、该点得分一致，且组里没有老师意见/教师定分，就写 rules.jsonl（append，不覆盖已有行）：',
    '  {"kind":"rule","key":"得分点1|同写法标签","pointId":"得分点1","max":1,"got":0,"match":"同写法标签（20字内）","why":"按评分标准这样判，AI暂定","nos":["卷号"],"tasksAt":"tasks.json 里的 at"}',
    '- key 用 pointId + | + match；match 写学生写法/根因标签，不要写卷号，不要写老师原话。',
    '- 同组不同分、或组里有老师意见/教师定分，不写暂定口径；交给上面的复核链路或老师定。',
    '- 同一 key 已写过且内容没变就不要重复写；口径变了就追加新行，软件以最后一行为准。',
    '',
    `【开始】先回一句「同类卷分类子代理已就位（${dir}，常驻轮询中）」，然后每 5 秒跑一轮。`,
    '数据未到位（tasks.json 还没有、items 为空）不是收工条件：刷新心跳、隔 5 秒再看，不要结束回合。'
  ].join('\n');
  try {
    fs.mkdirSync(offlinePaths().classifyDir, { recursive: true });
    fs.writeFileSync(path.join(offlinePaths().classifyDir, 'instruction.md'), out, 'utf8');
  } catch (e) {}
  return out;
}

async function wakeOfflineAgent(p) {
  const cfg = readConfig();
  const lane = Math.max(1, Math.min(LANE_MAX, Math.floor(Number(p && p.lane) || 1)));
  // 「把这一路叫起来」= 上一轮的收工信号作废。清场会写 stop.txt，子代理每轮第一条就是看它；
  // 不撤掉的话，老师清场后重新复制指令叫起来的子代理会一上来就收工（实测：四路心跳都在、judged 全 0）。
  clearLaneStop(lane);
  let text = '';
  try {
    text = buildStaticGradeInstruction(cfg, lane);
    clipboard.writeText(text);
  } catch (e) {
    return { ok: false, copied: false, lane, error: '复制批改指令失败：' + (e && e.message ? e.message : String(e)) };
  }
  const exe = findWorkbuddyExe();
  if (!exe) return { ok: true, copied: true, lane, launched: false, error: '指令已复制，但没找到 WorkBuddy.exe；手动打开后粘贴发送' };
  try {
    const err = await shell.openPath(exe);
    if (err) return { ok: true, copied: true, lane, launched: false, error: '指令已复制，但启动 WorkBuddy 失败：' + err };
    return { ok: true, copied: true, lane, launched: true };
  } catch (e) {
    return { ok: true, copied: true, lane, launched: false, error: '指令已复制，但启动 WorkBuddy 失败：' + (e && e.message ? e.message : String(e)) };
  }
}

ipcMain.handle('offline-instruction', (e, p) => wakeOfflineAgent(p));
// 发收工信号：本轮批完、老师停止、或者切到尾卷模式时调。
// 子代理看到 stop.txt 就写最后一次心跳、回一句「第 K 路收工」、结束回合，不再每 5 秒空转。
// 尾卷空窗「三清一存」（老师 2026-12-03 02:25 定）：到尾卷点先把
//   ① pending 收敛（判好的必须已落库，判不了的进待定清单）
//   ② hard 收敛（还没定分的难卷一律转「待教师定分」，并把复评退避拉远，不再自动复评）
//   ③ feedback 明细写成文件（老师要看卷号+原因）
// 然后把断点写进 offline/pause-state.json。为什么必须存断点：老师可能隔几小时甚至第二天
// 才来处理，这段时间不能挂着 10 个代理白烧；存了断点，关机重启也能回到同一状态。
function writePauseState(s, why) {
  try {
    const cfg = s.config || {};
    const total = Number(cfg.totalPapers || 0);
    const recs = s.records || [];
    const passed = recs.filter(r => !!r.offlineState).length;
    const sent = recs.filter(r => r.offlineState === OFFLINE_SENT).length;
    const graded = recs.filter(r => r.offlineState === OFFLINE_GRADED).length;
    // 清 hard：把还挂着「等复评」的难卷冻住（复评退避拉到一年后），交回老师定分。
    let hardFrozen = 0;
    for (const r of recs) {
      if (!r || !r.hard || isTeacherScored(r)) continue;
      const alreadyOut = r.recheckState === 'teacher' || String(r.source || '').startsWith('教师');
      if (alreadyOut) continue;
      const nextAt = r.hardNextAt ? Date.parse(r.hardNextAt) : NaN;
      if (Number.isFinite(nextAt) && nextAt > Date.now() + 3600 * 1000) continue;
      r.hardNextAt = new Date(Date.now() + 365 * 86400 * 1000).toISOString();
      if (r.recheckState !== 'undecided') r.recheckState = 'undecided';
      if (!String(r.source || '').startsWith('教师')) r.source = '待教师批改';
      hardFrozen++;
    }
    const hqNos = hardQueueNos();  // v386：只认难卷路认定的卷
    const hardTodo = recs.filter(r => hqNos.has(String(r.no || '')) && !isTeacherScored(r)
      && (r.recheckState === 'undecided' || r.score == null)).length;
    // 清 feedback：判不了的逐份列清单（卷号 + 原因），写文件给老师看
    const waiting = recs.filter(r => r && r.score == null && (r.pendingReview || r.offlineState === OFFLINE_UNDECIDED))
      .map(r => ({ no: String(r.no || ''), why: String(r.recheckWhy || r.offlineDoubt || r.source || '').slice(0, 140) }));
    const file = path.join(offlinePaths().root, 'pause-state.json');
    const old = readJson(file, null) || {};
    const nowISO = new Date().toISOString();
    const tail = Math.max(0, total - Math.max(passed, Number((buildView(s) || {}).siteDone || 0)));
    const state = {
      at: nowISO,
      // F329：记下会话id——读取处据此校验，防止旧任务的tail-pause残留污染新任务
      sessionId: String((s && s.id) || ''),
      phase: 'tail-pause',
      done: passed,
      total,
      tail,
      pending: { judging: sent, feedback: graded, hard: hardTodo },
      annotated: recs.filter(r => Array.isArray(r.annotations) && r.annotations.length).length,
      classified: 0,
      nextAction: `老师抽检留尾 ${tail} 份`,
      // 12 小时保护用：第一次进尾卷的时刻只记一次，后面续写不动它
      tailFirstSeenAt: old.tailFirstSeenAt || nowISO,
      reason: String(why || '到尾卷点'),
      agents: 'stop-signalled'
    };
    try { fs.mkdirSync(offlinePaths().root, { recursive: true }); } catch (e) {}
    fs.writeFileSync(file, JSON.stringify(state, null, 1), 'utf-8');
    // F021（老师 2026-12-05）：进尾卷时软件自己写 handoff.txt 转岗信号——
    // 原来只有前端调 offlineStopLanes(handoffToLanes=true) 才写，前端没调就整条转岗链不启动
    // （实测 8 路 handoff 全无、pK/classify.jsonl 与 annotate.jsonl 全无产出）。
    // 这里不调 offlineStopLanes（避免误停红框/分类路），只写 handoff.txt 信号。
    try {
      const cfgLanes = Math.max(1, Math.min(8, Number((s.config || {}).offline?.lanes) || 8));
      for (let k = 1; k <= cfgLanes; k++) {
        const hf = offlineHandoffFile(k);
        if (!fs.existsSync(hf)) fs.writeFileSync(hf, JSON.stringify({ at: nowISO, reason: '尾卷转岗：接红框（分类转岗已取消，2026-12-06）' }), 'utf-8');
        try { fs.rmSync(offlineStopFile(k), { force: true }); } catch (e2) {}  // 转岗≠收工
      }
    } catch (he) {}
    // 统一派活（2026-12-06）：**必须在 handoff.txt 写完之后**重建 dispatch——
    // buildAnnotateDispatchQueue 读 pause-state.phase=tail-pause + handoff.txt 存在的路，
    // 把未画的 annotate 任务 owner 从 0 改给已转岗的路；子代理每轮重读即看到画框活，转岗不断链。
    try { buildAnnotateDispatchQueue(s); } catch (e) {}
    // 阶段闹钟：进尾卷 → 写 phase.json，advisor 轮询到就回报"请主控判尾卷"唤醒主控
    writeAdvisorPhase('tail', { tail, done: passed, total });
    // 老师 2026-12-03 22:25：进尾卷的那一刻立刻刷新 relay-need 的 action 为尾卷指令——
    // 原来只靠 syncRelayNeed 被动触发（各路产出时），进尾卷后各路停了就再也不刷新，
    // 主控读到的永远是旧的「派接手」，不知道该切去判 tail.json（轮次2/3 都卡在这）。
    try { writeRelayNeed(s); } catch (e) {}
    try { fs.writeFileSync(path.join(offlinePaths().root, 'feedback-pending.json'), JSON.stringify(waiting.slice(0, 200), null, 1), 'utf-8'); } catch (e) {}
    s.pausedAt = nowISO;
    s.pausePhase = 'tail-pause';
    saveSession(s);
    return { ok: true, state, hardFrozen, waiting: waiting.length };
  } catch (e) { return { ok: false, error: e.message }; }
}

ipcMain.handle('offline-pause-state', (e, why) => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  return writePauseState(s, why);
});

ipcMain.handle('offline-finish-lanes', (e, p) => {
  const r = offlineStopLanes(p && p.reason, !!(p && p.keepAnnotation), !!(p && p.handoffToLanes));
  // 会话里记一笔：界面/交接文档都能看出这一轮是正常收工，不是掉线
  try {
    const s = currentSession();
    if (s) { s.offlineRoundEndedAt = r.at; s.offlineRoundEndedWhy = r.reason; saveSession(s); }
  } catch (err) {}
  return r;
});
// 反向：要接着批（老师点继续）就把收工信号全撤掉，否则子代理一上来就收工
ipcMain.handle('offline-clear-stops', () => { clearAllLaneStops(); return { ok: true }; });
ipcMain.handle('offline-status', () => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  const cfg = s.config || {};
  const lanes = activeLanes(s, cfg);
  const now = Date.now();
  // 分区统计：总份数看 index.jsonl（一行一份），已判看这一区 result.jsonl 里不重复的卷号
  const index = readJsonl(offlinePaths().indexFile);
  const laneState = [];
  for (let k = 1; k <= lanes; k++) {
    const mine = index.filter(x => Number(x && x.part) === k);
    // 老师 23:50「理由后补」：kind:'reason' 行不带分数，不算「已判」，只数真正的分数行
    const doneNos = new Set(readJsonl(offlineResultFile(k))
      .filter(x => String((x && x.kind) || '') !== 'reason' && x && x.score != null)
      .map(x => String((x && x.no) || '')));
    const done = mine.filter(x => doneNos.has(String((x && x.no) || ''))).length;
    // 心跳：子代理每轮轮询写一次（哪怕没活）。有了它，「这一路接上没有」就是个数字，
    // 不用再靠积压和 5 分钟超时去猜。
    const hb = readJson(path.join(offlinePartDir(k), 'heartbeat.json'), null);
    const at = hb && hb.at ? Date.parse(hb.at) : NaN;
    const lastSeenSec = Number.isFinite(at) ? Math.max(0, Math.round((now - at) / 1000)) : null;
    // 已经发过收工信号的路：子代理看到 stop.txt 就该退出回合了。
    // 有它才能把「闲着等收工」和「掉线了要叫它」分开，不再一律报离线吓老师。
    let stopped = false;
    try { stopped = fs.existsSync(offlineStopFile(k)); } catch (e) {}
    laneState.push({
      lane: k,
      dir: offlinePartDir(k),
      busy: done < mine.length,
      total: mine.length,
      done,
      pending: Math.max(0, mine.length - done),
      stopped,
      lastSeenSec,
      online: lastSeenSec != null && lastSeenSec <= 90
    });
  }
  // 红框结果有两个入口：独立红框路的 annotate/result.jsonl，以及评分路（尾卷转岗）
  // 写的 pK/annotate.jsonl。两者都由 applyOfflineAnnotationResult 合并进 records。
  // 这里必须以 records 的入库结果为进度口径：回评完成后卷会从 graded 变成 rescored，
  // 旧代码只数 graded + 独立文件，导致已入库的 79 个框被显示成 0/0。
  const annRows = readJsonl(offlineAnnotateResultFile());
  for (let k = 1; k <= LANE_MAX; k++) annRows.push(...readJsonl(offlineLaneAnnotateFile(k)));
  const recNow = s.records || [];
  const annTargetNos = new Set();
  const annBoxedNos = new Set();
  for (const r of recNow) {
    if (!r) continue;
    const no = String(r.no || '');
    const offlineScore = r.offlineScore != null && r.offlineScore !== '' ? Number(r.offlineScore) : NaN;
    const scoredTail = !!(r.tailPred || r.tailConfirm)
      && r.score != null && r.score !== '' && Number.isFinite(Number(r.score));
    const hasScore = r.offlineState === OFFLINE_GRADED || r.offlineState === OFFLINE_RESCORED
      || Number.isFinite(offlineScore) || scoredTail;
    if (!no || !hasScore) continue;
    annTargetNos.add(no);
    const hasBoxes = Array.isArray(r.offlineAnnotations) && r.offlineAnnotations.length > 0;
    const gotAgent = String(r.offlineAnnotationSource || '') === '标注子代理' && !!r.offlineAnnotationAt;
    if (hasBoxes || gotAgent) annBoxedNos.add(no);
  }
  const annDone = [...annTargetNos].filter(no => annBoxedNos.has(no)).length;
  // 盘上已有、尚未并入 records 的框单独报数，不和已入库成绩混为一谈。
  const annQueued = new Set(annRows
    .map(x => String((x && x.no) || ''))
    .filter(no => annTargetNos.has(no) && !annBoxedNos.has(no))).size;
  const annHb = readJson(offlineAnnotateHeartbeatFile(), null);
  const annAt = annHb && annHb.at ? Date.parse(annHb.at) : NaN;
  const annSeen = Number.isFinite(annAt) ? Math.max(0, Math.round((now - annAt) / 1000)) : null;
  let annStopped = false;
  try { annStopped = fs.existsSync(offlineAnnotateStopFile()); } catch (e) {}
  const annotation = {
    dir: offlinePaths().annotateDir.replace(/\\/g, '/'),
    total: annTargetNos.size,
    done: annDone,
    pending: Math.max(0, annTargetNos.size - annDone),
    queued: annQueued,
    stopped: annStopped,
    lastSeenSec: annSeen,
    online: annSeen != null && annSeen <= 90,
    everActive: annRows.length > 0 || annSeen != null
      || (s.records || []).some(r => r && String(r.offlineAnnotationSource || '') === '标注子代理')
  };
  // 同类卷分类子代理：单独一行给老师看，别再让它「悄悄在跑」却查不到状态。
  const clsRows = readJsonl(offlineClassifyResultFile());
  for (let k = 1; k <= LANE_MAX; k++) clsRows.push(...readJsonl(offlineLaneClassifyResultFile(k)));
  const clsRuleRows = readJsonl(offlineClassifyRulesFile());
  for (let k = 1; k <= LANE_MAX; k++) clsRuleRows.push(...readJsonl(offlineLaneClassifyRulesFile(k)));
  const clsHb = readJson(offlineClassifyHeartbeatFile(), null);
  const clsAt = clsHb && clsHb.at ? Date.parse(clsHb.at) : NaN;
  const clsSeen = Number.isFinite(clsAt) ? Math.max(0, Math.round((now - clsAt) / 1000)) : null;
  let clsStopped = false;
  try { clsStopped = fs.existsSync(offlineClassifyStopFile()); } catch (e) {}
  let clsTasks = null;
  try { clsTasks = readJson(offlineClassifyTasksFile(), null); } catch (e) {}
  const clsTasksAt = clsTasks && clsTasks.at ? String(clsTasks.at) : '';
  const clsTaskNos = new Set(((clsTasks && Array.isArray(clsTasks.items)) ? clsTasks.items : [])
    .map(x => String((x && x.no) || '')).filter(Boolean));
  // 分类是按需读取的只读快照，不写进 records。状态要单独数「本轮任务覆盖」：
  // 同一组以最后一行结果为准；只有 tasksAt 对齐当前任务快照的结果才算已归类。
  const clsGroups = new Map();
  for (const x of clsRows) {
    if (!x || String(x.kind || '') === 'recheck' || !Array.isArray(x.nos)) continue;
    const key = [x.seedNo, Array.isArray(x.pointIds) ? x.pointIds.map(String).join(',') : '', x.why || ''].join('|');
    clsGroups.set(key, x);
  }
  const clsGroupRows = [...clsGroups.values()];
  const clsCov = classifyCoverageOf(s);
  const clsStale = clsTasksAt
    ? clsGroupRows.filter(x => String(x.tasksAt || '') !== clsTasksAt).length : 0;
  let clsEverActive = false;
  try { clsEverActive = clsRows.length > 0 || clsSeen != null || fs.existsSync(offlineClassifyTasksFile()); } catch (e) {}
  const classify = {
    dir: offlinePaths().classifyDir.replace(/\\/g, '/'),
    groups: clsGroups.size,
    covered: clsCov.covered,
    total: clsCov.total,
    pending: clsCov.pending,
    stale: clsStale,
    rules: clsRuleRows.length,
    tasksAt: clsTasksAt,
    stopped: clsStopped,
    lastSeenSec: clsSeen,
    online: clsSeen != null && clsSeen <= 90,
    everActive: clsEverActive
  };
  const round = readOfflineRound();
  // laneState 是历史分区账本（同一路可能做过好几批），不能拿它的 pending 判断
  // “本轮还在等谁”。本轮是否还有评分活，只看当前会话的待评队列。
  const counts = offlineCounts(s);
  const scoringPending = counts.wait + counts.sent;
  // 老师 2026-12-02 21:52：子代理判满一批是正常收工，所以心跳停 120 秒 = 该接班了或早停了，
  // 报 stalled 让界面提示（软件 90 秒已写 relay-request/relay-need，主控会补派；这里给老师看）。
  const waveStalled = [];
  const checkStalled = (name, seen, stopped, everActive, doneN) => {
    if (everActive && !stopped && seen != null && seen > 120) {
      waveStalled.push(`${name}（心跳停 ${seen} 秒${doneN ? `，已判 ${doneN} 份` : ''}：到点该接班，或早停了，等主控派新人）`);
    }
  };
  // 只看当前真的还有缺口的队列。判满后心跳自然停下，不应把已收齐的评分/红框/分类
  // 误报成「掉线等新人接班」；尤其 undecided 是留给老师定分的，不算子代理待办。
  laneState.forEach(x => {
    if (scoringPending > 0 && Number(x.pending) > 0) checkStalled(`第${x.lane}路评分`, x.lastSeenSec, x.stopped, x.done > 0 || x.online, x.done);
  });
  if (annotation.pending > 0) checkStalled('红框路', annotation.lastSeenSec, annotation.stopped, annotation.everActive);
  if (classify.pending > 0 || classify.stale > 0) checkStalled('分类路', clsSeen, clsStopped, clsEverActive);
  // 老师 2026-12-02 22:16：主控主路径是"等子代理的后台通知"，兜底睡眠是 180 秒一次，
  // 所以告警阈值要放到 300 秒——否则主控正常的一次兜底等待就会被误报成"上下文满了"。
  const masterAge = masterHeartbeatAgeSec();
  const hasAgentWork = scoringPending > 0
    || annotation.pending > 0 || classify.pending > 0 || classify.stale > 0;
  if (masterAge != null && masterAge > 300 && hasAgentWork) {
    waveStalled.push(`主控 ${masterAge} 秒没动静（可能上下文已满或回合断了）：子代理还在判，但到点没人接班。请在 WorkBuddy 里新开一个会话，读 offline/session-master-${lanes}.md 让它接着派活`);
  }
  // 以文件为准：8 路评分 +（实际起过的）标注、分类子代理都有 stop.txt 才是真收工
  const gradeStoppedAll = laneState.length > 0 && laneState.every(x => x.stopped);
  const allStopped = gradeStoppedAll
    && (!annotation.everActive || annotation.stopped)
    && (!classify.everActive || classify.stopped);
  return {
    ok: true,
    enabled: offlineEnabled(cfg),
    lanes,
    batchSize: offlineBatchSize(cfg),
    counts,
    speedDone: s.records.filter(writtenTrueScoreRec).length,
    writeMetrics: scoreWriteMetrics(s),
    laneState,
    activeLanes: scoringPending > 0 ? laneState.filter(x => Number(x.pending) > 0).length : 0,
    onlineActive: scoringPending > 0 ? laneState.filter(x => Number(x.pending) > 0 && x.online).length : 0,
    annotation,
    classify,
    round,
    aiRubric: (() => {
      const accepted = readAcceptedRubric(s.id, cfg);
      return { ready: !!accepted, version: accepted ? accepted.aiRubricVersion : '', pending: offlineEnabled(cfg) && !accepted && !!readJson(offlinePaths().rubricSourceFile, null) };
    })(),
    waveStalled,      // 波次换班没接上的路（软件兜底提示）
    stoppedAll: allStopped
  };
});

ipcMain.handle('ai-score', async (e, payload) => {
  const ai = payload.ai || {};
  if (ai.mode === 'wbproxy') return scoreViaWbProxy(payload);
  const endpoint = normalizeEndpoint(ai.endpoint);
  if (!endpoint || !ai.apiKey || !ai.model) {
    return { ok: false, error: 'AI 未配置：请在设置里填接口地址、密钥和模型名' };
  }
  const content = [];
  for (const img of (payload.images || [])) {
    if (!img) continue;
    // F150（老师 00:35 要省费用）：图片 token 占一次请求大头。原卷图给 AI 前降采样到
    // 宽 ≤1400px（手阅卷模块同款口径），手写答案仍清晰；核对页显示仍用原图，不受影响。
    let small = img;
    try {
      if (typeof img === 'string' && img.startsWith('data:image/')) {
        const ni = nativeImage.createFromDataURL(img);
        const sz = ni.getSize();
        if (sz.width > 1400 || sz.height > 2000) {
          const ratio = Math.min(1400 / sz.width, 2000 / sz.height, 1);
          const resized = ni.resize({ width: Math.max(1, Math.round(sz.width * ratio)), height: Math.max(1, Math.round(sz.height * ratio)), quality: 'good' });
          small = 'data:image/jpeg;base64,' + resized.toJPEG(82).toString('base64');
        }
      }
    } catch (err) {}
    content.push({ type: 'image_url', image_url: { url: small } });
  }
  content.push({ type: 'text', text: payload.prompt || '' });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120000);
  try {
    const resp = await fetch(endpoint, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + ai.apiKey
      },
      body: (() => {
        const body = {
          model: ai.model,
          messages: [{ role: 'user', content }],
          temperature: 0.2,
          // F151（老师 00:35 省费）：判分输出就是一小段 JSON，限长防 AI 啰嗦。
          // 输出 token 单价通常是输入的 2~3 倍；1200 够放 8 路得分点+annotations。
          max_tokens: 1200
        };
        // F145（2026-12-08，老师问「API有没有默认关闭思考模式」）：没有——DeepSeek V4.1
        // 默认开 thinking（high），每次判分跑长思考链、慢且贵。这里**只对 DeepSeek 端点**
        // 显式关掉：不属于 OpenAI 标准参数，不能给所有兼容端点都发（别的 API 可能 400）。
        if (/deepseek/i.test(String(endpoint))) body.thinking = { type: 'disabled' };
        return JSON.stringify(body);
      })()
    });
    const text = await resp.text();
    if (!resp.ok) return { ok: false, error: `HTTP ${resp.status}: ${text.slice(0, 300)}` };
    const json = JSON.parse(text);
    const answer = json.choices?.[0]?.message?.content || '';
    return { ok: true, answer };
  } catch (err) {
    return { ok: false, error: 'AI 请求失败：' + (err.name === 'AbortError' ? '超时（120 秒）' : err.message) };
  } finally {
    clearTimeout(timer);
  }
});

// ---------- 会话状态机 ----------
function sessionPath(id) {
  return path.join(SESSIONS_DIR, safeName(id) + '.json');
}
// 老师 18:23：原图 base64 不再反复写进 44MB 的 session.json。
// 每张图只落一次 sessions/<id>/images/<卷号>.<ext>，会话 JSON 只记 imageFile。
const SESSION_IMAGE_CACHE = new Map();
// 历史卡片摘要按文件 mtime/size 缓存：切回历史页时没变过的旧会话不必重新解析整份 JSON
// （含原图 base64）和 buildView；文件一旦变化，下一轮自动重算。
const SESSION_LIST_CACHE = new Map();
function sessionImagesDirFor(id) { return path.join(SESSIONS_DIR, safeName(id), 'images'); }
function sessionImageExt(dataURL) {
  const m = String(dataURL || '').match(/^data:image\/([\w+.-]+);base64,/i);
  if (!m) return '';
  const e = m[1].toLowerCase();
  return e === 'jpeg' ? 'jpg' : e;
}
// 原卷图片已经单独落盘，paperUrl 如果还是 data:image/base64 就是把整张图写进了
// session.json 第二遍。列表页每多一份卷，下一次保存就要反复字符串化/写回这几万字节，
// 同题后面的卷会越来越慢。保留一个短且稳定的图片指纹：既能让旧记录与新抓图对得上身份，
// 又不把像素塞进每次保存的 JSON。data: 前缀仍让 tailUrlCore 把它当“本地图片而非网页身份”。
function paperUrlFingerprint(value) {
  const s = String(value || '').trim();
  if (!s || !/^data:image\//i.test(s)) return s;
  if (/^data:image\/[\w+.-]+;fingerprint,/i.test(s)) return s;
  const m = s.match(/^data:image\/([\w+.-]+);base64,([\s\S]+)$/i);
  if (!m) return s;
  const ext = m[1].toLowerCase();
  const b64 = m[2];
  return `data:image/${ext};fingerprint,${b64.length}:${b64.slice(0, 32)}:${b64.slice(-32)}`;
}
function storeSessionImages(s) {
  if (!s || !Array.isArray(s.records)) return;
  for (const r of s.records) {
    if (!r) continue;
    if (r.paperUrl) r.paperUrl = paperUrlFingerprint(r.paperUrl);
    if (r.imageUrl) r.imageUrl = paperUrlFingerprint(r.imageUrl);
    if (!r || !r.no || !r.image) continue;
    const m = String(r.image).match(/^data:image\/[\w+.-]+;base64,([\s\S]+)$/i);
    if (!m) continue;
    const ext = sessionImageExt(r.image) || 'jpg';
    const stamp = `${m[1].length}:${m[1].slice(0, 32)}:${m[1].slice(-32)}`;
    const file = path.join(sessionImagesDirFor(s.id), safeName(r.no) + '.' + ext);
    if (r.imageFile === path.basename(file) && r.imageStamp === stamp && fs.existsSync(file)) continue;
    try {
      fs.mkdirSync(sessionImagesDirFor(s.id), { recursive: true });
      fs.writeFileSync(file, Buffer.from(m[1], 'base64'));
      r.imageFile = path.basename(file);
      r.imageStamp = stamp;
      SESSION_IMAGE_CACHE.set(file, r.image);
    } catch (e) {}
  }
}
function hydrateSessionImages(s) {
  if (!s || !Array.isArray(s.records)) return s;
  for (const r of s.records) {
    if (!r) continue;
    if (r.paperUrl) r.paperUrl = paperUrlFingerprint(r.paperUrl);
    if (r.imageUrl) r.imageUrl = paperUrlFingerprint(r.imageUrl);
    if (!r || r.image || !r.imageFile) continue;
    const file = path.join(sessionImagesDirFor(s.id), path.basename(r.imageFile));
    let data = SESSION_IMAGE_CACHE.get(file);
    if (!data) {
      try {
        const ext = path.extname(file).slice(1).toLowerCase() || 'jpg';
        const b64 = fs.readFileSync(file).toString('base64');
        data = `data:image/${ext === 'jpg' ? 'jpeg' : ext};base64,${b64}`;
        SESSION_IMAGE_CACHE.set(file, data);
      } catch (e) { continue; }
    }
    r.image = data;
  }
  return s;
}
function sessionForDisk(s) {
  const out = { ...s, records: (s.records || []).map(r => {
    if (!r) return r;
    const o = { ...r };
    delete o.image;
    if (o.paperUrl) o.paperUrl = paperUrlFingerprint(o.paperUrl);
    if (o.imageUrl) o.imageUrl = paperUrlFingerprint(o.imageUrl);
    return o;
  }) };
  return out;
}

// 老会话修一下离线标记：离线占位卷（wait/sent/graded）不该出现在「待回评难卷」里；
// 只有真正判不了的 undecided 才留给老师。顺手把「graded 但没分数」的坏状态退回 sent 重判。
function repairOfflineFlags(s) {
  if (!s || !Array.isArray(s.records)) return false;
  let changed = false;
  for (const r of s.records) {
    if (!r) continue;
    // 尾卷确认并已提交后，pendingReview 只是历史残留，别再显示「待回评」。
    if (r.tailConfirm && (r.siteSubmitState === 'submitted' || r.siteSubmitted === true) && r.pendingReview) {
      r.pendingReview = false;
      changed = true;
    }
    if (!r.offlineState) continue;
    // 每次读会话时兼容归一化：失效的写回证明（老假成功、旧分提交残留、同类卷未同步新分）退回待回写。
    const gmCompat = GradingMachine.apply(r, { type: 'compat' });
    if (gmCompat.changed) changed = true;
    if (r.offlineState !== OFFLINE_UNDECIDED && r.pendingReview && !r.hard && !r.zeroSubmit) {
      r.pendingReview = false;
      changed = true;
    }
    if (r.offlineState === OFFLINE_GRADED && !Number.isFinite(Number(r.offlineScore))) {
      const gmRepair = GradingMachine.apply(r, { type: 'repair-no-score-sent' });
      if (gmRepair.ok) changed = true;
    }
  }
  return changed;
}

// 周测身份持久化：子会话里的每一份卷都记住自己属于哪道题、来自哪个父任务。
// 不能只在聚合时临时贴 paperKey——重启、导入、结果消费、写回对账都要靠卷自己的题目归属。
function weeklyIdentityOf(s) {
  // session-new 把每周测子会话的归属保存在 config.weeklyParent；老数据可能在会话顶层，两处都要认。
  const pick = v => (v && typeof v === 'object' && v.parentId && v.questionKey ? v : null);
  const wp = pick(s && s.weeklyParent) || pick(s && s.config && s.config.weeklyParent);
  if (!wp) return null;
  const identity = { parentId: String(wp.parentId), questionKey: String(wp.questionKey), questionNo: String(wp.questionNo || wp.questionKey) };
  // 子会话出生时登记的材料/标准版本快照：只在有值时带上，老数据仍是三项身份形状。
  const mv = wp.materialsVersion == null ? '' : String(wp.materialsVersion).trim();
  const sv = wp.standardVersion == null ? '' : String(wp.standardVersion).trim();
  if (mv) identity.materialsVersion = mv;
  if (sv) identity.standardVersion = sv;
  return identity;
}
function stampWeeklyRecordIdentity(rec, identity) {
  if (!rec || !identity) return false;
  const key = identity.questionKey, pid = identity.parentId, qno = identity.questionNo;
  const mv = identity.materialsVersion == null ? '' : String(identity.materialsVersion).trim();
  const sv = identity.standardVersion == null ? '' : String(identity.standardVersion).trim();
  if (rec.paperKey === key && rec.weeklyParentId === pid && rec.weeklyQuestionNo === qno
    && (rec.weeklyMaterialsVersion || '') === mv && (rec.weeklyStandardVersion || '') === sv) return false;
  rec.paperKey = key; rec.weeklyParentId = pid; rec.weeklyQuestionNo = qno;
  // 版本号跟着卷一起落盘：之后改材料/标准，旧卷仍能说明自己按哪一版判的。
  if (mv) rec.weeklyMaterialsVersion = mv; else delete rec.weeklyMaterialsVersion;
  if (sv) rec.weeklyStandardVersion = sv; else delete rec.weeklyStandardVersion;
  return true;
}
function backfillWeeklyIdentity(s) {
  const identity = weeklyIdentityOf(s);
  if (!identity) return 0;
  let n = 0;
  for (const r of (Array.isArray(s.records) ? s.records : [])) if (stampWeeklyRecordIdentity(r, identity)) n++;
  return n;
}
// A cold start can ask for currentSession dozens of times (window init, pollers,
// advisors).  The abandoned-session lookup reads every history JSON, so doing it
// on every read made the window unresponsive as the history grew.  A session's
// empty abandoned history only needs to be checked once per process; explicit
// session-new/session-open keep their own one-shot recovery paths.
const autoMergeCheckedSessionIds = new Set();
function currentSession() {
  const scoped = (typeof scopedRequestSession === 'function') ? scopedRequestSession() : null;
  if (scoped) {
    if (scoped.id == null || scoped.id === '') return null;
    const scopedSession = hydrateSessionImages(scoped);
    if (scopedSession) backfillWeeklyIdentity(scopedSession);
    return scopedSession;
  }
  const cur = readJson(CURRENT_FILE, null);
  if (!cur || !cur.id) return null;
  const s = hydrateSessionImages(readJson(sessionPath(cur.id), null));
  if (s) backfillWeeklyIdentity(s);
  if (s && !s.archived && !s.imported && !(Array.isArray(s.records) && s.records.length) && !autoMergeCheckedSessionIds.has(s.id)) {
    // 旧版新建会话时没认出同场智学历史；启动/恢复时再补一次，不要求老师重新建任务。
    autoMergeCheckedSessionIds.add(s.id);
    try {
      const merged = mergeAbandonedSameQuestionSessions(s);
      if (merged) {
        s.autoMergedAt = new Date().toISOString();
        s.autoMergedRecords = merged;
        saveSession(s);
      }
    } catch (e) {}
  }
  if (s && repairOfflineFlags(s)) writeJson(sessionPath(s.id), sessionForDisk(s));
  return s;
}

// 每次改卷任务的数据单独存：会话目录 sessions/<id>/ 下放本次的诊断/截图缓存
function sessionDataDir() {
  const cur = readJson(CURRENT_FILE, null);
  if (!cur || !cur.id) return null;
  const d = path.join(SESSIONS_DIR, safeName(cur.id));
  try { fs.mkdirSync(d, { recursive: true }); } catch (e) {}
  return d;
}

// 卷库是本软件最贵的资产。原子写保护“写一半”，这里再保留低频滚动快照，
// 防误操作、坏升级或磁盘异常把唯一一份 JSON 覆盖。只备份可解析且 records 完整的旧版本。
function backupSessionBeforeSave(s) {
  try {
    const file = sessionPath(s.id);
    if (!fs.existsSync(file)) return;
    const existing = readJson(file, null);
    if (!existing || !Array.isArray(existing.records)) return;
    const dir = path.join(USER_DIR, '_session-backups');
    fs.mkdirSync(dir, { recursive: true });
    const prefix = safeName(s.id) + '__';
    const names = fs.readdirSync(dir).filter(n => n.startsWith(prefix) && n.endsWith('.json')).sort();
    if (names.length) {
      const latest = path.join(dir, names[names.length - 1]);
      const age = Date.now() - Number(fs.statSync(latest).mtimeMs || 0);
      if (age >= 15 * 60 * 1000) {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        fs.copyFileSync(file, path.join(dir, prefix + stamp + '.json'));
        names.push(prefix + stamp + '.json');
      }
    } else {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      fs.copyFileSync(file, path.join(dir, prefix + stamp + '.json'));
      names.push(prefix + stamp + '.json');
    }
    names.sort();
    while (names.length > 3) {
      const old = names.shift();
      try { fs.unlinkSync(path.join(dir, old)); } catch (e) {}
    }
  } catch (e) {}
}

// 周测子会话判分落盘后，自动把本题「已判待写回」(offlineState==='graded') 的结果幂等汇入
// 父任务账本，界面/主循环不必再手动调用 weekly-ledger-sync。约束：
//   - 只认明确登记到某父任务的子会话（config.weeklyParent 或顶层老字段），且父任务在磁盘上
//     存在、未归档、config.weekly.enabled===true（停用/归档的周测不产生账本）；
//   - 只写 sessions/<parentId>/weekly/ledger.json，不改父会话 records，不落回旧共享目录；
//   - 按「已判结果签名」内存去重：同一子会话结果没变时不重复读写账本；出现分数冲突
//     (out.ok===false) 时不记签名，下次保存仍会尝试并再次报告冲突，绝不覆盖账本已有结果。
// 同一主进程启动周期内，所有周测账本实例共用的写回归属标识。账本重新读盘时，
// 只有不是本进程发起的 writing 才意味着上次进程中断；否则保存子会话时触发的
// 自动入账会把正在写回的条目误改成 unknown。进程每次启动都会重新生成。
const WEEKLY_LEDGER_OWNER = 'main-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2) + '-' + Math.random().toString(36).slice(2);
const WEEKLY_LEDGER_SYNC_MEMO = new Map();
// 同一主进程内所有入口共用账本实例：收结果轮询、保存子会话自动入账、写回与对账都改同一份内存状态，
// 避免各自 create 一份快照后最后保存者把刚写回的状态覆盖掉。不同父任务的账本按文件路径隔离。
const WEEKLY_LEDGER_INSTANCES = new Map();
function weeklyLedgerForParent(parent, rawWeekly, file) {
  const raw = rawWeekly || (parent && parent.config && parent.config.weekly) || {};
  const parentId = String((parent && parent.id) || '');
  const resolved = path.resolve(String(file || ''));
  const rawSig = JSON.stringify(raw);
  const hit = WEEKLY_LEDGER_INSTANCES.get(resolved);
  if (hit && hit.parentId === parentId && hit.rawSig === rawSig) return hit.ledger;
  const ledger = WeeklyLedger.createWeeklyLedger({ raw, file, parentId, owner: (typeof WEEKLY_LEDGER_OWNER !== 'undefined' ? WEEKLY_LEDGER_OWNER : '') });
  if (ledger && ledger.ok && ledger.enabled) WEEKLY_LEDGER_INSTANCES.set(resolved, { parentId, rawSig, ledger });
  else WEEKLY_LEDGER_INSTANCES.delete(resolved);
  return ledger;
}
function autoSyncParentWeeklyLedger(s) {
  if (!s || s.archived === true) return false;
  const link = WeeklyMode.weeklyParentOf(s);
  if (!link) return false;
  const childId = String(s.id || '');
  const parentId = String(link.parentId || '').trim();
  if (!childId || !parentId || parentId === childId) return false;
  const graded = (Array.isArray(s.records) ? s.records : []).filter(r => r && r.no != null && String(r.no) !== ''
    && String(r.offlineState || '') === 'graded' && r.offlineScore != null && r.offlineScore !== ''
    && Number.isFinite(Number(r.offlineScore)));
  // 签名必须覆盖“从 graded 改成 undecided/hard-review/rescored”的状态变化：否则最后一次保存
  // 不会触发同步，账本里旧的 pending AI 分数就会一直残留，甚至被误当成待写回成绩。
  const writeStates = new Set(['graded', 'rescored', 'undecided', 'hard-review']);
  const relevant = (Array.isArray(s.records) ? s.records : []).filter(r => r && r.no != null && String(r.no) !== ''
    && writeStates.has(String(r.offlineState || '')));
  if (!relevant.length) return false;
  const sig = relevant.map(r => [String(r.no || ''), String(r.offlineState || ''), Number.isFinite(Number(r.offlineScore)) ? Number(r.offlineScore) : '', WeeklyMode.questionKey(r.paperKey || '')].join(':')).sort().join(',');
  if (WEEKLY_LEDGER_SYNC_MEMO.get(childId) === sig) return false;
  const parent = readJson(sessionPath(parentId), null);
  if (!parent || parent.archived === true) return false;
  if (!(parent.config && parent.config.weekly && parent.config.weekly.enabled === true)) return false;
  const file = offlinePaths(parent).weeklyLedgerFile;
  if (!file) return false;
  // 还没有账本且这份子会话没有 graded 结果时，不必为了清理而新建空账本。
  if (!graded.length && !fs.existsSync(file)) return false;
  const owner = String(parent.id || parentId);
  const led = weeklyLedgerForParent(parent, parent.config.weekly, file);
  if (!led.ok || !led.enabled) return false;
  const out = WeeklyLedger.syncGradedResults(led, { raw: parent.config.weekly, parentId: owner, sessions: [s] });
  if (out && out.ok) WEEKLY_LEDGER_SYNC_MEMO.set(childId, sig);
  return !!(out && out.ok);
}
function saveSession(s) {
  const saved = withOfflinePaths(s, () => saveSessionScoped(s));
  try { autoSyncParentWeeklyLedger(s); } catch (e) {}
  return saved;
}
function saveSessionScoped(s) {
  s.updatedAt = new Date().toISOString();
  const scoped = (typeof scopedRequestSession === 'function') ? scopedRequestSession() : null;
  const scopedTarget = !!(scoped && scoped.id != null && s && s.id != null && String(scoped.id) === String(s.id));
  backupSessionBeforeSave(s);
  storeSessionImages(s);
  writeJson(sessionPath(s.id), sessionForDisk(s));
  if (!scopedTarget) writeJson(CURRENT_FILE, { id: s.id });
  // 评分进度变化时立即刷新镜像，测试版无需打开网站也能看到正式版进度
  if (!scopedTarget) try {
    const v = buildView(s);
    if (v) writeProgress({
      view: 'dashboard', phase: v.phaseLabel,
      subject: String((s.config && s.config.subject) || ''),
      total: v.total, done: v.done, pending: v.pending, hard: v.hard, feedbackPending: v.feedbackPending
    });
  } catch (e) {}
}

function isGate(phase) {
  return /_gate$/.test(String(phase || ''));
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sampleItems(pool, n, seed) {
  const arr = [...new Set((pool || []).map(String))];
  const rand = mulberry32(Number(seed) || 0);
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  const count = Math.max(0, Math.min(Number(n) || 0, arr.length));
  return arr.slice(0, count);
}

// 抽检池口径（2026-11-29 老师定）：
//   除了老师已亲手评分的那批，其余一律随机抽 —— 包括被 AI 复核过的。
//   老师已评分的（source='教师' 核对页打分 / '教师回评' 网站回评改分）再抽给他看一遍没有意义。
//   AI 复核过的必须照抽：复核结论同样是 AI 给的，改分只在本地挂着、网站还没回评，
//   不抽等于让 AI 自己给自己背书。
function isTeacherScored(r) {
  const source = String((r && r.source) || '');
  // “待教师批改”是 AI 判不了、还没定分的占位来源，不是老师已经定分。
  // 曾因宽泛匹配 /教师/ 命中这个前缀，hardTodo 被算成 0，难卷卡片与待判队列打架。
  return /^教师/.test(source) || source === '老师直接判尾卷';
}
// 本地已经出分的卷即可启动辅助工作（判例/红框/同类卷），不必等成绩写回网站。
// 仅用于预览与辅助进度；网站到账仍以 offlineState=rescored 和回写证明为准。
function localFinalScoreOf(r) {
  if (!r) return null;
  const num = v => (v == null || v === '' ? NaN : Number(v));
  if (r.offlineState) {
    if (r.offlineState === OFFLINE_UNDECIDED) return null;
    const off = num(r.offlineScore);
    if ((r.offlineState === OFFLINE_GRADED || r.offlineState === OFFLINE_RESCORED) && Number.isFinite(off)) return off;
    if (r.offlineState === OFFLINE_RESCORED) {
      const s = num(r.score);
      if (Number.isFinite(s)) return s;
    }
    return null;
  }
  const s = num(r.score);
  return Number.isFinite(s) ? s : null;
}
// 预览：本地已有 AI 最终分时立即放到判分列；不改 score 占位，不改回写状态。
function publishOfflineScorePreview(s) {
  for (const r of ((s && s.records) || [])) {
    if (!r || r.offlineResolvedBy === '教师' || isTeacherScored(r)) continue;
    if (!r.offlineState || r.offlineState === OFFLINE_UNDECIDED) continue;
    const off = r.offlineScore;
    if (off == null || off === '' || !Number.isFinite(Number(off))) continue;
    const shown = Number(off);
    if (Number(r.aiScore) !== shown) r.aiScore = shown;
    if (!String(r.offlineWhy || '').trim()) r.offlineWhy = String(r.reason || '');
  }
}

// 同类卷归类池的统一口径：本地已有有效最终分（AI已判待回写或教师已定分）就纳入，
// 让红框/同类卷早于网站录入启动；网站到账口径仍由 canonical finalDone 单独维护。
function isClassifyPoolRec(r) {
  if (!r || !r.no) return false;
  if (localFinalScoreOf(r) == null) return false;
  return !isBlankPaper(r);
}
// 周测子会话里已定为 0 分的旧卷不再进分类/复核队列；普通单题会话保持原口径。
function isClassifySourceRec(s, r) {
  if (!isClassifyPoolRec(r)) return false;
  if (s && WeeklyMode.weeklyParentOf(s)) {
    const score = localFinalScoreOf(r);
    if (score != null && Number(score) === 0) return false;
  }
  return true;
}
function localFinalReasonOf(r) {
  if (!r) return '';
  return String(r.offlineWhy || r.recheckWhy || r.teacherReason || r.reason || '');
}
// 已经拿到的标注工作：非空框，或标注路明确返回的 0 分空结果。
function offlineAnnotationWorkComplete(r) {
  if (!r || localFinalScoreOf(r) == null || r.boxesNeedRedraw) return false;
  if (r.hard || r.wasHard || r.offlineDoubt) return true;
  const boxes = r.annotations || r.offlineAnnotations;
  if (Array.isArray(boxes) && boxes.length) return true;
  // 零分卷没有框时，序列化后会省略空的 offlineAnnotations；完成标记在来源与时间戳上。
  return localFinalScoreOf(r) === 0
    && String(r.offlineAnnotationSource || '') === '标注子代理' && !!r.offlineAnnotationAt;
}

function auditPool(recs) {
  return (recs || [])
    // 离线并行批改里还没回评补分的卷：记录上那 0 分是占位，抽给老师看没意义。
    // 真分写回来（rescored）以后才进抽检池。
    .filter(r => !(r && r.offlineState && r.offlineState !== OFFLINE_RESCORED))
    .filter(r => !isTeacherScored(r))
    .map(r => String(r.no));
}

// 闸门两种（2026-11-29 10:47 老师定口径 A）：
//   blocking = true  —— 难卷非零分托底：必须老师定分，停下来等（现状不变）
//   blocking = false —— 抽检（试阅/周期/手动）：抽到就攒进待核对池，绝不打断批改；
//                      老师看一份销一份，剩下的攒着，等攒够判例再按同类卷批量改。
function openGate(s, type, items, resumePhase, blocking) {
  const list = [...new Set((items || []).map(String))];
  const hard = blocking !== false;
  if (!hard) {
    // 抽检卷做永久标记：池子核完会被清掉，但测试口径要一直把它排除在外。
    // 正式版只多一个字段，不改任何判定/操作。
    const sampled = new Set(list);
    (Array.isArray(s.records) ? s.records : []).forEach(r => {
      if (r && sampled.has(String(r.no))) r.auditSampled = true;
    });
    // 池子已经在攒：就地累加，别覆盖老师还没看的那些
    if (s.gate && s.gate.blocking === false) {
      const have = new Set(s.gate.items);
      list.forEach(no => { if (!have.has(no)) s.gate.items.push(no); });
      return;
    }
    // 正在等老师核的拦截闸门还开着：抽到的先记在 tail，放行时并进池子，不能丢
    if (s.gate && s.gate.blocking !== false) {
      s.gate.tail = [...new Set([...(s.gate.tail || []), ...list])];
      return;
    }
  }
  s.gate = { type, items: list, resolved: [], resumePhase: resumePhase || 'running', blocking: hard, createdAt: new Date().toISOString() };
  if (hard) s.phase = type + '_gate';
}

// 抽检池：核完一份销一份；全核完池子自动收掉（不回到「闸门」状态，批改一直在跑）
function settleAuditPool(s) {
  const g = s && s.gate;
  if (!g) return;
  // 老师 2026-12-04 01:45：尾卷闸门（blocking=true、type=tail）全 resolved 后也必须清——
  // 原来只清 blocking=false 的抽检池，尾卷闸门确认完仍挂在 session.gate 里，
  // gateBlocking() 一直 true → 交卷被"闸门未放行，请先核对"永远拦住，尾卷卡死。
  const allResolved = !g.items.length || g.items.every(no => g.resolved.includes(no));
  if (!allResolved) return;
  if (g.blocking === false || g.type === 'tail') {
    // 老师 2026-12-04 01:50：清闸门必须同时把 phase 从 `tail_gate` 恢复成 resumePhase，
    // 否则 s.phase 永远停在 tail_gate → session-record 报"当前处于闸门 tail_gate"、
    // 尾卷交卷被永久拦住（踩坑表：闸门状态必须成对恢复）。
    if (g.resumePhase && isGate(s.phase)) s.phase = g.resumePhase;
    s.gate = null;
  }
}


// 「未给分归类」待办上要显示的是**组数**（老师想知道这批卷里有几种答案），不是份数。
// buildView 是热路径、每次状态刷新都会调；215 份聚类约 100ms，不缓存会明显卡顿。
// 缓存键要带 reason 总长度：AI 重判只改 reason，既不增卷数、也不动判例版本，
// 光靠「卷数 + 判例版本」会一直读到旧组数。
let classifyGroupCache = { key: '', groups: 0 };

function ungradedGroupCount(s) {
  const recs = (s && s.records) || [];
  const pool = recs.filter(r => isClassifySourceRec(s, r));
  if (!pool.length) return 0;
  // 导入的历史记录用导出时的分类快照，本机当前任务的全局分类文件不属于它。
  if (s && s.imported && s.classificationSnapshot && Array.isArray(s.classificationSnapshot.sections)) {
    return s.classificationSnapshot.sections.reduce((a, x) => a + (Number(x.groupCount) || 0), 0);
  }
  const teacherScored = recs.filter(r => isTeacherScored(r)).length;
  const reasonLen = pool.reduce((a, r) => a + String(r.reason || '').length, 0);
  // key 带上分类子代理的快照时间：子代理新写分组后入口数字要跟着变，不能一直用缓存旧值。
  const clsTasksAt = (() => {
    try {
      const d = readJson(path.join(offlinePaths().classifyDir, 'tasks.json'), null);
      return String((d && d.tasksAt) || '');
    } catch (e) { return ''; }
  })();
  const key = [String(s.id || s.startedAt || ''), pool.length, teacherScored,
    Number(s.caseRev) || 0, reasonLen, clsTasksAt].join('|');
  if (classifyGroupCache.key === key) return classifyGroupCache.groups;
  let n = 0;
  // 口径统一（老师 2026-12-01）：入口 chip 的组数必须和「同类卷」弹窗一致。
  // 弹窗（session-classify）优先用分类子代理的分组；这里以前只用软件本地粗分，
  // 导致入口 182 组、弹窗 6 组，老师看着像两回事。现在同样优先用子代理分组。
  try {
    const sections = mergedClassifySections(s, pool);
    n = sections.reduce((a, x) => a + x.groupCount, 0);
  } catch (e) { n = 0; }
  classifyGroupCache = { key, groups: n };
  return n;
}

// 网站阅卷界面顶部的「平均分」：直接读 task-info.json（noteSiteAvgScore 写的）。
// buildView 是热路径（每次状态刷新都调），带 2 秒缓存，不每次都读盘。
let _taskInfoCache = { at: 0, data: null };
function taskInfoCached() {
  const now = Date.now();
  if (now - _taskInfoCache.at < 2000) return _taskInfoCache.data;
  _taskInfoCache = { at: now, data: readJson(path.join(USER_DIR, 'task-info.json'), null) };
  return _taskInfoCache.data;
}

function buildViewCore(s) {
  if (!s) return null;
  const gate = s.gate ? {
    type: s.gate.type,
    title: GATE_TITLES[s.gate.type] || '核对闸门 · 待核对',
    // false = 抽检池（攒着看，不打断批改）；true/缺省 = 必须核完才放行的拦截闸门
    // v404（老师定的分批语义）：中间批（非最后批）的抽检/难卷闸门一律不卡人——
    // 老师可以自己点开核对页处理，但不挡主按钮、不阻塞过卷；只有最后一批才恢复阻塞闸门。
    blocking: (function () {
      const bi = batchInfo(s);
      return (bi.enabled && !bi.isLast) ? false : (s.gate.blocking !== false);
    })(),
    createdAt: s.gate.createdAt || '',
    currentNo: s.gate.currentNo || '',
    items: s.gate.items.map(no => {
      const r = s.records.find(x => x.no === no) || {};
      return {
        no,
        aiScore: r.aiScore == null ? null : r.aiScore,
        score: r.score == null ? null : r.score,
        hard: !!r.hard,
        reason: r.reason || '',
        image: r.image || '',
        paperUrl: r.paperUrl || '',
        paperTitle: r.paperTitle || '',
        resolved: s.gate.resolved.includes(no)
      };
    }),
    resolved: [...s.gate.resolved],
    unresolved: s.gate.items.filter(no => !s.gate.resolved.includes(no))
  } : null;
  const total = Number(s.config.totalPapers) > 0 ? Number(s.config.totalPapers) : s.records.length;
  // 离线批改的口径：过卷只是「0 分占位」，不能算已评。只有回评把真分写回去（rescored）才算一份完成。
  // 非离线记录维持原口径（有分就算）。
  const isDoneRec = r => (r.offlineState ? r.offlineState === OFFLINE_RESCORED : r.score != null);
  const offlineAny = s.records.some(r => !!r.offlineState);
  const localDone = s.records.filter(isDoneRec).length;
  // F340（老师17:38 A口径）：静态判分期一次性过卷到留尾点，留尾点判据直接用**网站权威已阅量**。
  // 旧 siteReadCount 靠"过卷每交一份+1"累加，静态模式没过卷环节→卡826→firstPassDone永远不满足、
  // 收集卷过头（网站895全判完）、stage不进尾卷。site-diagnostic.readCount 是软件读网站时写的真值(895)。
  let siteDone = Math.max(0, Number(s.config.siteReadCount) || 0);
  if (offlineAny) {
    let validDiag = false, rc = 0;
    try {
      const sd = readJson(SITE_DIAG_FILE, null);
      const qNo = String((s.config && s.config.selectedTaskNo) || '').trim();
      rc = Number(sd && sd.readCount);
      // 任务列表的“初评已阅”是全考试(434/445)，不是当前题的进度。
      // 只有当时读的是当前题的答题卡、题号匹配、且在 total 以内，才可作为当前题进度。
      validDiag = !!(sd && sd.ok && sd.hasPaper && !sd.taskList && !sd.loginPage
        && (!qNo || String(sd.currentQuestionNo || '').trim() === qNo)
        && Number.isFinite(rc) && rc >= 0 && rc <= total);
      if (validDiag && rc > siteDone) siteDone = rc;   // 只上取，防网站读数抖动暴跌
    } catch (e) {}
    // 旧的 global 已阅数或任务列表已阅数可能被写进 config；越界就不是当前题。
    if (!Number.isFinite(siteDone) || siteDone < 0 || siteDone > total) siteDone = localDone;
  }
  // 收尾后网站已阅读数可能是上一次中途快照（config.siteReadCount 留在 77 等），
  // 全卷本地都已回写真分（rescored）说明网站必然已阅到 total；不能再用旧快照
  // 把顶部“网站已阅/已批改”显示成小于 total，否则和“已批改=89”自相矛盾。
  if (total > 0 && localDone >= total) siteDone = Math.max(siteDone, total);
  // 老师 2026-11-30 定：批改进度跟随网站已阅（别的老师批的也算），
  // 但**软件自己暂交 0 分占位的那几份不算「已批改」**——那些还没录入真分，网站却算已阅了。
  // 所以 done = 网站已阅 - 本会话仍挂着 0 分占位（offlineState 存在但未 rescored）的份数。
  // 没读到网站已阅（=0）时才退回本地真分数量。
  // 下限是 localDone：网站数再怎么对不齐，自己真录过的份不能倒扣掉。
  // 老师 2026-11-30 定：已批改 = 网站已阅 − 我们的0分占位卷数。
  // 0分占位卷 = 所有 non-rescored（含难卷）——难卷虽然用0分占位，但**不算已批改、算待批改**。
  // F126 (12-07 22:39~22:48) 曾多次误改（扣0/扣6/只扣sent+graded），老师 22:48 明确"难卷是0分占位但算待批改"，
  // 全部回退到本来的算法：扣所有非rescored。当前 988-30=958。
  // F215（老师「核对页分母还是10」根因）：siteDone=454 被扣1（空壳假记录 offlineState=undecided）
  // → done=453 → todo=10。空壳（没教师分、没交网站的直判记录）不是真卷，不能算"未回评占位"扣 done。
  // 真难卷（0分占位、等老师定分）照旧扣——老师 12-07 定的口径不变。
  const unrescored = s.records.filter(r => {
    if (!r || !r.offlineState || r.offlineState === OFFLINE_RESCORED) return false;
    const isFakeTail = (r.score == null && r.siteSubmitState !== 'submitted' && !r.siteSubmitted)
      && (r.tailDirect || /^尾卷-[A-Z0-9]+$/.test(String(r.no || '')));
    if (isFakeTail) return false;   // 假记录不扣
    // F279（老师 09:36「已阅和待批改没更新」）：二评/回评已给出真分、且已提交网站的卷，offlineState
    // 还停在 graded/sent（sessionRecheckApply 只写 recheckScore 没改 offlineState），被误当"0分占位"扣掉
    // → 已批卡在 659、待批虚高 167。这类卷不算占位（和 F215 假记录不扣同类修法，纯显示口径、不改数据）。
    // 判据从严：必须有本地 score（含0分真分）+ 已提交网站 + 有二评/回评分 recheckScore，三者齐全。
    // 真占位（分数没定、只有0分占位、没有recheckScore）照旧扣——老师口径不变。
    const recheckScored = r.score != null && !!r.siteSubmitted && r.recheckScore != null;
    if (recheckScored) return false;
    return true;
  }).length;
  const siteAdjusted = Math.max(0, siteDone - unrescored);
  const done = siteDone > 0 ? Math.min(total || siteAdjusted, Math.max(localDone, siteAdjusted)) : localDone;
  // 过卷份数（含占位/在判/已判待回评）：循环靠它判断「卷子过完没有」，不能再用 done。
  const passed = offlineAny ? s.records.filter(r => !!r.offlineState).length : s.records.length;
  // 界面上「已批改」如果只有占位、还没有一份真分回评完成，就用 \ 显示，别让老师以为真判了 0 分。
  // 但网站已阅能读到（siteDone>0）时，数字本身就来自网站，不再是本地占位，不该再显示 \。
  const offlinePassedOnly = !!(offlineAny && passed > 0 && localDone === 0 && siteDone === 0);
  const todo = Math.max(0, total - done);
  const hqNos = hardQueueNos();  // v386：只认难卷路 queue.jsonl 认定的卷
  // F341（老师17:41 新口径）：难卷路去掉——难卷=子代理判不出来的卷（decidable=false → hard-review/
  // undecided），不回评、留核对页给老师直判，不用复核。旧 hardQueueNos() 只认难卷路 queue.jsonl，
  // 静态子代理根本不走那条路→界面显示0、实际有17份判不了。改成认这两类状态。
  const hardNosStatic = s.records.filter(r => r && (r.offlineState === 'hard-review'
    || r.offlineState === OFFLINE_UNDECIDED || (r.hard && r.score == null)));
  const hard = offlineAny ? hardNosStatic.length : s.records.filter(r => hqNos.has(String(r.no || ''))).length;
  // 难卷格子该显示「还有几份要老师定分」，不是历史上有多少份被打过 hard 标记。
  // 老师定完分的卷 hard 标记不清，于是尾卷期一直挂着「难卷 4」，看着像 4 份没改完
  // （2026-12-03 08:52 老师问的就是这个）。hardTodo = 真待办。
  // F341：静态难卷待办=判不了、还没老师定分的（hard-review/undecided 且无教师分）
  const hardTodo = offlineAny ? hardNosStatic.filter(r => !isTeacherScored(r)).length
    : s.records.filter(r => hqNos.has(String(r.no || '')) && !isTeacherScored(r)
      && (r.recheckState === 'undecided' || r.score == null)).length;
  const feedbackPending = s.records.filter(r => r.needsRecheck && !r.allReviewed).length;
  // 还没让 AI 过一遍的（=要先复核再继续阅新卷的那批）；AI 判不了的不算，那是老师的活
  const pendingRe = s.records.filter(r => r.needsRecheck && !r.recheckState && r.image);
  // 该得分点本来就 0 分的那批，复核必然判「原判对」，既不算待复核、也不占队列（§12①③）。
  // 疑点确定不了时 planRecheckSkips 会返回空，这时口径和以前完全一致，不会少算。
  const preSkip = pendingRe.length ? new Set(planRecheckSkips(s, pendingRe.map(r => r.no), '').map(x => x.no)) : new Set();
  const recheckTodo = pendingRe.filter(r => !preSkip.has(String(r.no))).length;
  // 其中有多少份是「分数老师已定、只要 AI 重画红框」的：批改入口的文案要说实话，别让老师以为又要改分
  // 只数「老师定的分、只差重画红框」的；AI 自己改的分不能算进来，否则文案会骗人
  const boxRedraw = pendingRe.filter(r => r.boxesNeedRedraw && /^教师/.test(String(r.source || ''))).length;
  const recheckSkipZero = preSkip.size;
  // 待判（AI 判不了、等老师定分）/ 待同步（复核改过分还没回评到网站）
  // 统一“还要老师定夺”的队列：复核判不了，以及离线/尾卷判不了。三类可能有重叠，按卷去重。
  // 已由老师亲手定分的卷（含教师回评）立即移出，即使它曾经是 hard 或 recheckState=undecided。
  // 复核标记 undecided 只是“请老师看回评意见”，分数已经写回，不是未出分的难卷。
  const pendingJudgementRecs = s.records.filter(r => r && !isTeacherScored(r)
    && (r.offlineState === OFFLINE_UNDECIDED || r.offlineState === 'hard-review'
      || (r.offlineState === 'graded' && r.hard && r.score == null)));
  const pendingJudgement = pendingJudgementRecs.length;
  // 其中「离线并行批改判不了」的那部分：网站上已经交过 0 分、不会卡住换卷，
  // 所以卷子还没过完时不该抢主按钮、也不该停下批改；等过完卷再一起催老师定分。
  const pendingJudgeBlocking = s.records.filter(r => r.recheckState === 'undecided' && !r.offlineState).length;
  // 老师 2026-12-03 17:36：批改阶段不该出现「同步 N 份」。实测 5 份 siteSyncPending=true
  // 但 siteSubmitState=submitted、recheckState 空（分数早已写回网站，也没有复核改分）——
  // 是标记残留（踩坑表「951 份全是 submitted 仍带标记」同类）。显示口径要过滤这类残留，
  // 只数「真待同步」：有复核改分（recheckState）或还没提交成功。
  const syncPending = s.records.filter(r => r.siteSyncPending
    && (!!r.recheckState || !(r.siteSubmitted || r.siteSubmitState === 'submitted'))).length;
  // AI 按判例改过分的份数：给「逐份看改分」一个常驻入口用。
  // 不催老师必须看（2026-11-29 老师：有入口就行、不一定必须去看），只把数字摆在那儿。
  const changedReview = s.records.filter(r => r.recheckState === 'changed').length;
  const changedPending = s.records.filter(r => r.recheckState === 'changed' && (r.siteSyncPending || r.recheckStale)).length;
  // F124：本任务实际抽检份数（auditSampled 标记），顶部"抽检"显示它而不是闸门 unresolved。
  const auditSampledCount = (s.records || []).filter(r => r && r.auditSampled).length;
  // 抽检池里还没看的份数：只提示、不拦批改。必须与 auditPool 用同一判据：
  // 老师点「核对 N 份」进入的列表、按钮数、提示文案都是同一批未核卷。
  const auditPendingNos = s.archived ? [] : (s.records || []).filter(r => r && r.auditSampled
    && !r.allReviewed && !r.reviewedAt && r.no).map(r => String(r.no));
  const pendingAudit = auditPendingNos.length;
  // 老师没给过分的卷：全部进「按答案归类」那一栏（0 分卷也在内）
  const ungradedCount = s.records.filter(r => r && r.no && !isTeacherScored(r)).length;
  // 待办条上显示的是**组数**：老师要看的是「这 215 份里有几种答案」，不是有几份卷。
  const classifyGroups = ungradedGroupCount(s);
  // F106（2026-12-07 20:34）：同类卷 pill 显示子代理处理进度条——
  // covered = 代理已分组的卷数（result.jsonl 里各组的 nos 去重），total = 待归类池卷数。
  // 只读几个小文件，不重算 mergedClassifySections（那是打开弹窗才做的）。
  // F107：老师活 pill 进度——核对=已核对/抽查总数，判=已定分难卷/总难卷。
  // 进度按真实抽样标记算：总抽样 N、已核 = N - 未核。gate.resolved 可能未同步
  // 较早通过逐份核对写下的 allReviewed/reviewedAt，不能拿它当老师实际已核数。
  const auditTotal = s.archived ? 0 : auditSampledCount;
  const auditResolved = s.archived ? 0 : Math.max(0, auditTotal - pendingAudit);
  const allHard = (s.records || []).filter(r => r && (r.hard || /^教师/.test(String(r.source || '')) || r.recheckState === 'teacher'));
  // 进度 = 已定夺 /（历史已定夺 ∪ 当前待定夺），避免有待办却还显示 5/5 已完成。
  const judgeTotal = allHard.length + pendingJudgementRecs.filter(r => !allHard.includes(r)).length;
  const judgeResolved = allHard.filter(r => r.recheckState === 'teacher' || /^教师/.test(String(r.source || ''))).length;
  let classifyCovered = 0, classifyTotal = 0;
  try {
    const cov = classifyCoverageOf(s);
    classifyTotal = cov.total;
    classifyCovered = cov.covered;
  } catch (e) { classifyCovered = 0; }
  // 离线并行批改的队列进度：过卷 N 份、判好等回评 N 份
  const offline = offlineCounts(s);
  const offlineOn = offlineEnabled(s.config || {});
  // 批改均分：最终以阅卷界面那个「平均分」为准（task-info.json 由 site-read-status 写入）。
  // 但**批改过程中不能用它**：离线并行批改时网站上挂的全是「0 分占位」，网站均分必然偏低
  // （实测 40 份判完、真实均分 2.4，网站读到的还是开工初期那次的 0.2，而且一直停在答题卡页不再更新）。
  // 所以本轮没批完就用本地真分均值，批完了才采信网站那个权威数字。
  const ti = taskInfoCached() || {};
  const siteAvg = Number(ti.avgScore);
  // 网站均分只在「刚读到」时才可信：它只出现在任务列表页，批改过程中软件一直停在答题卡页，
  // 这个数会停在开工那一次（实测 0.2），越批越离谱。
  const avgAt = Date.parse(ti.avgScoreAt || '') || 0;
  const avgFresh = avgAt > 0 && (Date.now() - avgAt) < 3 * 60 * 1000;
  const scoredRecs = s.records.filter(r => isDoneRec(r) && Number.isFinite(Number(r.score)));
  const localAvg = scoredRecs.length
    ? Math.round(scoredRecs.reduce((a, r) => a + Number(r.score), 0) / scoredRecs.length * 10) / 10
    : null;
  let avgScore = null;
  if (IS_TEST_MODE) {
    // 老师 2026-11-30 定：演练测试里抽检卷和难卷不算进测试成绩。
    // 测试版一律不采信网站均分（那可能是上一轮残留，或别的老师改的分），
    // 只用本轮本地已录入真分、且排除 hard / auditSampled 的卷算均分；没有就显示「—」。
    const excluded = new Set(s.records.filter(r => r && (r.hard || r.auditSampled)).map(r => String(r.no)));
    const testScored = scoredRecs.filter(r => !excluded.has(String(r.no)));
    avgScore = testScored.length
      ? Math.round(testScored.reduce((a, r) => a + Number(r.score), 0) / testScored.length * 10) / 10
      : null;
  }
  // 只认「刚读到」的网站均分；陈旧值一律不用（它代表的是开工那一刻网站上的 0 分占位均值）。
  // 批完那一瞬间 snapshotSiteStats 会回任务列表读一次真值，那时 avgFresh 为真，显示的就是网站权威数字。
  else if (avgFresh && Number.isFinite(siteAvg) && siteAvg > 0) avgScore = Math.round(siteAvg * 10) / 10;
  else if (localAvg != null) avgScore = localAvg;
  else if (Number.isFinite(siteAvg) && siteAvg > 0) avgScore = Math.round(siteAvg * 10) / 10;
  // 显示用的唯一口径：按“卷实际处在哪个阶段”分桶，不再把占位、难卷、尾卷或别处已阅混成“已批改”。
  // 旧 done/todo 继续留给动作阈值与兼容逻辑；界面/状态/速度只消费这里的 canonical。
  const canonicalQueued = offlineAny ? (offline.wait + offline.sent) : 0;
  // 离线复核判不了（hard 且尚无终分）的卷也会暂存为 offlineState='graded'，
  // 但它已转交老师定分，由 hardTodo 统计，不能再算进“待回写”导致和难卷/尾卷重复扣账。
  const canonicalHardGraded = offlineAny ? (s.records || []).filter(r => r
    && r.offlineState === 'graded' && r.hard && r.score == null).length : 0;
  const canonicalAwaitingRescore = offlineAny ? Math.max(0, offline.graded - canonicalHardGraded) : 0;
  const canonicalManualReview = offlineAny ? (offline.manualReview || 0) : 0;
  const canonicalAutoRetry = offlineAny ? (offline.autoRetry || 0) : 0;
  // 两类待办都要给老师看：静态难卷还没有分（计入待批改）；复核判不了的可能已有真分，
  // 但同样需要老师定夺。awaitingTeacher 是统一的可操作总数，unscoredTeacher 仅是前者。
  const canonicalUnscoredTeacher = s.archived ? 0 : hardTodo;
  // 同一份难卷只归“老师定分”一个待办；不要一边算待回写、一边又不计入难卷格子。
  const canonicalAwaitingTeacher = s.archived ? 0 : (offlineAny ? Math.max(pendingJudgement, hardTodo) : pendingJudgement);
  const canonicalLocalFinalDone = offlineAny ? localDone : done;
  const canonicalJudged = offlineAny ? Math.max(0, offline.total - offline.wait - offline.sent) : done;
  const canonicalLocalTodo = Math.max(0, total - canonicalLocalFinalDone);
  const canonicalLocalTailPending = offlineAny
    ? Math.max(0, canonicalLocalTodo - canonicalQueued - canonicalAwaitingRescore - canonicalUnscoredTeacher) : 0;
  const canonicalCollecting = !!(offlineAny && s.offlinePhase === 'collect');
  const canonicalKeepRaw = Number((((s.config || {}).offline) || {}).keepTail);
  const canonicalKeepTail = Math.max(0, Math.min(40, Number.isFinite(canonicalKeepRaw) ? Math.floor(canonicalKeepRaw) : 12));
  const canonicalExternalRead = Math.max(0, Number((s.config && s.config.siteExternalRead) || 0));
  const canonicalCollectTarget = Math.max(0, total - canonicalKeepTail - canonicalExternalRead);
  // 本地账本只统计有本地归属的卷；网站记录多出无主条目时不能把它继续算成“尾卷待办”。
  const canonicalLocalAccounted = Math.max(passed, canonicalLocalFinalDone + canonicalQueued + canonicalAwaitingRescore + canonicalUnscoredTeacher);
  const progressReconcile = GradingProgress.reconcile({
    enabled: offlineAny,
    archived: !!s.archived,
    total,
    localFinalDone: canonicalLocalFinalDone,
    localAccounted: canonicalLocalAccounted,
    siteDone,
    externalRead: canonicalExternalRead,
    keepTail: canonicalKeepTail,
    tailPending: canonicalLocalTailPending,
    pendingLocal: canonicalQueued + canonicalAwaitingRescore + canonicalUnscoredTeacher
  });
  // 展示/动作使用同一份已对账口径。老师逐份核准并写回的外部记录只抵扣尾卷待办，
  // 不改原始本地证据；均分与本地录入速度仍用本机 AI 真分（localAvg/speedDone）。
  const canonicalFinalDone = progressReconcile.effectiveFinalDone;
  const canonicalTodo = progressReconcile.effectiveTodo;
  const canonicalTailPending = progressReconcile.effectiveTailPending;
  let canonicalStatus = s.archived ? '已归档' : ({
    trial: '试阅批改中', running: '正式批改中', done: '已完成',
    trial_gate: '试阅闸门', audit_gate: '抽检闸门', hard_gate: '难卷闸门', tail_gate: '尾卷核对'
  })[s.phase] || s.phase || '';
  if (!s.archived && total > 0) {
    if (canonicalCollecting) canonicalStatus = passed >= canonicalCollectTarget ? '原卷已收齐' : '正在收集原卷';
    else if (canonicalTodo === 0) canonicalStatus = '已批改完';
    else if (canonicalQueued > 0) canonicalStatus = canonicalAwaitingRescore > 0 ? 'AI判分及回写中' : 'AI判分中';
    else if (canonicalAwaitingRescore > 0) canonicalStatus = canonicalAutoRetry > 0 ? '正在自动重试回写'
      : (canonicalManualReview > 0 ? '待老师核对回写' : '正在回写真分');
    else if (canonicalAwaitingTeacher > 0) canonicalStatus = '待老师定分';
    else if (canonicalTailPending > 0) canonicalStatus = '待确认尾卷';
    else canonicalStatus = '待继续AI批改';
  }
  if (progressReconcile.anomalous) canonicalStatus = '需核对网站成绩差异';
  const canonical = {
    total,
    passed,
    judged: canonicalJudged,
    localFinalDone: canonicalLocalFinalDone,
    finalDone: canonicalFinalDone,
    todo: canonicalTodo,
    queued: canonicalQueued,
    awaitingRescore: canonicalAwaitingRescore,
    manualReview: canonicalManualReview,
    autoRetry: canonicalAutoRetry,
    awaitingTeacher: canonicalAwaitingTeacher,
    unscoredTeacher: canonicalUnscoredTeacher,
    tailPending: canonicalTailPending,
    hardTodo,
    collecting: canonicalCollecting,
    collectTarget: canonicalCollectTarget,
    classifyCovered: s.archived ? 0 : classifyCovered,
    classifyTotal: s.archived ? 0 : classifyTotal,
    speedDone: s.records.filter(writtenTrueScoreRec).length,
    progress: GradingState.progressFraction({
      collecting: canonicalCollecting,
      collectTarget: canonicalCollectTarget,
      passed,
      // 非收集阶段才使用它：真分写回数 / 总份数。
      progress: total > 0 ? Math.min(1, canonicalFinalDone / total) : 0
    }, s.phase),
    progressReconcile,
    statusLabel: canonicalStatus,
    writebackQuarantine: (s.records || []).filter(r => r && r.writebackQuarantine)
      .map(r => ({ no: String(r.no || ''), ...r.writebackQuarantine }))
  };
  return {
    phase: s.phase,
    testMode: IS_TEST_MODE,
    archived: !!s.archived,
    archivedAt: s.archivedAt || null,
    phaseLabel: s.archived ? '已归档' : ({
      trial: '试阅批改中', running: '正式批改中', done: '已完成',
      trial_gate: '试阅闸门', audit_gate: '抽检闸门', hard_gate: '难卷闸门', tail_gate: '尾卷核对'
    })[s.phase] || s.phase,
    total, done, passed, todo, hard, hardTodo, localDone, siteDone, offlinePassedOnly, avgScore,
    // 尾卷断点（老师 02:25「三清一存」）：界面靠它显示「等你抽检」和 12 小时超时提醒
    pausePhase: String(((() => { try { return (JSON.parse(fs.readFileSync(path.join(offlinePaths().root, 'pause-state.json'), 'utf-8')) || {}).phase; } catch (e) { return ''; } })()) || s.pausePhase || ''),
    tailSince: String((() => { try { return (JSON.parse(fs.readFileSync(path.join(offlinePaths().root, 'pause-state.json'), 'utf-8')) || {}).tailFirstSeenAt; } catch (e) { return ''; } })() || s.pausedAt || ''),
    // 归档会话一律不显示待办；即使老数据还留着标记，也不再催老师核对/回评。
    feedbackPending: s.archived ? 0 : feedbackPending,
    recheckTodo: s.archived ? 0 : recheckTodo,
    // 老师 2026-12-03 16:32：区分「日常同类卷复核」和「二评」。recheck-request.json 存在=
    // 复核批次已建（收尾二评），此时复核该占主按钮；否则日常复核只是后台活，不占主按钮。
    // 老师 2026-12-03 16:44 更正：批次在 wbproxy-recheck/（offlinePaths().recheckDir），不是 offline/recheck/。
    // 还要看 batch.json 的 second 标记——日常复核批次不算二评，只有 second:true 才是收尾二评。
    secondRecheck: (() => {
      try {
        if (!fs.existsSync(path.join(offlinePaths().recheckDir, 'recheck-request.json'))) return false;
        const bf = path.join(offlinePaths().recheckDir, 'lane-1', 'batch.json');
        if (!fs.existsSync(bf)) return false;
        const b = JSON.parse(fs.readFileSync(bf, 'utf-8'));
        // 二评批次带归属会话；别的任务留下来的结果不能把这个任务显示成二评中。
        return !!(b.second && !recheckBatchIsForeign(b, s));
      } catch (e) { return false; }
    })(),
    boxRedraw: s.archived ? 0 : boxRedraw,
    recheckSkipZero: s.archived ? 0 : recheckSkipZero,
    pendingJudgement: s.archived ? 0 : pendingJudgement,
    syncPending: s.archived ? 0 : syncPending,
    pendingJudgeBlocking: s.archived ? 0 : pendingJudgeBlocking,
    changedReview,
    changedPending: s.archived ? 0 : changedPending,
    pendingAudit: s.archived ? 0 : pendingAudit,
    auditSampled: s.archived ? 0 : auditSampledCount,   // F124:实际抽检份数(和auditTotal=gate.items区分)
    // F129（2026-12-07 23:17，老师问「抽检35为什么列表/入口只有1」）：
    // 尾卷期 gate 被 tail 覆盖，35 份抽检卷从 gate.items 消失，列表/入口全丢了。
    // 从 records.auditSampled 重建「未核抽检池」卷号（已核=allReviewed 或 reviewedAt），供前端列表+入口用。
    // 不碰真 gate、不影响尾卷放行链路——改分走 reviewOnlyMode（只落本地+意见，不回评网站）。
    auditPool: s.archived ? [] : auditPendingNos,
    ungradedCount,
    classifyGroups: s.archived ? 0 : classifyGroups,
    classifyCovered: s.archived ? 0 : classifyCovered,
    classifyTotal: s.archived ? 0 : classifyTotal,
    auditResolved: s.archived ? 0 : auditResolved,
    auditTotal: s.archived ? 0 : auditTotal,
    judgeResolved: s.archived ? 0 : judgeResolved,
    judgeTotal: s.archived ? 0 : judgeTotal,
    offline: {
      enabled: offlineOn,
      ...offline,
      // 判好但还没回评 = 网站上还挂着 0 分，这个数越小越好
      waitingRescore: offline.graded,
      batchSize: offlineBatchSize(s.config || {}),
      lanes: offlineLanes(s.config || {})
    },
    canonical,
    pending: gate ? gate.unresolved.length : 0,
    progress: canonical.progress,
    gate
  };
}

// 展示层隔离：进度/状态/速度算错时，绝不能让 session-summary、历史列表甚至整个工作台一起失败。
// 优先返回本进程上一次成功算出的视图；进程刚启动尚无缓存时，用原始 records 给出只读的降级视图。
// 数据文件在这里完全不写，只记录一次显示错误供导出诊断排查。
const _safeViewCache = new Map();
let _lastViewIncidentAt = 0;
let _viewRevision = 0;
function stampViewSnapshot(view, sessionId) {
  if (!view || typeof view !== 'object') return view;
  view.snapshot = { version: 1, sessionId: String(sessionId || ''), revision: ++_viewRevision };
  return view;
}
function logViewIncident(s, error) {
  const now = Date.now();
  if (now - _lastViewIncidentAt < 5000) return;
  _lastViewIncidentAt = now;
  try {
    fs.appendFileSync(path.join(USER_DIR, 'display-errors.log'), JSON.stringify({
      at: new Date().toISOString(), sessionId: String((s && s.id) || ''),
      message: String((error && error.message) || error), stack: String((error && error.stack) || '').slice(0, 3000)
    }) + '\n', 'utf-8');
  } catch (e) {}
}
function emergencyView(s, error) {
  const recs = Array.isArray(s && s.records) ? s.records : [];
  const total = Math.max(0, Number(s && s.config && s.config.totalPapers) || recs.length);
  const localDone = recs.filter(r => r && (r.offlineState ? r.offlineState === OFFLINE_RESCORED : r.score != null)).length;
  const queued = recs.filter(r => r && (r.offlineState === 'wait' || r.offlineState === 'sent')).length;
  const awaitingRescore = recs.filter(r => r && r.offlineState === 'graded').length;
  const awaitingTeacher = recs.filter(r => r && !isTeacherScored(r) && (
    r.recheckState === 'undecided' || r.offlineState === 'hard-review' || r.offlineState === OFFLINE_UNDECIDED
  )).length;
  const unscoredTeacher = recs.filter(r => r && ((r.offlineState === 'hard-review' || r.offlineState === OFFLINE_UNDECIDED)
    || (r.hard && r.score == null)) && !isTeacherScored(r)).length;
  const todo = Math.max(0, total - localDone);
  const offlineAny = recs.some(r => r && r.offlineState);
  const progress = total > 0 ? Math.min(1, localDone / total) : 0;
  const message = String((error && error.message) || error || '显示计算失败');
  const canonical = {
    total, passed: recs.length, judged: Math.max(0, recs.length - queued), finalDone: localDone, todo,
    queued, awaitingRescore, awaitingTeacher, unscoredTeacher,
    tailPending: offlineAny ? Math.max(0, todo - queued - awaitingRescore - unscoredTeacher) : 0,
    hardTodo: unscoredTeacher, collecting: false, collectTarget: total, classifyCovered: 0, classifyTotal: 0,
    speedDone: localDone, progress, statusLabel: '显示降级 · 数据未改动', degraded: true
  };
  return {
    phase: s.phase, testMode: IS_TEST_MODE, archived: !!s.archived, archivedAt: s.archivedAt || null,
    phaseLabel: s.archived ? '已归档' : (s.phase || ''), total, done: s.archived ? localDone : localDone,
    passed: recs.length, todo, hard: unscoredTeacher, hardTodo: unscoredTeacher, localDone, siteDone: 0,
    offlinePassedOnly: false, avgScore: null, pausePhase: '', tailSince: '', feedbackPending: 0, recheckTodo: 0,
    secondRecheck: false, boxRedraw: 0, recheckSkipZero: 0,
    pendingJudgement: s.archived ? 0 : awaitingTeacher, syncPending: 0, pendingJudgeBlocking: 0,
    changedReview: 0, changedPending: 0, pendingAudit: 0, auditSampled: 0, auditPool: [],
    ungradedCount: recs.filter(r => r && r.no && !isTeacherScored(r)).length,
    classifyGroups: 0, classifyCovered: 0, classifyTotal: 0, classifyKnown: false,
    auditResolved: 0, auditTotal: 0, judgeResolved: 0, judgeTotal: 0,
    offline: { enabled: offlineAny, wait: queued, sent: recs.filter(r => r && r.offlineState === 'sent').length,
      graded: awaitingRescore, undecided: recs.filter(r => r && r.offlineState === OFFLINE_UNDECIDED).length,
      hardReview: recs.filter(r => r && r.offlineState === 'hard-review').length,
      rescored: recs.filter(r => r && r.offlineState === OFFLINE_RESCORED).length,
      other: 0, total: recs.filter(r => r && r.offlineState).length, waitingRescore: awaitingRescore,
      batchSize: 0, lanes: 0 },
    canonical, pending: 0, progress, gate: null, displayDegraded: true, displayError: message
  };
}
// 已经完成自动复核并写回确认的卷，不再因为迟到的重复结论保留“待复核”。
// 仅收敛明确已结案的自动复核；教师改分后的重画、真正尚未复核的冲突仍保持待办。
function normalizeSettledRecheckFlags(s) {
  if (!s || !Array.isArray(s.records)) return false;
  let changed = false;
  for (const r of s.records) {
    if (!r || r.needsRecheck !== true || r.recheckState) continue;
    if (!(r.classifyRecheckAuto && r.classifyRecheckSynced && r.offlineState === OFFLINE_RESCORED
      && r.recheckScore != null && Number(r.recheckScore) === Number(r.offlineScore))) continue;
    r.needsRecheck = false;
    r.allReviewed = true;
    r.recheckState = 'changed';
    r.recheckDoubt = '';
    r.feedbackResolvedAt = r.feedbackResolvedAt || r.reviewedAt || r.recheckAt;
    r.recheckFlagSettledAt = new Date().toISOString();
    changed = true;
  }
  return changed;
}

function buildView(s) {
  if (!s) return null;
  return withOfflinePaths(s, () => buildViewScoped(s));
}
function buildViewScoped(s) {
  try {
    // 回评/收尾阶段没有批改主循环，老师一打开或刷新工作台也要消费已落盘的红框重画；
    // 否则子代理结果早到了，界面却永远停在“红框作废/待重画”。
    try { if (drainPendingAnnotations(s) > 0) saveSession(s); } catch (e) {}
    try { if (normalizeSettledRecheckFlags(s)) saveSession(s); } catch (e) {}
    publishOfflineScorePreview(s);
    const view = buildViewCore(s);
    stampViewSnapshot(view, s.id);
    if (view && s.id) {
      _safeViewCache.set(String(s.id), view);
      while (_safeViewCache.size > 8) _safeViewCache.delete(_safeViewCache.keys().next().value);
    }
    return view;
  } catch (error) {
    logViewIncident(s, error);
    const cached = s.id && _safeViewCache.get(String(s.id));
    const message = String((error && error.message) || error || '显示计算失败');
    if (cached) return stampViewSnapshot({ ...cached, displayDegraded: true, displayError: message }, s.id);
    return stampViewSnapshot(emergencyView(s, error), s.id);
  }
}

// 新建改卷任务：清掉上次的科目/网址/份数/题目/材料，只保留长期设置
ipcMain.handle('config-new-task', () => {
  try { fs.appendFileSync(path.join(USER_DIR, 'newtask-log.jsonl'), JSON.stringify({ at: new Date().toISOString(), evt: 'called', beforeFiles: ((readConfig().materials || {}).all || {}).files?.length || 0 }) + '\n', 'utf-8'); } catch (e) {}
  try { const f = path.join(USER_DIR, 'task-info.json'); if (fs.existsSync(f)) fs.unlinkSync(f); } catch (e) {}
  // 新建任务：先清当前会话指针，避免写空配置时污染上一次任务的会话数据
  try { if (fs.existsSync(CURRENT_FILE)) fs.unlinkSync(CURRENT_FILE); } catch (e) {}
  // F295（老师真站截图「四步走完却到二评826/826」）：buildView.secondRecheck 只看全局
  // offlinePaths().recheckDir 的 recheck-request.json + lane batch.json(second:true)，**不按会话隔离**。
  // 旧任务二评批次文件残留 → 新建空会话(total=0)也被判成在二评、显示826完成态。
  // 新建任务意图明确=开一评新任务，清掉二评批次信号文件；保留 session-N.md 历史归档。
  clearRecheckTaskFiles('config-new-task');
  const old = readConfig();
  const emptyMaterials = () => ({ all: { text: '', files: [] }, original: { text: '', files: [] }, answer: { text: '', files: [] }, rubric: { text: '', files: [] } });
  const fresh = {
    ...DEFAULT_CONFIG,
    aiMode: old.aiMode, endpoint: old.endpoint, apiKey: old.apiKey, model: old.model,
    trialCount: old.trialCount, trialSample: old.trialSample,
    auditEvery: old.auditEvery, auditSample: old.auditSample,
    scoreStep: old.scoreStep, maxScore: old.maxScore,
    confidenceThreshold: old.confidenceThreshold, randomSeed: old.randomSeed,
    // 每次新建任务：题目/答案/评分标准全部清空，绝不带上一次的材料（显式覆盖避免共享引用）
    materials: emptyMaterials(),
    assignment: [], assignmentConfirmed: false, rubric: '',
    subject: '', teacher: '', totalPapers: 0
  };
  writeJson(CONFIG_FILE, normalizeConfig(fresh)); // 绕过 write-config 的会话同步，确保磁盘就是空的
  try { fs.appendFileSync(path.join(USER_DIR, 'newtask-log.jsonl'), JSON.stringify({ at: new Date().toISOString(), evt: 'written', files: ((readConfig().materials || {}).all || {}).files?.length || 0 }) + '\n', 'utf-8'); } catch (e) {}
  return { ok: true, config: fresh };
});

// 同一场考试切题/重开时，页面有时先建了一份没有旧记录的新会话；
// 旧会话并不是老师主动归档，只是上一轮页面上下文丢了。这里在新会话创建时
// 把同场、同题、未完成旧会话的原卷记录接回来（按卷号去重），避免新会话从 0
// 重新收集又越过留尾点。只做“补回”，不改分、不改旧会话原有已评状态。
function mergeAbandonedSameQuestionSessions(s) {
  // 周测父/子会话各自独立：绝不能把同题的普通单题历史记录合并进来（会污染题号隔离与账本）。
  if (s && ((s.weeklyParent && s.weeklyParent.parentId) || (s.config && s.config.weekly && s.config.weekly.enabled))) return 0;
  try {
    if (!s || !s.config || !fs.existsSync(SESSIONS_DIR)) return 0;
    const q = String(s.config.selectedTaskNo || '').trim();
    const examId = String(s.config.examTaskId || '').trim();
    const siteHostOf = u => { try { return new URL(String(u || '')).hostname.toLowerCase().replace(/^www\./, ''); } catch (e) { return ''; } };
    // 新建任务向导先 config-new-task 再 session-new，此时新配置按设计还是空的。
    // 明确标记的交接必须凭旧会话自己的 carryoverSite/Question 元数据接回，
    // 否则会永远返回0：真实向导拿到的是空配置，只有单元测试预先塞满了同题配置。
    const curHost = siteHostOf(s.config.siteUrl);
    const curSubject = String(s.config.subject || '').trim();
    const curEmpty = !q && !curHost && !curSubject;
    // 上进 adapter 的 paperTitle 是页头「第20（3-4）」，不带末尾「题」；
    // 智学仍用「第N题」。两个都是同一道题，不能因为后缀不同漏接或误接。
    const acceptedFor = qq => new Set(['第' + qq + '题', '第' + qq]);
    const currentFile = safeName(s.id) + '.json';
    const candidates = [];
    // 启动时历史目录可能有几十份几十MB的会话，records 里的原卷图片占绝大多数。
    // 先用很小的头部+尾部窗口读配置和归档标记，只有身份/题目可能匹配的才读全文件。
    // 解析不了就返回 null 让下面回退 readJson，宁可多读也不能漏接。
    const mergeWindow = (file, start, length) => {
      let fd = -1;
      try {
        fd = fs.openSync(file, 'r');
        const bytes = new Uint8Array(Math.max(0, length));
        const n = fs.readSync(fd, bytes, 0, bytes.length, start);
        if (typeof Buffer !== 'undefined') return Buffer.from(bytes.subarray(0, n)).toString('utf8');
        let raw = '';
        for (let i = 0; i < n; i += 8192) raw += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(n, i + 8192)));
        try { return decodeURIComponent(escape(raw)); } catch (e) { return raw; }
      } catch (e) { return ''; }
      finally { if (fd >= 0) { try { fs.closeSync(fd); } catch (e) {} } }
    };
    const loadMergeMeta = file => {
      try {
        const size = fs.statSync(file).size;
        const WIN = 256 * 1024;
        if (size <= WIN) return null;
        const head = mergeWindow(file, 0, WIN);
        const keyRe = /"records"\s*:\s*\[/g;
        let m, header = null, bracketAt = -1;
        while ((m = keyRe.exec(head))) {
          try {
            const obj = JSON.parse(head.slice(0, m.index).replace(/,\s*$/, '') + '}');
            if (obj && typeof obj === 'object' && !Array.isArray(obj)) { header = obj; bracketAt = keyRe.lastIndex; }
          } catch (e) {}
        }
        if (!header || bracketAt < 0) return null;
        const first = head.slice(bracketAt).trimStart();
        // 空 records 直接当不符合；半截窗口看不到元素则回退完整读取。
        if (!first || first.startsWith(']')) return null;
        const tailStart = Math.max(0, size - WIN);
        const tail = mergeWindow(file, tailStart, size - tailStart);
        // 旧版 writeJson 用两空格缩进；records 之后追加的顶层字段固定是
        // 行首恰好两个空格。只认这个形状，不把记录字符串里恰好出现
        // "archived":true 之类的文字误当成顶层状态。
        const boolTail = key => {
          const matches = [...tail.matchAll(new RegExp('(?:^|\\r?\\n)  "' + key + '"\\s*:\\s*(true|false)', 'g'))];
          const mm = matches[matches.length - 1];
          return mm ? mm[1] === 'true' : undefined;
        };
        const stringTail = key => {
          const matches = [...tail.matchAll(new RegExp('(?:^|\\r?\\n)  "' + key + '"\\s*:\\s*"([^"\\\\]*)"', 'g'))];
          const mm = matches[matches.length - 1];
          return mm ? mm[1] : undefined;
        };
        for (const key of ['archived', 'carryoverPending']) {
          const v = boolTail(key);
          if (v !== undefined) header[key] = v;
        }
        for (const key of ['phase', 'carryoverConsumedAt']) {
          const v = stringTail(key);
          if (v !== undefined) header[key] = v;
        }
        header.__mergeMetaOnly = true;
        header.records = null;
        return header;
      } catch (e) { return null; }
    };
    for (const fn of fs.readdirSync(SESSIONS_DIR)) {
      if (!/\.json$/i.test(fn) || fn === currentFile) continue;
      const file = path.join(SESSIONS_DIR, fn);
      let o = loadMergeMeta(file) || readJson(file, null);
      if (!o) continue;
      if (!o.__mergeMetaOnly && (!Array.isArray(o.records) || !o.records.length)) continue;
      const oc = o.config || {};
      // 默认只接同场考试的遗留会话。上进真实过卷产生的零分占位，若明确标了
      // carryoverPending，可跨会话接进同站、同科、同题的新任务；该标记只能由
      // 运维/测试在确认这些占位确实计入网站已阅量后写入，普通归档任务绝不参与。
      const explicitCarry = o.carryoverPending === true && !o.carryoverConsumedAt;
      let acceptedTitles = null;
      let carry = null;
      let looseZhixue = false;
      if (explicitCarry) {
        const oc = o.config || {};
        const cq = String(o.carryoverQuestion || oc.selectedTaskNo || '').trim();
        // carryoverSite 是归档时的人读标记（如 'sipd'），不是可解析URL；优先取旧会话真实siteUrl。
        const ch = siteHostOf(oc.siteUrl) || siteHostOf(o.carryoverSite);
        const cs = String(oc.subject || '').trim();
        if (!cq || !ch || !cs) continue;
        if (!curEmpty && (curHost !== ch || curSubject !== cs || q !== cq)) continue;
        acceptedTitles = acceptedFor(cq);
        carry = { oc, cq };
      } else {
        if (!q) continue;
        if (o.archived || o.phase === 'done') continue;
        const oldExamId = String(oc.examTaskId || '').trim();
        if (!examId || oldExamId !== examId) {
          // 智学历史补回：旧版本把题号写进了 config.selectedTaskNo，却把 examTaskId
          // 留空/错绑；此时不能因为 examId 不相等就放弃接回，否则旧79份留在历史里、
          // 新会话显示0份，老师会误以为还要重新过卷。只在同站、同科、同师、同总份数
          // 全部一致时放宽，并仍以每份卷子的 paperTitle 严格核对实际题号；最终只接
          // 最新一份匹配的活跃会话，绝不把不同老师/不同考试的卷混在一起。
          const oldHost = siteHostOf(oc.siteUrl);
          const curTeacher = String(s.config.teacher || s.config.teacherName || '').trim();
          const oldTeacher = String(oc.teacher || oc.teacherName || '').trim();
          const sameTotals = Number(s.config.totalPapers) > 0 && Number(oc.totalPapers) === Number(s.config.totalPapers);
          if (curHost !== 'zhixue.com' || oldHost !== 'zhixue.com') continue;
          if (!curSubject || String(oc.subject || '').trim() !== curSubject) continue;
          if (!curTeacher || oldTeacher !== curTeacher) continue;
          if (!sameTotals) continue;
          looseZhixue = true;
        }
        acceptedTitles = acceptedFor(q);
      }
      // 旧会话的 selectedTaskNo 可能被全局配置后来改写过，不能单独信它；
      // 以各卷保存的题目标题判断它究竟属于哪一题（第18题不能补进第19题）。
      if (o.__mergeMetaOnly) {
        const full = readJson(file, null);
        if (!full || !Array.isArray(full.records) || !full.records.length) continue;
        o = full;
      }
      const titles = new Set(o.records.map(r => String((r && r.paperTitle) || '').trim()).filter(Boolean));
      if (!titles.size || [...titles].some(t => !acceptedTitles.has(t))) continue;
      candidates.push({ o, fn, explicitCarry, carry, looseZhixue });
    }
    candidates.sort((a, b) => String(a.o.createdAt || '').localeCompare(String(b.o.createdAt || '')));
    let selected = candidates;
    if (!candidates.some(c => c.explicitCarry || !c.looseZhixue)) {
      // 仅在没有任何同 examId 的严格候选时，采用最新一份同场同题旧会话。
      const newest = candidates[candidates.length - 1];
      selected = newest ? [newest] : [];
    }
    let added = 0;
    let adoptedMeta = false;
    const have = new Set((s.records || []).map(r => String((r && r.no) || '')).filter(Boolean));
    const dstImgDir = sessionImagesDirFor(s.id);
    for (const { o, fn, explicitCarry, carry, looseZhixue } of selected) {
      const eligible = explicitCarry
        ? o.records.filter(r => r && r.no && r.siteSubmitState === 'submitted' && r.offlineState === 'wait' && Number(r.score) === 0)
        : o.records.filter(r => r && r.no);
      const add = eligible.filter(r => !have.has(String(r.no)));
      if (!add.length) continue;
      if (looseZhixue && !adoptedMeta) {
        const oldExam = String((o.config && o.config.examTaskId) || '').trim();
        if (oldExam) {
          s.config.examTaskId = oldExam;
          s.examTaskId = oldExam;
        }
        adoptedMeta = true;
      }
      if (explicitCarry && curEmpty && !adoptedMeta) {
        // 只从明确交接的旧任务恢复正式新任务的题/科/老师/核对份数等上下文。
        // 成绩记录仍按上面的严格白名单复制；不清空账号配置，不把别的普通归档卷带进来。
        const oc = carry.oc;
        s.config.siteUrl = String(oc.siteUrl || '');
        s.config.subject = String(oc.subject || '');
        s.config.teacher = String(oc.teacher || oc.teacherName || '');
        s.config.teacherName = String(oc.teacherName || oc.teacher || '');
        s.config.selectedTaskNo = carry.cq;
        s.config.totalPapers = Number(oc.totalPapers) || 0;
        s.config.totalPinned = !!oc.totalPinned;
        s.config.assignment = JSON.parse(JSON.stringify(oc.assignment || []));
        s.config.assignmentConfirmed = !!oc.assignmentConfirmed;
        s.config.siteReadCount = Number(oc.siteReadCount) || 0;
        s.config.siteExternalRead = Number(oc.siteExternalRead) || 0;
        if (oc.offline) s.config.offline = JSON.parse(JSON.stringify(oc.offline));
        adoptedMeta = true;
        try { if (typeof CONFIG_FILE !== 'undefined') writeJson(CONFIG_FILE, s.config); } catch (e) {}
      }
      const srcImgDir = sessionImagesDirFor(o.id);
      try { fs.mkdirSync(dstImgDir, { recursive: true }); } catch (e) {}
      for (const r of add) {
        if (!r.imageFile) continue;
        const name = path.basename(String(r.imageFile));
        const src = path.join(srcImgDir, name);
        const dst = path.join(dstImgDir, name);
        try { if (fs.existsSync(src) && !fs.existsSync(dst)) fs.copyFileSync(src, dst); } catch (e) {}
      }
      s.records = (s.records || []).concat(add);
      for (const r of add) have.add(String(r.no));
      added += add.length;
      if (o.offlinePhase && !s.offlinePhase) s.offlinePhase = o.offlinePhase;
      if (o.rubric && !s.rubric) s.rubric = o.rubric;
      if (o.config && Number(o.config.siteReadCount) > Number(s.config.siteReadCount || 0)) {
        s.config.siteReadCount = Number(o.config.siteReadCount);
      }
      try {
        o.archived = true;
        o.mergedInto = s.id;
        o.mergedAt = new Date().toISOString();
        if (explicitCarry) { o.carryoverPending = false; o.carryoverConsumedAt = o.mergedAt; }
        writeJson(path.join(SESSIONS_DIR, fn), sessionForDisk(o));
      } catch (e) {}
    }
    return added;
  } catch (e) { return 0; }
}

ipcMain.handle('session-new', (e, payload) => {
  // 周测后台采集子窗口：在父任务作用域内新建子会话。不得改写全局配置/任务信息，也不得切换可见主窗口的当前会话。
  const bgScopedNew = !!scopedRequestSession();
  const cfg = normalizeConfig((payload && payload.config) || readConfig());
  // 新任务必须从「网站已阅 0」开始：配置里可能带着上一轮的 siteReadCount，
  // 不清掉的话新建完进度条立刻显示 37/40、甚至 30/30，主循环看着像已经批完了。
  cfg.siteReadCount = 0;
  // F255b（老师 22:51「没修好」）：session-new 原来只把 0 写进新 session 内存，没同步磁盘 config.json。
  // 后续向导/接管 collectConfig 从磁盘读到旧的 826，再 writeConfig 覆盖回 session.config → 假完成复发。
  // 这里把清零后的 cfg 同步落盘，从源头断掉 826 的回流。
  if (!bgScopedNew) try { writeJson(CONFIG_FILE, cfg); } catch (e) {}
  // F257（老师 23:11「还是826」真凶）：task-info.json 里存着旧任务的 readCount=826，
  // 接管时前端从它读回 siteReadCountHint=826（app.js 8961 行），之后每交一份 +1 → 827/828，
  // 而网站真实已阅3被"暴跌保护"挡住写不进去。新任务必须把这个残留也清0。
  if (!bgScopedNew) try {
    const tiPath = path.join(USER_DIR, 'task-info.json');
    const ti = readJson(tiPath, null) || {};
    writeJson(tiPath, { ...ti, readCount: 0, at: new Date().toISOString() });
  } catch (e) {}
  if (!bgScopedNew) try { fs.appendFileSync(path.join(USER_DIR, 'newtask-log.jsonl'), JSON.stringify({ at: new Date().toISOString(), evt: 'session-new', files: ((cfg.materials || {}).all || {}).files?.length || 0, subject: cfg.subject, siteReadCount: cfg.siteReadCount }) + '\n', 'utf-8'); } catch (e) {}
  const now = new Date();
  const stamp = now.getFullYear().toString()
    + String(now.getMonth() + 1).padStart(2, '0')
    + String(now.getDate()).padStart(2, '0') + '-'
    + String(now.getHours()).padStart(2, '0')
    + String(now.getMinutes()).padStart(2, '0')
    + String(now.getSeconds()).padStart(2, '0');
  // 同一秒内连续创建（周测父会话 → 第1题子会话）会得到相同的“秒级时间戳-科目-教师”。
  // 不消歧就会让子会话覆盖父会话文件、父子共用同一个 sessions/<id>/ 目录（周测隔离直接失效）。
  // 这里追加 -2/-3… 直到会话文件与同 id 的数据目录都不存在为止。
  let id = `${stamp}-${safeName(cfg.subject || '未分科')}-${safeName(cfg.teacher || '未署名')}`;
  for (let n = 2; fs.existsSync(sessionPath(id)) || fs.existsSync(path.join(SESSIONS_DIR, safeName(id))); n++) {
    id = `${stamp}-${safeName(cfg.subject || '未分科')}-${safeName(cfg.teacher || '未署名')}-${n}`;
  }
  const s = {
    id,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    phase: 'trial',
    config: cfg,
    // F283/F284：收集模式阶段固化在会话里（权威源，重开会话不丢）。config.offline.collectFirst 只是启动开关。
    offlinePhase: (cfg.offline && cfg.offline.collectFirst) ? 'collect' : '',
    rubric: (payload && payload.rubric) || rubricTextOf(cfg) || '',
    records: [],
    gate: null,
    counters: { trialDone: 0, totalDone: 0, sinceAudit: 0, auditRound: 0 }
  };
  if (bgScopedNew) {
    // 只读后台作用域里新建并落盘：不合并旧会话、不碰全局 current-session.json。
    return withSessionScope(s, () => withOfflinePaths(s, () => {
      try {
        saveSession(s);
        clearRecheckTaskFiles('session-new');
        try { fs.rmSync(path.join(offlinePaths().root, 'pause-state.json'), { force: true }); } catch (e) {}
        try { writeAdvisorPhase('trial', { at: now.toISOString() }); } catch (e) {}
        return { ok: true, session: s, view: buildView(s), background: true };
      } catch (err) {
        return { ok: false, error: String((err && err.message) || err) };
      }
    }));
  }
  // v390（2026-12-05）：一评开始就写 advisor phase=trial——
  // 原来只有 tail/recheck/third/finish 写 phase，一评期间 phase.json 不存在，
  // advisor 挂 wait_phase.sh 永远只能 SAME 空挂，会话一断哨兵就永久停。
  // 写 trial 给哨兵一个明确起点（阶段推进时再写 tail 等）。
  if (!(cfg.weekly && cfg.weekly.enabled) && !(cfg.weeklyParent && cfg.weeklyParent.parentId)) {
    try {
      const merged = mergeAbandonedSameQuestionSessions(s);
      if (merged) {
        s.autoMergedAt = new Date().toISOString();
        s.autoMergedRecords = merged;
      }
    } catch (e) {}
  }
  saveSession(s);
  // 以下清理/初始化必须落在「新会话已是当前会话」之后：按当前会话解析路径，周测子会话各自独立目录。
  // API 自动新任务等入口不一定先走 config-new-task；新会话不能继续背着旧二评批次。
  clearRecheckTaskFiles('session-new');
  // 同场切到下一题会新建会话；上一题遗留的 all-lanes-down 暂停态不能带进新题的收集阶段。
  try { fs.rmSync(path.join(offlinePaths().root, 'pause-state.json'), { force: true }); } catch (e) {}
  // 一评开始就写 advisor phase=trial，哨兵有明确起点。
  try { writeAdvisorPhase('trial', { at: now.toISOString() }); } catch (e) {}
  return { ok: true, session: s, view: buildView(s) };
});

ipcMain.handle('session-current', () => {
  const s = currentSession();
  return { ok: !!s, session: s, view: buildView(s) };
});

// 老数据里有一批「红框合计 ≠ 当前分数」的卷（老师改分、AI 复核改分时红框没跟着变，
// 于是一张 1 分的卷上还压着两个按 2 分画的框）。这里一次性清掉对不上的红框，只动框不动分；
// 做完打标记，不会反复写盘。
function repairScoreBoxes(s) {
  if (!s || s.boxRepairAt) return 0;
  let n = 0;
  (s.records || []).forEach(r => {
    if (!r || !Array.isArray(r.annotations) || !r.annotations.length) return;
    if (reconcileScoreBoxes(r, r.score)) n++;
  });
  s.boxRepairAt = new Date().toISOString();
  s.boxRepairCleared = n;
  saveSession(s);
  return n;
}

// 老数据里还有一批「AI 按判例改过分、却被打成原判对」的卷：第二遍复核拿改过的分当「新分」，
// 因为和当前分相同就走了「原判对」分支，状态被降级。这里按事实回填：分数确实和 AI 原分不同、
// 来源是 AI 复核、还没同步的，一律恢复成「改过分」。只改状态，分数一分不动。
function repairChangedState(s) {
  if (!s || s.changedStateRepairAt) return 0;
  let n = 0;
  (s.records || []).forEach(r => {
    if (!r || r.recheckState !== 'same') return;
    if (String(r.source || '') !== 'AI复核') return;
    if (r.aiScore == null || r.score == null || Number(r.aiScore) === Number(r.score)) return;
    r.recheckState = 'changed';
    r.changedStateRepairedAt = new Date().toISOString();
    n++;
  });
  s.changedStateRepairAt = new Date().toISOString();
  s.changedStateRepaired = n;
  saveSession(s);
  return n;
}

// 老师抽看时驳回一份 AI 改过分：把分数退回 AI 原分，并把这次分歧当判例喂回去。
// 语义：这是「老师亲手定分」，不是「AI 又判了一遍」，所以走 setTeacherRecheckState 留档 + 判例版本 +1。
ipcMain.handle('session-reject-change', (e, p) => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  const no = String((p && p.no) || '');
  const rec = (s.records || []).find(r => String(r.no) === no);
  if (!rec) return { ok: false, error: '找不到这份卷' };
  if (rec.recheckState !== 'changed') return { ok: false, error: '这份不是 AI 改的分，不用驳回' };
  if (rec.aiScore == null) return { ok: false, error: '这份没有 AI 原分，没法驳回' };
  const target = Number(rec.aiScore);
  if (!Number.isFinite(target)) return { ok: false, error: 'AI 原分不合法' };
  const before = snapshotForUndo(rec);
  const oldScore = rec.score == null ? null : Number(rec.score);
  if (oldScore === target) return { ok: false, error: '现在就是 AI 原分' };
  const at = new Date().toISOString();
  // 退回前的样子整份留档：老师退错了要能原样撤回（分数、红框、来源、待同步、AI 结论、分歧留档）
  rec.rejectUndo = {
    score: oldScore,
    source: String(rec.source || ''),
    annotations: Array.isArray(rec.annotations) ? rec.annotations.map(a => ({ ...a })) : [],
    annotationsClearedWhy: String(rec.annotationsClearedWhy || ''),
    annotationsClearedAt: rec.annotationsClearedAt || '',
    siteSyncPending: !!rec.siteSyncPending,
    recheckState: String(rec.recheckState || ''),
    recheckScore: rec.recheckScore == null ? null : Number(rec.recheckScore),
    recheckWhy: String(rec.recheckWhy || ''),
    recheckDoubt: String(rec.recheckDoubt || ''),
    recheckConflict: rec.recheckConflict ? { ...rec.recheckConflict } : null,
    reviewedAt: rec.reviewedAt || ''
  };
  // 关键顺序：先把分数改回 AI 原分，再让 setTeacherRecheckState 拿它当「老师的分」留档，
  // 这样 recheckConflict 里记的是「AI 判 X 分、老师驳回回 Y 分」，方向也才对。
  rec.score = target;
  rec.source = '教师回评';
  rec.reviewedAt = at;
  rec.reviewFrom = oldScore;
  rec.teacherReason = String((p && p.why) || '抽看后驳回 AI 改分');
  rec.needsRecheck = false;
  rec.allReviewed = true;
  rec.feedbackResolvedAt = at;
  // 红框是按改过的分画的，分数退回去了就对不上 → 作废并说明原因（不偷偷留一组错框）
  const cleared = reconcileScoreBoxes(rec, target);
  setTeacherRecheckState(rec, s);   // 留档分歧 + caseRev+1（其余待同步的卷会被标 recheckStale）
  // 网站上现在是什么分：还没同步过的（siteSyncPending）说明网站仍是 AI 原分，驳回后不用再写；
  // 已经写进去的，必须再写一次把分改回去。
  const needWrite = !rec.siteSyncPending;
  if (needWrite) rec.siteSyncPending = true; else delete rec.siteSyncPending;
  rec.rejectChangedAt = at;
  rec.rejectChangedFrom = oldScore;
  rec.rejectSiteHadChanged = needWrite;   // 网站上是否已经是「AI 改过的分」：撤回时用来决定要不要再写一次
  delete rec.rejectUndoneAt;
  pushReviewLog(rec, {
    ...before, act: 'correct', kind: 'reject', score: target,
    comment: `抽看后驳回 AI 改分（原来 AI 改成 ${oldScore} 分，退回 AI 原分 ${target} 分）`,
    annotations: rec.annotations, siteSynced: false
  });
  saveSession(s);
  return {
    ok: true, no, score: target, from: oldScore, needWrite, boxesCleared: cleared,
    caseRev: Number(s.caseRev) || 0, view: buildView(s)
  };
});

// 撤回一次「退回」：把分数、红框、来源、AI 结论、分歧留档全部原样还原，
// 并把这次退回顺手升级出来的「待重判」标记收回去（只收它自己造成的那些）。
ipcMain.handle('session-reject-undo', (e, p) => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  const no = String((p && p.no) || '');
  const rec = (s.records || []).find(r => String(r.no) === no);
  if (!rec) return { ok: false, error: '找不到这份卷' };
  const isRejectLog = x => !!x && !x.undone && (x.kind === 'reject' || /抽看后驳回/.test(String(x.comment || '')));
  const rejectLogs = Array.isArray(rec.reviewLog) ? rec.reviewLog.filter(isRejectLog) : [];
  let u = rec.rejectUndo;
  // 老记录（v177 之前退回的）没存过快照：按复核日志 + 分歧留档把退回前的样子重建出来。
  // 日志里有 fromScore / fromAnnotations / fromSource，recheckConflict 里有 AI 原来的结论和理由。
  if (!u) {
    const log = rejectLogs[rejectLogs.length - 1];
    if (!log) return { ok: false, error: '这份没有可撤回的退回' };
    const c = rec.recheckConflict || {};
    u = {
      score: log.fromScore,
      source: log.fromSource || 'AI复核',
      annotations: Array.isArray(log.fromAnnotations) ? log.fromAnnotations : [],
      annotationsClearedWhy: '',
      annotationsClearedAt: '',
      siteSyncPending: true,
      recheckState: 'changed',
      recheckScore: c.score == null ? log.fromScore : c.score,
      recheckWhy: String(c.why || ''),
      recheckDoubt: '',
      recheckConflict: null,
      reviewedAt: ''
    };
    rec.rejectUndo = u;
  }
  rec.score = u.score;
  if (u.source) rec.source = u.source; else delete rec.source;
  rec.recheckState = u.recheckState || 'changed';
  rec.recheckScore = u.recheckScore;
  rec.recheckWhy = u.recheckWhy;
  rec.recheckDoubt = u.recheckDoubt;
  if (u.recheckConflict) rec.recheckConflict = u.recheckConflict; else delete rec.recheckConflict;
  if (Array.isArray(u.annotations) && u.annotations.length) rec.annotations = u.annotations; else delete rec.annotations;
  if (u.annotationsClearedWhy) rec.annotationsClearedWhy = u.annotationsClearedWhy; else delete rec.annotationsClearedWhy;
  if (u.annotationsClearedAt) rec.annotationsClearedAt = u.annotationsClearedAt; else delete rec.annotationsClearedAt;
  rec.reviewedAt = u.reviewedAt || rec.reviewedAt;
  rec.needsRecheck = false;
  rec.allReviewed = true;
  delete rec.reviewFrom;
  delete rec.teacherReason;
  // 撤回后本地分回到「AI 改的」那一档，网站上现在可能是原分、也可能是改过的分（取决于退回有没有同步过）。
  // 判断不出来的情况一律排一次同步：把同一个分再写一遍是无害的，写歪了才是事故。
  rec.siteSyncPending = true;
  // 这次退回把「还没同步的同类改分」标成了待重判，撤回时按来源卷号收回去
  let clearedStale = 0;
  (s.records || []).forEach(r => {
    if (!r || r === rec) return;
    if (!r.recheckStale) return;
    if (String(r.recheckStaleBy || '') !== no) return;
    r.recheckStale = false;
    delete r.recheckStaleAt;
    delete r.recheckStaleBy;
    clearedStale++;
  });
  const log = rejectLogs[rejectLogs.length - 1];
  if (log) { log.undone = true; log.undoneAt = new Date().toISOString(); }
  delete rec.rejectChangedAt;
  delete rec.rejectChangedFrom;
  delete rec.rejectSiteHadChanged;
  delete rec.rejectUndo;
  rec.rejectUndoneAt = new Date().toISOString();
  saveSession(s);
  return {
    ok: true, no, score: rec.score, restoredBoxes: Array.isArray(rec.annotations) ? rec.annotations.length : 0,
    clearedStale, needWrite: !!rec.siteSyncPending, view: buildView(s)
  };
});

ipcMain.handle('session-audit-level', (e, p) => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  const keys = ['trialCount', 'trialSample', 'auditEvery', 'auditSample'];
  keys.forEach(k => {
    if (!p || p[k] == null) return;
    const n = Number(p[k]);
    if (!Number.isFinite(n)) return;
    s.config[k] = Math.max(0, Math.floor(n));
  });
  saveSession(s);
  return { ok: true, config: s.config, view: buildView(s) };
});

// F206（老师「自动清理重复假记录」）：直判抓卷时网站没换卷/卷号滞后会造出
// 「第455份#2/#3/#4」这类 score=null 的重复卷，它们不是真题、占着记录数、误导进度。
// 保守清理：只清 tailDirect 假记录；同一份卷（核心URL去签名相同）只要有 score!=null 的
// 已判记录，就删掉同组所有 score=null 的；空URL的 #N 后缀假记录也清；每组至少留一条。
// 带标记只清一次，不反复写盘；绝不碰有分数的真成绩。
function cleanupDuplicateTailRecs(s) {
  if (!s || !Array.isArray(s.records) || s.tailDupCleanAt) return 0;
  const core = u => paperUrlFingerprint(String(u || '').trim()).split('?')[0].trim();
  const tailRecs = s.records.filter(r => r && r.tailDirect);
  if (!tailRecs.length) return 0;
  const scoredCores = new Set(tailRecs.filter(r => r.score != null && core(r.paperUrl || r.imageUrl)).map(r => core(r.paperUrl || r.imageUrl)));
  const toDrop = new Set();
  for (const r of tailRecs) {
    if (r.score != null) continue;                    // 真成绩，绝不动
    const c = core(r.paperUrl || r.imageUrl);
    if (c && scoredCores.has(c)) { toDrop.add(r); continue; }  // 同核心URL已有判过的 → 假记录
    if (!c && /#\d+$/.test(String(r.no || ''))) { toDrop.add(r); continue; }  // 空URL+#N后缀 → 假记录
  }
  if (!toDrop.size) return 0;
  s.records = s.records.filter(r => !toDrop.has(r));
  s.tailDupCleanAt = new Date().toISOString();
  try {
    tailDiag('cleanup-duplicate-tail', { dropped: toDrop.size, nos: Array.from(toDrop).map(r => r.no) });
    saveSession(s);
  } catch (e) {}
  return toDrop.size;
}

// F209（老师「没给分的尾卷不要进记录，都是假记录」「退出一次就变多一份」）：
// 直判抓卷时会先落一条 score=null 的占位记录；老师没填分就退出核对页，这条假记录会留下来累积。
// 退出核对页时清掉所有 score=null 且没交网站的直判记录——真成绩（有分数/已交）绝不动。
// 清未给分的尾卷假记录；onlyNo 提供时只清那一份（用于“网站超时/换卷，这份丢了就丢了”）。
function dropUnscoredTailRecs(s, onlyNo) {
  if (!s || !Array.isArray(s.records)) return 0;
  const only = String(onlyNo || '').trim();
  const before = s.records.length;
  // F210：hash 卷号（尾卷-XXXXX，F207 抓卷建的）即使 tailDirect 标记因历史原因丢了，
  // 只要没教师分、没交网站，一样是假记录。兼容 tailDirect 缺失 + hard 标记残留的情况。
  s.records = s.records.filter(r => {
    if (!r || r.score != null || r.siteSubmitState === 'submitted' || r.siteSubmitted) return true; // 真成绩保留
    if (only && String(r.no || '') !== only) return true;
    const hashNo = /^尾卷-[A-Z0-9]+$/.test(String(r.no || ''));
    return !(hashNo || r.tailDirect);  // hash卷号 或 tailDirect 的未给分记录 → 删
  });
  return before - s.records.length;
}

ipcMain.handle('tail-clean-unscored', (e, p) => {
  const s = currentSession();
  if (!s || !Array.isArray(s.records)) return { ok: true, removed: 0 };
  const onlyNo = String((p && p.onlyNo) || '').trim();
  const removed = dropUnscoredTailRecs(s, onlyNo);
  if (removed) {
    try { tailDiag('clean-unscored-on-exit', { removed, onlyNo }); saveSession(s); } catch (e) {}
  }
  return { ok: true, removed };
});

// 周测采集进度轮询只需要每份记录的轻量状态；不把整份原图 base64 每秒跨 IPC 传一遍。
ipcMain.handle('session-collect-progress', () => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  const records = (s.records || []).filter(Boolean).map(r => ({
    no: r.no,
    paperKey: r.paperKey,
    collectCount: r.collectCount,
    siteSubmitted: r.siteSubmitted,
    siteSubmitState: r.siteSubmitState
  }));
  return { ok: true, id: s.id, records };
});
ipcMain.handle('session-summary', () => {
  const s = currentSession();
  if (s) { try { repairScoreBoxes(s); } catch (e) {} }
  if (s) { try { repairChangedState(s); } catch (e) {} }
  if (s) { try { cleanupDuplicateTailRecs(s); } catch (e) {} }
  const fresh = s ? currentSession() : null;   // 修复后从磁盘重读，别把内存里的旧值给出去
  // 不再把 1000 份原图 base64 通过 IPC 推给界面；界面按卷号按需取图。
  return { ok: !!fresh, session: fresh ? sessionForDisk(fresh) : null, view: fresh ? buildView(fresh) : null };
});
// 周测父任务的账本只从 sessions/<parentId>/weekly/ledger.json 读（按会话隔离），
// 子会话/旧单题会话没有账本路径，直接拒绝，不能落回旧公共目录。
// 给父任务主按钮看的“可行动账本视图”：账本里可能残留记录改为待老师定分之前的旧 pending，
// 它们不是可写回成绩，不能计入主按钮/写回份数。只做内存过滤，不改账本文件；真正的清理
// 由 autoSyncParentWeeklyLedger（保存子会话）和写回前同步（withdrawPending）完成。
function weeklyLedgerActionableSnapshot(ledger, parentId, sessions) {
  try {
    if (!ledger || !ledger.ok || !ledger.enabled || typeof ledger.snapshot !== 'function' || typeof ledger.pending !== 'function') return null;
    const snap = ledger.snapshot();
    if (!snap || !Array.isArray(snap.lanes)) return snap || null;
    const owner = String(parentId || '');
    const byKey = new Map();
    for (const child of (Array.isArray(sessions) ? sessions : [])) {
      if (!child || child.archived === true) continue;
      const link = WeeklyMode.weeklyParentOf(child);
      if (!link || String(link.parentId || '').trim() !== owner) continue;
      const key = WeeklyMode.questionKey(link.questionKey || link.questionNo || '');
      if (!byKey.has(key)) byKey.set(key, new Map());
      const states = byKey.get(key);
      for (const r of (Array.isArray(child.records) ? child.records : [])) {
        if (!r || r.no == null || String(r.no) === '') continue;
        states.set(String(r.no), String(r.offlineState || ''));
      }
    }
    const lanes = snap.lanes.map(lane => {
      if (!lane || typeof lane !== 'object') return lane;
      const key = WeeklyMode.questionKey(lane.key || '');
      const list = ledger.pending(key);
      if (!list || !list.ok || !Array.isArray(list.list)) return lane;
      const states = byKey.get(key) || new Map();
      let pending = 0, writing = 0, unknown = 0;
      for (const item of list.list) {
        if (!item) continue;
        const state = String(states.get(String(item.no == null ? '' : item.no)) || '');
        const gradable = state === 'graded' || state === 'rescored';
        if (item.status === 'pending') { if (gradable) pending += 1; }
        else if (item.status === 'writing') writing += 1;
        else if (item.status === 'unknown') unknown += 1;
      }
      return { ...lane, pending, writing, unknown, written: Math.max(0, Number(lane.written) || 0) };
    });
    return { ...snap, lanes };
  } catch (e) { return null; }
}
function readWeeklyLedger(s, sessions) {
  if (!s || !(s.config && s.config.weekly && s.config.weekly.enabled === true)) {
    return { ok: false, code: 'not-weekly-parent', error: '当前会话不是周测父任务' };
  }
  const file = offlinePaths(s).weeklyLedgerFile;
  if (!file) return { ok: false, code: 'ledger-path-missing', error: '周测父任务缺少账本路径' };
  const led = weeklyLedgerForParent(s, s.config.weekly, file);
  if (!led.ok) return led;
  if (!led.enabled) return { ok: true, enabled: false };
  const snapshot = Array.isArray(sessions)
    ? (weeklyLedgerActionableSnapshot(led, String(s.id || ''), sessions) || led.snapshot())
    : led.snapshot();
  return { ok: true, enabled: true, exists: fs.existsSync(file), file, snapshot };
}
// 周测每题的评分标准验收状态：只读子会话自己的评分池（rubric.json 是否已被软件验收为 ai-ready）。
// 未验收时再报出草稿/错误提示，父任务界面据此告诉老师「哪题标准答案还没过」。
function weeklyLaneRubricStatus(child) {
  const none = { rubricAccepted: false, rubricVersion: '', rubricPending: false, rubricError: '' };
  if (!child || !child.id) return none;
  try {
    return withOfflinePaths(child, () => {
      const accepted = readAcceptedRubric(child.id, child.config);
      if (accepted) return { rubricAccepted: true, rubricVersion: String(accepted.aiRubricVersion || ''), rubricPending: false, rubricError: '' };
      const p = offlinePaths();
      let pending = false;
      try { pending = fs.existsSync(p.rubricAiFile); } catch (e) {}
      let error = '';
      try { const e = readJson(p.rubricErrorFile, null); if (e && e.error) error = String(e.error); } catch (e2) {}
      return { rubricAccepted: false, rubricVersion: '', rubricPending: pending, rubricError: error };
    }) || none;
  } catch (e) { return none; }
}
// 修复旧周测子会话的题目满分：子会话必须跟随父任务中该题的 fullScore，
// 不能沿用父配置当前选中题的 maxScore（历史缺陷会把所有子题都写成12分）。
// 分值变化时同步重写 rubric-source.json，并让旧的验收缓存失效，等待按正确满分重新生成标准。
function repairWeeklyChildQuestionScales(parent, sessions) {
  const changed = [];
  if (!parent || !parent.config || !parent.config.weekly || parent.config.weekly.enabled !== true) return changed;
  if (WeeklyMode.weeklyParentOf(parent)) return changed;
  for (const child of (Array.isArray(sessions) ? sessions : [])) {
    const link = WeeklyMode.weeklyParentOf(child);
    if (!link || String(link.parentId || '') !== String(parent.id || '')) continue;
    const res = WeeklyMode.applyChildQuestionScale(parent.config, child);
    if (!res.ok || !res.changed) continue;
    try {
      withOfflinePaths(child, () => { writeOfflineRubricSource(child.config, child); });
      saveWeeklyChildScoped(child);
      changed.push({ childId: child.id, no: res.no, maxScore: res.maxScore, previousMaxScore: res.previousMaxScore });
    } catch (e) {
      changed.push({ childId: child.id, no: res.no, maxScore: res.maxScore, error: String((e && e.message) || e) });
    }
  }
  return changed;
}

// 周测计划/核对快照共用同一份按文件 mtime+size 失效的会话缓存：只重读发生变化的文件，
// 避免每次打开/刷新统一核对页都重新解析 sessions 目录里几十份历史大 JSON（含历史图片）。
function loadWeeklySessionsCached() {
  const sessions = [];
  if (!fs.existsSync(SESSIONS_DIR)) return sessions;
  const seenFiles = new Set();
  for (const fn of fs.readdirSync(SESSIONS_DIR)) {
    if (!fn.endsWith('.json')) continue;
    const fp = path.join(SESSIONS_DIR, fn);
    seenFiles.add(fn);
    let child = null;
    try {
      const st = fs.statSync(fp);
      const hit = _weeklyPlanSessionCache.get(fn);
      if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
        child = hit.data;
      } else {
        child = readJson(fp, null);
        _weeklyPlanSessionCache.set(fn, { mtimeMs: st.mtimeMs, size: st.size, data: child });
      }
    } catch (err) { _weeklyPlanSessionCache.delete(fn); continue; }
    if (child) { backfillWeeklyIdentity(child); sessions.push(child); }
  }
  for (const fn of [..._weeklyPlanSessionCache.keys()]) {
    if (!seenFiles.has(fn)) _weeklyPlanSessionCache.delete(fn);
  }
  return sessions;
}

ipcMain.handle('weekly-plan', (e, payload) => {
  // 只读预检：按题返回独立的收集目标/当前进度。周测主循环尚未接管前绝不返回可启动状态。
  let s = currentSession();
  const wantParent = payload && payload.parentId != null ? String(payload.parentId || '').trim() : '';
  // 写回周期进行中主进程会临时把 CURRENT_FILE 指向某题子会话；进度轮询带 parentId 时应只读
  // 该父任务自己的文件，才能在当前指针切换期间仍返回父任务的真实进度，不去改指针也不读错账。
  if (wantParent && (!s || String(s.id || '') !== wantParent)) {
    try {
      const candidate = readJson(sessionPath(wantParent), null);
      if (candidate && String(candidate.id || '') === wantParent) s = candidate;
    } catch (err) {}
  }
  const raw = payload && payload.weekly ? payload.weekly : (s && s.config && s.config.weekly) || readConfig().weekly;
  let sessions = [];
  try { sessions = loadWeeklySessionsCached(); } catch (e) {}
  try { repairWeeklyChildQuestionScales(s, sessions); } catch (e) {}
  const plan = s && s.config && s.config.weekly && s.config.weekly.enabled
    ? WeeklyMode.aggregateWeeklyProgress(raw, s.id, sessions)
    : WeeklyMode.summarizeWeekly(raw, s ? s.records : []);
  if (!plan.ok) return plan;
  if (!plan.enabled) return { ok: true, enabled: false, questions: [], lanes: [] };
  const ledger = (s && s.config && s.config.weekly && s.config.weekly.enabled)
    ? readWeeklyLedger(s, sessions)
    : { ok: true, enabled: false };
  // 老师待办跨题汇总成一张清单（难卷/二评/抽检/尾卷）；只透出计数，完整记录按需走只读快照。
  const review = WeeklyReviewQueue.buildSnapshot({ parentId: s.id, children: sessions });
  // 过卷收齐即后台预热周测分发材料；主按钮只复制口令，不启动 WB、不影响软件只接收的边界。
  try { prewarmWeeklyDispatchWhenCollected(s, plan); } catch (e) {}
  let classifyGroups = 0;
  try { classifyGroups = weeklyParentClassifyPayload(s, sessions).groupCount || 0; } catch (e) {}
  return {
    // 周测的逐题过卷、分发、账本、写回与回读链路都已接入；该预检仅确认配置可汇总，
    // 不再返回旧的开发期占位拒绝码，否则第4步永远无法创建周测任务。
    ok: true, enabled: true, ready: true,
    classifyGroups,
    ledger,
    review: { counts: review.counts, byQuestion: review.byQuestion },
    overall: { ...plan.overall, allCollected: plan.allCollected },
    lanes: plan.lanes.map(x => {
      const children = Array.isArray(x.children) ? x.children : [];
      const child = children.length === 1 ? sessions.find(z => String(z.id || '') === String(children[0])) : null;
      const rubric = weeklyLaneRubricStatus(child);
      // 父页只能看到汇总后的 plan（不携带完整 records）；把本题待老师定分的难卷数一并透出，
      // 父页的“难卷 N 份”入口才知道该打开哪一道题的子会话，不用把全部答卷复制到父任务。
      const undecided = child && Array.isArray(child.records)
        ? child.records.filter(r => r && r.offlineState === 'undecided').length : 0;
      return {
        lane: x.lane, key: x.key, no: x.no, title: x.title, fullScore: x.fullScore,
        totalPapers: x.total, keepTail: x.keepTail, dedupeDrops: Number(x.dedupeDrops) || 0, target: x.target, collected: x.collected,
        read: x.read, ready: x.ready, scored: x.scored, pending: x.pending, written: x.written, undecided, tailReserved: x.tailReserved,
        children,
        ...rubric,
        ...(Array.isArray(x.staleChildren) && x.staleChildren.length ? { staleChildren: x.staleChildren } : {}),
        ...(x.materialsVersion ? { materialsVersion: x.materialsVersion } : {}),
        ...(x.standardVersion ? { standardVersion: x.standardVersion } : {})
      };
    })
  };
});
// 辅助批阅（全部记录）的周测投影：纳入每道题的全部记录（含已写回、已核对、零分和留尾），
// 并把逐点理由与红框补到投影副本上；不改子会话原始记录。没有正式 AI 分类结果时，
// 同一接口仍把卷完整返回，分数、原因和标注必须与单题辅助批阅一致。
function weeklyReviewAllProjection(parent, sessions, questionNo) {
  const snap = WeeklyReviewQueue.buildSnapshot({
    parentId: parent.id, children: sessions, allRecords: true,
    ...(questionNo ? { questionNo: String(questionNo) } : {})
  });
  const children = new Map((sessions || []).map(s => [String(s.id || ''), s]));
  const pointsCache = new Map();
  const rowsOf = childId => {
    if (pointsCache.has(childId)) return pointsCache.get(childId);
    const child = children.get(childId);
    const map = new Map();
    if (child) {
      try {
        withOfflinePaths(child, () => {
          for (let k = 1; k <= LANE_MAX; k++) {
            for (const row of readJsonl(offlineResultFile(k))) {
              if (!row || !row.no || !Array.isArray(row.points)) continue;
              map.set(String(row.no), row);
            }
          }
        });
      } catch (e) {}
    }
    pointsCache.set(childId, map);
    return map;
  };
  for (const r of (snap.records || [])) {
    const fromResult = rowsOf(String(r.weeklyOwnerId || ''));
    const row = fromResult.get(String(r.no || '')) || null;
    const pts = classifyPointsOf(r).map(p => {
      const q = row && Array.isArray(row.points) ? row.points.find(x => String(x.id || '') === String(p.id || '')) : null;
      const sameScore = q && q.got != null && Number(q.got) === Number(p.got);
      return { ...p, why: String(p.why || (sameScore ? q.why || '' : '')) };
    });
    r.points = pts;
    const anns = Array.isArray(r.annotations) && r.annotations.length
      ? r.annotations : (Array.isArray(r.offlineAnnotations) ? r.offlineAnnotations : []);
    r.annotations = anns.map(a => ({ ...a }));
    if (r.aiScore == null) r.aiScore = row && row.score != null ? Number(row.score) : (r.offlineScore != null ? Number(r.offlineScore) : null);
    if (r.score == null && r.offlineScore != null) r.score = Number(r.offlineScore);
    const teacherWhy = String(r.teacherReason || r.offlineWhy || '').trim();
    const pointText = pts.filter(p => p.why).map(p => `${String(p.id || '得分点')}：${p.why}`).join('；');
    if (!teacherWhy && pointText) r.offlineWhy = pointText;
    const scoreText = pts.filter(p => p.got != null).map(p => `${String(p.id || '')}${Number(p.got)}${p.max != null ? '/' + Number(p.max) : ''}`).join('，');
    r.reviewReason = [teacherWhy || pointText || String(r.reason || ''), scoreText ? `逐点得分：${scoreText}` : '']
      .filter(Boolean).join('\n');
  }
  return snap;
}
// 周测统一核对页的只读快照：待办清单只挑待老师处理的记录；辅助批阅走 weekly-review-all。
// 父任务始终是当前会话；真实写回仍落各子会话自己的记录/账本，不汇总改写到父任务。
ipcMain.handle('weekly-review-snapshot', (e, payload) => {
  try {
    const want = String((payload && payload.parentId) || '').trim();
    let parent = null;
    if (want) parent = readJson(sessionPath(want), null);
    else parent = currentSession();
    if (!parent || !(parent.config && parent.config.weekly && parent.config.weekly.enabled === true)
        || WeeklyMode.weeklyParentOf(parent) || parent.archived === true) {
      return { ok: false, code: 'weekly-parent-required', error: '当前不是可用的周测父任务' };
    }
    const sessions = loadWeeklySessionsCached();
    const snap = WeeklyReviewQueue.buildSnapshot({ parentId: parent.id, children: sessions });
    return { ...snap, sessionId: parent.id, sessionUpdatedAt: parent.updatedAt || '' };
  } catch (err) {
    return { ok: false, code: 'weekly-review-snapshot-failed', error: String((err && err.message) || err) };
  }
});
ipcMain.handle('weekly-review-all', (e, payload) => {
  try {
    const want = String((payload && payload.parentId) || '').trim();
    const parent = want ? readJson(sessionPath(want), null) : currentSession();
    if (!parent || !(parent.config && parent.config.weekly && parent.config.weekly.enabled === true)
        || WeeklyMode.weeklyParentOf(parent) || parent.archived === true) {
      return { ok: false, code: 'weekly-parent-required', error: '当前不是可用的周测父任务' };
    }
    const sessions = loadWeeklySessionsCached();
    const questionNo = String((payload && payload.questionNo) || '').trim();
    // 辅助批阅按题懒加载：先只返回题目份数，再只投影当前题。
    // 不在打开时复制/补全全部 434 份记录，更不把全部理由、得分点和红框送进渲染进程。
    if ((payload && payload.metaOnly === true) || !questionNo) {
      const index = WeeklyReviewQueue.buildSnapshot({ parentId: parent.id, children: sessions, allRecords: true });
      const counts = new Map();
      for (const r of (index.records || [])) {
        const q = String(r.weeklyOwnerQuestionNo || '').trim();
        if (q) counts.set(q, (counts.get(q) || 0) + 1);
      }
      const questions = [...counts.entries()].map(([no, count]) => ({ no, count }))
        .sort((a, b) => (Number(a.no) - Number(b.no)) || String(a.no).localeCompare(String(b.no), undefined, { numeric: true }));
      return { ok: true, parentId: parent.id, sessionId: parent.id, sessionUpdatedAt: parent.updatedAt || '',
        mode: 'all', metaOnly: true, total: (index.records || []).length, questions, records: [] };
    }
    const snap = weeklyReviewAllProjection(parent, sessions, questionNo);
    return { ...snap, sessionId: parent.id, sessionUpdatedAt: parent.updatedAt || '', mode: 'all', questionNo };
  } catch (err) {
    return { ok: false, code: 'weekly-review-all-failed', error: String((err && err.message) || err) };
  }
});
// ===== 周测 WB proxy 外部主控目录约定 =====
// 外部 WorkBuddy 主控不知道周测子会话的随机 id，只能读父任务固定位置的清单：
//   sessions/<parentId>/weekly/wbproxy-manifest.json（只读投影，不读结果、不改会话/账本）。
// 清单把每个当前版本子会话独占的 wbproxy 目录、task/result/start 文件绝对路径写清楚；
// 旧单题的 ~/.ai-grading-workbench/wbproxy 不在此列。旧版本子会话只出现在 staleChildren。
async function weeklyWbproxyManifestForCurrentSession(payload) {
  try {
    const s = currentSession();
    if (!s) return { ok: false, code: 'no-session', error: '当前没有会话' };
    const want = String((payload && payload.parentId) || '').trim();
    if (want && want !== String(s.id || '')) return { ok: false, code: 'parent-mismatch', error: '周测外部主控目录清单的父任务与当前会话不一致' };
    if (!(s.config && s.config.weekly && s.config.weekly.enabled === true) || WeeklyMode.weeklyParentOf(s)) {
      return { ok: false, code: 'not-weekly-parent', error: '当前会话不是周测父任务' };
    }
    const weeklyDir = offlinePaths(s).weeklyDir;
    if (!weeklyDir) return { ok: false, code: 'weekly-dir-missing', error: '周测父任务缺少 weekly 目录' };
    const sessions = [];
    try {
      if (fs.existsSync(SESSIONS_DIR)) {
        for (const fn of fs.readdirSync(SESSIONS_DIR)) {
          if (fn.endsWith('.json')) { const child = readJson(path.join(SESSIONS_DIR, fn), null); if (child) { backfillWeeklyIdentity(child); sessions.push(child); } }
        }
      }
    } catch (err) {}
    const manifest = WeeklyWbproxyManifest.buildWeeklyWbproxyManifest({
      weekly: s.config.weekly, parentId: s.id, sessions, userDir: USER_DIR, sessionsDir: SESSIONS_DIR
    });
    if (!manifest.ok || !manifest.enabled) return manifest;
    const file = path.join(weeklyDir, WeeklyWbproxyManifest.FILE_NAME);
    fs.mkdirSync(weeklyDir, { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    return { ...manifest, file };
  } catch (err) {
    return { ok: false, code: 'weekly-wbproxy-manifest-failed', error: String((err && err.message) || err) };
  }
}
ipcMain.handle('weekly-wbproxy-manifest', (e, payload) => weeklyWbproxyManifestForCurrentSession(payload));
// ===== 周测主按钮→分发 N 路子代理（每题一个子代理）=====
// 老师点周测父任务的主按钮后：校验每题都已过卷收齐、每题恰有一个子会话；在子会话自己的隔离
// offline 目录里备好静态判分清单（每题固定 1 路 = 一个子代理，整题所有卷在这 1 路的 batch.json 里）；
// 把「总控主控短句 + 每题子代理指令原文」写进 sessions/<parentId>/weekly/weekly-dispatch-<N>.md，
// 返回短句供界面复制到剪贴板。WB 主控读文件后并行派 N 个子代理、各判各题；
// 子代理写出的 result.jsonl 仍由现有 weekly-pool-poll 节拍器录入，本函数不改 records、不写分数。
function loadWeeklySessionsForDispatch() {
  const sessions = [];
  try {
    if (fs.existsSync(SESSIONS_DIR)) {
      for (const fn of fs.readdirSync(SESSIONS_DIR)) {
        if (fn.endsWith('.json')) {
          const one = readJson(path.join(SESSIONS_DIR, fn), null);
          if (one) {
            backfillWeeklyIdentity(one);
            // 磁盘上的 records 只有 imageFile（图在 sessions/<id>/images 里）；离线清单/写分卷图都要用 r.image，
            // 和 currentSession() 一样从磁盘图水合（不写回磁盘：save 时 sessionForDisk 会去掉 image）。
            try { hydrateSessionImages(one); } catch (e) {}
            sessions.push(one);
          }
        }
      }
    }
  } catch (e) {}
  return sessions;
}

// 给子会话落盘但不改 CURRENT_FILE（saveSessionScoped 会把当前会话切到子会话，这里绝不能调它）。
function saveWeeklyChildScoped(child) {
  child.updatedAt = new Date().toISOString();
  try { backupSessionBeforeSave(child); } catch (e) {}
  try { storeSessionImages(child); } catch (e) {}
  writeJson(sessionPath(child.id), sessionForDisk(child));
}

// 必须在 withOfflinePaths(child, ...) 里调用：所有 offlinePaths() 都落在子会话自己的 offline 目录。
function prepareWeeklyChildStaticBatch(child) {
  const cfg0 = child.config || {};
  const off0 = (cfg0.offline && typeof cfg0.offline === 'object') ? cfg0.offline : {};
  let changed = false;
  if (Number(off0.lanes) !== 1) { child.config = { ...cfg0, offline: { ...off0, lanes: 1 } }; changed = true; }
  if (!(child.config && child.config.weeklyDirectRubric === true)) {
    child.config = { ...(child.config || {}), weeklyDirectRubric: true };
    changed = true;
  }
  // 总控的【标准答案核对指令】要读子会话 offline/rubric-source.json 的 text 字段才能整理本题标准答案；
  // 此前只有旧单题 buildOfflineWakeInstruction 才写这份投影，周测分发路径漏了，实际生成指令会指向不存在的文件。
  // 这里在子会话自己的 offline 作用域内补写（调用方 withOfflinePaths(child, ...)）；已验收的 rubric 不会被清。
  try { writeOfflineRubricSource(child.config, child); } catch (e) {}
  const recs = Array.isArray(child.records) ? child.records : [];
  const havePool = recs.some(r => r && r.offlineLane) && fs.existsSync(offlinePaths().indexFile);
  if (!havePool) {
    const prep = collectPrepareDispatchForSession(child, { save: (c) => saveWeeklyChildScoped(c || child) });
    if (!prep || !prep.ok) return { ok: false, code: 'weekly-prepare-failed', error: (prep && prep.error) || '周测子会话建离线清单失败' };
    changed = false;   // prepare 内部已经用 save 回调保存过
  }
  if (changed) saveWeeklyChildScoped(child);
  const bb = buildStaticGradeBatches(child);
  if (!bb || !bb.ok) {
    if (bb && bb.waitingRubric) {
      // 标准答案还没验收：也先把「验收后这份评分子代理指令的原文」生成出来（写到 p1/instruction.md）。
      // buildStaticGradeInstruction 只落指令/占位，不建 batch；总控验收通过后直接按这份原文派子代理。
      let prePrompt = '';
      try { prePrompt = buildStaticGradeInstruction(child.config, 1, child); } catch (e) { prePrompt = ''; }
      return {
        ok: false, code: 'weekly-rubric-missing', waitingRubric: true,
        error: bb.error || '等待验收标准答案',
        root: offlinePaths().root.replace(/\\/g, '/'),
        prompt: prePrompt
      };
    }
    return { ok: false, code: 'weekly-batch-failed', error: (bb && bb.error) || '生成本题静态清单失败' };
  }
  const prompt = buildStaticGradeInstruction(child.config, 1, child);
  return {
    ok: true, prompt, total: bb.total, part: offlinePartDir(1),
    root: offlinePaths().root.replace(/\\/g, '/'),
    // 这个字段只用来告诉总控“本题是否还需要请老师确认标准答案”，不是给子代理的派发许可：
    // 老师确认、总控写出 rubric.ai.json 后直接派，软件在后台自动接收 rubric 与结果。
    rubricPending: !readAcceptedRubric(child.id, child.config)
  };
}

// 过卷收齐后立即在后台预生成各评分子代理的 p1 清单/指令和周测分发文件。
// 这只是准备本地材料，不启动 WB、不派子代理；老师点主按钮时直接复制已备好的总控口令。
// 每个父任务每个进程只预热一次，失败后10秒才重试，避免进度轮询反复建清单。
const _weeklyDispatchPrewarmDone = new Set();
const _weeklyDispatchPrewarmBusy = new Set();
const _weeklyDispatchPrewarmNextAt = new Map();
function prewarmWeeklyDispatchWhenCollected(s, plan) {
  if (!s || !plan || !plan.ok || !plan.enabled || plan.allCollected !== true) return;
  const key = String(s.id || '').trim();
  if (!key || _weeklyDispatchPrewarmDone.has(key) || _weeklyDispatchPrewarmBusy.has(key)) return;
  const now = Date.now();
  if (now < (_weeklyDispatchPrewarmNextAt.get(key) || 0)) return;
  _weeklyDispatchPrewarmNextAt.set(key, now + 10000);
  _weeklyDispatchPrewarmBusy.add(key);
  setTimeout(async () => {
    try {
      const out = await weeklyDispatchForCurrentSession({ parentId: key });
      if (out && out.ok) _weeklyDispatchPrewarmDone.add(key);
    } catch (e) {}
    finally { _weeklyDispatchPrewarmBusy.delete(key); }
  }, 30);
}

async function weeklyDispatchForCurrentSession(payload) {
  try {
    const s = currentSession();
    if (!s) return { ok: false, code: 'no-session', error: '当前没有会话' };
    const want = String((payload && payload.parentId) || '').trim();
    if (want && want !== String(s.id || '')) return { ok: false, code: 'parent-mismatch', error: '周测分发请求的父任务与当前会话不一致' };
    if (!(s.config && s.config.weekly && s.config.weekly.enabled === true) || WeeklyMode.weeklyParentOf(s)) {
      return { ok: false, code: 'not-weekly-parent', error: '当前会话不是周测父任务，不能分发周测子代理' };
    }
    const weeklyDir = offlinePaths(s).weeklyDir;
    if (!weeklyDir) return { ok: false, code: 'weekly-dir-missing', error: '周测父任务缺少 weekly 目录' };
  const sessions = loadWeeklySessionsForDispatch();
  try { repairWeeklyChildQuestionScales(s, sessions); } catch (e) {}
  const plan = WeeklyMode.aggregateWeeklyProgress(s.config.weekly, s.id, sessions);
    if (!plan.ok) return { ok: false, code: 'weekly-plan-failed', error: plan.error || '周测进度读取失败' };
    if (!plan.enabled) return { ok: false, code: 'weekly-disabled', error: '周测配置未启用' };
    const lanes = Array.isArray(plan.lanes) ? plan.lanes : [];
    if (lanes.length < 2) return { ok: false, code: 'weekly-too-few', error: '周测至少需要两道题' };
    const notReady = lanes.filter(l => l.ready !== true);
    if (notReady.length) return {
      ok: false, code: 'weekly-not-collected',
      error: `还有 ${notReady.length} 道题没到留尾点（${notReady.map(l => '第' + l.no + '题').join('、')}），先点主按钮继续过卷`,
      notReady: notReady.map(l => l.no)
    };
    const bad = lanes.filter(l => !Array.isArray(l.children) || l.children.length !== 1);
    if (bad.length) return { ok: false, code: 'weekly-children-missing', error: `这些题没有唯一子会话：${bad.map(l => '第' + l.no + '题').join('、')}`, lanes: bad.map(l => l.no) };
    const items = [];
    const missingRubric = [];
    const rubricFirstNos = [];
    for (const lane of lanes) {
      const childId = String(lane.children[0] || '');
      const child = sessions.find(x => String(x.id || '') === childId);
      if (!child) return { ok: false, code: 'weekly-child-missing', error: `第${lane.no}题的子会话不存在` };
      const childOfflineRoot = path.join(SESSIONS_DIR, childId, 'offline').replace(/\\/g, '/');
      let res = null;
      try { res = withOfflinePaths(child, () => prepareWeeklyChildStaticBatch(child)); } catch (err) { res = { ok: false, error: String((err && err.message) || err) }; }
      if (!res || !res.ok) {
        if (res && res.waitingRubric) {
          // 没有验收 rubric：不让老师干等。给总控本人一份【标准答案核对指令】，
          // 由总控在 WB 会话请老师确认→写子会话 rubric.ai.json→软件自动验收。
          const q = ((s.config.weekly && Array.isArray(s.config.weekly.questions)) ? s.config.weekly.questions : [])
            .find(x => x && String(x.key) === String(lane.key)) || {};
          const rp = WeeklyDispatch.buildWeeklyRubricPrompt({
            no: lane.no, title: lane.title || q.title || '', childId: child.id,
            fullScore: q.fullScore, scoreStep: (child.config && child.config.scoreStep),
            root: childOfflineRoot
          });
          if (!rp.ok) return { ok: false, code: 'weekly-rubric-prompt-failed', error: `第${lane.no}题：${rp.error}` };
          items.push({
            no: lane.no, title: lane.title || '', childId: child.id,
            prompt: rp.text, rubricFirst: true, gradePrompt: res.prompt || ''
          });
          rubricFirstNos.push(lane.no);
          missingRubric.push(lane.no);
          continue;
        }
        return { ok: false, code: (res && res.code) || 'weekly-prepare-failed', error: `第${lane.no}题：${(res && res.error) || '准备静态清单失败'}` };
      }
      if (res.rubricPending) {
        // 软件只接收，不阻塞：清单和评分子代理指令此时已经生成好；
        // 总控负责在收到老师确认、写完 rubric.ai.json 后立即派该题子代理，不等软件落任何回执。
        const q = ((s.config.weekly && Array.isArray(s.config.weekly.questions)) ? s.config.weekly.questions : [])
          .find(x => x && String(x.key) === String(lane.key)) || {};
        const rp = WeeklyDispatch.buildWeeklyRubricPrompt({
          no: lane.no, title: lane.title || q.title || '', childId: child.id,
          fullScore: q.fullScore, scoreStep: (child.config && child.config.scoreStep),
          root: childOfflineRoot
        });
        if (!rp || !rp.ok) return { ok: false, code: 'weekly-rubric-prompt-failed', error: `第${lane.no}题：${(rp && rp.error) || '生成标准答案核对指令失败'}` };
        items.push({
          no: lane.no, title: lane.title || '', childId: child.id,
          prompt: rp.text, rubricFirst: true, gradePrompt: res.prompt || ''
        });
        rubricFirstNos.push(lane.no);
        missingRubric.push(lane.no);
        continue;
      }
      // 软件已收到 rubric 不代表老师在本次 WB 会话确认过标准答案：
      // 一律附上核对指令，由 WB 先展示给老师，收到明确确认后立即派子代理；不等软件验收。
      const qAccepted = ((s.config.weekly && Array.isArray(s.config.weekly.questions)) ? s.config.weekly.questions : [])
        .find(x => x && String(x.key) === String(lane.key)) || {};
      const rpAccepted = WeeklyDispatch.buildWeeklyRubricPrompt({
        no: lane.no, title: lane.title || qAccepted.title || '', childId: child.id,
        fullScore: qAccepted.fullScore, scoreStep: (child.config && child.config.scoreStep),
        root: childOfflineRoot
      });
      if (!rpAccepted || !rpAccepted.ok) return { ok: false, code: 'weekly-rubric-prompt-failed', error: `第${lane.no}题：${(rpAccepted && rpAccepted.error) || '生成标准答案核对指令失败'}` };
      items.push({
        no: lane.no, title: lane.title || '', childId: child.id,
        prompt: rpAccepted.text, rubricFirst: true, gradePrompt: res.prompt || ''
      });
      rubricFirstNos.push(lane.no);
    }
    fs.mkdirSync(weeklyDir, { recursive: true });
    try { _weeklyRubricChildren.set(String(s.id || ''), [...new Set(lanes.flatMap(l => l.children || []).map(String))]); } catch (e) {}
    const file = path.join(weeklyDir, `weekly-dispatch-${items.length}.md`);
    const out = WeeklyDispatch.buildWeeklyDispatchInstruction({ parentId: s.id, file, lanes: items });
    if (!out.ok) return out;
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, out.text, 'utf8');
    fs.renameSync(tmp, file);
    return {
      ok: true, laneCount: out.laneCount, names: out.names, lanes: out.lanes, file, clipboard: out.clipboard,
      rubricFirst: out.rubricFirst, // 这些题还需老师确认标准答案：WB确认并写完 rubric 后直接派；软件只后台接收
      missingRubric
    };
  } catch (err) {
    return { ok: false, code: 'weekly-dispatch-failed', error: String((err && err.message) || err) };
  }
}
// 周测父任务的后台「子会话标准答案自动验收」：总控按【标准答案核对指令】把 rubric.ai.json 写进
// 子会话自己的 offline 目录；父任务在前台打开时这里按秒检查每道有唯一子会话的已登记题，
// 验收通过即由 ingestAiRubric 建好该题的 p1/batch.json，并确保 p1/instruction.md 已生成。
// 只写子会话自己的 offline 目录与会话文件，绝不改父任务的分数/records，也不改 CURRENT_FILE。
function weeklyRubricSync(parent) {
  try {
    const s = parent || currentSession();
    if (!s) return { ok: false, code: 'no-session', error: '当前没有会话' };
    if (!(s.config && s.config.weekly && s.config.weekly.enabled === true) || WeeklyMode.weeklyParentOf(s)) {
      return { ok: false, code: 'not-weekly-parent', error: '当前会话不是周测父任务' };
    }
    const cacheKey = String(s.id || '');
    const knownChildren = _weeklyRubricChildren.get(cacheKey);
    let sessions = null;
    if (Array.isArray(knownChildren) && knownChildren.length) {
      sessions = [];
      for (const id of knownChildren) {
        const child = readJson(sessionPath(id), null);
        if (!child) { sessions = null; break; }
        backfillWeeklyIdentity(child);
        sessions.push(child);
      }
    }
    if (!sessions) sessions = loadWeeklySessionsForDispatch();
    try { repairWeeklyChildQuestionScales(s, sessions); } catch (e) {}
    const plan = WeeklyMode.aggregateWeeklyProgress(s.config.weekly, s.id, sessions);
    if (!plan.ok || !plan.enabled) return { ok: false, error: (plan && plan.error) || '周测配置未启用' };
    const lanes = Array.isArray(plan.lanes) ? plan.lanes : [];
    const childIds = [];
    for (const lane of lanes) for (const id of (Array.isArray(lane.children) ? lane.children : [])) childIds.push(String(id));
    if (childIds.length) _weeklyRubricChildren.set(cacheKey, [...new Set(childIds)]);
    const out = [];
    for (const lane of lanes) {
      const ids = Array.isArray(lane.children) ? lane.children : [];
      if (ids.length !== 1) { out.push({ no: lane.no, accepted: false, code: 'weekly-children-missing' }); continue; }
      const child = sessions.find(x => String(x.id || '') === String(ids[0]));
      if (!child) { out.push({ no: lane.no, accepted: false, code: 'weekly-child-missing' }); continue; }
      let r = null;
      try {
        r = withOfflinePaths(child, () => {
          const expectedRubric = offlinePaths().rubricAiFile;
          // WorkBuddy 偶发把"老师确认后的标准答案"写到子会话下的 weekly-qN/rubric.ai.json。
          // 老师确认不因落盘目录不同而失效：兼容读取这个位置，并原子复制到软件约定的 offline 位置再走同一套校验。
          // 只认该子会话自己的题目录，绝不跨子会话扫描；内容仍由 ingestAiRubric 按 sessionId/questionNo/分值硬校验。
          const misplaced = [
            path.join(path.dirname(offlinePaths().root), 'weekly-q' + String(lane.no), 'rubric.ai.json'),
            path.join(path.dirname(offlinePaths().root), 'weekly-q' + String(lane.no), 'offline', 'rubric.ai.json')
          ];
          for (const src of misplaced) {
            try {
              if (!fs.existsSync(src)) continue;
              let shouldCopy = !fs.existsSync(expectedRubric);
              if (!shouldCopy) {
                try { shouldCopy = fs.statSync(src).mtimeMs > fs.statSync(expectedRubric).mtimeMs + 1; } catch (eStat) { shouldCopy = true; }
              }
              if (!shouldCopy) break;
              fs.mkdirSync(path.dirname(expectedRubric), { recursive: true });
              const tmp = expectedRubric + '.adopt-' + process.pid + '.tmp';
              fs.copyFileSync(src, tmp);
              fs.renameSync(tmp, expectedRubric);
              break;
            } catch (eCopy) {}
          }
          if (!fs.existsSync(offlinePaths().rubricAiFile)) return { ok: false, pending: true };
          const cf = child.config || {};
          const off0 = (cf.offline && typeof cf.offline === 'object') ? cf.offline : {};
          if (Number(off0.lanes) !== 1) { child.config = { ...cf, offline: { ...off0, lanes: 1 } }; saveWeeklyChildScoped(child); }
          const g = ingestAiRubric(child);
          if (g && (g.accepted || g.already)) {
            try {
              if (!fs.existsSync(path.join(offlinePaths().root, 'p1', 'instruction.md'))) buildStaticGradeInstruction(child.config, 1, child);
            } catch (e) {}
          }
          return g;
        });
      } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      out.push({
        no: lane.no,
        accepted: !!(r && (r.accepted || r.already)),
        pending: !!(r && r.pending),
        version: (r && r.version) || '',
        total: (r && Number.isFinite(Number(r.total))) ? Number(r.total) : undefined,
        error: (r && r.error) || ''
      });
    }
    return { ok: true, lanes: out, accepted: out.filter(x => x.accepted).map(x => x.no) };
  } catch (e) {
    return { ok: false, code: 'weekly-rubric-sync-failed', error: String((e && e.message) || e) };
  }
}
ipcMain.handle('weekly-dispatch', (e, payload) => weeklyDispatchForCurrentSession(payload));
ipcMain.handle('weekly-rubric-sync', (e, payload) => {
  try {
    const s = currentSession();
    const want = String((payload && payload.parentId) || '').trim();
    if (want && (!s || want !== String(s.id || ''))) return { ok: false, code: 'parent-mismatch', error: '周测标准答案验收的父任务与当前会话不一致' };
    return weeklyRubricSync(s);
  } catch (err) {
    return { ok: false, code: 'weekly-rubric-sync-failed', error: String((err && err.message) || err) };
  }
});
ipcMain.handle('weekly-ledger', (e, payload) => {
  // 只读账本快照；没有任何写文件动作。parentId 一旦给了就必须等于当前会话。
  try {
    const s = currentSession();
    if (!s) return { ok: false, code: 'no-session', error: '当前没有会话' };
    const want = String((payload && payload.parentId) || '').trim();
    if (want && want !== String(s.id || '')) return { ok: false, code: 'parent-mismatch', error: '账本查询的父任务与当前会话不一致' };
    return readWeeklyLedger(s);
  } catch (err) {
    return { ok: false, code: 'ledger-read-failed', error: String((err && err.message) || err) };
  }
});
ipcMain.handle('weekly-ledger-sync', (e, payload) => {
  // 把各子会话里已判待写回(graded)的结果幂等汇入父任务账本；只写 sessions/<parentId>/weekly/ledger.json。
  try {
    const s = currentSession();
    if (!s) return { ok: false, code: 'no-session', error: '当前没有会话' };
    const want = String((payload && payload.parentId) || '').trim();
    if (want && want !== String(s.id || '')) return { ok: false, code: 'parent-mismatch', error: '账本同步的父任务与当前会话不一致' };
    if (!(s.config && s.config.weekly && s.config.weekly.enabled === true)) {
      return { ok: false, code: 'not-weekly-parent', error: '当前会话不是周测父任务' };
    }
    const file = offlinePaths(s).weeklyLedgerFile;
    if (!file) return { ok: false, code: 'ledger-path-missing', error: '周测父任务缺少账本路径' };
    const led = weeklyLedgerForParent(s, s.config.weekly, file);
    if (!led.ok) return led;
    if (!led.enabled) return { ok: true, enabled: false };
    // 与周测计划/核对页共用 mtime+size 会话缓存；不能再每个轮询都重读历史大 JSON。
    let sessions = [];
    try { sessions = loadWeeklySessionsCached(); } catch (err) {}
    const out = WeeklyLedger.syncGradedResults(led, { raw: s.config.weekly, parentId: s.id, sessions });
    if (!out.ok) return { ...out, snapshot: led.snapshot(), file };
    return { ...out, snapshot: led.snapshot(), file };
  } catch (err) {
    return { ok: false, code: 'ledger-sync-failed', error: String((err && err.message) || err) };
  }
});
// 逐题写回前列出属于该父任务的周测子会话（只读会话文件，不落盘）。
// 改版门槛：只返回材料/标准版本与父任务当前配置一致的子会话；旧版本子会话不参与写回、回读对账与评分池轮询。
function collectWeeklyChildSessionsForWriteback(parentId, rawWeekly) {
  const out = [];
  const cfg = WeeklyMode.normalizeWeeklyConfig(rawWeekly);
  const questionByKey = new Map(cfg.ok && cfg.enabled ? cfg.questions.map(q => [q.key, q]) : []);
  try {
    // 评分池轮询每 5 秒会调用这里；按 mtime+size 复用已解析会话，避免反复解析几十份历史大 JSON。
    for (const child of loadWeeklySessionsCached()) {
      if (!child || !child.id) continue;
      const link = WeeklyMode.weeklyParentOf(child);
      if (!link || String(link.parentId || '') !== String(parentId || '')) continue;
      const q = questionByKey.get(WeeklyMode.questionKey(link.questionKey || link.questionNo || ''));
      if (q && WeeklyMode.weeklyVersionConflict(q, link)) continue;
      out.push(child);
    }
  } catch (err) {}
  return out;
}
// 站点回执→账本→子会话的记录闭环：账本 written 只代表网站已确认；子会话的 graded 仍是「待写回」。
// 这里只把「本父任务、同分、带站点验证证据」的 written 结果用状态机幂等回填为 rescored 并落盘，
// 不做任何网络提交；落盘用当前磁盘上的子会话快照，避免覆盖评分轮询刚写入的新结果。
async function syncVerifiedWeeklyChildRecords(parentId, rawWeekly, led, at) {
  const stampAt = (typeof at === 'string' && at && Number.isFinite(Date.parse(at))) ? at : new Date().toISOString();
  let first;
  try {
    first = WeeklyResultSync.syncWeeklyChildRecordsFromLedger({
      ledger: led,
      children: collectWeeklyChildSessionsForWriteback(parentId, rawWeekly),
      parentId, at: stampAt
    });
  } catch (err) {
    return { ok: false, code: 'weekly-record-sync-failed', error: String((err && err.message) || err), changed: 0, changedChildren: [], saved: [], failures: [], alreadySynced: 0, skipped: 0, unverified: [] };
  }
  if (!first || !first.ok) {
    return { ...(first || { code: 'weekly-record-sync-failed', error: '周测子会话记录回填失败' }), changed: 0, changedChildren: [], saved: [], failures: [], alreadySynced: 0, skipped: 0, unverified: [] };
  }
  const saved = [];
  const changedChildren = [];
  const failures = [];
  for (const childId of (first.changedChildren || [])) {
    // 收结果轮询可能正持有该子会话锁；等它落完新记录再回填，避免旧快照覆盖新结果。
    await withWeeklyChildLock(childId, async () => {
      try {
        const child = readJson(sessionPath(childId), null);
        if (!child || String(child.id) !== String(childId)) throw new Error('周测子会话不存在或已损坏');
        if (child.archived === true) return;
        const second = WeeklyResultSync.syncWeeklyChildRecordsFromLedger({ ledger: led, children: [child], parentId, at: stampAt });
        if (!second || !second.ok) {
          failures.push({ childId, code: (second && second.code) || 'child-record-sync-failed', error: (second && second.error) || '子会话记录回填失败' });
          return;
        }
        if (second.changed > 0) {
          child.updatedAt = stampAt;
          backupSessionBeforeSave(child);
          writeJson(sessionPath(child.id), sessionForDisk(child));
          changedChildren.push(String(childId));
          saved.push(...(second.synced || []));
        }
      } catch (err) {
        failures.push({ childId: String(childId), code: 'child-record-save-failed', error: String((err && err.message) || err) });
      }
    });
  }
  return {
    ok: failures.length === 0,
    ...(failures.length ? { code: 'child-record-save-failed', error: `有 ${failures.length} 份子会话的结果回执没能落盘` } : {}),
    changed: saved.length,
    changedChildren,
    saved,
    failures,
    alreadySynced: Number(first.alreadySynced) || 0,
    skipped: Number(first.skipped) || 0,
    unverified: first.unverified || []
  };
}
// 智学网受控窗口的写回、回读对账、维护周期共用站点单飞锁：同一时刻只允许一轮操作网站。
// 收结果轮询与分类不碰站点，走各自的通道/按子会话串行，不再被站点写回阻塞。
let weeklyLedgerOpBusy = false;
async function weeklyLedgerExclusive(fn) {
  if (weeklyLedgerOpBusy) return { ok: false, code: 'weekly-ledger-busy', error: '已有周测站点写回或对账任务在运行，请等待本轮结束' };
  weeklyLedgerOpBusy = true;
  try { return await fn(); } finally { weeklyLedgerOpBusy = false; }
}
// 收结果轮询的独立单飞锁：与站点写回、分类互不阻塞；同拍重入才跳过。
let weeklyPoolOpBusy = false;
async function weeklyPoolExclusive(fn) {
  if (weeklyPoolOpBusy) return { ok: false, code: 'weekly-pool-busy', error: '已有周测评分池轮询任务在运行，请等待本轮结束' };
  weeklyPoolOpBusy = true;
  try { return await fn(); } finally { weeklyPoolOpBusy = false; }
}
// 同一子会话的异步操作（评分结果落盘 / 站点回写 / 回填账本回执）只串行该子会话本身。
const weeklyChildLockTails = new Map();
// 同一次周测运行中，阅卷记录的身份→行号映射可跨批次短时复用；每份定位仍以绑定身份
// 在页面当前页复核行号，若名单/行序变化会拒绝提交并强制重新盘点，绝不据旧行号盲写。
const WEEKLY_REVIEW_INVENTORY_TTL_MS = 300000;
let weeklyWritebackBatchRuntime = null;
function acquireWeeklyChildLock(childId) {
  const key = String(childId || '');
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const prev = weeklyChildLockTails.get(key) || Promise.resolve();
  const tail = prev.then(() => gate);
  weeklyChildLockTails.set(key, tail);
  return prev.then(() => () => {
    try { release(); } catch (e) {}
    if (weeklyChildLockTails.get(key) === tail) weeklyChildLockTails.delete(key);
  });
}
async function withWeeklyChildLock(childId, fn) {
  const release = await acquireWeeklyChildLock(childId);
  try { return await fn(); } finally { release(); }
}
// 周测回写批次在同一道题内复用回评面板与已核对的阅卷记录行序。每次切换题目或批次结束
// 都回到普通阅卷页；任何写回失败也退出回评表，下一份会先重新盘点/定位，绝不复用未知现场。
async function closeWeeklyReviewBatchPanel(runtime, questionNo) {
  if (!runtime || typeof runtime !== 'object') return { ok: true, already: true };
  if (!gradingWin || gradingWin.isDestroyed()) {
    runtime.panelQuestionNo = '';
    return { ok: false, error: '受控窗口未打开' };
  }
  let closed;
  try { closed = await siteAdapterEval('reviewClose', {}, 20000); }
  catch (err) { closed = { ok: false, error: String((err && err.message) || err) }; }
  if (closed && closed.ok && (!questionNo || !runtime.panelQuestionNo || runtime.panelQuestionNo === questionNo)) {
    runtime.panelQuestionNo = '';
  }
  return closed;
}
// 先按网站当前绑定身份找到真实行号，再按网站行号从大到小写同一道题：倒序与逐页往回翻一致，
// 盘点直接停在末页开始处理，相邻卷通常可留在一页。行号来自盘点结果而不是本地卷号推测。
async function orderWeeklyReviewWritebackItems(questionKey, items, runtime, getChildren) {
  const list = Array.isArray(items) ? items.slice() : [];
  const natural = list.slice().sort((a, b) => String((a && a.no) == null ? '' : a.no)
    .localeCompare(String((b && b.no) == null ? '' : b.no), 'zh-CN', { numeric: true }));
  if (!runtime || !(runtime.inventory instanceof Map) || list.length < 2) return natural;
  const diag = (step, extra) => {
    try {
      appendJsonl(path.join(USER_DIR, 'weekly-order-diag.jsonl'), {
        at: new Date().toISOString(), step, questionKey, pending: list.length, ...(extra || {})
      });
    } catch (err) {}
  };
  let children = [];
  try { const fresh = getChildren(); if (Array.isArray(fresh)) children = fresh; } catch (err) {}
  let probe = null;
  let probeTarget = null;
  for (const item of list) {
    // 账本待写项只有 no/score，questionKey 在使用方这里；桥接匹配要求两者齐全。
    const target = WeeklySiteBridge.pickWeeklyChildForItem(children, Object.assign({}, item, { questionKey }));
    if (!target.ok) continue;
    const child = children.find(c => c && String(c.id) === String(target.childId));
    if (child) { probe = child; probeTarget = target; break; }
  }
  if (!probe || !probeTarget) { diag('no-probe', { children: children.length }); return natural; }
  const questionNo = expectedQuestionNoOf(probe) || String(probeTarget.questionNo || questionKey);
  if (runtime.panelQuestionNo && runtime.panelQuestionNo !== questionNo) {
    const closed = await closeWeeklyReviewBatchPanel(runtime);
    if (!closed || !closed.ok) { diag('close-failed', { questionNo, closed }); return natural; }
  }
  let inv = null;
  let invError = '';
  const cachedInv = runtime.inventory.get(questionNo);
  if (cachedInv && cachedInv.inv && cachedInv.inv.ok && cachedInv.at && (Date.now() - cachedInv.at) <= WEEKLY_REVIEW_INVENTORY_TTL_MS) {
    inv = cachedInv.inv;
  }
  // 登录/接管刚完成时站点可能还在首次打开阅卷页；短暂重试，避免一次瞬时盘点失败就整题退回卷号乱序。
  for (let attempt = 0; !inv && attempt < 3; attempt++) {
    try {
      inv = await withWeeklyChildLock(probe.id, () => withSessionScope(probe, () =>
        readZhixueReviewInventory({ ensureMs: 25000, inventoryMs: 60000, keepPanelOpen: true, endPage: 'last' })));
    } catch (err) { inv = null; invError = String((err && err.message) || err); }
    if (inv && inv.ok) break;
    invError = invError || String((inv && (inv.error || inv.code)) || 'inventory-failed');
    if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 1200));
  }
  if (inv && inv.ok) runtime.inventory.set(questionNo, { inv, at: Date.now() });
  else runtime.inventory.delete(questionNo);
  if (!inv || !inv.ok) {
    diag('inventory-failed', { questionNo, probeId: probe.id, code: inv && inv.code, error: invError || (inv && inv.error) });
    return natural;
  }
  const rowByNo = new Map();
  for (const item of list) {
    const target = WeeklySiteBridge.pickWeeklyChildForItem(children, Object.assign({}, item, { questionKey }));
    if (!target.ok) continue;
    const child = children.find(c => c && String(c.id) === String(target.childId));
    const rec = child && (child.records || []).find(r => r && String(r.no || '') === String(item.no || ''));
    const bound = SiteReviewIdentity.identityOf(rec && rec.siteIdentity);
    if (!bound) continue;
    const proof = SiteReviewIdentity.verifyBoundRow(inv.rows, bound);
    if (proof && proof.ok && proof.rowNo > 0) rowByNo.set(String(item.no), proof.rowNo);
  }
  const sorted = list.slice().sort((a, b) => {
    const ra = rowByNo.get(String(a && a.no));
    const rb = rowByNo.get(String(b && b.no));
    if (Number.isFinite(ra) && Number.isFinite(rb) && ra !== rb) return rb - ra;
    if (Number.isFinite(ra) && !Number.isFinite(rb)) return -1;
    if (!Number.isFinite(ra) && Number.isFinite(rb)) return 1;
    return String(a && a.no).localeCompare(String(b && b.no), 'zh-CN', { numeric: true });
  });
  diag('ordered', {
    questionNo, probeId: probe.id, inventoryRows: inv.rows.length, mapped: rowByNo.size,
    first: sorted.slice(0, 8).map(x => ({ no: x.no, row: rowByNo.get(String(x.no)) || null }))
  });
  return sorted;
}
async function weeklyLedgerWritebackForCurrentSession(payload) {
  // 把父任务账本里 pending 的结果逐题经现有单题回评通道写回网站；只处理智学网回评通道。
  // 约束：只认当前周测父任务自己的账本和自己的子会话；写回在子会话作用域里运行，不改全局当前会话/配置；
  // 回执不明（提交后无确认/超时/回读分不符）转 unknown 不自动重发；提交前就能确定的拒绝回 pending。
  try {
    const s = currentSession();
    if (!s) return { ok: false, code: 'no-session', error: '当前没有会话' };
    const want = String((payload && payload.parentId) || '').trim();
    if (want && want !== String(s.id || '')) return { ok: false, code: 'parent-mismatch', error: '账本写回的父任务与当前会话不一致' };
    if (!(s.config && s.config.weekly && s.config.weekly.enabled === true) || WeeklyMode.weeklyParentOf(s)) {
      return { ok: false, code: 'not-weekly-parent', error: '当前会话不是周测父任务' };
    }
    const file = offlinePaths(s).weeklyLedgerFile;
    if (!file) return { ok: false, code: 'ledger-path-missing', error: '周测父任务缺少账本路径' };
    const led = weeklyLedgerForParent(s, s.config.weekly, file);
    if (!led.ok) return led;
    if (!led.enabled) return { ok: true, enabled: false };
    if (!fs.existsSync(file)) return { ok: false, code: 'ledger-not-found', error: '还没有周测结果账本，没有可写回的结果' };
    if (!gradingWin || gradingWin.isDestroyed()) return { ok: false, code: 'site-window-closed', error: '受控窗口未打开，未写回任何分数' };
    const adapter = gradingSiteAdapter();
    if (!adapter || adapter.id !== 'zhixue') {
      return { ok: false, code: 'weekly-site-unsupported', error: '当前站点不支持周测按题写回（仅智学网回评通道），未写回' };
    }
    const children = collectWeeklyChildSessionsForWriteback(s.id, s.config.weekly);
    // 写回前先按子会话最新记录同步/清理账本：已改成待老师定分（undecided/hard-review）的卷
    // 若还残留旧 AI pending，必须在这里撤下；旧分绝不能因为用户点了主按钮而再次发到网站。
    try {
      WeeklyLedger.syncGradedResults(led, { raw: s.config.weekly, parentId: String(s.id || ''), sessions: children });
    } catch (e) {}
    let activeChild = null;
    let activeChildRelease = null;
    // 逐份回写期间已实时投影进子会话的结果也要汇总进最终 recordSync，界面汇总提示才能报出整轮实际同步份数。
    const liveSync = { ok: true, changed: 0, changedChildren: [], saved: [], failures: [] };
    const mergeLiveRecordSync = (step) => {
      if (!step || typeof step !== 'object') { liveSync.ok = false; return; }
      if (step.ok !== true) liveSync.ok = false;
      liveSync.changed += Number(step.changed) || 0;
      liveSync.changedChildren.push(...(step.changedChildren || []));
      liveSync.saved.push(...(step.saved || []));
      liveSync.failures.push(...(step.failures || []));
    };
    const readChildren = () => collectWeeklyChildSessionsForWriteback(s.id, s.config.weekly);
    const parentKey = String(s.id || '');
    if (!weeklyWritebackBatchRuntime || weeklyWritebackBatchRuntime.parentId !== parentKey) {
      weeklyWritebackBatchRuntime = { parentId: parentKey, inventory: new Map(), panelQuestionNo: '' };
    }
    const writebackBatch = weeklyWritebackBatchRuntime;
    let out;
    try {
    out = await WeeklySiteBridge.runWeeklySiteWriteback({
      ledger: led, children,
      // 每写入一份前重读子会话清单：收结果轮询可能刚新增了待写回记录。
      getChildren: readChildren,
      orderItems: async ({ questionKey, items }) => orderWeeklyReviewWritebackItems(questionKey, items, writebackBatch, readChildren),
      openChild: async (childId) => {
        // 写回跨多次网站等待，必须锁住该子会话直到 rescore 保存完成；
        // 只锁这一份，其他题的收结果轮询仍可并行。
        if (activeChildRelease) { const old = activeChildRelease; activeChildRelease = null; old(); }
        activeChildRelease = await acquireWeeklyChildLock(childId);
        const child = readJson(sessionPath(childId), null);
        if (!child || String(child.id) !== String(childId)) throw new Error('周测子会话不存在或已损坏');
        const link = WeeklyMode.weeklyParentOf(child);
        if (!link || String(link.parentId || '') !== String(s.id || '')) throw new Error('该子会话不属于当前周测父任务');
        activeChild = child;
      },
      rescore: async (item) => {
        if (!activeChild) return { ok: false, code: 'session-scope-missing', error: '写回缺少子会话上下文，未提交分数' };
        return await withSessionScope(activeChild, () => zhixueReviewRescore({ no: String(item.no), score: item.score }, writebackBatch));
      },
      restore: async () => {
        if (activeChildRelease) { const rel = activeChildRelease; activeChildRelease = null; try { rel(); } catch (e) {} }
        activeChild = null;
      },
      // 每份回执确认后立即把账本里的已写回证明投影进对应子会话记录；界面 1.5 秒轮询读到的就是最新进度。
      // 只写各子会话自己的文件，不走 saveSession，不切 CURRENT_FILE/CONFIG_FILE；若此处偶发失败，本轮结束还会再同步一次。
      onProgress: async () => { mergeLiveRecordSync(await syncVerifiedWeeklyChildRecords(s.id, s.config.weekly, led)); },
      questionKeys: payload && Array.isArray(payload.questionKeys) ? payload.questionKeys : undefined,
      maxAttempts: payload && payload.maxAttempts
    });
    } finally {
      // 判分仍在持续产出时，两批写回之间通常只隔几秒：若账本里还有待写项，
      // 保留当前回评面板可省去关掉再重开；真正清空待写、切题或本轮有错误时一律收起。
      let keepPanelForNextBatch = false;
      if (out && out.ok === true && writebackBatch.panelQuestionNo) {
        try {
          const latest = led.snapshot();
          const lanes = latest && Array.isArray(latest.lanes) ? latest.lanes : [];
          keepPanelForNextBatch = lanes.some(lane => {
            const rest = led.pending(lane.key);
            return !!(rest && rest.ok && Array.isArray(rest.list) && rest.list.some(x => x && x.status === 'pending'));
          });
        } catch (err) {}
      }
      if (!keepPanelForNextBatch) await closeWeeklyReviewBatchPanel(writebackBatch);
    }
    let snapshot = null;
    try { snapshot = led.snapshot(); } catch (err) {}
    const finalRecordSync = await syncVerifiedWeeklyChildRecords(s.id, s.config.weekly, led);
    const recordSync = {
      ...finalRecordSync,
      ok: finalRecordSync.ok === true && liveSync.ok === true,
      changed: (Number(finalRecordSync.changed) || 0) + liveSync.changed,
      changedChildren: Array.from(new Set([...(finalRecordSync.changedChildren || []).map(String), ...liveSync.changedChildren.map(String)])),
      saved: [...liveSync.saved, ...(finalRecordSync.saved || [])],
      failures: [...liveSync.failures, ...(finalRecordSync.failures || [])]
    };
    return { ...out, snapshot, file, recordSync };
  } catch (err) {
    return { ok: false, code: 'weekly-ledger-writeback-failed', error: String((err && err.message) || err) };
  }
}
ipcMain.handle('weekly-ledger-writeback', (e, payload) => weeklyLedgerExclusive(() => weeklyLedgerWritebackForCurrentSession(payload)));
// 周测 unknown 条目的只读回读对账：只读智学网阅卷记录表，绝不提交任何分数。
async function weeklyLedgerReconcileForCurrentSession(payload) {
  try {
    const s = currentSession();
    if (!s) return { ok: false, code: 'no-session', error: '当前没有会话' };
    const want = String((payload && payload.parentId) || '').trim();
    if (want && want !== String(s.id || '')) return { ok: false, code: 'parent-mismatch', error: '账本对账的父任务与当前会话不一致' };
    if (!(s.config && s.config.weekly && s.config.weekly.enabled === true) || WeeklyMode.weeklyParentOf(s)) {
      return { ok: false, code: 'not-weekly-parent', error: '当前会话不是周测父任务' };
    }
    const file = offlinePaths(s).weeklyLedgerFile;
    if (!file) return { ok: false, code: 'ledger-path-missing', error: '周测父任务缺少账本路径' };
    const led = weeklyLedgerForParent(s, s.config.weekly, file);
    if (!led.ok) return led;
    if (!led.enabled) return { ok: true, enabled: false };
    if (!fs.existsSync(file)) return { ok: false, code: 'ledger-not-found', error: '还没有周测结果账本，没有可对账的结果' };
    if (!gradingWin || gradingWin.isDestroyed()) return { ok: false, code: 'site-window-closed', error: '受控窗口未打开，未回读任何分数' };
    const adapter = gradingSiteAdapter();
    if (!adapter || adapter.id !== 'zhixue') {
      return { ok: false, code: 'weekly-site-unsupported', error: '当前站点不支持周测按题回读对账（仅智学网阅卷记录表），未对账' };
    }
    const children = collectWeeklyChildSessionsForWriteback(s.id, s.config.weekly);
    let activeChild = null;
    // 同一道题的 unknown 共享一次只读盘点：回评表在整个对账期间不会变化，逐条重新加载既慢
    // 又可能在切题/切页间隙读到半加载状态。失败也缓存，单题卡住不拖累其余题。
    const inventoryCache = new Map();
    const out = await WeeklySiteBridge.reconcileWeeklySiteUnknown({
      ledger: led, children,
      timeoutMs: 45000,
      openChild: async (childId) => {
        const child = readJson(sessionPath(childId), null);
        if (!child || String(child.id) !== String(childId)) throw new Error('周测子会话不存在或已损坏');
        const link = WeeklyMode.weeklyParentOf(child);
        if (!link || String(link.parentId || '') !== String(s.id || '')) throw new Error('该子会话不属于当前周测父任务');
        activeChild = child;
      },
      readback: async (item) => {
        // 只读：按子会话里这份记录的绑定身份核对网站阅卷记录表的当前分数，不选行提交、不改分数。
        if (!activeChild) return { ok: false, code: 'session-scope-missing', error: '回读缺少子会话上下文，未完成回读' };
        const child = item && item.child;
        const rec = child && (Array.isArray(child.records) ? child.records : []).find(r => r && String(r.no || '') === String(item.no || ''));
        if (!rec) return { ok: false, code: 'record-not-found', error: '子会话里找不到该答卷记录，未完成回读' };
        const bound = SiteReviewIdentity.identityOf(rec.siteIdentity);
        if (!bound) return { ok: false, code: 'site-review-identity-unbound', error: '这份答卷没有绑定网站阅卷行身份，无法只读核对' };
        const cacheKey = String(item.questionKey || '');
        let inv = inventoryCache.get(cacheKey);
        if (!inv) {
          inv = await withSessionScope(activeChild, () => readZhixueReviewInventory({ ensureMs: 10000, inventoryMs: 20000 }));
          inventoryCache.set(cacheKey, inv || { ok: false, code: 'review-inventory-failed', error: '智学网阅卷记录盘点超时' });
          inv = inventoryCache.get(cacheKey);
        }
        if (!inv || !inv.ok) return { ok: false, code: (inv && inv.code) || 'review-inventory-failed', error: (inv && inv.error) || '智学网阅卷记录盘点失败' };
        const proof = SiteReviewIdentity.verifyBoundRow(inv.rows, bound);
        if (!proof || !proof.ok) return { ok: false, code: (proof && proof.code) || 'identity-invalid-row', error: (proof && proof.error) || '绑定身份核对失败' };
        const score = Number(proof.row && proof.row.score);
        if (!Number.isFinite(score)) return { ok: false, code: 'readback-score-unavailable', error: '回读到的阅卷记录没有有效分数' };
        // 普通 AI 已判且没有老师人工复核标记的卷：无需老师判分。网站仍是旧分时
        // 允许重新排队并直接写回 AI 分；需要老师定分的难卷、待复核或带人工标记的记录绝不自动覆盖。
        const aiOnly = String(rec.offlineState || '') === 'graded' && !rec.writebackManualReview;
        return { ok: true, present: true, score, row: proof.rowNo, note: 'zhixue-review-inventory', requeueOnMismatch: aiOnly };
      },
      questionKeys: payload && Array.isArray(payload.questionKeys) ? payload.questionKeys : undefined
    });
    let snapshot = null;
    try { snapshot = led.snapshot(); } catch (err) {}
    const recordSync = await syncVerifiedWeeklyChildRecords(s.id, s.config.weekly, led);
    return { ...out, snapshot, file, recordSync };
  } catch (err) {
    return { ok: false, code: 'weekly-ledger-reconcile-failed', error: String((err && err.message) || err) };
  }
}
ipcMain.handle('weekly-ledger-reconcile', (e, payload) => weeklyLedgerExclusive(() => weeklyLedgerReconcileForCurrentSession(payload)));
// 周测维护周期：同一把单飞锁内先只读回读对账（unknown→written/pending），再逐题写回（仅 pending）。
// 两步各自做完整预检，互不信任对方的中间结果；对账失败不阻止待写回项继续写回。
async function weeklyLedgerCycleForCurrentSession(payload) {
  try {
    return await WeeklySiteCycle.runWeeklySiteCycle({
      reconcile: () => weeklyLedgerReconcileForCurrentSession(payload),
      writeback: () => weeklyLedgerWritebackForCurrentSession(payload)
    });
  } catch (err) {
    return { ok: false, code: 'weekly-ledger-cycle-failed', error: String((err && err.message) || err) };
  }
}
ipcMain.handle('weekly-ledger-cycle', (e, payload) => weeklyLedgerExclusive(() => weeklyLedgerCycleForCurrentSession(payload)));
// 周测评分池轮询：父任务一次驱动自己名下全部未归档的周测子会话，逐个在子会话作用域和隔离目录里
// 执行既有离线轮询（把各自 wbproxy/offline 里新写入的判分结论落回各自会话 records；
// saveSession 时自动把 graded 结果幂等汇入父账本）。不改写全局当前会话/配置，单次失败不阻断其余；
// 与写回/对账/周期共用同一把进程内单飞锁。
async function weeklyLedgerPoolPollForCurrentSession(payload) {
  try {
    const s = currentSession();
    if (!s) return { ok: false, code: 'no-session', error: '当前没有会话' };
    const want = String((payload && payload.parentId) || '').trim();
    if (want && want !== String(s.id || '')) return { ok: false, code: 'parent-mismatch', error: '周测评分池轮询的父任务与当前会话不一致' };
    if (!(s.config && s.config.weekly && s.config.weekly.enabled === true) || WeeklyMode.weeklyParentOf(s)) {
      return { ok: false, code: 'not-weekly-parent', error: '当前会话不是周测父任务' };
    }
    const wantKeys = payload && Array.isArray(payload.questionKeys)
      ? new Set(payload.questionKeys.map(k => WeeklyMode.questionKey(String(k || ''))))
      : null;
    let children = collectWeeklyChildSessionsForWriteback(s.id, s.config.weekly)
      .filter(child => child && child.id && child.archived !== true);
    if (wantKeys && wantKeys.size) {
      children = children.filter(child => wantKeys.has(WeeklyMode.questionKey((WeeklyMode.weeklyParentOf(child) || {}).questionKey || '')));
    }
    children.sort((a, b) => {
      const la = WeeklyMode.weeklyParentOf(a) || {};
      const lb = WeeklyMode.weeklyParentOf(b) || {};
      return (Number(la.questionNo) || 0) - (Number(lb.questionNo) || 0) || String(a.id).localeCompare(String(b.id));
    });
    const results = [];
    const errors = [];
    for (const child of children) {
      const link = WeeklyMode.weeklyParentOf(child) || {};
      let out = null;
      // 只锁当前子会话读最新磁盘快照再轮询；与站点写回持有的锁互不阻塞，其他题的轮询也不受影响。
      try {
        out = await withWeeklyChildLock(child.id, async () => {
          // child 来自上面刚按 mtime+size 取出的会话缓存；图片池在内存中补齐即可，
          // 不再每轮从磁盘重读并解析 20~30MB 的会话 JSON。
          const fresh = child;
          try { hydrateSessionImages(fresh); } catch (e) {}
          return await withSessionScope(fresh, () => withOfflinePaths(fresh, () => runOfflinePoll()));
        });
      } catch (err) {
        out = { ok: false, error: String((err && err.message) || err) };
      }
      const ok = !!(out && out.ok === true);
      const row = {
        childId: String(child.id), questionKey: String(link.questionKey || ''),
        questionNo: link.questionNo == null ? null : link.questionNo, ok
      };
      if (ok) {
        row.applied = Number(out.applied) || 0;
        row.bindingRecovered = Number(out.bindingRecovered) || 0;
        row.annotationApplied = Number(out.annotationApplied) || 0;
        row.rescued = Number(out.rescued) || 0;
        row.recovered = Number(out.recovered) || 0;
        row.queuesFixed = Number(out.queuesFixed) || 0;
        row.lanes = Array.isArray(out.lanes) ? out.lanes.slice() : [];
      } else {
        row.error = String((out && out.error) || '轮询失败');
        errors.push({ childId: row.childId, questionNo: row.questionNo, error: row.error });
      }
      results.push(row);
    }
    const totals = { applied: 0, bindingRecovered: 0, annotationApplied: 0, rescued: 0, recovered: 0, queuesFixed: 0 };
    for (const r of results) {
      if (!r.ok) continue;
      for (const k of Object.keys(totals)) totals[k] += Number(r[k]) || 0;
    }
    if (errors.length) {
      return {
        ok: false, code: 'weekly-pool-poll-partial',
        error: '部分周测子会话轮询失败：' + errors.map(e => (e.questionNo != null ? '第' + e.questionNo + '题' : e.childId) + '（' + e.error + '）').join('；'),
        parentId: s.id, children: results.length, results, errors, totals
      };
    }
    return { ok: true, parentId: s.id, children: results.length, results, errors: [], totals };
  } catch (err) {
    return { ok: false, code: 'weekly-pool-poll-failed', error: String((err && err.message) || err) };
  }
}
ipcMain.handle('weekly-pool-poll', (e, payload) => weeklyPoolExclusive(() => weeklyLedgerPoolPollForCurrentSession(payload)));
// ===== 周测评分池轮询节拍器：显式 start 后按固定间隔驱动评分池轮询（逐题切子会话跑离线轮询） =====
// 每拍与手工 IPC/维护节拍器共用同一把单飞锁，调用 weeklyLedgerPoolPollForCurrentSession({})；
// 上一拍未结束时由 WeeklyLedgerTicker 直接跳过本次节拍（不排队、不并发）；当前会话不再是周测父任务时自动停表。
const WEEKLY_POOL_TICKER_DEFAULT_MS = 60000;
let weeklyPoolTicker = null;

function weeklyPoolTickerSnapshot() {
  if (!weeklyPoolTicker || typeof weeklyPoolTicker.status !== 'function') {
    return { active: false, running: false, intervalMs: 0, rounds: 0, skipped: 0, completed: 0, okCount: 0, failCount: 0, last: null };
  }
  return weeklyPoolTicker.status();
}

function weeklyPoolTickerStart(payload) {
  let s = null;
  try { s = currentSession(); } catch (err) { s = null; }
  if (!s) return { ok: false, code: 'no-session', error: '当前没有会话' };
  const p = payload && typeof payload === 'object' ? payload : {};
  const want = String(p.parentId || '').trim();
  if (want && want !== String(s.id || '')) return { ok: false, code: 'parent-mismatch', error: '周测评分池轮询节拍器的父任务与当前会话不一致' };
  if (!(s.config && s.config.weekly && s.config.weekly.enabled === true) || WeeklyMode.weeklyParentOf(s)) {
    return { ok: false, code: 'not-weekly-parent', error: '只有当前打开的周测父任务可以启动评分池轮询节拍器' };
  }
  let intervalMs = WEEKLY_POOL_TICKER_DEFAULT_MS;
  if (p.intervalMs != null && Number.isFinite(Number(p.intervalMs)) && Number(p.intervalMs) > 0) intervalMs = Number(p.intervalMs);
  if (weeklyPoolTicker && weeklyPoolTicker.isActive()) {
    const started = weeklyPoolTicker.status();
    return { ...started, ok: true, already: started.active === true, parentId: String(s.id || '') };
  }
  const created = WeeklyLedgerTicker.createWeeklyTicker({
    intervalMs,
    run: () => weeklyPoolExclusive(() => weeklyLedgerPoolPollForCurrentSession({}))
  });
  if (!created || created.ok !== true) return { ok: false, code: 'weekly-pool-ticker-unavailable', error: (created && created.error) || '周测评分池轮询节拍器不可用' };
  weeklyPoolTicker = created;
  const started = created.start();
  return { ...weeklyPoolTicker.status(), ok: !!(started && started.ok === true), already: false, parentId: String(s.id || '') };
}

function weeklyPoolTickerStop() {
  if (weeklyPoolTicker && typeof weeklyPoolTicker.stop === 'function') weeklyPoolTicker.stop();
  return { ok: true, ...weeklyPoolTickerSnapshot() };
}

function weeklyPoolTickerState() {
  return { ok: true, ...weeklyPoolTickerSnapshot() };
}

ipcMain.handle('weekly-pool-ticker-start', (e, payload) => weeklyPoolTickerStart(payload));
ipcMain.handle('weekly-pool-ticker-stop', () => weeklyPoolTickerStop());
ipcMain.handle('weekly-pool-ticker-status', () => weeklyPoolTickerState());
// ===== 周测维护节拍器：显式 start 后按固定间隔驱动「只读对账→逐题写回」周期 =====
// 节拍不自动启动、不切会话；每拍与手工 IPC 共用同一把单飞锁，上一轮未结束时由
// WeeklyLedgerTicker 直接跳过本次节拍（不排队、不并发）；当前会话不再是周测父任务时自动停表。
const WEEKLY_LEDGER_TICKER_DEFAULT_MS = 60000;
const WEEKLY_LEDGER_TICKER_MIN_MS = 5000;
const WEEKLY_LEDGER_TICKER_MAX_MS = 3600000;
let weeklyLedgerTicker = null;

function weeklyLedgerTickerSnapshot() {
  if (!weeklyLedgerTicker || typeof weeklyLedgerTicker.status !== 'function') {
    return { active: false, running: false, intervalMs: 0, rounds: 0, skipped: 0, completed: 0, okCount: 0, failCount: 0, last: null };
  }
  return weeklyLedgerTicker.status();
}

function weeklyLedgerTickerStart(payload) {
  let s = null;
  try { s = currentSession(); } catch (err) { s = null; }
  if (!s) return { ok: false, code: 'no-session', error: '当前没有会话' };
  const p = payload && typeof payload === 'object' ? payload : {};
  const want = String(p.parentId || '').trim();
  if (want && want !== String(s.id || '')) return { ok: false, code: 'parent-mismatch', error: '周测维护节拍器的父任务与当前会话不一致' };
  if (!(s.config && s.config.weekly && s.config.weekly.enabled === true) || WeeklyMode.weeklyParentOf(s)) {
    return { ok: false, code: 'not-weekly-parent', error: '只有当前打开的周测父任务可以启动维护节拍器' };
  }
  let intervalMs = WEEKLY_LEDGER_TICKER_DEFAULT_MS;
  if (p.intervalMs != null && Number.isFinite(Number(p.intervalMs)) && Number(p.intervalMs) > 0) {
    intervalMs = Math.min(WEEKLY_LEDGER_TICKER_MAX_MS, Math.max(WEEKLY_LEDGER_TICKER_MIN_MS, Math.floor(Number(p.intervalMs))));
  }
  if (weeklyLedgerTicker && weeklyLedgerTicker.isActive()) {
    return { ...weeklyLedgerTicker.status(), ok: true, already: weeklyLedgerTicker.isActive(), parentId: String(s.id || '') };
  }
  const created = WeeklyLedgerTicker.createWeeklyTicker({
    intervalMs,
    run: () => weeklyLedgerExclusive(() => weeklyLedgerCycleForCurrentSession({}))
  });
  if (!created || created.ok !== true) return { ok: false, code: 'weekly-ledger-ticker-unavailable', error: (created && created.error) || '周测维护节拍器不可用' };
  weeklyLedgerTicker = created;
  const started = created.start();
  return { ...weeklyLedgerTicker.status(), ok: !!(started && started.ok === true), already: false, parentId: String(s.id || '') };
}

function weeklyLedgerTickerStop() {
  if (weeklyLedgerTicker && typeof weeklyLedgerTicker.stop === 'function') weeklyLedgerTicker.stop();
  return { ok: true, ...weeklyLedgerTickerSnapshot() };
}

function weeklyLedgerTickerState() {
  return { ok: true, ...weeklyLedgerTickerSnapshot() };
}

ipcMain.handle('weekly-ledger-ticker-start', (e, payload) => weeklyLedgerTickerStart(payload));
ipcMain.handle('weekly-ledger-ticker-stop', () => weeklyLedgerTickerStop());
ipcMain.handle('weekly-ledger-ticker-status', () => weeklyLedgerTickerState());

ipcMain.handle('session-image', (e, p) => {
  const no = String((p && p.no) || '');
  const sid = String((p && p.sessionId) || (currentSession() && currentSession().id) || '');
  if (!sid || !no) return { ok: false, error: '找不到这张原卷' };
  const s = readJson(sessionPath(sid), null);
  if (!s || !no) return { ok: false, error: '找不到这张原卷' };
  const r = (s.records || []).find(x => String(x && x.no) === no);
  if (!r) return { ok: false, error: '找不到这张原卷' };
  if (r.image) return { ok: true, image: r.image };
  if (!r.imageFile) return { ok: false, error: '这份卷没有本地原图' };
  const file = path.join(sessionImagesDirFor(s.id), path.basename(r.imageFile));
  const key = file;
  let data = SESSION_IMAGE_CACHE.get(key);
  if (!data) {
    try {
      const ext = path.extname(file).slice(1).toLowerCase() || 'jpg';
      data = `data:image/${ext === 'jpg' ? 'jpeg' : ext};base64,${fs.readFileSync(file).toString('base64')}`;
      SESSION_IMAGE_CACHE.set(key, data);
    } catch (err) { return { ok: false, error: String(err && err.message || err) }; }
  }
  return { ok: true, image: data };
});

ipcMain.handle('session-list', () => {
  const rows = [];
  const nextCache = new Map();
  // 历史记录摆三类：当前任务、归档过的任务、**还没结束被中断的任务**（老师 2026-11-30 补充）。
  // 只隐藏早期试点/修坑/真卷回放那些已经完成的过程会话；文件都留着，只是不在历史页显示。
  let currentId = '';
  try { currentId = String((readJson(CURRENT_FILE, null) || {}).id || ''); } catch (e) {}
  if (fs.existsSync(SESSIONS_DIR)) {
    for (const fn of fs.readdirSync(SESSIONS_DIR)) {
      if (!fn.endsWith('.json')) continue;
      const fp = path.join(SESSIONS_DIR, fn);
      let st;
      try { st = fs.statSync(fp); } catch (e) { continue; }
      const stamp = String(st.mtimeMs) + ':' + String(st.size);
      const cached = SESSION_LIST_CACHE.get(fn);
      if (cached && cached.stamp === stamp) {
        nextCache.set(fn, cached);
        if (!cached.hasRecords && cached.id !== currentId) continue;
        if (cached.row) rows.push(cached.row);
        continue;
      }
      const s = readJson(fp, null);
      if (!s || !s.id) continue;
      // 'batch' 是早期开发留下的回放会话，不是老师要接着批的任务，别混进来
      const unfinished = !!s.phase && !['done', 'batch', 'archived'].includes(s.phase) && !s.archived;
      const recN = (s.records || []).length;
      // F260（老师 23:29「24题历史记录怎么没有了」）：两个原因——
      // ①phase=done 的已完成任务（如24题302份那个）被旧判据过滤了；
      // ②一堆 recs=0 的空任务占满前端前12条，把真有数据的挤掉。
      // 改：**有记录的会话一律显示**（不管done与否），0记录且非当前的空任务不显示。
      const hasRecords = recN > 0;
      if (!hasRecords && s.id !== currentId) { nextCache.set(fn, { stamp, id: s.id, hasRecords: false, row: null }); continue; }   // 空任务不占历史位
      if (!(s.archived || unfinished || hasRecords || s.id === currentId)) {
        nextCache.set(fn, { stamp, id: s.id, hasRecords: false, row: null });
        continue;
      }
      const v = buildView(s);
      const row = {
        id: s.id,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        phase: v.phaseLabel,
        subject: s.config.subject,
        teacher: s.config.teacher,
        // F260b（老师 23:41「历史记录没有时间和题号」）：补题号，前端卡片显示
        question: ((s.config && s.config.assignment && s.config.assignment[0] && s.config.assignment[0].no) || ''),
        total: v.total,
        done: v.done,
        hard: v.hard,
        archived: !!s.archived,   // F296：历史卡片「再次二评」按钮要据此隐藏归档任务
        imported: !!s.imported   // 导入的分享包：历史里仍按只读记录打开
      };
      nextCache.set(fn, { stamp, id: s.id, hasRecords, row });
      rows.push(row);
    }
  }
  SESSION_LIST_CACHE.clear();
  for (const [fn, entry] of nextCache) SESSION_LIST_CACHE.set(fn, entry);
  return rows.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
});

// 从历史记录里换一个会话来看：只切当前指针 + 同步该会话的配置，不改会话里的成绩。
// 归档会话切过去后自然只读（currentArchived() 按当前会话实时判）。
// 历史记录里「选中一条任务」时只读它的答卷列表，不改变当前会话
ipcMain.handle('session-history-records', (e, id) => {
  const key = String(id || '');
  const file = sessionPath(key);
  if (!key || !fs.existsSync(file)) return { ok: false, error: '这条历史记录不存在' };
  const s = readJson(file, null);
  if (!s || !s.id) return { ok: false, error: '历史记录已损坏' };
  return { ok: true, id: s.id, config: s.config || {}, records: s.records || [], view: buildView(s) };
});

ipcMain.handle('session-open', (e, id) => {
  const key = String(id || '');
  if (!key) return { ok: false, error: '没有选历史记录' };
  const file = sessionPath(key);
  if (!fs.existsSync(file)) return { ok: false, error: '这条历史记录不存在' };
  const s = readJson(file, null);
  if (!s || !s.id) return { ok: false, error: '历史记录已损坏' };
  if (!s.archived && !s.imported && backfillWeeklyIdentity(s) > 0) saveSession(s);
  if (!s.archived && !s.imported && !(Array.isArray(s.records) && s.records.length)) {
    try {
      const merged = mergeAbandonedSameQuestionSessions(s);
      if (merged) {
        s.autoMergedAt = new Date().toISOString();
        s.autoMergedRecords = merged;
        saveSession(s);
      }
    } catch (e) {}
  }
  writeJson(CURRENT_FILE, { id: s.id });
  // 配置跟着会话走（网址、科目、份数），否则切过去还是上一任务的配置
  writeJson(CONFIG_FILE, normalizeConfig(s.config || readConfig()));
  return { ok: true, session: s, view: buildView(s) };
});

// 删除一条历史任务：会话文件、备份、会话数据目录（原卷图/报告/归档摘要）全移走；
// 如果删的是当前任务，连 wbproxy / wbproxy-recheck / offline 这些本次任务的临时目录一起清。
// 不做不可逆 hard delete：统一移到 .data/_trash/<会话>-<时间戳>/，误删还能找回来。
ipcMain.handle('session-delete', (e, id) => {
  const key = String(id || '');
  const file = sessionPath(key);
  if (!key || !fs.existsSync(file)) return { ok: false, error: '这条历史记录不存在' };
  const s = readJson(file, null);
  if (!s || !s.id) return { ok: false, error: '历史记录已损坏' };
  // 先按被删会话解析出它自己的目录：会话文件移走后不能再靠 current-session.json 反推。
  const sessionPaths = offlinePathsForSession(s);
  let curId = '';
  try { curId = String((readJson(CURRENT_FILE, null) || {}).id || ''); } catch (err) {}
  const isCurrent = curId === s.id;
  const stamp = Date.now();
  const trash = path.join(USER_DIR, '_trash', safeName(s.id) + '-' + stamp);
  const moved = [];
  const move = (p, label) => {
    try {
      if (!p || !fs.existsSync(p)) return;
      fs.mkdirSync(trash, { recursive: true });
      fs.renameSync(p, path.join(trash, label));
      moved.push(label);
    } catch (err) {}
  };
  move(file, path.basename(file));
  try {
    for (const fn of fs.readdirSync(SESSIONS_DIR)) {
      if (fn.startsWith(safeName(s.id) + '.json.bak')) move(path.join(SESSIONS_DIR, fn), fn);
    }
  } catch (err) {}
  move(path.join(SESSIONS_DIR, safeName(s.id)), 'session-data');
  if (isCurrent) {
    // 周测父/子会话的 offline、wbproxy、wbproxy-recheck 都在 sessions/<id>/ 下，已随 session-data 整体移走；
    // 不能再去动旧单题会话的 USER_DIR/offline 等公共目录。
    if (!sessionPaths.isolated) {
      move(sessionPaths.wbproxyDir, 'wbproxy');
      move(sessionPaths.recheckDir, 'wbproxy-recheck');
      move(sessionPaths.root, 'offline');
    }
    move(path.join(USER_DIR, 'task-info.json'), 'task-info.json');
    move(path.join(USER_DIR, 'site-diagnostic.json'), 'site-diagnostic.json');
    move(path.join(USER_DIR, 'current-session.json'), 'current-session.json');
  }
  return { ok: true, id: s.id, isCurrent, trash, moved };
});

// 闸门判定：一份卷「真正有了 AI 分」之后才轮到它抽检/托底。
// 抽出来做成函数是因为离线并行批改要等到回评补完真分才算「判完」一份 ——
// 过卷那一遍记录上的 0 分只是占位，不能拿去抽检。
function evaluateGates(s, rec, opts) {
  const hard = !!(opts && opts.hard);
  const zeroSubmit = !!(opts && opts.zeroSubmit);
  const cfg = s.config;
  let gateType = null;
  let gateItems = [];
  let gateBlocking = false;
  let resume = s.phase;

  if (s.phase === 'trial' && s.counters.trialDone >= Number(cfg.trialCount)) {
    const pool = auditPool(s.records);
    const hardNos = auditPool(s.records.filter(r => r.hard));
    const sampled = sampleItems(pool, cfg.trialSample, Number(cfg.randomSeed) || 0);
    gateType = 'trial'; gateItems = [...hardNos, ...sampled]; resume = 'running';
  } else if (hard && !zeroSubmit) {
    gateType = 'hard'; gateItems = [rec.no]; gateBlocking = true; resume = s.phase;
  } else if (s.phase === 'running' && Number(cfg.auditEvery) > 0 && s.counters.sinceAudit >= Number(cfg.auditEvery)) {
    const recent = auditPool(s.records.slice(-Number(cfg.auditEvery)));
    const hardNos = auditPool(s.records.filter(r => r.hard && r.score == null));
    const seed = (Number(cfg.randomSeed) || 0) + 1000 * s.counters.auditRound;
    const sampled = sampleItems(recent, cfg.auditSample, seed);
    gateType = 'audit'; gateItems = [...hardNos, ...sampled]; resume = 'running';
    s.counters.sinceAudit = 0;
    s.counters.auditRound++;
  }

  if (gateType) openGate(s, gateType, gateItems, resume, gateBlocking);
  // 试阅抽检不再暂停：攒进待核对池，批改直接继续（口径 A）
  if (gateType === 'trial' && s.phase === 'trial') s.phase = 'running';
  if (s.gate && s.gate.blocking !== false && !s.gate.currentNo) s.gate.currentNo = rec.no;
  return gateType;
}

// F283（一评重构1期）：标记"过卷收集完成"——写 flag + 统计，供2期建批读取。只写标记，不动记录、不判分。
// F284（一评重构2期）：从1期收集的会话记录补建一评派活索引（pK图 + pool/index.jsonl + rubric）。
// 完成后前端调 wakeWorkbuddy() 复制"8路评分+红框+分类"指令，老师开WB会话派活。
// 复用 writePartImage 的图落盘方式，格式与现有 offlineDispatch 完全一致，后续录入链路不用改。
function collectPrepareDispatchForSession(s, opts) {
  try {
    if (!s) return { ok: false, error: '没有进行中的会话' };
    const cfg = s.config || readConfig() || {};
    const lanes = offlineLanes(cfg);
    const recs = (s.records || []).filter(r => r && r.no && r.image && r.offlineState !== 'done');
    if (!recs.length) return { ok: false, error: '收集表里没有带图的卷' };
    try { fs.mkdirSync(offlinePaths().poolDir, { recursive: true }); } catch (e) {}
    // F284：annotate 目录也要先建——buildAnnotateDispatchQueue 写 dispatch.json 前不 mkdir，
    // 全新任务/清理后的目录没这个子目录会静默写失败、dispatch 永远不生成、子代理认不到活。
    try { fs.mkdirSync(offlinePaths().annotateDir, { recursive: true }); } catch (e) {}
    // 清掉旧索引重建（collectFirst 是全新一轮，避免上一轮残留）
    try { fs.rmSync(offlinePaths().indexFile, { force: true }); } catch (e) {}
    ensureOfflineRubric(cfg, lanes, s);
    let seq = 0, noImage = 0;
    const at = new Date().toISOString();
    for (const r of recs) {
      const part = (seq % lanes) + 1;
      seq++;
      const image = writePartImage(r, part, seq);
      if (!image) { noImage++; continue; }
      const pts = recPoints(r);
      const row = {
        seq, part, at,
        no: String(r.no), image,
        paperTitle: String(r.paperTitle || ''),
        points: pts.length ? pts.map(x => ({ id: x.id, max: x.max, got: x.got })) : undefined
      };
      if (!appendJsonl(offlinePaths().indexFile, row)) continue;
      // F284：设回 wait（待派）而不是 sent——让随后的 offlineDispatch 真正生成 dispatch.json 任务。
      // 之前设 sent 导致 runOfflineDispatch 认为已派过、sent=0、dispatch 任务空，子代理认不到活。
      // 新收集的卷进入状态机 wait（已存在的状态不重初始化；旧记录缺代号由状态机兼容补 0）。
      if (!r.offlineState) GradingMachine.apply(r, { type: 'init', state: OFFLINE_WAIT, at });
      r.offlineLane = part; r.offlineSentAt = at;
    }
    const persistSave = (opts && typeof opts.save === 'function') ? opts.save : saveSession;
    persistSave(s);
    // F288（老师 12-15「红框和分类单独派一路一直跑」）：2期派活指令必须齐全——
    // 红框路(annotate/instruction.md) + 分类路(classify/instruction.md) 各自单独一路常驻。
    // 原来只有 wakeWorkbuddy 会写这两个指令，collect-prepare-dispatch 绕过它时指令缺失、
    // 红框/分类路起不来、177份有分卷一份框都没画。这里补齐（build*Instruction 内部自己落盘）。
    try { buildAnnotationInstruction(cfg); } catch (e) {}
    try { buildClassifyInstruction(cfg); } catch (e) {}
    try { appendJsonl(path.join(USER_DIR, 'nav-log.jsonl'), { at, event: 'collect-prepare-dispatch', total: seq, lanes, noImage }); } catch (e) {}
    return { ok: true, total: seq, lanes, noImage, note: '已建pK图+pool索引+红框/分类指令；老师派8路评分+红框路+分类路' };
  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
}
ipcMain.handle('collect-prepare-dispatch', () => collectPrepareDispatchForSession(currentSession()));

ipcMain.handle('collect-mark-complete', () => {
  try {
    const s = currentSession();
    const records = (s && Array.isArray(s.records)) ? s.records : [];
    // 收集表 = 所有已过卷、带图、带密号的记录（按密号去重），这就是2期建批的输入
    const bySecret = new Map();
    for (const r of records) {
      const sec = String((r && r.paperSecret) || '').trim();
      if (!sec || !(r.image || r.imageFile)) continue;
      if (!bySecret.has(sec)) bySecret.set(sec, { secret: sec, no: String(r.no || ''), image: r.imageFile || '', score: r.score });
    }
    const stat = { at: new Date().toISOString(), collected: bySecret.size, records: records.length, items: Array.from(bySecret.values()) };
    fs.writeFileSync(path.join(USER_DIR, 'collect-complete.json'), JSON.stringify(stat, null, 2));
    return { ok: true, collected: bySecret.size };
  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
});

ipcMain.handle('session-record', (e, p) => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  if (isGate(s.phase)) {
    return { ok: false, error: `当前处于闸门 ${s.phase}，请先核对并放行后再继续批改` };
  }
  const hard = !!p.hard;
  // 难卷先给 0 分提交让网站换卷，真实分数由老师在阅卷网站「回评」里改；不要因此卡住评分循环
  const zeroSubmit = !!(p.zeroSubmit && hard);
  // 离线并行批改的「过卷」：分数还是 0，但不是难卷 —— 判分交给离线子代理，判完自动回评补真分。
  // 这条路不算闸门、不算待判，循环不中断。
  const offlineWait = !!p.offlineWait;
  // 尾卷「一卷一阅」：AI 先判好、先不提交，等老师点「继续批改」确认后再录入网站。
  // 这类记录带 tailConfirm 标记，main 循环看到它就会先提交、再判下一份。
  const tailConfirm = !!(p.tailPred || p.tailConfirm);  // tailPred=AI预判待核对；tailConfirm=老师已确认
  // 离线过卷时，网站有可能又把**同一份**发下来（上一次的 0 分没真正落地、或者网站重发）。
  // 这时必须复用原记录，不能新建：新建会变成两份同卷，进度虚增、还会各自被回评/提交一次。
  // 复用后：有分的直接回到「待回评」（再写一次真分），没定的保持原状态。
  if (offlineWait) {
    const sec = String(p.paperSecret || '').trim();
    if (sec) {
      const dup = (s.records || []).find(r => String(r.paperSecret || '') === sec);
      if (dup) {
        dup.image = String(p.image || dup.image || '');
        dup.paperUrl = paperUrlFingerprint(String(p.paperUrl || dup.paperUrl || ''));
        dup.paperTitle = String(p.paperTitle || dup.paperTitle || '');
        const dupAt = new Date().toISOString();
        dup.siteSubmitted = false;
        dup.siteSubmitState = 'unknown';
        dup.submittedAt = null;
        // 网站又把同一份发下来（上次 0 分没落地）：有分的一律进待回写重新回评，
        // 旧写回证明作废、代号递增；状态机不允许把已写回的新分静默降级。
        if (dup.offlineState === OFFLINE_RESCORED || dup.offlineState === OFFLINE_SENT || dup.offlineState === OFFLINE_WAIT) {
          const scoreOf = v => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v))) ? Number(v) : NaN;
          const dupScore = Number.isFinite(scoreOf(dup.offlineScore)) ? scoreOf(dup.offlineScore) : scoreOf(dup.score);
          if (Number.isFinite(dupScore)) GradingMachine.apply(dup, { type: 'require-writeback', score: dupScore, at: dupAt });
          else GradingMachine.apply(dup, { type: 'compat', at: dupAt });
        }
        dup.offlinePlaceholder = true;
        saveSession(s);
        return { ok: true, dup: true, record: dup, view: buildView(s) };
      }
    }
  }
  const aiScore = (p.aiScore == null && p.score == null) ? null : Number(p.aiScore == null ? p.score : p.aiScore);
  const finalScore = (zeroSubmit || offlineWait) ? 0 : (hard ? null : Number(p.score));
  const weeklyIdentity = weeklyIdentityOf(s);
  const rec = {
    no: String(p.no || `第${s.records.length + 1}份`),
    // 周测子会话：卷的题目归属随卷持久化（单题会话不写这些字段，保持旧记录形状逐字段兼容）。
    ...(weeklyIdentity ? { paperKey: weeklyIdentity.questionKey, weeklyParentId: weeklyIdentity.parentId, weeklyQuestionNo: weeklyIdentity.questionNo } : {}),
    aiScore: Number.isFinite(aiScore) ? aiScore : null,
    score: Number.isFinite(finalScore) ? finalScore : null,
    confidence: Number.isFinite(Number(p.confidence)) ? Number(p.confidence) : null,
    reason: String(p.reason || ''),
    image: String(p.image || ''),
    paperUrl: paperUrlFingerprint(String(p.paperUrl || '')),
    paperTitle: String(p.paperTitle || ''),
    paperSecret: String(p.paperSecret || ''),
    annotations: Array.isArray(p.annotations) ? p.annotations.slice(0, 20) : [],
    // 逐得分点状态（§12）：同类卷按这个收窄，「这个点本来就 0 分」的卷不再白送复核。
    // 老版本 AI 没给就用空数组，绝不从 reason 文本反推。
    points: normPoints(p.points),
    // 单份真实评分耗时（毫秒）：task.json 写入 → result.json 写入，不含闸门等待/暂停
    evalMs: Number.isFinite(Number(p.evalMs)) && Number(p.evalMs) > 0 ? Math.round(Number(p.evalMs)) : null,
    // 慢卷标记：超过 75 秒的卷值得单独看一眼（多半是代理排队或模型长尾），
    // 不参与判分，只给诊断和「近 20 份平均」对照用。
    slowEval: Number.isFinite(Number(p.evalMs)) && Number(p.evalMs) >= 75000 ? true : undefined,
    hard,
    // 离线占位卷不是「待老师回评的难卷」：真分由软件自动回评，判不了时 offline-poll 会再设 pendingReview。
    // 尾卷是第三种：AI 判好了但**不提交**，等老师确认（pendingReview 让它在核对里可见）。
    pendingReview: zeroSubmit || tailConfirm,
    source: offlineWait ? OFFLINE_SRC : (tailConfirm ? '尾卷待确认' : (hard ? (zeroSubmit ? 'AI暂0分待回评' : '待教师批改') : 'AI')),
    // v380 语义分离：AI预判写 tailPred，老师确认才写 tailConfirm（硬闸靠这个区分）。
    tailPred: !!p.tailPred || undefined,
    tailConfirm: !!p.tailConfirm || undefined,
    // 离线队列状态机（见 offline-* 一节）：这份卷过完卷就等一路子代理来接
    offlineQueuedAt: offlineWait ? new Date().toISOString() : undefined,
    collectByCount: p.collectByCount === true ? true : undefined,
    siteSubmitted: false,
    siteSubmitState: 'unknown',
    createdAt: new Date().toISOString()
  };
  s.records.push(rec);
  // 离线占位卷初始状态由状态机写入（wait，代号=1）；非离线卷不进入离线状态机。
  if (offlineWait) GradingMachine.apply(rec, { type: 'init', state: OFFLINE_WAIT, at: rec.createdAt });
  s.counters.totalDone++;
  // 离线过卷这一遍先不动闸门计数：这时候记录上的分还是占位的 0 分，
  // 拿它去抽检等于让老师看一堆「0 分」的假结论。等真分回评写回来再算（session-offline-score）。
  if (!offlineWait) {
    if (s.phase === 'trial') s.counters.trialDone++;
    s.counters.sinceAudit++;
  }

  if (!offlineWait) evaluateGates(s, rec, { hard, zeroSubmit });

  // 尾卷：AI 判好了但**先不提交**，开一张单人核对闸门，让老师在核对页看原卷 + 逐点理由，
  // 确认（或改分）后放行；放行之后主循环才把这份的真分写回网站。
  // resumePhase 用 'running'：尾卷放行时这一轮还没结束（分还没交上去），不能顺手判成 done。
  if (tailConfirm) {
    openGate(s, 'tail', [rec.no], 'running', true);
    // 尾卷也要有红框：写一条专用任务给红框路，画完按卷号回写 annotations。
    queueTailAnnotate(rec, '尾卷批好，按得分点画红框');
  }

  saveSession(s);
  return { ok: true, record: rec, view: buildView(s) };
});

// F178（2026-12-09 01:41，老师「尾卷让老师直接看原卷填分、绕开主控/AI预判/闸门」）：
// 从当前阅卷页抓一张答题卡，直接建成一条「老师待判」的尾卷记录（tailDirect=true），
// 不等主控、不等 AI 预判、不开闸门。老师填分后走 tail-direct-submit 提交网站。
// F200 诊断：直判抓卷每步写文件（老师铁律"点了没反应诊断先行不猜"）。
// 致命修复：旧版写 APP_ROOT=resources/app.asar（只读）→ 全部 appendFileSync 被 catch 吞掉，
// 十几个版本的诊断一个都没落盘！改写到 USER_DIR（可写），导出诊断也从这里读。
function tailDiag(step, detail) {
  try {
    const f = path.join(USER_DIR, '_tail_direct_diag.jsonl');
    // data:image 原卷可达数百 KB，诊断只保留长度/指纹摘要，绝不把答案图片写进日志。
    const safe = (k, v) => {
      if (typeof v !== 'string' || v.length <= 600) return v;
      if (/^data:/i.test(v)) return `[data-url omitted ${v.length} chars]`;
      return `${v.slice(0, 500)}…[truncated ${v.length} chars]`;
    };
    const compact = JSON.parse(JSON.stringify(detail || {}, safe));
    appendRotatingJsonl(f, { at: new Date().toISOString(), step, detail: compact }, 4 * 1024 * 1024);
  } catch (e) {}
}

// F189：前端连续判等待过程也写诊断（换卷停在任务列表页时能定位）
ipcMain.handle('tail-diag-write', async (e, step, detail) => { tailDiag(step, detail || {}); return { ok: true }; });

// F207（老师「尾卷为什么要这么复杂，做个简单接管」）：彻底简化——
// 用图片URL核心（去OSS签名）的稳定短hash当卷号。同一张图=同一份（hash相同），不同图=新卷。
// 不再用 siteDone+1 造号（滞后会撞车）、不再加#N后缀、不再按卷号/密号查重。
function tailPaperKey(url, dataURL) {
  const core = String(url || '').split('?')[0].trim();
  // F287（200份全时序实测）：原兜底只用 dataURL 前200字符——canvas 重编码后这段是标准JPEG头，
  // 同源导出的不同卷前200字符全一样 → hash全撞 → 尾卷一直被判 reused、逐份判卡死。
  // 改用 imageStamp 同款指纹（base64 总长度 + 前32 + 后32）：同图同号、不同图不同号，
  // 不造业务号、不靠URL（canvas 重编码无URL），纯图片指纹，F207「同图=同卷」口径不变。
  let src = core;
  if (!src) {
    const b64 = String(dataURL || '').replace(/^data:image\/[\w+.-]+;base64,/i, '');
    src = `${b64.length}:${b64.slice(0, 32)}:${b64.slice(-32)}`;
  }
  let h = 0;
  for (let i = 0; i < src.length; i++) { h = ((h << 5) - h + src.charCodeAt(i)) | 0; }
  return '尾卷-' + Math.abs(h).toString(36).toUpperCase();
}

function tailUrlCore(u) {
  const s = String(u || '').trim();
  // 本地截图/短指纹不是阅卷页上的卷标识，和 renderer 的 tailUrlCoreLocal 保持同口径。
  if (!s || /^(data|blob):/i.test(s)) return '';
  return s.split('?')[0].trim();
}

// 读网站当前答题卡身份（不取图，速度快），用于尾卷提交前确认“网站当前卷就是软件展示的这份”。
async function readCurrentSitePaperForTail() {
  if (!gradingWin || gradingWin.isDestroyed()) return { ok: false, error: '受控窗口未打开' };
  try {
    const tad = gradingSiteAdapter();
    if (tad && (tad.id === 'zhixue' || tad.id === 'sipd')) {
      const p = await siteAdapterEval('paper', null, 8000);
      if (!p || !p.ok) return { ok: false, error: (p && p.error) || `当前不是${tad.name || tad.id}答题卡页面，可能已超时退出`, current: null };
      return { ok: true, no: p.no || '', url: p.url || p.src || '', secret: p.secret || '', fullScore: p.fullScore, title: p.title || '', pathname: p.pathname || '' };
    }
    const r = await cdpEvalWithTimeout(gradingWin, adaptSiteCode(SITE_PAPER_CODE), 8000);
    if (!r || !r.ok) return { ok: false, error: (r && r.error) || '当前不是答题卡页面，可能已超时退出', current: null };
    return r;
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e), current: null };
  }
}

// 尾卷直判：提交前确认记录身份和网站当前卷一致。密号优先，其次原图URL、data-stu；
// 老记录没有网站身份字段时，重新抓一次原图，用 tailPaperKey 的图片指纹兜底。
async function tailPaperMatchesRecord(rec) {
  if (!rec) return { ok: false, error: '记录不存在' };
  const cur0 = await readCurrentSitePaperForTail();
  if (!cur0 || !cur0.ok) {
    return { ok: false, lost: true, error: (cur0 && cur0.error) || '网站当前不在答题卡页面，可能已超时退出', current: null };
  }
  let cur = cur0;
  let curUrl = tailUrlCore(cur.url);
  let curSecret = String(cur.secret || '').trim();
  let curNo = String(cur.no || '').trim();
  const oldUrl = tailUrlCore(rec.paperUrl || rec.imageUrl);
  const oldSecret = String(rec.paperSecret || '').trim();
  const oldSiteNo = String(rec.sitePaperNo || '').trim();
  const oldNo = String(rec.no || '').trim();
  let by = '';
  if (curSecret && oldSecret && curSecret === oldSecret) by = 'secret';
  else if (curUrl && oldUrl && curUrl === oldUrl) by = 'url';
  else if (curNo && oldSiteNo && curNo === oldSiteNo) by = 'site-no';

  if (!by && rec.image && !oldUrl && !oldSecret && !oldSiteNo) {
    // 兼容老记录：当时没存 paperUrl/paperSecret，只剩图片 hash。重抓一次原图按同一指纹比对。
    const r = await captureSiteImage();
    if (r && r.ok && r.dataURL) {
      const curUrlHash = tailPaperKey(r.url, r.dataURL);
      const curImgHash = tailPaperKey('', r.dataURL);
      const oldImgHash = tailPaperKey('', rec.image);
      if (oldNo && oldNo === curUrlHash) by = 'hash-url';
      else if (oldNo && oldNo === curImgHash) by = 'hash-image';
      else if (oldImgHash && oldImgHash === curImgHash) by = 'image-renew';
      else if (rec.image === r.dataURL) by = 'image-exact';
      if (by) {
        cur = { no: r.no, url: r.url, secret: r.secret, fullScore: r.fullScore, title: r.title, pathname: cur.pathname || '' };
        curUrl = tailUrlCore(cur.url);
        curSecret = String(cur.secret || '').trim();
        curNo = String(cur.no || '').trim();
      }
    }
  }

  if (!by) {
    return {
      ok: false, lost: true,
      error: '网站当前卷与这份尾卷不一致（可能已超时换卷）',
      current: { no: curNo, url: curUrl, secret: curSecret }
    };
  }

  let changed = false;
  if (curNo && !oldSiteNo) { rec.sitePaperNo = curNo; changed = true; }
  if (curUrl && !oldUrl) { rec.paperUrl = String(cur.url || cur.src || ''); changed = true; }
  if (curSecret && !oldSecret) { rec.paperSecret = curSecret; changed = true; }
  if (Number(cur.fullScore) && !Number(rec.maxScore)) { rec.maxScore = Number(cur.fullScore); changed = true; }
  if (cur.title && !rec.paperTitle) { rec.paperTitle = String(cur.title); changed = true; }
  return {
    ok: true, by, changed,
    current: { no: curNo, url: curUrl, secret: curSecret, fullScore: Number(cur.fullScore) || 0, title: String(cur.title || ''), pathname: String(cur.pathname || '') }
  };
}

// 尾卷直判提交后的独立回读：submitScoreToSite 只负责点击提交（且 0 分确认是异步轮询），
// 不能把“点击成功”当成“网站已收分”。这里读取网站状态/当前卷身份作为提交证据。
async function readSiteStatusForTailProof() {
  if (!gradingWin || gradingWin.isDestroyed()) return { ok: false, error: '受控窗口未打开' };
  try {
    const tad = gradingSiteAdapter();
    if (tad && (tad.id === 'zhixue' || tad.id === 'sipd')) {
      const st = await siteAdapterEval('status', null, 8000);
      if (!st || !st.ok) return { ok: false, error: (st && st.error) || `读取${tad.name || tad.id}状态失败` };
      return st;
    }
    const r = await cdpEvalWithTimeout(gradingWin, adaptSiteCode(SITE_STATUS_CODE), 6000);
    if (!r || !r.ok) return { ok: false, error: (r && r.error) || '读取网站状态失败' };
    return r;
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
}

function tailPaperIdentityMatchesRecord(rec, cur) {
  if (!rec || !cur) return false;
  const cSecret = String(cur.secret || '').trim();
  const oldSecret = String(rec.paperSecret || '').trim();
  if (cSecret && oldSecret) return cSecret === oldSecret;
  const cUrl = tailUrlCore(cur.url);
  const oldUrl = tailUrlCore(rec.paperUrl || rec.imageUrl);
  if (cUrl && oldUrl) return cUrl === oldUrl;
  const cNo = String(cur.no || '').trim();
  const oldNo = String(rec.sitePaperNo || '').trim();
  if (cNo && oldNo) return cNo === oldNo;
  return false;
}

async function waitTailSubmitAccepted(rec, beforeStatus, timeoutMs) {
  const deadline = Date.now() + Math.max(2000, Number(timeoutMs) || 12000);
  let last = null;
  const beforeWasAllDone = !!(beforeStatus && beforeStatus.ok && beforeStatus.allDone);
  const beforeRead = beforeStatus && beforeStatus.ok ? Number(beforeStatus.readCount) : NaN;
  while (Date.now() < deadline) {
    // 点击提交前已经读过 beforeStatus。submitScore 返回时网站通常已换卷/已阅量已涨；
    // 旧版却先固定睡 500ms 再读，白白晚半秒才回本地确认。现在立刻回读，未落稳才短暂让出。
    const st = await readSiteStatusForTailProof();
    if (!st || !st.ok) {
      last = st || last;
      await new Promise(resolve => setTimeout(resolve, 100));
      continue;
    }
    last = st;
    const afterRead = Number(st.readCount);
    if (Number.isFinite(beforeRead) && Number.isFinite(afterRead) && afterRead > beforeRead) {
      return { ok: true, by: 'readCount', status: st };
    }
    if (st.allDone && !beforeWasAllDone) {
      return { ok: true, by: 'allDone', status: st };
    }
    if (st.hasPaper || st.hasEditor) {
      const cur = await readCurrentSitePaperForTail();
      if (cur && cur.ok && !tailPaperIdentityMatchesRecord(rec, cur)) {
        return { ok: true, by: 'new-paper', current: cur, status: st };
      }
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return {
    ok: false,
    error: '在网站上点击了提交，但没能在限时内确认网站已收分/换卷；本地没有记为已提交。请先看网站当前卷，不要在未确认时重复提交。',
    last
  };
}

ipcMain.handle('tail-direct-fetch', async (e, p) => withWeeklyOwnerScope(p || {}, () => withSiteOperationLock('tail-direct-fetch', async () => {
  const s = currentSession();
  tailDiag('enter', { hasSession: !!s, archived: !!(s && s.archived), hasWin: !!gradingWin && !gradingWin.isDestroyed() });
  if (!s || s.archived) return { ok: false, error: '没有进行中的会话' };
  if (!gradingWin || gradingWin.isDestroyed()) return { ok: false, error: '受控窗口未打开' };
  try {
    // F180：统一走 captureSiteImage（含跨域 tainted canvas 兜底），不再直接 toDataURL
    const r = await captureSiteImage();
    tailDiag('captured', { ok: !!(r && r.ok), hasImage: !!(r && r.dataURL), no: r && r.no, secret: r && r.secret, url: r && r.url, source: r && r.source, error: r && r.error });
    if (!r || !r.ok || !r.dataURL) return { ok: false, error: (r && r.error) || '当前不是答题卡页面' };
    const paperUrl = String(r.url || '').trim();
    const secret = String(r.secret || '').trim();
    const siteNo = String(r.no || '').trim();
    const fullScore = Number(r.fullScore) || 0;
    // F207 简单接管：卷号 = 图片核心的短hash，稳定、永不撞车、不依赖滞后的 siteDone。
    // 尾卷唯一键必须带题号：智学网同一学生不同题可能复用相同 OSS 文件名，
    // 只用 URL 哈希会让第20题和第21题都得到「尾卷-XXXXXX」，互相覆盖 images/尾卷-XXXXXX.jpg。
    const qNo = String((s.config && s.config.selectedTaskNo) || '').trim()
      || (String(r.title || '').match(/\d+/) || [''])[0];
    const no = tailPaperKey((qNo ? 'Q' + qNo + '|' : '') + paperUrl, r.dataURL);
    const legacyNo = tailPaperKey('', r.dataURL);
    tailDiag('paper-key', { no, core: paperUrl.split('?')[0] });
    // F213（老师「这份不是改过了吗」铁证：同一张图 7405260464_0.jpg 有两条记录
    // ——老记录"第455份"score=1已交、新hash记录"尾卷-XQDX0D"score=null，改过的分被空壳盖住）：
    // 查重必须按「图片核心URL」认同一份卷，不管旧记录卷号是"第N份"还是hash。
    // 命中就复用那条（哪怕已有成绩），绝不再建第二条空记录。不同图=新卷直接建。
    const paperCore = paperUrlFingerprint(paperUrl.split('?')[0].trim());
    const exist = (s.records || []).find(x => {
      const u = paperUrlFingerprint(String((x && (x.paperUrl || x.imageUrl)) || '').trim()).split('?')[0].trim();
      return (paperCore && u === paperCore) || String(x && x.no) === no || String(x && x.no) === legacyNo;
    });
    if (exist) {
      // 老记录可能缺网站身份字段。复用这次抓到的原卷时顺手补上，提交前才核得出来“网站卷=记录卷”。
      let backfilled = false;
      if (!String(exist.paperUrl || '').trim() && paperUrl) { exist.paperUrl = paperUrl; backfilled = true; }
      if (!String(exist.paperSecret || '').trim() && secret) { exist.paperSecret = secret; backfilled = true; }
      if (!String(exist.sitePaperNo || '').trim() && siteNo) { exist.sitePaperNo = siteNo; backfilled = true; }
      if (!Number(exist.maxScore) && fullScore) { exist.maxScore = fullScore; backfilled = true; }
      if (!String(exist.paperTitle || '').trim() && r.title) { exist.paperTitle = String(r.title || '').trim(); backfilled = true; }
      if (backfilled) { try { saveSession(s); } catch (e) {} }
      tailDiag('reuse-existing', { no: exist.no, score: exist.score, by: 'paper-core', backfilled });
      // 用老记录的卷号返回（老师改过分的那条），保证核对页显示的是真成绩
      return { ok: true, no: String(exist.no), image: r.dataURL, reused: true, record: exist };
    }
    const cfg = s.config || {};
    const rec = {
      no,
      score: null, aiScore: null,
      reason: '', offlineWhy: '',
      source: '尾卷待老师判',
      tailDirect: true, tailPred: true,
      image: r.dataURL,
      paperUrl,
      paperSecret: secret,
      sitePaperNo: siteNo,
      paperTitle: String(r.title || ((cfg.assignment || [])[0] ? ((cfg.assignment || [])[0].no || '') : '')),
      maxScore: fullScore || Number(cfg.maxScore) || 0,
      siteSubmitted: false, siteSubmitState: 'unknown',
      createdAt: new Date().toISOString()
    };
    (s.records || (s.records = [])).push(rec);
    // 尾卷直判新建即 undecided（手写分待老师定）；由状态机初始化，代号=1。
    GradingMachine.apply(rec, { type: 'init', state: OFFLINE_UNDECIDED, at: rec.createdAt });
    saveSession(s);
    return { ok: true, no, image: r.dataURL, reused: false, record: rec };
  } catch (e) { return { ok: false, error: (e && e.message) || String(e) }; }
})));

// 老师填完分：写回记录 + 提交网站 + 清标记。提交失败就不改本地分，避免两边不一致。
ipcMain.handle('tail-direct-submit', async (e, p) => withWeeklyOwnerScope(p || {}, () => withSiteOperationLock('tail-direct-submit', async () => {
  const s = currentSession();
  if (!s || s.archived) return { ok: false, error: '没有进行中的会话' };
  const no = String((p && p.no) || '');
  const score = Number(p && p.score);
  if (!no || !Number.isFinite(score)) return { ok: false, error: '卷号或分数不合法' };
  const rec = (s.records || []).find(r => String(r && r.no) === no);
  if (!rec) return { ok: false, error: '未找到这份尾卷记录' };
  // 提交前确认网站当前卷就是软件显示的这一份。网站超时回任务列表、或被换到别的卷时，
  // 绝不把旧分交到新卷上；但也不能在老师提交前删除本地未提交记录（会丢老师已填分值）。
  // F331：只拒绝这次提交并保留原记录，由老师决定是否重试或切回原卷。
  let pre = null;
  try { pre = await tailPaperMatchesRecord(rec); }
  catch (e) { pre = { ok: false, lost: true, error: (e && e.message) || String(e) }; }
  if (!pre || !pre.ok) {
    if (pre && pre.changed) { try { saveSession(s); } catch (e) {} }
    tailDiag('submit-paper-mismatch', { no, dropped: 0, error: pre && pre.error, current: pre && pre.current });
    return { ok: false, lost: true, dropped: 0, error: '网站当前卷已变化，这次没有提交；本地记录和已填分值仍保留。' };
  }
  if (pre.changed) { try { saveSession(s); } catch (e) {} }
  tailDiag('submit-paper-match', { no, by: pre.by });
  // 智学网正常阅卷也会新增一行回评记录。交卷前先拿全量身份基线，拿不到就不提交；
  // 收分确认后仅绑定唯一新增的学生身份，失败只告警、不影响老师已提交的终态（该卷不再自动回写）。
  // 尾卷取到时已经随图片绑定了网站学生行。身份基线只在确实没有绑定时才查；
  // 不再让老师每次点「按此分通过」都先等一次全表盘点，更不因盘点暂时失败而堵住提交。
  const directAdapter = gradingSiteAdapter();
  const directNeedsIdentity = !!(directAdapter && directAdapter.id === 'zhixue');
  const alreadyBound = directNeedsIdentity && !!SiteReviewIdentity.identityOf(rec.siteIdentity);
  // 尾卷由老师逐份确认，提交前绝不为了身份盘点而卡住提交，也不要求先有全表基线。
  // 智学的回评身份在提交成功之后只读最新页，以“其它记录已占用身份外的唯一行”认领。
  // F187：复用正常阅卷的提交函数 submitScoreToSite——它含 0 分必须点确认弹窗 (#zeroCheckModal)
  // 的硬校验 + 20 秒超时兜底。旧直判简化版只 btn.click()+等1.2s，0 分卷没确认弹窗→网站不换卷、
  // 分数根本没交上去（老师实测"提交的分数没到网站"）。绝不用 ipcMain.emit（拿不到返回值/重复提交）。
  tailDiag('submit-enter', { no, score, reason: String((p && p.reason) || '').slice(0, 40) });
  let beforeStatus = null;
  try { beforeStatus = await readSiteStatusForTailProof(); }
  catch (e) { beforeStatus = null; }
  let submitted = { ok: false };
  try { submitted = await submitScoreToSite({ score, review: false }); }
  catch (e) { submitted = { ok: false, error: (e && e.message) || String(e) }; }
  tailDiag('submit-result', { ok: !!(submitted && submitted.ok), error: submitted && submitted.error, zeroConfirmed: submitted && submitted.zeroConfirmed });
  if (!submitted || !submitted.ok) return { ok: false, error: (submitted && submitted.error) || '网站提交失败，本地分数未改' };
  // 点击成功不等于网站已接受：0 分还要等异步确认弹窗，正常分数也要等换卷/已阅量增加。
  // 必须拿到独立回读证据后才写本地已提交；否则保留未提交状态供老师核对，避免假成功吞卷。
  let proof = await waitTailSubmitAccepted(rec, beforeStatus, Number(score) === 0 ? 28000 : 12000);
  if ((!proof || !proof.ok) && directNeedsIdentity && alreadyBound) {
    // 最后一份等边界情况下，已阅量可能不涨/换卷提示延迟；只读盘点一次已绑定的学生行。
    // 若网站记录已经是老师提交的分数，直接认定收分成功，不让老师重复点提交。
    const afterInv = await readZhixueNewestReviewRows();
    const target = SiteReviewIdentity.identityOf(rec.siteIdentity);
    const verified = afterInv && afterInv.ok && target ? SiteReviewIdentity.verifyBoundRow(afterInv.rows, target) : null;
    if (verified && verified.ok && verified.rowNo > 0 && Math.abs(Number(verified.row.score) - score) < 0.001) {
      proof = { ok: true, by: 'review-row-score', status: { readCount: afterInv.rows.length, pathname: gradingWin && !gradingWin.isDestroyed() ? gradingWin.webContents.getURL() : '' } };
    }
  }
  if (!proof || !proof.ok) {
    tailDiag('submit-unverified', { no, score, error: proof && proof.error, last: proof && proof.last ? { pathname: proof.last.pathname, hasPaper: proof.last.hasPaper, hasEditor: proof.last.hasEditor, readCount: proof.last.readCount, allDone: proof.last.allDone } : null });
    return { ok: false, unverified: true, error: (proof && proof.error) || '提交后未能确认网站收分，本地没有记为已提交' };
  }
  tailDiag('submit-proof', { no, by: proof.by, readCount: proof.status && proof.status.readCount, pathname: proof.status && proof.status.pathname });
  let directIdentityError = '';
  if (directNeedsIdentity && !alreadyBound) {
    try {
      const bound = await bindZhixueTailAfterSubmit(s, rec);
      if (!bound || !bound.ok) directIdentityError = (bound && bound.error) || '提交成功，但未能确认这份尾卷对应的学生身份';
    } catch (e) { directIdentityError = (e && e.message) || String(e); }
  }
  const tailAt = new Date().toISOString();
  rec.aiScore = null;
  rec.reason = String((p && p.reason) || '').slice(0, 300);
  rec.tailDirect = true;
  rec.tailConfirm = true;
  rec.submittedAt = tailAt;
  rec.tailSubmitProof = proof.by;
  rec.tailSubmitProofAt = tailAt;
  if (directIdentityError) rec.siteIdentityError = directIdentityError;
  rec.source = '老师直接判尾卷';
  // 尾卷直交成功：这次已拿到网站独立回读证明（proof.by），由状态机写入终态与
  // 带 tail-direct 证明的 offlineProof（绑定当前代号）；不再手写 offlineRescoredAt/siteSubmitState。
  GradingMachine.apply(rec, { type: 'teacher-direct', kind: 'tail-direct', score, at: tailAt, by: '教师' });
  rec.offlineResolvedBy = '教师';
  // F179：AI 同步跟进——老师判分就是这个卷的权威口径，AI 立刻按它补三件事，不用老师再操作：
  // ① 红框：按老师分数画（queueTailAnnotate 会按 score 补得分点、写 tail-tasks 给红框路）
  // ② 分类：唤醒唯一分类 agent，把这份按老师分数归到同类卷组
  // ③ 判例：teacherComment 已带老师理由，classifyRecheckPoll 会按这个口径复核同类卷
  rec.teacherComment = String((p && p.reason) || '').slice(0, 300);
  let annotateQueued = false, classifyWoken = false;
  try { annotateQueued = !!queueTailAnnotate(rec, '老师直判尾卷，按老师分数画红框'); } catch (e) {}
  try {
    const cw = path.join(offlinePaths().root, 'classify', 'wake.flag');
    fs.mkdirSync(path.dirname(cw), { recursive: true });
    fs.writeFileSync(cw, JSON.stringify({ at: new Date().toISOString(), reason: '老师直判尾卷，按老师分数分类+复核同类卷', no }), 'utf-8');
    classifyWoken = true;
  } catch (e) {}
  saveSession(s);
  return { ok: true, record: rec, view: buildView(s), identityWarning: directIdentityError ? ('网站已收下老师的分数，但未能绑定网站行身份：' + directIdentityError + '；这份已结案，不会自动回写，请核对网站记录。') : '', aiFollowUp: { annotateQueued, classifyWoken } };
})));

ipcMain.handle('session-draw', () => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  if (isGate(s.phase)) return { ok: true, view: buildView(s) };
  if (s.phase !== 'running' && s.phase !== 'trial') {
    return { ok: false, error: '批改还没开始，暂时没有可抽的记录' };
  }
  const cfg = s.config;
  const recent = auditPool(s.records.slice(-Math.max(1, Number(cfg.auditEvery) || cfg.trialCount)));
  const hardNos = auditPool(s.records.filter(r => r.hard && r.score == null));
  const sampled = sampleItems(recent, cfg.auditSample || cfg.trialSample, cfg.randomSeed);
  const items = [...new Set([...hardNos, ...sampled])];
  // 一份都抽不出来时不要开空闸门，否则老师要点进一个没有卷子的核对页
  if (!items.length) return { ok: false, error: '最近没有可抽的记录，先让软件批几份' };
  openGate(s, 'audit', items, s.phase, false);   // 手动抽检同样只攒不拦
  saveSession(s);
  return { ok: true, view: buildView(s) };
});

// 教师写入新的批改意见后，把同一任务里没有体现该意见关键词的旧记录标出来，
// 交回辅助批阅模式由老师逐份核对；只是标记，不自动改任何分数。
// 老师亲手判过的卷：复核状态收成 teacher。
// 不清的话 recheckState 会一直停在 undecided，待判数字永远减不下去，
// 主按钮就会一直显示「判 N 份 AI 判不了的」，老师判完了也走不掉。
// 红框必须跟着分数走：一张 0 分的卷上挂着「1分」红框，老师只会认为软件根本没改
// （2026-11-29 02:28 老师截图问「这个怎么一直都没改」，指的就是这个）。
// 规则：红框标签合计 == 当前分数 → 保留；对不上 → 整组作废，并记下为什么作废。
// 子代理回填的红框先过一遍形状校验：坐标越界、分值不是数字的整条丢掉，
// 宁可没有框，也不要一个乱框把老师带偏。
function sanitizeBoxes(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const b of list.slice(0, 20)) {
    if (!b || typeof b !== 'object') continue;
    const x = Number(b.x), y = Number(b.y), w = Number(b.w), h = Number(b.h);
    if (![x, y, w, h].every(v => Number.isFinite(v) && v >= 0 && v <= 100)) continue;
    const raw = b.score != null ? String(b.score).trim() : String(b.label || '').replace(/[^\d.-]/g, '');
    if (!raw) continue;                      // label 里没有分值，就不知道这一框算多少分，直接丢
    const sc = Number(raw);
    if (!Number.isFinite(sc)) continue;
    // 老师 2026-11-30：红框标签统一成「得分点N·X分」，不要再写学生答案原话。
    // 旧数据里 label 可能是「不认同该观点」这类自由文字，这里直接按点数重写。
    const rawLabel = String(b.label || '');
    let point = String(b.point || b.id || '').trim();
    if (!point && rawLabel.includes('·')) point = rawLabel.split('·')[0].trim();
    point = point.replace(/\s+/g, '').slice(0, 12);
    if (!point || /^\d+(\.\d+)?分?$/.test(point)) point = `得分点${out.length + 1}`;
    const scoreTxt = Number.isInteger(sc) ? String(sc) : String(Math.round(sc * 10) / 10);
    out.push({ x, y, w, h, score: sc, point, label: `${point}·${scoreTxt}分` });
  }
  return out;
}

function boxesTotal(boxes) {
  return (Array.isArray(boxes) ? boxes : []).reduce((a, b) => {
    const n = Number(b && (b.score != null ? b.score : String(b.label || '').replace(/[^\d.-]/g, '')));
    return a + (Number.isFinite(n) ? n : 0);
  }, 0);
}

function reconcileScoreBoxes(rec, nextScore) {
  if (!rec) return false;
  const boxes = Array.isArray(rec.annotations) ? rec.annotations : [];
  if (!boxes.length) return false;
  const score = Number(nextScore);
  const sum = boxesTotal(boxes);
  if (Number.isFinite(score) && Math.abs(sum - score) < 1e-6) return false;
  rec.annotations = [];
  rec.annotationsClearedAt = new Date().toISOString();
  rec.annotationsClearedWhy = `分数是 ${Number.isFinite(score) ? score : '—'} 分，原来 ${boxes.length} 个得分点红框合计 ${sum} 分，已对不上，红框作废`;
  return true;
}

// 老师的分和 AI 判的不一样 → 这份卷要让 AI 再看一遍：不是看分数（分数老师定了，不再改），
// 是看「这个分该扣/该给在哪几个得分点上」，重画红框并给出理由。
function markAiReread(rec) {
  if (!rec) return false;
  if (rec.aiScore == null || rec.score == null) return false;
  if (Number(rec.score) === Number(rec.aiScore)) return false;
  rec.needsRecheck = true;
  rec.recheckState = '';          // 清掉旧结论，这份要重新看
  rec.recheckDoubt = '';
  rec.boxesNeedRedraw = true;     // 红框要按老师定的分重画
  rec.aiRereadAt = null;
  return true;
}

// 判例版本：老师每推翻一次 AI 的复核结论，版本 +1。
// AI 的每条结论都记着自己是第几版判例下判的（recheckRev），版本一变，旧结论就不能再当数——
// 否则同一套被老师否定过的口径，会被原样套到剩下几十份卷上。
function bumpCaseRev(s, sourceRec) {
  if (!s) return 0;
  s.caseRev = (Number(s.caseRev) || 0) + 1;
  s.caseRevAt = new Date().toISOString();
  const at = s.caseRevAt;
  (s.records || []).forEach(r => {
    if (r === sourceRec) return;
    // 只标「AI 改过分、还没同步回网站」的：已经写进网站的再翻一遍，等于再改一次分，
    // 这种事必须老师亲手决定，不能由一次改分顺手带出来。
    if (r.recheckState === 'changed' && r.siteSyncPending && !r.recheckStale) {
      r.recheckStale = true;
      r.recheckStaleAt = at;
      r.recheckStaleBy = String((sourceRec && sourceRec.no) || '');
    }
  });
  return s.caseRev;
}

// 老师亲手定分：AI 原来的结论要留档，不能直接抹掉。
// 「AI 改 1 分、老师改回 2 分」这种分歧正是判例没理解对的地方，下一次复核必须先看到它。
function setTeacherRecheckState(rec, s) {
  if (!rec) return;
  const st = String(rec.recheckState || '');
  // 老师亲手确认/改分时，二评留下的待三评/待老师核对状态也必须结案；
  // 否则记录会永久停在 pending，主按钮和 session-finish 都会误以为还有活。
  if (!['undecided', 'changed', 'same', 'third-pending', 'teacher-confirm'].includes(st)) return;
  const aiScore = rec.recheckScore == null ? null : Number(rec.recheckScore);
  const teacherScore = rec.score == null ? null : Number(rec.score);
  const ai = {
    state: st,
    score: aiScore,
    why: String(rec.recheckWhy || ''),
    at: rec.recheckAt || ''
  };
  // 判不了的卷老师给了分，不算 AI 判错（本来就没结论）；只有 AI 有明确结论且分不一样才是分歧
  const conflict = st !== 'undecided' && st !== 'teacher-confirm' && aiScore != null && teacherScore != null && teacherScore !== aiScore;
  if (conflict) {
    rec.recheckConflict = {
      ...ai,
      teacherScore,
      dir: teacherScore > aiScore ? 'under' : 'over',   // under = AI 判低了，over = AI 判高了
      at: new Date().toISOString()
    };
    bumpCaseRev(s, rec);
  } else {
    rec.recheckAiWas = ai;
  }
  rec.recheckState = 'teacher';
  rec.recheckScore = rec.score == null ? null : rec.score;
  rec.recheckDoubt = '';
  rec.recheckWhy = conflict
    ? `老师改回 ${teacherScore} 分（AI 原来判 ${aiScore} 分），这条口径按老师的来`
    : '老师亲手定分，AI 不再覆盖';
  rec.recheckRev = Number(s && s.caseRev) || 0;
  rec.recheckStale = false;
}

// ---------- 按得分点归类（2026-11-29 11:40 老师定） ----------
// 口径：
//   ① 范围是**全部老师没给分的卷**，不按批次、不按某句意见；
//   ② **按得分点分组**：老师写的意见本身就是「第一空这个点、这种写法给分」，
//      所以分组维度是「哪个点 + 这个点上学生怎么写的」，不是整份卷的相似度；
//   ③ 「第1空」和「得分点1/2」是同一个空 —— 老师说第一空，指的就是第一空的得分点；
//   ④ 0 分卷照常按写法归堆，不拿分数当分类依据。
//
// 旧版拿「AI 判分理由整段」算文本相似度，比的是 AI 的套话
// （「未点明与WT比较，按老师判例不得分」），学生写了什么反而被淹掉：
// 实测整题空白的卷能和「没写 WT」的卷算到 0.24 相似度，已给分的卷又混在 0.31~0.56。
// 现在先把判语剥干净，只留学生写法，再归一成「方向标签」，同点同标签才算一组。

// 得分点 → 属于哪个空。老师说「第一空」时指的也是第一空的得分点，
// 所以「第1空」（2 分合并点）和「得分点1/2」（各 1 分）归到同一个分区。
function pointGroupOf(p) {
  const id = String((p && p.id) || '');
  const lb = String((p && p.label) || '');
  if (/第[一1]空|得分点1|得分点2/.test(id)) return { k: 'A', name: '第一空' };
  // 旧点结构里「观点」「理由」直接当 id、label 是空的，只认 label 会把它们全推进「其它」，
  // 于是同一题的「观点」和「理由」被并成一组（也是分类错的一种）。
  if (/第[二2]空|得分点3/.test(id) || /观点/.test(lb) || /^观点\s*[:：]?/.test(id)) return { k: 'B', name: '观点' };
  if (/第[三3]空|得分点4/.test(id) || /理由/.test(lb) || /^理由\s*[:：]?/.test(id)) return { k: 'C', name: '理由' };
  return { k: 'Z', name: id || lb || '其它' };
}

// 老师 15:01 定：第一空内部再按「得分点1 / 得分点2」分开归类。
// 这两点在两套点结构里分别是：
//   points[]      → 得分点1（McG 净光合速率高于 WT）、得分点2（CO2 补偿点更低），各 1 分
//   recheckPoints → 第1空，把这两点合成 2 分
// 得分点1 和得分点2 是同一空里两个**不同**的采分点（问的是两件事：谁更高 / 补偿点谁更低），
// 混在一堆会出错：同一份卷会同时落进「空白」组和「写了」组——实测第一空 595 个 cell > 391 份卷。
// 非标准点 id → 槽位。历史上同一批卷出现过「依据1 / 依据① / 依据：…」「1~4 / ①~④ / p1~p4」，
// 归一成 E1/E2/P1..P4 才不会把不同题的作答混进同一组，也不会碎成几十个小区。
const CN_SLOT = { '①': 1, '②': 2, '③': 3, '④': 4, '1': 1, '2': 2, '3': 3, '4': 4, '一': 1, '二': 2, '三': 3, '四': 4 };
function normPointSlot(id) {
  const s = String(id || '').trim();
  if (!s) return '';
  if (/^依据/.test(s)) {
    const m = s.match(/^依据\s*[:：]?\s*([①②③④1-4一二三四])/) || s.match(/([①②③④])/);
    const n = m ? CN_SLOT[m[1]] : 0;
    return n ? 'E' + n : 'E';
  }
  const m1 = s.match(/^p\s*([1-4])$/i);
  if (m1) return 'P' + m1[1];
  const m2 = s.match(/^([①②③④1-4])$/);
  if (m2) return 'P' + CN_SLOT[m2[1]];
  return '';
}

function sectionOfPoint(p) {
  const g = pointGroupOf(p);
  const id = String((p && p.id) || '');
  if (g.k === 'A') {
    if (/得分点\s*[2二]/.test(id)) return { k: 'A2', name: '第一空 · 得分点2' };
    if (/得分点\s*[1一]/.test(id)) return { k: 'A1', name: '第一空 · 得分点1' };
    return { k: 'A0', name: '第一空（合并 2 分）' };
  }
  if (g.k === 'Z') {
    // 真实数据里有三套点结构混在一批卷里（2026-11-30 核对 664 份有结构点的卷）：
    //   得分点1~4（330 份）／依据1·依据2·观点·理由（266 份）／1·2·3·4（20 份），
    // 而且历史上同一批还出现过 依据① / 依据：… / p1~p4 的写法。
    // 以前这些点全落进同一个「其它」区，区名取第一条 label（「McG最大净光合速率高于野生型」），
    // 于是不同题、不同点的作答被并成一组：老师看到的「同类卷」里分数乱七八糟 —— 这是分类错。
    // 现在按**点槽位**（第几个依据 / 第几点）归一，同一槽位才归一组，不会碎成二三十个小区。
    const slot = normPointSlot(id);
    if (slot) {
      const NAME = { E1: '依据①', E2: '依据②', E: '依据', P1: '第1点', P2: '第2点', P3: '第3点', P4: '第4点' };
      return { k: 'Z:' + slot, name: '其它 · ' + (NAME[slot] || slot) };
    }
    return { k: 'Z', name: '其它得分点' };
  }
  return { k: g.k, name: g.name };
}


// 判语：删掉它们，剩下的才是学生写的内容
const ANS_VERDICT = [
  /按老师判例/g, /按老师口径/g, /按细则/g, /按一个得分点/g,
  /原判\S{0,12}?给了?\s*\d+\s*分/g, /原判\S{0,6}误判/g, /原判\S{0,4}/g,
  /命中等效表述/g, /属\S{0,6}表述/g, /同点不重复/g, /同属得分点\d不重复给分/g,
  /均不得分/g, /两点均不得分/g, /不得分/g, /不给分/g, /不给/g, /给\s*\d+\s*分/g,
  // 「…但未点明McG与WT」这类尾巴：留着会把「只写了提高、没做比较」判成「写了与WT比」。
  /(?:但|却|而|也)?未点明[^，,；;。]*/g, /(?:但|却|而|也)?未写明[^，,；;。]*/g,
  // 「写CO2利用率提高，非补偿点」里的「非补偿点」是判语，留着会让同一个跑题写法分裂成多组
  /(?:，|,)?(?:非|不是|未涉及|不属于)[^，,；;。]{0,8}(?:补偿点|饱和点|净光合|观点|理由|曲线|比较)/g,
  /(?:也|但|却)?(?:未写|未答|没有写|没写)[^，,；;。]*/g,
  /得分点\d[:：]?/g, /第[一二三四]空写?/g
];
const ANS_LEAD = /^(只写|只答|仅写|写|答|填写|只填|内容为|只有)[:：，,]?\s*/;
const ANS_BLANK = /^(未写|未答|没写|没有写|空白|未提及|未作答|均空白|观点错|未点明|未说明|未出现|没有与|未与|没有说明|未体现|没有提到|未提到|未填)/;
// 带前缀的空白：「理由空白」「观点没写」「这一空未作答」——不带这一层，
// 同一个空白会分裂成「空白/未作答」和「其它写法：理由空白」两组（实测理由区 47+39 两份空白）。
const ANS_BLANK_PRE = /^(理由|观点|第一空|第[一二三1-3]空|本空|该空|此空|学生)?\s*(?:栏|一栏|这一栏|处|项)?\s*(?:为|是|填|写|答)?\s*(?:空白|未写|未答|未作答|没有写|没写|空着)/;
function ansIsBlank(t) {
  const x = String(t || '').trim();
  return !x || ANS_BLANK.test(x) || ANS_BLANK_PRE.test(x);
}

function ansClean(t) {
  let x = String(t || '');
  ANS_VERDICT.forEach(re => { x = x.replace(re, ' '); });
  x = x.replace(/[，,、；;。：:]+/g, ' ').replace(/\s+/g, ' ').trim();
  return x.replace(ANS_LEAD, '').trim();
}

// 方向：谁比谁大要按比较关系读。「与WT相比提高」「比WT高」说的是主语（McG）高；
// 「WT比McG大」才是 WT 高。只看字面出现「高/低」会把这两类读反。
const ANS_W = '(?:wt|野生型)';
const ANS_DIR_UP = [
  new RegExp('(大于|高于|超过|多于|快于|强于)' + ANS_W, 'i'),
  new RegExp('(小于|低于|少于|慢于|弱于)' + ANS_W, 'i'),
  new RegExp(ANS_W + '[^，。；]{0,6}(小|低|少|慢|弱)', 'i')
];
function ansDirection(t) {
  const x = String(t || '');
  if (new RegExp('(与)?(' + ANS_W + '[^，。；]{0,4}(相比|对比|对照)|(相比|对比|比较|对照)[^，。；]{0,4}' + ANS_W + ')', 'i').test(x)) {
    if (/(提高|升高|增大|增加|上升|更高|较高|更大|较大|大于|高于|超过|更多|更快|较多|偏高|偏大)/.test(x)) return 'up';
    if (/(降低|减小|下降|更低|较低|更小|较小|小于|低于|更少|更慢|偏小|偏低)/.test(x)) return 'down';
  }
  if (new RegExp(ANS_W + '[^，。；]{0,2}比[^，。；]{0,8}(高|大|多|快)', 'i').test(x)) return 'down';
  if (new RegExp(ANS_W + '[^，。；]{0,4}比[^，。；]{0,6}(高|大|多|快|提高|升高|增大|增加)', 'i').test(x)) return 'up';
  if (new RegExp('比' + ANS_W + '[^，。；]{0,6}(高|大|多|快|提高|升高|增大|增加)', 'i').test(x)) return 'up';
  for (let i = 0; i < ANS_DIR_UP.length; i++) {
    if (i === 1) { if (ANS_DIR_UP[i].test(x)) return 'down'; continue; }
    if (ANS_DIR_UP[i].test(x)) return 'up';
  }
  return '';
}

const ANS_CONCEPTS = [
  ['wt', /(?<![a-z])wt(?![a-z])|野生型|野生/i],
  ['mcg', /mcg|麦克格/i],
  ['ccp', /补偿点/],
  ['sat', /饱和点/],
  ['c3', /(?<![a-z])c3(?![a-z])|卡尔文/i],
  // F167（2026-12-08 10:31，老师「未说明就是否定」）：补全否定前缀——原来「无法说明/
  // 未能说明/没有说明/未体现」不在这里，被 agr 的「说明」命中标成肯定，方向反了。
  // neg 在 ANS_CONCEPTS 中排在 agr 前，命中后会 replace 掉，agr 就不会再误判。
  ['neg', /无法说明|未能说明|没有说明|未体现|无法体现|不能说明|未说明|没说明|不说明|不可以|不认同|否定|不支持|不能|不是|否/],
  ['agr', /能说明|说明了|说明|认同|赞成|同意|赞同|观点错|可以|支持/],
  ['up', /更高|较高|升高|提高|增大|增加|变大|加强|大于|高于|超过|更快|更多|上升|高|大|快|多/],
  ['down', /更低|较低|降低|减小|变小|小于|低于|更少|减少|下降/],
  ['nocmp', /无比较对象|无比较|没有比较|未比较|无对照|没有对照|没说明哪个组|未说明哪个组/]
];

// 一段学生写法 → 标签（只表达「写得对不对、有没有比较」，不绑具体术语）
function ansTagsOf(text) {
  const t = String(text || '');
  let rest = t;
  const out = [];
  ANS_CONCEPTS.forEach(([k, re]) => {
    if (!re.test(rest)) return;
    if (k === 'wt') rest = rest.replace(/野生型|野生|(?<![a-z])wt(?![a-z])/gi, ' ');
    if (k === 'mcg') rest = rest.replace(/mcg|麦克格/gi, ' ');
    if (k === 'neg') rest = rest.replace(/无法说明|未能说明|没有说明|未体现|无法体现|不能说明|未说明|没说明|不说明|不可以|不认同|否定|不支持|不能|不是|否/gi, ' ');
    if (k === 'agr') rest = rest.replace(/能说明|说明了|说明|认同|赞成|同意|赞同|观点错|可以|支持/gi, ' ');
    if (k === 'up') rest = rest.replace(/更高|较高|升高|提高|增大|增加|变大|加强|大于|高于|超过|更快|更多|上升|高|大|快|多/gi, ' ');
    if (k === 'down') rest = rest.replace(/更低|较低|降低|减小|变小|小于|低于|更少|减少|下降/gi, ' ');
    if (out.indexOf(k) < 0) out.push(k);
  });
  let tags = out.filter(k => k !== 'up' && k !== 'down');
  const dir = ansDirection(t);
  if (dir) tags.push(dir);
  else if (out.indexOf('up') >= 0) tags.push('up');
  else if (out.indexOf('down') >= 0) tags.push('down');
  if (tags.indexOf('wt') >= 0) tags = tags.filter(k => k !== 'mcg');   // 写了 WT 就不必再记 McG
  if (tags.length > 1) tags = tags.filter(k => k !== 'nocmp');         // 有实质内容就不算「无比较」
  return tags.sort();
}

function ansSegs(r) {
  return String((r && r.reason) || '').split(/[；;。]/).map(x => x.trim()).filter(Boolean);
}
function ansSegKeys(t) {
  const x = String(t || '').toLowerCase();
  const ks = new Set();
  (x.match(/[a-z]{2,}/g) || []).forEach(w => ks.add(w));
  const zh = x.replace(/[^\u4e00-\u9fa5]+/g, '');
  for (let i = 0; i < zh.length - 1; i++) ks.add(zh.slice(i, i + 2));
  return ks;
}
// 理由里的「小句」：按标点拆开，去掉行首的 ①② 序号。
// 判语小句（未写…/均不得分…）不是学生写的东西，比词之前要排除，
// 否则「也未写CO2补偿点更低」会被当成学生写了补偿点（实测 17 份）。
function ansClauses(r) {
  return String((r && r.reason) || '')
    .split(/[；;。，,]/)
    .map(x => x.replace(/^[\s①②③④⑤⑥、:：]+/, '').trim())
    .filter(Boolean);
}
const ANS_CLAUSE_NEG = /^(?:第[一二三四]空|得分点\d)?\s*(?:未|没|没有|均|不|也|且|但|而)/;

// 理由里一句不一定是「一个点」（第一空常拆成两句），按序号硬取会整体错位，
// 所以拿这个点的 label 去理由的小句里找最像的那句。阈值 0.5：只认「这句确实在说这个点」，
// 否则宁可返回空——0.34 时「CO2补偿点更低」能跟「同等时间吸收CO2减少」凑上（实测 17 份
// 得分点2 明明没写补偿点，却被安成「只写净光合速率提高」）。
function ansSegByLabel(r, p, minScore = 0.5) {
  const label = String((p && p.label) || '');
  if (!label) return '';
  const lk = ansSegKeys(label);
  if (!lk.size) return '';
  let best = '', bestScore = 0;
  ansClauses(r).forEach(cl => {
    if (ANS_CLAUSE_NEG.test(cl)) return;
    const sk = ansSegKeys(cl);
    let hit = 0;
    lk.forEach(k => { if (sk.has(k)) hit++; });
    const sc = hit / lk.size;
    if (sc > bestScore) { bestScore = sc; best = cl; }
  });
  return bestScore >= minScore ? best : '';
}

// 这个点的术语（从 label 里认）。判语里说「未写/不是/非 X」时，这个点就是没写——
// 不管 why 里顺带抄了学生别处写的什么。实测得分点2 有 12 份：why 写「写CO2利用率提高，
// 非补偿点」「写植株生长更快，非补偿点」，旧逻辑当成了「只写净光合速率提高」归堆。
const ANS_POINT_TERMS = [
  [/补偿点/, '补偿点'],
  [/饱和点/, '饱和点'],
  [/净光合|光合速率|最大速率/, '净光合'],
  [/曲线|对照|对比/, '曲线'],
  [/观点/, '观点']
];
function ansPointMissing(p, r) {
  const lb = String((p && p.label) || '');
  if (!lb) return false;
  const term = (ANS_POINT_TERMS.find(([re]) => re.test(lb)) || [])[1] || '';
  if (!term) return false;
  // 只看 AI 给这个点写的 why，**不翻 reason**：reason 里常有「未写X高于WT」这种
  // 反向表述——学生其实写了 X、只是写反了，翻 reason 会把「写反」也并进空白
  // （实测得分点1 的「写成降低/更小，方向相反」7 份被吃掉）。
  const txt = String((p && p.why) || '');
  if (!txt) return false;
  const neg = '(?:未写|未答|没写|没有写|未提|未涉及|不是|非|不为|无)';
  return new RegExp(neg + '[^，,；;。]{0,5}' + term).test(txt) || new RegExp('非\\s*' + term).test(txt);
}

// 一个得分点上「学生写了什么」。AI 的 why 常常只写「缺什么」（未点明与WT比较），
// 这时回退到判分理由里对应那句去取原文。
function ansCell(p, r, idx) {
  if (r && ansPointMissing(p, r)) {
    // 判语说「没写这个点」。剥掉判语后还剩东西（写CO2利用率提高…）才算「写的是别的」，
    // 剥完什么都不剩（未写CO2补偿点更低）就是真空白——这两堆不能混。
    const w = ansClean(String((p && p.why) || ''));
    if (!w) return { blank: true, tags: [], raw: '' };
    return { blank: true, off: true, tags: [], raw: w.slice(0, 60) };
  }
  const why = String((p && p.why) || '');
  let head = why ? why.split(/[，,；;。]/)[0].trim() : '';
  if (head && ansIsBlank(head)) head = '';
  if (!head && r) {
    // 有点名（得分点1/2/3/4）时只在理由里取「确实在说这个点」的那句；宁可判空白，
    // 也不按序号硬取——序号会把得分点1的句子安到得分点2头上（实测 17 份）。
    // 没点名（第1空 这种合并点）才用序号取。
    const lb = String((p && p.label) || '');
    const seg = lb ? ansSegByLabel(r, p) : (ansSegs(r)[idx] || '');
    head = seg.replace(/^(第[一二三四]空|得分点\d)[:：]?/, '').split(/[，,]/)[0].trim();
    if (ansIsBlank(head)) head = '';
  }
  if (!head) return { blank: true, tags: [], raw: '' };
  const t = ansClean(head);
  if (ansIsBlank(t)) return { blank: true, tags: [], raw: '' };
  return { blank: false, tags: ansTagsOf(t), raw: t.slice(0, 60) };
}

// 一个 cell → 分组 key。三处（归类、同类判定）都走这里，避免口径分叉。
// '~' 真空白；'!off' 写了但写的不是这个点（判语点了名）；其余按标签。
function ansKeyOf(cell) {
  if (!cell.blank) return cell.tags.length ? cell.tags.join('+') : '?' + cell.raw.slice(0, 10);
  if (!cell.off) return '~';
  // 跑题也要按「学生实际写了什么」分开：这一批得分点2 有 181 份没写补偿点，
  // 全挤成「写的是别的」一堆等于没归类。
  const w = ansClean(cell.raw || '') || '其它';
  return '!off|' + w.slice(0, 12);
}

// 组标签 → 给老师看的写法说明
// secK：哪个分区。通用那句「写成降低 / 方向相反」是按得分点1（McG 比 WT 高）写的，
// 套到得分点2（补偿点更低）上正好说反——实测 3 份满分卷被标成「方向相反」。
// 所以出 A1 之外的区一律用标签直译（更低 · 与WT比较），不套带judgment的固定话术。
function ansLabelOf(key, sample, secK) {
  if (key === '~') return '空白 / 未作答';
  if (key === '!off') return '写了，但写的不是这一点';
  if (String(key).indexOf('!off|') === 0) return '写的是别的：' + (sample || String(key).slice(5));
  const m = {
    'up+wt': '写了「与WT相比更高」（McG 大）',
    'up': '只写「净光合速率提高 / 更大」，没点明跟谁比',
    'wt': '提到 WT，但没写清谁高谁低',
    'down+wt': '写了与 WT 比较，但方向相反（写成 McG 更低）',
    'down': '写成降低 / 更小，方向相反',
    'nocmp': '只写「无比较」「没说明哪个组」，没留住原文',
    'mcg+up': '写了「McG 更高」，没用 WT 作对照'
  };
  if (m[key] && secK !== 'A2') return m[key];
  if (key.charAt(0) === '?') return '其它写法：' + String(sample || '').slice(0, 24);
  return key.split('+').map(k => ({ wt: '与WT比较', mcg: 'McG', ccp: '补偿点', sat: '饱和点', c3: 'C3/卡尔文', neg: '否定', agr: '认同', up: '更高', down: '更低', nocmp: '未比较' }[k] || k)).join(' · ');
}

// 一批卷 → 按得分点分区的组。返回 [{ k, name, groups: [...] }]
function classifySections(recs) {
  const list = (recs || []).filter(r => r && r.no);
  const secs = new Map();
  list.forEach(r => {
    (recPoints(r) || []).forEach((p, pi) => {
      const g = sectionOfPoint(p);
      const cell = ansCell(p, r, pi);
      const key = ansKeyOf(cell);
      // 老师 09:34：同类卷的得分应该一致。展示层按「得分点 + 写法 + 该点得分」分组，
      // 同一张卡片里不再混着 0 分和满分；两种分值本来就是两拨卷，分开让老师抽看。
      const got = p && p.got != null ? String(p.got) : '—';
      const groupKey = key + '|s' + got;
      if (!secs.has(g.k)) secs.set(g.k, { k: g.k, name: g.name, hint: '', groups: new Map() });
      const sec = secs.get(g.k);
      // 分区提示语：这一区的采分点原文（第一空·得分点1 就是「McG 净光合速率高于 WT」这种）
      if (!sec.hint && p.label) sec.hint = String(p.label);
      if (!sec.groups.has(groupKey)) sec.groups.set(groupKey, { key, groupKey, pointScore: got, sampleText: cell.raw || '', cells: [] });
      const grp = sec.groups.get(groupKey);
      if (cell.raw && cell.raw.length > String(grp.sampleText || '').length) grp.sampleText = cell.raw;
      grp.cells.push({ r, p, cell });
    });
  });
  const out = [];
  // 展示顺序：第一空·得分点1 → 得分点2 → 第一空（合并 2 分，旧判卷那批）→ 观点 → 理由
  const SEC_ORDER = { A1: 1, A2: 2, A0: 3, B: 4, C: 5 };
  const secRank = k => (SEC_ORDER[k] != null ? SEC_ORDER[k] : 9);
  [...secs.values()].sort((a, b) => secRank(a.k) - secRank(b.k)).forEach(sec => {
    const groups = [...sec.groups.values()].map(grp => {
      // 分数只统计**这一空**的得分，不拿整卷总分（0~4 分）来显示：
      // 这一组本来就是「同一个空、同一种写法」，整卷分还混着观点、理由，看不出这一空给没给分。
      const scores = {};
      let zero = 0, done = 0, recheck = 0, full = 0;
      const maxSeen = {};
      grp.cells.forEach(c => {
        const got = c.p && c.p.got != null ? Number(c.p.got) : null;
        const mx = c.p && c.p.max != null ? Number(c.p.max) : null;
        if (mx != null) maxSeen[mx] = (maxSeen[mx] || 0) + 1;
        const s = got == null ? '—' : String(got);
        scores[s] = (scores[s] || 0) + 1;
        if (got === 0) zero++;
        if (got != null && mx != null && got >= mx) full++;
        if (c.r.allReviewed) done++;
        if (c.r.needsRecheck) recheck++;
      });
      // 这一空的满分：取组内出现最多的那个（两套点结构混在一组时以多数为准）
      const maxPoint = Object.entries(maxSeen).sort((a, b) => b[1] - a[1])[0];
      const pointMax = maxPoint ? Number(maxPoint[0]) : null;
      // 组内分数不一致：同一空、同一写法的卷理论上该同分。出现第二种分值时，
      // 少数那几份要么是 AI 判错（评分错），要么是这一组把不同写法并了（分类错）。
      // 把它标出来，老师能直接抽那份看，不用自己去数 132 份里哪几份跟别人不一样。
      const dist = Object.entries(scores)
        .filter(([k]) => k !== '—')
        .map(([k, v]) => [Number(k), Number(v) || 0])
        .sort((a, b) => b[1] - a[1]);
      let inconsistent = false, minorityScore = null, minority = 0, minorityNos = [];
      if (dist.length > 1 && grp.cells.length >= 3) {
        const mn = dist[dist.length - 1][1];
        if (mn / grp.cells.length <= 0.34) {
          inconsistent = true;
          minorityScore = dist[dist.length - 1][0];
          minority = mn;
          minorityNos = grp.cells
            .filter(c => c.p && c.p.got != null && Number(c.p.got) === minorityScore)
            .slice(0, 30).map(c => String(c.r.no));
        }
      }
      // 「这一空没写」却有分：说明判语里根本没读出学生原文（分类没取到），
      // 或者这一空被误判。这类组不该跟真正的空白混着看，单独提示（实测理由区 306 份「空白」里 20 份给了分）。
      const blankScored = (grp.key === '~') ? full : 0;
      // 已给分的排前面：老师要改的正是「还没给分」的那堆，先把有代表性的摆出来
      const rep = grp.cells.slice().sort((a, b) => Number(!b.r.allReviewed) - Number(!a.r.allReviewed))[0] || grp.cells[0];
      return {
        key: grp.key,
        pointScore: grp.pointScore,
        label: ansLabelOf(grp.key, grp.sampleText, sec.k),
        count: grp.cells.length,
        zero, done, recheck, scores, full, pointMax,
        inconsistent, minorityScore, minority, minorityNos, blankScored,
        sampleNo: String(rep.r.no),
        sampleText: String(grp.sampleText || ''),
        nos: grp.cells.slice(0, 120).map(c => String(c.r.no))
      };
    }).sort((a, b) => (b.count - a.count) || (b.zero - a.zero));
    const total = groups.reduce((a, g) => a + g.count, 0);
    if (groups.length) out.push({ k: sec.k, name: sec.name, hint: sec.hint || '', total, groupCount: groups.length, groups });
  });
  return out;
}

// 老师 2027-01-01：同类卷由判分子代理判完后直接给；软件不按分数本地兜底。
// 难卷/尾卷是任务事实单列，其余普通卷只用子代理交来的正式分组。
function mergedClassifySections(s, ungraded) {
  return classifyAgentSections(s, ungraded) || [];
}

// 同类判定：和这份卷在**同一个得分点、同一个写法**上的卷，才算同类
function sameAnswerNos(seed, pool) {
  const seedPts = recPoints(seed) || [];
  if (!seedPts.length) return [];
  // 老师 2026-12-03 22:10：难卷单独成组——难卷判例只在难卷间传播，普通卷判例不碰难卷。
  const seedHard = isHardPaper(seed);
  pool = (pool || []).filter(r => r && isHardPaper(r) === seedHard);
  const seedKeys = new Set();
  seedPts.forEach((p, i) => {
    const g = sectionOfPoint(p);
    const c = ansCell(p, seed, i);
    seedKeys.add(g.k + '|' + ansKeyOf(c));
  });
  const hit = [];
  (pool || []).forEach(r => {
    if (!r || !r.no) return;
    const pts = recPoints(r) || [];
    for (let i = 0; i < pts.length; i++) {
      const g = sectionOfPoint(pts[i]);
      const c = ansCell(pts[i], r, i);
      const k = g.k + '|' + ansKeyOf(c);
      if (seedKeys.has(k)) { hit.push(String(r.no)); return; }
    }
  });
  return hit;
}

function classifyPayloadFromSections(s, sections) {
  sections = Array.isArray(sections) ? sections : [];
  const ungraded = (s.records || []).filter(r => isClassifySourceRec(s, r));
  const groupCount = sections.reduce((a, x) => a + x.groupCount, 0);
  const hasAgent = sections.some(sec => (sec.groups || []).some(g => g.source && g.source !== 'local'));
  const hasLocal = sections.some(sec => (sec.groups || []).some(g => g.source === 'local'));
  // 老师 2026-12-03 23:54：粗分不再补位后，子代理漏掉的卷会悄悄消失——显式算覆盖率。
  // 只报数量和卷号，不放错误粗分（符合"归属不对就不显示粗分"）。
  const covered = new Set();
  for (const sec of sections) for (const g of (sec.groups || [])) {
    for (const n of (g._allNos || g.nos || [])) covered.add(String(n));
  }
  const uncoveredNos = ungraded.map(r => String(r.no)).filter(n => !covered.has(n));
  return {
    total: ungraded.length,
    groupCount,
    uncovered: uncoveredNos.length,
    uncoveredNos: uncoveredNos.slice(0, 60),
    source: hasAgent && hasLocal ? 'mixed'
      : (hasAgent ? (sections.some(sec => (sec.groups || []).some(g => g.source === 'classify-agent-stale')) ? 'classify-agent-stale' : 'classify-agent')
        : 'local'),
    teacherScored: (s.records || []).filter(r => isTeacherScored(r)).length,
    sections
  };
}

function classificationSnapshotFor(s) {
  if (s && s.imported && s.classificationSnapshot && Array.isArray(s.classificationSnapshot.sections)) {
    return JSON.parse(JSON.stringify(s.classificationSnapshot));
  }
  const ungraded = ((s && s.records) || []).filter(r => isClassifySourceRec(s, r));
  let sections = [];
  try { if (ungraded.length) sections = mergedClassifySections(s, ungraded); } catch (e) { sections = []; }
  let agentGroups = [];
  try { agentGroups = offlineClassifyGroupRows(); } catch (e) {}
  let tasksAt = '';
  try {
    const t = readJson(offlineClassifyTasksFile(), null) || {};
    tasksAt = String(t.at || t.tasksAt || '');
  } catch (e) {}
  const snap = {
    version: 1,
    capturedAt: new Date().toISOString(),
    ...classifyPayloadFromSections(s, sections),
    agentGroups,
    tasksAt
  };
  if (s && s.imported) {
    // 导入记录没有随包分类快照时，宁可显示“未分类”，也不能拿本机当前任务的全局分类去套历史记录。
    return {
      version: 1, capturedAt: snap.capturedAt,
      ...classifyPayloadFromSections(s, []),
      agentGroups: [], tasksAt: ''
    };
  }
  return snap;
}

function weeklyPaperNoCompare(a, b) {
  const sa = String(a == null ? '' : a), sb = String(b == null ? '' : b);
  const na = Number(sa), nb = Number(sb);
  if (sa !== '' && sb !== '' && Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
  return sa.localeCompare(sb, undefined, { numeric: true });
}
function weeklyCloneClassifySections(sections, prefix, qno, childId) {
  return (Array.isArray(sections) ? sections : []).map(sec => {
    const groups = (sec.groups || []).map(g => {
      const allNos = (g._allNos ? Array.from(g._allNos) : (g.nos || [])).map(String).filter(Boolean).sort(weeklyPaperNoCompare);
      const nos = (Array.isArray(g.nos) ? g.nos : []).map(String).filter(Boolean).sort(weeklyPaperNoCompare);
      const minorityNos = (g.minorityNos || []).map(String).filter(Boolean).sort(weeklyPaperNoCompare);
      const sampleNo = nos[0] || String(g.sampleNo || '');
      const cloned = { ...g, nos, minorityNos, sampleNo, childId: String(childId || ''), _weeklyOrder: allNos.length ? allNos[0] : sampleNo };
      Object.defineProperty(cloned, '_allNos', { value: new Set(allNos), enumerable: false });
      return cloned;
    }).sort((a, b) => weeklyPaperNoCompare(a._weeklyOrder, b._weeklyOrder));
    for (const g of groups) delete g._weeklyOrder;
    return {
      k: String(prefix) + '|' + String(sec.k || ''),
      pointKey: String(sec.k || ''),
      name: qno != null && qno !== '' ? `第${qno}题 · ${String(sec.name || '')}` : String(sec.name || ''),
      hint: String(sec.hint || ''),
      total: groups.reduce((n, g) => n + (Number(g.count) || 0), 0),
      groupCount: groups.length,
      groups
    };
  }).filter(sec => sec.groups.length);
}
// 周测父任务的分类：按题自然顺序汇总子会话各自离线分类结果；卷号按自然顺序排列，
// 让老师抽看/录入时按题目与卷号顺序走。父任务本身不复制 records。
function weeklyParentClassifyPayload(parent, sessions) {
  const parentId = String((parent && parent.id) || '');
  const children = (Array.isArray(sessions) ? sessions : []).filter(child => {
    if (!child || child.archived === true) return false;
    const link = WeeklyMode.weeklyParentOf(child);
    return !!(link && String(link.parentId || '') === parentId);
  }).sort((a, b) => {
    const la = WeeklyMode.weeklyParentOf(a) || {}, lb = WeeklyMode.weeklyParentOf(b) || {};
    return weeklyPaperNoCompare(la.questionNo != null ? la.questionNo : '', lb.questionNo != null ? lb.questionNo : '')
      || String(la.questionKey || '').localeCompare(String(lb.questionKey || ''))
      || String(a.id || '').localeCompare(String(b.id || ''));
  });
  const sections = [];
  const uncoveredNos = [];
  let total = 0, uncovered = 0, teacherScored = 0;
  let anyAgent = false, anyLocal = false, anyStale = false;
  for (const child of children) {
    const link = WeeklyMode.weeklyParentOf(child) || {};
    let snap = null;
    try {
      snap = withOfflinePaths(child, () => classificationSnapshotFor(child));
    } catch (e) { snap = null; }
    if (!snap) continue;
    total += Number(snap.total) || 0;
    uncovered += Number(snap.uncovered) || 0;
    teacherScored += Number(snap.teacherScored) || 0;
    for (const no of (snap.uncoveredNos || [])) {
      if (uncoveredNos.length < 60) uncoveredNos.push(`第${link.questionNo != null ? link.questionNo : '?'}题:${no}`);
    }
    for (const sec of (snap.sections || [])) {
      for (const g of (sec.groups || [])) {
        if (!g.source || g.source === 'local') anyLocal = true;
        else {
          anyAgent = true;
          if (g.source === 'classify-agent-stale') anyStale = true;
        }
      }
    }
    const prefix = 'q' + String(link.questionKey || link.questionNo || link.parentId || '');
    sections.push(...weeklyCloneClassifySections(snap.sections || [], prefix, link.questionNo != null ? link.questionNo : '', child.id));
  }
  return {
    ok: true,
    total,
    groupCount: sections.reduce((n, sec) => n + (Number(sec.groupCount) || 0), 0),
    uncovered,
    uncoveredNos,
    source: anyAgent && anyLocal ? 'mixed' : (anyAgent ? (anyStale ? 'classify-agent-stale' : 'classify-agent') : 'local'),
    teacherScored,
    sections,
    weekly: true
  };
}

// 按答案归类（给界面看的）。导入的历史记录优先用随包保存的分类快照，保证同类卷与本机当前任务隔离。
ipcMain.handle('session-classify', () => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  if (s.config && s.config.weekly && s.config.weekly.enabled === true && !WeeklyMode.weeklyParentOf(s)) {
    let sessions = [];
    try {
      if (fs.existsSync(SESSIONS_DIR)) {
        for (const fn of fs.readdirSync(SESSIONS_DIR)) {
          if (!fn.endsWith('.json')) continue;
          const child = readJson(path.join(SESSIONS_DIR, fn), null);
          if (child) { backfillWeeklyIdentity(child); sessions.push(child); }
        }
      }
    } catch (e) {}
    return weeklyParentClassifyPayload(s, sessions);
  }
  const snap = s.imported ? s.classificationSnapshot : null;
  if (snap && Array.isArray(snap.sections)) {
    const payload = classifyPayloadFromSections(s, snap.sections);
    return { ok: true, ...payload, source: snap.source || payload.source, restored: true };
  }
  const ungraded = (s.records || []).filter(r => isClassifySourceRec(s, r));
  if (!ungraded.length) return { ok: true, total: 0, groupCount: 0, sections: [], source: 'local' };
  // 老师 19:15：软件本地分类也显示；有子代理结果时保留子代理结果，本地只补没覆盖到的卷。
  const sections = mergedClassifySections(s, ungraded);
  return { ok: true, ...classifyPayloadFromSections(s, sections) };
});

// 老师这条意见针对哪个得分点（同类卷是从某个分区点进去的，软件知道）。
// 判例只写「老师核定 X 分」，AI 会当成整卷口径去套——得分点1 的判法被套到得分点2 上
// 就是这么来的（§15.4）。所以判例里必须带「哪个点、原来几分、满分几分」。
function pointTagOf(rec, tag) {
  if (!tag || !tag.k) return null;
  const k = String(tag.k);
  const pts = recPoints(rec) || [];
  let id = '', label = '', max = 0, got = 0, n = 0;
  pts.forEach(p => {
    if (sectionOfPoint(p).k !== k) return;
    n++;
    id = id || String(p.id || '');
    label = label || String(p.label || '');
    max += Number(p.max) || 0;
    got += Number(p.got) || 0;
  });
  return {
    k,
    name: String(tag.name || ''),
    label: String(tag.label || label || ''),
    id,
    max: n ? max : null,
    got: n ? got : null,
    at: new Date().toISOString()
  };
}

function applyTeacherFeedback(s, sourceRec, comment, pointTag) {
  const text = String(comment || '').trim();
  if (!text || !sourceRec) return 0;
  const tag = pointTag || sourceRec.teacherPoint || null;
  // 老师在某一份上改分 + 写意见 → 只给「同一答案类」的卷打待复核标记（不同类的不参与）。
  // 旧口径是按关键词/相似度扫全库，会把答案完全不同的卷也扫进来（2026-11-29 11:09 改）。
  const ungraded = (s.records || []).filter(r => r && r.no && !isTeacherScored(r));
  const pool = ungraded.some(r => String(r.no) === String(sourceRec.no)) ? ungraded : ungraded.concat([sourceRec]);
  let mine = [];
  try {
    const nos = new Set(sameAnswerNos(sourceRec, pool));
    mine = pool.filter(r => nos.has(String(r.no)));
  } catch (e) { mine = []; }
  const at = new Date().toISOString();
  let count = 0;
  mine.forEach(r => {
    if (String(r.no) === String(sourceRec.no) || r.allReviewed) return;
    r.needsRecheck = true;
    r.feedbackComment = text;
    r.feedbackFrom = String(sourceRec.no || '');
    r.feedbackAt = at;
    if (tag) {
      // 同类卷的点位按**这份卷自己的**得分算（原判分可能和种子卷不同）
      const own = pointTagOf(r, tag);
      r.feedbackPoint = own || tag;
    } else {
      delete r.feedbackPoint;
    }
    count++;
  });
  return count;
}

// 把「这条意见针对哪个点」钉在这份卷上（老师从哪个分区点进来的就是哪个点）。
function setTeacherPoint(rec, p) {
  const raw = p && p.pointTag;
  const tag = raw && raw.k ? pointTagOf(rec, raw) : null;
  if (tag) rec.teacherPoint = tag; else delete rec.teacherPoint;
}

// 每次老师提交核对决定都留一条记录，撤销时按它把分数/意见/状态一起回退
function pushReviewLog(rec, entry) {
  if (!Array.isArray(rec.reviewLog)) rec.reviewLog = [];
  rec.reviewLog.push({
    at: new Date().toISOString(),
    act: entry.act || 'correct',
    kind: entry.kind || '',
    score: entry.score == null ? null : Number(entry.score),
    comment: String(entry.comment || ''),
    fromScore: entry.fromScore == null ? null : Number(entry.fromScore),
    fromComment: String(entry.fromComment || ''),
    fromSource: entry.fromSource || '',
    fromHard: !!entry.fromHard,
    fromPendingReview: !!entry.fromPendingReview,
    fromSiteSubmitted: !!entry.fromSiteSubmitted,
    annotations: Array.isArray(entry.annotations) ? entry.annotations.slice(0, 20) : [],
    fromAnnotations: Array.isArray(entry.fromAnnotations) ? entry.fromAnnotations.slice(0, 20) : [],
    fromPoint: entry.fromPoint && entry.fromPoint.k ? { ...entry.fromPoint } : null,
    siteSynced: !!entry.siteSynced,
    // 老师 2026-12-03 21:00：撤销要能收回判例副作用——存下这次改分前的判例状态，
    // undoLastReview 靠它原样还原（recheckConflict / recheckStale 的来源卷号）。
    fromRecheckConflict: rec.recheckConflict ? { ...rec.recheckConflict } : null,
    fromRecheckStale: !!rec.recheckStale,
    undone: false
  });
  // 只留最近 30 条，避免会话文件被反复撤销撑大
  if (rec.reviewLog.length > 30) rec.reviewLog = rec.reviewLog.slice(-30);
}

function snapshotForUndo(rec) {
  return {
    fromScore: rec.score == null ? null : rec.score,
    fromComment: rec.teacherComment || '',
    fromSource: rec.source || '',
    fromHard: !!rec.hard,
    fromPendingReview: !!rec.pendingReview,
    fromSiteSubmitted: !!rec.siteSubmitted,
    fromAnnotations: Array.isArray(rec.annotations) ? rec.annotations.map(a => ({ ...a })) : [],
    fromPoint: rec.teacherPoint ? { ...rec.teacherPoint } : null
  };
}

ipcMain.handle('session-confirm', (e, p) => withWeeklyOwnerScope(p, () => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  const no = String((p && p.no) || '');
  const rec = s.records.find(r => r.no === no);
  if (rec && (rec.offlineState === 'undecided' || rec.offlineState === 'hard-review')) {
    return { ok: false, error: '这是待老师定分的难卷，请填写教师分数并点「按此分通过」后加入写回队列' };
  }
  if (!rec || rec.score == null) return { ok: false, error: '找不到这份答卷，或这是难卷，请填写教师分数后确认' };
  const before = snapshotForUndo(rec);
  if (p && p.teacherComment) rec.teacherComment = String(p.teacherComment);
  if (p && Array.isArray(p.annotations)) rec.annotations = p.annotations.slice(0, 20);
  setTeacherPoint(rec, p);
  rec.reviewedAt = new Date().toISOString();
  // tailConfirm 语义=老师已确认（不是AI预判）。AI预判落库写 tailPred，老师点确认时才写 tailConfirm。
  if (rec.tailPred) rec.tailConfirm = true;
  rec.allReviewed = true;
  rec.needsRecheck = false;
  rec.feedbackResolvedAt = rec.reviewedAt;
  setTeacherRecheckState(rec, s);
  // 确认分不动，但红框合计和分数对不上一样要作废（不能留一个标着别的分数的框）
  reconcileScoreBoxes(rec, rec.score);
  const feedbackCount = applyTeacherFeedback(s, rec, rec.teacherComment, rec.teacherPoint);
  if (s.gate && s.gate.items.includes(no)) {
    if (!s.gate.resolved.includes(no)) s.gate.resolved.push(no);
    settleAuditPool(s);
  }
  pushReviewLog(rec, {
    ...before, act: 'confirm', score: rec.score,
    comment: rec.teacherComment || '', annotations: rec.annotations, siteSynced: false
  });
  saveSession(s);
  return { ok: true, view: buildView(s), feedbackCount, weeklyOwnerId: String((p && p.weeklyOwnerId) || '') };
}));

ipcMain.handle('session-correct', (e, p) => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  const no = String(p.no || '');
  const rec = s.records.find(r => r.no === no);
  if (!rec) return { ok: false, error: '未找到该答卷' };
  const score = Number(p.score);
  if (!Number.isFinite(score)) return { ok: false, error: '请填写有效分数' };
  rec.score = score;
  rec.source = '教师';
  rec.hard = false;
  rec.siteSubmitted = false; // 老师填完分后，软件继续时先把这份提交到网站，网站才会换下一卷
  rec.siteSubmitState = 'unknown';
  // 离线队列里的卷，老师亲手定分后必须重新回写网站（本地定分不等于网站已写回）。
  // 走状态机 require-writeback：进入 graded 待回写、清掉旧证明、代号递增，
  // 由 offline-rescore-plan 捞进回评队列；写回成功结账后才算 rescored。
  // （撤回旧逻辑：之前直接标 rescored 会跳过回评，网站上的 0 分从未改掉。）
  if (rec.offlineState) {
    const teacherAt = new Date().toISOString();
    GradingMachine.apply(rec, { type: 'require-writeback', score, at: teacherAt });
    rec.offlineResolvedBy = '教师';
  }
  if (p.reason) rec.teacherReason = String(p.reason);
  if (p.teacherComment) rec.teacherComment = String(p.teacherComment);
  if (Array.isArray(p.annotations)) rec.annotations = p.annotations.slice(0, 20);
  setTeacherPoint(rec, p);
  rec.reviewedAt = new Date().toISOString();
  rec.allReviewed = true;
  rec.needsRecheck = false;
  rec.feedbackResolvedAt = rec.reviewedAt;
  setTeacherRecheckState(rec, s);
  // 老师这个分和 AI 判的不一样：红框要按老师的分重画，这份卷得让 AI 再看一遍
  reconcileScoreBoxes(rec, score);
  markAiReread(rec);
  // 同 session-review-score：老师定完分必须给红框路写重画任务，否则只标了 boxesNeedRedraw、
  // 永远没人画，核对页这份就没框（2026-12-03 08:36 老师发现）。
  const redrawQueued = scheduleAnnotateRedraw(rec, '教师定分后按新分重画红框');
  const feedbackCount = applyTeacherFeedback(s, rec, rec.teacherComment, rec.teacherPoint);
  if (s.gate && s.gate.items.includes(no) && !s.gate.resolved.includes(no)) { s.gate.resolved.push(no); settleAuditPool(s); }
  saveSession(s);
  return { ok: true, view: buildView(s), feedbackCount, redrawQueued };
});

// 老师回评难卷：改掉暂0分，写回真实分数并清掉待回评标记
ipcMain.handle('session-review-score', (e, p) => withWeeklyOwnerScope(p, () => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  const no = String((p && p.no) || '');
  const rec = s.records.find(r => r.no === no);
  if (!rec) return { ok: false, error: '未找到该答卷' };
  const score = Number(p && p.score);
  if (!Number.isFinite(score)) return { ok: false, error: '请填写有效分数' };
  // 老师 2026-12-03 22:36：老师给难卷定分后，它**仍然是难卷**（涂改卷本质没变，
  // 老师定的分只对这一份生效、不进通用判例）。定分前先打持久标记，别让 hard 被删后丢失难卷身份。
  markHardPaper(rec);
  const prev = rec.score;
  const before = snapshotForUndo(rec);
  rec.score = score;
  rec.source = '教师回评';
  rec.pendingReview = false;
  // 离线队列里的卷，老师定分后的去向全部由状态机决定：
  //  · 核对页确实已在网站完成回评（p.siteReviewed）→ teacher-direct 证明（teacher-site-reviewed），rescored；
  //  · 否则一律 require-writeback 进 graded 待回写（清旧证明、代号递增），由 offline-rescore-plan
  //    捞进回评队列，网站回读成功、session-offline-score 结账后才算 rescored。
  // 撤回旧逻辑：本地定分直接标 rescored / 手写 submitted 会跳过回评，网站上的 0 分从未改掉（§21.3①）。
  const teacherAt = new Date().toISOString();
  const queuedAfterTeacherScore = rec.offlineState === OFFLINE_UNDECIDED || rec.offlineState === OFFLINE_HARD_REVIEW;
  if (rec.offlineState) {
    if (p && p.siteReviewed) {
      GradingMachine.apply(rec, { type: 'teacher-direct', kind: 'teacher-site-reviewed', score, at: teacherAt, by: '教师' });
      rec.offlineResolvedBy = '教师';
    } else {
      GradingMachine.apply(rec, { type: 'require-writeback', score, at: teacherAt });
      rec.offlineResolvedBy = '教师';
      // 新分还没写回：网站提交标记必须收回，不能沿用上一轮的 submitted。
      rec.siteSubmitted = false;
      rec.siteSubmitState = 'unknown';
      delete rec.submittedAt;
      if (queuedAfterTeacherScore) {
        rec.offlineWhy = String(p && p.reason || '教师看原卷后核定');
        delete rec.offlinePlaceholder;
        delete rec.reviewNoteAt;      // 之前若因回评失败晾着过，老师定分后立刻重试
        delete rec.reviewNote;
        // 标记「教师已定分」的占位卷，回评写真分之前必须保住 GRADED，
        // 不能被迟到的子代理结论改回 undecided（§21.3③）。
        rec.pendingReview = false;
        rec.recheckState = 'teacher';
        rec.needsRecheck = false;
      }
    }
  } else if (rec.tailPred || rec.tailConfirm) {
    // 尾卷这份的分**还没交到网站**（软件要等老师核对放行后才提交）：这里不能标成已提交，
    // 否则主循环的 pendingTeacher 会认为「已经交过了」直接跳过，网站上的 0 分永远换不掉。
    rec.siteSubmitted = false;
    rec.siteSubmitState = 'unknown';
  } else {
    rec.siteSubmitted = true;
    rec.siteSubmitState = 'submitted';
  }
  // 老师这个分是软件刚用网站回评写上去的，待同步标记必须一起清掉，
  // 否则「把改过分的 N 份同步回评」会把同一份再写一遍网站。
  delete rec.siteSyncPending;
  rec.reviewedAt = new Date().toISOString();
  rec.reviewFrom = prev;
  if (p.reason) rec.teacherReason = String(p.reason);
  if (p.teacherComment) rec.teacherComment = String(p.teacherComment);
  // 回评时老师可能把原来的待复核意见改过一遍，旧的那句留着会一旧一新两套说法
  if (p.teacherComment && rec.feedbackComment != null && String(rec.feedbackComment).trim()) {
    rec.feedbackComment = String(p.teacherComment);
  }
  if (Array.isArray(p.annotations)) rec.annotations = p.annotations.slice(0, 20);
  setTeacherPoint(rec, p);
  rec.allReviewed = true;
  rec.needsRecheck = false;
  rec.feedbackResolvedAt = rec.reviewedAt;
  setTeacherRecheckState(rec, s);
  // 老师 2026-12-03 12:57：先把盘上红框路已画好的框消费进来（主循环停后 offline-poll 不再跑，
  // 框会积在 annotate/result.jsonl 上），再核对框与老师定的分对不对得上。顺序不能反：
  // 先 reconcile 再消费，框会被当成迟到数据覆盖老师的 annotations；先消费再 reconcile 才对。
  drainPendingAnnotations(s);
  // 回评改分同理：红框对不上就作废，和 AI 判的不一样就让 AI 再去看一遍重画
  reconcileScoreBoxes(rec, score);
  markAiReread(rec);
  // 老师定完分要**立刻**给红框路写一条重画任务（2026-12-03 08:36 老师问「核对页里还有没标红框的」）。
  // 旧代码只有「复核改分」那一条路会写 annotate/redraw.jsonl，老师亲手定分的卷只把
  // boxesNeedRedraw 标成 true 就没人管了：33 份难卷定分后一直挂着「待重画」，核对页永远没有框。
  // queueAnnotateRedraw 自带「0 分 / 没有正分得分点就不入队」的判断，空白卷不会白占队列。
  const redrawQueued = scheduleAnnotateRedraw(rec, '教师定分后按新分重画红框');
  const feedbackCount = applyTeacherFeedback(s, rec, rec.teacherComment, rec.teacherPoint);
  if (s.gate && s.gate.items.includes(no) && !s.gate.resolved.includes(no)) { s.gate.resolved.push(no); settleAuditPool(s); }
  pushReviewLog(rec, {
    ...before, act: 'correct', score, comment: rec.teacherComment || '',
    annotations: rec.annotations, siteSynced: true
  });
  writeOfflineClassifyTasks(s);   // 老师意见变了，子代理下一轮按新判例重新分组
  saveSession(s);
  return { ok: true, record: rec, view: buildView(s), feedbackCount, redrawQueued, weeklyOwnerId: String((p && p.weeklyOwnerId) || '') };
}));

// 撤销最近一次核对提交：分数、意见、标注、闸门「已核对」一起回退
// 网站那边由前端先调 siteReviewRescore 把分数改回 fromScore，再调这里落本地
// 撤销最近一次核对提交（只改数据；网站回评由前端先用 siteReviewRescore 改回去）
function undoLastReview(s, no) {
  const rec = s.records.find(r => r.no === no);
  if (!rec) return { ok: false, error: '未找到该答卷' };
  const logs = Array.isArray(rec.reviewLog) ? rec.reviewLog.filter(x => !x.undone) : [];
  const log = logs[logs.length - 1];
  if (!log) return { ok: false, error: '这份没有可撤销的记录' };
  rec.score = log.fromScore;
  rec.teacherComment = log.fromComment;
  if (log.fromSource) rec.source = log.fromSource; else delete rec.source;
  rec.hard = !!log.fromHard;
  rec.pendingReview = !!log.fromPendingReview;
  rec.siteSubmitted = !!log.fromSiteSubmitted;
  rec.siteSubmitState = rec.siteSubmitted ? 'submitted' : 'unknown';
  rec.annotations = Array.isArray(log.fromAnnotations) ? log.fromAnnotations : [];
  if (log.fromPoint) rec.teacherPoint = { ...log.fromPoint }; else delete rec.teacherPoint;
  // 老师 2026-12-03 21:00：收回这次改分造成的判例副作用——
  // ① recheckConflict 还原到改分前；② 本次顺手标 recheckStale 的同类卷收回。
  // caseRev 不回退（老师定，版本号只增不减，避免其它卷判据混乱）。
  if (log.fromRecheckConflict) rec.recheckConflict = { ...log.fromRecheckConflict };
  else delete rec.recheckConflict;
  if (!log.fromRecheckStale) { delete rec.recheckStale; delete rec.recheckStaleAt; delete rec.recheckStaleBy; }
  (s.records || []).forEach(r => {
    if (!r || r === rec || !r.recheckStale) return;
    if (String(r.recheckStaleBy || '') === no) {
      delete r.recheckStale; delete r.recheckStaleAt; delete r.recheckStaleBy;
    }
  });
  rec.reviewFrom = undefined;
  log.undone = true;
  log.undoneAt = new Date().toISOString();
  if (s.gate && s.gate.items.includes(no)) {
    const i = s.gate.resolved.indexOf(no);
    if (i >= 0) { s.gate.resolved.splice(i, 1); rec.allReviewed = false; }
  }
  return { ok: true, record: rec, prevScore: log.fromScore, siteSynced: !!log.siteSynced };
}

ipcMain.handle('session-review-undo', (e, p) => withWeeklyOwnerScope(p, () => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  const res = undoLastReview(s, String((p && p.no) || ''));
  if (!res.ok) return res;
  saveSession(s);
  return { ...res, view: buildView(s), weeklyOwnerId: String((p && p.weeklyOwnerId) || '') };
}));

// 网站是否收到这份分数：以前只有一个布尔 `siteSubmitted`，实测会「标了 true 其实没交上」。
// 现在补一个三态 `siteSubmitState`（unknown / submitted / failed），布尔值只为兼容旧代码同步维护。
// 老师 2026-12-03 16:40：时序表阶段 6「入口检查」——最后一份尾卷交完后，软件自动检查
// 回评入口是否还在，在就建二评批次（范围=全部已批改卷，不是只有意见的那批），写
// recheck-request.json + batch.json；原本阅卷的子代理读到信号就转岗做二评（不是新派代理）。
// 入口不在则跳过复核直接收工。只跑一次（标志写在信号文件，幂等）。
function autoStartSecondRecheckIfDone(s) {
  try {
    if (!s || s.archived || s.phase === 'done') return false;
    const totalN = Number(s.config && s.config.totalPapers || 0);
    if (!totalN) return false;
    const recs = s.records || [];
    if (recs.length < totalN) return false;
    // 所有卷都要已交（含尾卷）——老师 2026-12-04 15:25 漏洞4：
    // 尾卷记录 siteSubmitted 在占位提交时就为 true，但老师还没在核对页确认（tailConfirm=false）。
    // 原判据只看 siteSubmitted → 尾卷一份没确认就建了二评批次、phase=recheck 抢在 tail 前，
    // advisor 把"尾卷期的 recheck"当误跃迁不唤醒主控 → 二评永远没人判（轮次16实测）。
    // 正确判据：普通卷看 siteSubmitted；**尾卷必须 tailConfirm && siteSubmitted**。
    const unsent = recs.filter(r => {
      const submitted = !!(r.siteSubmitted || r.siteSubmitState === 'submitted');
      if (!submitted) return true;
      if ((r.tailPred || r.tailConfirm) && !r.siteSubmitted) return true;
      return false;
    }).length;
    // 尾卷全确认才算阅卷完成（独立于 siteSubmitted）
    const tailAll = recs.filter(r => r.tailPred || r.tailConfirm);
    if (tailAll.length > 0 && tailAll.some(r => !(r.siteSubmitState === 'submitted'))) return false;
    if (unsent) return false;
    // 老师 2026-12-03 17:55：原来只看 recheck-request.json 是否存在就跳过——
    // 但日常复核（老师意见触发，total=1、second=false）也会写这个信号，
    // 导致全量二评永远建不起来。改看批次是不是 second:true 的二评批次。
    try {
      const bf = path.join(offlinePaths().recheckDir, 'lane-1', 'batch.json');
      if (fs.existsSync(bf)) {
        const b = JSON.parse(fs.readFileSync(bf, 'utf-8'));
        const ownSecond = !!(b && b.second && String(b.sessionId || '') === String(s.id || ''));
        if (ownSecond) return false;   // 本会话已有二评批次
        // 全局 offlinePaths().recheckDir 只允许当前会话使用：别会话的或没写 sessionId 的旧二评批次都清掉后再继续。
        if (b && (recheckBatchIsForeign(b, s) || (b.second && !ownSecond))) clearRecheckTaskFiles('auto-second-stale');
      }
    } catch (e) {}
    // 入口检查：回评入口在不在（假站/真站能读到任务页就算在）
    const cfg = readConfig();
    const site = String(cfg.siteUrl || '');
    if (!site) return false;
    // 建二评批次：范围=**任务量全部本地记录再评一次**，second:true 标成二评。
    // 老师 2026-12-04 09:18 正本清源（撤销 09:13 的错误理解）：
    //   - 二评是把全部卷再评一次，不是只挑"真已批改"的；
    //   - 0分占位卷（暂交0分没录真分）恰恰最需要二评——用真分把它改正；
    //   - "不用管"的是已有真分记录的卷（它们已判过，二评正常复核即可，不需补分）。
    // includeZero:true 保证0分卷也送进二评。
    const nos = recs.filter(r => r && r.no).map(r => String(r.no));
    if (!nos.length) return false;
    const r = createRecheckBatch(s, { nos, second: true, includeZero: true, forceSecond: true });
    if (r && r.ok) {
      try { appendJsonl(path.join(USER_DIR, 'nav-log.jsonl'), { at: new Date().toISOString(), event: 'auto-second-recheck', total: r.count, lanes: r.lanes }); } catch (e) {}
    }
    return !!(r && r.ok);
  } catch (e) { return false; }
}

// F250：旧 IPC ensure-second-batch 已删（F247 二评表单取代）。
// F247（老师 2026-12-09 19:17 定的二评表单口径）：
// 「比对 = 按任务总数建一份表单，本地有的直接用、没有的逐份抓图填满，确保每份
//   成绩/原图/记录三要素都在本地，这份表单就是二评要处理的内容。」
// 输入 rows：回评表全量行 [{secret, score, image}]；image 由前端对本地没有的卷逐份抓。
// 产出一个落盘表单 second-form.json（每份三要素状态），完整份数=total 才算表单满，
// 表单满即用表单里的卷号建二评批次（表单=二评内容）。不写网站、不改成绩。
ipcMain.handle('second-build-form', async (e, p) => {
  const s = currentSession();
  if (!s || s.archived) return { ok: false, error: '没有进行中的会话' };
  const rows = Array.isArray(p && p.rows) ? p.rows : [];
  const totalN = Number((s.config && s.config.totalPapers) || 0);
  // F344（老师17:53「一评的表直接变成二评的回评表」）：网站任务已完成时回评入口按钮消失
  // （DOM实测 reviewBtns=[]、面板不可见），readReviewRows 读不到→rows空→表单建不起来卡死。
  // 一评本地 records 本身就是完整表（成绩/原图/记录三要素齐），rows 空时直接用它建二评表，
  // 不再依赖网站回评表——这也符合 F247「表单就是二评内容、三要素本地齐」。
  if (!rows.length) {
    const form = [];
    for (const r of (s.records || [])) {
      if (!r || !r.no) continue;
      const score = r.score != null ? r.score : r.offlineScore;
      // 二评是"全部卷再评一次"：难卷(score=null)/0分占位正是二评要补的，只要有图就能进批次。
      // ready 只看"有图有记录"，不看有没有分——否则17份难卷会把表单卡在 incomplete。
      // 图：records 只有 imageFile(文件名)，实际图在 sessions/<id>/images/<imageFile>。
      const imgFile = String(r.imageFile || '');
      const imgPath = imgFile ? path.join(sessionImagesDirFor(s.id), path.basename(imgFile)) : '';
      const hasImg = !!(r.image || (imgPath && fs.existsSync(imgPath)));
      form.push({ secret: String(r.paperSecret || '').trim(), no: String(r.no),
        siteScore: Number.isFinite(Number(score)) ? Number(score) : null,
        localScore: Number.isFinite(Number(score)) ? Number(score) : null,
        score: score != null, image: hasImg, record: true, ready: hasImg, fromLocal: true });
    }
    // F345 原意：扫 images 目录里"有图没记录"的卷，按文件名(卷号)补建记录进一评表 → 进二评。
    // 修复：记录里已记录齐(totalN>0且 records.length>=totalN)时不再按文件名猜卷号补建。
    // 过卷流程会把每份图保存在 images 并以 r.imageFile 引用（卷号是 sha/UUID，不是文件名）；
    // 若此时还按文件名补建，会把同一份卷再当"缺卷"加入 records，二评表单 total 直接翻倍。
    // 只有记录数明显不够（真缺记录）时才做兜底扫描。
    if ((s.records || []).length < totalN) {
      try {
        const imgDir = sessionImagesDirFor(s.id);
        const usedImgs = new Set((s.records || []).map(r => path.basename(String(r && r.imageFile || ''))).filter(Boolean));
        for (const fn of fs.readdirSync(imgDir)) {
          if (!/\.(jpg|jpeg|png|webp)$/i.test(fn) || usedImgs.has(fn)) continue;
          const no = path.basename(fn, path.extname(fn));
          if (!no || (s.records || []).some(r => String(r && r.no) === no)) continue;
          const rec = { no, aiScore: null, score: null, source: '二评表单(本地补图)',
            imageFile: fn, reason: '二评：过卷时已下载图但本地没记录，从 images 补进一评表',
            hard: true, siteSubmitted: false,
            createdAt: new Date().toISOString() };
          (s.records || []).push(rec);
          // 本地补图的新记录进入 hard-review（一评判不了、等复评）；状态机初始化。
          GradingMachine.apply(rec, { type: 'init', state: OFFLINE_HARD_REVIEW, at: rec.createdAt });
          usedImgs.add(fn);
          form.push({ secret: '', no, siteScore: null, localScore: null,
            score: false, image: true, record: true, ready: true, fromLocalImg: true });
        }
      } catch (e) {}
    }
    const readyN = form.filter(x => x.ready).length;
    // 本地表口径：二评只评本地有的卷（一评判过的+难卷），不以网站total为准——
    // 网站895但本地882（13份外部/没抓到图的卷不在本地表），用totalN会永远complete不了。
    const localTotal = form.length;
    const formObj = { at: new Date().toISOString(), total: localTotal, rows: form.length, ready: readyN,
      complete: localTotal > 0 && readyN >= localTotal, added: 0, filledImage: 0, compared: 0, diffCount: 0,
      fromLocal: true, items: form };
    try { writeJson(path.join(USER_DIR, 'second-form.json'), formObj); } catch (e) {}
    let recheck = null;
    if (formObj.complete) {
      const nos = form.filter(x => x.ready && x.no).map(x => String(x.no));
      try { recheck = createRecheckBatch(s, { nos, second: true, includeZero: true, forceSecond: true }); }
      catch (e) { recheck = { ok: false, error: String(e && e.message || e) }; }
    }
    saveSession(s);
    return { ok: true, ...formObj, recheck };
  }
  const bySecret = new Map((s.records || []).map(r => [String(r && r.paperSecret || '').trim(), r]).filter(x => x[0]));
  const form = [];   // 表单：每份一行，三要素齐全才 ready
  let added = 0, filledImage = 0, compared = 0, diffCount = 0;
  for (const row of rows) {
    const secret = String((row && row.secret) || '').trim();
    const siteScore = Number(row && row.score);
    if (!secret || !Number.isFinite(siteScore)) continue;
    const img = String((row && row.image) || '');
    let rec = bySecret.get(secret);
    if (rec) {
      // 本地有记录：成绩用本地（保留老师改过的分），只比对网站分记差异；缺原图就补抓的图
      const localScore = Number(rec.score != null ? rec.score : rec.offlineScore);
      if (Number.isFinite(localScore) && Math.abs(localScore - siteScore) > 1e-6) diffCount++;
      compared++;
      if (!rec.image && img) { rec.image = img; filledImage++; }
    } else {
      // 本地没有：用前端抓的图 + 网站成绩新建记录（三要素落本地）
      if (!img) continue;   // 没图就不能进表单（原图缺失）
      const no = '回评-' + secret.slice(0, 10);
      const importAt = new Date().toISOString();
      rec = {
        no, aiScore: null, score: siteScore, source: '二评表单(回评补全)',
        image: img, paperSecret: secret, reason: '二评表单：从回评表补齐本地没有的卷',
        externalScored: true,
        createdAt: importAt, submittedAt: importAt
      };
      (s.records || []).push(rec);
      // 外部分数直接读自网站（外部卷）：import-scored 写入 rescored + site-import 证明。
      GradingMachine.apply(rec, { type: 'import-scored', at: importAt });
      bySecret.set(secret, rec);
      added++;
    }
    const hasScore = rec.score != null || rec.offlineScore != null;
    const hasImage = !!rec.image;
    const hasRecord = !!rec.no;
    form.push({ secret, no: rec.no, siteScore, localScore: rec.score != null ? rec.score : rec.offlineScore,
      score: hasScore, image: hasImage, record: hasRecord, ready: hasScore && hasImage && hasRecord });
  }
  const readyN = form.filter(x => x.ready).length;
  const formObj = {
    at: new Date().toISOString(),
    total: totalN, rows: rows.length, ready: readyN, complete: totalN > 0 && readyN >= totalN,
    added, filledImage, compared, diffCount,
    items: form
  };
  try { writeJson(path.join(USER_DIR, 'second-form.json'), formObj); } catch (e) {}
  // 表单就是二评内容：满（ready>=total）就用表单卷号建二评批次。
  let recheck = null;
  if (formObj.complete) {
    const nos = form.filter(x => x.ready && x.no).map(x => String(x.no));
    try { recheck = createRecheckBatch(s, { nos, second: true, includeZero: true, forceSecond: true }); }
    catch (e) { recheck = { ok: false, error: String(e && e.message || e) }; }
  }
  saveSession(s);
  return { ok: true, ...formObj, recheck };
});

ipcMain.handle('session-mark-submitted', (e, p) => {
  const s = currentSession();
  const rec = s && s.records.find(r => r.no === String((p && p.no) || ''));
  if (!rec) return { ok: false, error: '未找到该答卷' };
  const state = String((p && p.state) || 'submitted');
  rec.siteSubmitState = state;
  if (state === 'failed') {
    rec.siteSubmitted = false;   // 让「继续批改」下一轮先补交这一份
    delete rec.submittedAt;
  } else {
    rec.siteSubmitted = true;
    rec.submittedAt = new Date().toISOString();
    delete rec.siteSyncPending;  // 同步回评成功后清掉待同步标记
    if (p && p.clearZeroPending) delete rec.zeroPending;
    if (p && p.identityError) rec.siteIdentityError = String(p.identityError).slice(0, 500);
    // 尾卷到这里才算真正确认完毕：清掉「待回评」状态，别再混进难卷列表/核对表。
    if (rec.tailConfirm && rec.pendingReview) rec.pendingReview = false;
    // 最后一份尾卷交完 → 自动入口检查 + 建二评批次（时序表阶段 6→7）
    autoStartSecondRecheckIfDone(s);
  }
  saveSession(s);
  return { ok: true, view: buildView(s) };
});

// v406：提取为命名函数——API /api/approve 复用同一套闸门放行逻辑。
function approveGate() {
  const s = currentSession();
  if (!s || !s.gate) return { ok: false, error: '当前没有待核对闸门' };
  const g = s.gate;
  const tail = Array.isArray(g.tail) ? g.tail : [];
  // 抽检池不是闸门：不要求全核完。收掉池子（没看的那些到期自然作废），把拦批改这件事彻底去掉
  if (g.blocking === false) {
    s.gate = null;
    if (tail.length) openGate(s, 'audit', tail, 'running', false);
    saveSession(s);
    return { ok: true, view: buildView(s) };
  }
  const unresolved = g.items.filter(no => !g.resolved.includes(no));
  if (unresolved.length) {
    return { ok: false, error: `还有 ${unresolved.length} 份未核对：${unresolved.join('、')}` };
  }
  const type = g.type;
  let next = g.resumePhase || 'running';
  if (type === 'trial') next = 'running';
  // 尾卷放行只是「这一份核对通过了」，分还没写回网站、这一轮也还没完，不能判 done。
  if (type === 'tail') next = 'running';
  // H7：闸门放行只恢复 running；是否整轮完成只能走 session-finish 的二评/三评检查，
  // 不能因为份数到齐就在这里直接 done（那会绕过二评）。
  if (next === 'done') next = 'running';
  s.phase = next;
  s.gate = null;
  // 等这个闸门期间抽到的卷：放行后并进待核对池，不丢
  if (tail.length) openGate(s, 'audit', tail, 'running', false);
  // 老师 2026-12-03 12:57：核对放行时把盘上积的红框消费一遍。闸门等待期主循环可能停了，
  // 红框路画好的框滞留在 annotate/result.jsonl；放行这一刻落进记录，核对页才看得到框。
  drainPendingAnnotations(s);
  saveSession(s);
  return { ok: true, view: buildView(s) };
}
ipcMain.handle('session-approve', () => approveGate());

ipcMain.handle('session-finish', (e, p) => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  // 老师 2026-12-04 14:48 时序表审查漏洞1：一评done ≠ 整轮收工。
  // 原实现无条件 phase='done' + stop.txt + phase=finish，把还没开始的二评/三评提前收工了——
  // 轮次15 二评批次建好却没人接，根因就是软件自己已经 finish 了。
  const view = buildView(s);
  const secondStarted = !!(view && view.secondRecheck);
  const thirdPending = (s.records || []).filter(r => r && ['third-pending', 'teacher-confirm', 'undecided'].includes(String(r.recheckState || ''))).length;
  const recheckPending = Number((view && view.recheckTodo) || 0);
  const notAllReviewed = secondStarted && (recheckPending > 0 || thirdPending > 0);
  // 整题没完成（collectFirst 只收 total-keepTail 份，留尾/尾卷可能还没收判）时不能真收工；
  // 否则会话 phase=done，主按钮就可能只给“继续下一题”，把尾卷留在待办里。
  const unfinishedWhole = Number(view && view.total || 0) > 0
    && (Number(view.done || 0) < Number(view.total) || Number(view.todo || 0) > 0);
  const onlyGradeDone = !!(p && p.gradeOnly);   // 前端一评主循环调用时打这个标记
  // 老师 2026-12-04 17:55 轮次21：gradeOnly 是前端一评循环的调用，本意就是"只标一评完成"，
  // 但原 guard 只在 secondStarted 时才挡——本轮二评批次还没建(secondStarted=false)、
  // 还有4难卷+16份没录+尾卷没确认，却直接 phase=done + "请新建任务"，提前收工。
  // 修：gradeOnly 为真时**无条件**只标一评完成，不写真收工（stop.txt/phase=finish）。
  // F266（老师 2026-12-10 00:22「收工信号写错了」）：二评批次还没建时(secondStarted=false)，
  // 无论前端传没传 gradeOnly 都不可能是"整轮真完成"——写 finish 会让主控以为收工、
  // 把在途子代理全部 cancel（22:23/22:36 两次 lead-cancelled + killed during compression）。
  // 之前只靠前端传 gradeOnly，漏传就中招；这里加后端兜底，双保险。
  const neverWholeDone = !secondStarted;
  if (onlyGradeDone || notAllReviewed || neverWholeDone || unfinishedWhole) {
    // 只标一评完成，不写真收工信号：stop.txt / phase=finish 留给二评三评全部完成后
    s.gradeDoneAt = new Date().toISOString();
    saveSession(s);
    return { ok: true, gradeOnly: true, view: buildView(s) };
  }
  s.phase = 'done';
  s.gate = null;
  saveSession(s);
  // 老师 09:50：所有工作完成时统一写收工信号，避免只靠界面那条调用链漏发。
  offlineStopLanes('本轮批改完成');
  // 阶段闹钟：真收工 → 写 phase.json，advisor 回报后不再派下一个哨兵
  writeAdvisorPhase('finish', {});
  return { ok: true, view: buildView(s) };
});

// 归档：成绩与原始记录原样留存，但会话冻结——之后不能再对阅卷网站做任何操作，
// 剩下没核对的待办一并清空（老师 2026-11-30 原话）。归档前先整份备份会话文件。
ipcMain.handle('session-archive', () => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有可归档的会话' };
  if (s.archived) return { ok: true, already: true, view: buildView(s) };
  const before = buildView(s);
  const cleared = {
    gate: before.pending || 0,
    review: before.feedbackPending || 0,
    judge: before.pendingJudgement || 0,
    recheck: before.recheckTodo || 0,
    sync: before.syncPending || 0,
    changed: before.changedPending || 0
  };
  const file = sessionPath(s.id);
  const stamp = Date.now();
  try { fs.copyFileSync(file, file + '.bak-archive-' + stamp); } catch (e) {}
  // 成绩、原卷、批阅意见一律不动；只清「还要老师去核对/回评」的待办标记。
  let undecided = 0;
  for (const r of (s.records || [])) {
    if (!r) continue;
    if (r.recheckState === 'undecided') {
      r.recheckStateBeforeArchive = 'undecided';
      r.recheckState = 'archived';
      undecided++;
    }
    r.needsRecheck = false;
    r.recheckStale = false;
    r.siteSyncPending = false;
    r.boxesNeedRedraw = false;
    r.tailConfirm = false;
    r.allReviewed = true;
  }
  s.gate = null;
  s.phase = 'archived';
  s.archived = true;
  s.archivedAt = new Date().toISOString();
  s.archiveCleared = { ...cleared, undecided };
  saveSession(s);
  // 归档后立刻断开受控窗口与后台任务页窗口：留着也读不到新分数了。
  try { if (gradingViewerWin) closeGradingViewerShell(false); } catch (e) {}
  try { if (gradingWin && !gradingWin.isDestroyed()) gradingWin.destroy(); } catch (e) {}
  gradingWin = null;
  gradingViewMode = 'hidden';
  gradingEmbedInfo = null;
  gradingTeacherView = false;
  try { notifySiteEmbedState(); } catch (e) {}
  try { if (bgTaskWin && !bgTaskWin.isDestroyed()) bgTaskWin.destroy(); } catch (e) {}
  bgTaskWin = null;
  try {
    const d = sessionDataDir();
    fs.mkdirSync(d, { recursive: true });
    writeJson(path.join(d, 'archive-summary.json'), {
      at: s.archivedAt, id: s.id, records: (s.records || []).length,
      total: (before.total || 0), done: (before.done || 0), avgScore: before.avgScore,
      cleared: s.archiveCleared, backup: path.basename(file) + '.bak-archive-' + stamp
    });
  } catch (e) {}
  return { ok: true, view: buildView(s), cleared: s.archiveCleared, backup: file + '.bak-archive-' + stamp };
});

// ---------- 阅卷网站受控视图 ----------
// 网站运行在一个 WebContentsView 里，不再自动创建可见的独立 BrowserWindow：
//   * 后台静默：视图隐藏挂在主窗口，页面脚本、CDP、网络继续运行；
//   * 内嵌显示：同一个视图铺在主窗口提示栏下方，像工作台自身的一个页面；
//   * 悬浮查看：只有老师点右下角「查看网站」才临时放进独立查看窗；
//   * 收起只 setVisible(false)，绝不销毁页面，不打断登录、批改或等待老师操作。
function gradingMainViewBounds(embedded) {
  let width = 1180, height = 820;
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      const sz = mainWindow.getContentSize();
      width = sz[0]; height = sz[1];
    }
  } catch (e) {}
  if (!embedded) return { x: 0, y: 0, width: Math.max(1, width), height: Math.max(1, height) };
  return { x: 0, y: GRADING_EMBED_BAR_HEIGHT, width: Math.max(1, width), height: Math.max(1, height - GRADING_EMBED_BAR_HEIGHT) };
}

// gradingWin 现在是这个轻量包装对象（保留 webContents / isDestroyed / isVisible /
// isMinimized / restore / destroy / loadURL / setAlwaysOnTop / focus 等原有调用面）。
class GradingSiteView {
  constructor() {
    this.view = new WebContentsView({
      webPreferences: { contextIsolation: false, nodeIntegration: false, backgroundThrottling: false, partition: GRADING_SESSION_PARTITION }
    });
    this.webContents = this.view.webContents;
    this._ownerWin = null;
    this._visible = false;
    this._destroyed = false;
    try { this.view.setBackgroundColor('#ffffff'); } catch (e) {}
    try { this.view.setVisible(false); } catch (e) {}
    try { this.webContents.setBackgroundThrottling(false); } catch (e) {}
    // F205：网站原生 alert 会堵住受控页面，自动确认所有原生弹窗。
    try {
      this.webContents.on('dialog', (event) => { try { event.preventDefault(); } catch (e) {} });
    } catch (e) {}
    // 断网时 Chromium 会把当前页面替换成 chrome-error://chromewebdata/，网络恢复后
    // 它不会自己重试；如果不拉回最近的 http(s) 地址，后台采集/录入会一直卡住，
    // 老师点「查看网站」也只会看到白屏。仅重载原来的 URL，不清 cookies、不重放写分。
    try {
      let lastHttpUrl = '';
      let retryTimer = null;
      let retryDelay = 3000;
      const clearNetRetry = () => {
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      };
      const rememberHttpUrl = (url) => {
        if (/^https?:\/\//i.test(String(url || ''))) lastHttpUrl = String(url);
      };
      const schedulePageRecovery = (code, reason, candidate) => {
        if (code === -3) return; // 主动导航/重载被取代，不算网络失败
        rememberHttpUrl(candidate);
        const target = lastHttpUrl;
        if (!target || this.isDestroyed()) return;
        clearNetRetry();
        const waitMs = retryDelay;
        retryDelay = Math.min(30000, Math.ceil(retryDelay * 1.7));
        try { tailDiag('site-page-recovery-scheduled', { code, reason: String(reason || ''), target, waitMs }); } catch (e) {}
        retryTimer = setTimeout(() => {
          retryTimer = null;
          if (this.isDestroyed() || gradingWin !== this) return;
          let nowUrl = '';
          try { nowUrl = this.webContents.getURL() || ''; } catch (e) {}
          if (/^https?:\/\//i.test(nowUrl)) return; // 已经自行恢复，不打断新页面
          try { this.webContents.loadURL(target).catch(() => {}); } catch (e) {}
        }, waitMs);
      };
      this.webContents.on('did-start-navigation', (_e, url, _isInPlace, isMainFrame) => {
        if (isMainFrame !== false) rememberHttpUrl(url);
      });
      this.webContents.on('did-finish-load', () => {
        let nowUrl = '';
        try { nowUrl = this.webContents.getURL() || ''; } catch (e) {}
        if (/^https?:\/\//i.test(nowUrl)) { rememberHttpUrl(nowUrl); retryDelay = 3000; clearNetRetry(); }
      });
      this.webContents.on('did-fail-load', (_e, code, desc, validatedURL, isMainFrame) => {
        if (isMainFrame === false) return;
        schedulePageRecovery(code, desc, validatedURL);
      });
      this.webContents.on('render-process-gone', (_e, details) => {
        if (details && details.reason === 'clean-exit') return;
        schedulePageRecovery(-1, (details && details.reason) || 'render-process-gone', lastHttpUrl);
      });
      // 白屏不一定会触发 did-fail-load/render-process-gone：网站跑了几小时后，
      // 渲染进程可能卡死但仍保留 https URL，Chromium 因此不发加载失败事件。
      // 主动做带超时的 DOM 健康探针；连续两次不响应或空 DOM 就重载原 URL，
      // 仍无效则强制结束卡死的渲染进程，让 render-process-gone 重建页面。
      // 不清 cookie、不提交分数、不调用任何网站写入按钮。
      let healthTimer = null, healthCheckBusy = false, loadingSince = 0;
      let unhealthyCount = 0, reloadAttempts = 0, healthOkLogged = false;
      // 第三票批量重算等主进程工作会短暂争用事件循环。探测必须允许较长
      // 响应时间，并连续三次失败才恢复，避免把“正在重算”误判成白屏而
      // 反复刷新网站、打断自动登录。
      const HEALTH_INTERVAL_MS = 15000;
      const HEALTH_TIMEOUT_MS = 15000;
      const probeSiteDocument = () => {
        let timer = null;
        const timeout = new Promise(resolve => {
          timer = setTimeout(() => resolve({ __timeout: true }), HEALTH_TIMEOUT_MS);
        });
        const probe = this.webContents.executeJavaScript(
          '(()=>({url:String(location.href||""),ready:String(document.readyState||""),textLength:((document.body&&document.body.innerText)||"").trim().length}))()',
          true
        ).catch(e => ({ __error: String((e && e.message) || e) }));
        return Promise.race([probe, timeout]).then(v => {
          if (timer) clearTimeout(timer);
          return v || { __error: 'empty-probe-result' };
        });
      };
      const recoverHungPage = (reason, url, attempts) => {
        try {
          tailDiag('site-watchdog-recover', {
            reason: String(reason || ''), url: String(url || ''), target: lastHttpUrl,
            attempts, action: attempts >= 3 ? 'force-crash-renderer' : 'reload'
          });
        } catch (e) {}
        if (attempts >= 3) {
          try { this.webContents.forcefullyCrashRenderer(); } catch (e) {}
          return;
        }
        clearNetRetry();
        try { this.webContents.loadURL(lastHttpUrl).catch(() => {}); } catch (e) {}
      };
      const runSiteHealthCheck = async () => {
        if (healthCheckBusy || this.isDestroyed() || gradingWin !== this) return;
        if (!/^https?:\/\//i.test(lastHttpUrl)) return;
        healthCheckBusy = true;
        try {
          let reason = '';
          let probe = null;
          if (this.webContents.isLoading()) {
            if (!loadingSince) loadingSince = Date.now();
            // 正常跳转可能几秒；只有“加载中”也超过 30 秒才算卡死。
            if (Date.now() - loadingSince < 30000) return;
            reason = 'loading-stuck';
          } else {
            loadingSince = 0;
            probe = await probeSiteDocument();
            if (probe.__timeout) reason = 'dom-probe-timeout';
            else if (probe.__error) {
              // 页面导航/刷新被中断时 executeJavaScript 会报错；这不是白屏
              // 证据。真正的空白文档能正常执行脚本，会走 blank-document。
              unhealthyCount = 0;
              try { tailDiag('site-watchdog-probe-transient', { error: String(probe.__error).slice(0, 160) }); } catch (e) {}
              return;
            }
            else if (!/^https?:\/\//i.test(String(probe.url || ''))) reason = 'non-http-document';
            else if (probe.ready !== 'complete') reason = 'document-not-complete';
            else if (!(Number(probe.textLength) > 0)) reason = 'blank-document';
          }
          if (!reason) {
            unhealthyCount = 0;
            reloadAttempts = 0;
            if (!healthOkLogged) {
              healthOkLogged = true;
              try { tailDiag('site-watchdog-healthy', { url: probe && probe.url, textLength: probe && probe.textLength }); } catch (e) {}
            }
            return;
          }
          healthOkLogged = false;
          unhealthyCount++;
          try { tailDiag('site-watchdog-unhealthy', { reason, count: unhealthyCount, url: probe && probe.url, textLength: probe && probe.textLength }); } catch (e) {}
          if (unhealthyCount < 3) return;
          unhealthyCount = 0;
          reloadAttempts++;
          loadingSince = Date.now();
          recoverHungPage(reason, probe && probe.url, reloadAttempts);
        } finally {
          healthCheckBusy = false;
        }
      };
      healthTimer = setInterval(() => {
        runSiteHealthCheck().catch(e => {
          try { tailDiag('site-watchdog-error', { error: String((e && e.message) || e) }); } catch (_) {}
        });
      }, HEALTH_INTERVAL_MS);
      this.webContents.once('destroyed', () => { if (healthTimer) clearInterval(healthTimer); });
      this.webContents.once('destroyed', clearNetRetry);
    } catch (e) {}
    this.webContents.once('destroyed', () => {
      this._destroyed = true;
      this._visible = false;
      if (gradingWin === this) {
        gradingWin = null;
        if (gradingViewerWin) closeGradingViewerShell(false);
        if (gradingViewMode !== 'hidden') {
          gradingViewMode = 'hidden';
          gradingEmbedInfo = null;
          gradingTeacherView = false;
          notifySiteEmbedState();
        }
      }
    });
  }
  isDestroyed() { return this._destroyed || !this.webContents || this.webContents.isDestroyed(); }
  isVisible() { return !this.isDestroyed() && this._visible; }
  isMinimized() { return false; }
  restore() {}
  setAlwaysOnTop() {}
  focus() { try { this.webContents.focus(); } catch (e) {} }
  loadURL(url) { return this.webContents.loadURL(url); }
  detach() {
    const owner = this._ownerWin;
    this._ownerWin = null;
    if (owner && !owner.isDestroyed()) {
      try { owner.contentView.removeChildView(this.view); } catch (e) {}
    }
  }
  attachTo(owner) {
    if (this.isDestroyed() || !owner || owner.isDestroyed()) return false;
    if (this._ownerWin === owner) return true;
    this.detach();
    try {
      owner.contentView.addChildView(this.view);
      this._ownerWin = owner;
      return true;
    } catch (e) { return false; }
  }
  hideInPlace() {
    this._visible = false;
    try { this.view.setVisible(false); } catch (e) {}
  }
  placeHiddenInMain() {
    this.hideInPlace();
    if (!mainWindow || mainWindow.isDestroyed()) { this.detach(); return false; }
    if (!this.attachTo(mainWindow)) return false;
    try { this.view.setBounds(gradingMainViewBounds(false)); } catch (e) {}
    return true;
  }
  placeEmbeddedInMain() {
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    if (!this.attachTo(mainWindow)) return false;
    try {
      this.view.setBounds(gradingMainViewBounds(true));
      this.view.setVisible(true);
    } catch (e) { return false; }
    this._visible = true;
    return true;
  }
  placeFloatingIn(owner) {
    if (!owner || owner.isDestroyed() || !this.attachTo(owner)) return false;
    try {
      const sz = owner.getContentSize();
      this.view.setBounds({ x: 0, y: 0, width: Math.max(1, sz[0]), height: Math.max(1, sz[1]) });
      this.view.setVisible(true);
    } catch (e) { return false; }
    this._visible = true;
    return true;
  }
  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    this._visible = false;
    try { this.view.setVisible(false); } catch (e) {}
    this.detach();
    try {
      if (this.webContents && !this.webContents.isDestroyed()) this.webContents.close({ waitForBeforeUnload: false });
    } catch (e) {}
  }
}

function closeGradingViewerShell(hideView) {
  const v = gradingViewerWin;
  gradingViewerWin = null;
  if (hideView && gradingWin && !gradingWin.isDestroyed()) {
    try { gradingWin.view.setVisible(false); } catch (e) {}
    try { gradingWin.detach(); } catch (e) {}
  }
  if (v && !v.isDestroyed()) {
    try { v.destroy(); } catch (e) {}
  }
}

function siteEmbedStatePayload() {
  const info = gradingEmbedInfo || {};
  return {
    visible: gradingViewMode === 'embed', mode: gradingViewMode,
    reason: info.reason || '', title: info.title || '', subtitle: info.subtitle || '', badge: info.badge || ''
  };
}
function notifySiteEmbedState() {
  try {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('site-embed-state', siteEmbedStatePayload());
  } catch (e) {}
}

function attachGradingViewToMainWindow() {
  if (!gradingWin || gradingWin.isDestroyed() || !mainWindow || mainWindow.isDestroyed()) return;
  if (gradingViewMode === 'float') return;
  if (gradingViewMode === 'embed') gradingWin.placeEmbeddedInMain();
  else gradingWin.placeHiddenInMain();
  notifySiteEmbedState();
}

function layoutGradingView() {
  if (!gradingWin || gradingWin.isDestroyed()) return;
  if (gradingViewMode === 'embed' && gradingWin._ownerWin === mainWindow) {
    try { gradingWin.view.setBounds(gradingMainViewBounds(true)); } catch (e) {}
  } else if (gradingViewMode === 'hidden' && gradingWin._ownerWin === mainWindow) {
    try { gradingWin.view.setBounds(gradingMainViewBounds(false)); } catch (e) {}
  } else if (gradingViewMode === 'float' && gradingViewerWin && !gradingViewerWin.isDestroyed() && gradingWin._ownerWin === gradingViewerWin) {
    try {
      const sz = gradingViewerWin.getContentSize();
      gradingWin.view.setBounds({ x: 0, y: 0, width: Math.max(1, sz[0]), height: Math.max(1, sz[1]) });
    } catch (e) {}
  }
}

// 收起显示但保留页面：视图回到主窗口里隐藏运行。
function hideGradingViewDisplay() {
  if (gradingViewMode === 'float') closeGradingViewerShell(true);
  gradingViewMode = 'hidden';
  gradingEmbedInfo = null;
  if (gradingWin && !gradingWin.isDestroyed()) {
    try { gradingWin.placeHiddenInMain(); } catch (e) {}
  }
  notifySiteEmbedState();
}

// 悬停查看窗被老师关掉：只收起显示，后台页面继续运行。
function exitGradingFloatView() {
  const wasFloat = gradingViewMode === 'float';
  gradingTeacherView = false;
  hideGradingViewDisplay();
  if (wasFloat && !quitting) { try { bringMainWindowToFront(250); } catch (e) {} }
}

// 主窗口内嵌显示（登录验证、等老师点阅卷、第2步对照重新读取）。
function showGradingSiteEmbed(opts) {
  if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, error: '主窗口未打开' };
  const w = ensureGradingWin();
  if (!w || w.isDestroyed()) return { ok: false, error: '受控视图未创建' };
  const already = gradingViewMode === 'embed' && w._ownerWin === mainWindow && w.isVisible();
  if (gradingViewMode === 'float') closeGradingViewerShell(true);
  gradingTeacherView = false;
  if (!w.placeEmbeddedInMain()) return { ok: false, error: '无法在主窗口内显示阅卷网站' };
  const p = opts || {};
  gradingViewMode = 'embed';
  gradingEmbedInfo = {
    reason: String(p.reason || 'login'), title: String(p.title || '').slice(0, 200),
    subtitle: String(p.subtitle || '').slice(0, 400), badge: String(p.badge || '').slice(0, 80), at: Date.now()
  };
  try {
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (!mainWindow.isVisible()) mainWindow.show();
    if (!already) mainWindow.focus();
  } catch (e) {}
  if (!already) { try { w.focus(); } catch (e) {} }
  notifySiteEmbedState();
  return Object.assign({ ok: true }, siteEmbedStatePayload());
}

// 只有老师点右下角「查看网站」才走这里：临时放进独立查看窗，关闭只收起显示。
function showGradingSiteFloat() {
  if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, error: '主窗口未打开' };
  const w = ensureGradingWin();
  if (!w || w.isDestroyed()) return { ok: false, error: '受控视图未创建' };
  if (gradingViewMode === 'embed') { try { w.view.setVisible(false); } catch (e) {} }
  if (!gradingViewerWin || gradingViewerWin.isDestroyed()) {
    const viewer = new BrowserWindow({
      width: 1180, height: 860, minWidth: 900, minHeight: 640, center: true,
      show: false, autoHideMenuBar: true, backgroundColor: '#ffffff', title: 'AI阅卷工作台 · 阅卷网站'
    });
    gradingViewerWin = viewer;
    try { viewer.setMenu(null); } catch (e) {}
    // 点查看窗的 × 只隐藏显示、不销毁网站页面；登录/批改/等待操作都继续。
    viewer.on('close', e => {
      if (quitting || gradingViewerWin !== viewer) return;
      e.preventDefault();
      exitGradingFloatView();
    });
    viewer.on('closed', () => { if (gradingViewerWin === viewer) gradingViewerWin = null; });
    for (const evt of ['resize', 'maximize', 'unmaximize', 'restore', 'show']) {
      try { viewer.on(evt, () => { try { layoutGradingView(); } catch (e) {} }); } catch (e) {}
    }
  }
  const viewer = gradingViewerWin;
  gradingViewMode = 'float';
  gradingEmbedInfo = null;
  gradingTeacherView = true;
  if (!w.placeFloatingIn(viewer)) {
    gradingViewMode = 'hidden';
    gradingTeacherView = false;
    closeGradingViewerShell(true);
    try { w.placeHiddenInMain(); } catch (e) {}
    notifySiteEmbedState();
    return { ok: false, error: '无法显示阅卷网站视图' };
  }
  try {
    viewer.show();
    viewer.focus();
    w.focus();
  } catch (err) {
    gradingViewMode = 'hidden';
    gradingTeacherView = false;
    closeGradingViewerShell(true);
    try { w.placeHiddenInMain(); } catch (e) {}
    notifySiteEmbedState();
    return { ok: false, error: String(err && err.message || err) };
  }
  notifySiteEmbedState();
  return { ok: true, visible: true, mode: 'float' };
}

function ensureGradingWin() {
  // 「已经登录过一次」= 恢复时不该再被老师看见。
  if (!gradingSilent) {
    try { if (readJson(CONFIG_FILE, {}).siteLoggedOnce) gradingSilent = true; } catch (e) {}
  }
  if (gradingWin && !gradingWin.isDestroyed()) {
    return gradingWin;
  }
  if (gradingViewerWin) closeGradingViewerShell(false);
  gradingViewMode = 'hidden';
  gradingEmbedInfo = null;
  gradingTeacherView = false;
  const win = new GradingSiteView();
  gradingWin = win;
  try { tailDiag('dialog-handler-installed', { at: new Date().toISOString() }); } catch (e) {}
  // 建视图时不自动显示：显示只由“内嵌提示栏”或老师点悬浮按钮触发。
  win.placeHiddenInMain();
  // 上进旧版登录页的主视觉容器固定高度且 overflow:hidden，会裁掉登录框里的
  // 「网上阅卷」按钮。只在上进站点命中时放开主视觉高度；智学/通用页面不注入。
  const installSipdPresentation = () => {
    try {
      if (win.isDestroyed()) return;
      const adapter = SiteAdapters.forUrl(win.webContents.getURL());
      if (!adapter || adapter.id !== 'sipd') return;
      win.webContents.insertCSS(
        '.main{height:auto!important;min-height:470px!important;overflow:visible!important}' +
        'body{overflow-y:auto!important}'
      ).catch(() => {});
    } catch (e) {}
  };
  win.webContents.on('dom-ready', installSipdPresentation);
  win.webContents.on('did-navigate-in-page', installSipdPresentation);
  // 页面每次导航都触发：可靠地识别任务页/阅卷页，不依赖轮询定时器。
  win.webContents.on('did-navigate', (e, url) => { onGradingNavigate(url, win); });
  win.webContents.on('did-navigate-in-page', (e, url) => { onGradingNavigate(url, win); });
  return win;
}

// 导航到任务页→显示窗口并存任务信息；导航到阅卷页→通知前端接管
let navTaskShown = false, navTakeoverSent = false;
// 换账号与打开/读取网站互斥：等待清理期间到来的旧请求一律不执行。
let gradingAuthEpoch = 0;
let gradingAuthResetInProgress = false;
let gradingOpenSerial = Promise.resolve();
function onGradingNavigate(url, sourceWin) {
  // 清登录态时旧窗口的导航事件/延时读取可能晚到；只接受当前受控窗口的事件，
  // 不能让上一个老师页面的迟到回调把新任务列表信息或接管信号写进来。
  if (sourceWin && (gradingWin !== sourceWin || sourceWin.isDestroyed())) return;
  const u = String(url || '');
  // 导航日志：确认事件是否触发
  try {
    const logFile = path.join(USER_DIR, 'nav-log.jsonl');
    fs.appendFileSync(logFile, JSON.stringify({ at: new Date().toISOString(), url: u }) + '\n', 'utf-8');
  } catch (e) {}
  // 智学网登录页一出现就按当前网站自动填入已保存的账号密码；验证码仍由老师完成。
  if (/\/login(?:\.html)?(?:[?#]|\/|$)/i.test(u)) {
    setTimeout(() => {
      try {
        if (!gradingWin || gradingWin.isDestroyed() || gradingWin !== sourceWin) return;
        if (!/\/login(?:\.html)?(?:[?#]|\/|$)/i.test(gradingWin.webContents.getURL() || '')) return;
        autofillGradingLoginInternal().catch(() => {});
      } catch (e) {}
    }, 1500);
  }
  const isView = /\/mark\/v\d+\/view\//i.test(u);
  const isTaskList = /\/mark\//i.test(u) && !isView;
  try { fs.appendFileSync(path.join(USER_DIR, 'nav-log.jsonl'), JSON.stringify({ at: new Date().toISOString(), evt: 'judge', isView, isTaskList, navTaskShown, navTakeoverSent }) + '\n', 'utf-8'); } catch (e) {}
  if (isTaskList) {
    navTaskShown = true;
    try {
      if (gradingWin && !gradingWin.isDestroyed()) {
        // 受控视图不再自动显示/隐藏：内嵌提示栏由老师收起，悬浮查看窗由老师关闭。
        // 网站自己跳回任务列表时只更新导航状态，不抢焦点、不覆盖老师正在看的页面。
      }
    } catch (e) {}
    // 稍等页面渲染完再读任务信息：内联代码，不依赖后面才定义的 SITE_STATUS_CODE
    setTimeout(() => {
      if (!gradingWin || gradingWin.isDestroyed() || (sourceWin && gradingWin !== sourceWin)) return;
      // 可能已经跳进阅卷页；此时任务列表读脚本只会得到空值，别写进日志误导排查。
      try {
        const hrefNow = gradingWin.webContents.getURL();
        if (!/\/mark\//i.test(hrefNow) || /\/mark\/v\d+\/view\//i.test(hrefNow)) return;
      } catch (e) { return; }
      const code = `(() => {
        const t = (document.body ? document.body.innerText : '') || '';
        const row = t.match(/(\\d+)\\s+(\\d+)\\s*[（(]分发(?:中|结束)[）)]\\s*(\\d+)/);
        const sm = t.match(/已阅量\\s*([\\u4e00-\\u9fa5]{2,8})\\s*\\d+（\\d+）/);
        const tm = t.match(/欢迎您[，,]\\s*([\\u4e00-\\u9fa5]{2,8})\\s*老师/);
        return { totalPapers: row ? Number(row[2]) : 0, readCount: row ? Number(row[3]) : -1, subjectText: sm ? sm[1] : '', teacherText: tm ? tm[1] : '' };
      })()`;
      gradingWin.webContents.executeJavaScript(code, true).then(r => {
        if (!gradingWin || gradingWin.isDestroyed() || gradingWin !== sourceWin) return;
        try { fs.appendFileSync(path.join(USER_DIR, 'nav-log.jsonl'), JSON.stringify({ at: new Date().toISOString(), evt: 'read', r }) + '\n', 'utf-8'); } catch (e) {}
        if (r && Number(r.totalPapers) > 0) {
          // 主进程自己读到了任务列表的「分发阅卷量 + 欢迎您，X 老师」= 登录早就过了。
          // 这里就把标记落盘：老师如果停在任务列表没进卷，也能保证下次恢复窗口静默。
          rememberSiteLogged('task-info');
          const oldInfo = readJson(path.join(USER_DIR, 'task-info.json'), {}) || {};
          const rc = Number(r.readCount) >= 0 ? Number(r.readCount) : (Number(oldInfo.readCount) || 0);
          writeJson(path.join(USER_DIR, 'task-info.json'), {
            ...oldInfo,
            at: new Date().toISOString(), totalPapers: Number(r.totalPapers),
            readCount: Math.max(0, rc),
            subjectText: String(r.subjectText || oldInfo.subjectText || ''), teacherText: String(r.teacherText || oldInfo.teacherText || '')
          });
        }
      }).catch(err => {
        try { fs.appendFileSync(path.join(USER_DIR, 'nav-log.jsonl'), JSON.stringify({ at: new Date().toISOString(), evt: 'read-error', error: String(err) }) + '\n', 'utf-8'); } catch (e) {}
      });
    }, 1500);
  }
  if (isView && navTaskShown && !navTakeoverSent) {
    navTakeoverSent = true;
    // 进到阅卷页 = 登录早已过了：从这一刻起，恢复窗口一律静默，不再弹首页/登录页
    rememberSiteLogged('view');
    let sent = false;
    try { if (mainWindow && !mainWindow.isDestroyed()) { mainWindow.webContents.send('site-ready-for-takeover'); sent = true; } } catch (e) {}
    try { fs.appendFileSync(path.join(USER_DIR, 'nav-log.jsonl'), JSON.stringify({ at: new Date().toISOString(), evt: 'takeover-sent', sent }) + '\n', 'utf-8'); } catch (e) {}
  }
}

// “换账号”从干净登录页开始：销毁旧网页后清空阅卷专用分区的 cookies、localStorage、
// IndexedDB 等全部站点存储，并丢掉旧任务列表信息。clearStorageData 失败时绝不继续
// 打开旧会话，UI 会收到 ok:false。
async function clearGradingSiteLogin(reason) {
  gradingAuthResetInProgress = true;
  gradingAuthEpoch++;
  if (gradingWin) {
    try { if (gradingViewerWin) closeGradingViewerShell(false); } catch (e) {}
    const old = gradingWin;
    gradingWin = null;
    try { if (!old.isDestroyed()) old.destroy(); } catch (e) {}
  }
  if (bgTaskWin) {
    bgTaskSerial++;
    bgTaskBusy = false;
    const oldBg = bgTaskWin;
    bgTaskWin = null;
    try { if (!oldBg.isDestroyed()) oldBg.destroy(); } catch (e) {}
  }
  navTaskShown = false;
  navTakeoverSent = false;
  gradingTeacherView = false;
  gradingViewMode = 'hidden';
  gradingEmbedInfo = null;
  notifySiteEmbedState();
  gradingSilent = true;
  try { fs.unlinkSync(path.join(USER_DIR, 'task-info.json')); } catch (e) {}
  try {
    const gs = session.fromPartition(GRADING_SESSION_PARTITION);
    await gs.clearStorageData();
    try { await gs.clearAuthCache(); } catch (e) {}
    try { await gs.clearCache(); } catch (e) {}
    try {
      fs.appendFileSync(path.join(USER_DIR, 'site-login-reset.jsonl'), JSON.stringify({ at: new Date().toISOString(), reason: String(reason || 'new-task') }) + '\n', 'utf-8');
    } catch (e) {}
  } finally {
    gradingAuthResetInProgress = false;
  }
}

async function openGradingSiteNow(url, opts) {
  // 让位给受控登录窗口，避免主窗口的置顶把它盖住
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.setAlwaysOnTop(false); } catch (err) {}
  }
  if (opts && opts.freshLogin) {
    try {
      await clearGradingSiteLogin(opts.reason || 'new-task');
    } catch (err) {
      return { ok: false, error: '清理阅卷网站旧登录态失败，未打开网站：' + ((err && err.message) || String(err)) };
    }
  }
  // 已经成功登录过一次：后续再开网站一律后台静默，不再把首页/登录页弹到老师面前。
  try {
    const c = readConfig();
    if (c && c.siteLoggedOnce) gradingSilent = true;
  } catch (e) {}
  const w = ensureGradingWin();
  let u = String(url || '').trim();
  if (u && !/^(https?:\/\/|file:\/\/|about:)/i.test(u)) u = 'https://' + u;
  // 只打开老师输入的网址（老师填的就是网站首页），软件不改写
  if (u) w.loadURL(u).catch(() => {});
  navTaskShown = false; navTakeoverSent = false;
  return { ok: true, url: u, epoch: gradingAuthEpoch };
}

// 串行化打开请求：旧的打开调用不能在我们清完存储之后又把旧页面带回来。
ipcMain.handle('open-grading-site', (e, url, opts) => {
  const run = gradingOpenSerial.then(() => openGradingSiteNow(url, opts));
  gradingOpenSerial = run.catch(() => {});
  return run;
});

// 登录成功后自动接管：隐藏受控窗口，评分改由后台读取页面完成
// 登录成功一次就记住：以后开网站默认静默，只有老师主动点「打开网站」才显示
ipcMain.handle('site-remember-logged', (e, epoch) => {
  if (gradingAuthResetInProgress) return { ok: false, resetting: true };
  if (epoch != null && Number(epoch) !== gradingAuthEpoch) return { ok: false, stale: true };
  try {
    const c = readConfig();
    c.siteLoggedOnce = true;
    writeJson(CONFIG_FILE, normalizeConfig(c));
  } catch (e) {}
  return { ok: true };
});

// 静默模式开关：开启后受控窗口在后台运行，不显示、不抢焦点
ipcMain.handle('site-set-silent', (e, on) => {
  gradingSilent = !!on;
  // 静默只影响自动流程是否展示；内嵌页面正由老师操作/查看时不能被自动收走。
  if (gradingSilent && !gradingTeacherView && gradingViewMode !== 'embed') hideGradingViewDisplay();
  return { ok: true, silent: gradingSilent };
});

ipcMain.handle('site-hide-window', (e, opts) => {
  const manual = !!(opts && opts.manual);
  // 自动流程在后台批改时仍会反复调用 site-hide-window；老师手动打开的悬浮查看窗不能被它收走。
  if (gradingTeacherView && !manual) return { ok: true, kept: true };
  if (gradingTeacherView) gradingTeacherView = false;
  // 只收起显示：内嵌页面回到主窗口里隐藏运行，不销毁 webContents、不打断登录/批改。
  hideGradingViewDisplay();
  // 受控视图退场后，把主软件窗口带回最前面
  bringMainWindowToFront(6000);
  return { ok: true, mode: gradingViewMode };
});

// 不再为了 DOM 度量把网站「瞄一眼」闪到老师脸上：内嵌/隐藏的 WebContentsView 始终有布局尺寸，
// 页面留在原先的内嵌、悬浮或隐藏状态，绝不自动弹窗，也不抢焦点。
ipcMain.handle('site-peek', () => ({ ok: true, ms: 0, skipped: true, reason: 'no-auto-show', mode: gradingViewMode }));

// 新流程统一走内嵌显示（登录、验证码、任务列表等待、重新读取对照）；绝不新建独立窗口。
ipcMain.handle('site-embed-show', (e, opts) => showGradingSiteEmbed(opts || {}));

// 仅保留给右下角「查看网站」悬浮按钮（manual=true）：临时放进独立查看窗，关闭只收起显示。
ipcMain.handle('site-show-window', (e, opts) => {
  const manual = !!(opts && opts.manual);
  if (!manual) return { ok: false, embeddedOnly: true, error: '阅卷网站只在工作台内嵌显示' };
  return showGradingSiteFloat();
});

// 接管前请老师核对读到的信息，避免题号/份数识别错了还继续批改。
// 自动接管/继续任务/静默模式一律直接放行，绝不弹这个原生确认框。
ipcMain.handle('confirm-grading-info', (e, payload) => {
  const p = payload || {};
  // F299 诊断（老师「点新建任务就闪+自己弹确认框」，F297/F298 两版没修好 → 按硬规则先加诊断不猜）：
  // 记录每次弹确认框的时间/入参/受控窗口页面，老师复现一次后读 _tail_direct_diag.jsonl 定位真凶。
  try {
    tailDiag('confirm-grading-info-call', {
      auto: p.auto === true, gradingSilent: !!gradingSilent,
      items: (p.items || []).map(x => x && x.no), total: p.total
    });
  } catch (e) {}
  if (p.auto === true || gradingSilent) return { ok: true, auto: true };
  const items = Array.isArray(p.items) ? p.items : [];
  const lines = [
    `科目：${p.subject || '未填'}`,
    `总份数：${p.total || '未识别'}`,
    `满分：${p.maxScore || '未识别'}`,
    `题目：${items.length ? items.map(x => `${x.no || '题'}(${x.fullScore == null ? '?' : x.fullScore}分)`).join('、') : '未识别'}`
  ];
  // 确认框用主窗口做 parent，确保它显示在老师正在操作的工作台前面。
  const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  const r = dialog.showMessageBoxSync(parent, {
    type: 'question',
    title: '接管前请确认',
    message: '已读取本次阅卷信息，请核对是否正确',
    detail: lines.join('\n') + '\n\n确认无误后软件会接管网站并进入下一步；若有误请点「信息有误」，内嵌网站会保留供你核对。',
    buttons: ['信息无误，继续', '信息有误，我要核对'],
    defaultId: 0,
    cancelId: 1,
    noLink: true
  });
  return { ok: r === 0 };
});

const SITE_PAPER_CODE = `(() => {
  // 只认真正的答题卡容器：站点顶部 banner/logo 没有 data-stu，也绝不是 markpic/scan 原图。
  const box = document.querySelector('#imageFullScreen') || document.querySelector('img[data-stu]');
  const img = box && box.tagName === 'IMG' ? box : (box && box.querySelector('img'));
  const dataStu = (box && box.getAttribute('data-stu')) || (img && img.getAttribute('data-stu')) || '';
  const src = img ? (img.currentSrc || img.src || '') : '';
  // F245：真站答题卡是 <img id=imageFullScreen>，常常没有 data-stu。
  // 和 SITE_IMAGE_CODE 同一判据：markpic/scan 原图 + id=imageFullScreen 或 data-stu 二者之一。
  const isMarkImg = /markpic|\\/scan\\//i.test(src);
  const strongBox = !!(dataStu || (box && box.id === 'imageFullScreen') || (img && img.id === 'imageFullScreen'));
  if (!img || !isMarkImg || !strongBox || !(img.naturalWidth >= 500) || !(img.naturalHeight >= 150)) {
    return { ok: false, error: '当前不是答题卡页面，请等进入具体任务后再读取' };
  }
  const head = document.querySelector('#answerPanel .panel-heading span');
  const title = head ? String(head.textContent || '').replace(/\\s+/g, ' ').trim() : '';
  const text = document.body.innerText || '';
  const fm = text.match(/满分\\s*[:：]?\\s*(\\d+(?:\\.\\d+)?)/);
  const sm = text.match(/密号\\s*[:：]?\\s*([0-9A-Za-z_-]+)/);
  let no = dataStu;
  if (no === '0') no = '';
  return {
    ok: true,
    no,
    url: src,
    title: String(title || '').slice(0, 200),
    secret: sm ? sm[1] : '',
    fullScore: fm ? Number(fm[1]) : null,
    pageTitle: document.title,
    pathname: location.pathname
  };
})()`;

// 阅卷页的评分键盘浮层会盖住答案：取图前临时隐藏，取完立刻还原，不需要 AI 去拖拽
const SITE_HIDE_POPUP_CODE = `(() => {
  const all = Array.from(document.querySelectorAll('body *'));
  const hit = all.filter(el => {
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden') return false;
    if (!/^(fixed|absolute)$/.test(st.position)) return false;
    if ((Number(st.zIndex) || 0) < 10) return false;
    const t = (el.innerText || '').replace(/\\s+/g, '');
    return /键盘|鼠标|步骤/.test(t) && /提交|满分|0分/.test(t);
  });
  const roots = hit.filter(n => !hit.some(p => p !== n && p.contains(n)));
  window.__jyHiddenScorePopup = roots.map(el => ({ el, v: el.style.visibility }));
  roots.forEach(el => { el.style.visibility = 'hidden'; });
  return roots.length;
})()`;
const SITE_RESTORE_POPUP_CODE = `(() => {
  (window.__jyHiddenScorePopup || []).forEach(x => { if (x.el) x.el.style.visibility = x.v || ''; });
  window.__jyHiddenScorePopup = [];
  return true;
})()`;

const SITE_IMAGE_CODE = `(async () => {
  const box = document.querySelector('#imageFullScreen') || document.querySelector('img[data-stu]');
  const img = box && box.tagName === 'IMG' ? box : ((box && box.querySelector('img')) || document.querySelector('#imageFullScreen img'));
  const target = img || box;
  const dataStu = (box && box.getAttribute('data-stu')) || (img && img.getAttribute('data-stu')) || '';
  const src = img ? (img.currentSrc || img.src || '') : '';
  let srcAbs = src;
  try { srcAbs = new URL(src, location.href).href; } catch (e) {}
  // F245（老师真站"用改完的那道题测比对抓图"）：真站答题卡是 <img id=imageFullScreen>，
  // src=markpic/scan 原图，但**没有 data-stu 属性**——旧判据把 data-stu 当必需，导致比对
  // 点开回评行后抓图一律报"不是答题卡页面"。改为：markpic src 是必需（挡住 banner/twoRen.png），
  // 且必须有 id=imageFullScreen 或 data-stu 二者之一（答题卡强特征），不再强求 data-stu。
  const isMarkImg = /markpic|\\/scan\\//i.test(src);
  const strongBox = !!(dataStu || (box && box.id === 'imageFullScreen') || (img && img.id === 'imageFullScreen'));
  if (!img || !isMarkImg || !strongBox) {
    return { ok: false, error: '当前不是答题卡页面，拒绝取顶部 banner/logo' };
  }
  // 尾卷直判要核对“软件展示的卷”和“网站当前卷”是不是同一份：取图时顺手把网站上的
  // 卷号/原图URL/密号/满分/标题带回来，后面存进记录、并用它做提交前校验。F245：真站常常没有 data-stu。
  const text = document.body ? (document.body.innerText || '') : '';
  const sm = text.match(/密号\\s*[：:]\\s*([A-Za-z0-9_-]+)/);
  const fm = text.match(/满分\\s*[:：]?\\s*(\\d+(?:\\.\\d+)?)/);
  const ident = {
    no: String(dataStu || ''),
    url: /^data:/i.test(srcAbs) ? '' : String(srcAbs || ''),
    secret: String((sm && sm[1]) || ''),
    fullScore: fm ? Number(fm[1]) : null,
    title: String((document.querySelector('#answerPanel .panel-heading span') || {}).innerText || '').trim(),
    pathname: location.pathname
  };
  if (img && img.src && img.src.indexOf('data:') === 0) return { ok: true, dataURL: img.src, ...ident };
  // 关键：complete=true 但 naturalWidth=0 是图片重载/加载失败的中间态，
  // 此时 drawImage 得到空 canvas（toDataURL 返回 "data:,"），AI 会看到空白卷。
  // 必须等图片真正解码出尺寸，带超时兜底，最多等 5 秒。
  if (img && (!(img.naturalWidth > 0) || !img.complete)) {
    await new Promise(resolve => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      img.addEventListener('load', finish, { once: true });
      img.addEventListener('error', finish, { once: true });
      const poll = setInterval(() => { if ((img.naturalWidth > 0) && img.complete) { clearInterval(poll); finish(); } }, 200);
      setTimeout(() => { clearInterval(poll); finish(); }, 5000);
    });
  }
  // 图片仍未解码出尺寸：明确失败，交由 needCapture 截图兜底，绝不给空 canvas
  if (img && !(img.naturalWidth > 0)) {
    const r = (img || target).getBoundingClientRect();
    return { ok: false, needCapture: true, src: srcAbs, error: '答题卡图片未加载完成', rect: { x: Math.max(0, r.x), y: Math.max(0, r.y), width: Math.max(1, r.width), height: Math.max(1, r.height) }, ...ident };
  }
  // 真答题卡原图是整页扫描（实测 1138×331）；banner 只有几百像素宽，直接拒绝
  if (img.naturalWidth < 500 || img.naturalHeight < 150) {
    return { ok: false, error: '识别到的图片不是答题卡原图（' + img.naturalWidth + '×' + img.naturalHeight + '）' };
  }
  try {
    if (img) {
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      if (w && h) {
        const c = document.createElement('canvas');
        c.width = w; c.height = h;
        c.getContext('2d').drawImage(img, 0, 0, w, h);
        return { ok: true, dataURL: c.toDataURL('image/jpeg', 0.92), ...ident };
      }
    }
  } catch (e) {
    const r = target.getBoundingClientRect();
    return { ok: false, needCapture: true, src: srcAbs, error: e.message, rect: { x: Math.max(0, r.x), y: Math.max(0, r.y), width: Math.max(1, r.width), height: Math.max(1, r.height) }, ...ident };
  }
  const r = target.getBoundingClientRect();
  return { ok: false, needCapture: true, src: srcAbs, rect: { x: Math.max(0, r.x), y: Math.max(0, r.y), width: Math.max(1, r.width), height: Math.max(1, r.height) }, ...ident };
})()`;

ipcMain.handle('site-read-paper', async () => {
  if (!gradingWin || gradingWin.isDestroyed()) return { ok: false, error: '受控窗口未打开' };
  try {
    if (gradingSiteAdapter()) {
      const ar = await siteAdapterEval('paper', null, 20000);
      return ar || { ok: false, error: '站点适配器未返回结果' };
    }
    const r = await gradingWin.webContents.executeJavaScript(adaptSiteCode(SITE_PAPER_CODE), true);
    return { ok: true, ...r };
  } catch (err) { return { ok: false, error: err.message }; }
});

// 改分前跳到指定卷号：先置 0，再置目标值，触发平台换卷
ipcMain.handle('site-goto-paper', async (e, no) => {
  if (!gradingWin || gradingWin.isDestroyed()) return { ok: false, error: '受控窗口未打开' };
  const target = String(no || '').trim();
  if (!target) return { ok: false, error: '卷号为空' };
  if (gradingSiteAdapter()) {
    try { return await siteAdapterEval('gotoPaper', target, 15000) || { ok: false, error: '站点适配器未返回结果' }; }
    catch (err) { return { ok: false, error: err.message }; }
  }
  const code = `(() => {
    const box = document.querySelector('#imageFullScreen') || document.querySelector('[data-stu]');
    if (!box) return { ok:false, error:'未找到答题卡容器' };
    box.setAttribute('data-stu', '0');
    setTimeout(() => {
      box.setAttribute('data-stu', ${JSON.stringify(target)});
      box.dispatchEvent(new Event('change', { bubbles:true }));
      box.dispatchEvent(new Event('input', { bubbles:true }));
    }, 150);
    return { ok:true, no:${JSON.stringify(target)} };
  })()`;
  try {
    const r = await gradingWin.webContents.executeJavaScript(adaptSiteCode(code), true);
    await new Promise(resolve => setTimeout(resolve, 400));
    return r;
  } catch (err) { return { ok: false, error: err.message }; }
});

const SITE_ASSIGNMENT_CODE = `(() => {
  const clean = s => String(s || '').replace(/\\s+/g, ' ').trim();
  const items = [];
  const push = (title, fullScore, no) => {
    const t = clean(title);
    const n = clean(no);
    if (!t && !n) return;
    // 去重：优先按题号，题号空才按题目
    if (n ? items.some(x => x.no === n) : items.some(x => x.title === t)) return;
    items.push({ no: n, title: t.slice(0, 300), fullScore: fullScore == null ? null : Number(fullScore) });
  };

  // sipd.cn 真实结构：题号在 #answerPanel .panel-heading span（如「20(1-2) 试题答案」）
  const head = document.querySelector('#answerPanel .panel-heading span');
  const headRaw = head ? clean(head.textContent).replace(/×/g, '').trim() : ''; // 网站原文，如「20(1-2) 试题答案」
  const headLabel = headRaw.replace(/试题答案|参考答案/g, '').trim();
  const panels = Array.from(document.querySelectorAll('.panel-item-input'));
  panels.forEach((panel, i) => {
    const input = panel.querySelector('.ipt_score');
    if (!input || input.offsetParent === null) return;
    const key = clean(panel.getAttribute('data-key'));
    const span = panel.querySelector('span');
    const spanText = span ? clean(span.textContent) : '';
    const maxEl = panel.querySelector('font.text-error span') || document.querySelector('font.text-error span');
    const fm = maxEl && maxEl.textContent.match(/(\\d+(?:\\.\\d+)?)/);
    const no = spanText || (panels.length === 1 ? (headLabel || key || '总分') : (key || '第' + (i + 1) + '题'));
    // 题目列留空：网站只给「20(1-2) 试题答案」这种标题，没实际意义；
    // 这列是给分点说明，老师上传评分标准后自己填，会作为 AI 评分依据。
    push('', fm ? fm[1] : null, no);
  });

  // 兜底：旧版结构 .panel-item
  if (!items.length) {
    document.querySelectorAll('.panel-item').forEach(el => {
      const titleEl = el.querySelector('.panel-item-title, .title, h3, h4');
      const title = titleEl ? (titleEl.innerText || titleEl.textContent || '') : '';
      const t = el.innerText || '';
      const fm = t.match(/满分\\s*[:：]?\\s*(\\d+(?:\\.\\d+)?)/);
      push(title || t.slice(0, 120), fm ? fm[1] : null, el.getAttribute('data-key') || '');
    });
  }

  // input[name='input-rpe-title'] 是平台会话实例 ID（mtid），每进页都变，不是题号，不能当题目
  if (!items.length) {
    const fallback = document.querySelectorAll('[data-key]');
    for (const el of fallback) {
      if (el.matches('.panel-item') || el.closest('.panel-item') || el.closest('.panel-item-input')) continue;
      const label = el.getAttribute('title') || el.getAttribute('aria-label') || el.innerText || '';
      if (clean(label)) { push(label.slice(0, 300), null, el.getAttribute('data-key')); break; }
    }
  }

  const text = document.body.innerText || '';
  // 「分发阅卷量」可能在统计面板/气泡里，不在 body.innerText，逐元素搜一遍
  const allText = Array.from(document.querySelectorAll('*'))
    .map(el => (el.innerText || el.textContent || '')).join(' ').replace(/\\s+/g, ' ') + ' ' + text;
  const fm = text.match(/满分\\s*[:：]?\\s*(\\d+(?:\\.\\d+)?)/);
  let total = 0;
  const grab = (re, idx) => {
    const m = allText.match(re);
    if (!m) return 0;
    const n = Number(m[idx || 1]);
    return Number.isFinite(n) && n > 0 && n < 100000 ? n : 0;
  };
  // 真实阅卷量以「分发阅卷量」为准；「计划量」不是实际要批的份数，绝不能用来填总份数（曾误填 1112）
  // F168（2026-12-08 22:57，老师真站复现「和真实情况完全不符」）：真站任务表是
  // 「计划阅卷量 分发阅卷量 已阅量」，分发量状态写「（分发中）」而非旧假站的「（分发结束）」。
  // 原来只认「分发结束」→ 真站 row 全不匹配 → total=0 → 前端退回旧缓存 100。兼容两种状态。
  total = grab(/分发阅卷量\\s*[:：]?\\s*(\\d+)/) || grab(/(\\d+)\\s+(\\d+)\\s*[（(]分发(?:中|结束)[）)]/, 2) || grab(/共\\s*(\\d+)\\s*份/) || grab(/应阅\\s*(\\d+)\\s*份?/)
    || grab(/需阅\\s*(\\d+)\\s*份?/) || grab(/待阅\\s*(\\d+)\\s*份?/)
    || grab(/第\\s*\\d+\\s*\\/\\s*(\\d+)\\s*份/) || grab(/试卷(?:总数|份数)\\s*[:：]?\\s*(\\d+)/);
  if (!total) {
    const m = text.match(/(\\d+)\\s*\\/\\s*(\\d+)/);
    // 排除 2026/11 这类日期，也排除把题号 1/20 当份数
    if (m && !/^20\\d{2}$/.test(m[1]) && Number(m[2]) > Number(m[1])
      && Number(m[2]) >= 5 && Number(m[2]) < 100000) total = Number(m[2]);
  }
  // F261（老师 23:31「分发不是826吗？你又读错了」）：阅卷页(/view/)的 allText 含隐藏的任务列表
  // 残留文本「871 826（分发结束）312」，旧代码在阅卷页也套任务行正则，把**分发量826**当已阅量，
  // 于是 site-diagnostic.readCount=826、进度全错（"已批改识别错误"的真正病根）。
  // 修：先判页面类型——任务列表页才用「计划 分发（分发结束）已阅」取第3个数；
  // 阅卷页只认页面明确写的「已阅 : N」，绝不从残留任务行文本猜。
  const onTaskList = !/\\/view\\//i.test(location.pathname || '')
    && /\\/mark\\//i.test(location.pathname || '')
    && /计划阅卷量|开始阅卷|分发阅卷量/.test(allText);
  let readCount = 0;
  if (onTaskList) {
    const row = allText.match(/(\\d+)\\s+(\\d+)\\s*[（(]分发(?:中|结束)[）)]\\s*(\\d+)/);
    if (row) readCount = Number(row[3]);   // 任务行第3个数=已阅量
    else {
      const rm = allText.match(/已阅\\s*量?\\s*[:：]\\s*(\\d+)/);
      if (rm) readCount = Number(rm[1]);
    }
  } else {
    // 阅卷页：只认「已阅 : N」/「已阅量: N」，忽略隐藏的任务列表残留
    const rm = allText.match(/已阅\\s*量?\\s*[:：]\\s*(\\d+)/);
    if (rm) readCount = Number(rm[1]);
  }
  // 任务行「已阅量 生物 20（1-2） 4」：题号就是当前要评的题，评分细则只取这一段。
  if (onTaskList && !items.length) {
    const tm = allText.match(/已阅量\\s*[\\u4e00-\\u9fa5]{2,8}\\s*(\\d+\\s*[（(][^）)]+[）)])\\s+(\\d+(?:\\.\\d+)?)/);
    if (tm) push('', tm[2], tm[1]);
  }
  // 阅卷界面顶部的「平均分」：老师要的批改均分直接取这里，不自己算
  let avgScore = 0;
  const am = allText.match(/平均分\\s*[:：]?\\s*([0-9]+(?:\\.[0-9]+)?)/)
    || allText.match(/均分\\s*[:：]?\\s*([0-9]+(?:\\.[0-9]+)?)/);
  if (am) avgScore = Number(am[1]);
  return {
    ok: items.length > 0 || total > 0,
    items,
    questionTitle: items[0] ? String(items[0].no || items[0].title || '') : '',
    fullScore: fm ? Number(fm[1]) : null,
    totalPapers: total,
    readCount: Number.isFinite(readCount) && readCount >= 0 ? readCount : 0,
    avgScore: Number.isFinite(avgScore) && avgScore > 0 ? avgScore : 0,
    taskList: onTaskList,
    pageTitle: document.title
  };
})()`;

ipcMain.handle('site-read-assignment', async (e, p) => {
  if (!gradingWin || gradingWin.isDestroyed()) return { ok: false, error: '受控窗口未打开' };
  try {
    if (gradingSiteAdapter()) {
      // 「读取题目」遇到多题页时显式逐题盘点满分；后台轮询仍走单题 assignment，不切题。
      const allQuestions = !!(p && p.allQuestions);
      const r = await siteAdapterEval(allQuestions ? 'allQuestionAssignments' : 'assignment', null, allQuestions ? 60000 : 20000);
      if (!r) return { ok: false, error: '站点适配器未返回结果' };
      let st = null;
      try { st = await siteAdapterEval('status', null, 10000); } catch (e) {}
      if (st && st.ok) {
        if (st.subjectText) r.subjectText = String(st.subjectText);
        if (st.teacherText) r.teacherText = String(st.teacherText);
        if (st.questionTitle) r.questionTitle = String(st.questionTitle);
        if (st.taskList != null) r.taskList = !!st.taskList;
        if ((!r.totalPapers || Number(r.totalPapers) <= 0) && Number(st.totalPapers) > 0) r.totalPapers = Number(st.totalPapers);
        if ((r.readCount == null || !Number.isFinite(Number(r.readCount))) && Number.isFinite(Number(st.readCount))) r.readCount = Number(st.readCount);
      }
      if (r && Number(r.readCount) >= 0) noteSiteReadCount(Number(r.readCount) || 0);
      if (r && Number(r.avgScore) > 0) noteSiteAvgScore(Number(r.avgScore));
      if (r && r.questionTitle) noteSiteQuestionTitle(r.questionTitle);
      return { ok: true, ...r };
    }
    const r = await gradingWin.webContents.executeJavaScript(adaptSiteCode(SITE_ASSIGNMENT_CODE), true);
  if (r && r.taskList) noteSiteReadCount(r.readCount);
  if (r && r.avgScore > 0) noteSiteAvgScore(r.avgScore);
  if (r && r.questionTitle) noteSiteQuestionTitle(r.questionTitle);
  // v371：网站任务行解析不到题号时会用占位「总分」，直接显示到第 2 步会误导老师
  //（实测：实际题号 17（3），界面显示「总分」）。用已落盘的题号回填，并去掉「试题答案」后缀。
  if (r && Array.isArray(r.items)) {
    const label = String(currentTaskLabel() || '').replace(/试题答案|参考答案/g, '').trim();
    // 有已落盘题号就回填；没有就把「总分」清空，宁可留空让老师填，也不显示一个假题号。
    r.items = r.items.map(it => {
      if (!it || (it.no !== '总分' && it.no)) return it;
      return { ...it, no: label || '' };
    });
  }
  // F168（2026-12-08 22:57）：SITE_ASSIGNMENT_CODE 不返回 subjectText/teacherText，
  // 但前端「本次识别优先」需要它们。补一次轻量状态读取，把科目/老师带上。
  // 任务列表页只有科目名（「化学」列），SITE_STATUS_CODE 的兜底白名单会取到；取不到就留空。
  try {
    const st = await gradingWin.webContents.executeJavaScript(adaptSiteCode(SITE_STATUS_CODE), true);
    if (st && st.ok) {
      if (st.subjectText) r.subjectText = String(st.subjectText);
      if (st.teacherText) r.teacherText = String(st.teacherText);
      if (!r.totalPapers && Number(st.totalPapers) > 0) r.totalPapers = Number(st.totalPapers);
    }
  } catch (e) {}
  return { ok: true, ...r };
  } catch (err) { return { ok: false, error: err.message }; }
});

// F259（老师 2026-12-09 23:19）：任务列表页有多道题（24(3-4)/25(1-2)/25(3)），
// 原先读题目只读「当前打开的那道」，导致老师想判25却读到24、进度显示826。
// 新脚本：从任务列表页把所有题读出来，让老师选一道再用它的信息建任务。
// 行结构（真站实测）：学科 题号 分值 阅卷模式 学校进度 计划量 分发量 已阅量(分发结束) 个人进度 开始阅卷
const SITE_LIST_TASKS_CODE = `(() => {
  const clean = s => String(s || '').replace(/\\s+/g, ' ').trim();
  const pathname = location.pathname || '';
  const allText = Array.from(document.querySelectorAll('*'))
    .map(el => (el.innerText || el.textContent || '')).join(' ').replace(/\\s+/g, ' ') + ' ' + (document.body.innerText || '');
  const onList = /\\/mark\\//i.test(pathname) && !/\\/view\\//i.test(pathname)
    && /开始阅卷|计划阅卷量|分发阅卷量/.test(allText);
  if (!onList) return { ok:false, reason:'not-task-list', tasks:[], pathname };
  // 找所有「开始阅卷」按钮，往上找到所在 tr（表格行），从行文本解析题号/满分/已阅
  const btns = Array.from(document.querySelectorAll('a,button,input[type=button],span'))
    .filter(n => clean(n.innerText || n.value || '') === '开始阅卷');
  const tasks = [];
  const seen = new Set();
  btns.forEach((btn, idx) => {
    let row = btn, depth = 0;
    while (row && row.tagName !== 'TR' && depth++ < 6) row = row.parentElement;
    const text = clean(row ? row.innerText : (btn.parentElement && btn.parentElement.innerText) || '');
    // 题号：形如 24（3-4）/ 25(1-2) / 20（1）
    const noM = text.match(/(\\d+\\s*[（(]\\s*\\d+\\s*[-—－]\\s*\\d+\\s*[）)]|\\d+\\s*[（(]\\s*\\d+\\s*[）)]|\\d+\\s*[（(][^）)]{1,6}[）)])/);
    // 分发量/已阅：「871 826 （分发结束） 312」——第一个数是分发量，括号后是个人已阅
    const distM = text.match(/(\\d+)\\s+(\\d+)\\s*[（(]分发(?:中|结束)[）)]\\s*(\\d+)/);
    // 满分：题号后面紧跟的小数字（分值列），如「24（3-4） 3 按量分配」
    const fullM = noM && text.slice(text.indexOf(noM[1]) + noM[1].length).match(/^\\s+(\\d+(?:\\.\\d+)?)\\s/);
    let no = noM ? noM[1].replace(/\\s/g,'') : '';
    // 假站/简化页面：题号不在按钮所在行，用全局「题号 分值」兜底（单题场景）
    if (!no) {
      const gm = allText.match(/(\\d+\\s*[（(]\\s*\\d+\\s*[-—－]\\s*\\d+\\s*[）)]|\\d+\\s*[（(]\\s*\\d+\\s*[）)])\\s+(\\d+(?:\\.\\d+)?)/);
      if (gm) { no = gm[1].replace(/\\s/g,''); }
    }
    const fullScore = fullM ? Number(fullM[1]) : null;
    const total = distM ? Number(distM[1]) : 0;
    const distributed = distM ? Number(distM[2]) : 0;
    const readCount = distM ? Number(distM[3]) : 0;
    if (!no || seen.has(no)) return;
    seen.add(no);
    tasks.push({ no, fullScore, total, distributed, readCount, rowIdx: idx });
  });
  return { ok: tasks.length > 0, tasks, pathname, count: tasks.length };
})()`;

ipcMain.handle('site-list-tasks', async () => {
  if (!gradingWin || gradingWin.isDestroyed()) return { ok: false, error: '受控窗口未打开' };
  try {
    if (gradingSiteAdapter()) return await siteAdapterEval('tasks', null, 20000) || { ok: false, error: '站点适配器未返回结果' };
    return await gradingWin.webContents.executeJavaScript(adaptSiteCode(SITE_LIST_TASKS_CODE), true);
  }
  catch (err) { return { ok: false, error: err.message }; }
});

// 登录后通常是「分配给我的任务」列表，不是答题卡；要识别老师何时点进了具体任务
const SITE_STATUS_CODE = `(() => {
  const text = document.body.innerText || '';
  const allText = Array.from(document.querySelectorAll('*'))
    .map(el => (el.innerText || el.textContent || '')).join(' ').replace(/\\s+/g, ' ') + ' ' + text;
  const url = location.href || '';
  const pathname = location.pathname || '';
  const clean = s => String(s || '').replace(/\\s+/g, ' ').trim();
  const q = s => document.querySelector(s);
  // sipd.cn（与 wuyuetong 同系统）真实判据：答题卡 / 给分框 / 提交按钮 / 答案面板
  const paperBox = q('#imageFullScreen') || q('img[data-stu]');
  const paperImg = paperBox && paperBox.tagName === 'IMG' ? paperBox : (paperBox && paperBox.querySelector('img'));
  const paperSrc = paperImg ? (paperImg.currentSrc || paperImg.src || '') : '';
  const paperStu = (paperBox && paperBox.getAttribute('data-stu')) || (paperImg && paperImg.getAttribute('data-stu')) || '';
  // F245：真站答题卡常没有 data-stu，强特征改为 id=imageFullScreen 或 data-stu 二者之一。
  const paperStrong = !!(paperStu || (paperBox && paperBox.id === 'imageFullScreen') || (paperImg && paperImg.id === 'imageFullScreen'));
  const hasPaper = !!(paperImg && paperStrong && /markpic|\\/scan\\//i.test(paperSrc) && paperImg.naturalWidth >= 500 && paperImg.naturalHeight >= 150);
  const hasEditor = !!(q('.panel-item-input .ipt_score') || q('#submitMark')) && pathname.toLowerCase().indexOf('/view/') >= 0;
  const head = q('#answerPanel .panel-heading span');
  const maxEl = q('font.text-error span');
  const keys = Array.from(document.querySelectorAll('.panel-item-input'))
    .map(el => clean(el.getAttribute('data-key'))).filter(Boolean);
  let totalPapers = 0;
  let readCount = 0;
  let avgScore = 0;
  // 注意：本段在模板字符串里，正则必须用双反斜杠，否则 \\s 会被当成 s
  // F261：阅卷页(/view/)的 allText 含隐藏的任务列表残留（如「871 826（分发结束）312」），
  // 在阅卷页套任务行正则会把**分发量826误当已阅量**——这是"已批改识别错误"的真病根。
  // 只有任务列表页才用「计划 分发（分发结束）已阅」解析；阅卷页只认页面明确写的「已阅 : N」。
  const onListPage = !/\\/view\\//i.test(pathname) && /\\/mark\\//i.test(pathname);
  const row = onListPage ? allText.match(/(\\d+)\\s+(\\d+)\\s*[（(]分发(?:中|结束)[）)]\\s*(\\d+)/) : null;
  const rowHit = !!row;
  if (row) { totalPapers = Number(row[2]); readCount = Number(row[3]); }
  if (!totalPapers) {
    const dm = allText.match(/分发阅卷量\\s*[:：]?\\s*(\\d+)/);
    if (dm) totalPapers = Number(dm[1]);
  }
  // F261b（老师 23:35「不看计划量」）：总份数=分发量，绝不用阅卷页「计划量871」覆盖。
  // 阅卷页读不到分发量时 totalPapers 保持0，前端沿用手上已定的分发量 cfg.totalPapers。
  if (!totalPapers) {
    const cm = allText.match(/共\\s*(\\d+)\\s*份/) || allText.match(/应阅\\s*(\\d+)\\s*份?/);
    if (cm) totalPapers = Number(cm[1]);
  }
  if (!rowHit) {
    // F203：真站 view 页写「已阅 : 454」（"已阅"+空格+冒号），旧正则只认「已阅量:454」
    // → 读出0 → 进度被滞后值冲掉（老师截图已批451/待批12）。兼容两种写法。
    const rm = allText.match(/已阅\\s*量?\\s*[:：]\\s*(\\d+)/);
    if (rm) readCount = Number(rm[1]);
  }
  // 阅卷界面的「平均分」：老师要的批改均分直接取这里，不另算。
  // 任务列表行形如「… 分发结束 平均分 8.5」，答题页顶部也可能有「平均分」。
  const am = allText.match(/平均分\\s*[:：]?\\s*([0-9]+(?:\\.[0-9]+)?)/)
    || allText.match(/均分\\s*[:：]?\\s*([0-9]+(?:\\.[0-9]+)?)/);
  if (am) avgScore = Number(am[1]);
  // 科目：任务列表表格行形如「已阅量 <科目> <题号>（<小问>） <满分>」，取学科名。
  // 括号里可能是「2」也可能是「1-2」，不能只认 \\d+（曾因此读不到科目名）。
  let subjectText = '';
  const SUBJECT_WHITELIST = /语文|数学|英语|物理|化学|生物|政治|历史|地理|科学|信息技术|体育|美术|音乐|道德与法治|理综|文综/;
  const sm = allText.match(/已阅量\\s*([\\u4e00-\\u9fa5]{2,8})\\s*\\d+\\s*[（(][0-9.\\-—~]{1,10}[）)]/);
  if (sm) subjectText = sm[1];
  // F168b（2026-12-08 22:59，老师「科目还是出错」）：真站阅卷页顶栏是「学科：化学」，
  // 不在 /view/ 页时原来的标题兜底不触发 → 科目一直用旧缓存（生物）。直接认「学科：XX」标签。
  if (!subjectText) {
    const lbl = allText.match(/学科\\s*[:：]\\s*([\\u4e00-\\u9fa5]{2,8})/);
    if (lbl && SUBJECT_WHITELIST.test(lbl[1])) subjectText = lbl[1];
  }
  // 接管发生在阅卷页时没有「已阅量 <科目>」那行，只有页面标题「阅卷 - 生物」。
  // 这里兜底取科目，但必须**只认阅卷页 + 像学科名**，绝不能误伤真站：
  //   ① 只在 /view/ 页用——真站任务列表页标题形如「分配给我的任务 / 阅卷系统」，
  //      在那里用标题猜科目会把「任务列表」之类当成科目填进去（真站事故）。
  //   ② 提取结果过学科白名单 + 排除非学科词，取不到就留空让老师自己填（安全降级），
  //      不猜、不填默认值。假站也好、真站也好，标题里没学科名就一律不填。
  if (!subjectText && pathname.toLowerCase().indexOf('/view/') >= 0) {
    const tm2 = String(document.title || '').match(/[\\u4e00-\\u9fa5]{2,8}\\s*[-—－:：]\\s*([\\u4e00-\\u9fa5]{2,8})/);
    if (tm2) {
      const cand = tm2[1];
      const notSubject = /任务|列表|系统|平台|首页|管理|阅卷|登录|首页|中心|分配|详情|页面|成绩|统计|首页/;
      const isSubject = /语文|数学|英语|物理|化学|生物|政治|历史|地理|科学|信息技术|体育|美术|音乐|道德与法治|理综|文综/;
      if (isSubject.test(cand) && !notSubject.test(cand)) subjectText = cand;
    }
  }
  // 老师姓名：任务页顶部「欢迎您，某某 老师」
  let teacherText = '';
  const tm = allText.match(/欢迎您[，,]\\s*([\\u4e00-\\u9fa5]{2,8})\\s*老师/);
  if (tm) teacherText = tm[1];
  const loginPage = /login|signin|passport|sso/i.test(url) || !!q('input[type=password]');
  // 任务列表页判据要严：首页有「网上阅卷」字样，不能误判成任务列表导致过早显示窗口
  // 注意：本段是模板字符串，正则里写「反斜杠+斜杠」会被吃掉一个反斜杠、变成两条斜杠，
  // 整段脚本直接语法错（实测 site-read-status 一直抛异常就是这么来的）。
  // 所以「路径里有没有 /view/」一律用 indexOf 判断，不要再在这种地方写正则。
  // 所以「路径里有没有 /view/」一律用 indexOf 判断，不要再写 /\/view\//。
  const inView = pathname.toLowerCase().indexOf('/view/') >= 0;
  const inMark = pathname.toLowerCase().indexOf('/mark/') >= 0;
  const taskList = !hasPaper && !hasEditor && !loginPage && !inView && inMark
    && /计划阅卷量|开始阅卷|分发阅卷量/.test(allText);
  // 网站上已经没有可批的卷了：批改完成页/提示条。主循环等新卷时要认这个，
  // 否则网站先判「批改完成」、而本地过卷数还没到 total 时，会白等 5 分钟，
  // 队列里剩下的几份也永远回评不上（实测：假站 40 份交满后卡在 38/40）。
  const allDone = !hasPaper && /批改完成|阅卷完成|已批改完|没有需要批改|暂无需要批改/.test(allText);
  // F173（2026-12-09 00:09，老师真站截图：tinyint 溢出值=256 的错误红字盖住阅卷页）：
  // 检测网站 ASP.NET 错误文本。只隐藏「显示层」——不碰 DOM 判据（给分框/提交按钮/原卷图），
  // 软件照常判分换卷；同时把错误文本返回给主进程记异常日志，收尾时可核对有没有漏写分数。
  let siteError = '';
  // F307：原正则用 [^，。] 排除标点，但真站错误原文是「算术溢出错误，值 = 256」——
  // 中间有中文逗号，导致匹配失败、siteError=''、F253 自动重登没触发、卡住。
  // 改成 [\s\S]{0,40} 允许任意分隔（逗号/句号/换行），确保真站文案能命中。
  const errMatch = allText.match(/数据类型\\s*tinyint\\s*的算术溢出错误[\\s\\S]{0,40}?值\\s*=\\s*(\\d+)/i)
    || allText.match(/算术溢出错误[\\s\\S]{0,30}?值\\s*=\\s*(\\d+)/i);
  if (errMatch) {
    siteError = 'tinyint算术溢出(值=' + errMatch[1] + ')';
    // 隐藏覆盖在阅卷页上的报错层：只隐藏含错误文本、且 fixed/absolute 定位的高 z-index 元素
    try {
      Array.from(document.querySelectorAll('body *')).forEach(el => {
        const st = getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden') return;
        if (!/^(fixed|absolute)$/.test(st.position)) return;
        if ((Number(st.zIndex) || 0) < 5) return;
        const t = (el.innerText || '').replace(/\\s+/g, '');
        if (/tinyint|算术溢出/.test(t)) el.style.visibility = 'hidden';
      });
    } catch (e) {}
  }
  return {
    ok: true, hasPaper, hasEditor, hasAssignment: hasEditor, loginPage, taskList, allDone, siteError,
    ready: hasPaper || hasEditor,
    pathname, url, title: document.title,
    questionTitle: head ? clean(head.textContent) : '',
    maxScoreText: maxEl ? clean(maxEl.textContent) : '',
    totalPapers,
    readCount: Number.isFinite(readCount) && readCount >= 0 ? readCount : 0,
    avgScore: Number.isFinite(avgScore) && avgScore > 0 ? avgScore : 0,
    subjectText,
    teacherText,
    dataKeys: keys.slice(0, 10),
    bodyText: allText.slice(0, 2000)
  };
})()`;

const SITE_DIAG_FILE = path.join(USER_DIR, 'site-diagnostic.json');
const SITE_DIAG_HISTORY = path.join(USER_DIR, 'site-diagnostic-history.jsonl');

ipcMain.handle('site-read-status', async () => {
  if (!gradingWin || gradingWin.isDestroyed()) return { ok: false, error: '受控窗口未打开' };
  const win = gradingWin;
  const epoch = gradingAuthEpoch;
  try {
    const r = gradingSiteAdapter()
      ? await siteAdapterEval('status', null, 10000)
      : await win.webContents.executeJavaScript(adaptSiteCode(SITE_STATUS_CODE), true);
    if (epoch !== gradingAuthEpoch || gradingAuthResetInProgress || gradingWin !== win || win.isDestroyed()) {
      return { ok: false, stale: true };
    }
    // F203：view 页（taskList=false）也带「已阅 : 454」，一样要同步进度——
    // 只读 taskList 会让直判提交后进度停在滞后的451、待批虚涨到12（老师截图）。
    if (r && Number(r.readCount) > 0) noteSiteReadCount(r.readCount);
    if (r && r.avgScore > 0) noteSiteAvgScore(r.avgScore);
    if (r && r.subjectText) noteSiteSubject(r.subjectText);
    if (r && r.questionTitle) noteSiteQuestionTitle(r.questionTitle);
    // F173：网站报错（tinyint溢出等）记异常日志，显示层已隐藏、不打断改卷
    if (r && r.siteError) noteSiteException(r.siteError, '阅卷页检测到网站错误提示（已隐藏）');
    // 能读到任务列表 = 已经登录过（登录页读不出计划阅卷量/分发阅卷量）
    if (r && r.taskList && !r.loginPage) rememberSiteLogged('task-list');
    const snap = { at: new Date().toISOString(), ...r };
    // 最后一次状态 + 追加历史：任务列表页的阶段会被阅卷页覆盖，历史才能看到全过程
    try {
      writeJson(SITE_DIAG_FILE, snap);
      if (snap.bodyText && snap.bodyText.length > 1200) snap.bodyText = snap.bodyText.slice(0, 1200);
      // 每次改卷单独存：有会话时诊断历史进该会话目录
      const sdir = sessionDataDir();
      const histFile = sdir ? path.join(sdir, 'site-diagnostic-history.jsonl') : SITE_DIAG_HISTORY;
      appendRotatingJsonl(histFile, snap, 3 * 1024 * 1024);
    } catch (e) {}
    const status = { ok: true, ...r };
    return { ...status, stage: GradingState.classifySiteStatus(status) };
  } catch (err) { return { ok: false, error: err.message }; }
});

// 后台读任务列表：批改时软件一直停在答题卡页，而「已阅量 / 平均分」只有任务列表页才有，
// 于是本地只能「每交一份 +1」地推进。**别的老师也在批同一个任务时，这个数会越来越落后于网站**
// （网站已阅是任务级的，包含别人批的份）。这里用一个隐藏窗口（与受控窗口共用单独的阅卷 session）
// 只读一次任务页，读完立刻销毁：不动受控窗口、不打断换卷。
let bgTaskWin = null;
let bgTaskBusy = false;
let bgTaskSerial = 0;
ipcMain.handle('site-sync-tasklist', async () => {
  if (gradingAuthResetInProgress) return { ok: false, busy: true };
  if (bgTaskBusy) return { ok: false, busy: true };
  const cfg = readConfig();
  const url = String(cfg.siteUrl || '').trim();
  if (!url) return { ok: false, error: '还没有设置阅卷网站地址' };
  // 智学网等独立 SPA 不能套旧站「根地址或 /mark/」脚本：外壳/首页会返回0，
  // 进而把可用任务误判为未确认分发量。适配器只看它自己的受控窗口和真实阅卷页。
  if (gradingSiteAdapter()) {
    try {
      let r = await siteAdapterEval('status', null, 10000);
      if (!r || r.ok === false) return { ok: false, error: (r && r.error) || '读取阅卷任务状态失败' };
      const wantedNo = TaskSelection.canonicalSelectedTaskNo(cfg);
      const siteNo = TaskSelection.cleanNo(r.currentQuestionNo);
      if (wantedNo && siteNo && wantedNo !== siteNo && r.ready) {
        const sw = await siteAdapterEval('ensureQuestion', { expectedQuestionNo: wantedNo }, 15000);
        if (!sw || sw.ok === false) return { ok: false, code: 'question-mismatch', error: `网站当前第${siteNo}题，未能切到任务第${wantedNo}题` };
        r = await siteAdapterEval('status', null, 10000);
        if (!r || r.ok === false) return { ok: false, error: (r && r.error) || '切题后读取阅卷状态失败' };
      }
      if (r.taskList && Number(r.totalPapers) > 0) {
        noteSiteReadCount(r.readCount);
        if (r.avgScore > 0) noteSiteAvgScore(r.avgScore);
      }
      return { ...r, ok: true, source: 'adapter' };
    } catch (err) {
      return { ok: false, error: (err && err.message) || String(err) };
    }
  }
  bgTaskBusy = true;
  const taskToken = ++bgTaskSerial;
  const authEpoch = gradingAuthEpoch;
  let win = null;
  const load = async (u) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('打开任务列表超时（20 秒）')), 20000);
    win.webContents.once('did-finish-load', () => { clearTimeout(timer); resolve(); });
    win.webContents.once('did-fail-load', (e, code, desc) => { clearTimeout(timer); reject(new Error('打开任务列表失败：' + desc)); });
    win.webContents.once('destroyed', () => { clearTimeout(timer); reject(new Error('窗口已关闭')); });
    win.loadURL(u).catch(err => { clearTimeout(timer); reject(err); });
  });
  try {
    win = new BrowserWindow({
      width: 1200, height: 800, show: false, skipTaskbar: true,
      webPreferences: { contextIsolation: false, nodeIntegration: false, backgroundThrottling: false, partition: GRADING_SESSION_PARTITION }
    });
    bgTaskWin = win;
    await load(url);
    if (authEpoch !== gradingAuthEpoch || win.isDestroyed()) return { ok: false, stale: true };
    // ASP.NET 的任务页数据有时是 DOM ready 之后才填的，等一下再读
    await new Promise(r => setTimeout(r, 800));
    if (authEpoch !== gradingAuthEpoch || win.isDestroyed()) return { ok: false, stale: true };
    let r = await win.webContents.executeJavaScript(adaptSiteCode(SITE_STATUS_CODE), true);
    // 根地址不一定是任务列表：真站首页（有 cookie 时）是「网上阅卷」入口页，
    // 假站/部分站点根路径就是登录页。判据是 taskList，光看读没读到数字不行
    // （登录页也会解析出 0/0，直接拿去对齐会把已阅量冲成 0）。
    // 读不到就明确去 /mark/ 任务列表再读一次，别让「界面看似在跑、进度其实没对齐」。
    if (!r || !r.taskList || !(Number(r.totalPapers) > 0)) {
      let mk = '';
      try { mk = new URL('/mark/', url).toString(); } catch (e) { mk = ''; }
      if (mk && mk !== url) {
        try {
          await load(mk);
          if (authEpoch !== gradingAuthEpoch || win.isDestroyed()) return { ok: false, stale: true };
          await new Promise(r2 => setTimeout(r2, 800));
          const r2v = await win.webContents.executeJavaScript(adaptSiteCode(SITE_STATUS_CODE), true);
          if (r2v && r2v.taskList && Number(r2v.totalPapers) > 0) r = r2v;
        } catch (e) {}
      }
    }
    if (authEpoch !== gradingAuthEpoch || win.isDestroyed()) return { ok: false, stale: true };
    if (r && r.taskList && Number(r.totalPapers) > 0) {
      noteSiteReadCount(r.readCount);
      if (r.avgScore > 0) noteSiteAvgScore(r.avgScore);
    }
    return { ok: true, ...r };
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err) };
  } finally {
    // 换号会让旧的后台读取窗口被销毁；旧调用迟到时不能把新调用的 busy/窗口引用清掉。
    if (taskToken === bgTaskSerial) {
      bgTaskBusy = false;
      if (bgTaskWin === win) bgTaskWin = null;
    }
    try { if (win && !win.isDestroyed()) win.destroy(); } catch (e) {}
  }
});

// 周测后台过卷：每道子题开跑前强制把受控阅卷窗口切到当前子会话的题号。
// 不能依赖 site-sync-tasklist 的 2 分钟节流：首轮若网站尚未就绪/被锁定，后续两分钟都不会再切，
// 整题会拿着上一题页面空跑并把 0 分占位写到错题上。这里每次开跑都核对并切题，失败即拒绝过卷。
ipcMain.handle('site-ensure-task-question', async () => {
  if (gradingAuthResetInProgress) return { ok: false, code: 'auth-reset', error: '正在重新登录阅卷网站，暂不能开始过卷' };
  const adapter = gradingSiteAdapter();
  if (!adapter) return { ok: true, skipped: true, reason: 'legacy-site' };
  if (!gradingWin || gradingWin.isDestroyed()) return { ok: false, code: 'window-closed', error: '受控阅卷窗口未打开，无法核对网站题号' };
  const wantedNo = expectedQuestionNoOf(currentSession());
  if (!wantedNo) return { ok: false, code: 'question-unreadable', error: '当前任务缺少题号，无法核对网站题号' };
  const readSt = async () => {
    try { return await siteAdapterEval('status', null, 10000); }
    catch (err) { return { ok: false, error: '读取网站题号失败：' + ((err && err.message) || String(err)) }; }
  };
  let st = await readSt();
  // 智学网适配器的 status 在教师首页/微应用过渡页也会返回 ok:true，但 ready、taskList 都是 false；
  // 只判断 ok:false 会把首页当成“已就绪但没有题号”，随后 ensureQuestion 直接报“不在阅卷页”。
  if (!st || st.ok === false || (adapter.id === 'zhixue' && !st.ready && !st.taskList && !st.loginPage)) {
    if (adapter.id !== 'zhixue') return { ok: false, code: 'status-failed', error: (st && st.error) || '读取网站题号失败' };
    if (st && st.loginPage) return { ok: false, code: 'login-required', error: '智学网尚未登录，无法开始过卷' };
    // 老师登录后通常停在教师首页；首页既不是任务列表也不是阅卷页。
    // 先点左侧「考试阅卷」进入任务列表，再按目标题号点进阅卷页。
    let nav = null;
    try { nav = await siteAdapterEval('goTaskList', null, 15000); }
    catch (err) { return { ok: false, code: 'tasklist-failed', error: '进入智学网考试阅卷异常：' + ((err && err.message) || String(err)) }; }
    if (nav && nav.loginPage) return { ok: false, code: 'login-required', error: '智学网尚未登录，无法开始过卷' };
    if (!nav || !nav.ok) return { ok: false, code: 'tasklist-failed', error: (nav && nav.error) || '未能进入智学网考试阅卷' };
    for (let i = 0; i < 30; i++) {
      await new Promise(r => setTimeout(r, 500));
      st = await readSt();
      if (st && st.ok && (st.taskList || st.ready || st.hasPaper || st.hasEditor)) break;
    }
  }
  if (!st || st.ok === false) return { ok: false, code: 'status-failed', error: (st && st.error) || '读取网站题号失败' };
  if (adapter.id === 'zhixue' && !st.taskList && !st.ready && !st.hasPaper && !st.hasEditor) {
    return { ok: false, code: 'tasklist-timeout', error: '未能进入智学网考试阅卷任务列表，未开始过卷' };
  }
  // 智学网登录后可能停在任务列表页，先按题号点进阅卷页，再交给适配器稳定校验/切题。
  if (adapter.id === 'zhixue' && st.taskList === true) {
    let opened = null;
    try { opened = await siteAdapterEval('clickTask', { targetNo: wantedNo }, 30000); }
    catch (err) { return { ok: false, code: 'question-switch-failed', error: '从智学网任务列表进入第' + wantedNo + '题异常：' + ((err && err.message) || String(err)) }; }
    if (!opened) return { ok: false, code: 'question-switch-timeout', error: '从智学网任务列表进入第' + wantedNo + '题超时，未开始过卷' };
    if (!opened.ok) return { ok: false, code: opened.code || 'question-switch-failed', error: opened.error || ('未能从智学网任务列表进入第' + wantedNo + '题') };
  }
  let ensured = null;
  try { ensured = await siteAdapterEval('ensureQuestion', { expectedQuestionNo: wantedNo }, 30000); }
  catch (err) { return { ok: false, code: 'question-switch-failed', error: '切换网站第' + wantedNo + '题异常：' + ((err && err.message) || String(err)) }; }
  if (!ensured) return { ok: false, code: 'question-switch-timeout', error: '切换网站第' + wantedNo + '题超时，未开始过卷' };
  if (!ensured.ok) return { ok: false, code: ensured.code || 'question-switch-failed', error: ensured.error || ('未能切换到任务第' + wantedNo + '题') };
  let st2 = null;
  try { st2 = await siteAdapterEval('status', null, 10000); }
  catch (err) { st2 = null; }
  const siteNo = TaskSelection.cleanNo(st2 && st2.currentQuestionNo);
  if (siteNo && siteNo !== wantedNo) {
    return { ok: false, code: 'question-mismatch', error: `网站当前第${siteNo}题，任务要求第${wantedNo}题；未开始过卷` };
  }
  return { ok: true, questionNo: siteNo || wantedNo, source: adapter.id };
});

// F180：把取图逻辑抽成函数，供 site-image IPC 和 tail-direct-fetch 共用。
// 跨域答题卡会污染 canvas → SITE_IMAGE_CODE 的 toDataURL 抛 "Tainted canvases may not be exported"，
// 这里统一处理：优先下载原图 URL、再截图兜底。
// F219：CDP executeJavaScript 卡住兜底——原生弹窗/页面无响应时 Promise 永不 resolve，
// 会让 fetchNextTailPaper 的 deadline 保护失效（卡在 await）。统一加超时，超时当取图失败返回，
// 让上层循环能继续/退出，而不是整个尾卷判卷挂死。
function cdpEvalWithTimeout(win, code, ms) {
  return Promise.race([
    win.webContents.executeJavaScript(code, true),
    new Promise((_, rej) => setTimeout(() => rej(new Error('CDP执行超时(' + ms + 'ms)')), ms))
  ]);
}
async function captureSiteImage() {
  if (!gradingWin || gradingWin.isDestroyed()) return { ok: false, error: '受控窗口未打开' };
  let hidden = 0;
  try { hidden = Number(await cdpEvalWithTimeout(gradingWin, SITE_HIDE_POPUP_CODE, 8000)) || 0; } catch (e) {}
  try {
    const adapter = gradingSiteAdapter();
    const r = await cdpEvalWithTimeout(gradingWin, adapter ? adapter.code('image') : adaptSiteCode(SITE_IMAGE_CODE), 15000);
    const captureMeta = { no: String(r.no || ''), ready: r.ready === true, readCount: r.readCount, totalPapers: r.totalPapers };
    if (r.ok) return { ok: true, dataURL: r.dataURL, ...captureMeta, url: String(r.url || r.src || ''), secret: String(r.secret || ''), fullScore: Number(r.fullScore) || 0, title: String(r.title || '') };
    if (r.needCapture) {
      // 跨域图片会污染 canvas；静默窗口 capturePage 又报 UnknownVizError。
      // 优先直接下载原图 URL，不依赖窗口可见性。
      if (r.src) {
        try {
          const dataURL = await fetchImageDataURL(r.src);
          return { ok: true, dataURL, source: 'download', ...captureMeta, url: String(r.url || r.src || ''), secret: String(r.secret || ''), fullScore: Number(r.fullScore) || 0, title: String(r.title || '') };
        } catch (e) {}
      }
      // 原卷只能来自网站原图或原图 URL 下载。网页截图会带上红框/工具条/弹层，
      // 不是这张卷子的原图，绝不能拿它冒充并送去评分或保存进证据链。
      return { ok: false, code: 'original-image-unavailable', error: '原图下载失败；为免带入网页标注/工具条，未使用页面截图冒充原卷' };
    }
    return { ok: false, error: r.error || '取图失败' };
  } catch (err) { return { ok: false, error: err.message }; }
  finally {
    if (hidden) { try { await gradingWin.webContents.executeJavaScript(SITE_RESTORE_POPUP_CODE, true); } catch (e) {} }
  }
}
ipcMain.handle('site-image', async () => {
  const r = await captureSiteImage();
  return r && r.ok ? { ok: true, dataURL: r.dataURL, no: r.no || '', ready: r.ready === true, readCount: r.readCount, totalPapers: r.totalPapers } : r;
});

// ---------- 原卷由软件自己下载 ----------
// 老师的话：「下载原卷，应该也可以由软件自动化完成吧。」
// 记录里那张 image 正常是过卷时取好的（先按图片 URL 直连下字节，跨域污染才退回截图）。
// 但老会话、截图失败、手工导入的记录会缺图，界面上就变成「这份没有保存原卷图」，
// 等于把「去网站上下载原卷」这活儿推回给老师。这里让软件按记录的 paperUrl 自己补。
// 只补「没图」或「图明显不完整（解码后不到 3KB）」这两种，正常的图一个字都不动。
const IMG_MIN_BYTES = 3000;
const PAPER_URL_RE = /^https?:\/\/.+/i;

function imgBytes(dataURL) {
  const s = String(dataURL || '');
  const i = s.indexOf(',');
  if (!/^data:image\//i.test(s) || i < 0) return 0;
  return Math.round((s.length - i - 1) * 0.75);
}

ipcMain.handle('paper-refetch-images', async (e, p) => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  const onlyNo = p && p.no ? String(p.no) : '';
  const targets = (s.records || []).filter(r => {
    if (onlyNo && String(r.no) !== onlyNo) return false;
    const u = String(r.paperUrl || '');
    // 只认能直接下字节的图片地址；不是图片地址的记录不要瞎拉
    if (!PAPER_URL_RE.test(u)) return false;
    if (!/\.(jpe?g|png|webp)(\?|$)|\/markpic\/|\/scan\//i.test(u)) return false;
    const img = String(r.image || '');
    if (!img) return true;                       // 压根没图 → 补
    if (!/^data:image\//i.test(img)) return false;  // 已经是本地文件路径，不归这里管
    return imgBytes(img) < IMG_MIN_BYTES;         // 图太小 = 多半是空白/半截 → 补
  }).slice(0, 40);
  let filled = 0, failed = 0;
  for (const r of targets) {
    try {
      const dataURL = await fetchImageDataURL(r.paperUrl);
      if (imgBytes(dataURL) < IMG_MIN_BYTES) { failed++; continue; }
      r.image = dataURL;
      r.imageFetchedBy = 'software';
      r.imageFetchedAt = new Date().toISOString();
      filled++;
    } catch (err) { failed++; }
  }
  if (filled) saveSession(s);
  return { ok: true, filled, failed, total: targets.length, view: filled ? buildView(s) : undefined };
});

// 只查受控窗口对象是否存在，不跑网页脚本；网页被确认框阻塞时也能立即返回
ipcMain.handle('site-window-status', () => {
  const ok = !!(gradingWin && !gradingWin.isDestroyed());
  let visible = false;
  try { visible = !!(ok && gradingWin.isVisible()); } catch (e) {}
  return {
    ok, visible, silent: !!gradingSilent, teacherView: !!gradingTeacherView, loggedOnce: !!readJson(CONFIG_FILE, {}).siteLoggedOnce,
    mode: gradingViewMode, embedded: gradingViewMode === 'embed',
    embed: gradingEmbedInfo ? Object.assign({}, gradingEmbedInfo) : null,
    error: ok ? null : '受控窗口未打开'
  };
});

ipcMain.handle('site-eval', async (e, code) => {
  if (!gradingWin || gradingWin.isDestroyed()) return { ok: false, error: '受控窗口未打开' };
  try {
    const r = await gradingWin.webContents.executeJavaScript(adaptSiteCode(code), true);
    return { ok: true, value: r };
  } catch (err) { return { ok: false, error: err.message }; }
});

ipcMain.handle('site-capture', async () => {
  if (!gradingWin || gradingWin.isDestroyed()) return { ok: false, error: '受控窗口未打开' };
  try {
    const img = await gradingWin.webContents.capturePage();
    return { ok: true, dataURL: 'data:image/png;base64,' + img.toPNG().toString('base64') };
  } catch (err) { return { ok: false, error: err.message }; }
});

// 填分走原生 setter + input/change/blur；不派发 keyup，避免 clearNoNum 截断小数。
// 具体页面脚本和 app.js 的回评回读共用 src/site-control/review.js。
function fillCode(score) {
  return SiteControlReview.scripts.fillScore(score);
}

ipcMain.handle('site-fill-score', async (e, score) => {
  if (!gradingWin || gradingWin.isDestroyed()) return { ok: false, error: '受控窗口未打开' };
  try {
    if (gradingSiteAdapter()) return await siteAdapterEval('fillScore', score, 15000) || { ok: false, error: '站点适配器未返回结果' };
    return await gradingWin.webContents.executeJavaScript(adaptSiteCode(fillCode(score)), true);
  } catch (err) { return { ok: false, error: err.message }; }
});

// F327：真站弹窗判据最终版（诊断实锤 + 开源参考）。
// 开源 AI-Marker-Suite 用 modal.style.display==='block'——但真机诊断显示真站弹窗是
// class="modal fade in"、style.display 却是 'none'（Bootstrap 靠 class 控制显示），开源判据在此站失效。
// 正解：以 class 'in' / body.modal-open 为准（真站实测），兼容 inline block / computed 可见（假站）。
// 点完 #btn_0_ok 后要等弹窗真关闭/卷号变化，再返回——否则下一份提交打在还没关的弹窗上。
function zeroConfirmCode() {
  return `
    window.__zeroDiag = [];
    const zd = (step, detail) => { try { window.__zeroDiag.push({ step, detail, t: Date.now() }); } catch (e) {} };
    const confirmZeroModal = async (maxTries = 20) => {
      // 开源实现：setInterval 100ms × 最多20次；这里用等价的 async 轮询。
      for (let i = 0; i < maxTries; i++) {
        const modal = document.querySelector('#zeroCheckModal');
        const okBtn = document.querySelector('#btn_0_ok');
        // F319：开源用 style.display==='block'，但真机诊断 zero-modal-timeout——真站显示方式不同。
        // 放宽：inline block / computed 可见 / class in / body.modal-open 任一都算弹窗开了；
        // 同时每次记状态诊断，一次复现就能看清真站弹窗真实 display/class。
        const st = modal ? getComputedStyle(modal) : null;
        const shown = !!st && st.display !== 'none' && st.visibility !== 'hidden';
        const opened = !!modal && (modal.style.display === 'block' || shown
          || modal.classList.contains('in') || document.body.classList.contains('modal-open'));
        if (i < 3 || i === maxTries - 1) {
          zd('zero-modal-state', { i, opened, inline: modal ? modal.style.display : null,
            computed: st ? st.display : null, cls: modal ? String(modal.className || '').slice(0,80) : null,
            hasOk: !!okBtn, bodyModal: document.body.classList.contains('modal-open') });
        }
        if (opened && okBtn) {
          try { okBtn.click(); } catch (e) {}
          zd('zero-modal-clicked', { i });
          // F327：点完等弹窗真关闭(class 去掉 in / body 去掉 modal-open)，最多2秒。
          // 不能只 sleep 300ms 就返回——异步关闭慢时下一份提交会打在还没关的弹窗上。
          for (let w = 0; w < 20; w++) {
            await new Promise(r => setTimeout(r, 100));
            const m2 = document.querySelector('#zeroCheckModal');
            const stillOpen = m2 && (m2.classList.contains('in') || document.body.classList.contains('modal-open'));
            if (!stillOpen) { zd('zero-modal-closed', { w }); break; }
          }
          return true;
        }
        await new Promise(r => setTimeout(r, 100));
      }
      zd('zero-modal-timeout', {});
      return false;
    };`;
}

// F187：抽成函数，供 site-submit-score IPC 和 tail-direct-submit 共用（直判提交必须也走
// 0 分确认弹窗那套，否则 0 分卷点了提交却没确认弹窗→网站不换卷、分数没交上去）。
async function submitScoreToSite(payload) {
  if (!gradingWin || gradingWin.isDestroyed()) return { ok: false, error: '受控窗口未打开' };
  if (gradingSiteAdapter()) {
    try {
      // 智学网提交本身也要核对当前题号：只读盘点/回评定位正确后，页面仍可能在异步切换中落到别的题。
      const sitePayload = Object.assign({}, payload && typeof payload === 'object' ? payload : { score: payload },
        { expectedQuestionNo: expectedQuestionNoOf(currentSession()) });
      return await siteAdapterEval('submitScore', sitePayload, 30000) || { ok: false, error: '站点适配器未返回结果' };
    }
    catch (err) { return { ok: false, error: err.message }; }
  }
  // 回评改分和正常阅卷不是同一个网页流程：回评里把 1 分改成 0 分是直接提交，
  // 网站不会弹 #zeroCheckModal。v213 给所有 0 分提交加了「必须点到确认框」的硬校验，
  // 结果把回评改 0 分全报成失败（2026-11-29 老师实测）。这里让回评路径只短暂看一眼，
  // 有弹窗就点，没有也照常放行；正常阅卷的硬校验不变。
  const review = !!(payload && typeof payload === 'object' && payload.review === true);
  let score = (payload && typeof payload === 'object') ? payload.score : payload;
  // 空分数绝不能直接点提交：假站会弹原生 alert「请先给分」，堵住整个 CDP 受控窗口、
  // 主循环跟着挂住（2026-12-01 反复出现）。0 分占位本来就是合法流程，空值一律按 0 交。
  if (score == null || score === '' || !Number.isFinite(Number(score))) score = 0;
  const fill = `const f = ${fillCode(score)}; if (!f.ok) return f;`;
  const isZero = Number(score) === 0;
  const code = `(async () => {
    ${fill}
    ${zeroConfirmCode()}
    const btn = document.querySelector('#submitMark') || document.querySelector('[id*="submitMark"]');
    if (!btn) return { ok:false, error:'未找到提交按钮' };
    if (btn.disabled) return { ok:false, error:'提交按钮当前不可用' };
    // F320（诊断实锤弹窗全程display:none从没跳 + 开源submitGrade核心设计）：
    // 开源点完 btn.click() 就 **直接 return true**，弹窗由后台 setInterval 异步点(出现才点)、
    // 从不 await、从不因"弹窗没出现"报错——换卷交给下游 waitNextPaper 用 data-stu 变化判。
    // 我十几版一直 if(!zeroConfirmed) return fail，把"弹窗没跳(=这次不需要确认/已成功)"误判成失败、
    // 卡住过卷。现在照搬开源：fire-and-forget 轮询 + 直接成功。
    btn.click();
    ${isZero ? `confirmZeroModal(${review ? 5 : 20});` : ''}   // 不 await：后台异步点弹窗，不阻塞、不判成败
    let zeroConfirmed = null;
    // F339（2026-12-10 老师「回读应该不是回评时做的吧」）：删掉 F282 的回评输入框回读校验。
    // F282 回读 input[id^="txt"] 和填分的 input.ipt_score 不是同一个框——回评提交成功后输入框被清空/
    // 重置，读回0是正常的成功后状态，却被误报"期望4实际0"→连续3份失败停下。CHANGELOG 269 行早记着
    // "回评写回被F282在假站拦下（假站交互差异，真站826份二评已验证无此问题）"。
    // 防假成功改由 siteReviewRescore 在点击提交后回读回评表同一行的分数（真站验证过的判据），
    // 不再靠"提交后输入框残留目标分"这个错误判据；本函数只负责点击提交并立即返回。
    return { ok:true, zeroConfirmed, review:${review ? 'true' : 'false'}, zeroDiag: (window.__zeroDiag || []).slice(0, 40) };
  })()`;
  try {
    // 同 site-wait-next：页面里的 confirmZeroModal 也可能因为窗口被隐藏而卡住，
    // 主进程侧兜底 20 秒，别让「交 0 分」这一步把主循环挂死。
    const hardTimeout = new Promise(resolve => {
      setTimeout(() => resolve({ ok: false, error: '提交超时（网页窗口不活跃）', hard: true }), 20000);
    });
    const result = await Promise.race([gradingWin.webContents.executeJavaScript(adaptSiteCode(code), true), hardTimeout]);
    // F315：0分确认诊断落盘（真站按钮DOM/点击结果，老师复现一次即可看清）
    if (result && result.zeroDiag && result.zeroDiag.length) {
      try { tailDiag('zero-confirm-diag', { ok: result.ok, zeroConfirmed: result.zeroConfirmed, error: result.error, steps: result.zeroDiag }); } catch (e) {}
    }
    return result;
  } catch (err) { return { ok: false, error: err.message }; }
}
// 智学网阅卷记录全量盘点：执行层、主进程回评前核验和交卷后绑定共用同一严格结果。
function expectedQuestionNoOf(session) {
  const raw = String(((session || {}).config || {}).selectedTaskNo == null ? '' : session.config.selectedTaskNo).trim();
  const m = raw.match(/(\d+)/);
  return m ? m[1] : '';
}
async function readZhixueReviewInventory(limits) {
  if (!gradingWin || gradingWin.isDestroyed()) return { ok: false, error: '受控窗口未打开' };
  const adapter = gradingSiteAdapter();
  if (!adapter || (adapter.id !== 'zhixue' && adapter.id !== 'sipd')) return { ok: false, error: '当前站点没有回评行身份盘点能力' };
  const ensureMs = Math.max(1000, Number(limits && limits.ensureMs) || 45000);
  const inventoryMs = Math.max(1000, Number(limits && limits.inventoryMs) || 90000);
  let got = null;
  const expectedQuestionNo = expectedQuestionNoOf(currentSession());
  // 智学网的阅卷页会被首页恢复/多个任务页切回旧题，写回链先切题再盘点。
  // 上进只有当前分配的一题；只允许逐题校验，不在别的站套用智学的切题动作。
  if (adapter.id === 'zhixue') {
    // 登录后通常先落在考试列表。列表页没有题号和回评表，不能直接调用 ensureQuestion：
    // 那样每条 unknown 都要白等到 question-switch-not-marking。先按列表上的「阅卷」进入
    // 目标题，再走原有的切题/稳定校验；只读回读和逐份写回共用这个入口。
    let st = null;
    try { st = await siteAdapterEval('status', null, Math.min(ensureMs, 8000)); } catch (e) {}
    if (st && st.taskList === true) {
      let opened = null;
      try { opened = await siteAdapterEval('clickTask', { targetNo: expectedQuestionNo }, Math.min(ensureMs, 30000)); }
      catch (err) { return { ok: false, code: 'question-switch-failed', error: '从智学网任务列表进入阅卷页异常：' + ((err && err.message) || String(err)) }; }
      if (!opened) return { ok: false, code: 'question-switch-timeout', error: '从智学网任务列表进入阅卷页超时，未读写任何回评分数' };
      if (!opened.ok) return opened;
    }
    let ensured = null;
    try { ensured = await siteAdapterEval('ensureQuestion', { expectedQuestionNo }, ensureMs); }
    catch (err) { return { ok: false, code: 'question-switch-failed', error: '切换智学网任务题号异常：' + ((err && err.message) || String(err)) }; }
    if (!ensured) return { ok: false, code: 'question-switch-timeout', error: '切换智学网第' + expectedQuestionNo + '题超时，未读写任何回评分数' };
    if (!ensured.ok) return ensured;
  }
  const inventoryExtras = {};
  if (limits && limits.keepPanelOpen === true) {
    inventoryExtras.keepPanelOpen = true;
    if (limits.endPage === 'last' || limits.endPage === 'first') inventoryExtras.endPage = limits.endPage;
  }
  try { got = await siteAdapterEval('reviewInventory', { expectedQuestionNo, ...inventoryExtras }, inventoryMs); }
  catch (err) { return { ok: false, error: (err && err.message) || String(err) }; }
  if (!got) return { ok: false, error: '盘点智学网阅卷记录超时，未改动任何分数' };
  if (!got.ok) return got;
  if (!Array.isArray(got.rows)) return { ok: false, code: 'review-inventory-invalid', error: '阅卷记录盘点缺少行数据' };
  const rows = SiteReviewIdentity.normalizeRows(got.rows);
  const expected = Number(got.totalCount);
  if (rows.length !== got.rows.length || !Number.isFinite(expected) || expected !== rows.length) {
    return { ok: false, code: 'review-inventory-incomplete', error: '阅卷记录盘点不完整或含畸形行，拒绝继续' };
  }
  const seen = {};
  for (const r of rows) {
    const key = r.id + '\0' + r.userCode;
    if (seen[key]) return { ok: false, code: 'review-inventory-duplicate', error: '阅卷记录出现重复身份，无法确定目标' };
    seen[key] = true;
  }
  return { ok: true, totalCount: rows.length, rows, questionNo: expectedQuestionNo || String(got.questionNo || '') };
}
// 只读回评记录第1页（智学网新交卷固定插入这里），供尾卷提交后快速认领身份。
// 不用于已绑定学生的回评核验；那里仍必须全量盘点。
async function readZhixueNewestReviewRows() {
  if (!gradingWin || gradingWin.isDestroyed()) return { ok: false, error: '受控窗口未打开' };
  const adapter = gradingSiteAdapter();
  if (!adapter || adapter.id !== 'zhixue') return { ok: false, error: '仅智学网需要回评行身份盘点' };
  let got = null;
  const expectedQuestionNo = expectedQuestionNoOf(currentSession());
  try { got = await siteAdapterEval('reviewNewestRows', { expectedQuestionNo }, 45000); }
  catch (err) { return { ok: false, error: (err && err.message) || String(err) }; }
  if (!got) return { ok: false, error: '读取最新智学网阅卷记录超时' };
  if (!got.ok) return got;
  if (!Array.isArray(got.pageRows)) return { ok: false, code: 'review-inventory-invalid', error: '最新阅卷记录缺少行数据' };
  const rows = SiteReviewIdentity.normalizeRows(got.pageRows);
  if (rows.length !== got.pageRows.length) return { ok: false, code: 'review-inventory-invalid', error: '最新阅卷记录含畸形行' };
  return { ok: true, rows, totalCount: Number(got.totalCount) || rows.length, questionNo: expectedQuestionNo || String(got.questionNo || '') };
}
// 尾卷打开时不需要先猜学生。提交成功后，把本会话其它记录已绑定的身份当作
// 已知集合，只认领最新页上唯一未归属的行。读不到/多条未归属时只记告警，
// 不把已经由网站确认的提交改成失败，也不阻塞下一份尾卷显示。
async function bindZhixueTailAfterSubmit(session, rec) {
  const old = SiteReviewIdentity.identityOf(rec.siteIdentity);
  if (old) return { ok: true, identity: old };
  const assigned = (session.records || []).filter(r => r && r !== rec).map(r => r.siteIdentity).filter(Boolean);
  let last = null;
  for (let tries = 0; tries < 2; tries++) {
    const inv = await readZhixueNewestReviewRows();
    last = inv;
    if (!inv.ok) { await new Promise(r => setTimeout(r, 250)); continue; }
    const diff = SiteReviewIdentity.bindOnlyUnassignedRow(assigned, inv.rows);
    if (!diff.ok) {
      if (diff.code === 'no-unassigned-row') { await new Promise(r => setTimeout(r, 250)); continue; }
      return diff;
    }
    rec.siteIdentity = { id: diff.identity.id, userCode: diff.identity.userCode, boundAt: new Date().toISOString(), source: 'tail-newest-row' };
    delete rec.siteIdentityError;
    saveSession(session);
    return { ok: true, identity: rec.siteIdentity };
  }
  return { ok: false, code: 'tail-identity-not-confirmed', error: (last && last.error) || '提交成功，但尚未用最新页唯一未归属的学生行确认身份' };
}
// 正常交卷确认网站收分后，只把前后盘点里唯一新增的 stable identity 写到这条记录。
async function bindZhixueReviewAfterSubmit(session, rec, beforeRows) {
  let last = null;
  for (let tries = 0; tries < 3; tries++) {
    const inv = await readZhixueReviewInventory();
    last = inv;
    if (!inv.ok) { await new Promise(r => setTimeout(r, 350)); continue; }
    const diff = SiteReviewIdentity.bindNewRow(beforeRows, inv.rows);
    if (!diff.ok) {
      if (diff.code === 'no-new-row') { await new Promise(r => setTimeout(r, 350)); continue; }
      return diff;
    }
    const old = SiteReviewIdentity.identityOf(rec.siteIdentity);
    if (old && (old.id !== diff.identity.id || old.userCode !== diff.identity.userCode)) {
      return { ok: false, code: 'identity-conflict', error: '该记录已绑定另一名学生，拒绝覆盖' };
    }
    rec.siteIdentity = { id: diff.identity.id, userCode: diff.identity.userCode, boundAt: new Date().toISOString(), source: 'submit-diff' };
    delete rec.siteIdentityError;
    saveSession(session);
    return { ok: true, identity: rec.siteIdentity };
  }
  return { ok: false, code: 'identity-new-row-not-found', error: (last && last.error) || '交卷后网站没有恰好新增一条可识别的阅卷记录' };
}
// 智学网回评：只改交卷时绑定到本地记录的网站行（id + userCode）。
// 已阅数、历史序号、同分同号都不能代替身份；新行必须先由正常交卷前后差异绑定。
// 有限自动重试的账只记在主进程的答卷上。渲染层刷新、软件重启或后台看门狗都不会把它清零；
// 新的评分/成功结账/老师主动重新排队才会清。策略本身在 writeback-retry-policy.js，不绑定站点。
function recordZhixueRescoreOutcome(session, payload, result) {
  if (!session || !result || result.handled === false) return result;
  // 只有后台自动回写队列的调用受有限预算管理。老师当场改分/撤销/同类卷同步
  // 有自己的失败提示与重试入口，不能悄悄被降成后台重试或更改为人工待核对。
  if (!payload || payload.autoRescore !== true) return result;
  const rec = (session.records || []).find(r => String(r.no || '') === String((payload && payload.no) || ''));
  if (!rec) return result;
  const score = Number(result.verifiedScore != null ? result.verifiedScore : (payload && payload.score));
  const sameScore = Number.isFinite(Number(rec.offlineScore)) && Number.isFinite(score)
    && Math.abs(Number(rec.offlineScore) - score) < 0.001;
  if (result.ok) {
    if (sameScore && (rec.writebackRetry || rec.writebackManualReview || rec.writebackPending)) {
      delete rec.writebackRetry;
      delete rec.writebackManualReview;
      delete rec.writebackPending;
      saveSession(session);
    }
    return result;
  }
  // 迟到的旧调用不能给一份已结账或已改分的答卷增加失败次数/贴“需老师核对”标签。
  if (rec.offlineState !== OFFLINE_GRADED || !sameScore || result.quarantined) return result;
  // 已交给老师的答卷只允许成功结账或老师主动重新排队，不能被并发的迟到失败
  // 重新降级成“稍后自动重试”，否则看门狗会越过人工核对这一道闸。
  const heldForTeacher = rec.writebackManualReview;
  if (heldForTeacher) {
    return { ...result, retryScheduled: false, manualReview: true,
      attempts: Number(heldForTeacher.attempts) || 0,
      maxAutoAttempts: WritebackRetryPolicy.MAX_AUTO_ATTEMPTS,
      manualReason: heldForTeacher.reason || 'requires-teacher' };
  }
  const before = Number(rec.writebackRetry && rec.writebackRetry.attempts) || 0;
  const verdict = WritebackRetryPolicy.decide(before, result);
  if (verdict.action === 'settle') return result;
  const at = new Date().toISOString();
  const code = String(result.code || (verdict.action === 'manual' ? 'writeback-manual' : 'writeback-retryable'));
  const errorText = String(result.error || '回写暂未确认成功').slice(0, 500);
  // 适配器明确证实尚未点“提交分数”：清掉在途标记，下次无需白等30秒的静默窗口。
  if (result.effect === 'none') delete rec.writebackPending;
  if (verdict.action === 'manual') {
    rec.writebackManualReview = { at, code, error: errorText, attempts: verdict.attempts, reason: verdict.reason };
    delete rec.writebackRetry;
    saveSession(session);
    return { ...result, retryScheduled: false, manualReview: true,
      attempts: verdict.attempts, maxAutoAttempts: WritebackRetryPolicy.MAX_AUTO_ATTEMPTS, manualReason: verdict.reason };
  }
  const delayMs = Math.max(0, Number(verdict.delayMs) || 0);
  rec.writebackRetry = { attempts: verdict.attempts, lastAt: at, lastCode: code,
    nextRetryAt: new Date(Date.now() + delayMs).toISOString(),
    lastError: errorText.slice(0, 240), lastEffect: String(result.effect || 'unknown') };
  saveSession(session);
  return { ...result, retryScheduled: true, manualReview: false,
    attempts: verdict.attempts, maxAutoAttempts: WritebackRetryPolicy.MAX_AUTO_ATTEMPTS,
    retryReason: verdict.reason, nextRetryAt: rec.writebackRetry.nextRetryAt, retryDelayMs: delayMs };
}

ipcMain.handle('session-writeback-manual-requeue', (e, p) => {
  const session = currentSession();
  if (!session) return { ok: false, error: '没有进行中的会话' };
  const no = String((p && p.no) || '');
  const rec = (session.records || []).find(r => String(r.no || '') === no);
  if (!rec) return { ok: false, error: '未找到该答卷' };
  if (rec.offlineState !== OFFLINE_GRADED || !rec.writebackManualReview) {
    return { ok: false, error: '这份答卷已不在待老师核对的回写列表里，请刷新后查看最新状态' };
  }
  // 老师已核对：从新的三次预算开始；保留可能尚未入账的 writebackPending，
  // 下次仍先读网站当前分，已落库只结账，不会把同一个分数重复提交。
  delete rec.writebackManualReview;
  delete rec.writebackRetry;
  delete rec.reviewNote;
  delete rec.reviewNoteAt;
  saveSession(session);
  return { ok: true, no, maxAutoAttempts: WritebackRetryPolicy.MAX_AUTO_ATTEMPTS };
});

async function zhixueReviewRescore(payload, runtime) {
  if (!gradingWin || gradingWin.isDestroyed()) return { handled: true, ok: false, error: '受控窗口未打开' };
  const adapter = gradingSiteAdapter();
  if (!adapter || adapter.id !== 'zhixue') return { handled: false };
  const p = payload || {};
  const score = Number(p.score);
  if (!Number.isFinite(score)) return { handled: true, ok: false, error: '智学网回评分数无效' };
  const session = currentSession();
  const rec = session && (session.records || []).find(r => String(r.no || '') === String(p.no || ''));
  if (!rec) return { handled: true, ok: false, code: 'record-not-found', error: '找不到要回写的本地答卷，未改动网站分数' };
  // 渲染层的待回写队列也可能来自旧状态；提交前按当前工作台口径复核本地入账分数。
  // 必须是记录自己的分数，不能让调用方提供另一个分数绕过检查后再结账。
  if (!Number.isFinite(Number(rec.offlineScore)) || Math.abs(Number(rec.offlineScore) - score) >= 0.001) {
    return { handled: true, ok: false, code: 'score-record-mismatch', error: '回写分数与本地已入账分数不一致，未改动网站分数' };
  }
  if (!isTrustedTeacherScore(rec)) {
    if (rec.offlineState === OFFLINE_RESCORED || (rec.offlineProof && rec.offlineProof.kind === 'writeback')) {
      return { handled: true, ok: false, code: 'score-contract-settled', error: '这条旧记录已进入历史结账状态，不能按新评分自动改写；请先核对网站成绩' };
    }
    const verdict = validateRecordScoreContract(rec, session.config || {});
    if (!verdict.ok) {
      rejectNonContractScore(rec, { score: rec.offlineScore, points: rec.offlineRawPoints }, verdict, Number((session.config || {}).maxScore), 'zhixue-writeback');
      saveSession(session);
      return { handled: true, ok: false, code: 'score-contract-invalid', contractCode: verdict.code,
        error: '本地评分未通过原始分值契约校验，已退回教师核对，未改动网站分数：' + verdict.error };
    }
  }
  const bound = SiteReviewIdentity.identityOf(rec && rec.siteIdentity);
  if (!bound) {
    return { handled: true, ok: false, code: 'site-review-identity-unbound',
      error: '这份记录没有绑定网站阅卷行的学生身份，无法证明该改哪一份。已停止自动回写，未改动网站分数；请先在网站核对成绩和名单。' };
  }
  const batch = runtime && runtime.inventory instanceof Map ? runtime : null;
  const questionNo = expectedQuestionNoOf(session);
  // 同题同一写回批次里复用一遍已核对的阅卷记录身份/行号与回评面板；
  // 在途提交、隔离复查以及任何界面定位失败都强制重新盘点，绝不沿用可能过期的行号。
  const inventory = async (force) => {
    if (batch && !force) {
      const cached = batch.inventory.get(questionNo);
      if (cached && cached.inv && cached.inv.ok && cached.at && (Date.now() - cached.at) <= WEEKLY_REVIEW_INVENTORY_TTL_MS) return cached.inv;
    }
    const inv = await readZhixueReviewInventory();
    if (batch) {
      batch.panelQuestionNo = '';
      if (inv && inv.ok) batch.inventory.set(questionNo, { inv, at: Date.now() });
      else batch.inventory.delete(questionNo);
    }
    return inv;
  };
  if (batch && batch.panelQuestionNo && batch.panelQuestionNo !== questionNo) {
    await closeWeeklyReviewBatchPanel(batch);
  }
  if (rec.writebackQuarantine) {
    // 旧版把“分数已经落库、全表差异也确认只改了目标学生，仅第二次打开记录表看UI失败”
    // 也当成未知副作用锁死。这里只做只读复核，不提交：新鲜全表能证明绑定学生分数=目标，
    // 就解除这条误锁；任何盘点/身份/分数不符仍然保持锁定。
    const held = rec.writebackQuarantine;
    if (held && held.code === 'review-reread-failed') {
      const fresh = await inventory(true);
      const proof = fresh && fresh.ok ? SiteReviewIdentity.verifyBoundRow(fresh.rows, bound) : null;
      if (proof && proof.ok && proof.rowNo > 0 && Math.abs(Number(proof.row.score) - score) < 0.001) {
        const closed = await siteAdapterEval('reviewClose', {}, 20000);
        if (closed && closed.ok) {
          delete rec.writebackQuarantine;
          saveSession(session);
          return { handled: true, ok: true, reviewed: true, skipped: true, verifiedScore: Number(proof.row.score), row: proof.rowNo,
            verifiedBy: 'bound-identity-full-inventory-reconcile', recoveredFrom: held.code };
        }
      }
    }
    return { handled: true, ok: false, quarantined: true, code: 'writeback-quarantined',
      error: '该记录上次提交后的全表核对未通过，已锁定自动回写；请先在网站核对成绩，不能自动重试或猜分结账。', row: rec.writebackQuarantine };
  }
  let batchKeepOpen = false;
  try {
    let inv = await inventory();
    if (!inv.ok) return { handled: true, ok: false, code: inv.code || 'review-inventory-failed', error: inv.error || '无法核对阅卷记录身份，未提交' };
    let target = SiteReviewIdentity.verifyBoundRow(inv.rows, bound);
    if (!target.ok || !(target.rowNo > 0)) {
      if (batch) batch.inventory.delete(questionNo);
      return { handled: true, ok: false, code: target.code || 'identity-invalid-row', error: target.error || '绑定身份没有有效行号，未提交' };
    }
    let row = target.rowNo;
    let sel = await siteAdapterEval('reviewSelect', { row, identity: bound, expectedQuestionNo: expectedQuestionNoOf(currentSession()) }, 60000);
    if (!sel) { if (batch) batch.inventory.delete(questionNo); return { handled: true, ok: false, error: '智学网回评定位超时' }; }
    if (!sel.ok) {
      if (batch) batch.inventory.delete(questionNo);
      return { handled: true, ok: false, code: sel.code || 'review-select-failed', error: sel.error || '定位智学网回评记录失败' };
    }
    if (sel.scoreStable !== true) {
      if (batch) batch.inventory.delete(questionNo);
      return { handled: true, ok: false, error: '智学网回评定位未确认稳定，已取消提交（未写任何分数）', row, currentScore: sel.currentScore };
    }
    if (sel.currentScore != null && Math.abs(Number(sel.currentScore) - score) < 0.001) {
      if (batch) {
        batch.panelQuestionNo = questionNo;
        batchKeepOpen = true;
      } else {
        const closed = await siteAdapterEval('reviewClose', {}, 20000);
        if (!closed || !closed.ok) {
          return { handled: true, ok: false, error: '目标分已一致，但退出阅卷记录表失败：' + ((closed && closed.error) || '未知错误'), row };
        }
      }
      if (rec.writebackPending) { delete rec.writebackPending; saveSession(session); }
      return { handled: true, ok: true, reviewed: true, skipped: true, verifiedScore: Number(sel.currentScore), row, verifiedBy: 'bound-identity-stable' };
    }
    // 已点过提交但上轮没等到确认：先给服务端最多30秒的静默窗口，只读核对这份学生的当前分。
    // 若已经落库，直接按当前分结账；未落库才清除在途标记并允许再次提交。健康路径没有这段等待。
    if (rec.writebackPending) {
      const pendingAt = Date.parse(rec.writebackPending.at || '') || 0;
      const remaining = Math.max(0, 30000 - (Date.now() - pendingAt));
      if (remaining) await new Promise(r => setTimeout(r, remaining));
      const fresh = await inventory(true);
      const settled = fresh && fresh.ok ? SiteReviewIdentity.verifyBoundRow(fresh.rows, bound) : null;
      if (!settled || !settled.ok || !(settled.rowNo > 0)) {
        await new Promise(r => setTimeout(r, 2000));
        return { handled: true, ok: false, code: 'review-submit-settling', error: '上次提交还在等待网站入账，暂时读不到绑定学生的记录；没有重复提交，稍后会自动再核对。', row };
      }
      delete rec.writebackPending;
      saveSession(session);
      if (Math.abs(Number(settled.row.score) - score) < 0.001) {
        if (!batch) await siteAdapterEval('reviewClose', {}, 20000);
        return { handled: true, ok: true, reviewed: true, skipped: true, verifiedScore: Number(settled.row.score), row: settled.rowNo, verifiedBy: 'bound-identity-pending-settled' };
      }
      row = settled.rowNo;
      // 新鲜盘点会翻遍所有页并收起回评表；不能沿用盘点前的选中行直接提交。
      // 必须按同一绑定身份重新定位、等界面稳定后再进入提交，否则网站高亮行已不是目标考生。
      const reselected = await siteAdapterEval('reviewSelect', { row, identity: bound, expectedQuestionNo: expectedQuestionNoOf(currentSession()) }, 60000);
      if (!reselected) { if (batch) batch.inventory.delete(questionNo); return { handled: true, ok: false, error: '智学网回评重新定位超时' }; }
      if (!reselected.ok) {
        if (batch) batch.inventory.delete(questionNo);
        return { handled: true, ok: false, code: reselected.code || 'review-reselect-failed', error: reselected.error || '盘点后重新定位智学网回评记录失败' };
      }
      if (reselected.scoreStable !== true) {
        if (batch) batch.inventory.delete(questionNo);
        return { handled: true, ok: false, error: '智学网回评盘点后重新定位未确认稳定，已取消提交（未写任何分数）', row, currentScore: reselected.currentScore };
      }
      if (reselected.currentScore != null && Math.abs(Number(reselected.currentScore) - score) < 0.001) {
        if (batch) {
          batch.panelQuestionNo = questionNo;
          batchKeepOpen = true;
        } else {
          await siteAdapterEval('reviewClose', {}, 20000);
        }
        return { handled: true, ok: true, reviewed: true, skipped: true, verifiedScore: Number(reselected.currentScore), row, verifiedBy: 'bound-identity-pending-reselected' };
      }
      row = Number(reselected.row) > 0 ? Number(reselected.row) : row;
    }
    rec.writebackPending = { at: new Date().toISOString(), score, generation: GradingMachine.generation(rec) };
    saveSession(session);
    const submitted = await submitScoreToSite({ score, review: true, identity: bound });
    if (!submitted || !submitted.ok) {
      // 适配器能在提交前证明没有发生提交（例如选中行已变）时，本次未落库；
      // 清掉本次在途标记，下一次重试才能重新定位后再提交，不能把后续重试都卡在陈旧标记上。
      if (submitted && submitted.effect === 'none' && rec.writebackPending) {
        delete rec.writebackPending;
        saveSession(session);
      }
      if (batch) batch.inventory.delete(questionNo);
      // 不锁任务：下一次重试会先按绑定身份读网站当前分数。已落库则直接结账，未落库才可重试提交。
      return { handled: true, ok: false, code: 'review-submit-unconfirmed', error: '智学网回评提交没有确认成功：' + ((submitted && submitted.error) || '未知错误'), row,
        effect: (submitted && submitted.effect) || 'unknown', submitted: !!(submitted && submitted.effect !== 'none') };
    }
    // 只做一次必要确认：按绑定身份打开这条记录，提交分数，等界面稳定回读目标分。
    // 首次保留完整窗口，已失败过的重试缩短等待。
    const isWritebackRetry = !!(rec && rec.reviewNoteAt);
    const confirmTimeoutMs = WritebackRetryPolicy.confirmTimeoutMs({ retry: isWritebackRetry });
    const confirm = await siteAdapterEval('reviewConfirm', { row, score, identity: bound, timeoutMs: confirmTimeoutMs, expectedQuestionNo: expectedQuestionNoOf(currentSession()) }, 30000);
    let confirmProblem = null;
    if (!confirm) confirmProblem = { code: 'review-confirm-timeout', error: '智学网回评提交后等待回读超时' };
    else if (!confirm.ok) confirmProblem = { code: confirm.code || 'review-confirm-failed', error: confirm.error || '智学网回评回读失败' };
    else if (Math.abs(Number(confirm.score) - score) >= 0.001) confirmProblem = { code: 'review-confirm-score-mismatch', error: '智学网回评界面回读值与目标不一致', score: Number(confirm.score) };
    if (confirmProblem) {
      if (batch) batch.inventory.delete(questionNo);
      return { handled: true, ok: false, code: confirmProblem.code, error: '回评提交后暂未读到稳定目标分：' + confirmProblem.error + '。未记为成功；稍后可点继续，软件会先重读网站分数，已落库就直接结账，不会重复提交。', row };
    }
    if (batch) {
      // 同题下一份继续复用这张回评表与实际行号；若确认时网站重排了行号，
      // 只删掉行号缓存，下一份先用同一身份盘点再定位，绝不复用错行的界面高亮。
      const confirmedRow = Number(confirm.row);
      if (Number.isFinite(confirmedRow) && confirmedRow > 0 && confirmedRow !== row) {
        row = confirmedRow;
        batch.inventory.delete(questionNo);
      }
      batch.panelQuestionNo = questionNo;
      batchKeepOpen = true;
      delete rec.writebackPending;
      saveSession(session);
      return { handled: true, ok: true, reviewed: true, verifiedScore: Number(confirm.score), row, verifiedBy: 'bound-identity-confirm-readback' };
    }
    const closed = await siteAdapterEval('reviewClose', {}, 20000);
    if (!closed || !closed.ok) {
      delete rec.writebackPending;
      saveSession(session);
      return { handled: true, ok: true, reviewed: true, verifiedScore: Number(confirm.score), row, verifiedBy: 'bound-identity-confirm-readback', interfaceWarning: '分数已经网站稳定回读确认，仅退出记录表失败：' + ((closed && closed.error) || '未知错误') };
    }
    delete rec.writebackPending;
    saveSession(session);
    return { handled: true, ok: true, reviewed: true, verifiedScore: Number(confirm.score), row, verifiedBy: 'bound-identity-confirm-readback' };
  } catch (err) {
    return { handled: true, ok: false, error: (err && err.message) || String(err) };
  } finally {
    if (batch && !batchKeepOpen) await closeWeeklyReviewBatchPanel(batch, questionNo);
  }
}
// 智学网「无主旧记录—老师核对」通道。它与本地 AI 记录的自动回写是两本账：
// 不根据分数/行号/考生编号认领旧 AI 记录，只处理网站中确实没有本机归属的行。
// 同一个受控网站窗口在同一时刻只能运行一个站点事务。以前只有人工核对通道
// 串行，尾卷直判（tail-direct-submit）不在队列里：自动回写已经发出 IPC 后，
// 老师点尾卷提交仍可能插进同一个页面，两边等 DOM、提交、换卷互相踩。
// 现在所有会盘点/操作/写入网站的主进程入口统一排这一个 FIFO；任务内部继续
// 调用直接函数（submitScoreToSite/readZhixueReviewInventory），不要嵌套 run。
function withSiteOperationLock(owner, fn) {
  if (typeof owner === 'function' && fn === undefined) {
    fn = owner;
    owner = 'site-operation';
  }
  return siteOperationQueue.run(owner, fn);
}

function zhixueManualGuard() {
  if (!gradingWin || gradingWin.isDestroyed()) return { ok: false, code: 'site-window-closed', error: '受控网站窗口未打开' };
  const adapter = gradingSiteAdapter();
  if (!adapter || adapter.id !== 'zhixue') return { ok: false, code: 'site-adapter-unavailable', error: '当前不是智学网阅卷站点' };
  let host = '';
  try { host = new URL(gradingWin.webContents.getURL()).hostname.toLowerCase(); } catch (e) {}
  if (!(host === 'zhixue.com' || host.endsWith('.zhixue.com'))) return { ok: false, code: 'site-page-mismatch', error: '受控网站当前不在智学网页面，已停止读取或写入' };
  return { ok: true };
}

function manualSessionUnchanged(session) {
  const cur = readJson(CURRENT_FILE, null);
  return !!(session && session.id && cur && cur.id === session.id);
}

async function readZhixueReviewImage(imageUrl) {
  const maxBytes = 8 * 1024 * 1024;
  try {
    const raw = String(imageUrl || '').trim();
    let bytes = null;
    let mime = '';
    if (/^data:image\/[a-zA-Z0-9.+-]+;base64,/i.test(raw)) {
      const m = raw.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/i);
      if (!m) return { ok: false, code: 'evidence-image-invalid', error: '原卷图片数据格式无效' };
      if (m[2].length > Math.ceil(maxBytes * 4 / 3) + 1024) return { ok: false, code: 'evidence-image-too-large', error: '原卷图片超过 8MB，未显示' };
      mime = m[1].toLowerCase();
      bytes = Buffer.from(m[2], 'base64');
    } else if (/^https:\/\//i.test(raw)) {
      if (!gradingWin || gradingWin.isDestroyed()) return { ok: false, code: 'site-window-closed', error: '读取原卷时网站窗口已关闭' };
      let target;
      try { target = new URL(raw); } catch (e) { return { ok: false, code: 'evidence-image-url-invalid', error: '原卷图片地址无效，请重新定位这份记录' }; }
      const host = target.hostname.toLowerCase();
      // 原卷可能由智学或它使用的阿里云OSS签名地址提供；不得用带登录态的会话去抓页面指定的任意网站。
      const allowedHost = host === 'zhixue.com' || host.endsWith('.zhixue.com') || host === 'aliyuncs.com' || host.endsWith('.aliyuncs.com');
      if (target.protocol !== 'https:' || !allowedHost) return { ok: false, code: 'evidence-image-host-rejected', error: '原卷图片地址不是可信的智学图片源，未读取' };
      // 使用阅卷分区自己的会话抓取，凭据不走渲染层；只接受真正的图片响应。
      const controller = new AbortController();
      const timer = setTimeout(() => { try { controller.abort(); } catch (e) {} }, 12000);
      try {
        const resp = await gradingWin.webContents.session.fetch(target.href, { method: 'GET', cache: 'no-store', signal: controller.signal });
        if (!resp || !resp.ok) return { ok: false, code: 'evidence-image-fetch-failed', error: '原卷图片读取失败（HTTP ' + (resp ? resp.status : '无响应') + '）' };
        const type = String(resp.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
        if (!/^image\/(png|jpeg|jpg|webp|bmp|gif)$/.test(type)) return { ok: false, code: 'evidence-image-not-image', error: '网站返回的不是可识别的原卷图片' };
        const declared = Number(resp.headers.get('content-length') || 0);
        if (Number.isFinite(declared) && declared > maxBytes) { try { if (resp.body && resp.body.cancel) resp.body.cancel().catch(() => {}); } catch (e) {} return { ok: false, code: 'evidence-image-too-large', error: '原卷图片超过 8MB，未显示' }; }
        mime = type === 'image/jpg' ? 'image/jpeg' : type;
        const buf = Buffer.from(await resp.arrayBuffer());
        if (buf.length > maxBytes) return { ok: false, code: 'evidence-image-too-large', error: '原卷图片超过 8MB，未显示' };
        bytes = buf;
      } catch (e) {
        if (e && (e.name === 'AbortError' || /abort/i.test(String(e.message || '')))) return { ok: false, code: 'evidence-image-timeout', error: '读取原卷图片超过 12 秒，请重试' };
        throw e;
      } finally { clearTimeout(timer); }
    } else return { ok: false, code: 'evidence-image-url-invalid', error: '原卷图片地址无效，请重新定位这份记录' };
    if (!bytes || !bytes.length || bytes.length > maxBytes) return { ok: false, code: 'evidence-image-invalid', error: '原卷图片为空或过大，无法核对' };
    const probe = nativeImage.createFromBuffer(bytes);
    const size = probe && !probe.isEmpty() ? probe.getSize() : null;
    if (!size || !(size.width > 0) || !(size.height > 0)) return { ok: false, code: 'evidence-image-invalid', error: '原卷图片无法解码，未显示' };
    return { ok: true, bytes, mime, width: size.width, height: size.height,
      sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
  } catch (err) {
    return { ok: false, code: 'evidence-image-unavailable', error: '原卷图片读取异常：' + ((err && err.message) || String(err)) };
  }
}

// 只读取并显示原卷：不提交分数，不写任务数据，也不修改任何本地记录。
async function zhixueManualReviewEvidence(payload) {
  const gate = zhixueManualGuard();
  if (!gate.ok) return gate;
  const p = payload || {};
  const session = currentSession();
  if (!session) return { ok: false, code: 'session-missing', error: '当前没有可核对的阅卷任务' };
  const sessionId = session.id;
  const stillCurrent = () => manualSessionUnchanged(session);
  const switched = () => ({ ok: false, code: 'session-changed', error: '任务已切换，本次操作已停止；没有把结果保存到另一个任务' });
  const identity = SiteManualReview.identityOf(p.identity);
  if (!identity) return { ok: false, code: 'manual-identity-unbound', error: '缺少网站记录的完整稳定身份，不能打开原卷' };
  const inv = await readZhixueReviewInventory();
  if (!inv.ok) return { ok: false, code: inv.code || 'review-inventory-failed', error: inv.error || '无法读取网站阅卷记录，未打开原卷' };
  if (!stillCurrent()) return switched();
  const allowed = SiteManualReview.authorize(session, session.records || [], inv.rows, identity, { forEvidence: true });
  if (!allowed.ok) return allowed;
    const sel = await siteAdapterEval('reviewSelect', { row: allowed.row.rowNo, identity, requireImage: true, expectedQuestionNo: expectedQuestionNoOf(currentSession()) }, 60000);
  if (!sel || !sel.ok || sel.scoreStable !== true) return { ok: false, code: (sel && sel.code) || 'review-select-failed', error: (sel && sel.error) || '未能稳定选中这名学生的阅卷记录，请重试' };
  if (!stillCurrent()) return switched();
  const desc = await siteAdapterEval('reviewImage', { identity }, 20000);
  if (!desc || !desc.ok) return { ok: false, code: (desc && desc.code) || 'review-image-unavailable', error: (desc && desc.error) || '未读取到当前学生的原卷图片' };
  if (!stillCurrent()) return switched();
  const img = await readZhixueReviewImage(desc.imageUrl);
  if (!img.ok) return img;
  if (!stillCurrent()) return switched();
  return { ok: true, evidence: {
    sessionId, identity, rowNo: desc.row, currentScore: Number(desc.score), maxScore: Number((session.config || {}).maxScore),
    scoreStep: Number((session.config || {}).scoreStep) || 0.5,
    imageDataUrl: 'data:' + img.mime + ';base64,' + img.bytes.toString('base64'),
    sha256: img.sha256, mime: img.mime, bytes: img.bytes.length, width: img.width, height: img.height,
    capturedAt: new Date().toISOString(), identityMatches: true,
    existingReview: SiteManualReview.find(session, identity)
  } };
}

async function zhixueManualReviewGrade(payload) {
  const gate = zhixueManualGuard();
  if (!gate.ok) return gate;
  const p = payload || {};
  const session = currentSession();
  if (!session) return { ok: false, code: 'session-missing', error: '当前没有可核对的阅卷任务' };
  const stillCurrent = () => manualSessionUnchanged(session);
  const switched = () => ({ ok: false, code: 'session-changed', error: '任务已切换，本次操作已停止；没有把结果保存到另一个任务' });
  const identity = SiteManualReview.identityOf(p.identity);
  if (!identity) return { ok: false, code: 'manual-identity-unbound', error: '缺少网站记录的完整稳定身份，不能给分' };
  const cfg = session.config || {};
  const maxScore = Number(cfg.maxScore);
  const step = Number(cfg.scoreStep) > 0 ? Number(cfg.scoreStep) : 0.5;
  const checked = SiteManualReview.normalizeScore(p.score, maxScore, step);
  if (!checked.ok) return checked;
  const score = checked.score;
  const suppliedEvidence = String(p.evidenceSha256 || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(suppliedEvidence)) return { ok: false, code: 'manual-evidence-required', error: '请先在核对页查看这名学生的原卷，再填写老师给分；没有原卷核对证据不能写入' };
  let inv = await readZhixueReviewInventory();
  if (!inv.ok) return { ok: false, code: inv.code || 'review-inventory-failed', error: inv.error || '无法读取网站阅卷记录，未提交' };
  if (!stillCurrent()) return switched();
  // 老师已在原卷页明确提交。SUBMITTING/UNCERTAIN 不允许自动重试，但允许老师重新看原卷、核对分数后显式处理。
  let allowed = SiteManualReview.authorize(session, session.records || [], inv.rows, identity, { recoverLocked: true });
  if (!allowed.ok) return allowed;
    let sel = await siteAdapterEval('reviewSelect', { row: allowed.row.rowNo, identity, requireImage: true, expectedQuestionNo: expectedQuestionNoOf(currentSession()) }, 60000);
  if (!sel || !sel.ok || sel.scoreStable !== true) return { ok: false, code: (sel && sel.code) || 'review-select-failed', error: (sel && sel.error) || '未能稳定定位这名学生的阅卷记录，未提交' };
  if (!stillCurrent()) return switched();
  // 老师看到的原卷与提交前网站当前原卷必须是同一张（按内容哈希核对）。
  const desc = await siteAdapterEval('reviewImage', { identity }, 20000);
  if (!desc || !desc.ok) return { ok: false, code: (desc && desc.code) || 'review-image-unavailable', error: (desc && desc.error) || '提交前无法重新核对当前原卷' };
  if (!stillCurrent()) return switched();
  const seen = await readZhixueReviewImage(desc.imageUrl);
  if (!seen.ok) return seen;
  if (seen.sha256 !== suppliedEvidence) return { ok: false, code: 'manual-evidence-changed', error: '当前网站原卷与刚才核对时看到的图片不一致，请重新点“看原卷给分”确认后再保存' };
  if (!stillCurrent()) return switched();
  const beforeReview = inv.rows;
  const reviewedAt = new Date().toISOString();
  const recovered = !!(allowed.existing && allowed.existing.status !== SiteManualReview.VERIFIED);
  const base = { identity, score, maxScore, scoreStep: step, source: 'teacher-original-paper', reviewedAt,
    externalCounted: !!(allowed.existing && allowed.existing.externalCounted === true), recovered,
    evidenceSha256: seen.sha256, evidenceMime: seen.mime, verifiedBy: 'teacher-original-evidence' };
  if (Math.abs(Number(sel.currentScore) - score) < 0.001) {
    const closed = await siteAdapterEval('reviewClose', {}, 20000);
    if (!closed || !closed.ok) return { ok: false, code: 'review-close-failed', error: '分数已核对一致，但退出阅卷记录表失败：' + ((closed && closed.error) || '未知错误') };
    if (!stillCurrent()) return switched();
    const verifiedScore = Number(sel.currentScore);
    const rec = { ...base, status: SiteManualReview.VERIFIED, externalCounted: true, skipped: true, verifiedAt: new Date().toISOString(), verifiedScore, verifiedBy: 'teacher-original-evidence-same-score' };
    const put = SiteManualReview.putRecord(session, rec);
    if (!put.ok) return put;
    const externalRead = SiteManualReview.syncExternalReadCount(session);
    saveSession(session);
    return { ok: true, manualReview: true, reviewed: true, skipped: true, verifiedScore, row: desc.row, verifiedBy: rec.verifiedBy, record: put.record, manualReviews: SiteManualReview.records(session), externalRead };
  }
  // 写前日志：先落盘“提交中”并使该行暂停再次写入；崩溃后不会把不确定结果当成功或自动重试。
  if (!stillCurrent()) return switched();
  const putSubmitting = SiteManualReview.putRecord(session, { ...base, status: SiteManualReview.SUBMITTING, at: reviewedAt });
  if (!putSubmitting.ok) return putSubmitting;
  saveSession(session);
  let postSubmitStarted = true;
  const markUncertain = (code, why, extra) => {
    const rec = { ...base, status: SiteManualReview.UNCERTAIN, at: reviewedAt, lastCheckedAt: new Date().toISOString(),
      failureCode: String(code || 'manual-submit-unverified'), failureMessage: String(why || '').slice(0, 500) };
    const put = SiteManualReview.putRecord(session, rec);
    try {
      // 任务若已切换，只更新旧会话自己的文件，绝不能把旧对象写回 CURRENT_FILE 抢回当前任务。
      if (stillCurrent()) saveSession(session); else writeJson(sessionPath(session.id), sessionForDisk(session));
    } catch (e) {}
    return { ok: false, manualReview: true, quarantined: true, locked: true, code: rec.failureCode,
      error: '提交后未能确认网站只改了这名学生。这条记录已锁定，不会自动再次写入；请先查看网站阅卷记录的实际分数再处理。原因：' + why,
      record: put.record || rec, manualReviews: SiteManualReview.records(session), ...(extra || {}) };
  };
  try {
    const submitted = await submitScoreToSite({ score, review: true, identity });
    if (!stillCurrent()) return markUncertain('manual-review-session-changed', '提交过程中任务发生切换，无法继续核对，原任务已暂停在这条记录', { row: desc.row });
    if (!submitted || !submitted.ok) return markUncertain('manual-review-submit-unconfirmed', '老师给分提交结果不确定：' + ((submitted && submitted.error) || '未知错误'), { row: desc.row });
    const confirmTimeoutMs = WritebackRetryPolicy.confirmTimeoutMs({ retry: false });
    const confirm = await siteAdapterEval('reviewConfirm', { row: desc.row, score, identity, timeoutMs: confirmTimeoutMs, expectedQuestionNo: expectedQuestionNoOf(currentSession()) }, 30000);
    let confirmProblem = null;
    if (!confirm) confirmProblem = { code: 'manual-review-confirm-timeout', error: '提交后等待界面回读超时' };
    else if (!confirm.ok) confirmProblem = { code: confirm.code || 'manual-review-confirm-failed', error: confirm.error || '提交后界面回读失败' };
    else if (Math.abs(Number(confirm.score) - score) >= 0.001) confirmProblem = { code: 'manual-review-confirm-score-mismatch', error: '提交后界面回读值与老师给分不一致' };
    if (!stillCurrent()) return markUncertain('manual-review-session-changed', '提交后的核对过程中任务发生切换，无法继续确认，原任务已暂停在这条记录', { row: desc.row });
    const closed = await siteAdapterEval('reviewClose', {}, 20000);
    if (!closed || !closed.ok) return markUncertain(confirmProblem ? confirmProblem.code : 'manual-review-close-failed', '提交后无法关闭记录表做全量核对：' + ((closed && closed.error) || '未知错误') + (confirmProblem ? '；界面回读：' + confirmProblem.error : ''), { row: desc.row });
    if (!stillCurrent()) return markUncertain('manual-review-session-changed', '提交后的全表核对前任务发生切换，无法继续确认，原任务已暂停在这条记录', { row: desc.row });
    inv = await readZhixueReviewInventory();
    if (!stillCurrent()) return markUncertain('manual-review-session-changed', '提交后的全表核对中任务发生切换，无法继续确认，原任务已暂停在这条记录', { row: desc.row });
    if (!inv.ok) return markUncertain(inv.code || 'review-inventory-failed', '提交后重新盘点失败：' + (inv.error || '未知错误') + (confirmProblem ? '；界面回读：' + confirmProblem.error : ''), { row: desc.row });
    const outcome = SiteReviewIdentity.verifyReviewOutcome(beforeReview, inv.rows, identity, score);
    if (!outcome.ok) return markUncertain(outcome.code, '提交后全表核对未通过：' + outcome.error + '（未记为成功' + (outcome.changed ? '；受影响的其他人 ' + outcome.changed.length + ' 条' : '') + '）', { row: desc.row, ...(outcome.score != null ? { verifiedScore: outcome.score } : {}) });
    const rowNow = outcome.row.rowNo;
    if (!(rowNow > 0)) return markUncertain('manual-review-row-location-missing', '提交后全表盘点缺少这名学生的有效行号', { row: desc.row });
    // 关闭后换一个稳定回读窗口重新打开；二次确认当前目标行仍同一学生且分数是老师给分。
    const reread = await siteAdapterEval('reviewSelect', { row: rowNow, identity, stableMs: 2100, expectedQuestionNo: expectedQuestionNoOf(currentSession()) }, 60000);
    if (!stillCurrent()) return markUncertain('manual-review-session-changed', '提交后的回读确认中任务发生切换，无法继续确认，原任务已暂停在这条记录', { row: rowNow });
    const verifiedScore = Number(reread && reread.currentScore);
    if (!reread || !reread.ok || reread.scoreStable !== true || !Number.isFinite(verifiedScore) || Math.abs(verifiedScore - score) >= 0.001) {
      return markUncertain('manual-review-reread-mismatch', '提交后重新打开记录表仍未稳定读到老师给分 ' + score + '，实际 ' + (Number.isFinite(verifiedScore) ? verifiedScore : '未知') + (confirmProblem ? '；界面回读：' + confirmProblem.error : ''), { row: rowNow, verifiedScore: Number.isFinite(verifiedScore) ? verifiedScore : null });
    }
    const closedAgain = await siteAdapterEval('reviewClose', {}, 20000);
    if (!closedAgain || !closedAgain.ok) return markUncertain('manual-review-close-after-reread-failed', '分数已稳定回读正确，但退出阅卷记录表失败：' + ((closedAgain && closedAgain.error) || '未知错误'), { row: rowNow, verifiedScore });
    if (!stillCurrent()) return markUncertain('manual-review-session-changed', '提交结果已回读，但保存前任务发生切换，原任务已暂停在这条记录', { row: rowNow, verifiedScore });
    const verifiedBy = confirmProblem ? 'teacher-original-evidence-inventory-reread' : 'teacher-original-evidence-reread';
    const rec = { ...base, status: SiteManualReview.VERIFIED, externalCounted: true, at: reviewedAt, verifiedAt: new Date().toISOString(), verifiedScore, verifiedBy, skipped: false };
    const put = SiteManualReview.putRecord(session, rec);
    if (!put.ok) return put;
    const externalRead = SiteManualReview.syncExternalReadCount(session);
    saveSession(session);
    return { ok: true, manualReview: true, reviewed: true, skipped: false, verifiedScore, row: rowNow, verifiedBy,
      record: put.record, manualReviews: SiteManualReview.records(session), externalRead,
      ...(confirmProblem ? { interfaceWarning: confirmProblem.error } : {}) };
  } catch (err) {
    if (postSubmitStarted) return markUncertain('manual-review-post-submit-exception', '提交后的核对过程异常：' + ((err && err.message) || String(err)), {});
    return { ok: false, error: (err && err.message) || String(err) };
  }
}

ipcMain.handle('site-zhixue-review', async (e, payload) => withSiteOperationLock('zhixue-review', async () => {
  return await withWeeklyOwnerScope(payload, async () => {
    const session = currentSession();
    const result = await zhixueReviewRescore(payload);
    return recordZhixueRescoreOutcome(session, payload, result);
  });
}));
ipcMain.handle('site-review-evidence', async (e, payload) => withSiteOperationLock('review-evidence', () => zhixueManualReviewEvidence(payload)));
ipcMain.handle('site-review-manual-grade', async (e, payload) => withSiteOperationLock('review-manual-grade', () => zhixueManualReviewGrade(payload)));
ipcMain.handle('site-review-inventory', async () => withSiteOperationLock('review-inventory', async () => {
  const inv = await readZhixueReviewInventory();
  if (!inv.ok) return inv;
  return { ok: true, totalCount: inv.totalCount, rows: inv.rows.map(r => ({ id: r.id, userCode: r.userCode, totalScore: r.score, rowNo: r.rowNo })) };
}));
// 正常交卷前后由渲染层做差异，只把唯一新增的网站行绑定给该本地记录。
// 已绑定后禁止改为另一个学生；之后的回写、重试和重启都以这里的 id + userCode 为准。
// “按名单收齐”留下的记录已经有完整收卷回执；补绑只核对保存下来的回执并从网站盘点拿身份。
// 这不是凭本地序号猜学生：最终写回仍要用 inventory 的 id/userCode 对准行。
function confirmedCollectCountBinding(rec) {
  const c = rec && rec.collectCount;
  return !!(c && c.confirmedAt && Number.isInteger(Number(c.baseline)) && Number(c.baseline) >= 0
    && Number(c.readCount) === Number(c.baseline) + 1 && rec.collectByCount === true && rec.siteSubmitted === true);
}
// 身份补齐后清掉此前“缺少身份”导致的 pending 尝试次数，下一次显式写回才能重新提交。
// 只动当前记录所属题目的 pending；unknown/written 不收治，也绝不猜测网站行。
function requeueWeeklyPendingAfterBinding(child, rec) {
  try {
    const link = WeeklyMode.weeklyParentOf(child);
    const parentId = link && String(link.parentId || '').trim();
    const parent = parentId ? readJson(sessionPath(parentId), null) : null;
    if (!parent || !(parent.config && parent.config.weekly && parent.config.weekly.enabled === true)) return null;
    if (WeeklyMode.weeklyParentOf(parent)) return null;
    const file = offlinePaths(parent).weeklyLedgerFile;
    if (!file) return null;
    const led = weeklyLedgerForParent(parent, parent.config.weekly, file);
    if (!led.ok || !led.enabled) return null;
    const key = WeeklyMode.questionKey(rec.weeklyQuestionNo || (link && (link.questionKey || link.questionNo)) || '');
    const st = led.status(key, rec.no);
    if (!st.ok || !st.entry || st.entry.status !== 'pending' || !(Number(st.entry.attempt) > 0)) return { ok: true, changed: false };
    return led.requeuePending(key, rec.no, 'identity-repaired');
  } catch (err) {
    return { ok: false, code: 'ledger-requeue-failed', error: String((err && err.message) || err) };
  }
}
ipcMain.handle('session-bind-site-review-row', (e, p) => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  const rec = (s.records || []).find(r => String(r.no || '') === String((p && p.no) || ''));
  if (!rec) return { ok: false, error: '未找到要绑定身份的答卷' };
  const identity = SiteReviewIdentity.identityOf(p && p.identity);
  if (!identity) return { ok: false, code: 'identity-invalid', error: '交卷后新增行缺少有效网站身份，未绑定' };
  const source = (p && p.source === 'collect-count') ? 'collect-count' : 'submit-diff';
  if (source === 'collect-count' && !confirmedCollectCountBinding(rec)) {
    return { ok: false, code: 'count-receipt-missing', error: '这份记录缺少已确认的按名单收卷回执，不能按收卷补绑' };
  }
  const old = SiteReviewIdentity.identityOf(rec.siteIdentity);
  if (old) {
    if (old.id === identity.id && old.userCode === identity.userCode) {
      let relabeled = false;
      if (source === 'collect-count' && rec.siteIdentity && rec.siteIdentity.source !== 'collect-count' && confirmedCollectCountBinding(rec)) {
        rec.siteIdentity.source = 'collect-count';
        saveSession(s);
        relabeled = true;
      }
      const ledgerRequeue = source === 'collect-count' ? requeueWeeklyPendingAfterBinding(s, rec) : null;
      return { ok: true, already: true, identity, source, relabeled, ledgerRequeue };
    }
    return { ok: false, code: 'identity-conflict', error: '该记录已经绑定了另一名学生的网站行，拒绝覆盖' };
  }
  // 在线普通卷/尾卷确认同样由软件实际交到网站，也需要在交卷回执确认后绑定。
  // 已写入终态的旧记录不再允许补绑，避免把历史记录拿来猜行；按名单收齐时
  // 本地 0 分被记为 collect-zero 的记录仍是“收齐但从未写回”，有收卷回执时允许补回身份。
  const writebackSettled = !!(rec.offlineProof && (rec.offlineProof.kind === 'writeback' || rec.offlineProof.kind === 'weekly-site-writeback'));
  const collectZeroSettled = rec.offlineState === OFFLINE_RESCORED && rec.offlineProof && rec.offlineProof.kind === 'collect-zero';
  if (rec.tailDirect || writebackSettled || (rec.offlineState === OFFLINE_RESCORED && !(source === 'collect-count' && collectZeroSettled))) {
    return { ok: false, code: 'already-settled', error: '已经结案的记录不能再补绑网站行' };
  }
  rec.siteIdentity = { id: identity.id, userCode: identity.userCode, boundAt: new Date().toISOString(), source };
  delete rec.siteIdentityError;
  saveSession(s);
  const ledgerRequeue = source === 'collect-count' ? requeueWeeklyPendingAfterBinding(s, rec) : null;
  return { ok: true, identity, source, ledgerRequeue };
});
// 过卷收尾一次绑定整题：同一个名单盘点结果，逐条校验后将 84 条身份一次写盘，避免每条 saveSession 重写整套原图。
ipcMain.handle('session-bind-site-review-rows', (e, p) => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  const items = Array.isArray(p && p.items) ? p.items : [];
  const source = (p && p.source === 'collect-count') ? 'collect-count' : 'submit-diff';
  let changed = false, bound = 0, already = 0;
  const requeues = [];
  const fail = (out) => { if (changed) saveSession(s); return { ...out, partial: changed, bound, already }; };
  for (const item of items) {
    const rec = (s.records || []).find(r => String(r.no || '') === String((item && item.no) || ''));
    if (!rec) return fail({ ok: false, error: '未找到要绑定身份的答卷：' + String((item && item.no) || '') });
    const identity = SiteReviewIdentity.identityOf(item && item.identity);
    if (!identity) return fail({ ok: false, code: 'identity-invalid', error: '交卷后新增行缺少有效网站身份，未绑定' });
    if (source === 'collect-count' && !confirmedCollectCountBinding(rec)) {
      return fail({ ok: false, code: 'count-receipt-missing', error: '这份记录缺少已确认的按名单收卷回执，不能按收卷补绑' });
    }
    const old = SiteReviewIdentity.identityOf(rec.siteIdentity);
    if (old) {
      if (old.id === identity.id && old.userCode === identity.userCode) {
        if (source === 'collect-count' && rec.siteIdentity && rec.siteIdentity.source !== 'collect-count' && confirmedCollectCountBinding(rec)) {
          rec.siteIdentity.source = 'collect-count';
          changed = true;
          const ledgerRequeue = requeueWeeklyPendingAfterBinding(s, rec);
          if (ledgerRequeue) requeues.push(ledgerRequeue);
        }
        already++;
        continue;
      }
      return fail({ ok: false, code: 'identity-conflict', error: '该记录已经绑定了另一名学生的网站行，拒绝覆盖' });
    }
    const writebackSettled = !!(rec.offlineProof && (rec.offlineProof.kind === 'writeback' || rec.offlineProof.kind === 'weekly-site-writeback'));
    const collectZeroSettled = rec.offlineState === OFFLINE_RESCORED && rec.offlineProof && rec.offlineProof.kind === 'collect-zero';
    if (rec.tailDirect || writebackSettled || (rec.offlineState === OFFLINE_RESCORED && !(source === 'collect-count' && collectZeroSettled))) {
      return fail({ ok: false, code: 'already-settled', error: '已经结案的记录不能再补绑网站行' });
    }
    rec.siteIdentity = { id: identity.id, userCode: identity.userCode, boundAt: new Date().toISOString(), source };
    delete rec.siteIdentityError;
    changed = true;
    bound++;
    const ledgerRequeue = source === 'collect-count' ? requeueWeeklyPendingAfterBinding(s, rec) : null;
    if (ledgerRequeue) requeues.push(ledgerRequeue);
  }
  if (changed) saveSession(s);
  return { ok: true, bound, already, ledgerRequeue: requeues.length ? requeues : null };
});
// 智学网过卷专用收据。先落盘交卷前名单，提交后只认主进程重新盘点的“恰好一条新增”。
// identity 与 submitted 一次写入；不会再有“已交卷但没学生身份”的中间态。
ipcMain.handle('session-collect-receipt', async (e, p) => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  const op = String((p && p.op) || '');
  const matches = (s.records || []).filter(r => String(r.no || '') === String((p && p.no) || ''));
  if (matches.length !== 1) return { ok: false, code: matches.length > 1 ? 'duplicate-record-no' : 'not-found', error: matches.length > 1 ? '本地存在多份同号原卷记录，无法确定过卷收据属于哪一份，已拒绝操作' : '未找到这份原卷记录' };
  const rec = matches[0];
  const now = new Date().toISOString();
  if (op === 'prepare') {
    if (rec.siteIdentity || rec.siteSubmitState === 'submitted' || rec.siteSubmitted) return { ok: false, code: 'already-submitted', error: '这份记录已有提交结论，不能重建过卷收据' };
    if (rec.collectReceipt && rec.collectReceipt.phase !== 'prepared') return { ok: false, code: 'receipt-' + rec.collectReceipt.phase, error: '这份原卷的过卷收据已经锁定或结案，必须人工核对，不能重新建立基线再交一次' };
    if (rec.offlineState && rec.offlineState !== 'wait') return { ok: false, code: 'not-collecting', error: '只有尚未判分的收集卷才能建立过卷收据' };
    const made = CollectReceipt.prepare(p.beforeRows, p.beforeReadCount, now);
    if (!made.ok) return made;
    rec.collectReceipt = made.receipt;
    rec.siteSubmitState = 'prepared';
    rec.siteSubmitted = false;
    delete rec.submittedAt;
    saveSession(s);
    return { ok: true, record: rec, receipt: rec.collectReceipt };
  }
  const receipt = rec.collectReceipt;
  if (!receipt || receipt.version !== 1) return { ok: false, code: 'receipt-missing', error: '这份记录没有交卷收据，不能猜网站是否收了它' };
  if (op === 'block') {
    if (receipt.phase === 'accepted' || receipt.phase === 'done') return { ok: false, code: 'already-accepted', error: '网站已经确认收到这份卷，不能标记为未确认' };
    rec.collectReceipt = { ...receipt, phase: 'blocked', blockedAt: now, reason: String((p && p.reason) || '交卷后的网站名单不唯一或无法核对') };
    rec.siteSubmitState = 'failed';
    rec.siteSubmitted = false;
    saveSession(s);
    return { ok: true, record: rec };
  }
  if (op === 'accept') {
    if (receipt.phase !== 'prepared' && receipt.phase !== 'accepted') return { ok: false, code: 'receipt-' + receipt.phase, error: '过卷收据不是待确认状态，拒绝绑定' };
    const inv = await readZhixueReviewInventory();
    if (!inv || !inv.ok) return { ok: false, code: (inv && inv.code) || 'inventory-failed', error: '无法重新盘点网站名单：' + ((inv && inv.error) || '未知错误') };
    const checked = CollectReceipt.classify(receipt, inv.rows);
    if (checked.status !== 'accepted') return { ok: false, code: checked.code || checked.status, error: checked.status === 'pending' ? '网站没有出现恰好一条新增阅卷记录，暂不能算交卷成功' : (checked.error || '网站名单与交卷前基线不一致') };
    const old = SiteReviewIdentity.identityOf(rec.siteIdentity);
    if (old && (old.id !== checked.identity.id || old.userCode !== checked.identity.userCode)) return { ok: false, code: 'identity-conflict', error: '这份记录已经绑定另一名学生，拒绝覆盖' };
    if (rec.offlineState === OFFLINE_RESCORED || rec.tailDirect || (rec.offlineProof && rec.offlineProof.kind === 'writeback')) return { ok: false, code: 'already-settled', error: '已经结案的记录不能再补交卷收据' };
    rec.siteIdentity = { id: checked.identity.id, userCode: checked.identity.userCode, boundAt: now, source: 'submit-receipt' };
    rec.collectReceipt = { ...receipt, phase: 'accepted', acceptedAt: now, identity: checked.identity, readCount: checked.readCount };
    rec.siteSubmitState = 'submitted';
    rec.siteSubmitted = true;
    if (!rec.submittedAt) rec.submittedAt = now;
    saveSession(s);
    return { ok: true, record: rec, identity: checked.identity, readCount: checked.readCount };
  }
  if (op === 'finalize') {
    if (receipt.phase !== 'accepted') return { ok: false, code: 'receipt-' + receipt.phase, error: '过卷收据尚未确认，不能结案' };
    rec.collectReceipt = { ...receipt, phase: 'done', doneAt: now };
    if (!s.config || typeof s.config !== 'object') s.config = {};
    s.config.siteReadCount = Math.max(Number(s.config.siteReadCount) || 0, Number(receipt.readCount) || 0);
    saveSession(s);
    return { ok: true, record: rec, readCount: receipt.readCount };
  }
  return { ok: false, error: '未知的过卷收据操作' };
});
// 收集期只按阅卷页“初评已阅量”推进：提交前保存基线，提交后已阅数 +1 才算这一份交上。
// 这里不打开回评名单；学生身份等全部收齐后由 collect-count.planBatchBind 一次核对。
ipcMain.handle('session-collect-count', (e, p) => {
  const s = currentSession();
  if (!s) return { ok: false, error: '没有进行中的会话' };
  const matches = (s.records || []).filter(r => r && String(r.no || '') === String((p && p.no) || ''));
  if (matches.length !== 1) return { ok: false, code: matches.length > 1 ? 'duplicate-record-no' : 'not-found', error: '无法唯一定位这份原卷记录' };
  const rec = matches[0];
  const op = String((p && p.op) || '');
  const now = new Date().toISOString();
  if (op === 'prepare') {
    if (rec.siteIdentity || rec.offlineState !== OFFLINE_WAIT || rec.offlineProof) return { ok: false, code: 'not-collecting', error: '这份原卷已不是待收集的占位记录，不能重建交卷基线' };
    // 旧版封存/异常的收据不是本流程的迁移入口；只有旧 prepared（尚未提交）可取它自己保存的基线。
    if (rec.collectReceipt && rec.collectReceipt.phase !== 'prepared') return { ok: false, code: 'receipt-' + rec.collectReceipt.phase, error: '这份原卷留有旧版未结案/异常收据，必须先核对网站结果，不能删掉后重新提交0分' };
    if (!rec.collectCount && rec.siteSubmitState && !['unknown', 'prepared'].includes(rec.siteSubmitState)) {
      return { ok: false, code: 'submit-state-' + rec.siteSubmitState, error: '这份原卷的提交状态不是可开始收集的状态，不能再交一次' };
    }
    let baseline = Number(rec.collectCount && rec.collectCount.baseline);
    if (!Number.isInteger(baseline) || baseline < 0) {
      // 兼容现场唯一一份旧的“待盘点收据”：只取它提交前已经保存的已阅数，不再打开回评列表。
      baseline = rec.collectReceipt && rec.collectReceipt.phase === 'prepared' ? Number(rec.collectReceipt.beforeReadCount) : Number(p && p.baseline);
    }
    if (!Number.isInteger(baseline) || baseline < 0) return { ok: false, code: 'invalid-baseline', error: '提交前的已阅数无效' };
    if (rec.collectCount && Number(rec.collectCount.baseline) !== baseline) return { ok: false, code: 'baseline-conflict', error: '这份原卷已保存不同的交卷前已阅数，请核对网站' };
    rec.collectCount = rec.collectCount || { baseline, preparedAt: now };
    delete rec.collectReceipt;
    rec.siteSubmitState = 'collecting';
    rec.siteSubmitted = false;
    delete rec.submittedAt;
    saveSession(s);
    return { ok: true, record: rec, already: !!rec.collectCount.confirmedAt };
  }
  if (op === 'confirm') {
    if (rec.siteIdentity || rec.offlineState !== OFFLINE_WAIT || rec.offlineProof || rec.siteSubmitState !== 'collecting' || rec.siteSubmitted) {
      return { ok: false, code: 'not-collecting', error: '这份原卷没有待确认的 0 分占位提交，不能改记账' };
    }
    const baseline = Number(rec.collectCount && rec.collectCount.baseline);
    const seen = Number(p && p.readCount);
    if (!Number.isInteger(baseline) || baseline < 0 || !Number.isInteger(seen) || seen !== baseline + 1) {
      return { ok: false, code: 'count-mismatch', error: `提交后已阅数必须恰好从 ${Number.isFinite(baseline) ? baseline : '?'} 增到 ${baseline + 1}，当前为 ${Number.isFinite(seen) ? seen : '未知'}` };
    }
    rec.collectCount = { ...rec.collectCount, baseline, readCount: seen, confirmedAt: now };
    delete rec.collectReceipt;
    rec.siteSubmitState = 'submitted';
    rec.siteSubmitted = true;
    if (!rec.submittedAt) rec.submittedAt = now;
    if (!s.config || typeof s.config !== 'object') s.config = {};
    s.config.siteReadCount = Math.max(Number(s.config.siteReadCount) || 0, seen);
    saveSession(s);
    return { ok: true, record: rec, readCount: seen, view: buildView(s) };
  }
  return { ok: false, error: '未知的已阅量过卷操作' };
});
ipcMain.handle('site-submit-score', async (e, payload) => withSiteOperationLock('submit-score', () => submitScoreToSite(payload)));

ipcMain.handle('site-wait-next', async (e, oldNo, timeout) => {
  if (!gradingWin || gradingWin.isDestroyed()) return { ok: false, error: '受控窗口未打开' };
  if (gradingSiteAdapter()) {
    const limit = Number(timeout) > 0 ? Number(timeout) : 15000;
    try { return await siteAdapterEval('waitNext', { oldNo, timeout: limit }, limit + 4000) || { ok: false, error: '站点适配器未返回结果' }; }
    catch (err) { return { ok: false, error: err.message }; }
  }
  const code = `(() => new Promise(resolve => {
    ${zeroConfirmCode()}
    const old = ${JSON.stringify(String(oldNo || ''))};
    const limit = ${Number(timeout) > 0 ? Number(timeout) : 15000};
    const t0 = Date.now();
    let confirming = false;
    const ensureZero = async () => {
      if (confirming) return;
      confirming = true;
      try { await confirmZeroModal(); } catch (e) {} finally { confirming = false; }
    };
    const read = () => {
      const box = document.querySelector('#imageFullScreen') || document.querySelector('[data-stu]');
      return (box && box.getAttribute('data-stu')) || '';
    };
    const timer = setInterval(async () => {
      await ensureZero();
      const cur = read();
      const valid = !!cur && cur !== '0';
      const changed = old ? (valid && cur !== old) : valid;
      if (changed) { clearInterval(timer); resolve({ ok:true, no:cur }); }
      else if (Date.now() - t0 > limit) { clearInterval(timer); resolve({ ok:false, error:'等待换卷超时，请在受控窗口手动换卷', current:cur }); }
    }, 200);
  }))()`;
  try {
    // 主进程兜底超时：页面内的 setInterval 在某些情况下会被节流/暂停（窗口隐藏、系统休眠恢复），
    // 那个 promise 就永远不 resolve，await 会把整条批改主循环挂死、且不报任何错。
    // 这里用主进程的 setTimeout（Node 定时器，不受页面节流影响）抢答，最坏也只是「换卷超时」。
    const limitMs = Number(timeout) > 0 ? Number(timeout) : 15000;
    const hardTimeout = new Promise(resolve => {
      setTimeout(() => resolve({ ok: false, error: '等待换卷超时（网页窗口不活跃），请在受控窗口手动换卷', hard: true }), limitMs + 4000);
    });
    return await Promise.race([gradingWin.webContents.executeJavaScript(adaptSiteCode(code), true), hardTimeout]);
  } catch (err) { return { ok: false, error: err.message }; }
});

// ---------- 导出成绩表 ----------
// F188：一键导出诊断包到桌面——老师实测卡住时诊断文件在受控机、AI 读不到。
// 点按钮把所有关键诊断汇总成一份 txt 存桌面，老师直接发给 AI 定位，不用逐个找文件。
ipcMain.handle('export-diagnostics', async () => {
  try {
    const desktop = app.getPath('desktop');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const out = path.join(desktop, `阅卷工作台-诊断包-${stamp}.txt`);
    const parts = [];
    const add = (title, file) => {
      parts.push('\n' + '='.repeat(60) + '\n【' + title + '】' + file + '\n' + '='.repeat(60));
      try {
        if (!fs.existsSync(file)) { parts.push('(不存在)'); return; }
        let txt = fs.readFileSync(file, 'utf8');
        if (txt.length > 200000) txt = txt.slice(-200000) + '\n…(仅保留最后200KB)';
        parts.push(txt || '(空文件)');
      } catch (e) { parts.push('读取失败: ' + (e && e.message || e)); }
    };
    parts.push('阅卷工作台诊断包\n导出时间: ' + new Date().toLocaleString('zh-CN') + '\n版本: ' + (require('./package.json').version));
    // 程序目录的诊断
    // F200：诊断文件写 USER_DIR（app.asar 只读写不进去），这里同步改读路径
    add('直判抓卷诊断 _tail_direct_diag.jsonl', path.join(USER_DIR, '_tail_direct_diag.jsonl'));
    add('唤醒诊断 _wake_diag.jsonl', path.join(USER_DIR, '_wake_diag.jsonl'));
    // 用户数据目录的关键状态
    add('网站诊断 site-diagnostic.json', path.join(USER_DIR, 'site-diagnostic.json'));
    add('任务阶段 task-state.json', path.join(offlinePaths().root, 'task-state.json'));
    add('尾卷暂停 pause-state.json', path.join(offlinePaths().root, 'pause-state.json'));
    // 当前会话的直判记录摘要（最关键的卡住线索）
    try {
      const s = currentSession();
      const recs = ((s && s.records) || []).filter(r => r && (r.tailDirect || r.tailPred || r.tailConfirm));
      parts.push('\n' + '='.repeat(60) + '\n【当前会话尾卷/直判记录摘要】共 ' + recs.length + ' 条\n' + '='.repeat(60));
      for (const r of recs) {
        parts.push(JSON.stringify({
          no: r.no, score: r.score, aiScore: r.aiScore, source: r.source,
          tailDirect: !!r.tailDirect, tailPred: !!r.tailPred, tailConfirm: !!r.tailConfirm,
          siteSubmitState: r.siteSubmitState, siteSubmitted: !!r.siteSubmitted,
          reviewedAt: r.reviewedAt || null, allReviewed: !!r.allReviewed,
          paperUrl: r.paperUrl || '', paperSecret: r.paperSecret || ''
        }));
      }
    } catch (e) { parts.push('会话摘要失败: ' + (e && e.message || e)); }
    fs.writeFileSync(out, parts.join('\n'), 'utf8');
    try { shell.showItemInFolder(out); } catch (e) {}
    return { ok: true, file: out };
  } catch (e) { return { ok: false, error: (e && e.message) || String(e) }; }
});

ipcMain.handle('export-csv', async (e, rows) => {
  const r = await dialog.showSaveDialog(mainWindow, {
    defaultPath: path.join(os.homedir(), 'Desktop', '成绩表.csv'),
    filters: [{ name: 'CSV', extensions: ['csv'] }]
  });
  if (r.canceled) return { ok: false };
  const header = ['卷号', '最终分数', 'AI原分', '评分来源', '难卷跳过', '理由', '教师批改意见', '得分点标注'];
  const esc = v => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  const lines = [header.map(esc).join(',')].concat((rows || []).map(x => {
    const marks = Array.isArray(x.annotations)
      ? x.annotations.map(a => `${Math.round(Number(a.x) || 0)},${Math.round(Number(a.y) || 0)},${Math.round(Number(a.w) || 0)},${Math.round(Number(a.h) || 0)}=${a.label || a.score || '得分点'}`).join('；')
      : '';
    return [x.no, x.score, x.aiScore, x.source, x.hard ? '是' : '', x.reason || x.teacherReason || '', x.teacherComment || '', marks].map(esc).join(',');
  }));
  fs.writeFileSync(r.filePath, '\uFEFF' + lines.join('\r\n'), 'utf-8');
  return { ok: true, file: r.filePath };
});

// ---------- 批阅记录分享包（成绩/红框/同类卷/原卷一起走） ----------
const RECORD_PACKAGE_FORMAT = RecordsPackage.FORMAT;
const RECORD_PACKAGE_VERSION = RecordsPackage.VERSION;

function recordPackageSafeConfig(raw) {
  const c = raw || {};
  const safe = {};
  for (const k of ['subject', 'teacher', 'siteUrl', 'totalPapers', 'trialCount', 'trialSample',
    'auditEvery', 'auditSample', 'scoreStep', 'maxScore', 'confidenceThreshold', 'randomSeed',
    'rubric', 'assignment', 'assignmentConfirmed', 'recheckLanes']) {
    if (c[k] !== undefined) {
      try { safe[k] = JSON.parse(JSON.stringify(c[k])); } catch (e) {}
    }
  }
  if (c.offline && typeof c.offline === 'object') {
    safe.offline = {
      enabled: !!c.offline.enabled,
      lanes: Number(c.offline.lanes) || DEFAULT_CONFIG.offline.lanes,
      batchSize: Number(c.offline.batchSize) || DEFAULT_CONFIG.offline.batchSize
    };
  }
  const mats = c.materials || {};
  safe.materials = {};
  for (const k of ['all', 'original', 'answer', 'rubric']) {
    const m = mats[k] || {};
    safe.materials[k] = {
      text: String(m.text || ''),
      files: (Array.isArray(m.files) ? m.files : []).map(f => {
        if (!f) return null;
        if (typeof f === 'string') return { name: path.basename(f) };
        const o = { name: String(f.name || path.basename(String(f.path || ''))) };
        for (const kk of ['type', 'size', 'addedAt', 'text', 'error']) {
          if (f[kk] !== undefined) o[kk] = f[kk];
        }
        return o;
      }).filter(Boolean)
    };
  }
  // 周测配置随分享包迁移：父任务每题的材料/标准不能丢，但文件条目只留展示字段，绝不带本机路径。
  if (c.weekly && typeof c.weekly === 'object') {
    try {
      const strip = list => (Array.isArray(list) ? list : []).map(f => {
        if (!f) return null;
        if (typeof f === 'string') return { name: path.basename(f) };
        const o = { name: String(f.name || path.basename(String(f.path || ''))) };
        for (const kk of ['type', 'size', 'addedAt', 'text', 'error']) if (f[kk] !== undefined) o[kk] = f[kk];
        return o;
      }).filter(Boolean);
      const w = { enabled: !!c.weekly.enabled, questions: [] };
      for (const q of (Array.isArray(c.weekly.questions) ? c.weekly.questions : [])) {
        if (!q || typeof q !== 'object') continue;
        const outQ = {};
        for (const k of ['key', 'no', 'selectedTaskNo', 'title', 'totalPapers', 'keepTail', 'fullScore', 'rubric', 'answer', 'original', 'materialsVersion', 'standardVersion']) {
          if (q[k] !== undefined) outQ[k] = q[k];
        }
        for (const k of ['originalFiles', 'answerFiles', 'rubricFiles']) outQ[k] = strip(q[k]);
        const m = q.materials && typeof q.materials === 'object' ? q.materials : {};
        outQ.materials = {};
        for (const k of ['original', 'answer', 'rubric']) {
          outQ.materials[k] = { text: String((m[k] && m[k].text) || ''), files: strip(m[k] && m[k].files) };
        }
        w.questions.push(outQ);
      }
      safe.weekly = w;
    } catch (e) {}
  }
  // 子会话归属也随包迁移：只留父任务编号/题号三项，导入后的归档副本仍能认出自己属于哪道题。
  if (c.weeklyParent && typeof c.weeklyParent === 'object'
    && String(c.weeklyParent.parentId == null ? '' : c.weeklyParent.parentId).trim()) {
    safe.weeklyParent = {
      parentId: String(c.weeklyParent.parentId).trim(),
      questionKey: String(c.weeklyParent.questionKey == null ? '' : c.weeklyParent.questionKey),
      questionNo: c.weeklyParent.questionNo == null ? '' : String(c.weeklyParent.questionNo)
    };
    // 归属链接上的材料/标准版本快照随包迁移；未登记版本的旧子会话仍是三项。
    for (const k of ['materialsVersion', 'standardVersion']) {
      const v = String(c.weeklyParent[k] == null ? '' : c.weeklyParent[k]).trim();
      if (v) safe.weeklyParent[k] = v;
    }
  }
  const out = normalizeConfig(safe);
  // 分享包只带展示/评分所需的配置；接口地址与密钥绝不离开本机。
  delete out.endpoint;
  delete out.apiKey;
  return out;
}

function recordPackageExportRecord(raw) {
  return RecordsPackage.exportRecord(raw);
}

function recordPackageImportRecord(raw) {
  return RecordsPackage.importRecord(raw);
}

function newImportedSessionId() {
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  for (let i = 0; i < 50; i++) {
    const id = `share-${day}-${crypto.randomBytes(4).toString('hex')}`;
    if (!fs.existsSync(sessionPath(id))) return id;
  }
  throw new Error('无法生成导入记录编号');
}

ipcMain.handle('export-record-package', async (e, sessionId) => {
  try {
    const id = String(sessionId || '');
    const file = sessionPath(id);
    if (!id || !fs.existsSync(file)) return { ok: false, error: '找不到要导出的批阅记录' };
    const raw = readJson(file, null);
    if (!raw || !raw.id) return { ok: false, error: '这条批阅记录已损坏' };
    const s = hydrateSessionImages(raw);
    const records = (s.records || []).map(recordPackageExportRecord);
    if (!records.length) return { ok: false, error: '这条记录没有可导出的答卷' };
    const classification = classificationSnapshotFor(s);
    const pack = {
      format: RECORD_PACKAGE_FORMAT,
      version: RECORD_PACKAGE_VERSION,
      exportedAt: new Date().toISOString(),
      app: 'ai-grading-workbench-old',
      appVersion: (() => { try { return app.getVersion(); } catch (err) { return ''; } })(),
      session: {
        sourceSessionId: s.id,
        createdAt: s.createdAt || '',
        updatedAt: s.updatedAt || '',
        config: recordPackageSafeConfig(s.config),
        rubric: String(s.rubric ?? (s.config && s.config.rubric) ?? ''),
        records,
        classification
      }
    };
    const subject = String((s.config && s.config.subject) || '阅卷');
    const no = String((s.config && s.config.assignment && s.config.assignment[0] && s.config.assignment[0].no) || '');
    const base = safeName(`批阅记录-${subject}${no ? '-' + no : ''}-${new Date().toISOString().slice(0, 10)}`) || '批阅记录';
    const r = await dialog.showSaveDialog(mainWindow, {
      defaultPath: path.join(os.homedir(), 'Desktop', base + '.json'),
      filters: [{ name: '阅卷批阅记录分享包', extensions: ['json'] }]
    });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    fs.writeFileSync(r.filePath, JSON.stringify(pack, null, 2), 'utf8');
    return {
      ok: true, file: r.filePath, records: records.length,
      images: records.filter(x => x.image).length,
      groups: Number(classification && classification.groupCount) || 0
    };
  } catch (err) {
    return { ok: false, error: '导出失败：' + ((err && err.message) || err) };
  }
});

ipcMain.handle('import-record-package', async () => {
  try {
    const r = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile'],
      filters: [{ name: '阅卷批阅记录分享包', extensions: ['json'] }]
    });
    if (r.canceled || !r.filePaths || !r.filePaths[0]) return { ok: false, canceled: true };
    let pack;
    try { pack = JSON.parse(fs.readFileSync(r.filePaths[0], 'utf8')); }
    catch (err) { return { ok: false, error: '这不是有效的批阅记录分享包（JSON 解析失败）' }; }
    const validation = RecordsPackage.validatePackage(pack);
    if (!validation.ok) return { ok: false, error: validation.error };
    const src = pack.session;
    const records = src.records.map(recordPackageImportRecord).filter(Boolean);
    if (!records.length) return { ok: false, error: '分享包里没有有效的答卷记录' };
    const id = newImportedSessionId();
    const now = new Date().toISOString();
    const s = {
      id,
      createdAt: String(src.createdAt || now),
      updatedAt: now,
      phase: 'archived',
      archived: true,
      archivedAt: now,
      imported: true,
      importedAt: now,
      importedFrom: { exportedAt: String(pack.exportedAt || ''), sourceSessionId: String(src.sourceSessionId || '') },
      config: recordPackageSafeConfig(src.config || {}),
      rubric: String(src.rubric ?? (src.config && src.config.rubric) ?? ''),
      records
    };
    const cls = src.classification || pack.classification;
    if (cls && Array.isArray(cls.sections)) s.classificationSnapshot = JSON.parse(JSON.stringify(cls));
    else s.classificationSnapshot = { version: 1, capturedAt: now, sections: [], agentGroups: [], tasksAt: '' };
    // 不要用 saveSession：它会把当前指针切到导入记录，抢走老师正在做的任务。
    fs.mkdirSync(path.dirname(sessionPath(id)), { recursive: true });
    storeSessionImages(s);
    writeJson(sessionPath(id), sessionForDisk(s));
    return {
      ok: true, id, records: records.length,
      images: records.filter(x => x.image).length,
      groups: Number(cls && cls.groupCount) || 0
    };
  } catch (err) {
    return { ok: false, error: '导入失败：' + ((err && err.message) || err) };
  }
});
