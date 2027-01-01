const $ = id => document.getElementById(id);

// 0 分占位不是真分，界面一律显示反斜杠，别让老师误以为这份真的判了 0 分。
const PLACEHOLDER_MARK = '\\';
function isPlaceholderScore(r) {
  if (!r) return false;
  if (r.offlinePlaceholder === true) return true;
  if (!r.offlineState || r.offlineState === 'rescored') return false;
  return r.score == null || Number(r.score) === 0;
}

let cfg = {};
// F262（老师 23:31「已批改和网页不符」）：新建/切换任务后，第一次读到网站已阅量必须强制接受
// （换题了数字会变小，如24题826→25题3），否则被 F195 暴跌保护挡住、一直显示旧的826。
// 之后恢复正常暴跌保护（防网站偶发读错导致进度暴跌）。
let allowNextSiteRead = false;
// F259：从网站任务列表读到的所有题目 + 老师选中的那道（选中后才用它的信息建任务）
let siteTasks = [];
let selectedTaskIdx = -1;
// F259：点开始阅卷统一带老师在第三步选中的题号（cfg.selectedTaskNo），按题号进对应题。
// 没选（老任务/单题）就不传，退回点第一个，保证兼容。
function siteClickTaskForCurrent() {
  // 以当前会话自己的题号为准；全局 cfg 在切历史任务时可能还是上一条会话的题号。
  const no = String((currentSession && currentSession.config && currentSession.config.selectedTaskNo)
    || (cfg && cfg.selectedTaskNo) || '');
  return window.api.siteClickTask(no);
}
// 新站点由 src/site-adapters 按地址提供自己的只读/操作脚本；旧站点仍走内联代码。
function currentSiteAdapter() {
  try {
    const root = window.SiteAdapters;
    return root && cfg && cfg.siteUrl ? root.forUrl(cfg.siteUrl) : null;
  } catch (e) { return null; }
}
// F255（老师 2026-12-09 22:46 截图「本次记录0却显示已批改826」）：
// 新建任务向导期间，真站任务页显示的已阅量是上一任务/账号累计量，不是新任务进度——
// 绝不采纳它当 siteReadCount，否则新任务一开始就显示已批改826/826。
let newTaskWizard = false;
let appIsTest = false; // 只有测试版才钉份数；老师版份数跟网站走
let wbModels = [];
let currentSession = null;
let currentView = null;
let running = false;
const COLLECT_ACTION_KINDS = ['collected', 'collect-feeding', 'collect-running', 'collect-ready'];
const WEEKLY_ACTION_KINDS = ['weekly-loading', 'weekly-error', 'weekly-collecting', 'weekly-dispatch',
 'weekly-takeover', 'weekly-writing', 'weekly-writeback', 'weekly-reconcile', 'weekly-hard', 'weekly-review',
 'weekly-tail', 'weekly-done'];
// 周测统一核对页：worker 会话仍是各题的 owner；这里只给当前父页面一份带归属的只读快照。
// 核对/改分后写回子会话磁盘，但不切主进程 current session，老师始终留在同一张跨题清单。
let weeklyReviewUi = null;
let weeklyReviewLoading = false;
let collectActionBusy = false;
// 阶段主控：所有会动站点/会话状态的后台模块统一登记，由一个 tick 按当前阶段放行。
// 解决历史问题：多个独立 setInterval 各自判断条件，在尾卷/回评/收集交界处同时抢同一张阅卷页。
const __stageJobs = [];
let __stageDispatchBusy = false;
function registerStageJob(job) {
  __stageJobs.push({ busy: false, nextAt: 0, ...job });
}
function pipelineStageName() {
  const v = currentView || {};
  if (!currentSession || !v || v.archived || v.phase === 'done') return 'idle';
  // 选择层还没确认（继续上次 / 新建）时，不启动任何后台写站点的模块。
  try { if ($('startPicker') && !$('startPicker').hidden) return 'waiting-user'; } catch (e) {}
  if (TailLease.fetching || TailLease.loop || TailLease.watching || TailLease.recovering
      || (TailLease.review && Number(v.todo || 0) > 0)) return 'tail';
  if (window.__secondComplete || v.secondRecheck || Number(v.recheckTodo || 0) > 0 || recheckWatchTimer) return 'recheck';
  if (running) return (collectFirstOn() && !collectReady()) ? 'collect' : 'grade';
  // 过卷已经收齐、老师还没点「收集完成·分8路判分」：停在待命，不让任何后台模块自动写站点。
  if (collectFirstOn() && v.offlinePassedOnly) return 'awaiting-dispatch';
  if (collectFirstOn() && !collectReady()) return 'collect';
  if (offlineOn() && v.offline && Number(v.offline.graded || 0) > 0) return 'grade';
  if (Number(v.pendingJudgement || 0) > 0 || Number(v.hardTodo || 0) > 0) return 'judge';
  if (Number(v.todo || 0) > 0) return 'tail';
  return 'other';
}
async function stageDispatcherTick() {
  if (__stageDispatchBusy) return;
  __stageDispatchBusy = true;
  try {
    const now = Date.now();
    for (const job of __stageJobs) {
      if (job.busy || now < job.nextAt) continue;
      let on = false;
      try { on = !!job.when(); } catch (e) { on = false; }
      if (!on) continue;
      job.busy = true;
      job.nextAt = now + Math.max(250, Number(job.intervalMs) || 5000);
      try { await job.run(); } catch (e) {}
      finally { job.busy = false; }
      // 一轮只跑一个会动站点的模块，避免同 tick 内多个模块并发抢页面。
      break;
    }
  } finally { __stageDispatchBusy = false; }
}
// 只影响主按钮文案（等待 WorkBuddy 开始），不参与任何闸门判断
let collectStartFlagOn = false;
// 8路判分长时间没有回评速度增长 → 标「中断」，主按钮点一下继续
let collectInterrupted = false;
let collectLastSpeedDone = -1;
let collectNoSpeedSince = 0;
const COLLECT_STALL_MS = 2 * 60 * 1000;
// F132 API 判分模块（v408 集成，老师 2026-12-07 23:40 定「两个独立按钮」）：
// apiAutoMode 只用来启用内置判分 worker 和暂停/结束按钮，不短路任何引擎/闸门判断。
// 第一评选哪个引擎，复核就沿用它：独立引擎走内置 worker；wbproxy 才走 WorkBuddy。
// workbuddy 模式复用已配置的模型参数，因此仍由内置 worker 调用，不等同于外部子代理。
let apiAutoMode = false;
let apiAutoPaused = false;
let apiAutoStop = false;
// F135：DeepSeek 预设（2026-12-07 查官方文档）——唯一支持原卷图片的模型是 deepseek-flash；
// 老 deepseek-chat 已停用、deepseek-v4-pro 不支持图片，都不能用于阅卷判分。
const DEEPSEEK_ENDPOINT = 'https://api.deepseek.com/chat/completions';
const DEEPSEEK_MODEL = 'deepseek-flash';
const isKeyedMode = (m) => m === 'own' || m === 'deepseek';   // 两种都要填密钥的模式
const apiModeNow = () => !!(cfg && cfg.aiMode && cfg.aiMode !== 'wbproxy');
// 同步回评进行中：同一批不能在走的时候被再点一次，否则同一份会被反复改到网站
let syncing = false;
let toastTimer = null;
let wizardStep = 1;
let wsStep = 1;
let viewedItems = new Set();
let viewedGateKey = '';

// 闸门只有一种会拦批改：难卷（AI 判不了、还得老师定分）。
// 抽检（试阅抽 / 每 200 份抽 / 手动抽）一律是「攒着」的待核对池，不打断批改——2026-11-29 老师定的口径 A。
function gateBlocking() {
  return !!(currentView && currentView.gate && currentView.gate.blocking !== false);
}
// 待核对池里还没看的份数（只提示，不拦）
function pendingAudit() {
  return Number((currentView && currentView.pendingAudit) || 0);
}

// WorkBuddy 评分会话没打开时绝不能自动开批改循环。
// 以前「继续上次任务 → 接管网站 → startGrading()」会直接过卷，网站收到一堆 0 分占位，
// 可是 WorkBuddy 那边根本没有评分会话，真分永远不会回来。评分代理每轮写 hello.json，
// 90 秒内有心跳才算会话就绪；没有就只进工作台，等老师打开会话后再点主按钮。
// 离线 8 路也一样：老师要的是「点继续批改 → 新建会话 → 会话内派生 8 个子代理」，
// 那个新会话的总控会写 wbproxy/hello.json。子代理只刷 pK/heartbeat.json，不能拿通道心跳
// 冒充会话心跳，否则旧会话死了还会自动过卷。
async function gradeAgentStatus(mode) {
  const m = mode || (cfg && cfg.aiMode) || 'wbproxy';
  if (m !== 'wbproxy') return { ready: true, skipped: true };
  try {
    const r = window.api && window.api.gradeAgentState ? await window.api.gradeAgentState() : null;
    // F115：软件判活（noAgents=有路但全停）是权威——就算 hello.json 被 daemon 兜底刷成新鲜，
    // 只要 8 路子代理全停就算会话不可用，主按钮要变"复制指令（唤醒新会话）"让老师重开会话。
    if (r && r.noAgents) return { ready: false, info: r, reason: '所有子代理已停（没有在干活的 agent）' };
    if (r && r.alive) return { ready: true, info: r };
    const age = r && r.ageSec != null ? `${r.ageSec} 秒前` : (r && r.exists ? '时间无效' : '未写入');
    return { ready: false, info: r, reason: `WorkBuddy 评分会话心跳${age}` };
  } catch (e) {
    return { ready: false, reason: '读不到 WorkBuddy 评分会话心跳' };
  }
}

// 500 份演练踩到的死局：评分会话在 01:41 停了心跳，8 路子代理也陆续退出，
// 16 份 sent 顶满缓冲，主按钮还写着「继续批改」，老师点下去每轮都被弹回。
// 这里缓存主按钮专用的判断：评分会话心跳断 >2 分钟 + 在判缓冲顶满，就把主按钮改成「重开 WorkBuddy」。
let lastAgentHealthAt = 0;
let gradeSessionDown = null;
async function checkGradeSessionDown(force) {
  const now = Date.now();
  if (!force && now - lastAgentHealthAt < 5000) return gradeSessionDown;
  lastAgentHealthAt = now;
  const v = currentView || {};
  const off = v.offline || {};
  // F102（2026-12-07 20:00）：尾卷暂停期这一轮会话已收工，老师要主按钮先变"唤醒"（重开WB）、
  // 唤醒后新会话把新判例同类卷改好+预判尾卷，主按钮才变"核对"。所以尾卷期即使 running=true
  // 也不能跳过会话心跳检查（原来这里 running 直接 return → 跳过核对页，会话死了没人叫醒）。
  const inTailPause = atTailPause();
  if (!offlineOn() || v.archived || v.phase === 'done' || (running && !inTailPause)) { gradeSessionDown = null; return null; }
  const inflight = Number(off.sent || 0) + Number(off.graded || 0);
  const lanes = Math.max(8, Number(off.lanes) || offlineLanesN());
  // 在判池 = 路数 × 4（8 路 = 32）。老师 02:04 的空转判据是「在判池恒 32、判完 ≤5 秒补一份」，
  // 旧值 ×2 只有 16，8 路一平均每路才 2 份，补货一断就等下一轮 poll。
  const bufferTarget = Math.max(4, lanes * 4);
  // 老师 2026-12-02 12:23：缓冲没顶满也要查会话——只要有复核/待判待办，就靠 WB 会话干，
  // 会话断了那些活做不了。旧逻辑 inflight<bufferTarget 直接 return，导致"会话断了却被
  // 复核待办挡着、主按钮只复制复核指令却没会话可粘"的死锁。
  const hasPendingWork = Number(v.recheckTodo || 0) > 0
    || Number(v.pendingJudgeBlocking || 0) > 0
    || Number(v.feedbackPending || 0) > 0
    // F112（2026-12-07 20:56）：中断态判据补充——有在判未回写的卷（off.sent）也必须
    // 有 WB 会话（子代理判卷、老师定分都靠会话）。原判据只算复核/待判待办，缓冲空时直接判"不需要会话"
    // → 主按钮显示"抽检25份"而不是唤醒，老师点进去却没会话可用。
    // 注意：不能把"抽检待核对"算进来——抽检池一直攒着，会让正常批改期也一直显示唤醒。
    || Number(off.sent || 0) > 0;
  if (!inTailPause && inflight < bufferTarget && !hasPendingWork) { gradeSessionDown = null; return null; }
  const st = await gradeAgentStatus();
  const rawAge = st.info && st.info.ageSec;
  const age = rawAge == null || rawAge === '' ? NaN : Number(rawAge);
  if (st.ready) { gradeSessionDown = null; return null; }
  // 点过恢复按钮后旧 hello.json 会被清掉：此时不是「没卡住」，而是「等老师在新会话回复开始」。
  // 缓冲仍顶满时按钮必须继续停在掉线/等待开始状态，不能回退成「继续批改」让老师空点。
  if (!Number.isFinite(age)) {
    gradeSessionDown = { ageSec: null, inflight, bufferTarget, waitingStart: true };
    return gradeSessionDown;
  }
  if (age < 120) { gradeSessionDown = null; return null; }
  gradeSessionDown = { ageSec: Math.round(age), inflight, bufferTarget };
  return gradeSessionDown;
}

// 同类卷分类子代理发现「同一写法同一得分点却不同分」时，会看图复核并写 recheck.jsonl。
// 这里把结论按普通复核的同一套规则落库：changed 只标待同步，绝不直接回评网站。
let lastClassifyRecheckAt = 0;
async function pollClassifyRecheck(force) {
  if (!offlineOn() || !window.api.classifyRecheckPoll) return;
  const v = currentView || {};
  if (v.archived || v.phase === 'done') return;
  const now = Date.now();
  if (!force && now - lastClassifyRecheckAt < 5000) return;
  lastClassifyRecheckAt = now;
  let r;
  try { r = await window.api.classifyRecheckPoll(); } catch (e) { return; }
  if (!r || !r.ok || !Array.isArray(r.rows) || !r.rows.length) return;
  let applied = 0, undecided = 0;
  for (const row of r.rows) {
    for (const it of (Array.isArray(row.items) ? row.items : [])) {
      const no = String((it && it.no) || '');
      const state = String((it && it.state) || '');
      if (!no || !['same', 'changed', 'undecided'].includes(state)) continue;
      try {
        const a = await window.api.sessionRecheckApply({
          no, state, score: it.score, point: it.point && typeof it.point === 'object' ? it.point : null,
          why: String(it.why || row.why || '同类卷矛盾复核'),
          doubt: String(it.doubt || ''),
          force: false,
          // 走主回评队列批量写回，不开单独同步窗口，避免拖慢 1000 份演练
          classifyRecheck: true
        });
        if (a && a.ok) { applied++; if (state === 'undecided') undecided++; }
      } catch (e) {}
    }
    try { await window.api.classifyRecheckDone({ key: row.key }); } catch (e) {}
  }
  if (applied) {
    await refreshSession();
    toast(`同类卷子代理发现同写法不同分，已复核 ${applied} 份${undecided ? `（${undecided} 份交你定分）` : ''}；改分的还要点同步回评`, true);
  }
}

// 老师点主按钮时允许等一会儿：软件先复制代理指令并拉起 WorkBuddy，
// 老师回「开始」后心跳会落盘，这里接住后自动开跑；超时就停在工作台，不投 task.json。
async function waitForGradeAgent(mode, maxMs = 120000) {
  const first = await gradeAgentStatus(mode);
  if (first.ready) return first;
  const until = Date.now() + maxMs;
  while (Date.now() < until) {
    await sleep(1000);
    const st = await gradeAgentStatus(mode);
    if (st.ready) return st;
  }
  return { ready: false, reason: `等了 ${Math.round(maxMs / 1000)} 秒还是没有有效心跳` };
}

const MATERIAL_LABELS = { all: '本次材料', original: '原题', answer: '参考答案', rubric: '评分标准' };
const WS_STEP_LABELS = ['', '登录账号', '确认信息', '上传材料', '开始阅卷'];

// 正式版把自己的四步/工作台进度写到本机；测试版只读镜像，不回写正式数据
async function reportLiveProgress(patch = {}) {
  if (!window.api || !window.api.reportLiveProgress) return;
  const dash = $('view-dashboard');
  const inDashboard = !!(dash && dash.classList.contains('active'));
  try {
    await window.api.reportLiveProgress({
      // 工作台不是「第 1 步登录账号」；给外部观察者明确标成工作台/批改阶段
      step: inDashboard ? 4 : wsStep,
      stepLabel: inDashboard ? ((currentView && currentView.canonical && currentView.canonical.statusLabel) || (currentView && currentView.phaseLabel) || '阅卷工作台') : (WS_STEP_LABELS[wsStep] || ''),
      view: inDashboard ? 'dashboard' : 'workspace',
      subject: String(cfg.subject || ($('wsSubject') && $('wsSubject').value) || '').trim(),
      total: Number(($('wsTotal') && $('wsTotal').value) || cfg.totalPapers || 0),
      done: Number((currentView && currentView.canonical && currentView.canonical.finalDone) || 0),
      todo: Number((currentView && currentView.canonical && currentView.canonical.todo) || 0),
      pending: Number((currentView && currentView.pending) || 0),
      hard: hardTodoOf(currentView),
      phase: String((currentView && currentView.canonical && currentView.canonical.statusLabel) || (currentView && currentView.phaseLabel) || ''),
      // 关键：告诉主进程「现在是真在批改」还是「只是界面在刷新」。
      // 不带这个字段，主进程会把任意一次渲染当成在批改，disk 上残留的旧 task.json 就会被误报成「卡住」。
      running: !!running,
      rechecking: !!recheckRunning,
      ...patch
    });
  } catch (e) {}
}

// 测试版顶部条：只读显示正式版实时进度；正式版调用后直接隐藏
async function refreshLiveSync() {
  const bar = $('liveSyncBar');
  if (!bar || !window.api || !window.api.getLiveProgress) return false;
  let r;
  try { r = await window.api.getLiveProgress(); } catch (e) { return false; }
  if (!r || !r.isTest) { bar.hidden = true; return false; }
  bar.hidden = false;
  if (!r.ok || !r.progress) {
    $('liveSyncText').textContent = '正式版暂未运行或尚未上报进度';
    $('liveSyncTime').textContent = '';
    bar.classList.remove('stale');
    return true;
  }
  const p = r.progress;
  const step = Number(p.step) || 1;
  const where = p.view === 'dashboard'
    ? (p.phase || '阅卷工作台')
    : `四步流程 · 第 ${step} 步 ${p.stepLabel || WS_STEP_LABELS[step] || ''}`;
  const total = Number(p.total) || 0;
  $('liveSyncText').textContent = `${where} · ${p.subject || '未分科'} · ${total ? `共 ${total} 份` : '份数待识别'} · 已批 ${Number(p.done) || 0}/${total} · 待批改 ${Number(p.todo) || 0} · 抽检 ${Number(p.pending) || 0} · 难卷 ${Number(p.hard) || 0}`;
  const ts = Date.parse(p.updatedAt || '');
  const age = Number.isFinite(ts) ? Math.max(0, Math.round((Date.now() - ts) / 1000)) : null;
  $('liveSyncTime').textContent = age == null ? '' : (age < 5 ? '刚刚' : `${age} 秒前`);
  bar.classList.toggle('stale', age != null && age > 60);
  return true;
}

let lastBadToast = { msg: '', at: 0 };
function toast(msg, bad = false) {
  if (bad) lastBadToast = { msg: String(msg || ''), at: Date.now() };
  const el = $('toast');
  el.textContent = String(msg || '');
  el.style.background = bad ? '#a32d2d' : '#1f2329';
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3600);
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
// 给任意 await 加硬超时。为什么必须有：这个软件大量依赖「网页里的 promise」和「主进程 executeJavaScript」，
// 只要其中一处不 resolve（窗口被隐藏导致页面定时器停走、网站某个回调没触发、窗口被外部关掉），
// 主循环就会**静默挂死**——界面还显示「正在批改」，实际一份都不动，还不报任何错。
// 实测（2026-11-29 真卷 50 份）：site-wait-next 挂过一次、回评定位挂过一次，两次都得人工重启。
// 统一用它兜底：超时至少能变成一条能看见的错误，主循环能继续往下走。
function withTimeout(promise, ms, tag) {
  let timer = null;
  const guard = new Promise(resolve => {
    timer = setTimeout(() => resolve({ __timeout: true, tag: tag || '' }), Math.max(1000, Number(ms) || 60000));
  });
  return Promise.race([promise, guard]).then(
    v => { if (timer) clearTimeout(timer); return v; },
    e => { if (timer) clearTimeout(timer); throw e; }
  );
}
function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

// 启动选择层/核对页都显示真实任务信息，不再显示内部 session id
function sessionTaskLabel(s) {
  const c = (s && s.config) || cfg || {};
  const subject = String(c.subject || '').trim();
  const teacher = String(c.teacher || '').trim();
  const titles = (Array.isArray(c.assignment) ? c.assignment : [])
    .map(a => String((a && a.title) || '').trim()).filter(Boolean);
  // 周测父任务优先：它可能还残留旧单题的 assignment，但实际是 N 道题并行各自过卷/判分。
  const weeklyOn = c.weekly && c.weekly.enabled === true && Array.isArray(c.weekly.questions) && c.weekly.questions.length > 0;
  const task = weeklyOn ? `周测（${c.weekly.questions.length} 题）` : (titles.length ? titles.join('、') + '改卷任务' : '本次改卷任务');
  return [subject, task, teacher].filter(Boolean).join(' · ');
}

// 主进程 canonical 是显示口径唯一来源；保留一份只读兜底，避免热更新时旧快照短暂缺字段。
function canonicalView(v) {
  const o = v || currentView || {};
  if (o.canonical) return o.canonical;
  const total = Number(o.total) || 0;
  const off = o.offline || {};
  const offlineAny = !!off.enabled;
  const queued = offlineAny ? Number(off.wait || 0) + Number(off.sent || 0) : 0;
  const awaitingRescore = offlineAny ? Number(off.graded || 0) : 0;
  const localFinalDone = offlineAny ? Number(o.localDone) || 0 : Number(o.done) || 0;
  // 老师要看的是全部“还没定夺”的待办：既是真难卷，也包括复核判不了、但已有分的卷。
  // 未出分的难卷才占用 todo/tailPending 的分桶，两者不能混为同一个数。
  const awaitingTeacher = o.pendingJudgement != null ? num(o.pendingJudgement) : hardTodoOf(o);
  const unscoredTeacher = hardTodoOf(o);
  const localTodo = Math.max(0, total - localFinalDone);
  const localTailPending = offlineAny ? Math.max(0, localTodo - queued - awaitingRescore - unscoredTeacher) : 0;
  const externalRead = Math.max(0, Number((cfg && cfg.siteExternalRead) || 0));
  const pendingLocal = queued + awaitingRescore + unscoredTeacher;
  // 旧主进程快照没有已对账的 canonical 时，用同一纯记账函数兜底；不能在这里把外部已核实记录漏掉。
  const ledger = window.GradingProgress && window.GradingProgress.reconcile
    ? window.GradingProgress.reconcile({
      enabled: offlineAny, archived: !!o.archived, total, localFinalDone,
      localAccounted: Math.max(Number(o.passed) || 0, localFinalDone + pendingLocal),
      siteDone: Number(o.siteDone) || 0, externalRead, keepTail: offlineKeepTail(),
      tailPending: localTailPending, pendingLocal
    }) : null;
  const finalDone = ledger ? ledger.effectiveFinalDone : localFinalDone;
  const todo = ledger ? ledger.effectiveTodo : localTodo;
  const tailPending = ledger ? ledger.effectiveTailPending : localTailPending;
  const out = {
    total, passed: Number(o.passed) || 0,
    judged: offlineAny ? Math.max(0, Number(off.total || 0) - queued) : Number(o.done) || 0,
    localFinalDone, finalDone, todo, queued, awaitingRescore, awaitingTeacher, unscoredTeacher,
    tailPending,
    hardTodo: awaitingTeacher,
    collecting: !!(offlineAny && currentSession && currentSession.offlinePhase === 'collect'),
    collectTarget: Math.max(0, total - offlineKeepTail() - Math.max(0, Number((cfg && cfg.siteExternalRead) || 0))),
    classifyCovered: Number(o.classifyCovered) || 0, classifyTotal: Number(o.classifyTotal) || 0,
    speedDone: Number(o.speedDone != null ? o.speedDone : (offlineAny ? Number(o.localDone) || 0 : finalDone)),
    progress: total > 0 ? Math.min(1, finalDone / total) : 0,
    progressReconcile: ledger,
    statusLabel: o.statusLabel || o.phaseLabel || ''
  };
}

// 两本账：本机确认回写的分数，不等于网站上的阅卷记录数。只有主进程能判断“多出来的记录”是否有本地归属；
// 实时快照缺字段（旧主进程/热更新窗口）时用同一纯函数兜底，不在渲染层另编一套分母。
function progressReconcileOf(v) {
  const o = v || currentView || {};
  const c = canonicalView(o);
  if (!c || !c.total) return null;
  if (c.progressReconcile) return c.progressReconcile;
  if (!window.GradingProgress || !window.GradingProgress.reconcile) return null;
  const off = o.offline || {};
  return window.GradingProgress.reconcile({
    enabled: !!off.enabled,
    archived: !!o.archived,
    total: c.total,
    localFinalDone: Number(c.localFinalDone != null ? c.localFinalDone : c.finalDone) || 0,
    localAccounted: Math.max(Number(c.passed) || 0, (Number(c.localFinalDone != null ? c.localFinalDone : c.finalDone) || 0)
      + (Number(c.queued) || 0) + (Number(c.awaitingRescore) || 0) + (Number(c.unscoredTeacher) || 0)),
    siteDone: Number(o.siteDone) || 0,
    externalRead: Math.max(0, Number((cfg && cfg.siteExternalRead) || 0)),
    keepTail: offlineKeepTail(),
    tailPending: Number(c.localFinalDone != null
      ? Math.max(0, total - (Number(c.localFinalDone) || 0)
        - (Number(c.queued) || 0) - (Number(c.awaitingRescore) || 0) - (Number(c.unscoredTeacher) || 0))
      : c.tailPending) || 0,
    pendingLocal: (Number(c.queued) || 0) + (Number(c.awaitingRescore) || 0) + (Number(c.unscoredTeacher) || 0)
  });
}

function ledgerIssueOf(v) {
  const r = progressReconcileOf(v);
  return r && r.anomalous && !(v && v.archived) ? r : null;
}

function writebackQuarantineOf(v) {
  const c = canonicalView(v);
  // 旧版二次重开界面失败形成的误锁可由主进程只读复核后清除：
  // 让它进入正常回写队列去触发复核；复核不通过会重新返回 quarantined，由下面原有逻辑立刻停下。
  // 其他隔离原因仍在这里先挡住，未知冲突绝不自动重试。
  const active = c && Array.isArray(c.writebackQuarantine)
    ? c.writebackQuarantine.filter(q => !(q && q.code === 'review-reread-failed')) : [];
  return active.length ? active : null;
}

function renderLedgerBanner(v) {
  const el = $('ledgerBanner');
  if (!el) return null;
  const quarantined = writebackQuarantineOf(v);
  if (quarantined) {
    el.hidden = false;
    el.className = 'gate-banner ledger-banner bad';
    if ($('ledgerTitle')) $('ledgerTitle').textContent = `自动回写已锁定：${quarantined.length} 份需要核对网站成绩`;
    if ($('ledgerDesc')) {
      const q = quarantined[0];
      $('ledgerDesc').textContent = `提交后的全表核验未通过，软件已停止自动回写和重试，未把本次操作记为成功。${String(q.error || q.code || '请核对网站记录')}。请先在智学网核对相关学生成绩；不要解除锁定后直接重试。`;
    }
    return null; // 不把隔离当成普通台账差异：优先显示并等待人工核对。
  }
  if (el.classList) el.classList.remove('bad');
  const r = ledgerIssueOf(v);
  el.hidden = !r;
  if (r) {
    if ($('ledgerTitle')) $('ledgerTitle').textContent = `先核对：网站记录比本机多 ${r.unattributedSite} 条`;
    if ($('ledgerDesc')) $('ledgerDesc').textContent = r.message;
  }
  return r;
}

function sessionCountText(v) {
  const view = v || currentView || {};
  const c = canonicalView(view);
  if (!c.total) return '';
  if (c.collecting) return `原卷已收 ${c.passed}/${c.total}`;
  if (writebackQuarantineOf(view)) return '自动回写已锁定 · 请先核对网站相关学生成绩';
  const r = ledgerIssueOf(view);
  if (r) return `本机已核对 ${r.localFinalDone}/${r.total} · 网站已阅 ${r.siteDone}/${r.total} · 多出 ${r.unattributedSite} 条待核对`;
  return `已批改 ${c.finalDone}/${c.total} · 待批改 ${c.todo}`;
}

function switchView(name) {
  if (name === 'workspace') { syncWizardToWorkspace(); renderAuditLevel(); }
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  $('view-' + name).classList.add('active');
  document.querySelectorAll('.nav-item').forEach(b => b.classList.toggle('active', b.dataset.view === name));
}

// 开始改卷四步：一次只显示一步，完成一步自动切到下一步
function showWorkspaceStep(n) {
  wsStep = Math.max(1, Math.min(4, Number(n) || 1));
  for (let i = 1; i <= 4; i++) {
    const card = $('wsCard' + i);
    if (card) card.hidden = i !== wsStep;
  }
  if ($('wsStepNo')) $('wsStepNo').textContent = wsStep;
  // 第 1 步整屏不滚动；第 2~4 步内容多，允许在 .main 内滚动，别把顶部/底部裁掉。
  const wsView = $('view-workspace');
  if (wsView) { wsView.classList.remove('ws-step-1', 'ws-step-2', 'ws-step-3', 'ws-step-4'); wsView.classList.add('ws-step-' + wsStep); }
  document.querySelectorAll('#wsStepper .ws-step').forEach(s => {
    const n = Number(s.dataset.step);
    s.classList.toggle('active', n === wsStep);
    s.classList.toggle('done', n < wsStep);
  });
  window.scrollTo(0, 0);
  reportLiveProgress();
  if (wsStep === 2) renderAuditLevel();
}

// 从高级设置返回四步时，把改动同步回工作区
function syncWizardToWorkspace() {
  const pairs = {
    siteUrl: 'wsSiteUrl', profSubject: 'wsSubject', profTeacher: 'wsTeacher',
    totalPapers: 'wsTotal', maxScore: 'wsMaxScore'
  };
  Object.keys(pairs).forEach(formId => {
    const a = $(formId), b = $(pairs[formId]);
    if (a && b) b.value = a.value;
  });
}

// 工作区是老师唯一入口：收集配置前把工作区字段同步到表单，避免读到旧值
function syncWorkspaceFields() {
  const wsView = $('view-workspace');
  if (!wsView || !wsView.classList.contains('active')) return;
  const pairs = {
    wsSiteUrl: 'siteUrl', wsSubject: 'profSubject', wsTeacher: 'profTeacher',
    wsTotal: 'totalPapers', wsMaxScore: 'maxScore'
  };
  Object.keys(pairs).forEach(wsId => {
    const a = $(wsId), b = $(pairs[wsId]);
    if (a && b) b.value = a.value;
  });
}

function normalizeMaterials(raw) {
  const out = {
    all: { text: '', files: [] },
    original: { text: '', files: [] },
    answer: { text: '', files: [] },
    rubric: { text: '', files: [] }
  };
  ['all', 'original', 'answer', 'rubric'].forEach(k => {
    const m = raw && raw[k];
    out[k] = {
      text: String((m && m.text) || ''),
      files: Array.isArray(m && m.files) ? m.files : []
    };
  });
  return out;
}

let materials = normalizeMaterials(null);
let assignment = [];

function fillConfigForm() {
  $('profSubject').value = cfg.subject || '';
  $('profTeacher').value = cfg.teacher || '';
  $('siteUrl').value = cfg.siteUrl || '';
  $('totalPapers').value = cfg.totalPapers || 0;
  $('aiMode').value = cfg.aiMode || 'wbproxy';
  $('aiEndpoint').value = cfg.endpoint || '';
  $('aiKey').value = cfg.apiKey || '';
  $('aiModel').value = cfg.model || '';
  $('trialCount').value = cfg.trialCount ?? 100;
  $('trialSample').value = cfg.trialSample ?? 20;
  $('auditEvery').value = cfg.auditEvery ?? 50;
  $('auditSample').value = cfg.auditSample ?? 8;
  $('scoreStep').value = cfg.scoreStep ?? 0.5;
  $('maxScore').value = cfg.maxScore ?? 60;
  $('confidenceThreshold').value = cfg.confidenceThreshold ?? 0.7;
  $('randomSeed').value = cfg.randomSeed ?? 42;

  // 多通道 / 离线并行批改（默认关，老师自己在「⋯」里打开）
  const off = cfg.offline || {};
  if ($('offlineOn')) $('offlineOn').checked = !!off.enabled;
  if ($('offlineLanes')) $('offlineLanes').value = off.lanes ?? 8;
  if ($('offlineBatch')) $('offlineBatch').value = off.batchSize ?? 30;
  if ($('offlineKeepTail')) $('offlineKeepTail').value = weeklyKeepTailScope() ? weeklyKeepTail() : (off.keepTail ?? 12);
  if ($('recheckLanes')) $('recheckLanes').value = cfg.recheckLanes ?? 4;
  syncOfflineUI();

  materials = normalizeMaterials(cfg.materials);
  $('matOriginalText').value = materials.original.text;
  $('matAnswerText').value = materials.answer.text;
  $('rubricText').value = materials.rubric.text || cfg.rubric || '';
  ['original', 'answer', 'rubric'].forEach(renderMaterials);

  assignment = Array.isArray(cfg.assignment) ? cfg.assignment.slice() : [];
  $('assignmentConfirm').checked = !!cfg.assignmentConfirmed;
  renderAssignment();
  updateProfileInfo();
  switchAiMode();
  renderAuditLevel();
}

function collectAssignment() {
  return Array.from(document.querySelectorAll('#assignmentBody tr[data-idx]')).map(tr => {
    const i = Number(tr.dataset.idx);
    return {
      no: (tr.querySelector('[data-field="no"]') || {}).value || '',
      title: (tr.querySelector('[data-field="title"]') || {}).value || '',
      fullScore: num((tr.querySelector('[data-field="fullScore"]') || {}).value, null) || null
    };
  });
}

function collectConfig() {
  syncWorkspaceFields();
  materials.original.text = $('matOriginalText').value;
  materials.answer.text = $('matAnswerText').value;
  materials.rubric.text = $('rubricText').value;
  assignment = collectAssignment();
  const out = {
    ...cfg,
    subject: $('profSubject').value.trim(),
    teacher: $('profTeacher').value.trim(),
    siteUrl: $('siteUrl').value.trim(),
    totalPapers: Math.max(0, Math.floor(num($('totalPapers').value, 0))),
    siteReadCount: Math.max(0, Math.floor(num(cfg.siteReadCount, 0))),
    aiMode: $('aiMode').value,
    endpoint: $('aiEndpoint').value.trim(),
    apiKey: $('aiKey').value.trim(),
    model: $('aiModel').value.trim(),
    trialCount: Math.max(1, Math.floor(num($('trialCount').value, 100))),
    trialSample: Math.max(0, Math.floor(num($('trialSample').value, 20))),
    auditEvery: Math.max(0, Math.floor(num($('auditEvery').value, 50))),
    auditSample: Math.max(0, Math.floor(num($('auditSample').value, 8))),
    scoreStep: Math.max(0.1, num($('scoreStep').value, 0.5)),
    maxScore: Math.max(1, num($('maxScore').value, 60)),
    confidenceThreshold: Math.min(1, Math.max(0, num($('confidenceThreshold').value, 0.7))),
    randomSeed: Math.floor(num($('randomSeed').value, 42)),
    recheckLanes: Math.max(1, Math.min(6, Math.floor(num(($('recheckLanes') || {}).value, 4)))),
    offline: {
      enabled: !!($('offlineOn') && $('offlineOn').checked),
      lanes: Math.max(1, Math.min(8, Math.floor(num(($('offlineLanes') || {}).value, 8)))),
      // 输入框已经去掉了（批量改成「判够一路一轮就录」），这里保留旧值不要每次保存都重置
      batchSize: Math.max(1, Math.min(200, Math.floor(num(($('offlineBatch') || {}).value, Number(cfg.offline && cfg.offline.batchSize) || 30)))),
      // 末尾留几份不提前交 0 分：全交完网站会判「批改完成」，回评窗口就关了，前面那些 0 分改不回来
      // 周测的留尾数存 config.weekly.keepTail，只在周测内生效；编辑它不能顺手改掉普通模式的默认值。
      keepTail: weeklyKeepTailScope()
        ? offlineKeepTail()
        : Math.max(0, Math.min(40, Math.floor(num(($('offlineKeepTail') || {}).value, 12)))),
      // F283：收集模式开关（界面暂无勾选框，手动在config.json里设；保存时不重置）。
      // 子阶段 offlinePhase 存在会话里（权威源），不放 config——sessionOpen 会用会话快照覆盖 config。
      collectFirst: !!(cfg && cfg.offline && cfg.offline.collectFirst)
    },
    rubric: $('rubricText').value,
    materials: JSON.parse(JSON.stringify(materials)),
    assignment: JSON.parse(JSON.stringify(assignment)),
    assignmentConfirmed: $('assignmentConfirm').checked
  };
  // 单题任务的手填题号与 selectedTaskNo 必须来自同一份选择；否则网站默认打开
  // 第17题时会拿着过期 selectedTaskNo 去开第19题，甚至把19覆盖成17。
  const normalized = TaskSelection.normalizeConfig(out);
  normalized.weekly = cfg.weekly || { enabled: false, questions: [] };
  return normalized;
}

function switchAiMode() {
  const mode = $('aiMode').value;
  $('ownFields').hidden = !isKeyedMode(mode);
  $('wbFields').hidden = mode !== 'workbuddy';
  if ($('wbProxyFields')) $('wbProxyFields').hidden = mode !== 'wbproxy';
  // F135：选 DeepSeek 自动预填端点/模型（密钥仍老师填）
  if (mode === 'deepseek') {
    if ($('aiEndpoint')) $('aiEndpoint').value = DEEPSEEK_ENDPOINT;
    if ($('aiModel')) $('aiModel').value = DEEPSEEK_MODEL;
  }
  updateAiState();
}

function getAiParams() {
  if ($('aiMode') && $('aiMode').value === 'wbproxy') return { mode: 'wbproxy' };
  if ($('aiMode') && $('aiMode').value === 'workbuddy') {
    const m = wbModels.find(x => x.id === $('wbModels').value);
    if (m) return { endpoint: m.endpoint, apiKey: m.apiKey, model: m.model };
  }
  return {
    endpoint: $('aiEndpoint') ? $('aiEndpoint').value.trim() : cfg.endpoint,
    apiKey: $('aiKey') ? $('aiKey').value.trim() : cfg.apiKey,
    model: $('aiModel') ? $('aiModel').value.trim() : cfg.model
  };
}

function updateAiState() {
  // 侧边栏已移除，状态灯可能不存在；不能让它阻断初始化和按钮绑定
  const dot = $('aiDot');
  const label = $('aiState');
  if (!dot && !label) return;
  const ai = getAiParams();
  const proxy = ai.mode === 'wbproxy';
  const ok = proxy || !!(ai.endpoint && ai.apiKey && ai.model);
  if (dot) dot.className = 'dot ' + (ok ? 'on' : 'off');
  if (label) label.textContent = ok
    ? (proxy ? 'AI 已配置 · WorkBuddy 代理（免密钥）' : 'AI 已配置 · ' + ai.model)
    : 'AI 未配置';
}

async function loadWorkbuddyModels(silent = true) {
  const r = await window.api.readWorkbuddyModels();
  wbModels = r.models || [];
  const sel = $('wbModels');
  sel.innerHTML = '';
  if (!wbModels.length) {
    const o = document.createElement('option');
    o.value = '';
    o.textContent = r.error || '未读取到模型';
    sel.appendChild(o);
    if (!silent) toast(r.error || '未读取到模型', true);
    updateAiState();
    return;
  }
  wbModels.forEach(m => {
    const o = document.createElement('option');
    o.value = m.id;
    o.textContent = m.name + (m.supportsImages ? '（可识图）' : (m.hasKey ? '（已配密钥）' : ''));
    sel.appendChild(o);
  });
  const preferred = wbModels.find(m => m.model === cfg.model) || wbModels.find(m => m.supportsImages) || wbModels[0];
  sel.value = preferred.id;
  if ($('aiMode').value === 'workbuddy') await applyWorkbuddySelection(false);
  updateAiState();
}

async function applyWorkbuddySelection(showToast = true) {
  const m = wbModels.find(x => x.id === $('wbModels').value);
  if (!m) return;
  if (!m.endpoint || !m.apiKey) {
    toast('该模型缺少接口地址或密钥，请在 WorkBuddy 中重新配置', true);
    return;
  }
  $('aiEndpoint').value = m.endpoint;
  $('aiKey').value = m.apiKey;
  $('aiModel').value = m.model;
  cfg = collectConfig();
  cfg.aiMode = 'workbuddy';
  await window.api.writeConfig(cfg);
  updateAiState();
  if (showToast) toast('已复用 WorkBuddy 模型：' + m.name);
}

async function testAi() {
  const ai = getAiParams();
  if (!ai.endpoint || !ai.apiKey || !ai.model) {
    toast('请先填好接口地址、密钥和模型名', true);
    return;
  }
  toast('正在测试…');
  const r = await window.api.aiScore({ images: [], prompt: '连接测试，请只回复 OK。', ai });
  if (r.ok) toast('连接成功：' + String(r.answer || '').slice(0, 40));
  else toast(r.error, true);
}

// ---------- 向导 ----------
function setWizardStep(n) {
  wizardStep = Math.max(1, Math.min(5, n));
  document.querySelectorAll('.stepper .step').forEach(s => {
    const i = Number(s.dataset.step);
    s.classList.toggle('active', i === wizardStep);
    s.classList.toggle('done', i < wizardStep);
  });
  document.querySelectorAll('.wstep').forEach(w => w.classList.toggle('active', w.id === 'wstep-' + wizardStep));
  $('btnWizardPrev').disabled = wizardStep === 1;
  $('btnWizardNext').hidden = wizardStep === 5;
  $('wizardNavHint').textContent = `第 ${wizardStep} / 5 步`;
  if (wizardStep === 5) renderStartSummary();
}

function validateStep(n) {
  const c = collectConfig();
  if (n === 1) {
    if (!c.subject) return '请填写科目';
    if (!c.siteUrl) return '请填写阅卷网址';
    if (!c.totalPapers || c.totalPapers <= 0) return '请先点「打开网站并读取题目」自动识别总份数，或手动填写总份数';
  }
  if (n === 2) {
    const has = k => { const m = c.materials[k] || {}; return ((m.text || '').trim() || (m.files || []).length) > 0; };
    // 左右两个框：题目(原题+答案) 和 评分标准，都要有内容
    if (!has('original') && !has('answer')) return '请在左边上传题目（原题或参考答案）';
    if (!has('rubric')) return '请在右边上传评分标准';
  }
  if (n === 3) {
    const list = c.assignment || [];
    if (!list.length) return '请先读取或手动添加网站分配的题目';
    // 给分点说明可空，上传评分标准后 AI 按标准评分即可，不强制填写
    if (!c.assignmentConfirmed) return '请勾选“我已核对题目、满分与本次阅卷任务一致”';
  }
  if (n === 4) {
    if (c.trialSample > c.trialCount) return '试阅后抽检份数不能大于试阅份数';
    if (c.auditEvery > 0 && c.auditSample > c.auditEvery) return '单次抽检份数不能大于抽检间隔';
    if (c.maxScore <= 0 || c.scoreStep <= 0) return '满分和步长必须大于 0';
  }
  if (n === 5) {
    const ai = getAiParams();
    if (ai.mode === 'wbproxy') return '';
    if (!ai.endpoint || !ai.apiKey || !ai.model) {
      if ($('aiMode').value === 'workbuddy' && !wbModels.length) {
        return 'WorkBuddy 里还没有可用模型，请先在 WorkBuddy 设置里添加模型，或改用「自带密钥」模式';
      }
      return '请配置 AI 接口地址、密钥和模型';
    }
  }
  return '';
}

async function nextWizardStep() {
  cfg = collectConfig();
  await window.api.writeConfig(cfg);
  const err = validateStep(wizardStep);
  if (err) { toast(err, true); return; }
  if (wizardStep < 5) setWizardStep(wizardStep + 1);
}

function renderStartSummary() {
  const c = collectConfig();
  const matCount = k => (c.materials[k].files || []).length + ((c.materials[k].text || '').trim() ? 1 : 0);
  const ai = getAiParams();
  const html = `
    <div>科目 / 老师：<b>${esc(c.subject)} · ${esc(c.teacher)}</b></div>
    <div>阅卷网址：<b>${esc(c.siteUrl)}</b>　总份数：<b>${c.totalPapers}</b></div>
    <div>材料：原题 <b>${matCount('original')}</b> 项，答案 <b>${matCount('answer')}</b> 项，评分标准 <b>${matCount('rubric')}</b> 项</div>
    <div class="${c.assignmentConfirmed ? 'ok' : 'bad'}">题目确认：<b>${c.assignment.length} 道${c.assignmentConfirmed ? '，已核对' : '，未核对'}</b></div>
    <div>抽检池：试阅 <b>${c.trialCount}</b> 份后抽 <b>${c.trialSample}</b> 份；之后每 <b>${c.auditEvery || '—'}</b> 份抽 <b>${c.auditSample}</b> 份（只攒卷，不暂停批改）</div>
    <div>AI：<b>${esc(ai.mode === 'wbproxy' ? 'WorkBuddy 代理（免密钥）' : (ai.model || '未配置'))}</b></div>`;
  $('startSummary').innerHTML = html;
}

async function finishWizard() {
  cfg = collectConfig();
  await window.api.writeConfig(cfg);
  for (let i = 1; i <= 5; i++) {
    const err = validateStep(i);
    if (err) {
      setWizardStep(i);
      toast(err, true);
      return;
    }
  }
  const r = await window.api.sessionNew({ config: cfg, rubric: cfg.rubric });
  if (!r.ok) { toast(r.error, true); return; }
  currentSession = r.session;
  currentView = r.view;
  renderSession();
  switchView('dashboard');
  toast('任务已创建，请在内嵌的阅卷网站确认已登录');
  if (cfg.aiMode === 'wbproxy') {
    const w = await window.api.wakeWorkbuddy();
    if (w && w.copied) {
      toast(w.launched
        ? '已复制评分代理指令，请回 WorkBuddy 回复「开始」'
        : ('已复制评分代理指令' + (w.error ? '；' + w.error : '，请手动打开 WorkBuddy 粘贴发送')), !!(w.error && !w.launched));
    } else {
      toast((w && w.error) || '复制评分代理指令失败', true);
    }
  }
  await window.api.openGradingSite(cfg.siteUrl);
  const ready = await waitSiteReady();
  if (!ready) {
    toast('未识别答题卡，老师登录并显示试卷后点「开始批改」', true);
    return;
  }
  runGradingLoop();
}

// ---------- 材料上传 ----------
function renderMaterials(kind) {
  const box = { original: $('chipsOriginal'), answer: $('chipsAnswer'), rubric: $('chipsRubric') }[kind];
  if (!box) return;
  box.innerHTML = '';
  (materials[kind].files || []).forEach((f, i) => {
    const chip = document.createElement('span');
    chip.className = 'chip' + (f.error ? ' err' : '');
    const name = document.createElement('span');
    name.textContent = f.name + (f.error ? '（解析失败）' : (f.type === 'image' ? '（图片）' : '（已提取文字）'));
    chip.appendChild(name);
    const x = document.createElement('button');
    x.textContent = '×';
    x.onclick = () => {
      materials[kind].files.splice(i, 1);
      renderMaterials(kind);
    };
    chip.appendChild(x);
    box.appendChild(chip);
  });
}

async function pickMaterials(kind) {
  cfg = collectConfig();
  await window.api.writeConfig(cfg);
  const r = await window.api.pickMaterials();
  if (!r.ok || !r.files || !r.files.length) return;
  materials[kind].files.push(...r.files);
  renderMaterials(kind);
  const firstText = r.files.find(f => f.type === 'text' && (f.text || '').trim());
  if (firstText) {
    const target = kind === 'rubric' ? $('rubricText') : $(kind === 'answer' ? 'matAnswerText' : 'matOriginalText');
    if (kind === 'rubric') {
      // 换题/换账号重新上传评分标准时，输入的往往就是新答案全文；旧实现只在输入框为空时才填，
      // 结果新答案 PDF 的文字只进了 materials.rubric.files[].text，config.rubric 还留着旧题答案。
      // 上传动作本身就是要换标准，所以直接替换并把新文本写进配置（随后续保存继续生效）。
      target.value = firstText.text;
      cfg = collectConfig();
      await window.api.writeConfig(cfg);
    } else if (!target.value.trim()) target.value = firstText.text;
  }
  toast(`已添加 ${r.files.length} 个文件`);
}

// ---------- 题目确认 ----------
function renderAssignment() {
  const body = $('assignmentBody');
  body.innerHTML = '';
  if (!assignment.length) {
    body.innerHTML = '<tr><td colspan="4" class="empty">请先在第一步读取网站题目，或手动添加</td></tr>';
  } else {
    assignment.forEach((a, i) => {
      const tr = document.createElement('tr');
      tr.dataset.idx = String(i);
      ['no', 'title', 'fullScore'].forEach(field => {
        const td = document.createElement('td');
        const input = document.createElement('input');
        input.className = 'assignment-input';
        input.dataset.field = field;
        input.value = a[field] == null ? '' : String(a[field]);
        input.placeholder = field === 'title' ? '题目 / 给分点说明' : (field === 'fullScore' ? '如 60' : '如 第1题');
        if (field === 'fullScore') input.type = 'number';
        td.appendChild(input);
        tr.appendChild(td);
      });
      const td = document.createElement('td');
      const del = document.createElement('button');
      del.className = 'btn tiny';
      del.textContent = '删除';
      del.onclick = () => { assignment.splice(i, 1); renderAssignment(); };
      td.appendChild(del);
      tr.appendChild(td);
      body.appendChild(tr);
    });
  }
  $('assignmentState').textContent = assignment.length
    ? `已列出 ${assignment.length} 道题，请逐项核对后勾选确认`
    : '尚未读取到题目';
}

// F259：把从网站任务列表读到的多道题渲染成选择器，老师点选一道后用它的信息。
function renderSiteTaskPicker() {
  const box = $('siteTaskPicker');
  const wrap = $('siteTaskButtons');
  if (!box || !wrap) return;
  if (!siteTasks || siteTasks.length < 1) { box.style.display = 'none'; return; }
  box.style.display = '';
  wrap.innerHTML = '';
  siteTasks.forEach((t, i) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'site-task-btn' + (i === selectedTaskIdx ? ' selected' : '');
    btn.dataset.idx = String(i);
    const b = document.createElement('b');
    b.textContent = t.no || ('题目' + (i + 1));
    const sm = document.createElement('small');
    sm.textContent = `满分 ${t.fullScore != null ? t.fullScore : '?'} 分 · 已阅 ${t.readCount || 0}/${t.distributed || t.total || 0}`;
    btn.appendChild(b); btn.appendChild(sm);
    btn.onclick = () => selectSiteTask(i);
    wrap.appendChild(btn);
  });
}

// 老师选中某道题：用该题的信息填 assignment/config，记下选中的题（接管时按它点开始阅卷）
async function selectSiteTask(idx) {
  const t = siteTasks[idx];
  if (!t) return;
  selectedTaskIdx = idx;
  assignment = [{ no: t.no || '', title: '', fullScore: t.fullScore }];
  renderAssignment();
  renderSiteTaskPicker();
  if ($('totalPapers')) $('totalPapers').value = t.total || t.distributed || 0;
  if ($('maxScore')) $('maxScore').value = t.fullScore != null ? t.fullScore : '';
  // 该题的真实已阅量写进 hint，让后续进度跟随它（新任务从这道题的进度起算）
  siteReadCountHint = Number(t.readCount) || 0;
  cfg = collectConfig();
  cfg.assignment = JSON.parse(JSON.stringify(assignment));
  cfg.siteReadCount = siteReadCountHint;
  cfg.selectedTaskNo = t.no || '';
  cfg.selectedTaskRowIdx = t.rowIdx != null ? t.rowIdx : idx;
  try { await window.api.writeConfig(cfg); } catch (e) {}
  if ($('assignmentConfirm')) $('assignmentConfirm').checked = false;
  if ($('assignmentState')) $('assignmentState').textContent = `已选网站题目「${t.no}」，请核对后勾选确认`;
  toast(`已选择「${t.no}」（满分 ${t.fullScore} 分、已阅 ${t.readCount}），已填入题目信息`);
}

async function readSiteAssignment(reuseOpenWindow = false) {
  cfg = collectConfig();
  await window.api.writeConfig(cfg);
  if (!cfg.siteUrl && !reuseOpenWindow) { toast('请先填写阅卷网址', true); return; }
  // 智学网：任务要先点「阅卷」后，题目和满分才在阅卷页里；任务列表页硬跳 /mark/ 会变成空白页。
  // 让 watcher（继续任务）或老师（新建任务）先进入阅卷页后再读取。
  if (currentSiteAdapter()) {
    try {
      const st = await window.api.siteReadStatus();
      if (SiteStage.inTaskList(st)) {
        if ($('siteReadState')) $('siteReadState').textContent = '请先在软件显示的网站里点「阅卷」进入答题卡，再读取题目';
        return;
      }
    } catch (e) {}
  }
  if (reuseOpenWindow) {
    // 已登录并接管后，只从当前页读取，绝不能重新 loadURL 首页把老师踢回登录页
    $('siteReadState').textContent = '正在读取当前阅卷任务…';
  } else {
    $('siteReadState').textContent = '正在打开并读取…';
    await window.api.openGradingSite(cfg.siteUrl);
  }
  let found = null;
  for (let i = 0; i < 40; i++) {
    const r = await window.api.siteReadAssignment();
    if (r.ok && ((r.items && r.items.length) || Number(r.totalPapers) > 0)) { found = r; break; }
    await sleep(600);
  }
  if (!found) {
    $('siteReadState').textContent = '未读取到题目和份数';
    toast('请确认网站已登录并显示阅卷任务页（操作时网站会显示在工作台内）', true);
    return;
  }
  // 智学网多题任务：题号切换列表（#topicList）里已有全部题号，但当前阅卷页只显示
  // 当前题的满分。只有老师主动点「读取题目」时才逐题读取满分，读完适配器会切回原题；
  // 后台自动状态轮询仍走单题 assignment，不会抢老师正在看的题。
  const originalSiteItems = (found.items || []).slice();
  const originalSiteQuestionNo = TaskSelection.cleanNo(((originalSiteItems.find(x => TaskSelection.cleanNo(x && x.no) && TaskSelection.cleanNo(x.no) !== '总分')) || {}).no);
  let scannedMultiItems = [];
  const topicNumbers = (Array.isArray(found.questions) ? found.questions : []).map(q => TaskSelection.cleanNo(q && q.no)).filter(n => n && n !== '总分');
  if (!found.taskList && currentSiteAdapter()?.id === 'zhixue' && topicNumbers.length > 1) {
    if ($('siteReadState')) $('siteReadState').textContent = `识别到 ${topicNumbers.length} 道题，正在逐题读取满分…`;
    let all = null;
    try { all = await window.api.siteReadAssignment({ allQuestions: true }); } catch (e) { all = null; }
    const got = (all && Array.isArray(all.items)) ? all.items : [];
    const validGot = got.length === topicNumbers.length && got.every(it => it && TaskSelection.cleanNo(it.no) && it.fullScore != null && Number.isFinite(Number(it.fullScore)) && Number(it.fullScore) > 0);
    if (all && all.ok && validGot) {
      scannedMultiItems = got.map(it => ({ no: TaskSelection.cleanNo(it.no), title: '', fullScore: Number(it.fullScore) }));
      found.items = scannedMultiItems.slice();
    } else {
      toast('识别到多道题，但未能读全每题满分' + (all && all.error ? `：${all.error}` : '') + '；请稍后重试读取', true, 10000);
    }
  }
  // F168（2026-12-08 22:55，老师真站复现「和真实情况完全不符」）：
  // 原来 siteTotalHint（旧 task-info/config 缓存=100）优先于本次真站读到的 found.totalPapers（=487），
  // 导致真站识别被旧值顶掉。改为**本次真站读到的值优先**，旧 hint 只作兜底。
  // 注意：这里只在「点读取题目」时执行（未开跑），已开跑的主循环另走 8554 的 started 分支、
  // 保留老师定的份数，不受影响。
  // F170（2026-12-08 23:09 诊断修正）：任务列表页读到的才是分发量（461，权威）；
  // 阅卷页顶栏只有计划量487、没有分发量，绝不能覆盖。判据 found.taskList。
  // 注意：不能因为 config 里 pinned=487 就锁住——老师明确要按真站分发量461，
  // 锁住会让 task-info 的461永远同步不进 config（老师 23:08 实测「还是487」的根因）。
  const isTaskListRead = !!found.taskList;
  const freshTotal = Number(found.totalPapers) || 0;
  const chosenQuestionNo = TaskSelection.canonicalSelectedTaskNo(cfg);
  const siteQuestionNo = originalSiteQuestionNo;
  // 自动登录/窗口恢复会读回网站默认打开的第一题。单题任务已有老师明确选择时，
  // 该默认页既不能覆盖题号/满分，也不能把它的进度/分发量算到另一道题头上。
  const awaitingChosenQuestion = !isTaskListRead && TaskSelection.shouldPreserveChosenQuestion(cfg, originalSiteItems);
  // 只有智学网的单题阅卷页给出本题任务量。上进阅卷页的 totalPapers=0，
  // “计划量”只存在 planned，不可进入总份数；上进总份数只认任务表分发量。
  const perQuestionTotal = currentSiteAdapter()?.id === 'zhixue' && !isTaskListRead && !awaitingChosenQuestion && freshTotal > 0;
  // 任务列表页的分发量最权威，直接写；阅卷页的计划量只在没有任何值时兜底
  // 智学网单题：任务列表是整场合计（如 445），阅卷页顶栏才是当前单题任务量（如 89），
  // 进答题卡后必须用阅卷页的单题份数覆盖列表合计，否则留尾点/收集上限全错。
  const autoTotal = (isTaskListRead && freshTotal) || (perQuestionTotal && freshTotal) || siteTotalHint || freshTotal || 0;
  if (autoTotal > 0) {
    $('totalPapers').value = autoTotal;
    if ($('wsTotal')) $('wsTotal').value = autoTotal;
    if ((isTaskListRead || perQuestionTotal) && freshTotal) siteTotalHint = freshTotal;
  }
  // F255：新建任务向导期间不采纳网站已阅量——那是上一任务/账号的累计数，
  // 采纳了会让新任务（本地0条记录）显示「已批改826/826、本次记录0」的假完成。
  if (!newTaskWizard && found.taskList && found.readCount != null && Number.isFinite(Number(found.readCount)) && Number(found.readCount) >= 0) siteReadCountHint = Number(found.readCount);
  // 科目/老师同理：本次真站读到的优先（found.subjectText/teacherText），旧 hint 兜底
  const freshSubject = String((found && found.subjectText) || '').trim();
  const freshTeacher = String((found && found.teacherText) || '').trim();
  // 兜底：即使不是 watchSiteLogin 的 ready 分支先到这里，只要已读到真实任务/试卷，
  // 就把老师刚在登录页亲手输入的账号密码保存下来（只有成功后才提交，绝不存半截）。
  try { await wsConfirmCapturedCredential(); } catch (e) {}
  if (freshTeacher) wsRememberTeacherFromSite({ teacherText: freshTeacher }).catch(() => {});
  if (freshSubject && $('wsSubject')) { $('wsSubject').value = freshSubject; siteSubjectHint = freshSubject; }
  else if (siteSubjectHint && $('wsSubject')) $('wsSubject').value = siteSubjectHint;
  if (freshTeacher && $('wsTeacher')) { $('wsTeacher').value = freshTeacher; siteTeacherHint = freshTeacher; }
  else if (siteTeacherHint && $('wsTeacher')) $('wsTeacher').value = siteTeacherHint;
  const fs = originalSiteItems.find(x => x.fullScore != null);
  if (fs && !awaitingChosenQuestion) $('maxScore').value = fs.fullScore;
  // F259：先读任务列表所有题目，让老师选题（不默认用当前打开的那道）
  // F292（老师真站截图「题目：未识别到」+「点对应题目的开始阅卷就是选了题」）：
  // 老师已点某题「开始阅卷」→ 页面在答题卡页（不在 /mark/），这就是选题动作。
  // 旧代码无条件把窗口踢回任务列表、siteTasks 多题时清空 assignment → 确认框题目空。
  // 修：当前已在答题卡页且读到了题号 → 认定老师已选题，直接用当前页题号，不回列表、不清空。
  siteTasks = []; selectedTaskIdx = -1;
  let onPaperSelected = false;
  const curNo = siteQuestionNo || ((originalSiteItems || []).find(x => String(x.no || '').trim() && x.no !== '总分') || {}).no || '';
  try {
    const cur = await window.api.siteEval('(()=>location.pathname)()').catch(() => null);
    const onTaskList = !!(cur && cur.ok && /\/mark\/?$/i.test(String(cur.value || '')));
    if (onTaskList || !curNo) {
      // 还在任务列表、或当前页没读到题号 → 回列表读全题让老师选（F259 原逻辑）
      // F316：不要在顶层窗口直接改 location 到 /mark/（Wujie 会白屏）。
      // 这里只读任务列表；若页面未就绪，siteListTasks 返回空或失败，由后续“查看网站”让老师点题目。
      const lr = await window.api.siteListTasks().catch(() => null);
      if (lr && lr.ok && Array.isArray(lr.tasks)) siteTasks = lr.tasks;
    } else {
      onPaperSelected = true;   // 老师已点开始阅卷、当前页有题号 = 已选题
    }
  } catch (e) {}
  renderSiteTaskPicker();
  // collectConfig 会从旧表格回读题目，必须在它之后再写入新读到的题目
  cfg = collectConfig();
  if (onPaperSelected && awaitingChosenQuestion && scannedMultiItems.length <= 1) {
    // 老师在向导里明确改过题号（如周测第19题），网站自动登录却落在默认第17题。
    // 保留老师的选择；开始过卷时 siteClickTaskForCurrent() 会按该题号切题。
    assignment = (cfg.assignment || []).filter(a => TaskSelection.cleanNo(a && a.no)).map(a => ({
      no: TaskSelection.cleanNo(a.no), title: a.title || '', fullScore: a.fullScore == null ? null : a.fullScore
    }));
    cfg.assignment = JSON.parse(JSON.stringify(assignment));
    cfg.selectedTaskNo = chosenQuestionNo;
    if ($('siteReadState')) $('siteReadState').textContent = `任务已选「${chosenQuestionNo}」，网站当前停在第「${siteQuestionNo}」题；开始过卷时会先切到所选题目`;
  } else if (onPaperSelected) {
    // 多题页已逐题读到满分：第二步直接给出整张题目表，老师只需核对。
    // 普通单题模式仍只批当前题；周测勾选后会使用整张表自动配置各题。
    const it = (originalSiteItems || []).find(x => String(x.no || '').trim() && x.no !== '总分');
    const fs0 = (originalSiteItems || []).find(x => x.fullScore != null);
    if (scannedMultiItems.length > 1) assignment = scannedMultiItems.map(x => ({ ...x }));
    else assignment = [{ no: it ? it.no : curNo, title: '', fullScore: fs0 ? fs0.fullScore : (Number($('maxScore').value) || null) }];
    cfg.assignment = JSON.parse(JSON.stringify(assignment));
    // F293：老师点的题号钉到 selectedTaskNo——第三步确认后网站退回任务列表，
    // 软件开始过卷时 siteClickTaskForCurrent() 靠它点回同一道题（不点错成第一道）。
    const keepChosenNo = awaitingChosenQuestion ? chosenQuestionNo : '';
    const activeNo = TaskSelection.cleanNo(keepChosenNo) || curNo || (assignment[0] && assignment[0].no) || '';
    const selectedRow = assignment.find(x => TaskSelection.cleanNo(x.no) === activeNo) || assignment[0];
    if (selectedRow && selectedRow.fullScore != null) {
      $('maxScore').value = selectedRow.fullScore;
      cfg.maxScore = Number(selectedRow.fullScore);
    }
    cfg.selectedTaskNo = activeNo;
    if ($('siteReadState')) {
      if (scannedMultiItems.length > 1) {
        const scoreList = assignment.map(x => `第${x.no}题 ${x.fullScore}分`).join('、');
        $('siteReadState').textContent = `已识别 ${assignment.length} 道题：${scoreList}；普通批改仍用当前所选题，周测会自动用全部题`;
      } else {
        $('siteReadState').textContent = `已读取你正在阅卷的题目「${assignment[0].no}」`;
      }
    }
    await window.api.writeConfig(cfg);
    renderAssignment();
  } else if (siteTasks.length > 1) {
    // 多道题：不自动填，等老师在第三步选；清空题目避免用错题
    assignment = [];
    $('siteReadState').textContent = `读到 ${siteTasks.length} 道阅卷任务，请到第三步选择要批改的一道`;
    toast(`读到 ${siteTasks.length} 道题，请在第三步选择要批改的那一道`);
  } else {
    if (siteReadCountHint >= 0) cfg.siteReadCount = siteReadCountHint;
    assignment = (found.items || []).map(x => ({ no: x.no || '', title: x.title || '', fullScore: x.fullScore }));
    if (siteTasks.length === 1) {
      // 单题：用列表题的信息（更准的已阅量）
      const t = siteTasks[0];
      assignment = [{ no: t.no || (assignment[0] && assignment[0].no) || '', title: '', fullScore: t.fullScore }];
      siteReadCountHint = Number(t.readCount) || 0;
      cfg.siteReadCount = siteReadCountHint;
      cfg.selectedTaskNo = t.no || '';
      cfg.selectedTaskRowIdx = t.rowIdx != null ? t.rowIdx : 0;
    }
    const totalText = autoTotal > 0 ? `，已自动识别总份数 ${autoTotal}` : '，未识别到总份数请手动填写';
    $('siteReadState').textContent = `已读取 ${assignment.length} 道题${totalText}，请到第三步核对`;
  }
  cfg.assignment = JSON.parse(JSON.stringify(assignment));
  await window.api.writeConfig(cfg);
  $('assignmentConfirm').checked = false;
  renderAssignment();
  // 新版“开始改卷”第2步使用独立的可编辑表格；读完题必须同步刷新它，否则旧表拿到了真满分，
  // 老师眼前的新表却仍停留在上次的空白/旧值（例如读完仍显示满分空或0）。
  renderWsAssignment();
  toast('已读取网站题目' + (autoTotal > 0 ? `和总份数 ${autoTotal}` : '') + '，请核对');
}

// ---------- 档案 ----------
function profileName() {
  const s = $('profSubject').value.trim();
  const t = $('profTeacher').value.trim();
  return s && t ? `${s}-${t}` : '';
}

function updateProfileInfo() {
  const name = profileName();
  $('rubricProfileInfo').textContent = name ? name : '请在阅卷向导第 1 步填写科目和老师';
}

async function loadProfiles() {
  const list = await window.api.listProfiles();
  const box = $('profileList');
  box.innerHTML = '';
  if (!list.length) {
    box.innerHTML = '<div class="pmeta">还没有保存的学科评分标准</div>';
    return;
  }
  list.forEach(p => {
    const card = document.createElement('div');
    card.className = 'profile-card';
    const name = document.createElement('div');
    name.className = 'pname';
    name.textContent = p.name;
    const meta = document.createElement('div');
    meta.className = 'pmeta';
    meta.textContent = `${p.subject || ''} · ${p.teacher || ''}${p.hasRubric ? ' · 已存标准' : ''}`;
    card.appendChild(name);
    card.appendChild(meta);
    card.style.cursor = 'pointer';
    card.onclick = async () => {
      $('profSubject').value = p.subject || '';
      $('profTeacher').value = p.teacher || '';
      const text = await window.api.getRubric(p.name);
      $('rubricText').value = text;
      cfg = collectConfig();
      await window.api.writeConfig(cfg);
      updateProfileInfo();
      toast('已载入：' + p.name);
      switchView('setup');
      setWizardStep(2);
    };
    box.appendChild(card);
  });
}

async function saveRubric() {
  const name = profileName();
  if (!name) { toast('请先在阅卷向导第 1 步填写科目和老师', true); return; }
  const text = $('rubricText').value;
  await window.api.saveProfile({ name, subject: $('profSubject').value.trim(), teacher: $('profTeacher').value.trim() });
  await window.api.saveRubric(name, text);
  cfg = collectConfig();
  await window.api.writeConfig(cfg);
  await loadProfiles();
  toast('已保存本科目评分标准');
}

async function loadRubric() {
  const name = profileName();
  if (!name) { toast('请先在阅卷向导第 1 步填写科目和老师', true); return; }
  const text = await window.api.getRubric(name);
  if (!text) { toast('尚未保存该科目标准', true); return; }
  $('rubricText').value = text;
  cfg = collectConfig();
  await window.api.writeConfig(cfg);
  toast('已读取：' + name);
  switchView('setup');
  setWizardStep(2);
}

// 归档确认：不用 window.confirm（受控窗口/内嵌视图里容易被吞或看起来像没反应）。
// 老师 2026-11-30 明确要「归档任务要确认」——做成应用内的小面板，必须点「确认归档」才动手。
let archiveConfirmResolve = null;
function closeArchiveConfirm(ok) {
  const modal = $('archiveConfirmView');
  if (!modal || modal.hidden) return;
  modal.hidden = true;
  const done = archiveConfirmResolve;
  archiveConfirmResolve = null;
  if (done) done(!!ok);
}
function askArchiveConfirm(text) {
  return new Promise(resolve => {
    const modal = $('archiveConfirmView');
    if (!modal) { resolve(window.confirm(text)); return; }
    const msg = $('archiveConfirmText');
    if (msg) msg.textContent = text;
    archiveConfirmResolve = resolve;
    modal.hidden = false;
    const yes = $('archiveConfirmYes');
    if (yes) yes.focus();
  });
}

// F291 续批确认：复用 mini-modal 样式，老师点主按钮「网站新增N份·点此继续」后先确认，
// 确认了才跳新建任务向导（不自动改 phase、不自动续跑）。
let resumeConfirmResolve = null;
function closeResumeConfirm(ok) {
  const modal = $('resumeConfirmView');
  if (!modal || modal.hidden) return;
  modal.hidden = true;
  const done = resumeConfirmResolve;
  resumeConfirmResolve = null;
  if (done) done(!!ok);
}
function askResumeConfirm(text) {
  return new Promise(resolve => {
    const modal = $('resumeConfirmView');
    if (!modal) { resolve(window.confirm(text)); return; }
    const msg = $('resumeConfirmText');
    if (msg) msg.textContent = text;
    resumeConfirmResolve = resolve;
    modal.hidden = false;
    const yes = $('resumeConfirmYes');
    if (yes) yes.focus();
  });
}

// 二评表单缺图/缺行时的老师确认：允许明确改用本地已记录的原卷/成绩重建二评（不碰网站成绩）。
let secondLocalConfirmResolve = null;
function closeSecondLocalConfirm(ok) {
  const modal = $('secondLocalConfirmView');
  if (!modal || modal.hidden) return;
  modal.hidden = true;
  const done = secondLocalConfirmResolve;
  secondLocalConfirmResolve = null;
  if (done) done(!!ok);
}
function askSecondLocalConfirm(text) {
  return new Promise(resolve => {
    const modal = $('secondLocalConfirmView');
    if (!modal) { resolve(window.confirm(text)); return; }
    const msg = $('secondLocalConfirmText');
    if (msg) msg.textContent = text;
    secondLocalConfirmResolve = resolve;
    modal.hidden = false;
    const yes = $('secondLocalConfirmYes');
    if (yes) yes.focus();
  });
}

// 归档当前任务：老师 2026-11-30 要的「归档后无法再对网站操作，剩下没核对的一并清空」。
// 主进程会把会话标成 archived 并挡住所有 site-* / 写分 IPC；这里只负责确认与界面收尾。
async function doArchiveTask() {
  const v = currentView || {};
  if (v.archived) { toast('本任务已归档'); return; }
  const bits = [];
  const add = (n, label) => { if (Number(n) > 0) bits.push(`${label} ${n} 份`); };
  add(v.pending, '待核对'); add(v.feedbackPending, '新意见待复核');
  add(v.pendingJudgement, '待判'); add(v.recheckTodo, '待复核');
  add(v.syncPending, '待同步'); add(v.changedPending, '待看改分');
  const msg = '归档后本任务成绩与原卷只读留存，不能再操作阅卷网站（改分、回评、同步、继续批改、后台读任务页全部关闭）。'
    + (bits.length ? `\n剩下${bits.join('、')}会一并清空（分数不变）。` : '\n当前没有待办。')
    + '\n\n确定归档吗？';
  if (!await askArchiveConfirm(msg)) return;
  const r = await window.api.sessionArchive();
  if (!r || !r.ok) { toast((r && r.error) || '归档失败', true); return; }
  running = false; recheckRunning = false; syncing = false;
  await refreshSession();
  switchView('dashboard');
  toast(`已归档：${sessionTaskLabel(currentSession) || '本任务'}，待办已清空`);
}

// 原图按需取：session.json 不再带 1000 份 base64，界面只取当前要看的那一张。
const sessionImageCache = new Map();
const sessionThumbCache = new Map();
const sessionThumbLoading = new Map();
async function recordImage(rec, sid) {
  if (!rec || !rec.no) return '';
  if (rec.image) return rec.image;
  const key = `${sid || (currentSession && currentSession.id) || ''}|${rec.no}`;
  if (sessionImageCache.has(key)) {
    rec.image = sessionImageCache.get(key);
    return rec.image;
  }
  try {
    const r = await window.api.sessionImage({ no: rec.no, sessionId: sid || undefined });
    if (r && r.ok && r.image) {
      rec.image = r.image;
      sessionImageCache.set(key, r.image);
      return r.image;
    }
  } catch (e) {}
  return '';
}
async function fillImageElement(el, rec, sid) {
  if (!el || !rec) return;
  const src = await recordImage(rec, sid);
  if (src) el.src = src;
}
// 列表里只需要小预览；不要把整张原卷 dataURL 和完整解码位图留在每个表格里。
// 核对大图仍走 recordImage，保证红框标注、判分和原卷放大不受影响。
function makeSessionThumb(src) {
  return new Promise(resolve => {
    const im = new Image();
    im.onload = () => {
      try {
        const iw = im.naturalWidth || im.width, ih = im.naturalHeight || im.height;
        if (!iw || !ih || (iw <= 360 && ih <= 240 && src.length < 90000)) { resolve(src); return; }
        const scale = Math.min(360 / iw, 240 / ih, 1);
        const cv = document.createElement('canvas');
        cv.width = Math.max(1, Math.round(iw * scale));
        cv.height = Math.max(1, Math.round(ih * scale));
        const ctx = cv.getContext('2d');
        if (!ctx) { resolve(src); return; }
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, cv.width, cv.height);
        ctx.drawImage(im, 0, 0, cv.width, cv.height);
        const out = cv.toDataURL('image/jpeg', 0.68);
        resolve(out && out.length < src.length ? out : src);
      } catch (e) { resolve(src); }
    };
    im.onerror = () => resolve(src);
    im.src = src;
  });
}
async function recordThumb(rec, sid) {
  if (!rec || !rec.no) return '';
  const key = `${sid || (currentSession && currentSession.id) || ''}|${rec.no}`;
  if (sessionThumbCache.has(key)) return sessionThumbCache.get(key);
  if (sessionThumbLoading.has(key)) return sessionThumbLoading.get(key);
  const job = (async () => {
    const src = await recordImage(rec, sid);
    if (!src) return '';
    const thumb = await makeSessionThumb(src);
    if (thumb) sessionThumbCache.set(key, thumb);
    return thumb;
  })();
  sessionThumbLoading.set(key, job);
  try { return await job; } finally { sessionThumbLoading.delete(key); }
}
async function fillThumbElement(el, rec, sid) {
  if (!el || !rec) return;
  const key = `${sid || (currentSession && currentSession.id) || ''}|${rec.no}`;
  el.dataset.thumbKey = key;
  const src = await recordThumb(rec, sid);
  if (src && el.dataset.thumbKey === key) el.src = src;
}

// 周测统一核对页的只读投影。真实记录仍属于各题子会话；当前渲染层保留父会话身份，
// 仅用这组 helper 把查看/确认/定分定向到记录的 owner，绝不切换主进程的当前会话。
function weeklyReviewModeNow() { return !!(weeklyReviewUi && weeklyReviewUi.parentId); }
function reviewItemKey(it) {
  return weeklyReviewModeNow() && it && it.weeklyOwnerId
    ? String(it.weeklyOwnerId) + '\n' + String(it.no || '') : String((it && it.no) || '');
}
function reviewOwnerPayload(it) {
  if (!weeklyReviewModeNow() || !it || !it.weeklyOwnerId) return {};
  return {
    weeklyParentId: String(weeklyReviewUi.parentId), weeklyOwnerId: String(it.weeklyOwnerId),
    weeklyFullScore: Number(it.weeklyFullScore) || 0, weeklyScoreStep: Number(it.weeklyScoreStep) || 0
  };
}
function weeklyReviewRecord(it) {
  return ((currentSession && currentSession.records) || []).find(r => r && String(r.no) === String(it && it.no)
    && (!weeklyReviewModeNow() || String(r.weeklyOwnerId || '') === String(it.weeklyOwnerId || ''))) || {};
}
function applyWeeklyReviewSnapshot(res, keepKey = '', fallbackIndex = null) {
  if (!weeklyReviewModeNow()) return;
  const ui = weeklyReviewUi;
  if (!res || res.ok !== true || String(res.sessionId || '') !== ui.parentId) {
    toast('周测统一待办刷新失败：' + ((res && res.error) || '未知错误'), true);
    return;
  }
  ui.counts = res.counts || {}; ui.queues = res.queues || {}; ui.byQuestion = res.byQuestion || [];
  const recs = Array.isArray(res.records) ? res.records : [];
  currentSession.records = recs;
  currentView.auditPool = Array.isArray(ui.queues.audit) ? ui.queues.audit.map(String) : [];
  const oldIndex = keepKey ? reviewItems.findIndex(it => reviewItemKey(it) === keepKey) : -1;
  const prevIndex = Math.max(0, Number(fallbackIndex == null ? 0 : fallbackIndex) || 0);
  reviewItems = recs.map(reviewRecToItem);
  reviewOnlyMode = true; reviewPickMode = false; reviewAllMode = false; reviewAuditMode = false;
  reviewBlockerMode = false; reviewReadOnly = false; reviewPointTag = null;
  if (!reviewItems.length) reviewIndex = 0;
  else if (oldIndex >= 0) reviewIndex = Math.min(oldIndex, reviewItems.length - 1);
  else if (keepKey && fallbackIndex != null) reviewIndex = Math.min(prevIndex, reviewItems.length - 1);
  else reviewIndex = 0;
}
async function closeWeeklyReview() {
  if (!weeklyReviewUi) return;
  weeklyReviewUi = null;
  focusedRubricOwnerKey = '';
  const btn = $('btnGenHardOpinion'); if (btn) btn.hidden = false;
  const sim = $('btnFindSimilar'); if (sim) { sim.hidden = false; sim.disabled = false; }
  switchView('dashboard');
  // 投影期间 refreshSession 被拦住，免得后台快照把子会话记录覆盖回父任务。
  // 关闭时先恢复父任务自己的会话与视图，再刷新统计；否则工作台会继续拿投影的 records 算账。
  try { await refreshSession(); } catch (e) {}
  try { await refreshStats(true); } catch (e) {}
  updateStartButton();
}
async function refreshWeeklyReview(keepKey = '', opts = {}) {
  if (!weeklyReviewModeNow()) return false;
  const parentId = weeklyReviewUi.parentId;
  const allMode = weeklyAllReviewModeNow();
  const beforeIndex = keepKey ? reviewIndex : null;
  weeklyReviewLoading = true;
  try {
    const res = allMode && window.api.weeklyReviewAll
      ? await window.api.weeklyReviewAll({ parentId, questionNo: weeklyReviewUi.questionNo || '' })
      : await window.api.weeklyReviewSnapshot({ parentId });
    if (!weeklyReviewModeNow() || weeklyReviewUi.parentId !== parentId) return false;
    if (allMode) applyWeeklyAllSnapshot(res, keepKey, beforeIndex);
    else applyWeeklyReviewSnapshot(res, keepKey, beforeIndex);
    // 老师给难卷定分后会新增待写回账本结果；主动刷新父计划，禁用空转轮询时也能立刻接力自动写回。
    if (!(opts && opts.skipParentPlan)) { try { await refreshWeeklyParentPlan(); } catch (e) {} }
    return res && res.ok === true;
  } catch (e) {
    toast('周测统一待办刷新失败：' + ((e && e.message) || String(e)), true);
    return false;
  } finally { weeklyReviewLoading = false; }
}

function weeklyAllReviewModeNow() {
  return !!(weeklyReviewModeNow() && weeklyReviewUi && weeklyReviewUi.mode === 'all');
}
function weeklyQuestionOptions(records, selected) {
  const sel = $('reviewWeeklyQuestion');
  if (!sel) return '';
  const ui = weeklyReviewUi || {};
  // 选项只来自主进程给出的轻量题目计数；不再为了画下拉框载入全部答卷。
  let questions = Array.isArray(ui.questions) && ui.questions.length ? ui.questions : [];
  if (!questions.length) {
    const counts = new Map();
    for (const r of (records || [])) {
      const q = String((r && r.weeklyOwnerQuestionNo) || '').trim();
      if (q) counts.set(q, (counts.get(q) || 0) + 1);
    }
    questions = [...counts.entries()].map(([no, count]) => ({ no, count }));
  }
  questions = questions.filter(x => x && String(x.no || '').trim()).slice().sort((a, b) => {
    const na = Number(a.no), nb = Number(b.no);
    if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
    return String(a.no).localeCompare(String(b.no), undefined, { numeric: true });
  });
  const keys = questions.map(x => String(x.no));
  let want = String(selected == null ? '' : selected);
  if (!keys.includes(want)) want = keys[0] || '';
  sel.innerHTML = '';
  for (const x of questions) {
    const q = String(x.no);
    const op = document.createElement('option');
    op.value = q;
    op.textContent = `第${q}题（${Number(x.count) || 0} 份）`;
    sel.appendChild(op);
  }
  sel.value = want;
  return want;
}
function renderWeeklyAllCurrent(keepKey = '', fallbackIndex = null) {
  if (!weeklyAllReviewModeNow()) return;
  const ui = weeklyReviewUi;
  const all = Array.isArray(ui.allRecords) ? ui.allRecords : [];
  const q = weeklyQuestionOptions(all, ui.questionNo || '');
  ui.questionNo = q;
  currentSession.records = all;
  const keepIdx = keepKey ? reviewItems.findIndex(it => reviewItemKey(it) === keepKey) : -1;
  const prev = Math.max(0, Number(fallbackIndex == null ? 0 : fallbackIndex) || 0);
  reviewItems = all.map(reviewRecToItem);
  reviewReadOnly = false;
  reviewAllMode = true;
  reviewOnlyMode = false;
  reviewAuditMode = false;
  reviewBlockerMode = false;
  reviewPickMode = false;
  reviewPointTag = null;
  if (!reviewItems.length) reviewIndex = 0;
  else if (keepIdx >= 0 && !q) reviewIndex = Math.min(keepIdx, reviewItems.length - 1);
  else if (keepKey && fallbackIndex != null) reviewIndex = Math.min(prev, reviewItems.length - 1);
  else reviewIndex = 0;
  if ($('reviewTitle')) $('reviewTitle').textContent = q ? `周测辅助批阅 · 第${q}题（全部记录）` : '周测辅助批阅（全部记录）';
  if ($('view-review')) $('view-review').classList.remove('readonly');
  renderReviewRubric();
  renderReviewItem();
}
let weeklyAllQuestionBusy = false;
async function applyWeeklyAllQuestion(questionNo, keepKey = '', fallbackIndex = null) {
  if (!weeklyAllReviewModeNow() || weeklyAllQuestionBusy) return false;
  const ui = weeklyReviewUi;
  const q = String(questionNo || '').trim();
  if (!q) return false;
  weeklyAllQuestionBusy = true;
  const sel = $('reviewWeeklyQuestion');
  if (sel) sel.disabled = true;
  try {
    const res = await window.api.weeklyReviewAll({ parentId: ui.parentId, questionNo: q });
    if (!weeklyAllReviewModeNow() || weeklyReviewUi !== ui) return false;
    if (!res || res.ok !== true) {
      toast('读取该题辅助批阅记录失败：' + ((res && res.error) || '未知错误'), true, 8000);
      return false;
    }
    ui.questionNo = q;
    applyWeeklyAllSnapshot(res, keepKey, fallbackIndex);
    return true;
  } catch (e) {
    toast('读取该题辅助批阅记录失败：' + ((e && e.message) || String(e)), true, 8000);
    return false;
  } finally {
    weeklyAllQuestionBusy = false;
    if (sel) sel.disabled = false;
  }
}
function applyWeeklyAllSnapshot(res, keepKey = '', fallbackIndex = null) {
  if (!weeklyAllReviewModeNow()) return;
  const ui = weeklyReviewUi;
  if (!res || res.ok !== true || String(res.sessionId || '') !== ui.parentId) {
    toast('周测辅助批阅刷新失败：' + ((res && res.error) || '未知错误'), true);
    return;
  }
  if (Array.isArray(res.questions) && res.questions.length) ui.questions = res.questions;
  ui.questionNo = String(res.questionNo || ui.questionNo || '');
  ui.allRecords = (Array.isArray(res.records) ? res.records : [])
    .map(r => ({ ...r, weeklyRecordMode: r.weeklyRecordMode || 'all' }));
  renderWeeklyAllCurrent(keepKey, fallbackIndex);
}
let weeklyReviewAllBusy = false;
async function openWeeklyReviewAll(startKey = '') {
  if (!weeklyParentNow() || !window.api.weeklyReviewAll) return false;
  if (weeklyReviewAllBusy) return false;
  const parentId = String(currentSession.id || '');
  weeklyReviewAllBusy = true;
  try {
    // 先只取五道题的份数，再只为当前题取记录；不再一次把全部答卷、理由和红框拉进渲染进程。
    const meta = await window.api.weeklyReviewAll({ parentId, metaOnly: true });
    if (!currentSession || String(currentSession.id || '') !== parentId || !weeklyParentNow()) return false;
    const questions = Array.isArray(meta && meta.questions) ? meta.questions : [];
    if (!meta || meta.ok !== true || !questions.length) {
      toast('读取周测辅助批阅题目失败：' + ((meta && meta.error) || '暂无记录'), true, 8000);
      return false;
    }
    const firstQ = String(questions[0].no || '');
    const res = await window.api.weeklyReviewAll({ parentId, questionNo: firstQ });
    if (!currentSession || String(currentSession.id || '') !== parentId || !weeklyParentNow()) return false;
    if (!res || res.ok !== true) {
      toast('读取周测辅助批阅记录失败：' + ((res && res.error) || '未知错误'), true, 8000);
      return false;
    }
    if (!Array.isArray(res.records) || !res.records.length) {
      toast('周测任务还没有可回看的批阅记录', false, 5000);
      return false;
    }
    try { if (typeof TailLease !== 'undefined' && TailLease.reset) TailLease.reset(); } catch (e) {}
    weeklyReviewUi = { parentId, mode: 'all', questionNo: firstQ, questions, totalAll: Number(meta.total) || 0, counts: res.counts || {}, queues: res.queues || {}, byQuestion: res.byQuestion || [], allRecords: [] };
    applyWeeklyAllSnapshot(res, String(startKey || ''));
    switchView('review');
    renderReviewItem();
    focusWeeklyRubricForCurrent();
    toast(`已按题载入第${firstQ}题 ${res.records.length} 份记录（全卷共 ${Number(meta.total) || res.records.length} 份）；切换题目时再按需读取该题`, false, 5500);
    return true;
  } catch (e) {
    toast('读取周测辅助批阅记录失败：' + ((e && e.message) || String(e)), true, 8000);
    return false;
  } finally {
    weeklyReviewAllBusy = false;
  }
}

// 父任务统一核对入口：只拉待老师处理的投影记录，不切换主进程/当前会话，也不动尾卷租约。
// 没有待办时留在父任务工作台；有则进原版核对页，后续上一份/下一份/直接点卷号都在这张清单里。
let weeklyReviewOpenBusy = false;
async function openWeeklyReviewUnified(startKey = '') {
  if (!weeklyParentNow() || !window.api.weeklyReviewSnapshot) return false;
  if (weeklyReviewOpenBusy) return false;
  const parentId = String(currentSession.id || '');
  weeklyReviewOpenBusy = true;
  try {
    let res = null;
    try { res = await window.api.weeklyReviewSnapshot({ parentId }); } catch (e) { res = { ok: false, error: (e && e.message) || String(e) }; }
    if (!currentSession || String(currentSession.id || '') !== parentId || !weeklyParentNow()) return false;
    if (!res || res.ok !== true) {
      toast('读取周测统一待办失败：' + ((res && res.error) || '未知错误'), true, 8000);
      return false;
    }
    if (!Array.isArray(res.records) || !res.records.length) {
      toast('周测各题目前没有待你处理的卷；需要继续批改或写回时，用右边主按钮', false, 5000);
      return false;
    }
    // 统一待办只读投影；不继承普通尾卷直判的租约与自动换卷状态。
    try { if (typeof TailLease !== 'undefined' && TailLease.reset) TailLease.reset(); } catch (e) {}
    // 进入前先定格归属；快照渲染失败时不在父会话上留下半开的核对模式。
    weeklyReviewUi = { parentId, counts: {}, queues: {}, byQuestion: [], startKey: String(startKey || '') };
    try {
      applyWeeklyReviewSnapshot(res, String(startKey || ''));
    } catch (e) {
      weeklyReviewUi = null;
      toast('展开周测统一待办失败：' + ((e && e.message) || String(e)), true, 8000);
      return false;
    }
    if ($('reviewTitle')) $('reviewTitle').textContent = '周测统一待办（全部题目）';
    if ($('view-review')) $('view-review').classList.remove('readonly');
    switchView('review');
    renderReviewItem();
    focusWeeklyRubricForCurrent();
    const kinds = weeklyReviewUi.queues && typeof weeklyReviewUi.queues === 'object' ? weeklyReviewUi.queues : {};
    const names = { hard: '难卷', recheck: '二评', audit: '抽检', tail: '尾卷' };
    const parts = Object.keys(names).filter(k => res.counts && Number(res.counts[k]) > 0).map(k => `${names[k]} ${Number(res.counts[k])} 份`);
    toast(`周测统一待办已打开：${parts.join('、') || (res.records.length + ' 份')}；全部题目都在这一张清单里`, false, 5000);
    return true;
  } finally {
    weeklyReviewOpenBusy = false;
    try { updateStartButton(); } catch (e) {}
  }
}

// ---------- 会话与工作台 ----------
async function refreshSession() {
  // 统一待办显示的是子会话记录的只读投影；后台刷新不得把它覆盖成父任务的空记录。
  if (weeklyReviewModeNow()) return;
  const r = await window.api.sessionSummary();

  // sessionSummary 是大包，可能比后来的几轮轻量统计更晚返回。旧 revision 只能丢弃，
  // 不能把新分数/新阶段倒回旧快照。
  if (r && r.view && r.view.snapshot && currentView && currentView.snapshot
      && window.GradingState.snapshotIsNewer(currentView.snapshot, r.view.snapshot)) {
    return;
  }
  if (r && r.view && r.view.displayDegraded) {
    toast('进度显示出现异常，已切到只读保护视图；原卷与历史记录未改动。', true);
  }
  if (r.session && r.session.config && r.session.config.selectedTaskNo) {
    cfg.selectedTaskNo = String(r.session.config.selectedTaskNo);
  }
  currentSession = r.session;
  currentView = r.view;
  renderSession();

  // 清单开着的时候，复核边判它边跟着长，不用关掉重开
  if ($('changedView') && !$('changedView').hidden) renderChangedList();
  // 历史清单要同步读取并计算全部旧会话；它不在前台时没有任何显示必要。
  // 只有用户真正打开历史页时才刷新，其他操作的 refreshSession 不再替历史页扫全库。
  const recordsVisible = $('view-records') && $('view-records').classList.contains('active');
  if (recordsVisible) await renderSessionList();

  // 顺手补一次轻量数字：待判 / 待同步 / 待复核这些只有 session-stats 会算，
  // 不然主按钮和待办条会按上一轮的数字派活
  await refreshStats(true);
  lastFullRefreshAt = Date.now();

}

// 轻量刷新：只回数字（几 KB），不拉 records、不拉原图。
// 复核边判边减必须走这条——session-summary 每次要回整份会话（213 份记录的 base64 原图，约 7MB），
// 一份一拉会把界面拖死，这也是「数字半天不动」的真根因。
let lastStatsAt = 0;
let lastFullRefreshAt = 0;
// 尾卷第一份预判缓存（老师 2026-12-02 09:13）：核对卷快核完时后台先判好第一份，
// 老师点进尾卷直接用缓存、不等 AI。带卷号，进尾卷时校验匹配才用，避免判错卷。
let tailPrefetch = null;      // { no, score, reason, points, annotations, image, at }
let tailPrefetchBusy = false;
function maybePrefetchTail(st) {
  if (tailPrefetch || tailPrefetchBusy) return;
  if (!offlineOn() || offlineTailMode || !st) return;
  const checkLeft = Number(st.pending || 0);
  const todo = Number(st.todo || 0);
  const hard = Number(st.hard || 0);
  // 只剩 ≤2 份核对卷、且离线过卷快到留尾（todo 接近难卷数）时才预判
  if (checkLeft <= 0 || checkLeft > 2 || todo > hard + Number(offlineKeepTail()) + 2) return;
  tailPrefetchBusy = true;
  (async () => {
    try {
      const stt = await window.api.siteReadStatus();
      if (!SiteStage.isMarking(stt)) return;  // 网站没停在答题卡就放弃
      const img = await window.api.siteImage();
      if (!img || !img.ok) return;
      const paper = { no: (await window.api.siteReadPaper()).no || '', title: stt.questionTitle || '' };
      const refs = buildReferenceMaterials();
      const ai = await window.api.aiScore({
        images: [img.dataURL, ...refs.images],
        prompt: buildPrompt(paper, refs.text),
        ai: getAiParams()
      });
      if (!ai || !ai.ok) return;
      const p = parseAiAnswer(ai.answer);
      tailPrefetch = {
        no: String(paper.no || ''), score: p.score, reason: p.reason || '', points: p.points || [],
        annotations: p.annotations || [], hard: !!p.hard, image: img.dataURL, at: Date.now()
      };
    } catch (e) { /* 预判失败不影响主流程，进尾卷时现判即可 */ }
    finally { tailPrefetchBusy = false; }
  })();
}
function pulseNum(el) {
  if (!el || !el.classList) return;
  el.classList.remove('num-pulse');
  void el.offsetWidth;   // 强制重排，动画才能重放
  el.classList.add('num-pulse');
}
// 批内回写只更新轻量进度文字，以前的卡片/副标题要等整轮结束才 refreshStats，
// 会长时间停在旧数字。这里每秒向主进程要一份新的统计快照，只改数字和文字，
// 不重载 session、不重绘记录/图片，也不触发复核、预判等重活。
let liveStatsBusy = false;
let fullStatsInFlight = false;
function applyLiveStats(st) {
  if (!st || !st.ok || !currentView || currentView.archived) return;
  // 周测父任务的 KPI 只由 weekly-plan 汇总绘制（总份数/已收齐题数/标准验收…）。
  // 单题快照会把 237 份写成 79 份、3 题写成 0，并重放 num-pulse 动画，数字会每秒闪一次。
  if (weeklyParentNow()) return;
  // 快照合并统一走 ViewSnapshot：有 canonical 时整包采用主进程口径，
  // 不再用渲染层旧的 currentSession.records 重算覆盖；降级兜底只在旧主进程缺 canonical 时发生。
  const merged = window.ViewSnapshot.applyStats(currentView, st, { fallbackHard: hardTodoOf });
  if (!merged.applied) return;
  currentView = merged.view;
  rememberWriteMetrics(st);
  noteDoneSample(st.speedDone != null ? st.speedDone : st.done);
  const cv = canonicalView(currentView);
  const set = (id, val) => {
    const el = $(id);
    if (!el) return;
    const text = String(val);
    if (el.textContent === text) return;
    el.textContent = text;
    pulseNum(el);
  };
  const inCollect = !!cv.collecting && currentView.phase !== 'done';
  const ledgerIssue = inCollect ? null : renderLedgerBanner(currentView);
  set('mTotal', st.total);
  if (inCollect) {
    set('mDoneLabel', '已收集'); set('mDone', cv.passed);
    set('mTodoLabel', '待收集'); set('mTodo', Math.max(0, Number(cv.collectTarget || 0) - Number(cv.passed || 0)));
    set('mAvgLabel', '均分(未判)'); set('mAvg', '—');
  } else if (ledgerIssue) {
    // 不把网站上多出来、无法归属本机记录的条目算成“本机已批改”，也不拿两份账硬凑成总数。
    set('mDoneLabel', '本机已确认'); set('mDone', cv.finalDone);
    set('mTodoLabel', '网站未阅'); set('mTodo', ledgerIssue.siteRemaining);
    set('mAvgLabel', '批改均分');
    set('mAvg', st.avgScore != null && Number.isFinite(Number(st.avgScore))
      ? Number(st.avgScore).toFixed(1) : '—');
  } else {
    if ($('mDoneLabel')) $('mDoneLabel').textContent = '已批改';
    if ($('mTodoLabel')) $('mTodoLabel').textContent = '待批改';
    if ($('mAvgLabel')) $('mAvgLabel').textContent = '批改均分';
    set('mDone', cv.finalDone);
    set('mTodo', cv.todo);
    set('mAvg', st.avgScore != null && Number.isFinite(Number(st.avgScore))
      ? Number(st.avgScore).toFixed(1) : '—');
  }
  const marked = Number(currentView.auditSampled || 0);
  set('mCheck', marked > 0 ? marked : Number(st.pending || 0));
  set('mHard', Math.max(0, Number(cv.awaitingTeacher) || 0));
  const partsEl = $('mTodoParts');
  if (partsEl) {
    if (inCollect) {
      partsEl.textContent = `留尾 ${offlineKeepTail()}`; partsEl.hidden = false;
    } else if (ledgerIssue) {
      partsEl.textContent = `含 ${ledgerIssue.unattributedSite} 条差异待核对`; partsEl.hidden = false;
    } else {
      const hardNow = Math.max(0, Number(cv.awaitingTeacher) || 0);
      const tailNow = Math.max(0, Number(cv.tailPending) || 0);
      const todoN = Math.max(0, Number(cv.todo) || 0);
      const jobs = [];
      if (Number(cv.queued) > 0) jobs.push(`待AI判 ${Number(cv.queued)}`);
      const awaitingNow = Number(cv.awaitingRescore) || 0;
      const retryingNow = Math.min(awaitingNow, Number(cv.autoRetry) || 0);
      const manualNow = Math.min(Math.max(0, awaitingNow - retryingNow), Number(cv.manualReview) || 0);
      const plainAwaiting = Math.max(0, awaitingNow - retryingNow - manualNow);
      if (retryingNow > 0) jobs.push(`自动重试 ${retryingNow}`);
      if (manualNow > 0) jobs.push(`待核对回写 ${manualNow}`);
      if (plainAwaiting > 0) jobs.push(`待回写 ${plainAwaiting}`);
      if (hardNow > 0) jobs.push(`难卷 ${hardNow}`);
      if (tailNow > 0) jobs.push(`尾卷 ${tailNow}`);
      const rest = Math.max(0, todoN - Number(cv.queued || 0) - Number(cv.awaitingRescore || 0) - hardNow - tailNow);
      if (rest > 0) jobs.push(`未批 ${rest}`);
      if (todoN > 0 && !jobs.length) jobs.push(`未批 ${todoN}`);
      partsEl.textContent = jobs.join(' + '); partsEl.hidden = !jobs.length;
    }
  }
  if ($('dashSub')) {
    const secondReady = !!(currentView.secondRecheck && currentView.phase !== 'done');
    $('dashSub').textContent = secondReady
      ? (apiModeNow()
        ? ((cfg && cfg.apiKey) ? '【二评已就绪】独立 AI 已配置：点主按钮开始二评，结果会自动收回来' : '【二评已就绪】请先配置独立 AI 的接口、密钥和模型，再点主按钮开始二评')
        : '【二评已就绪】请重开一个 WorkBuddy 会话 → 点主按钮复制复核指令 → 粘贴派新代理复核（不连 WB 也能点主按钮看提示）')
      : [sessionTaskLabel(currentSession), (apiModeNow() && !apiAutoMode && /判分中/.test(cv.statusLabel || '')) ? '独立 AI 待启动' : (cv.statusLabel || currentView.phaseLabel), sessionCountText(currentView)].filter(Boolean).join(' · ');
  }
  // 进度口径只在共享状态模块定义一次；轻量刷新和整包刷新不得各算一套分母。
  const liveProgress = window.GradingState.progressFraction(cv, currentView.phase);
  if ($('progressBar')) $('progressBar').style.width = Math.round(liveProgress * 100) + '%';
  // 回写批内有更细的“本批已写 n/m”文字，保留不动；不在批内时用同一快照纠正通用进度文字。
  if (!running && $('progressTxt') && ledgerIssue) {
    $('progressTxt').textContent = `本机已确认 ${ledgerIssue.localFinalDone}/${ledgerIssue.total} · 网站已阅 ${ledgerIssue.siteDone}/${ledgerIssue.total} · 多出 ${ledgerIssue.unattributedSite} 条待核对 · 网站剩余 ${ledgerIssue.siteRemaining} 份未阅`;
  } else if (!running && $('progressTxt') && !inCollect) {
    $('progressTxt').textContent = `已批改 ${cv.finalDone}/${cv.total} · 待批改 ${cv.todo} · 难卷 ${Math.max(0, Number(cv.awaitingTeacher) || 0)}`;
  }
  renderTodoBar();
  if ($('speedChip')) {
    $('speedChip').textContent = `阅卷速度 ${gradingSpeedText()}`;
    $('speedChip').title = gradingSpeedTitle();
  }
  updateStartButton();
  // 轻量统计每秒也会按一评口径改进度条；二评时同步补回缓存中的二评进度，避免回跳。
  if (typeof applySecondProgressCache === 'function') applySecondProgressCache(currentView);
}
async function syncLiveStats() {
  if (liveStatsBusy || fullStatsInFlight || !window.api.sessionStats || !currentView || currentView.archived || document.hidden) return;
  if (weeklyParentNow()) return;
  liveStatsBusy = true;
  try {
    const st = await window.api.sessionStats();
    if (st && st.ok) applyLiveStats(st);
  } catch (e) {} finally { liveStatsBusy = false; }
}

async function refreshStatsInner(force) {
  if (!window.api.sessionStats) return null;
  const now = Date.now();
  if (!force && now - lastStatsAt < 900) return null;   // 1 秒节流：判得快时合并刷新
  let st = null;
  try { st = await window.api.sessionStats(); } catch (e) { return null; }
  if (!st || !st.ok) return null;
  // 周测父任务不走下面的单题 KPI 写入（会覆盖周测计数并触发 num-pulse 闪烁），只重绘周测口径。
  if (weeklyParentNow()) { updateStartButton(); return st; }
  // 快照合并统一走 ViewSnapshot：主进程 canonical 是显示口径唯一写源。
  // 复核意见待看带 recheckState=undecided 但分数已写回不算未出分难卷，这个口径由主进程算好；
  // 只有旧主进程 payload 缺 canonical 时才用 fallbackHard 读旧 session 只读兜底。
  // 先合并、确认这份 payload 胜出后再记为已刷新，避免旧回包提前消耗节流并污染速度采样。
  const merged = window.ViewSnapshot.applyStats(currentView, st, { fallbackHard: hardTodoOf });
  if (!merged.applied) return null;
  lastStatsAt = now;
  rememberWriteMetrics(st);
  // 记一次「可计速度」采样：和主数字同源，但扣掉尾卷「一卷一阅」的逐份确认。
  // 尾卷是老师一份份点过去的，不是 8 路并行批改进度，算进去会把速度做成假脉冲。
  noteDoneSample(st.speedDone != null ? st.speedDone : st.done);
  const prevTodo = Number((currentView || {}).recheckTodo || 0);
  currentView = merged.view;
  const cv = canonicalView(currentView);
  // 评分会话掉线 + 缓冲顶满时，主按钮不能再写「继续批改」，否则老师会一直空点。
  await checkGradeSessionDown(force);
  // 同类卷子代理顺手复核的矛盾结论：5 秒节流，只落本地状态，不回评网站。
  await pollClassifyRecheck(force);
  // 老师 2026-12-02 09:13：还剩几份核对卷时，后台预判尾卷第一份，老师点一下就直接显示、不等 AI。
  // 触发条件：核对卷剩 ≤2 份、离线批改已到留尾阶段、还没预判过。预判结果带卷号，进尾卷时校验匹配才用。
  maybePrefetchTail(st);
  // 静态8路没有换班/派活：断线由主按钮按回评速度判定中断；旧的 waveStalled 只在动态模式提示。
  // 动态模式仍是老师 2026-12-02 11:59 的波次换班兜底。
  try {
    const off = await window.api.offlineStatus();
    const staticCollectFlow = !!(cfg && cfg.offline && cfg.offline.collectFirst) || collectPipelineStage();
    const stalled = staticCollectFlow ? [] : ((off && off.waveStalled) || []);
    if (stalled.length && !window.__jyWaveStallWarned) {
      window.__jyWaveStallWarned = true;
      // F148：API 模式没有 WB 主控/换班（内置 worker 自己 tick），不弹「回 WB 让主控派接手」。
      if (apiModeNow()) toast(`判分通道异常：${stalled.join('；')}。API 内置 worker 会自动重试，若持续不动请点「刷新状态」或重启软件续跑`, true);
      else toast(`换班可能没接上：${stalled.join('；')}。请回 WorkBuddy 让主控派新的接手`, true);
    } else if (!stalled.length) {
      window.__jyWaveStallWarned = false;
    }
  } catch (e) {}
  const set = (id, val) => {
    const el = $(id);
    if (!el) return;
    const t = String(val);
    if (el.textContent === t) return;
    el.textContent = t;
    pulseNum(el);
  };
  set('mTotal', st.total);
  // F313（老师「上下两个数字不统一」）：refreshStats 每轮覆盖数字，收集期必须也走收集口径，
  // 否则把 renderSession 写的"已收集142"覆盖回"已批改741"。与 renderSession 同一判据。
  if (cv.collecting && currentView && !currentView.archived && currentView.phase !== 'done') {
    const extBase = Math.max(0, Number((cfg && cfg.siteExternalRead) || 0));
    const cap = Math.max(0, (Number(currentView.total) || 0) - offlineKeepTail() - extBase);
    const passed = Number(cv.passed) || 0;
    set('mDoneLabel', '已收集'); set('mDone', passed);
    set('mTodoLabel', '待收集'); set('mTodo', Math.max(0, cap - passed));
    set('mAvgLabel', '均分(未判)'); set('mAvg', '—');
  } else {
    if ($('mDoneLabel')) $('mDoneLabel').textContent = '已批改';
    if ($('mTodoLabel')) $('mTodoLabel').textContent = '待批改';
    if ($('mAvgLabel')) $('mAvgLabel').textContent = '批改均分';
    set('mDone', cv.finalDone);
    set('mTodo', cv.todo);
    // 批改均分：网站阅卷界面给多少就显示多少，没有就退回本地真分均值，再没有就 —
    set('mAvg', st.avgScore != null && Number.isFinite(Number(st.avgScore))
      ? Number(st.avgScore).toFixed(1)
      : '—');
  }
  // 老师 2026-12-02 13:01：数据卡片不要悬停 tooltip，信息直接排版显示
  // 「待核对」只算现在真的要老师动手的：闸门里没核完的 + AI 判不了等老师定分的。
  // feedbackPending 是「等 AI 按新意见复核」，那是复核子代理的活，不该记在老师头上。
  // 口径统一（老师 2026-12-01）：顶部「待核对」只算闸门里没看的卷（和下方 chip「核对」一致），
  // 不再把「AI 判不了、等老师定分」加进来——以前 15+13=28，老师看着像两个不同的"核对"。
  // 顶部「难卷」改用 pendingJudgement（和下方 chip「判」一致），不再用 r.hard 全量（11 vs 13 打架）。
  // F124（2026-12-07 22:24，老师定）：顶部"抽检"显示本任务实际抽检份数（auditSampled 标记数），
  // 不是闸门 unresolved（尾卷期 gate 变 tail 只剩1，老师看着像抽检卷没了）。
  const marked = Number((currentView && currentView.auditSampled) || 0);
  set('mCheck', marked > 0 ? marked : Number(st.pending || 0));
  // 老师 16:10 截图：顶部难卷必须和下方「判 N 份」/难卷列表同口径。
  // siteDone−done 把还在 sent/graded 排队的离线卷也算成难卷，列表里却只有 undecided，
  // 所以这里直接用主进程给的 hard（= 真正要老师定分的难卷）。
  set('mHard', Math.max(0, cv.awaitingTeacher));
  const todoN = Number(cv.todo || 0);
  const totalN = Number(cv.total || 0);
  const siteDoneN = Number(st.siteDone || 0);
  const doneN = Number(cv.finalDone || 0);
  const hardNow = Math.max(0, cv.awaitingTeacher);   // 和列表一致的难卷数（只数还要老师定分的）
  // F208（老师「未批不是没有真分的卷吗？现在还剩十份没改分」）：未批 = 还没有真分的卷 = todo，
  // 不是「网站没过卷」(total−siteDone)。网站已阅含0分占位/别的老师批的，比真分多，
  // 用 total−siteDone 会少算（老师实际剩10份没改分，却显示9）。改用 todo（total−done，done=录入真分）。
  const ungraded = Math.max(0, todoN);
  const tailNow = Math.max(0, Number(cv.tailPending || 0));
  // 老师 2026-12-02 13:01：数据卡片不要悬停 tooltip，组成直接排版在数字旁边（可见）

  const partsEl = $('mTodoParts');
  if (partsEl) {
    const inCollect = !!cv.collecting && currentView && !currentView.archived && currentView.phase !== 'done';
    if (inCollect) {
      partsEl.textContent = `留尾 ${offlineKeepTail()}`;
      partsEl.hidden = false;
    } else {
      // 待批改的每一份只属于一个阶段；小字各项必须相加等于大数字 todo。
      const atTail = tailPointReached({ total: totalN, siteDone: siteDoneN, passed: Number(cv.passed || 0) });
      try {
        const since = Date.parse((currentView || {}).tailSince || '');
        if (atTail && Number.isFinite(since) && Date.now() - since > 12 * 3600 * 1000 && !window.__jyTailLongWarned) {
          window.__jyTailLongWarned = true;
          toast(`距进入尾卷已 ${Math.round((Date.now() - since) / 3600000)} 小时，网站上可能已经批完、回评入口会关；请先确认回评入口还在`, true);
        }
      } catch (e) {}
      const secondNow = !!(currentView && currentView.secondRecheck && !currentView.archived);
      if (secondNow) {
        const n = Number(window.__secondDone || 0), m = Number(window.__secondTotal || 100);
        partsEl.textContent = window.__secondComplete ? '二评复核已完成' : `二评复核 ${n}/${m}`;
        partsEl.hidden = false;
      } else {
        const jobs = [];
        if (cv.queued > 0) jobs.push(`待AI判 ${cv.queued}`);
        if (cv.awaitingRescore > 0) jobs.push(`待回写 ${cv.awaitingRescore}`);
        if (hardNow > 0) jobs.push(`难卷 ${hardNow}`);
        if (tailNow > 0) jobs.push(`尾卷 ${tailNow}`);
        const rest = Math.max(0, todoN - (Number(cv.queued || 0) + Number(cv.awaitingRescore || 0) + hardNow + tailNow));
        if (rest > 0) jobs.push(`未批 ${rest}`);
        if (todoN > 0 && jobs.length === 0) jobs.push(`未批 ${todoN}`);
        partsEl.textContent = jobs.join(' + ');
        partsEl.hidden = !jobs.length;
      }
    }
  }
  updateStartButton();
  // 老师 2026-12-04 01:51：删掉「先复核同类卷，再继续」横幅——复核是后台活，
  // 不再用横幅提示、也不再动态更新它的数字（gateBanner 本身仍用于真闸门，不动）。
  if (Number(st.recheckTodo) === 0 && prevTodo > 0) {
    // 复核跑完了：只在老师正看着同类卷时刷新那个统计区块（否则会把他从当前页面切走）
    const sv = document.getElementById('view-similar');
    if (sv && sv.classList.contains('active') && similarData && similarData.seed) {
      openSimilar(similarData.seed.no).catch(() => {});
    }
  }
  return st;
}

async function refreshStats(force) {
  if (liveStatsBusy || fullStatsInFlight) return null;
  fullStatsInFlight = true;
  try { return await refreshStatsInner(force); } finally { fullStatsInFlight = false; }
}

// 回写期间的后台数字刷新：同一时刻只留一个统计任务，期间再有新分也只补跑一轮。
// 录入速度由网站提交决定，不能被每份一次完整统计的 IPC / DOM 刷新拖慢，也不能把刷新堆成队列。
let bgStatsPromise = null;
let bgStatsAgain = false;
function scheduleBackgroundStats() {
  bgStatsAgain = true;
  if (bgStatsPromise) return bgStatsPromise;
  bgStatsPromise = (async () => {
    try {
      while (bgStatsAgain) {
        bgStatsAgain = false;
        await new Promise(resolve => setTimeout(resolve, 150));
        try { await refreshStats(true); } catch (e) {}
      }
    } finally {
      bgStatsPromise = null;
      if (bgStatsAgain) scheduleBackgroundStats();
    }
  })();
  return bgStatsPromise;
}

function findTeacherInput(no) {
  return Array.from(document.querySelectorAll('.teacher-score')).find(el => el.dataset.no === no);
}

async function openLightbox(item) {
  const rec = ((currentSession && currentSession.records) || []).find(r => r.no === item.no) || {};
  const src = item.image || await recordImage(rec, item.sessionId);
  if (!src) { toast('这份答卷没有保存原图', true); return; }
  $('lightboxTitle').textContent = `${item.no} · 原卷${item.paperTitle ? ' · ' + item.paperTitle : ''}`;
  $('lightboxImg').src = src;
  $('lightbox').hidden = false;
}

function closeLightbox() {
  $('lightbox').hidden = true;
  $('lightboxImg').src = '';
}

// 一次看完整轮原卷：不用逐张点开，看完统一标记已看
function openBatchView() {
  const items = (currentView && currentView.gate && currentView.gate.items) || [];
  const grid = $('batchGrid');
  grid.innerHTML = '';
  items.forEach(item => {
    const rec = (currentSession && currentSession.records || []).find(r => r.no === item.no)
      || { no: item.no, image: item.image, imageFile: item.imageFile };
    const src = item.image || rec.image || '';
    const card = document.createElement('div');
    card.className = 'batch-card';
    if (src || rec.imageFile) {
      const im = document.createElement('img');
      im.alt = item.no + ' 原卷';
      card.appendChild(im);
      fillThumbElement(im, rec, item.sessionId);
    } else {
      const none = document.createElement('div');
      none.textContent = '这份卷没有保存原图';
      card.appendChild(none);
    }
    const label = document.createElement('div');
    label.textContent = `${item.no}${item.paperTitle || rec.paperTitle ? ' · ' + (item.paperTitle || rec.paperTitle) : ''}${item.hard ? ' · 难卷' : ''}`;
    card.appendChild(label);
    grid.appendChild(card);
  });
  $('batchCount').textContent = String(items.length);
  $('batchView').hidden = false;
}

function closeBatchView() { $('batchView').hidden = true; }

// ---------- 逐份看改分（AI 改分清单）----------
// 老师 2026-11-29：不用逐份确认，"有一个入口给我看就行，不一定必须要去看"。
// 所以这里只做只读抽看：原卷 + 红框 + AI 为什么改分，绝不改分、不阻断同步。
let changedZoomNo = '';

function changedRecords() {
  return ((currentSession && currentSession.records) || [])
    .filter(r => r && r.no && r.recheckState === 'changed');
}

// 被老师退回的卷：撤回靠退回前的快照（v177 之前的老记录没有快照，
// 主进程会按复核日志 + 分歧留档当场重建，所以这里只看「退回过、还没撤回过」）
let changedMode = 'changed';     // changed = 待看改分；rejected = 已退回（可撤回）
function rejectedRecords() {
  return ((currentSession && currentSession.records) || [])
    .filter(r => r && r.no && r.rejectChangedAt && !r.rejectUndoneAt);
}

// 卷号是长哈希，前 8 位常常撞车（同一道题的四份卷可能都是 FB333C64…），
// 只显示前 8 位会让老师把两张不同的卷看成同一张（2026-11-29 03:31「退回了怎么还有这一个」）。
// 优先显示网站上的密号，没有密号就「前 6 … 后 6」。
function changedLabelOf(rec) {
  const sec = String((rec && rec.paperSecret) || '').trim();
  if (sec) return `密号 ${sec}`;
  const no = String((rec && rec.no) || '');
  return no.length > 14 ? `${no.slice(0, 6)}…${no.slice(-6)}` : no;
}

// 退回前那组红框：新记录直接存在 rejectUndo 里；老记录（v177 之前退回的）在复核日志的 fromAnnotations 里
function rejectBoxesOf(r) {
  if (r && r.rejectUndo && Array.isArray(r.rejectUndo.annotations)) return r.rejectUndo.annotations;
  const logs = (r && Array.isArray(r.reviewLog) ? r.reviewLog : [])
    .filter(x => !x.undone && (x.kind === 'reject' || /抽看后驳回/.test(String(x.comment || ''))));
  const log = logs[logs.length - 1];
  return log && Array.isArray(log.fromAnnotations) ? log.fromAnnotations : [];
}

function openChangedView() {
  const rows = changedRecords();
  const rej = rejectedRecords();
  if (!rows.length && !rej.length) { toast('AI 还没改过任何一份的分', true); return; }
  if (!rows.length && rej.length) changedMode = 'rejected';
  renderChangedList();
  $('changedView').hidden = false;
}

function closeChangedView() {
  unzoomChangedCard();
  const box = $('changedView');
  if (box) box.hidden = true;
}

// ---------- 未给分的卷按答案归类（全局，不按批次；2026-11-29 老师口径） ----------
let classifyData = null;
let classifyLastJson = '';
let classifyPollBusy = false;

async function openClassifyView() {
  let r;
  try { r = await window.api.sessionClassify({}); }
  catch (e) { toast('归类失败：' + ((e && e.message) || e), true); return; }
  if (!r || !r.ok) { toast((r && r.error) || '归类失败', true); return; }
  classifyData = r;
  try { classifyLastJson = JSON.stringify(r); } catch (e) { classifyLastJson = ''; }
  renderClassifyView();
  if ($('classifyView')) $('classifyView').hidden = false;
}

function renderClassifyView() {
  const r = classifyData || {};
  const sections = r.sections || [];
  const cv = canonicalView(currentView || {});
  // 老师 2026-12-02：弹窗头部数字改成和顶部「已批改」完全一致（不再显示未给分数——
  // 那个数含未回评占位卷，会大于已批改，老师看着困惑）。分类内容仍按未给分卷分组，不变。
  if ($('classifyCount')) $('classifyCount').textContent = String(cv.finalDone || 0);
  if ($('classifyGroups')) $('classifyGroups').textContent = String(r.groupCount || 0);
  // 老师 23:54：子代理漏掉的卷显式提示，不让卷悄悄消失（不放错误粗分）
  if ($('classifyUncovered')) {
    const n = Number(r.uncovered || 0);
    $('classifyUncovered').hidden = !n;
    if (n) $('classifyUncovered').textContent = r.restored
      ? `导入的记录里仍有 ${n} 份没有被分到组（这是导出时保存的分类结果）`
      : `还有 ${n} 份没被评分代理分到同类组；软件不按分数猜分组，待评分代理交结果后显示`;
  }
  if ($('classifyFoot')) {
    $('classifyFoot').textContent = `${r.restored ? '分类来源：导入时保存的分类快照' : (r.source === 'classify-agent' || r.source === 'classify-agent-stale' ? '分类来源：评分代理判完后直接按得分点分组（难卷、尾卷单列）' : '分类来源：尚未收到评分代理的同类分组（不显示软件按分数猜测的粗分）')}。共 ${r.total || 0} 份，${r.groupCount || 0} 组。普通卷按「得分点 + 学生写法/错因 + 该点得分」归类；难卷、尾卷不并入普通得分点组。`;
  }
  const grid = $('classifyGrid');
  if (!grid) return;
  if (!sections.length) { grid.innerHTML = '<div class="pmeta">还没有可归类的卷。</div>'; return; }
  grid.innerHTML = sections.map(sec => `
    <div class="classify-sec">
      <div class="classify-sec-head"><b>${esc(sec.name)}</b>${sec.hint ? `<em class="classify-sec-hint">${esc(sec.hint)}</em>` : ''}<span>${sec.groupCount} 组 · 涉及 ${sec.total} 个作答</span></div>
      <div class="classify-sec-grid">
        ${sec.groups.map((g, gi) => {
          // 这里只显示**这一空**的得分，不显示整卷分：
          // 同一组本来就是「同一个空、同一种写法」，整卷分还混着别的空，看不出这一空给没给分。
          const isBlank = String(g.key || '') === '~';
          // 老师 09:34：一组里得分必须一致，卡片只说这一个得分点的分，不铺一长串 0 分/满分统计。
          const scoreVals = Object.keys(g.scores || {}).filter(k => k !== '—');
          const scoreVal = scoreVals.length === 1 ? scoreVals[0] : (g.pointScore != null ? String(g.pointScore) : '');
          const isSpecial = !!g.bucket;
          const sourceTag = isSpecial
            ? `<span class="classify-tag">${g.bucket === 'tail' ? '尾卷' : '难卷'}</span>`
            : `<span class="classify-tag">${g.source === 'grading-agent' ? '评分代理分组' : '子代理分组'}</span>`;
          const scoreTag = scoreVal && scoreVal !== '—'
            ? `<span class="${scoreVal === '0' ? 'classify-zero' : 'classify-tag'}">${isSpecial ? '整卷' : '该点'} ${esc(scoreVal)} 分</span>`
            : `<span class="classify-tag">${isSpecial ? '整卷未给分' : '该点未给分'}</span>`;
          const bits = [];
          if (isBlank) bits.push('这一空没写');
          if (g.sampleText) bits.push(`例：${String(g.sampleText).slice(0, 40)}`);
          // 组内分数不一致：这一组本来就是「同一空、同一写法」，理论上该同分。
          // 少数那几份要么 AI 判错，要么是这一组把不同写法并了——都该抽那一份看，
          // 而不是抽多数里那份（那份是对的，看了也看不出问题）。
          const pickNo = (g.inconsistent && (g.minorityNos || []).length) ? g.minorityNos[0] : g.sampleNo;
          const pickLabel = (g.inconsistent && (g.minorityNos || []).length)
            ? `看少数那份（${esc(simShortNo(pickNo))}）`
            : `${isSpecial ? '看一份' : '抽一份看'}（${esc(simShortNo(g.sampleNo))}）`;
          return `<div class="changed-card classify-card">
            <div class="classify-top"><b>${g.count} 份</b>${sourceTag}${scoreTag}${g.recheck ? `<span class="classify-tag">待复核 ${g.recheck}</span>` : ''}${g.inconsistent ? `<span class="classify-inc">同组不一致：${g.minority} 份 ${esc(String(g.minorityScore))} 分</span>` : ''}${g.blankScored ? `<span class="classify-inc">标为空白却有 ${g.blankScored} 份给分</span>` : ''}</div>
            <div class="classify-text"><span class="classify-kind">${esc(g.label || '')}</span></div>
            <div class="classify-meta">${esc(bits.join(' · '))}</div>
            <div class="changed-acts"><button class="btn tiny primary classify-pick" data-sk="${esc(sec.k)}" data-g="${gi}" data-no="${esc(pickNo)}">${pickLabel}</button></div>
          </div>`;
        }).join('')}
      </div>
    </div>`).join('');
}

function closeClassifyView() {
  const box = $('classifyView');
  if (box) box.hidden = true;
}

function unzoomChangedCard() {
  changedZoomNo = '';
  const card = document.querySelector('#changedGrid .changed-card.zoom');
  if (card) card.classList.remove('zoom');
  const bd = document.querySelector('#changedView .changed-backdrop');
  if (bd) bd.remove();
}

function renderChangedList() {
  const grid = $('changedGrid');
  if (!grid) return;
  const rejRows = rejectedRecords();
  const mode = changedMode === 'rejected' ? 'rejected' : 'changed';
  const rows = mode === 'rejected' ? rejRows.slice() : changedRecords().slice();
  grid.innerHTML = '';
  // 顶部两个切换：待看改分（AI 改的）/ 已退回（能撤回）
  const tabNew = document.querySelector('#changedTabs [data-mode="changed"]');
  const tabRej = $('changedTabRejected');
  if (tabNew) {
    tabNew.classList.toggle('on', mode === 'changed');
    tabNew.textContent = `待看改分 ${changedRecords().length} 份`;
    tabNew.classList.toggle('ghost', mode !== 'changed');
  }
  if (tabRej) {
    tabRej.hidden = !rejRows.length;
    tabRej.classList.toggle('on', mode === 'rejected');
    tabRej.classList.toggle('ghost', mode !== 'rejected');
    tabRej.textContent = `已退回 ${rejRows.length} 份（可撤回）`;
  }
  if ($('changedBar')) {
    $('changedBar').textContent = mode === 'rejected'
      ? '这些是你退回过的卷。退错了点卡片底部的「撤回这次退回」，分数和红框会原样恢复成 AI 改过的样子。'
      : CHANGED_BAR_TEXT;
    $('changedBar').classList.remove('flash-ok', 'flash-err');
  }
  // 待同步的排前面：还没写进网站的，才是老师真正需要瞄一眼的
  rows.sort((a, b) => {
    const rank = r => (r.recheckStale ? 0 : (r.siteSyncPending ? 1 : 2));
    return rank(a) - rank(b);
  });
  if ($('changedCount')) $('changedCount').textContent = String(rows.length);
  if ($('changedSub')) {
    const bits = [];
    if (mode === 'rejected') {
      bits.push('撤回后 AI 的改分会重新生效，并排进待同步');
    } else {
      const pending = rows.filter(r => r.siteSyncPending).length;
      const stale = rows.filter(r => r.recheckStale).length;
      const synced = rows.length - pending;
      if (pending) bits.push(`还没同步到网站 ${pending} 份`);
      if (synced) bits.push(`已同步 ${synced} 份`);
      if (stale) bits.push(`判例改过后要重判 ${stale} 份`);
    }
    $('changedSub').textContent = bits.length ? '（' + bits.join(' · ') + '）' : '';
  }
  rows.forEach(r => {
    const isRej = mode === 'rejected';
    const score = r.score == null ? null : Number(r.score);
    const ai = r.aiScore == null ? null : Number(r.aiScore);
    const rejFrom = r.rejectChangedFrom == null ? null : Number(r.rejectChangedFrom);
    const card = document.createElement('div');
    card.className = 'changed-card';
    card.dataset.no = String(r.no);
    const shot = document.createElement('div');
    shot.className = 'changed-shot';
    if (r.image || r.imageFile) {
      const im = document.createElement('img');
      im.src = r.image || '';
      im.alt = r.no + ' 原卷';
      shot.appendChild(im);
      if (!r.image) fillImageElement(im, r);
    } else {
      const none = document.createElement('div');
      none.className = 'changed-why';
      none.textContent = '这份没有保存原卷图';
      shot.appendChild(none);
    }
    const layer = document.createElement('div');
    layer.className = 'annotation-layer';
    shot.appendChild(layer);
    card.appendChild(shot);

    const meta = document.createElement('div');
    meta.className = 'changed-meta';
    const delta = isRej
      ? `<span class="changed-delta">已退回：AI 改的 ${rejFrom == null ? '—' : rejFrom} 分 → 现在 ${score == null ? '—' : score} 分</span>`
      : ((ai != null && score != null && ai !== score)
        ? `<span class="changed-delta">AI ${esc(String(ai))} 分 → 现在 ${esc(String(score))} 分</span>`
        : `<b>${esc(score == null ? '—' : String(score))} 分</b>`);
    // 已退回的卷，红框在退回时被作废了，这里画的是退回前那组，方便对照
    const boxesArr = isRej
      ? rejectBoxesOf(r)
      : (Array.isArray(r.annotations) ? r.annotations : []);
    const boxes = boxesArr.length;
    const tag = isRej
      ? '<span class="changed-tag stale">已退回</span>'
      : (r.recheckStale
        ? '<span class="changed-tag stale">待重判</span>'
        : (r.siteSyncPending ? '<span class="changed-tag pending">待同步</span>' : '<span class="changed-tag">已同步</span>'));
    const boxTag = boxes
      ? `<span class="changed-tag">${isRej ? '原红框' : '红框'} ${boxes} 处</span>`
      : '<span class="changed-tag">无红框</span>';
    meta.innerHTML = `<b>${esc(changedLabelOf(r))}</b>${delta}${tag}${boxTag}`;
    meta.title = `卷号 ${String(r.no)}${r.paperSecret ? `\n密号 ${r.paperSecret}` : ''}${r.paperTitle ? `\n${r.paperTitle}` : ''}`;
    card.appendChild(meta);

    const why = document.createElement('div');
    why.className = 'changed-why';
    if (isRej) {
      const at = String(r.rejectChangedAt || '').slice(0, 16).replace('T', ' ');
      why.textContent = `${at} 你退回了 AI 改的 ${rejFrom == null ? '—' : rejFrom} 分，现在按 AI 原分 ${score == null ? '—' : score} 分。撤回可以恢复成 AI 改的分数。`;
      why.title = why.textContent;
    } else {
      why.textContent = String(r.recheckWhy || r.reason || r.teacherComment || '按判例改分').slice(0, 120);
      why.title = String(r.recheckWhy || r.reason || '');
    }
    card.appendChild(why);

    const acts = document.createElement('div');
    acts.className = 'changed-acts';
    if (isRej) {
      // 撤回：把这次退回原样撤销（分数、红框、来源、AI 结论一起回来）
      const unBtn = document.createElement('button');
      unBtn.className = 'btn tiny changed-undo';
      unBtn.type = 'button';
      unBtn.dataset.undo = String(r.no);
      unBtn.textContent = `撤回这次退回（恢复成 ${rejFrom == null ? 'AI 改的' : rejFrom + ' 分'}）`;
      unBtn.title = '撤回后退回前的分数、红框、AI 复核结论都会回来，并排进待同步重写一次网站';
      acts.appendChild(unBtn);
    } else {
      // 驳回：单份退回 AI 原分（相当于老师亲手定分），顺手把这个分歧记成判例
      const rejBtn = document.createElement('button');
      rejBtn.className = 'btn tiny ghost changed-reject';
      rejBtn.type = 'button';
      rejBtn.dataset.reject = String(r.no);
      rejBtn.textContent = '这份不对，退回 AI 原分';
      rejBtn.title = `驳回这份改分：${score == null ? '—' : score} 分 → 退回 AI 原分 ${ai == null ? '—' : ai} 分，并把这次分歧记成判例`;
      acts.appendChild(rejBtn);
    }
    card.appendChild(acts);

    grid.appendChild(card);
    // 红框必须叠在原图上才能看出「分和框对不对得上」
    boxesArr.forEach((a, i) => {
      const d = document.createElement('div');
      d.className = 'annotation-box';
      d.style.left = (Number(a.x) || 0) + '%';
      d.style.top = (Number(a.y) || 0) + '%';
      d.style.width = (Number(a.w) || 0) + '%';
      d.style.height = (Number(a.h) || 0) + '%';
      d.textContent = annotationLabelOf(a, i);
      layer.appendChild(d);
    });
  });
}

// 驳回一份 AI 改的分：退回 AI 原分，并把这次分歧记成判例（AI 下次按老师的口径判）
// 只点一下，不弹二次确认——老师在抽看，流程不能比看一眼还重。
// 反馈必须在弹窗里面：提示条（toast）以前是 z-index 99，被 z-index 130 的弹窗整块盖住，
// 老师点了只看到「没反应」（2026-11-29 03:27 就是这么误会成按钮坏了）。
const CHANGED_BAR_TEXT = '点任意一份放大看红框和理由；觉得不对就点卡片底部的「退回 AI 原分」，AI 改的分不会自己变成老师分。';
function changedBarFlash(msg, isErr) {
  const bar = $('changedBar');
  if (!bar) return;
  bar.textContent = msg;
  bar.classList.remove('flash-ok', 'flash-err');
  bar.classList.add(isErr ? 'flash-err' : 'flash-ok');
  clearTimeout(changedBarFlash._t);
  changedBarFlash._t = setTimeout(() => {
    bar.textContent = CHANGED_BAR_TEXT;
    bar.classList.remove('flash-ok', 'flash-err');
  }, 6000);
}

async function rejectChangedScore(no, btn) {
  if (!no) return;
  if (!window.api.sessionRejectChange) { toast('当前版本不支持驳回，请更新软件', true); return; }
  const recs = (currentSession && currentSession.records) || [];
  const rec = recs.find(r => String(r.no) === String(no)) || {};
  const oldScore = rec.score == null ? '—' : rec.score;
  const aiScore = rec.aiScore == null ? '—' : rec.aiScore;
  if (btn) { btn.disabled = true; btn.textContent = '驳回中…'; }
  changedBarFlash(`正在退回 ${changedLabelOf(rec)}…（${oldScore} 分 → AI 原分 ${aiScore} 分）`, false);
  let r;
  try { r = await window.api.sessionRejectChange({ no, why: '抽看后驳回 AI 改分' }); }
  catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
  finally { if (btn) { btn.disabled = false; btn.textContent = '这份不对，退回 AI 原分'; } }
  if (!r || !r.ok) {
    changedBarFlash(`没能退回：${(r && r.error) || '未知原因'}`, true);
    toast((r && r.error) || '驳回失败', true);
    return;
  }
  unzoomChangedCard();       // 放大态指向的是旧卡片节点，列表重建前先收回
  await refreshSession();
  renderChangedList();
  const tail = r.needWrite
    ? '；这份已经写进网站了，同步时会把分改回去'
    : '；网站还是原分，不用再同步这份';
  const staleN = Number((currentView && currentView.caseStale) || 0);
  const msg = `已退回 ${changedLabelOf(rec)}：${oldScore} 分 → AI 原分 ${aiScore} 分${tail}`
    + (staleN ? `；另外 ${staleN} 份同类改分会按新判例重判` : '');
  changedBarFlash(msg + '　退错了点上面「已退回」标签就能撤回', false);   // 弹窗内反馈，一定看得见
  toast(msg);
}

// 撤回一次退回：分数、红框、AI 复核结论一起回来
async function undoRejectedScore(no, btn) {
  if (!no) return;
  if (!window.api.sessionRejectUndo) { toast('当前版本不支持撤回，请更新软件', true); return; }
  const recs = (currentSession && currentSession.records) || [];
  const rec = recs.find(r => String(r.no) === String(no)) || {};
  if (btn) { btn.disabled = true; btn.textContent = '撤回中…'; }
  changedBarFlash(`正在撤回 ${changedLabelOf(rec)} 的退回…`, false);
  let r;
  try { r = await window.api.sessionRejectUndo({ no }); }
  catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
  finally { if (btn) { btn.disabled = false; } }
  if (!r || !r.ok) {
    changedBarFlash(`没能撤回：${(r && r.error) || '未知原因'}`, true);
    toast((r && r.error) || '撤回失败', true);
    return;
  }
  await refreshSession();
  if (!rejectedRecords().length) changedMode = 'changed';
  renderChangedList();
  const bits = [`已撤回 ${changedLabelOf(rec)} 的退回：分数恢复成 ${r.score} 分`];
  if (r.restoredBoxes) bits.push(`红框恢复 ${r.restoredBoxes} 处`);
  if (r.clearedStale) bits.push(`收回了 ${r.clearedStale} 份「待重判」`);
  bits.push('这份会重新排进待同步');
  changedBarFlash(bits.join('；'), false);
  toast(bits.join('；'));
}

function zoomChangedCard(card) {
  if (!card) return;
  if (card.classList.contains('zoom')) { unzoomChangedCard(); return; }
  unzoomChangedCard();
  const bd = document.createElement('div');
  bd.className = 'changed-backdrop';
  bd.addEventListener('click', unzoomChangedCard);
  $('changedView').appendChild(bd);
  card.classList.add('zoom');
  changedZoomNo = card.dataset.no || '';
}


function markAllViewed() {
  const items = (currentView && currentView.gate && currentView.gate.items) || [];
  items.forEach(i => viewedItems.add(i.no));
  closeBatchView();
  renderSession();
  toast(`本轮 ${items.length} 份原卷已标记查看，可直接核对或改分`);
}

function samePaperNo(a, b) {
  const x = String(a == null ? '' : a).trim();
  const y = String(b == null ? '' : b).trim();
  if (!x || !y) return false;
  if (x === y) return true;
  if (/^\d+$/.test(x) && /^\d+$/.test(y)) return Number(x) === Number(y);
  return false;
}

// 主进程落盘时会把 data:image 原图压成短指纹，避免每份卷把整张 base64 重复写进 session.json；
// 同一张完整原图和旧记录里的指纹必须归一成同一个值，身份比对才不受落盘优化影响。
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

function normPaperUrl(u) {
  const s = paperUrlFingerprint(String(u || '').trim().split('#')[0]);
  if (!s) return '';
  if (/^data:image\/[\w+.-]+;fingerprint,/i.test(s)) return s;
  try {
    const x = new URL(s, window.location.href);
    // 只比「哪张扫描图 + 哪个裁剪区域」：签名、Expires、security-token 每次刷新都会变，
    // 把它们算进去会导致同一份卷的旧记录 URL 永远对不上新读到的 URL（实测 414609268）。
    const proc = x.searchParams.get('x-oss-process') || '';
    const crop = (proc.match(/crop[^/]*/i) || [''])[0];
    return x.pathname + (crop ? '|' + crop : '');
  } catch { return s; }
}

function paperUrlMatches(rec, paper) {
  const a = normPaperUrl(rec && rec.paperUrl);
  const b = normPaperUrl(paper && paper.url);
  if (!a || !b) return true;
  return a === b;
}

// 原图指纹：不认 URL、不认文件字节，认「看起来是不是同一张图」。
// 网站换 token 后同一张图会重新压缩；只比 base64 会漏，所以用 17×16 灰度 dHash（256 位）。
async function imageFingerprint(dataURL) {
  const src = String(dataURL || '');
  if (!src) return '';
  const img = await new Promise((resolve, reject) => {
    const i = new Image();
    i.onload = () => resolve(i);
    i.onerror = reject;
    i.src = src;
  });
  const w = 17, h = 16;
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  const cx = cv.getContext('2d');
  cx.drawImage(img, 0, 0, w, h);
  const px = cx.getImageData(0, 0, w, h).data;
  const gray = [];
  for (let i = 0; i < px.length; i += 4) gray.push(0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2]);
  let bits = '';
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w - 1; x++) bits += gray[y * w + x] > gray[y * w + x + 1] ? '1' : '0';
  }
  return bits;
}

function hammingBits(a, b) {
  if (!a || !b || a.length !== b.length) return 999;
  let d = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) d++;
  return d;
}

// 同一张卷：先比原始 base64（最快），再比 dHash。不同卷实测距离通常 >30，同卷重编码 ≤12。
async function samePaperImage(a, b) {
  const da = String(a || ''), db = String(b || '');
  if (!da || !db) return false;
  const ba = da.includes(',') ? da.split(',')[1] : da;
  const bb = db.includes(',') ? db.split(',')[1] : db;
  if (ba && ba === bb) return true;
  try {
    const [fa, fb] = await Promise.all([imageFingerprint(da), imageFingerprint(db)]);
    return hammingBits(fa, fb) <= 12;
  } catch (e) {
    return false;
  }
}

// 网站首次进入阅卷页会弹「阅卷小提示」，自动点「不再提示」，不留给老师操作
const SITE_DISMISS_TIP_CODE = `(() => {
  const ns = Array.from(document.querySelectorAll('button,a,span,div'));
  const b = ns.find(n => {
    const t = (n.innerText || n.value || '').replace(/\\s/g, '');
    return t === '不再提示' && n.offsetParent !== null;
  });
  if (b) { b.click(); return { ok: true, text: b.innerText }; }
  return { ok: false };
})()`;

async function dismissSiteTips() {
  try { await window.api.siteEval(SITE_DISMISS_TIP_CODE); } catch (e) {}
}

function fmtSiteTime(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false
  }).formatToParts(d);
  const p = {};
  parts.forEach(x => { if (x.type !== 'literal') p[x.type] = x.value; });
  return `${p.year}/${p.month}/${p.day} ${Number(p.hour)}:${p.minute}`;
}

async function siteEvalSafe(code) {
  try { return await window.api.siteEval(code); }
  catch (e) { return { ok: false, error: e.message }; }
}

// 回评面板可能在任务列表/其它阅卷页不存在；先自动回到当前任务，再找「回评」按钮。
// F272（老师 2026-12-10 01:47 真站确认：判完24题后有"已完成阅卷任务"弹窗挡着、回评入口在答题卡页顶部但被挡）：
// F234 主流程里本就有针对性关这个弹窗的逻辑，但读回评表(ensureReviewPanel)用的是 F243 通用关法
// （只认 ×/不再提示），关不掉"已完成阅卷任务"弹窗→诊断 modal-close closed:0 clicked:0→回评表读到0行。
// 抽成公共函数，ensureReviewPanel 每轮先调它关掉判完弹窗，回评入口就露出来了（老师确认"留在本页、原位置"）。
async function closeFinishModalIfAny() {
  try {
    const r = await siteEvalSafe(`(() => {
      const vis = n => !!(n && n.offsetParent !== null);
      const txt = document.body.innerText || '';
      if (!/已完成阅卷任务|老师您辛苦|易错点描述/.test(txt)) return { ok:false, found:false };
      // 只关"已完成阅卷任务"这个 modal，不碰其它、不点"返回任务列表"（留在本页）
      const modals = Array.from(document.querySelectorAll('.modal.in, .modal.show, [role=dialog]')).filter(vis)
        .filter(m => /已完成阅卷任务|老师您辛苦|易错点/.test(m.innerText || ''));
      const closeOne = m => {
        const c = Array.from(m.querySelectorAll('[data-dismiss=modal],.close,button,a,span'))
          .find(n => vis(n) && (/^×$|^✕$|^X$|^关闭$/.test((n.innerText||'').trim()) || n.getAttribute('data-dismiss')==='modal'));
        if (c) { c.click(); return true; }
        return false;
      };
      // F348（老师18:18「是不是有两个弹窗」）：一些情况下"易错点描述"+"阅卷小提示"两个叠加，
      // 旧 some() 只关第一个就返回→第二个还挡着→每轮关一个→网站再弹→死循环(诊断18次closed:true)。
      // 改成遍历全关，一轮关干净；记录总数和关掉数便于诊断。
      let closedN = 0;
      for (const m of modals) { if (closeOne(m)) closedN++; }
      const closed = closedN > 0;
      if (!closed) {
        const x = Array.from(document.querySelectorAll('button,a,span,div')).find(n =>
          vis(n) && /^×$|^✕$/.test((n.innerText||'').trim()) && /已完成阅卷任务|老师您辛苦/.test((n.closest('.modal,[role=dialog]')||document.body).innerText||''));
        if (x) { x.click(); closedN++; }
      }
      try { if (typeof jQuery !== 'undefined' && jQuery.fn.modal) jQuery('.modal.in,.modal.show').modal('hide'); } catch (e) {}
      return { ok:true, found:true, closed: closedN > 0, modalN: modals.length, closedN };
    })()`);
    if (r && r.value && r.value.found) {
      try { window.api.tailDiagWrite('reconcile-close-finish-modal', { closed: !!(r.value.closed), modalN: r.value.modalN, closedN: r.value.closedN }); } catch (e) {}
      await sleep(600);
      return true;
    }
  } catch (e) {}
  return false;
}

// F273 诊断（老师"还是读不出"）：第一次调用时把页面真实 DOM dump 到诊断文件——
// 当前所有可见 modal 的文字/按钮、回评面板和回评按钮的实际情况。点一次就能定位，不再猜。
let _reviewPanelDumpDone = false;
async function dumpReviewPanelDomOnce() {
  if (_reviewPanelDumpDone) return;
  _reviewPanelDumpDone = true;
  try {
    // F274：软件重启后受控窗口可能没重建（诊断铁证"受控窗口未打开"）→ 读回评表全是空。
    // 探测到窗口没开就用 openGradingSite 重建（它内部 ensureGradingWin + loadURL），再往下 dump/读。
    let probe = await siteEvalSafe('(()=>location.pathname)()');
    if (probe && probe.ok === false && /受控窗口未打开|未打开/.test(String(probe.error || ''))) {
      try {
        const site = (cfg && cfg.siteUrl) || '';
        await window.api.openGradingSite(site);
        for (let w = 0; w < 8; w++) { await sleep(500); probe = await siteEvalSafe('(()=>location.pathname)()'); if (probe && probe.ok) break; }
        try { window.api.tailDiagWrite('reconcile-window-reopened', { site, ok: !!(probe && probe.ok), path: probe && probe.value }); } catch (e) {}
      } catch (e) { try { window.api.tailDiagWrite('reconcile-window-reopen-fail', { error: String(e && e.message || e) }); } catch (e2) {} }
    }
    const r = await siteEvalSafe(`(() => {
      const vis = n => !!(n && n.offsetParent !== null);
      // 所有可见 modal / dialog 的文字与按钮
      const modals = Array.from(document.querySelectorAll('.modal,[role=dialog],.layui-layer,[class*=dialog]'))
        .filter(vis).filter(m => getComputedStyle(m).display !== 'none')
        .slice(0, 8).map(m => ({
          cls: (m.className || '').toString().slice(0, 120),
          text: (m.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 300),
          buttons: Array.from(m.querySelectorAll('button,a,span,[data-dismiss]')).filter(vis)
            .slice(0, 20).map(b => ((b.innerText || '').trim() || b.getAttribute('data-dismiss') || b.className || '').slice(0, 60))
        }));
      // body 里跟"完成/辛苦/回评/阅卷"相关的文字片段
      const body = (document.body.innerText || '').replace(/\\s+/g, ' ');
      const hints = [];
      for (const kw of ['已完成','辛苦','回评','阅卷任务','易错']) {
        const i = body.indexOf(kw);
        if (i >= 0) hints.push(kw + ':' + body.slice(Math.max(0,i-20), i+60));
      }
      // 回评入口按钮：所有含"回评"的可见元素
      const reviewBtns = Array.from(document.querySelectorAll('a,button,span,div,li'))
        .filter(vis).filter(n => /回评/.test((n.innerText||'')))
        .slice(0, 15).map(n => ({ tag:n.tagName, text:(n.innerText||'').replace(/\\s+/g,' ').trim().slice(0,40), onclick:(n.getAttribute('onclick')||'').slice(0,80), cls:(n.className||'').toString().slice(0,60) }));
      const panel = document.getElementById('reviewPanel');
      return { ok:true, path:location.pathname, modals, hints, reviewBtns,
        reviewPanelExists: !!panel, reviewPanelVisible: !!(panel && vis(panel) && getComputedStyle(panel).display !== 'none'),
        reviewTabRows: document.querySelectorAll('#reviewTab tbody tr').length };
    })()`);
    try { window.api.tailDiagWrite('reconcile-dom-dump', r && r.value ? r.value : { raw: r }); } catch (e) {}
  } catch (e) { try { window.api.tailDiagWrite('reconcile-dom-dump', { error: String(e && e.message || e) }); } catch (e2) {} }
}

async function ensureReviewPanel() {
  // F302（老师诊断包「接管顺序有问题」：新建向导期间旧回评任务还在关弹窗/开面板、闪5秒）：
  // 向导期间把网站让给向导——回评面板是本轮批改/复核的收尾操作，新任务开始时不该再碰网站。
  // 放弃只影响"打开面板"（不改任何分数、不丢已录成绩），调用方 siteReviewRescore 会报失败。
  if (newTaskWizard || siteAwaitTeacherStart) {
    try { window.api.tailDiagWrite('F302-ensureReviewPanel-skip', { newTaskWizard, siteAwaitTeacherStart }); } catch (e) {}
    return { ok: false, error: '新建任务向导期间不打开回评面板（旧任务收尾已停）' };
  }
  await dumpReviewPanelDomOnce();
  for (let i = 0; i < 4; i++) {
    // F349（老师18:21截图）：受控窗口停在"完成任务"弹窗关掉后的空白页(bodyLen=249、无工具栏/回评按钮)，
    // 正常阅卷页 bodyLen 上万且有"下载图片/帮助/回评/设置"工具栏。空白页上找不到回评按钮→死循环。
    // 检测到空白页就强制 ensureSiteOpen(true)：退出到 /mark/ → 重登 → 重进阅卷页，恢复正常页面。
    try {
      const blank = await siteEvalSafe(`(() => {
        const len = (document.body && document.body.innerText || '').replace(/\\s+/g,'').length;
        const hasBar = /下载图片|异常卷提交|回评|设置/.test(document.body ? document.body.innerText : '');
        return { ok:true, len, hasBar, path: location.pathname };
      })()`);
      const bv = blank && blank.value;
      if (bv && bv.ok && bv.len < 500 && !bv.hasBar && i < 2) {
        try { window.api.tailDiagWrite('reconcile-blank-page-recover', { len: bv.len, path: bv.path, i }); } catch (e) {}
        try { await ensureSiteOpen(true); } catch (e) {}
        await sleep(1200);
      }
    } catch (e) {}
    // F272：每轮先关掉"已完成阅卷任务"弹窗（挡住答题卡页顶部的回评入口）
    await closeFinishModalIfAny();
    // F243（老师三张截图：判完弹"赐稿点描述"+"阅卷小提示"两个叠加弹窗，挡住右上角回评入口）：
    // 每轮先关掉所有可见 modal（点× / 不再提示 / jQuery modal hide），再找回评按钮。
    // 关弹窗只点关闭控件，绝不点"提交/返回任务列表"（那会改网站数据/离页）。
    const modalClose = await siteEvalSafe(`(() => {
      const vis = n => !!(n && n.offsetParent !== null);
      const modals = Array.from(document.querySelectorAll('.modal,[role=dialog]')).filter(vis)
        .filter(m => getComputedStyle(m).display !== 'none');
      let clicked = 0;
      for (const m of modals) {
        // 内层"阅卷小提示"有"不再提示"和×；外层"赐稿点描述"只有×
        const closeBtn = Array.from(m.querySelectorAll('[data-dismiss=modal],.close,button,a,span'))
          .find(n => vis(n) && (/^(×|✕|X)$/.test((n.innerText||'').trim()) || (n.innerText||'').trim()==='不再提示'));
        if (closeBtn) { closeBtn.click(); clicked++; continue; }
        try { if (typeof jQuery !== 'undefined' && jQuery.fn.modal) jQuery(m).modal('hide'); clicked++; } catch (e) {}
      }
      return { ok:true, closed: modals.length, clicked };
    })()`);
    try { window.api.tailDiagWrite('reconcile-modal-close', { i, closed: modalClose && modalClose.value && modalClose.value.closed, clicked: modalClose && modalClose.value && modalClose.value.clicked }); } catch (e) {}
    const r = await siteEvalSafe(`(() => {
      const panel = document.getElementById('reviewPanel')
        || Array.from(document.querySelectorAll('[id]')).find(n => /review/i.test(n.id) && /panel/i.test(n.id) && n.offsetParent !== null);
      const visible = !!panel && getComputedStyle(panel).display !== 'none';
      const rowCount = document.querySelectorAll('#reviewTab tbody tr').length;
      // 网站必须用真实「回评」按钮打开：Mark.showReview() 不带参数会初始化出空 DataTable
      const all = Array.from(document.querySelectorAll('a,button,span,div,li'));
      const realBtn = all.find(n => n.offsetParent !== null && /Mark\\.showReview\\(/.test(n.getAttribute('onclick') || ''));
      const textBtn = !realBtn && all.find(n => {
        const t = (n.innerText || '').replace(/\\s+/g, '').trim();
        return n.offsetParent !== null && t && t.length <= 10
          && (/^(回评|查看回评|回评记录|批阅记录)$/.test(t)
            || (t.includes('回评') && !/待回评|已回评|回评意见/.test(t)));
      });
      if (visible && rowCount > 0) return { ok:true };
      if (realBtn) { realBtn.click(); return { ok:true, opened:true, by:'real-button', text:(realBtn.innerText||'').trim() }; }
      if (textBtn) { textBtn.click(); return { ok:true, opened:true, by:'button', text:(textBtn.innerText||'').trim() }; }
      if (typeof Mark !== 'undefined' && typeof Mark.showReview === 'function') {
        // 最后兜底：从页面已有 onclick 里解析网站自己传的参数
        const html = document.documentElement.outerHTML;
        const mm = html.match(/Mark\\.showReview\\(\\s*(['"])(.*?)\\1\\s*,\\s*(['"])(.*?)\\3/);
        if (mm) { Mark.showReview(mm[2], mm[4]); return { ok:true, opened:true, by:'Mark.showReview(args)' }; }
        Mark.showReview();
        return { ok:true, opened:true, by:'Mark.showReview' };
      }
      return { ok:false, error:'未找到回评面板或回评按钮', href:location.href };
    })()`);
    if (r && r.ok && r.value && r.value.ok) {
      // 原来固定 sleep 1200ms：假站/真站记录行常常 300ms 就渲染好了，白等近 1 秒。
      // 改成 250ms 一查、查满 1200ms 为止：快就快走，慢的时候总等待不变，不牺牲正确性。
      let rows = 0;
      for (let w = 0; w < 5; w++) {
        const check = await siteEvalSafe(`(() => {
          const panel = document.getElementById('reviewPanel')
            || Array.from(document.querySelectorAll('[id]')).find(n => /review/i.test(n.id) && /panel/i.test(n.id) && n.offsetParent !== null);
          const rows = document.querySelectorAll('#reviewTab tbody tr').length;
          return { ok: !!panel && getComputedStyle(panel).display !== 'none' && rows > 0, rows };
        })()`);
        rows = Math.max(0, Number(check && check.value && check.value.rows) || 0);
        if (check && check.ok && check.value && check.value.ok) return { ok:true, rows };
        // 最后一份还没出记录就别再睡满 250ms，直接落到外层重试（siteClickTask 再点一次任务）
        if (w < 4) await sleep(250);
      }
    }
    if (i < 3) {
      try { await siteClickTaskForCurrent(); } catch (e) {}
      await sleep(1600);
    }
  }
  return { ok: false, error: '未找到回评面板或回评按钮（记录列表仍为空）' };
}

// 回评记录定位：密号 → 批改时间 → 目标分/AI 原分/旧分 → 逐张点开答题卡比对卷号/密号/原图地址。
// 只认批阅记录表 #reviewTab 的数据行；DataTables 默认 15 行一页，先展开全部再找，避免误点页面上的其他表格。
const REVIEW_ROW_SELECTOR = '#reviewTab tbody tr';

async function locateReviewRow(secret, time, rec, targetScore) {
  const rowsExpr = `Array.from(document.querySelectorAll('#reviewTab tbody tr')).filter(tr => tr.querySelector('td'))`;
  // 分页会隐藏目标记录：用网站自己的 DataTables API 展开全部；兼容没有 DataTables 的站点
  const prep = await siteEvalSafe(window.SiteControlReview.scripts.prepareReviewTable());
  let count = Math.max(0, Number(prep && prep.value && prep.value.count) || 0);
  for (let w = 0; w < 12 && !count; w++) {
    const c = await siteEvalSafe(`(() => ${rowsExpr}.length)()`);
    count = Math.max(0, Number(c && c.value) || 0);
    if (count > 0) break;
    await sleep(300);
  }
  if (!count) {
    return { ok: false, error: '回评记录列表为空或未能识别批阅记录表，请确认已点开网站「回评」', rows: 0 };
  }

  // 回评列表是**分页**的（实测一页 15 条 × 31 页；`page.len(-1)` 有时生效有时不生效），
  // 目标那一行大概率不在当前页。认行规则不变（密号 = 行 id `row_<密号>`），
  // 这里只是先把那一页翻出来 —— 否则「行找不到」会被误报成「网页未显示对应密号」。
  // 注意：密号不在 id 里时**不能马上判「不在列表」**。网站的回评表是「先有 0 分提交、后有这一行」，
  // 有时 0 分落地比回评晚几十秒；这一次找不到，下一次（或按提交时间前后找）就能找到。
  // 所以这里只记 `secretMissing`，继续走「提交时间 → 分数 → 逐张比对原卷」的兜底。
  let secretMissing = false;
  if (secret && !(await siteEvalSafe(`(() => !!document.getElementById(${JSON.stringify('row_' + secret)}))()`))?.value) {
    const flipped = await siteEvalSafe(`(() => {
      const secret = ${JSON.stringify(secret)};
      const jq = window.jQuery;
      if (!jq || !jq('#reviewTab').DataTable) return { ok:false, reason:'no-datatable' };
      const dt = jq('#reviewTab').DataTable();
      let info = dt.page.info();
      // 先试着一次全展开；不行就一页页翻，翻到那一份为止
      try { if (info.pageSize > 0 && info.pages > 1) { dt.page.len(-1).draw(false); } } catch (e) {}
      if (document.getElementById('row_' + secret)) return { ok:true, by:'len-all' };
      info = dt.page.info();
      const pages = Math.max(1, Number(info.pages) || 1);
      for (let i = 0; i < pages; i++) {
        dt.page(i).draw(false);
        if (document.getElementById('row_' + secret)) return { ok:true, by:'page', page:i, pages };
      }
      return { ok:false, reason:'not-in-list', pages };
    })()`);
    const fv = flipped && flipped.value;
    if (fv && fv.ok) await sleep(500);
    else secretMissing = true;
  }

  const scoreSet = [...new Set([targetScore, rec && rec.aiScore, rec && rec.score]
    .map(v => Number(v)).filter(v => Number.isFinite(v)))]
    // 0 分不能当兜底线索：回评列表里 0 分一大片，按 0 分筛必然挑中别人那一行。
    .filter(v => Math.abs(v) > 1e-6);
  // 同分多行时，用卷号/密号再筛一次，避免点错人
  const hints = [...new Set([rec && rec.paperTitle, rec && rec.no]
    .map(v => String(v || '').trim()).filter(v => v && v.length <= 40))];
  // 反推：会话里其它卷已经占用的密号先排除。回评表里同分钟、同分的行很多，
  // 「不是已知任何一份」本身就是一条很强的线索；剩下的再用原图指纹确认。
  // 注意要把「这一份自己」排除在排除名单之外，否则候选会被自己挤掉。
  const selfSecret = String((rec && (rec.paperSecret || rec.secret)) || '').trim();
  const knownSecrets = [...new Set((((typeof currentSession !== 'undefined' && currentSession) || {}).records || [])
    .map(r => String((r && r.paperSecret) || '').trim())
    .filter(s => s && s !== selfSecret))];

  // 密号能在 id 里找到时，先用「密号 → 提交时间 → 分数」快速认行。
  // 密号不在 id 里时不能拿「时间/分数」直接点第一行：同分、同分钟的行很多，必须点开比对原卷，
  // 所以下面会先按提交时间前后 5 分钟圈出候选，再逐张比对卷号/密号/原图地址。
  if (!secretMissing) {
    const fast = await siteEvalSafe(`(() => {
    const secret = ${JSON.stringify(secret)};
    const time = ${JSON.stringify(time)};
    const scoreSet = ${JSON.stringify(scoreSet)};
    const hints = ${JSON.stringify(hints)};
    const norm = s => String(s || '').replace(/\\s+/g, '').replace(/[-/]/g, '');
    // 分值列必须按表头定位；直接扫所有单元格会把「序号 003」误当成 3 分
    const ths = Array.from(document.querySelectorAll('#reviewTab thead th'));
    let scoreIdx = ths.findIndex(th => /分值|分数|得分/.test((th.innerText || '')));
    if (scoreIdx < 0) scoreIdx = 1;
    const scoreOf = tr => {
      const c = (tr.cells || [])[scoreIdx];
      if (!c) return null;
      const m = /^\\s*(\\d+(?:\\.\\d+)?)\\s*分?\\s*$/.exec((c.innerText || '').trim());
      return m ? Number(m[1]) : null;
    };
    const rows = ${rowsExpr};
    let cand = [];
    if (secret) cand = rows.filter(tr => tr.id === 'row_' + secret || norm(tr.innerText).includes(norm(secret)));
    if (!cand.length && time) {
      cand = rows.filter(tr => Array.from(tr.cells || []).some(c => norm(c.innerText).includes(norm(time))));
    }
    if (!cand.length && time) {
      const hm = ((time.match(/(?:^|\\s)(\\d{1,2}:\\d{2})/) || [])[1]) || time.slice(-5);
      cand = rows.filter(tr => Array.from(tr.cells || []).some(c => String(c.innerText || '').includes(hm)));
    }
    if (!cand.length && scoreSet.length) {
      cand = rows.filter(tr => scoreSet.some(v => Math.abs(scoreOf(tr) - v) < 1e-6));
    }
    if (cand.length > 1 && scoreSet.length) {
      const sc = cand.filter(tr => scoreSet.some(v => Math.abs(scoreOf(tr) - v) < 1e-6));
      if (sc.length) cand = sc;
    }
    if (cand.length > 1 && hints.length) {
      const hi = cand.filter(tr => hints.some(h => norm(tr.innerText).includes(norm(h))));
      if (hi.length) cand = hi;
    }
    const row = cand[0] || null;
    if (!row) return { ok:false, error:'未在批阅记录列表中按密号/时间/分数找到对应记录', rows:rows.length };
    // 回评表可能滚到很下面：先滚到可视区，再用真实鼠标事件点，
    // 单靠 row.click() 在某些行上不触发（实测过：行找到了、卷没打开，后面被密号校验拦下）
    try { row.scrollIntoView({ block: 'center' }); } catch (e) {}
    try {
      for (const t of ['mousedown', 'mouseup', 'click']) {
        row.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window }));
      }
    } catch (e) {}
    return { ok:true, by:'fast', rowId:row.id, candidates:cand.length, cells:Array.from(row.cells || []).map(c => (c.innerText || '').trim()) };
  })()`);
    if (fast && fast.ok && fast.value && fast.value.ok) return fast.value;
  }

  // 密号不在 id 里：按提交时间前后 5 分钟圈候选。圈不到就直接如实说「当初 0 分没提交成功」，
  // 别再扫 499 行、也别再说成「网页未显示对应密号」—— 老师看不懂。
  let order = null;
  if (secretMissing) {
    const picked = await siteEvalSafe(`(() => {
      const rows = ${rowsExpr};
      const time = ${JSON.stringify(time)};
      const known = new Set(${JSON.stringify(knownSecrets)});
      const t0 = Date.parse(String(time || '').replace(/-/g, '/'));
      const near = [];
      rows.forEach((tr, i) => {
        const id = String(tr.id || '').replace(/^row_/, '');
        if (known.has(id)) return; // 已被会话里别的卷占用，不可能是这一份
        const cells = Array.from(tr.cells || []).map(c => (c.innerText || '').trim());
        // 不靠正则认时间：日期可能写成 2026/11/29 或 2026-11-29，长度 + Date.parse 更稳
        const cell = cells.find(x => x.length >= 16 && x.indexOf(':') > 0 && Number.isFinite(Date.parse(x.replace(/-/g, '/'))));
        if (!cell) return;
        const t = Date.parse(cell.replace(/-/g, '/'));
        if (Number.isFinite(t) && Number.isFinite(t0) && Math.abs(t - t0) <= 5 * 60000) near.push({ i, d: Math.abs(t - t0) });
      });
      // 离提交时间最近的先看，少点几张图
      near.sort((a, b) => a.d - b.d);
      return { ok: true, near: near.map(x => x.i), total: rows.length };
    })()`);
    const pv = picked && picked.value;
    const near = (pv && Array.isArray(pv.near)) ? pv.near : [];
    if (!near.length) {
      return {
        ok: false,
        noRow: true,
        rows: count,
        error: `密号 ${secret || '(空)'} 不在批阅记录里，提交时间 ${time || '(空)'} 前后 5 分钟也没有记录`
          + `（共 ${count} 条）—— 这份当初的 0 分没有提交成功，网站没有它可改`
      };
    }
    order = near;
  } else {
    order = Array.from({ length: count }, (_, i) => i);
  }

  for (const i of order) {
    const click = await siteEvalSafe(`(() => {
      const tr = ${rowsExpr}[${i}];
      if (!tr) return { ok:false };
      tr.click();
      return { ok:true, rowId:tr.id, cells:Array.from(tr.cells || []).map(c => (c.innerText || '').trim()) };
    })()`);
    if (!(click && click.ok && click.value && click.value.ok)) continue;
    // 反推第二道：万一候选里混进了别的卷已占用的密号，直接跳过，绝不点开改分
    const rowSecret = String(click.value.rowId || '').replace(/^row_/, '');
    if (rowSecret && knownSecrets.includes(rowSecret)) continue;
    // 点行后只留很短的渲染时间；下面还会用卷号/密号/原卷图三重校验，不靠加长 sleep 保正确。
    await sleep(200);
    let paper = null;
    try { paper = await window.api.siteReadPaper(); } catch (e) { paper = null; }
    if (!paper || !paper.ok) continue;
    const sameNo = !!rec && !!paper.no && String(paper.no) === String(rec.no);
    const sameSecret = !!secret && String(paper.secret || '') === secret;
    const sameUrl = !!rec && !!paper.url && paperUrlMatches(rec, paper);
    let sameImg = false;
    // 真比对图片本身：URL 路径/裁剪区域相同也可能因为网站重发而换图，
    // 原图指纹（dHash）才是「同一张卷」的直接证据；候选行一律验一次。
    if (rec && (rec.image || rec.imageFile)) {
      try {
        const local = rec.image || await recordImage(rec);
        const im = await window.api.siteImage();
        if (local && im && im.ok && im.dataURL) sameImg = await samePaperImage(local, im.dataURL);
      } catch (e) {}
    }
    if (sameNo || sameSecret || sameUrl || sameImg) {
      return {
        ...click.value,
        by: sameImg ? 'paper-image' : 'paper',
        index: i,
        candidates: order.length,
        paperNo: paper.no,
        secret: paper.secret || '',
        imageMatched: sameImg
      };
    }
  }
  return { ok: false, error: `未在批阅记录列表中找到对应记录（已逐张比对 ${order.length} 份答题卡）`, rows: count };
}

// 走网站自带的「回评」：打开批阅记录列表 → 按密号/时间定位记录 → 改分提交 → 关闭回评
// 教师只需在软件核对页填分，全程不弹任何窗口
// F353：skipOpen=true 时跳过开头的 ensureSiteOpen——批处理(offlineRescoreBatch)开头已整体恢复过，
// 每份再调会在"关掉回评面板后的空白页"误判掉线、走8秒全流程重登重进，导致每份回评慢到不可用。
// 回评提交后回读：只看网站回评表同一行的分值。点击提交只代表按钮被点过，不代表分数已经落库；
// 这里必须等到目标分真的出现在这一行里，调用方才允许记“已提交”（真站判据见 recheck-submit-score.mjs）。
async function readReviewScoreSnapshot(rowId, readAheadSecrets) {
  const id = String(rowId || '').trim();
  if (!id) return { found: false, nextRows: {} };
  const nextSecrets = Array.isArray(readAheadSecrets) ? readAheadSecrets.map(x => String(x || '').trim()).filter(Boolean) : [];
  // 只读当前活 DOM 的一行；不依赖固定 sleep，也不把点击提交当成已落库。
  const r = nextSecrets.length
    ? await siteEvalSafe(window.SiteControlReview.scripts.readRowAndNeighbors(id, nextSecrets))
    : await siteEvalSafe(window.SiteControlReview.scripts.readRowScore(id));
  const v = r && r.value;
  if (v && v.found) return { found: true, score: v.score, raw: v.raw, nextRows: v.nextRows || {} };
  return { found: false, nextRows: (v && v.nextRows) || {} };
}
async function waitReviewScoreAfterSubmit(rowId, wantScore, timeoutMs, readAheadSecrets) {
  const id = String(rowId || '').trim();
  const wantN = Number(wantScore);
  if (!id || !Number.isFinite(wantN)) return { ok: false, found: false, error: '缺少回评行号或目标分' };
  const nextSecrets = Array.isArray(readAheadSecrets) ? readAheadSecrets.map(x => String(x || '').trim()).filter(Boolean) : [];
  const deadline = Date.now() + Math.max(800, Number(timeoutMs) || 4000);
  let tries = 0;
  let last = null;
  while (Date.now() < deadline) {
    await sleep(tries === 0 ? 350 : 250);
    tries++;
    // 回读当前行时顺手查下一份的目标行是否已经在同一个回评表 DOM 里：
    // 只读、同一个页面线程的一次往返，不翻页不改表；下一份提交仍必须等当前行确认成功。
    const v = await readReviewScoreSnapshot(id, nextSecrets);
    if (v && v.found) {
      last = v;
      if (v.score != null && Math.abs(Number(v.score) - wantN) < 1e-6) {
        return { ok: true, found: true, score: Number(v.score), raw: v.raw, tries, nextRows: v.nextRows || {} };
      }
    } else if (!last) {
      last = { ok: false, found: false };
    }
  }
  return {
    ok: false,
    found: !!(last && last.found),
    score: last && last.score,
    raw: last && last.raw,
    tries,
    error: '回评后分值未确认'
  };
}
async function siteReviewRescore(no, score, rec, skipOpen, readRowsHint, autoRescore = false, readAheadSecrets = [], prelocated = null, ownerScope = null) {
  let silentOn = false;
  try {
    // 静默模式：整个回评链路都在后台受控窗口执行，老师桌面上不出现网站窗口
    if (window.api.siteSetSilent) { await window.api.siteSetSilent(true); silentOn = true; }
    if (!skipOpen) {
      const opened = await ensureSiteOpen();
      if (!opened.ok) return opened;
    }
    // 智学网的“阅卷记录”是独立的 Vue 列表，和旧站的 #reviewTab/#reviewRows 不是一套 DOM。
    // 这里直接把智学网交给站点适配器自己的回评脚本：软件收到一评结果后自动调用，
    // 不再用旧站 review 脚本去猜，也不再把窗口顶层 location 跳到 /mark/。
    try {
      const zxAdapter = currentSiteAdapter();
      if (window.api.siteZhixueReview && zxAdapter && zxAdapter.id === 'zhixue') {
        if (!window.api.siteReviewInventory) {
          return { ok: false, code: 'identity-api-missing', error: '回写身份核对接口未加载，已禁止按旧行号猜着改分；请更新并重启软件' };
        }
        // 目标学生由主进程从记录的交卷时绑定身份决定；已阅数/本地序号不再参与。
        const zx = await window.api.siteZhixueReview({ no, score, autoRescore: !!autoRescore, ...(ownerScope || {}) });
        if (zx && zx.handled) return zx;
        return { ok: false, code: 'identity-review-unhandled', error: '智学网回评未通过身份核对入口处理，已停止，未改动分数' };
      }
    } catch (e) {
      return { ok: false, error: (e && e.message) || '智学网回评脚本异常' };
    }
    // 上进自动回写采用“查状态 → 必要时提交 → 稍后复查”的流水线：
    // 先读当前网站分数，已是目标分就只确认结账；提交后只做一次即时查状态，
    // 暂未看到新分不在本份卷上阻塞等待，交给主进程延后重排、下一轮先查再补写。
    const autoSipd = !!(autoRescore && String((currentSiteAdapter() || {}).id || '') === 'sipd');
    const secret = String((rec && (rec.paperSecret || rec.secret)) || '').trim();
    const time = fmtSiteTime(rec && (rec.submittedAt || rec.createdAt));

    const openedPanel = await ensureReviewPanel();
    if (!openedPanel.ok) {
      return { ok: false, error: '打开回评失败：' + openedPanel.error };
    }
    // ensureReviewPanel() 已经等到 #reviewTab 有行才返回，这里原来再等 700ms 是纯浪费；
    // 端到端 1分32秒/份里，固定 sleep 占了很大一块，改成短等待 + 后面的密号校验兜底。
    if (!autoSipd) await sleep(250);
    let located = null;
    // 上一份回读时顺手只读发现的本行定位可以复用，但必须等上一份已经确认到账后才执行到此处；
    // 用密号核对 rowId 后重新取 DOM 激活；若失败/行已消失则回退到完整定位，绝不按位置猜。
    const hintedId = String((prelocated && prelocated.rowId) || '');
    if (hintedId && (!secret || hintedId === 'row_' + secret)) {
      const hit = await siteEvalSafe(window.SiteControlReview.scripts.activateReviewRow(hintedId));
      if (hit && hit.value && hit.value.ok) located = hit.value;
    }
    if (!located) located = await locateReviewRow(secret, time, rec, score);
    if (!located || !located.ok) {
      return { ok: false, error: (located && located.error) || '定位回评记录失败' };
    }
    // 自动上进路径不靠固定等待：行点击后立即进入只读查状态，
    // 页面若尚未刷新，读不到目标分也只会延后复查，不会把旧值当成功。
    if (!autoSipd) await sleep(250);

    if (secret && located.by === 'fast') {
      // 校验「点开的确实是这一份」。注意：回评列表里密号**只存在于行 id**，
      // 单元格文字里是看不到的，所以只能看「点开之后」——优先读当前答题卡的密号，
      // 读不到再退回页面文字（有些站会把密号渲染在标题栏）。
      let same = false;
      try {
        const pp = await window.api.siteReadPaper();
        if (pp && pp.ok && String(pp.secret || '') === secret) same = true;
      } catch (e) {}
      if (!same) {
        const v = await siteEvalSafe(`(() => (document.body.innerText || '').indexOf(${JSON.stringify(secret)}) >= 0)()`);
        same = !!(v && v.ok && v.value);
      }
      // F354（老师18:58「把改架构前回评核对表逐份抓图，抓图换成提交分数」）：
      // 备份抓图模式是 row_密号.click()+抓图、不校验点开的是谁——稳定。回评多这道密号校验，
      // 真站点开回评行后 siteReadPaper 读不到密号（站改版/密号不在原位置）→26份卡"网页未显示对应密号"
      // →分数压根没提交、却标了rescored→网站均分卡0.5。按老师口径改成像抓图一样信任行定位、
      // 校验失败只记诊断不拦截，继续提交分数（保留诊断可追溯串卷）。
      if (!same) {
        try { window.api.tailDiagWrite('rescore-secret-mismatch-continue', { secret, by: located.by, score }); } catch (e) {}
      }
    }

    // 回评改分（尤其改成 0）不走正常阅卷的「0 分确认弹窗」硬校验：
    // 网站在回评页直接提交，硬等弹窗会把改分误报成失败（v218）。
    const wantScore = Number(score);
    if (!Number.isFinite(wantScore)) return { ok: false, error: '回评分数不是有效数字' };
    const rowId = String(located.rowId || (secret ? 'row_' + secret : '')).trim();
    if (autoSipd) {
      const beforeScore = await readReviewScoreSnapshot(rowId, readAheadSecrets);
      if (beforeScore.found && beforeScore.score != null && Math.abs(Number(beforeScore.score) - wantScore) < 1e-6) {
        await dismissSiteTips();
        return { ok: true, reviewed: true, verifiedScore: Number(beforeScore.score),
          skippedExisting: true, reviewPanelKeptOpen: true, nextRows: beforeScore.nextRows || {} };
      }
    }
    const submit = await window.api.siteSubmitScore(wantScore, { review: true });
    if (!submit || !submit.ok) {
      return { ok: false, error: '回评提交失败：' + ((submit && submit.error) || '未知错误') };
    }
    // 回评提交成功后必须回读网站回评表的同一行：submitScoreToSite 只负责点提交按钮并立即返回，
    // 不代表分数已经落到网站。只有这一行 cells[1] 真的变成目标分，才允许关闭回评并让调用方记“已提交”。
    let verify = null;
    if (autoSipd) {
      const nowScore = await readReviewScoreSnapshot(rowId, readAheadSecrets);
      if (nowScore.found && nowScore.score != null && Math.abs(Number(nowScore.score) - wantScore) < 1e-6) {
        verify = { ok: true, found: true, score: Number(nowScore.score), raw: nowScore.raw, tries: 1,
          nextRows: nowScore.nextRows || {} };
      } else {
        return {
          ok: false, submitted: true, deferred: true, retryScheduled: true, effect: 'unknown',
          code: 'review-confirm-deferred', rowId, scoreBefore: nowScore.score, raw: nowScore.raw,
          reviewPanelKeptOpen: true, nextRows: nowScore.nextRows || {},
          error: `已提交 ${wantScore} 分，即时回读暂未确认，已排队稍后先查状态再补写`
        };
      }
    } else {
      verify = await waitReviewScoreAfterSubmit(rowId, wantScore, 4000, readAheadSecrets);
    }
    if (!verify.ok) {
      // 少数情况下 DataTable 提交后会折叠/翻页，当前 DOM 直查失败；用已有的全表读取再按卷号找一次。
      if (!verify.found) {
        try {
          const rows = await readReviewRows(true);
          if (Array.isArray(rows)) {
            const rowKey = rowId.replace(/^row_/, '');
            const hit = rows.find(r =>
              (rowId && String(r.no) === rowKey) ||
              (secret && String(r.no) === secret) ||
              String(r.no) === String(no));
            if (hit && hit.score != null && Math.abs(Number(hit.score) - wantScore) < 1e-6) {
              verify.ok = true;
              verify.found = true;
              verify.score = Number(hit.score);
              verify.raw = String(hit.score);
            } else if (hit) {
              verify.found = true;
              verify.score = hit.score;
              verify.raw = String(hit.score);
            }
          }
        } catch (e) {}
      }
      if (!verify.ok) {
        try {
          window.api.tailDiagWrite('rescore-post-check-fail', {
            no, secret, rowId, want: wantScore,
            found: verify.found,
            current: verify.raw != null ? verify.raw : verify.score,
            tries: verify.tries
          });
        } catch (e) {}
        return {
          ok: false,
          error: `回评后分值未确认：期望 ${wantScore}，` +
            (verify.found ? `网站当前 ${verify.raw != null ? verify.raw : verify.score}` : '回评表读不到该行')
        };
      }
    }
    // 上进自动回写：已经回读到目标行的新分数，说明本次提交已确认，不需要每份都关掉回评表。
    // 保持面板打开给同批下一份复用（每次仍重新查 DOM、按密号定位）；只有其他站/非自动流程才逐份收起。
    const keepReviewOpen = !!(autoRescore && String((currentSiteAdapter() || {}).id || '') === 'sipd');
    if (!keepReviewOpen) await siteEvalSafe(window.SiteControlReview.scripts.closeReview());
    await dismissSiteTips();
    return { ok: true, reviewed: true, verifiedScore: verify.score, reviewPanelKeptOpen: keepReviewOpen,
      nextRows: (verify && verify.nextRows) || {} };
  } finally {
    if (silentOn) {
      try { await window.api.siteHideWindow(); } catch (e) {}
      // 保持静默，直到老师显式点「打开网站 / 重新读取」才恢复显示
    }
  }
}

// F281：siteAlreadyHasScore 已删（拿本地分当网站分→假成功跳过提交，2026-12-10 170份差异根因）。
// 同分确认一律走 siteReviewRescore（review:true 对 0 分不硬等确认框），由它内部处理。

// 受控窗口没开时自动恢复：打开网站 → 自动登录 → 自动点任务 → 自动放行接管确认 → 继续核对
// 全程在软件内完成，不要求老师操作网站；恢复期间禁止软件自己的确认框阻塞主进程
async function ensureSiteOpen(force) {
  let probe;
  // 只检查受控窗口对象是否存在，不执行网页脚本
  try { probe = await window.api.siteWindowStatus(); }
  catch (e) { probe = { ok: false, error: e.message }; }
  // 窗口开着 ≠ 能用：重启/掉线后窗口可能还挂着、但页面掉回了登录页。
  // 以前只看 siteWindowStatus.ok 就直接返回，主循环以为能过卷，其实卡在登录页空转
  // （2026-12-01 反复出现，每次都要手动登录）。这里多读一次页面：登录页/任务页都补做登录+点任务。
  let pageState = null;
  if (probe && probe.ok) {
    try { pageState = await window.api.siteReadStatus(); } catch (e) { pageState = null; }
    // allDone（批改完成页）也满足「三无」，但要排除：它不需要重新登录
    const onLogin = !!(pageState && !SiteStage.isAllDone(pageState)
      && (SiteStage.needsLogin(pageState) || (!pageState.hasPaper && !pageState.ready && !pageState.taskList)));
    // F253：force=true（tinyint 溢出等网站报错）时，即使页面看着"在答题卡页"也要强制重登——
    // 报错层盖在阅卷页上，hasPaper/editor 可能还在，但网站已停止换卷，只能重登恢复。
    if (!onLogin && !force) return { ok: true, recovered: false };
  }
  const url = (cfg.siteUrl || (currentSession && currentSession.config && currentSession.config.siteUrl) || '').trim();
  if (!url) return { ok: false, error: '阅卷网址为空，请在阅卷向导填写' };
  siteRecovering = true;
  try {
    if (probe && probe.ok) toast('阅卷窗口停在登录页，正在自动重新登录并接管…');
    else toast('阅卷窗口已关闭，正在自动恢复并接管…');
    if (!(probe && probe.ok)) await window.api.openGradingSite(url);
    await sleep(2500);
    // F310（老师「溢出后有没有马上回任务列表页再进阅卷页继续过卷」）：
    // tinyint 溢出的解药就是"退出阅卷页再重进"（网站那个计数随连续停留累加、退进归零）。
    // force=true 时先把窗口导航回 /mark/ 任务列表——真正的退出；再走登录+点任务重进。
    // 只在窗口已开时做（新开窗口本来就从首页进）。
    if (force && probe && probe.ok) {
      // F316：不能直接给顶层窗口 location.href='/mark/'。智学网的阅卷页是 Wujie 微前端，
      // 直接改顶层路径只会得到白屏；重开入口页，让网站自己完成跳转和初始化。
      try { await window.api.openGradingSite(url); } catch (e) {}
      await sleep(3000);
    }
    // F316：白屏页面（没有登录表单/题目/任务列表/完成页）不是“停在登录页”。
    // 先重开阅卷入口页恢复，再继续自动登录流程；不要在空白页上盲目填表断言成功。
    try {
      const curPage = await window.api.siteReadStatus();
      const blankPage = !!(curPage && curPage.ok && !curPage.loginPage && !curPage.hasPaper
        && !curPage.ready && !curPage.taskList && !curPage.allDone);
      if (blankPage) {
        toast('阅卷页加载异常，正在重新打开阅卷网站首页…');
        try { await window.api.openGradingSite(url); } catch (e) {}
        await sleep(3500);
      }
    } catch (e) {}
    // 两段式自动登录：第一次点首页入口，第二次填账号密码提交
    try { await window.api.siteAutofillLogin(); } catch (e) {}
    await sleep(1200);
    try { await window.api.siteAutofillLogin(); } catch (e) {}
    await sleep(1800);
    // 自动点任务；finishWorkspaceLogin 在 siteRecovering 期间不会弹确认框、不会隐藏窗口
    try { await siteClickTaskForCurrent(); } catch (e) {}
    await sleep(2500);
    await dismissSiteTips();
    // v364：自动登录失败必须显性报错，不能假装"已恢复"。
    // 典型场景：site-credentials.json 是从别的电脑拷来的 safeStorage 密文，
    // 本机 DPAPI 解不开 → 账号密码填不进去 → 页面还在登录页 → 过卷永远 0。
    let af = null;
    try { af = await window.api.siteAutofillLogin(); } catch (e) {}
    let st2 = null;
    try { st2 = await window.api.siteReadStatus(); } catch (e) { st2 = null; }
    if (st2 && !SiteStage.isAllDone(st2) && SiteStage.is(st2, 'login')) {
      const msg = (af && af.ok === false && af.error) ? af.error : '自动登录未成功';
      let shown = null;
      try {
        shown = await siteEmbedShowInFlow({
          reason: 'login',
          title: '请重新登录阅卷网站',
          subtitle: '自动登录没有成功' + (msg ? '：' + msg : '') + '。请在这个页面完成登录；登录后软件会继续自动接管。',
          badge: '等待登录'
        });
      } catch (e) {}
      toast('登录未完成：' + msg + '。' + (shown && shown.ok
        ? '请在软件内嵌页面登录一次（登录后会自动记住）'
        : '请点右下角「查看网站」登录一次（登录后会自动记住）'), true);
      return { ok: false, needLogin: true, error: msg };
    }
    wsLoggedIn = true;
    wsInfoConfirmed = true;
    if (siteHardSilent) {
      try { await window.api.siteSetSilent(true); } catch (e) {}
      try { await window.api.siteHideWindow(); } catch (e) {}
    }
    toast('阅卷网站已自动恢复，正在核对答题卡…');
    return { ok: true, recovered: true, needConfirm: false };
  } finally {
    siteRecovering = false;
  }
}

// 改分前把受控网页切到这张卷，并双重校验卷号 + 原图地址，防止串卷
async function locatePaperForCheck(no, rec) {
  const want = String(no || '').trim();
  if (!want) return { ok: false, error: '卷号为空' };
  const ready = p => !!(p && p.ok && samePaperNo(p.no, want) && paperUrlMatches(rec, p));
  // 窗口没开时先恢复，避免任何 site* 读卷调用先报"受控窗口未打开"
  try {
    const win = await window.api.siteWindowStatus();
    if (win && !win.ok) {
      const rec0 = await ensureSiteOpen();
      if (!rec0.ok) return rec0;
      // 刚自动打开网站会弹「接管前请确认」模态框，此刻读卷会卡死；先请老师点掉确认框再重试
      if (rec0.needConfirm) return { ok: false, error: rec0.hint, needConfirm: true };
    }
  } catch (e) {}
  const read = async () => {
    try { return await window.api.siteReadPaper(); } catch (e) { return { ok: false, error: e.message }; }
  };
  let cur = await read();
  // 窗口没开（读卷/jump 都报受控窗口未打开）时自动恢复
  if ((!cur || !cur.ok) && String((cur && cur.error) || '').includes('受控窗口')) {
    const rec0 = await ensureSiteOpen();
    if (!rec0.ok) return rec0;
    // 刚自动打开网站会弹「接管前请确认」模态框，此刻读卷会卡死；先请老师点掉确认框再重试
    if (rec0.needConfirm) return { ok: false, error: rec0.hint, needConfirm: true };
    cur = await read();
  }
  if (!ready(cur)) {
    let jumped;
    try { jumped = await window.api.siteGotoPaper(want); }
    catch (e) { jumped = { ok: false, error: e.message }; }
    if (!jumped || !jumped.ok) return { ok: false, error: '跳转答题卡失败：' + ((jumped && jumped.error) || '未知错误') };
    for (let i = 0; i < 12; i++) {
      await sleep(300);
      cur = await read();
      if (ready(cur)) break;
    }
  }
  if (!ready(cur)) {
    const shown = cur && cur.no ? cur.no : '未识别';
    return { ok: false, error: `网页当前答题卡是 ${shown}，不是 ${want}，已停止提交。请先在软件显示的网站里手动切到 ${want} 后重试` };
  }
  if (cur.url && rec && rec.paperUrl && !paperUrlMatches(rec, cur)) {
    return { ok: false, error: '网页原图与记录的原卷不一致，已停止提交' };
  }
  await dismissSiteTips();
  return { ok: true, paper: cur };
}

// 难卷是主进程待回写队列里的合法状态：教师先落分排队，软件按唯一一条回写通道串行录入。
// 不能在核对页直接抢网站——那会和正在运行的回写批次同时操作同一张答题卡。
function queuesForOfflineWrite(rec) {
  return !!(rec && (rec.offlineState === 'undecided' || rec.offlineState === 'hard-review'));
}

// 提交一份核对决定：AI分通过只确认本地；教师改分要先跳到对应答题卡核对卷号再提交
async function applyDecision(no, act, scoreOverride, teacherComment = '', annotations = [], all = false, pointTag = null, owner = null) {
  const itemKey = weeklyReviewModeNow() && owner && owner.weeklyOwnerId ? String(owner.weeklyOwnerId) + '\n' + String(no) : String(no);
  if (!viewedItems.has(itemKey)) { toast('请先在核对窗口查看这份原卷', true); return false; }
  const scoped = !!(weeklyReviewModeNow() && owner && owner.weeklyOwnerId);
  const rec = (currentSession.records || []).find(r => r && String(r.no) === String(no)
    && (!scoped || String(r.weeklyOwnerId || '') === String(owner.weeklyOwnerId))) || {};
  if (scoped && act === 'confirm'
      && (rec.offlineState === 'undecided' || rec.offlineState === 'hard-review')) {
    toast('这是待老师定分的难卷，请填写教师分数并点「按此分通过」，不能直接确认 AI 分', true, 7000);
    return false;
  }
  const scope = scoped ? reviewOwnerPayload(rec) : null;
  const fullScore = scoped ? Number(owner.weeklyFullScore) || 0 : 0;
  const scoreStep = scoped ? (Number(owner.weeklyScoreStep) || 1) : cfg.scoreStep;
  const clampForRec = v => {
    if (!scoped) return clampMaxScore(v);
    return fullScore > 0 ? Math.min(Number(v), fullScore) : Number(v);
  };
  let score;
  if (act === 'confirm') {
    score = rec.aiScore != null ? Number(rec.aiScore) : NaN;
  } else {
    score = Number(scoreOverride);
    if (!Number.isFinite(score)) { toast('请填写教师分数', true); return false; }
    score = clampForRec(roundStep(score, scoreStep));
  }
  if (!Number.isFinite(score)) { toast('AI 没有给出分数，难卷请用教师打分', true); return false; }

  let submitted = '';
  const queuedForWrite = act === 'correct' && queuesForOfflineWrite(rec);
  if (act === 'correct') {
    if (queuedForWrite) {
      // 教师分先持久落 GRADED，不碰网站。随后的自动回写/看门狗会按 offline-rescore-plan 串行录入，
      // 写完并逐份回读通过后才变 rescored；这段时间界面会显示待回写，不会假装已录完。
      submitted = `已记下教师分 ${score} 分，已加入待回写队列，将由软件按顺序录入网站；`;
    } else {
      // F281（2026-12-10 假成功bug）：不能拿本地分当网站分跳过提交；必须回读确认。
      const reviewed = await siteReviewRescore(no, score, rec, undefined, undefined, undefined, undefined, undefined, scope);
      if (!reviewed.ok) { toast(reviewed.error, true); return false; }
      submitted = `已通过网站回评将 ${score} 分改到答题卡 ${no}；`;
    }
  }
  // 已直接回评的卷传 siteReviewed:true；待写队列里的难卷不传，让主进程保持 GRADED+offlineScore。
  // 两条路都保存教师意见、标注、闸门状态和新意见复核标记。
  const r = act === 'confirm'
    ? await window.api.sessionConfirm({ no, teacherComment, annotations, all, pointTag, ...(scope || {}) })
    : await window.api.sessionReviewScore({ no, score, reason: '教师看原卷后核对改分', teacherComment, annotations, all, pointTag, ...(scope || {}),
        siteReviewed: !queuedForWrite });
  if (!r.ok) { toast(r.error, true); return false; }
  // F224（老师要求）：三类改分（核对卷/难卷/尾卷）产生判例导致的复核，都要明确提醒进二评，
  // 不能只说"标出N份待复核"——软件绝不自己按判例改分（那等于绕过二评、AI 自己给自己打分）。
  const fbTip = r.feedbackCount
    ? `；已标出 ${r.feedbackCount} 份同类卷待按判例复核——请重开 WorkBuddy 会话进二评，由新子代理复核（软件不会自己改分）`
    : '';
  toast(submitted + (act === 'confirm' ? '已确认，没问题' : queuedForWrite ? '正在排队' : '已按教师分通过') + fbTip, false, r.feedbackCount ? 8000 : undefined);
  if (scoped) await refreshWeeklyReview(itemKey);
  else await refreshSession();
  return true;
}

// 回评难卷：跳到对应卷、核对卷号与原图、用教师分重新提交到网站，再写回本地记录
async function submitReviewScore(no) {
  const input = $('reviewPendingBody')
    ? Array.from($('reviewPendingBody').querySelectorAll('input.teacher-score')).find(el => el.dataset.no === no)
    : findTeacherInput(no);
  const raw = input && input.value;
  const score = Number(raw);
  if (!Number.isFinite(score)) { toast('请先在教师分里填一个有效分数', true); return; }
  const rec = ((currentSession && currentSession.records) || []).find(r => r.no === no);
  if (!rec) { toast('未找到这份答卷', true); return; }
  // 老师写的判断依据（为什么这么给分）：跟着分数一起写回，后面同类卷就有判例可依
  const noteEl = $('reviewPendingBody')
    ? Array.from($('reviewPendingBody').querySelectorAll('input.pending-note')).find(el => el.dataset.no === no)
    : null;
  const note = String((noteEl && noteEl.value) || '').trim();
  const finalScore = clampMaxScore(roundStep(score, cfg.scoreStep));
  const queuedForWrite = queuesForOfflineWrite(rec);
  if (!queuedForWrite) {
    // 已出分的抽查/复核改分才当场回评；AI判不了的难卷先入库排队，避免与自动回写抢网站。
    const reviewed = await siteReviewRescore(no, finalScore, rec);
    if (!reviewed.ok) { toast(reviewed.error || '回评失败', true); return; }
  }
  const r = await window.api.sessionReviewScore({
    no, score: finalScore,
    reason: note ? '教师看原卷后回评难卷：' + note : '教师看原卷后回评难卷',
    teacherComment: note || rec.teacherComment || '', annotations: rec.annotations || [],
    siteReviewed: !queuedForWrite
  });
  if (!r.ok) { toast(r.error || '回评写回失败', true); return; }
  toast(queuedForWrite
    ? `已记下教师分 ${finalScore} 分，已加入待回写队列，将由软件按顺序录入答题卡 ${no}`
    : `已将 ${finalScore} 分回评提交到答题卡 ${no}`);
  await refreshSession();
}

// 连续核对模式：一份原卷 + 两个选项，选完自动下一份，可回看
let reviewItems = [];
let reviewIndex = 0;
// F232（真站诊断铁证）：直判模式 reviewItems 只有1份（[cur]），reviewIndex 必须是0。
// 旧代码把 reviewIndex 设成"已交份数"（F217 为了显示分子），交到10份时 reviewIndex=10 →
// reviewItems[10]=undefined → reviewDecide 的 `if(!item)return` 静默返回 → 点提交完全没反应（老师实测 A）。
// 现在数组索引和显示序号分离：reviewIndex 固定0，reviewSeq = 已交份数+1 只用于显示"第N份"。
let reviewSeq = 0;
// 尾卷「一卷一阅」：列表是全部尾卷，但每确认一份就走闸门放行，不在列表里顺延。
// 阶段占用统一由 TailLease（src/tail-lease.js）管理：review/loop/fetch/watch/
// recover/sync 是独占租约令牌，pause 是可叠放的共享令牌，TailLease.review 等是只读派生。
let reviewAllMode = false;
let reviewOnlyMode = false;   // 只判 AI 判不了的那几份（不进闸门）
let reviewAuditMode = false;  // 抽检池按卷号核对（与难卷共用 onlyNos，但标题和收尾不同）
let reviewBlockerMode = false; // 主按钮「处理待办」：难卷 + 新意见合在一起逐份处理
let reviewPickMode = false;   // 从「同类卷」某组里抽着看（不进闸门，判完回同类卷接着挑）
let reviewReadOnly = false;   // 归档后的核对页：只看原卷/分数/意见，不显示任何提交操作
let reviewPointTag = null;    // 这一组的得分点（k/name/label），只写进判例，不改打分口径
let draftAnnotations = [];

// F140（2026-12-08）：评分细则.docx 常把全卷所有题的答案表都解析进来（1~16 题 ABCD…），
// 核对页只该显示当前这道 assignment（如「17（3）」）的细则——按题号裁块、按小题号裁段。
// F192（老师 2026-12-09 12:31「还是没按题号输出答案」）：转抄 PDF 的答案是竖排
// 「题号/1/2/.../答案/C/A/...」，渲染时每行独立成行 + 双列 CSS → 变成截图里题号列与答案列错位的乱象。
// 这里把这种答案表按题号配对成「1.C 2.A ...」一段，老师一眼能对照。
function formatAnswerTable(raw) {
  const lines = String(raw || '').split('\n').map(x => x.trim()).filter(Boolean);
  const out = []; let i = 0, changed = false;
  const isNum = x => /^\d{1,3}$/.test(x);
  const isAns = x => /^[A-D]{1,4}$/i.test(x);
  while (i < lines.length) {
    if (lines[i] === '题号') {
      const nums = []; let j = i + 1;
      while (j < lines.length && isNum(lines[j])) { nums.push(lines[j]); j++; }
      if (j < lines.length && lines[j] === '答案' && nums.length) {
        const ans = []; j++;
        while (j < lines.length && isAns(lines[j])) { ans.push(lines[j].toUpperCase()); j++; }
        if (ans.length) {
          out.push('【选择题答案】' + nums.map((n, k) => `${n}.${ans[k] || '?'}`).join('  '));
          changed = true; i = j; continue;
        }
      }
    }
    out.push(lines[i]); i++;
  }
  return changed ? out.join('\n') : String(raw || '');
}

// F202：PDF 逐 token 转抄的评分细则（每个标点/数字独占一行）重排成通顺段落，
// 只保留 assignment 指定的那一道题（如「17（3-4）」→ 只留 17 题，去掉 18-20 题）。
function reflowRubricForQuestion(text, assign) {
  const toks = String(text || '').split('\n').map(x => x.trim()).filter(Boolean);
  if (!toks.length) return String(text || '');
  const q = String((assign || [])[0] && assign[0].no || '').match(/(\d{1,3})/);
  let list = toks;
  if (q) {
    // 只保留目标题号段：从「17.」到下一道「18.」
    const start = toks.findIndex(x => new RegExp('^' + q[1] + '[.．、]$').test(x));
    if (start >= 0) {
      let end = toks.length;
      for (let i = start + 1; i < toks.length; i++) {
        // 边界必须是「题号+句点」独占一行（纯数字是小题/分值，不能当题号边界）
        if (/^\d{1,3}[.．、]$/.test(toks[i])) { end = i; break; }
      }
      list = toks.slice(start, end);
    }
  }
  // assignment 里的小题范围（如「17（3-4）」→ 只留 3、4 小问）
  const subRange = String((assign || [])[0] && assign[0].no || '').match(/[（(]\s*(\d+)\s*[-~～至]\s*(\d+)\s*[）)]/);
  const out = []; let buf = '', curSub = null;
  const flush = () => { if (buf.trim() && (curSub == null || !subRange || Number(curSub) >= Number(subRange[1]) && Number(curSub) <= Number(subRange[2]))) { out.push(buf.trim()); } buf = ''; };
  for (let i = 0; i < list.length; i++) {
    const t = list[i];
    if (/^---.*页.*---$/.test(t)) continue;              // 页标记
    // 小题标记 (1)/(2)/(3)：可能拆成 "(" "1" ")" 三行 → 合并后另起一段
    if ((t === '(' || t === '（') && i + 2 < list.length
        && /^\d{1,2}$/.test(list[i + 1]) && /^[)）]/.test(list[i + 2])) {
      flush();
      curSub = list[i + 1];
      buf = '(' + curSub + ')';
      i += 2;
      continue;
    }
    buf += t;
  }
  flush();
  return out.length ? out.join('\n') : String(text || '');
}

function sliceRubricForAssignment(raw, assign) {
  const text = String(raw || '');
  const want = (Array.isArray(assign) ? assign : []).map(a => String((a && a.no) || '').trim()).filter(Boolean);
  if (!want.length) return text;
  // 题块边界：形如「17.【答案】」「18.【答案】」，也兼容「17.【」「第17题」。
  const starts = [];
  const re = /(?:^|\n)\s*(\d{1,3})\s*[.．、]\s*【/g;
  let m;
  while ((m = re.exec(text))) starts.push({ q: m[1], at: m.index + (m[0].startsWith('\n') ? 1 : 0) });
  if (!starts.length) {
    // F171（2026-12-08 23:33，老师「答案没按题号截取」）：转抄图片/文档常是
    // 「一、单项选择题 + 1~20 答案表 + 二、化学参考答案 + 大题文字」，没有「17.【】」题块标记。
    // 这种格式裁不到就退到「大题答案区」起点，至少把前面整页选择题答案表去掉——
    // 那是老师截图里占满下半屏的干扰源。找不到分节就原样，不瞎裁。
    const major = /(?:^|\n)\s*[二2][、.．]\s*[^\n]{0,12}(?:综合|非选择|化学|生物|物理|参考)?\s*答案/;
    const mm = text.match(major);
    if (mm && mm.index > 0) return text.slice(mm.index).trim();
    return text;
  }
  const out = [];
  for (const a of want) {
    const q = a.match(/(\d{1,3})/);
    if (!q) continue;
    const idx = starts.findIndex(s => s.q === q[1]);
    if (idx < 0) continue;
    let block = text.slice(starts[idx].at, idx + 1 < starts.length ? starts[idx + 1].at : text.length).trim();
    // 小题号：assignment 里的（3）/ (3) / 3）——只截这一段，避免整题其它小题干扰
    const sub = a.match(/[（(]\s*(\d+)\s*[）)]/);
    if (sub) {
      const subMarks = [];
      const re2 = /(?:^|\n)\s*（?\s*(\d{1,2})\s*）?\s*(?=\n|$|[\u4e00-\u9fa5A-Za-z])/g;
      let m2;
      while ((m2 = re2.exec(block))) {
        // 只要真正的小题标记行（（1）（2）（3）），不要正文里混的数字
        if (/^[（(]\s*\d+\s*[）)]/.test(block.slice(m2.index).trimStart())) subMarks.push({ n: m2[1], at: m2.index });
      }
      const sidx = subMarks.findIndex(s => s.n === sub[1]);
      if (sidx >= 0) {
        block = block.slice(subMarks[sidx].at, sidx + 1 < subMarks.length ? subMarks[sidx + 1].at : block.length).trim();
      }
    }
    if (block) out.push(`【${a}】\n${block}`);
  }
  return out.length ? out.join('\n\n') : text;
}

// F172（2026-12-08 23:45，老师「答案优先由评分细则里面截取」）：
// offline/rubric.json 里是软件已按当前题号裁剪好的评分细则；核对页优先用它，
// 而不是上传的转抄图片全文（整页答案表）再自己裁。缓存起来，进入核对页前 load 一次。
let focusedRubricCache = null;
let focusedRubricOwnerKey = '';
async function loadFocusedRubric(owner = null) {
  focusedRubricCache = null;
  try {
    if (!window.api.offlineRubricRead) return;
    const r = await window.api.offlineRubricRead(owner && owner.weeklyOwnerId ? owner : undefined);
    if (r && r.ok && r.source === 'workbuddy-ai' && !r.unfocused && String(r.rubric || '').trim()) {
      focusedRubricCache = {
        rubric: String(r.rubric), images: Array.isArray(r.images) ? r.images : [],
        version: String(r.aiRubricVersion || ''), questionNo: String(r.questionNo || ''), maxScore: Number(r.maxScore) || 0
      };
    } else if (r && r.pending) {
      focusedRubricCache = { pending: true, message: String(r.message || 'AI 主控正在核对原答案，自动整理本题标准答案与评分要点…') };
    }
  } catch (e) {}
}

// 统一清单可跨 19/20/21 题，各题满分、步长和评分标准不同；切换当前卷时按归属题重读。
function focusWeeklyRubricForCurrent() {
  if (!weeklyReviewModeNow()) return;
  const it = reviewCurrent();
  const key = it ? String(it.weeklyOwnerId || '') : '';
  focusedRubricOwnerKey = key;
  focusedRubricCache = null;
  renderReviewRubric();
  if (!it || !key) return;
  loadFocusedRubric(reviewOwnerPayload(it)).then(() => {
    if (!weeklyReviewModeNow() || focusedRubricOwnerKey !== key) return;
    const now = reviewCurrent();
    if (now && String(now.weeklyOwnerId || '') === key) renderReviewRubric();
  }).catch(() => {});
}

// 核对窗口里展示评分标准，方便老师对照原卷核对/改分；同类卷页复用同一套渲染
function renderReviewRubric(boxId = 'reviewRubricText', metaId = 'reviewRubricMeta') {
  const box = $(boxId);
  const meta = $(metaId);
  if (!box) return;
  // 离线核对页唯一来源：AI 主控直接读原答案后提交的纯文本答案/评分要点。
  // 旧OCR、整页转抄、软件裁题和旧rules一律不再兜底显示。只有答案自身需要画图才有图片。
  const ai = focusedRubricCache && focusedRubricCache.rubric ? focusedRubricCache : null;
  if (ai) {
    if (meta) meta.textContent = '· AI已核对答案' + (ai.questionNo ? ' · 第' + ai.questionNo + '题' : '') + (ai.maxScore ? ' · ' + ai.maxScore + '分' : '') + (ai.images.length ? ' · 原答案图形 ' + ai.images.length + ' 张' : '');
    // 老师打开核对页就是要看答案。AI 已核对的标准不要藏在默认折叠的底栏里；
    // 尤其答案本身含画图时，先把图形放在文字前，避免长文把它挤到内层滚动区下面。
    if (boxId === 'reviewRubricText') {
      const sec = $('reviewRubric');
      if (sec) sec.classList.remove('collapsed');
      const hint = $('rubricToggleHint');
      if (hint) hint.textContent = '▾ 收起';
    }
    // 答案文字和图形必须保持原始顺序：不能因为要突出图片就把它整体挪到 (1) 前面。
    // 图形按图注里的题内序号（如“（3）答案调控关系图”）放在对应段落之后，再继续后面的 (4)；
    // 没写序号、对不上段落的图只能按原顺序附在文字之后，不能提前。
    const figs = [];
    for (const im of ai.images) {
      if (!im || !/^data:image\/(?:png|jpeg|webp);base64,/.test(String(im.dataURL || ''))) continue;
      const mk = String(im.caption || '').match(/^\s*[（(]\s*(\d+)\s*[)）]/);
      figs.push({ label: mk ? mk[1] : '', html: '<figure class="rb-ai-fig"><img alt="原答案中需要画图的图形裁片" src="' + String(im.dataURL) + '"><figcaption>' + escHtml(String(im.caption || '原答案裁图')) + '</figcaption></figure>' });
    }
    let html = '';
    const used = new Set();
    const paras = String(ai.rubric).split(/\r?\n/);
    for (const para of paras) {
      if (para.trim()) html += '<div class="rb-ai-text">' + escHtml(para) + '</div>';
      const mk = para.match(/^\s*[（(]\s*(\d+)\s*[)）]/);
      if (!mk) continue;
      for (let j = 0; j < figs.length; j++) {
        if (figs[j].label === mk[1]) { html += figs[j].html; used.add(j); }
      }
    }
    for (let j = 0; j < figs.length; j++) if (!used.has(j)) html += figs[j].html;
    box.innerHTML = html;
    return;
  }
  if (focusedRubricCache && focusedRubricCache.pending || offlineOn()) {
    if (meta) meta.textContent = '· AI 正在整理本题答案';
    box.innerHTML = '<div class="rb-ai-pending">AI 主控正在核对原答案并请老师在 WB 会话确认；提交后会自动显示在这里，软件里无需再次确认。</div>';
    return;
  }
  const assign = (cfg.assignment || []).map(a => `${a.no || '题目'}${a.fullScore != null ? '（' + a.fullScore + '分）' : ''}`).join('、');
  if (meta) meta.textContent = assign ? '· ' + assign : '';
  // F127（2026-12-07 22:56）：评分标准可能只存在 materials.rubric.files[].text（上传的评分细则.docx 解析文本），
  // 而 cfg.rubric 是空的——旧代码只读 cfg.rubric 就显示"本次未上传"，但材料其实传了（实测3821字）。
  // 兜底从 materials.rubric 的字符串/text/files[].text 拼出来，和后端 rubricTextOf 同口径。
  // F172：优先用软件已按题号裁剪好的评分细则（offline/rubric.json），
  // 它才是"当前这道题"的核对依据；没有或不适用才退回上传的评分细则全文。
  let raw = String(focusedRubricCache || '').trim();
  if (!raw) raw = String(cfg.rubric || '').trim();
  if (!raw) {
    const m = cfg.materials || {};
    const parts = [];
    if (typeof m.rubric === 'string') parts.push(m.rubric);
    if (m.rubric && typeof m.rubric.text === 'string') parts.push(m.rubric.text);
    for (const f of ((m.rubric && m.rubric.files) || [])) {
      if (f && typeof f.text === 'string' && f.text.trim()) parts.push(f.text);
    }
    raw = parts.join('\n\n').trim();
  }
  if (!raw) { box.innerHTML = '<span class="rb-empty">本次未上传评分标准</span>'; return; }
  // F192：先把竖排答案表按题号配对成「1.C 2.A...」，再按题号裁剪
  raw = formatAnswerTable(raw);
  // F140：按当前 assignment 题号裁剪——整份 docx 前段是选择题答案表，不是本题评分细则
  raw = sliceRubricForAssignment(raw, cfg.assignment);
  // F202（老师「我要的只是改的这道题的答案，排版要做好」）：PDF逐token转抄的细则
  // 每个标点/数字独占一行，双列渲染成碎片。这里只保留目标题号、把碎片重排成通顺段落。
  raw = reflowRubricForQuestion(raw, cfg.assignment);
  // 轻量 markdown：去空行、每段独立成行便于双列排版
  const lines = raw.split('\n').filter(line => line.trim() !== '').map(line => {
    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) return '<div class="rb-h">' + inlineBold(h[2]) + '</div>';
    // 不给分/不能得分的边界行标红，老师核对时一眼能看到扣分情形
    const neg = t => (/(不给分|不能得分|不得分|不给\b|此题0分|此空0分)/.test(t) || /^边界/.test(t.trim())) ? ' rb-neg' : '';
    // 得分点行：「**得分点X（N分）**：具体内容」→ 标签普通、冒号后的具体内容加粗
    const pt = line.match(/^\s*-\s*\*\*(得分点[^*]+)\*\*\s*[:：]\s*(.+)$/);
    if (pt) return '<div class="rb-li rb-point' + neg(pt[2]) + '">' + escHtml(pt[1]) + '：<strong>' + escHtml(pt[2]) + '</strong></div>';
    // 等效给分：「具体内容」加粗
    const eq = line.match(/^\s*-\s*(等效给分[^：:]*)\s*[:：]\s*(.+)$/);
    if (eq) {
      const marked = eq[1] + '：' + eq[2].replace(/「([^」]+)」/g, '\u0001$1\u0002');
      return '<div class="rb-li rb-equiv' + neg(eq[2]) + '">' + escHtml(marked).replace(/\u0001/g, '<strong>').replace(/\u0002/g, '</strong>') + '</div>';
    }
    // 等效给分的编号项（1. 2. 3. 4.）：整条表述加粗
    const num = line.match(/^\s*(\d+)\.\s*(.+)$/);
    if (num) return '<div class="rb-li rb-equiv-item' + neg(num[2]) + '">' + escHtml(num[1]) + '. <strong>' + escHtml(num[2]) + '</strong></div>';
    const clean = line.replace(/^\s*-\s*/, '');
    return '<div class="rb-li' + neg(clean) + '">' + inlineBold(clean) + '</div>';
  });
  box.innerHTML = lines.join('');
}

function escHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// **加粗** → <strong>，用于评分标准里的得分点强调
function inlineBold(s) {
  return escHtml(s).replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
}

function reviewRecToItem(r) {
  return {
    no: r.no, aiScore: r.aiScore, score: r.score, placeholder: isPlaceholderScore(r),
    reason: r.reviewReason || r.reason, image: r.image, hard: r.hard,
    tailDirect: !!r.tailDirect,   // F178：老师直判尾卷，填分走 tail-direct-submit
    resolved: !!r.allReviewed || !!r.reviewedAt, needsRecheck: !!r.needsRecheck,
    feedbackComment: r.feedbackComment || '', doubt: r.offlineDoubt || r.recheckDoubt || '',
    hardOpinion: r.hardOpinion || '',
    hasBoxes: (Array.isArray(r.annotations) && r.annotations.length > 0)
      || (Array.isArray(r.offlineAnnotations) && r.offlineAnnotations.length > 0),
    weeklyOwnerId: r.weeklyOwnerId || '', weeklyParentId: r.weeklyParentId || '',
    weeklyRecordMode: r.weeklyRecordMode || '',
    weeklyQuestionNo: r.weeklyOwnerQuestionNo || '', weeklyFullScore: r.weeklyFullScore || 0,
    weeklyScoreStep: r.weeklyScoreStep || 0, reviewQueues: Array.isArray(r.reviewQueues) ? r.reviewQueues : [],
    reviewKey: r.weeklyOwnerId ? String(r.weeklyOwnerId) + '\n' + String(r.no || '') : String(r.no || '')
  };
}

// 尾卷「一卷一阅」专用：新落库的尾卷直接把核对页当前这份换掉，不跳回工作台。
// 老师 2026-12-02 13:52：尾卷改完应该在核对页切下一份，不是被弹到工作台再点一次。
function openTailReviewInPlace(no) {
  const rec = ((currentSession && currentSession.records) || []).find(r => String(r.no) === String(no));
  if (!rec) return false;
  reviewReadOnly = !!(currentView && currentView.archived);
  reviewAllMode = false;
  reviewOnlyMode = false;
  reviewAuditMode = false;
  reviewBlockerMode = false;
  reviewPickMode = false;
  reviewPointTag = null;
  TailLease.ensure('review', 'tail-review');
  // 老师 2026-12-02 14:05：核对页顶部应该显示「核对 12 / 12」这样的尾卷进度，
  // 不是每份都「1 / 1」。列表放全部尾卷，当前指针落在这一份，但一次只放行一份。
  const allTail = ((currentSession && currentSession.records) || [])
    .filter(r => r && (r.tailPred || r.tailConfirm))
    .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')))
    .map(reviewRecToItem);
  // F217（老师纠正「分子不是恒1，应该是剩下尾卷中的第几份」）：
  // 直判尾卷分子 = 本次已交的直判份数 + 1（第一份=1、判完一份下一份=2…）。
  // 只数本次直判流程的 hash 卷号且已交的记录——老记录(第N份)不算，所以刚点进去是第1份。
  // 分母仍=todo（剩余尾卷数）。核对页列表只放当前这一份，一卷一阅。
  if (rec.tailDirect) {
    const cur = allTail.find(i => String(i.no) === String(no)) || reviewRecToItem(rec);
    reviewItems = [cur];
    // 尾卷直判时，会话的 assignment 可能还停在上一道题；核对页的题号/标准必须以本卷为准。
    const tm = String(rec.paperTitle || rec.no || '').match(/(\d+)/);
    if (tm) {
      const tailAssign = [{ no: tm[1], title: '', fullScore: Number(rec.maxScore) || undefined }];
      cfg.assignment = tailAssign;
      if (currentSession && currentSession.config) currentSession.config.assignment = tailAssign;
    }
    const submittedNow = ((currentSession && currentSession.records) || []).filter(r =>
      r && r.tailDirect && /^尾卷-[A-Z0-9]+$/.test(String(r.no || ''))
      && r.score != null && (r.siteSubmitState === 'submitted' || r.siteSubmitted)).length;
    reviewSeq = submittedNow + 1;   // 显示序号：已交0份→第1份，已交1份→第2份
    reviewIndex = 0;                // F232：reviewItems 只有1份，索引必须0（不能拿 submittedNow 当索引）
  } else {
    reviewItems = allTail;
    reviewIndex = Math.max(0, reviewItems.findIndex(i => String(i.no) === String(no)));
  }
  switchView('review');
  // 尾卷核对页的标题固定写清楚是哪一类（老师 2026-12-03 08:20：三类卷要分得开）
  if ($('reviewTitle')) $('reviewTitle').textContent = reviewReadOnly ? '归档答卷（只读）' : '核对尾卷（一卷一阅）';
  renderReviewRubric();
  renderReviewItem();
  return true;
}

// F185：老师直判尾卷连续模式——抓当前卷→核对页→老师填分提交→自动等网站换卷→再抓下一份。
// 点一次按钮就连续判完，不用每份重点。tailDirectLoop 由主按钮开关控制。
// 阶段门：尾卷核对/提交是独占站点的独立阶段。
// 普通回评（offlineRescoreBatch）和它的后台看门狗只能在前一阶段运行；
// 尾卷阶段开始后必须整体让出网页，否则两边同时翻「阅卷记录」会互相抢页面。
function tailStageOwnsSite() {
  return TailLease.stageOwns();
}
// 智学网批改结束后常把「阅卷记录」浮层留在当前题上。此时底层答题卡就是软件刚才
// 操作的题，首次进尾卷只需关掉浮层即可直接抓当前卷；旧流程却把 ready=false 当成
// 不在阅卷页，合成点击侧栏回任务列表，再盲等多轮固定延时后重新点「阅卷」。
async function tailZhixueResumeCurrent(tailAd) {
  if (!tailAd || tailAd.id !== 'zhixue' || !window.api.siteReadStatus || !window.api.siteEval) return false;
  let st = await window.api.siteReadStatus().catch(() => null);
  if (SiteStage.needsLogin(st) || SiteStage.inTaskList(st)) return false;
  if (SiteStage.inReviewOverlay(st)) {
    let closed = null;
    try { closed = await window.api.siteEval(tailAd.code('reviewClose')); } catch (e) { closed = null; }
    if (!closed || !closed.ok || !closed.value || !closed.value.ok) return false;
    st = await window.api.siteReadStatus().catch(() => null);
  }
  return SiteStage.isMarking(st);
}

// F212（老师「点主按钮进去尾卷，不应该是新卷吗？」）：抽成唯一共用函数——
// 点主按钮首次进入 / 提交后进下一份，都走同一套「回任务列表→点开始阅卷→抓最新卷」。
// 保证每次点进去拿到的都是网站新分配的卷，不会停在刚判过/回评页的旧卷。
async function fetchNextTailPaper(label) {
  const epochAtEntry = TailLease.epoch();
  // F213（老师「这份不是改过了吗」+「希望只需一次点击进核对页」）：
  // 首次进入(first)：抓到任何答题卡就直接进核对页（哪怕已判过，显示真成绩），一次点击到位。
  // 提交后换卷(next)：必须等新图(reused=false)，避免停在刚提交那份。
  const isFirst = label === 'first';
  const deadline = Date.now() + (isFirst ? 15000 : 30000);
  let tries = 0;
  let triedCurrentPage = false;
  while (Date.now() < deadline) {
    // F219：换卷模式下老师中途停止（tailDirectLoop=false）→ 立即退出，不空转30秒
    if (!isFirst && !TailLease.loop) return null;
    // 期间被切题/重置：立即退出，不能再用旧流程去点站点。
    if (TailLease.epoch() !== epochAtEntry) return null;
    tries++;
    // ① 回任务列表页——智学网新版是单页容器，不能再硬跳旧站 /mark/（会空白）。
    //    点顶栏「考试阅卷」回到任务列表；进入考试/题号仍走站点适配器。
    const tailAd = currentSiteAdapter();
    let resumedCurrent = false;
    if (tailAd && tailAd.id === 'zhixue') {
      // 首次进入且网站仍在当前答题卡：关掉残留回评层后直接复用当前卷。
      // 只有不是这种情形才回任务列表；自动换卷(next)仍保持原路径，避免误抓已交卷。
      if (isFirst && !triedCurrentPage) {
        triedCurrentPage = true;
        resumedCurrent = await tailZhixueResumeCurrent(tailAd);
      }
      if (!resumedCurrent) {
        let atTaskList = false;
        for (let k = 0; k < 4; k++) {
          const st0 = await window.api.siteReadStatus().catch(() => null);
          if (SiteStage.inTaskList(st0)) { atTaskList = true; break; }
          await window.api.siteEval("(()=>{const els=[...document.querySelectorAll('a,span,li,button')].filter(e=>((e.innerText||e.textContent||'').trim()==='考试阅卷')); const e=els.find(x=>x.getBoundingClientRect().width>0)||els[0]; if(e){e.click();return true;} return false;})()").catch(() => null);
          await new Promise(r => setTimeout(r, 900));
        }
        if (!atTaskList) await new Promise(r => setTimeout(r, 500));
      }
    } else {
      try { await window.api.siteEval("(()=>{if(location.pathname.indexOf('/mark/')<0||location.pathname.indexOf('/view/')>=0)location.href='/mark/';return 1;})()"); } catch (e) {}
      await new Promise(r => setTimeout(r, isFirst ? 1200 : 2200));
    }
    // F219：网站已判完（allDone）→ 不再点开始阅卷，提前停，避免最后一份后空转30秒假失败
    if (!isFirst) {
      const st = await window.api.siteReadStatus().catch(() => null);
      // F233（老师真站"回评入口变了位置"）：allDone 靠页面文字正则判，网站改版/入口一变就
      // 识别不到"判完"→ 换卷循环不提前停 → 一直点开始阅卷但网站没卷 → 30秒超时误报"没能进入阅卷页"。
      // 改用网站权威数据：已阅量 readCount >= 分发量 totalPapers 就算判完，不受页面文字/按钮位置影响。
      const readN = Number(st && st.readCount);
      const totalN = Number(st && st.totalPapers);
      const siteAllRead = Number.isFinite(readN) && Number.isFinite(totalN) && totalN > 0 && readN >= totalN;
      // F234（老师真站截图：判完弹"已完成阅卷任务，老师您辛苦了！"modal，挡住页面）：
      // 这个 modal 挡住页面、allDone 文字正则认不到，且点开始阅卷被挡 → 死循环报"没能进入阅卷页"。
      // 老师明确："回评入口在这个页面、关掉弹窗后就在原来的位置"——所以关弹窗、留在本页，
      // 不返回任务列表；关掉后 ensureReviewPanel 现成逻辑就能找到回评入口。
      const finishModal = await siteEvalSafe(`(() => {
        const txt = document.body.innerText || '';
        const modal = /已完成阅卷任务|老师您辛苦|易错点描述/.test(txt);
        if (!modal) return { ok:false };
        return { ok:true };
      })()`);
      const hasFinishModal = !!(finishModal && finishModal.value && finishModal.value.ok);
      if (st && (SiteStage.isAllDone(st) || siteAllRead || hasFinishModal)) {
        // 本轮尾卷已全部判完：释放“连续模式”的循环租约（只释放本函数所属 epoch 的，
        // 期间若被 reset/重新进入，新 owner 的租约不受影响）。
        TailLease.releaseSlotForEpoch('loop', epochAtEntry);
        // 关掉判完弹窗（通用关法：data-dismiss / .close / ×按钮 / bootstrap modal），留在本页。
        if (hasFinishModal) {
          await siteEvalSafe(`(() => {
            const vis = n => !!(n && n.offsetParent !== null);
            // 只关"已完成阅卷任务"这个 modal，不碰其它
            const modals = Array.from(document.querySelectorAll('.modal.in, .modal.show, [role=dialog]')).filter(vis)
              .filter(m => /已完成阅卷任务|老师您辛苦|易错点/.test(m.innerText || ''));
            const closeOne = m => {
              const c = Array.from(m.querySelectorAll('[data-dismiss=modal],.close,button,a,span'))
                .find(n => vis(n) && (/^×$|^✕$|^X$|^关闭$/.test((n.innerText||'').trim()) || n.getAttribute('data-dismiss')==='modal'));
              if (c) { c.click(); return true; }
              return false;
            };
            let closed = modals.some(closeOne);
            if (!closed) {
              const x = Array.from(document.querySelectorAll('button,a,span,div')).find(n =>
                vis(n) && /^×$|^✕$/.test((n.innerText||'').trim()) && /已完成阅卷任务|老师您辛苦/.test((n.closest('.modal,[role=dialog]')||document.body).innerText||''));
              if (x) { x.click(); closed = true; }
            }
            try { if (typeof jQuery !== 'undefined' && jQuery.fn.modal) jQuery('.modal.in,.modal.show').modal('hide'); } catch (e) {}
            return { closed };
          })()`);
          await new Promise(r => setTimeout(r, 600));
          // 留在本页重读状态（进度同步）；回评入口在原位置，ensureReviewPanel 会自己找。
          await window.api.siteReadStatus().catch(() => null);
          await refreshStats(true).catch(() => {});
        }
        toast('本轮尾卷已全部判完');
        // F250：删掉 F229 的"判完自动跑旧比对补外部卷"——已被 F244/F247 的新口径取代：
        // 比对=主按钮触发建二评表单（三要素齐），旧自动比对会建残缺批次、抢表单的锁/抓图。
        // 老师点主按钮「核对回评表并进入二评」时才建表单。
        return null;
      }
    }
    // ② 点「开始阅卷」进阅卷页——网站分配当前最新的一份
    const clicked = await siteClickTaskForCurrent().catch(() => null);
    if (!resumedCurrent) {
      await new Promise(r => setTimeout(r, isFirst ? 1200 : 1800));
    } else if (!clicked || !clicked.ok) {
      // 当前题切换失败时不抓错卷，下一轮走原来的回任务列表路径。
      continue;
    }
    // ③ 抓当前页的图
    const r = await window.api.tailDirectFetch();
    try { await window.api.tailDiagWrite('fetch-next-cycle', { label, tries, clicked: !!(clicked && clicked.ok), ok: !!(r && r.ok), reused: !!(r && r.reused), no: r && r.no, error: r && r.error }); } catch (e) {}
    if (r && r.ok && resumedCurrent && r.reused) {
      // 当前页只是之前已经判过/交过的旧卷：主进程已按核心URL命中原记录，
      // 不会建重复记录。此时不能把它当“下一份新尾卷”，改回任务列表重新取卷。
      resumedCurrent = false;
      try { await window.api.tailDiagWrite('resume-current-already-graded', { label, tries, no: r.no || '' }); } catch (e) {}
      continue;
    }
    if (r && r.ok && (isFirst || !r.reused)) {
      // 首次：当前页确认是新图，或旧流程/外部情形仍按 F213 展示已有真成绩；换卷：只进新图
      await refreshSession();
      openTailReviewInPlace(r.no);
      return r;
    }
    if (tries === 2) toast('正在从任务列表进入阅卷…');
  }
  toast('没能进入阅卷页。请确认网站任务列表还有卷', true, 8000);
  return null;
}

async function tailDirectFetchAndShow() {
  const ledgerIssue = ledgerIssueOf(currentView);
  if (ledgerIssue) { toast(ledgerIssue.message, true, 15000); return false; }
  if (TailLease.fetching) return false;
  const epochAtEntry = TailLease.epoch();
  // 老师临时跳去抽检/难卷时，手里的尾卷还在：不要清掉它，优先回到那份未提交尾卷。
  // F331：软件重载后 tailDirectLoop 会清零，但未提交尾卷仍在本地；同样优先接回，不能清掉重抓。
  if (!TailLease.recovering) {
    const active = tailActiveRecord();
    if (active && openTailReviewInPlace(active.no)) {
      TailLease.ensure('loop', 'tail-direct');
      TailLease.miss = 0;
      return true;
    }
  }
  const fetchTok = TailLease.acquire('fetch', 'tail-direct-fetch');
  if (!fetchTok) return false;
  // 自己持有一枚共享 pause 令牌：只暂停自己期间的看门狗；别的提交/换卷流程的
  // pause 令牌不受影响（不再需要 wasPaused 保存恢复）。
  const pauseTok = TailLease.pause('tail-direct-fetch');
  try {
    // F209：抓新卷前先清掉上次没给分就退出的假记录，避免"退出一次多一份"累积
    // 走主按钮首次进尾卷时，若当前会话本来就没有未给分的尾卷记录，就无需再让
    // 主进程重新解析整份十几 MB 的会话并白等一次 IPC。确有残留时才清理。
    const tailNeedsClean = ((currentSession && currentSession.records) || []).some(r => {
      if (!r || r.score != null || r.siteSubmitted || r.siteSubmitState === 'submitted') return false;
      return !!(r.tailDirect || /^尾卷-[A-Z0-9]+$/.test(String(r.no || '')));
    });
    if (tailNeedsClean && window.api.tailCleanUnscored) { try { await window.api.tailCleanUnscored(); } catch (e) {} }
    toast('正在进入阅卷网站，读取最新一份尾卷…');
    const r = await fetchNextTailPaper('first');
    if (!r) { TailLease.releaseSlotForEpoch('loop', epochAtEntry); return false; }
    // 抓卷期间被切题/重置/主动停止：丢弃本次结果，绝不重新点亮连续模式。
    if (!TailLease.tokenAlive(fetchTok) || TailLease.epoch() !== epochAtEntry) return false;
    TailLease.ensure('loop', 'tail-direct');
    TailLease.miss = 0;
    toast('已读到一份尾卷：看原卷填教师分、点「按此分通过」。提交后会自动抓网站下一份，连续判完不用再点');
    return true;
  } catch (e) {
    TailLease.releaseSlotForEpoch('loop', epochAtEntry);
    toast('进入尾卷核对失败：' + ((e && e.message) || e), true);
    return false;
  } finally {
    TailLease.release(pauseTok);
    TailLease.release(fetchTok);
  }
}

// 提交成功后由 reviewDecide 调用。网站自己会换到下一份；只在这里原地等它换，再抓新卷。
// F331：不能回任务列表→重新点「阅卷」再进来。旧做法会改变网站状态并触发旧看守/清卷，老师已填的分会丢。
async function tailDirectAdvance(submittedNo, submittedRec) {
  const loopTok = TailLease.tokenOf('loop');
  if (!loopTok) return false;
  // 共享 pause 令牌：只在自己等待换卷/抓图期间暂停后台看门狗，释放自己的不影响别人。
  const pauseTok = TailLease.pause('tail-direct-advance');
  try {
    // 提交成功后主进程已把权威记录（含站点身份）返回给调用方。
    // 用这份记录马上开始观察换卷，不必先等一次整会话 IPC + 列表重绘，才能抓下一份。
    const rec = submittedRec || ((currentSession && currentSession.records) || [])
      .find(r => r && String(r.no) === String(submittedNo));
    if (!rec) return false;
    // 1) 只观察网站当前试卷身份，等它从刚交的这份自动换到下一份；绝不点任务/回列表。
    const switchedBy = Date.now() + 18000;
    let switched = false;
    while (Date.now() < switchedBy) {
      if (!TailLease.renew(loopTok)) return false;
      let sp = null;
      try { sp = await window.api.siteReadPaper(); } catch (e) { sp = null; }
      if (sp && sp.ok && !tailSiteMatchesRecord(rec, sp)) { switched = true; break; }
      await new Promise(r => setTimeout(r, 200));
    }
    if (!switched) {
      TailLease.miss = 0;
      toast('已交到网站。还没看到网站自动换到下一份；核对页保持当前卷，未作废、未漏分。', false, 7000);
      return false;
    }
    // 2) 等换卷后的答题图稳定后抓取。新卷在网站已是当前卷，不再回列表重进。
    const fetchedBy = Date.now() + 10000;
    while (Date.now() < fetchedBy) {
      if (!TailLease.renew(loopTok)) return false;
      let r = null;
      try { r = await window.api.tailDirectFetch(); } catch (e) { r = null; }
      if (r && r.ok && r.no) {
        TailLease.miss = 0;
        await refreshSession();
        // 等会话刷新的间隙可能被切题/重置：旧流程不得再把旧卷推进核对页。
        if (!TailLease.renew(loopTok)) return false;
        if (openTailReviewInPlace(r.no)) {
          toast('下一份已就绪，继续看原卷填分即可');
          return true;
        }
        return false;
      }
      await new Promise(r => setTimeout(r, 800));
    }
    TailLease.miss = 0;
    toast('网站已换到下一份，但暂未读到答题图。当前记录未改动；请点「查看网站」后再点一次直接判尾卷。', true, 8000);
    return false;
  } catch (e) {
    return false;
  } finally {
    TailLease.release(pauseTok);
  }
}

// 尾卷直判实时校验：老师没提交时，一旦网站超时/换卷，立即作废本地这份未提交尾卷并抓新卷，
// 不允许把旧分交给新卷，也不把超时卷长期留在本地。
function tailUrlCoreLocal(u) {
  const s = String(u || '').trim();
  // 新收集的本地截图以 data:/blob: 内联保存，这只是图片数据，不是阅卷页上的卷标识。
  // 把它当作稳定身份会让每次提交都在 click 返回后立刻误判为“已经换到新卷”，
  // 抢在网站真正收分/新增记录之前标记 submitted，随后身份绑定必然找不到新增行。
  if (!s || /^(data|blob):/i.test(s)) return '';
  return s.split('?')[0].trim();
}

function tailRecordHasIdentity(rec) {
  return !!rec && !!(String(rec.paperSecret || '').trim()
    || tailUrlCoreLocal(rec.paperUrl || rec.imageUrl || '')
    || String(rec.sitePaperNo || '').trim());
}

function tailActiveRecord() {
  return ((currentSession && currentSession.records) || []).find(r =>
    r && r.tailDirect && r.score == null && !r.siteSubmitted && r.siteSubmitState !== 'submitted'
  ) || null;
}

function tailSiteMatchesRecord(rec, sp) {
  if (!rec || !sp || !sp.ok) return false;
  const curSecret = String(sp.secret || '').trim();
  const oldSecret = String(rec.paperSecret || '').trim();
  if (curSecret && oldSecret && curSecret === oldSecret) return true;
  const curUrl = tailUrlCoreLocal(sp.url || sp.src || '');
  const oldUrl = tailUrlCoreLocal(rec.paperUrl || rec.imageUrl || '');
  if (curUrl && oldUrl && curUrl === oldUrl) return true;
  const curNo = String(sp.no || '').trim();
  const oldNo = String(rec.sitePaperNo || '').trim();
  if (curNo && oldNo && curNo === oldNo) return true;
  return false;
}

async function tailRecoverLostTail(itemOrRec, reason) {
  if (TailLease.recovering) return false;
  const no = typeof itemOrRec === 'string' ? itemOrRec : String((itemOrRec && itemOrRec.no) || '');
  const rec = ((currentSession && currentSession.records) || []).find(r => r && r.no === no);
  if (rec && (rec.score != null || rec.siteSubmitted || rec.siteSubmitState === 'submitted')) return false;
  const recoverTok = TailLease.acquire('recover', 'tail-recover');
  if (!recoverTok) return false;
  const epochAtEntry = TailLease.epoch();
  TailLease.miss = 0;
  try {
    TailLease.releaseSlotForEpoch('loop', epochAtEntry);
    toast(reason || '网站已超时/换卷，当前未提交尾卷作废，正在重新抓取新卷…', true);
    try {
      if (window.api.tailCleanUnscored) {
        await window.api.tailCleanUnscored(no ? { onlyNo: no } : undefined);
      }
    } catch (e) {}
    try { await refreshSession(); } catch (e) {}
    // 清卷/刷新期间被切题/重置：旧恢复流程就此收手，不能再去抢站点或切视图。
    if (!TailLease.tokenAlive(recoverTok)) return false;
    const ok = await tailDirectFetchAndShow();
    if (!TailLease.tokenAlive(recoverTok)) return false;
    if (!ok) {
      try { switchView('dashboard'); } catch (e) {}
    }
    return ok;
  } finally {
    TailLease.release(recoverTok);
    TailLease.miss = 0;
  }
}

// F359：尾卷阶段只读同步网站进度。网站可能由老师在网页上直接判完，
// 本机 currentView 不会自己变；之前尾卷模式直接 return，连已阅数也不刷新，
// 网站 86/86 了，界面还停在旧的 82/86、按钮还喊“交/判尾卷”。
// 这里只读 siteReadStatus，确认还是当前题、份数一致且已阅数增长后，才刷新软件视图。
// 不翻页、不选记录、不填分、不提交，不参与尾卷模块的提交/换卷状态机。
async function tailSyncSiteProgress() {
  if (!currentSession || !currentView) return false;
  if (!window.api || typeof window.api.siteReadStatus !== 'function') return false;
  const syncTok = TailLease.acquire('sync', 'tail-progress-sync');
  if (!syncTok) return false;
  try {
    const st = await window.api.siteReadStatus().catch(() => null);
    if (SiteStage.needsLogin(st) || SiteStage.inTaskList(st)) return false;
    const wantQ = String((cfg && cfg.selectedTaskNo) || '').trim();
    const gotQ = String(st.currentQuestionNo || '').trim();
    if (wantQ && gotQ && wantQ !== gotQ) return false;
    const total = Number(st.totalPapers || 0);
    const read = Number(st.readCount);
    if (!Number.isFinite(read) || read < 0) return false;
    if (total > 0 && Number(currentView.total || 0) > 0 && total !== Number(currentView.total)) return false;
    const before = Number(currentView.siteDone || 0);
    const totalN = total || Number(currentView.total || 0);
    const looksDone = totalN > 0 && read >= totalN;
    const staleDone = Number(currentView.todo || 0) > 0;
    if (read <= before && !(looksDone && staleDone)) return false;
    await refreshSession();
    if (!TailLease.tokenAlive(syncTok)) return false;
    if (looksDone && read > before) {
      toast(`已与网站同步：网站已阅 ${read}/${totalN}，本组批改已完成`);
    }
    return true;
  } finally {
    TailLease.release(syncTok);
  }
}

async function tailDirectWatchTick() {
  // 尾卷阶段（含重新打开软件后还在收尾）只调用只读同步，不恢复旧的自动换卷/清卷逻辑。
  const hasTailRecords = !!((currentSession && currentSession.records) || []).some(r => r && (r.tailDirect || r.tailPred || r.tailConfirm));
  if (currentView && Number(currentView.todo || 0) > 0 && (TailLease.review || hasTailRecords) &&
      !TailLease.fetching && !TailLease.watching) {
    await tailSyncSiteProgress();
  }
  // F330（老师纠正）：老师直判尾卷期间，网站可能短暂换卷/回到列表。
  // 旧逻辑会把当前未提交卷当作废卷 tailCleanUnscored→退回列表重抓，导致老师填的分丢失。
  // 尾卷只由老师「按此分通过」提交或老师主动退出/重新抓取来改变，不在后台自动清卷或重进。
  if (TailLease.review) return;
  if (TailLease.watching || TailLease.paused || TailLease.recovering || TailLease.fetching) return;
  const loopTok = TailLease.tokenOf('loop');
  if (!currentSession || !loopTok || !TailLease.review) return;
  if (!window.api || typeof window.api.siteReadPaper !== 'function') return;
  const rv = $('view-review');
  if (!rv || !rv.classList.contains('active')) return;
  const item = reviewCurrent();
  if (!item || !item.tailDirect || item.resolved) return;
  const rec = ((currentSession && currentSession.records) || []).find(r => r && r.no === item.no);
  if (!rec || rec.score != null || rec.siteSubmitted || rec.siteSubmitState === 'submitted') return;
  // 老记录没有身份字段（升级前留下的）时不在后台自动判断，提交前的后端校验会兜底。
  if (!tailRecordHasIdentity(rec)) { TailLease.miss = 0; return; }
  const watchTok = TailLease.acquire('watch', 'tail-watch');
  if (!watchTok) return;
  const loopStillValid = () => TailLease.tokenAlive(loopTok) && TailLease.review;
  try {
    let sp = null;
    try { sp = await window.api.siteReadPaper(); } catch (e) { sp = null; }
    // 等待期间老师可能已经点提交、换页或去处理别的队列，本次结果作废。
    if (TailLease.paused || TailLease.recovering || !loopStillValid()) return;
    const rvNow = $('view-review');
    const itemNow = reviewCurrent();
    if (!rvNow || !rvNow.classList.contains('active') || !itemNow || String(itemNow.no) !== String(item.no)) return;
    let bad = false;
    let lostReason = '';
    if (sp && sp.ok) {
      if (!tailSiteMatchesRecord(rec, sp)) {
        bad = true;
        lostReason = '网站当前卷已换（可能已超时），未提交尾卷作废，正在重新抓取新卷…';
      }
    } else {
      // 读卷失败不等于网站换卷：页面重载、图片还没加载完、CDP 短暂异常都会让 siteReadPaper
      // 返回 ok:false。只有 siteReadStatus 明确说已到任务列表/登录页/批改完成页，才算离开答题卡。
      let page = null;
      try { page = await window.api.siteReadStatus(); } catch (e) { page = null; }
      if (TailLease.paused || TailLease.recovering || !loopStillValid()) return;
      const rvAfter = $('view-review');
      const itemAfter = reviewCurrent();
      if (!rvAfter || !rvAfter.classList.contains('active') || !itemAfter || String(itemAfter.no) !== String(item.no)) return;
      const leftAnswer = SiteStage.leftAnswer(page);
      if (!leftAnswer) { TailLease.miss = 0; return; }
      bad = true;
      lostReason = '网站已离开答题卡（可能已超时），未提交尾卷作废，正在重新抓取新卷…';
    }
    if (!bad) { TailLease.miss = 0; return; }
    TailLease.miss++;
    if (TailLease.miss >= 2) {
      await tailRecoverLostTail(item, lostReason);
    }
  } finally {
    TailLease.release(watchTok);
  }
}

function openReview(startNo, all = false, onlyNos = null, pick = false, pointTag = null, readOnly = false, blocker = false) {
  // F172：异步加载"已按题号裁剪的评分细则"，加载完重渲染一次（优先显示它）
  if (window.api.offlineRubricRead) {
    loadFocusedRubric().then(() => renderReviewRubric()).catch(() => {});
  }
  // 尾卷闸门当前是一份一闸门：走专用入口，列表里放全部尾卷，顶部才显示真实进度（12 / 12）。
  if (!all && !onlyNos && !pick && !readOnly && currentView && currentView.gate
      && currentView.gate.type === 'tail') {
    const it0 = (currentView.gate.items || [])[0];
    const no0 = it0 && (typeof it0 === 'string' ? it0 : it0.no);
    if (no0 && openTailReviewInPlace(no0)) return;
  }
  // 归档会话无论从哪个入口进核对页都只读：只看内容，不显示打分/回评/标注操作。
  reviewReadOnly = !!readOnly || !!(currentView && currentView.archived);
  reviewAllMode = !!all;
  reviewOnlyMode = !!(onlyNos && onlyNos.length) && !pick;
  reviewBlockerMode = !!blocker;
  reviewPickMode = !!pick && !!(onlyNos && onlyNos.length);
  // 只记「从哪个得分点点进来的」，判例要用它；打分框仍是整卷分，不做任何换算。
  reviewPointTag = reviewPickMode && pointTag && pointTag.k ? pointTag : null;
  // 普通核对页不占用尾卷阶段：清空全部尾卷租约并作废旧 token，切断尚未完成的尾卷异步。
  TailLease.reset();
  // 已标好红框的卷排前面：只影响「辅助批阅（全部记录）」和归档只读，不碰闸门/待判顺序。
  const boxesFirst = (a, b) => Number(!!b.hasBoxes) - Number(!!a.hasBoxes);
  if (reviewOnlyMode) {
    // 只判 AI 判不了的那几份：不进闸门、不改闸门状态，判完就回去
    const set = new Set(onlyNos.map(String));
    reviewItems = ((currentSession && currentSession.records) || []).filter(r => set.has(String(r.no))).map(reviewRecToItem);
  } else if (reviewPickMode) {
    // 从「未给分归类」某一组里抽着看：只看这几份，不进闸门，判完回同类卷接着挑
    const set = new Set(onlyNos.map(String));
    reviewItems = ((currentSession && currentSession.records) || []).filter(r => set.has(String(r.no))).map(reviewRecToItem);
  } else if (all) {
    reviewItems = ((currentSession && currentSession.records) || []).map(reviewRecToItem).sort(boxesFirst);
  } else {
    reviewItems = ((currentView && currentView.gate && currentView.gate.items) || []).slice();
  }
  if (!reviewItems.length) { toast(all ? '本次任务还没有批改记录' : (reviewOnlyMode ? '没有待判的卷了' : '本轮没有待核对答卷'), true); return; }
  const auditPoolNos = ((currentView && currentView.auditPool) || []).map(String);
  reviewAuditMode = !!(reviewOnlyMode && auditPoolNos.length && reviewItems.length === auditPoolNos.length
    && reviewItems.every(it => auditPoolNos.includes(String(it.no))));
  const at = startNo ? reviewItems.findIndex(i => i.no === startNo) : 0;
  reviewIndex = at >= 0 ? at : 0;
  if ($('reviewTitle')) {
    // 尾卷暂停期这三类老师是分开点的：抽检池就叫「核对抽检卷」，
    // 别再统一写「核对答卷」，老师分不清自己在看哪一类（2026-12-03 08:20）。
    const isAuditPool = !!(currentView && currentView.gate && currentView.gate.blocking === false);
    $('reviewTitle').textContent = reviewReadOnly ? '归档答卷（只读）'
      : (reviewPickMode ? '抽一份看（同类卷里挑的）'
        : (reviewBlockerMode ? '处理待办（难卷 + 新意见）'
          : (reviewAuditMode ? '核对抽检卷'
            : (reviewOnlyMode ? '判 AI 判不了的'
              : (all ? '辅助批阅（全部记录）' : (isAuditPool ? '核对抽检卷' : '核对答卷'))))));
  }
  if ($('view-review')) $('view-review').classList.toggle('readonly', reviewReadOnly);
  switchView('review');
  renderReviewRubric();
  renderReviewItem();
  // 原卷不该让老师去网站上点「下载原卷」：这几份记录里缺图的，软件按记录的原图地址自己拉一遍，
  // 拉回来直接换掉列表里的图，页面不用重开。归档后不再碰网站，这一步必须跳过。
  if (!reviewReadOnly && reviewItems.some(it => !it.image) && window.api.paperRefetchImages) {
    window.api.paperRefetchImages().then(async rf => {
      if (!rf || !rf.filled) return;
      await refreshSession();
      const keep = new Set(reviewItems.map(i => String(i.no)));
      reviewItems = ((currentSession && currentSession.records) || [])
        .filter(r => keep.has(String(r.no))).map(reviewRecToItem);
      if (reviewAllMode) reviewItems.sort(boxesFirst);
      renderReviewItem();
      toast(`已由软件自动下载 ${rf.filled} 份原卷`);
    }).catch(() => {});
  }
  // 老师 2026-12-02 09:04：核对页与复核并行——老师在这看卷，主控同时唤醒子代理
  // 复核有改变的同类卷。只触发一次（recheckStartedWhileReviewing 去重），不阻塞核对。
  if (!reviewReadOnly && !recheckRunning && Number((currentView || {}).recheckTodo || 0) > 0
      && !window.__recheckStartedWhileReviewing) {
    window.__recheckStartedWhileReviewing = true;
    (async () => {
      try {
        const ok = await recheckBeforeGrading(Number(currentView.recheckTodo));
        if (ok) toast('老师核对卷的同时，已让子代理并行复核有改变的同类卷');
      } catch (e) {}
    })();
  }
}

// 退出核对页：主按钮必须跟着变（老师 2026-12-03 08:20）。
// 「改完某一种卷中途退出核对页，则变成当时对应的按钮」——switchView 本身不刷按钮，
// 所以这里补一次 refreshStats + updateStartButton，否则退出来还写着进去前那一类的文案。
function closeReview() {
  if (weeklyReviewModeNow()) { closeWeeklyReview(); return; }
  // 老师离开核对页后，尾卷阶段不再独占站点。否则提交后网站没自动换卷、或老师手动
  // 关闭核对页时，reviewTailMode/tailDirectLoop 会一直为真，普通回评队列被迫让路，
  // 最后一份教师分就会永远停在“待回写”。
  // 一次性清空全部尾卷租约并作废旧 token：在途的抓卷/换卷/看门狗从此续期失败、自动退出，
  // 也不会再在 finally 里把新开启的租约清掉。
  TailLease.reset();
  // F209：退出核对页时清掉没给分的直判假记录（老师「没给分的尾卷不要进记录」「退出一次多一份」）
  if (window.api.tailCleanUnscored) {
    window.api.tailCleanUnscored().then((r) => {
      if (r && r.removed > 0) refreshSession();
    }).catch(() => {});
  }
  switchView('dashboard');
  refreshStats(true).then(() => updateStartButton()).catch(() => updateStartButton());
}
function reviewCurrent() { return reviewItems[reviewIndex] || null; }

// 红框标签统一口径（老师 2026-11-30）：只显示「得分点·分值」，不显示学生答案原话/判语。
// 旧记录里可能还留着「不认同该观点」这类自由文字，渲染时在这里强制归一。
function annotationLabelOf(a, i = 0) {
  const sc = Number(a && (a.score != null ? a.score : String(a.label || '').replace(/[^\d.-]/g, '')));
  const scoreTxt = Number.isFinite(sc)
    ? (Number.isInteger(sc) ? String(sc) : String(Math.round(sc * 10) / 10))
    : '';
  const rawLabel = String((a && a.label) || '');
  let point = String((a && (a.point || a.id)) || '').replace(/\s+/g, '').slice(0, 12);
  if (!point && rawLabel.includes('·')) point = rawLabel.split('·')[0].replace(/\s+/g, '').slice(0, 12);
  // v373：得分点 id 可能是 p1 / point2 / 纯数字，统一显示成「得分点N」；
  // 自由文字（旧记录里的判语）也退回「得分点N」，绝不把 id 或判语画到框上。
  // v375：v373 那个分支把「不是得分点N」的一律改写成得分点N，
  // 会把自定义名称（如「列式正确」「①过程分」）全部抹掉——旧机长期用自定义名，会显示错。
  // 现在只处理两类：p1/point2 这类 id，和空/纯数字；其余原样保留。
  const idm = point.match(/^(?:p|point|pt)\s*(\d+)$/i);
  if (idm) point = `得分点${idm[1]}`;
  else if (!point || /^\d+(\.\d+)?分?$/.test(point)) {
    const lm = rawLabel.match(/^(得分点\s*\d+)/);
    point = lm ? lm[1].replace(/\s+/g, '') : `得分点${i + 1}`;
  }
  return scoreTxt ? `${point}·${scoreTxt}分` : point;
}

function renderAnnotations(list, layerId = 'annotationLayer') {
  const layer = $(layerId);
  if (!layer) return;
  layer.innerHTML = '';
  (list || []).forEach((a, i) => {
    const d = document.createElement('div');
    d.className = 'annotation-box';
    d.style.left = (Number(a.x) || 0) + '%';
    d.style.top = (Number(a.y) || 0) + '%';
    d.style.width = (Number(a.w) || 0) + '%';
    d.style.height = (Number(a.h) || 0) + '%';
    d.textContent = annotationLabelOf(a, i);
    // F141/F165：API 内置 AI 有时把框画在顶部题干/标签上（y<20% 且扁）——标「?」提醒。
    // 但 WB 子代理标框准确、且这套卷的答案本就写在卷面第一行（y≈10%）——
    // WB 模式下标「?」全是误报，反而误导老师（老师 10:27 截图问「怎么和别的不一样」）。
    // 所以只有 API 模式（apiAutoMode）才标可疑框。
    const yy = Number(a.y) || 0, hh = Number(a.h) || 0;
    if (apiModeNow() && apiAutoMode && yy < 20 && hh <= 12) {
      d.classList.add('ann-suspect');
      d.title = '⚠ 可疑红框：位置贴顶（y=' + yy + '%），可能框到印刷体题干而非手写答案；请对照原卷核对，忽略此框自行定分';
      d.textContent = '? ' + d.textContent;
    }
    layer.appendChild(d);
  });
}

// 就地改一条批阅意见：分数、待复核标记都不动，只把这句话改准确。
// 别处（判例、同类卷依据、待回评表）读的都是同一个字段，改完自动跟上。
async function saveOpinionEdit(no, text, after, alsoNos, opts = {}) {
  const r = await window.api.sessionFeedbackEdit({ no, comment: text, alsoNos: alsoNos || [] });
  if (!r || !r.ok) { toast((r && r.error) || '改意见失败', true); return false; }
  // skipNos：老师选了「跳过本来就 0 分的那几份」，要说清楚跳了几份，别让他以为整批都改了
  const skipN = (opts.skipNos || []).length;
  const tail = skipN ? `；按你的选择跳过了 ${skipN} 份该点本来就 0 分的` : '';
  toast(r.synced ? `已改，并同步到同类的 ${r.synced} 份${tail}` : `这条意见已改，判例和同类卷依据同步更新${tail}`);
  if (after) await after();
  return true;
}

// 生成一个就地编辑器：保存成功走 onSaved，取消/Esc 走 onCancel
// extra：{ label, nos } —— 多给一个「连同同类一起改」的按钮（同类卷页面用）
function buildOpinionEditor(no, current, onSaved, onCancel, extra) {
  const wrap = document.createElement('div');
  wrap.className = 'op-edit';
  const extraBtn = extra && extra.nos && extra.nos.length
    ? `<button class="btn tiny" data-op="save-all">${esc(extra.label || '连同同类一起改')}</button>`
    : '';
  wrap.innerHTML = `<textarea rows="3" placeholder="把这条批阅意见改准确；不想留就点「撤回」"></textarea>
    <div class="op-edit-ops">
      <button class="btn tiny primary" data-op="save">保存</button>
      ${extraBtn}
      <button class="btn tiny ghost" data-op="cancel">取消</button>
      <span class="hint-inline">分数不变；后续判例和同类卷都按这句话算</span>
    </div>`;
  const ta = wrap.querySelector('textarea');
  ta.value = String(current || '');
  const close = () => { wrap.remove(); };
  // 批量改之前先照一眼：这批里有几份「这个点本来就 0 分」。
  // 一次会话可能连点好几次保存，暂停节流只防连点，不拦真的想改。
  let askStash = null;
  const askRow = () => {
    let box = wrap.querySelector('.op-ask');
    if (box) return box;
    box = document.createElement('div');
    box.className = 'op-ask';
    wrap.appendChild(box);
    return box;
  };
  const clearAsk = () => { const b = wrap.querySelector('.op-ask'); if (b) b.remove(); };
  wrap.addEventListener('click', async ev => {
    const b = ev.target && ev.target.closest ? ev.target.closest('[data-op]') : null;
    if (!b) return;
    const op = b.dataset.op;
    if (op === 'cancel') { close(); if (onCancel) onCancel(); return; }
    if (op === 'ask-cancel') { clearAsk(); return; }
    b.disabled = true;
    let alsoNos = op === 'save-all' ? extra.nos : [];
    let skipZero = false;
    if (op === 'ask-skip' && askStash) { alsoNos = askStash.all; skipZero = true; }
    if (op === 'ask-all' && askStash) { alsoNos = askStash.all; }
    // 第一次点「连同同类一起改」：先问该得分点已 0 分的那几份要不要一起标
    if (op === 'save-all' && extra && extra.nos && extra.nos.length) {
      try {
        const pv = await window.api.sessionFeedbackPreview({ no, alsoNos: extra.nos });
        if (pv && pv.ok && pv.resolved && pv.zero > 0) {
          askStash = { all: pv.zeroNos && pv.zeroNos.length ? extra.nos.filter(x => !pv.zeroNos.includes(x)) : extra.nos, zero: pv.zero, zeroNos: pv.zeroNos || [] };
          const rest = askStash.all.length;
          const box = askRow();
          box.innerHTML = `<span class="op-ask-text">这 ${pv.total} 份里有 <b>${pv.zero}</b> 份「${esc(pv.point || '该得分点')}」本来就 0 分，也要一起标吗？</span>
            <span class="op-ask-ops">
              <button class="btn tiny primary" data-op="ask-all">一起标（${pv.total} 份）</button>
              <button class="btn tiny ghost" data-op="ask-skip">跳过这 ${pv.zero} 份（标 ${rest} 份）</button>
              <button class="btn tiny ghost" data-op="ask-cancel">先不标</button>
            </span>`;
          b.disabled = false;
          return;
        }
      } catch (e) { /* 拿不到统计就照旧整批标，不要因此卡住老师 */ }
    }
    if (skipZero && askStash && askStash.zeroNos && askStash.zeroNos.length) {
      alsoNos = askStash.all;
    }
    clearAsk();
    const ok = await saveOpinionEdit(no, ta.value, onSaved, alsoNos, { skipNos: skipZero && askStash ? askStash.zeroNos : [] });
    b.disabled = false;
    if (!ok) return;
    // 保存成功后页面会整体重绘，编辑器可能已被移除，这里不再手动 close
  });
  ta.addEventListener('keydown', ev => {
    if (ev.key === 'Escape') { ev.preventDefault(); close(); if (onCancel) onCancel(); }
    if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); wrap.querySelector('[data-op="save"]').click(); }
  });
  setTimeout(() => { try { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); } catch (e) {} }, 0);
  return wrap;
}

// host 是被替换掉的那段文字容器；改完把 host 换回来
function openOpinionEditor(host, no, current, after) {
  if (!host || !no) return;
  if (host.dataset.editing === '1') return;
  host.dataset.editing = '1';
  const prevDisplay = host.style.display;
  host.style.display = 'none';
  const wrap = buildOpinionEditor(no, current, after, () => {
    host.style.display = prevDisplay;
    delete host.dataset.editing;
  });
  host.after(wrap);
}

// 已提交的批改意见按时间倒序列出；最新一条可撤销
function renderCommentLog(rec, item) {
  const box = $('reviewCommentLog');
  if (!box) return;
  const all = Array.isArray(rec && rec.reviewLog) ? rec.reviewLog.slice().reverse() : [];
  // 闸门里的 item 可能没带 needsRecheck（它是发闸门那一刻的快照），以记录本身为准
  const needsRe = !!((rec && rec.needsRecheck) || (item && item.needsRecheck));
  const pending = needsRe
    ? String((rec && rec.feedbackComment) || (item && item.feedbackComment) || '')
    : '';
  if (!all.length && !pending) { box.hidden = true; box.innerHTML = ''; return; }
  box.hidden = false;
  const rows = [];
  // 周测统一页的判例来自不同题目子会话：同一个题号在不同题里可能重复，且撤销/改意见要跨会话回退
  // 分数、判例库、网站回评，不能按裸 no 操作当前会话（父会话里没有这份卷）。统一页先不提供这两个按钮；
  // 需要撤销时到对应题目子会话的“历史记录”里处理。
  const weeklyUnified = weeklyReviewModeNow();
  if (pending) {
    // 这条来自 feedback 链路（或同类卷批量标记），结构上原本没有撤销按钮；
    // 撤回只清标记、不动分数，避免老师填错意见后无从下手。
    const noAttr = esc((item && item.no) || (rec && rec.no) || '');
    // 判例状态要说实话：只有老师核定过的才会进 prompt
    const inCases = !!(rec && (rec.allReviewed || rec.reviewedAt || /教师/.test(String(rec.source || ''))));
    const caseText = inCases ? ' · 已纳入后续判例' : ' · 复核后进判例';
    // 老师意见是对 AI 判分理由的补充，这里把 AI 原判一并摆出来，避免看起来像另起一条结论
    const aiLine = rec && rec.aiScore != null
      ? `<div class="rl-sub">AI 原判 ${esc(rec.aiScore)} 分${String(rec.reason || '').trim() ? '：' + esc(clip60(rec.reason)) : ''}</div>`
      : '';
    const pendPt = pointTagText(rec && (rec.feedbackPoint || rec.teacherPoint));
    rows.push(`<div class="rl-item rl-pending">
      <span class="rl-tag">老师补充</span>
      ${pendPt ? `<span class="rl-tag">针对 ${esc(pendPt)}</span>` : ''}
      <span class="rl-text">${esc(pending)}${aiLine}<span class="rl-flag">待按此复核${caseText}</span></span>
      ${weeklyUnified ? '<span class="rl-flag">请到该题子会话处理此意见</span>' : `<button class="btn tiny ghost rl-undo" data-fbedit="${noAttr}" title="就地改这条意见，分数和待复核标记都不动">改</button>
      <button class="btn tiny ghost rl-undo" data-fbundo="${noAttr}" title="撤回这条判例：意见、得分点、判例副作用一起收回，按它改过的同类卷标待重判">撤回判例</button>`}
    </div>`);
  }
  all.forEach((l, i) => {
    // at 是 ISO(UTC)，必须按本地时区显示，否则老师看到的时间差 8 小时
    let t = '';
    if (l.at) {
      const d = new Date(l.at);
      t = Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
    }
    const scoreText = l.score == null ? '难卷' : `${l.score} 分`;
    const undone = !!l.undone;
    const canUndo = i === 0 && !undone && !weeklyUnified;
    // 最新一条对应的就是 record 上那个点位；旧的日志没存，不硬猜
    const rowPt = i === 0 && rec ? pointTagText(rec.teacherPoint) : '';
    rows.push(`<div class="rl-item${undone ? ' rl-undone' : ''}">
      <span class="rl-time">${esc(t)}</span>
      <span class="rl-score">${esc(scoreText)}</span>
      ${rowPt ? `<span class="rl-tag">${esc(rowPt)}</span>` : ''}
      <span class="rl-text">${esc(l.comment || '（没写意见）')}</span>
      ${canUndo ? `<button class="btn tiny ghost rl-undo" data-undo="${esc(rec.no || '')}" title="撤回这条判例：分数、意见、得分点、判例副作用一起收回，当场写回网站">撤回判例</button>` : (undone ? '<span class="rl-flag">已撤回</span>' : '')}
    </div>`);
  });
  box.innerHTML = `<div class="rl-head">${weeklyUnified ? '已提交判例 · 最新在上（周测统一页暂不支持改意见或撤销；需要时请到对应题目子会话的“历史记录”处理）' : '已提交判例 · 最新在上，可撤回最近一条（改分 + 意见 + 得分点一起撤）'}</div>` + rows.join('');
}

// 撤销最近一次提交：先把网站回评改回提交前的分数，成功后才回退本地
let undoArmed = { no: '', at: 0 };

async function undoReviewDecision(no, btn) {
  const rec = ((currentSession && currentSession.records) || []).find(r => r.no === no);
  if (!rec) { toast('未找到这份答卷', true); return; }
  const logs = Array.isArray(rec.reviewLog) ? rec.reviewLog.filter(x => !x.undone) : [];
  const log = logs[logs.length - 1];
  if (!log) { toast('这份没有可撤销的记录', true); return; }
  // 二次点击确认：撤销会把网站回评也改回去，避免误触
  if (undoArmed.no !== no || Date.now() - undoArmed.at > 4000) {
    undoArmed = { no, at: Date.now() };
    if (btn) { btn.textContent = '再点一次撤销'; btn.classList.add('danger'); }
    toast('撤销会把分数改回提交前并同步网站，确认请再点一次');
    setTimeout(() => {
      if (undoArmed.no === no) {
        undoArmed = { no: '', at: 0 };
        const b = document.querySelector(`#reviewCommentLog [data-undo="${no}"]`);
        if (b) { b.textContent = '撤销'; b.classList.remove('danger'); }
      }
    }, 4000);
    return;
  }
  undoArmed = { no: '', at: 0 };
  if (btn) { btn.disabled = true; btn.textContent = '撤销中…'; }
  try {
    // 这条记录来自「抽看后退回」：走专门的撤回，分数/红框/AI 结论/状态一起还原。
    // 老师 2026-12-03 21:00：同步按钮已删，撤回必须当场把分写回网站——
    // 原来只排 siteSyncPending 等老师点同步，现在没人点，分就丢在网站上了。
    if (log.kind === 'reject' || /抽看后驳回/.test(String(log.comment || ''))) {
      const target = log.fromScore;
      const rec0 = ((currentSession && currentSession.records) || []).find(r => r.no === no);
      if (Number.isFinite(Number(target)) && rec0 && Number(rec0.score) !== Number(target)) {
        const reviewed = await siteReviewRescore(no, Number(target), rec0);
        if (!reviewed.ok) { toast(reviewed.error || '回评写回失败，撤回未生效', true); return; }
      }
      const rr = await window.api.sessionRejectUndo({ no });
      if (!rr || !rr.ok) { toast((rr && rr.error) || '撤回失败', true); return; }
      toast(`已撤回这次退回，分数恢复成 ${rr.score} 分并写回网站`);
      await refreshSession();
      renderReviewItem();
      return;
    }
    let syncTip = '';
    if (log.siteSynced) {
      if (log.fromScore == null) {
        // 原来这份没有分数（难卷），网站上已被改成具体分数，只能提示老师手动撤回
        syncTip = '；这份原来没有分，网站上的分数需要你在网站手动撤回';
      } else {
        const r = await siteReviewRescore(no, log.fromScore, rec);
        if (!r.ok) { toast('网站回评改回失败：' + (r.error || '未知错误'), true); return; }
        syncTip = `，网站分数已改回 ${log.fromScore} 分`;
      }
    }
    const res = await window.api.sessionReviewUndo({ no });
    if (!res.ok) { toast(res.error, true); return; }
    toast('已撤回这条判例（分数、意见、得分点一起收回）' + syncTip);
    await refreshSession();
    renderReviewItem();
  } finally {
    if (btn && btn.isConnected) btn.disabled = false;
  }
}

// 撤回一条「待按此意见复核」标记：只清标记不改分；要改分请用右侧「教师打分」
async function undoFeedbackOpinion(no, btn) {
  if (!no) { toast('找不到这份答卷', true); return; }
  if (btn) { btn.disabled = true; btn.textContent = '撤回中…'; }
  try {
    const r = await window.api.sessionFeedbackUndo({ no });
    if (!r.ok) { toast(r.error || '撤回失败', true); return; }
    toast(`已撤回这条判例${r.affected ? `，${r.affected} 份按它改过的同类卷将重判` : ''}`);
    await refreshSession();
    const item = reviewItems.find(i => String(i.no) === String(no));
    if (item) { item.needsRecheck = false; item.feedbackComment = ''; }
    renderReviewItem();
  } finally {
    if (btn && btn.isConnected) { btn.disabled = false; btn.textContent = '撤回此意见'; }
  }
}

// 难卷/待办清单：老师点一下卷号就跳过去，不用靠「上一份/下一份」慢慢翻。
function renderReviewCaseList(activeNo) {
  const list = $('reviewCaseList');
  if (!list) return;
  if (!reviewOnlyMode || !reviewItems.length) { list.hidden = true; return; }
  list.hidden = false;
  if ($('reviewCaseListTitle')) $('reviewCaseListTitle').textContent = weeklyReviewModeNow() ? '周测统一待办（全部题目）' : (reviewBlockerMode ? '待处理清单' : (reviewAuditMode ? '抽检清单' : '难卷清单'));
  if ($('reviewCaseListCount')) $('reviewCaseListCount').textContent = `共 ${reviewItems.length} 份`;
  const items = $('reviewCaseListItems');
  if (!items) return;
  const activeItem = reviewCurrent();
  items.innerHTML = reviewItems.map(it => {
    const done = !!it.resolved && !it.needsRecheck;
    const active = weeklyReviewModeNow()
      ? !!(activeItem && reviewItemKey(it) === reviewItemKey(activeItem))
      : it.no === activeNo;
    const cls = ['review-case-chip', active ? 'active' : '', done ? 'done' : ''].filter(Boolean).join(' ');
    const qtag = weeklyReviewModeNow() ? `第${esc(it.weeklyQuestionNo)}题 · ` : '';
    const kinds = weeklyReviewModeNow() ? (it.reviewQueues || []).map(k => ({ hard: '难卷', recheck: '二评', audit: '抽检', tail: '尾卷' }[k] || k)).join('/') : '';
    const tip = weeklyReviewModeNow() ? (kinds || '周测待办') : (it.hardOpinion ? 'AI 已给辅助意见' : (it.hard ? 'AI 判不了' : '有新批改意见'));
    return `<button class="${cls}" data-case-no="${esc(it.no)}" data-case-key="${esc(reviewItemKey(it))}" title="${tip}">${qtag}${esc(simShortNo(it.no))}${kinds ? ' · ' + esc(kinds) : ''}${done ? ' ✓' : ''}</button>`;
  }).join('');
}

// 难卷必须同时让老师看到两份不同信息：
//   判分理由 = 能看清的作答怎么给/扣分、哪一点受阻（帮助老师直接定分）；
//   难卷理由 = 具体卡在哪一问/哪一空、为何不能唯一判分（说明为什么交回）。
// 新记录分字段保存；旧记录兼容旧 offlineDoubt/recheckDoubt，但不把同一句话重复显示两遍。
function hardReasonTexts(rec) {
  const r = rec || {};
  const clean = v => String(v == null ? '' : v).trim();
  const explicitJudge = clean(r.offlineJudgeWhy || r.hardJudgeReason || r.judgeReason);
  const explicitHard = clean(r.offlineHardWhy || r.hardReason || r.offlineHardReason);
  if (explicitJudge || explicitHard) {
    const legacyWhy = clean(r.offlineWhy || r.reason);
    const legacyDoubt = clean(r.offlineDoubt || r.recheckDoubt);
    const judge = explicitJudge || legacyWhy || (legacyDoubt !== explicitHard ? '' : '');
    const hardReason = explicitHard || legacyDoubt || clean(r.recheckWhy);
    return { judge, hard: hardReason && hardReason !== judge ? hardReason : '' };
  }
  const why = clean(r.offlineWhy || r.reason);
  const doubt = clean(r.offlineDoubt || r.recheckDoubt);
  if (why && doubt && why !== doubt) return { judge: why, hard: doubt };
  if (doubt) return { judge: '', hard: doubt };
  if (why) return { judge: why, hard: '' };
  return { judge: '', hard: '' };
}
function hardReasonLines(rec) {
  const parts = hardReasonTexts(rec);
  const lines = [];
  if (parts.judge) lines.push(`判分理由：${parts.judge}`);
  if (parts.hard) lines.push(`难卷理由：${parts.hard}`);
  return lines;
}
function renderHardOpinionBox(rec, hard) {
  const box = $('reviewAiOpinion');
  if (!box) return;
  const opinion = String(rec.hardOpinion || '').trim();
  // 周测尾卷是逐份对照原卷定分，不是 AI 判不了的难卷；不要用“难卷”辅助意见框误导老师。
  const tailOnly = weeklyReviewModeNow() && !!(rec.tailDirect || rec.tailPred || rec.tailConfirm);
  const show = !reviewReadOnly && !tailOnly && (hard || !!opinion);
  box.hidden = !show;
  if (!show) return;
  const text = $('reviewAiOpinionText');
  if (text) {
    const weekly = weeklyReviewModeNow();
    const reasonLines = hardReasonLines(rec);
    // 新的双理由记录必须有判分理由；旧记录确实没存到的，明确说明缺失，不拿难卷理由冒充。
    if (hard && !opinion && reasonLines.length) {
      const parts = hardReasonTexts(rec);
      if (!parts.judge) reasonLines.unshift('判分理由：旧记录未单独保存（仅保留难卷理由）');
      if (!parts.hard) reasonLines.splice(1, 0, '难卷理由：旧记录未单独保存');
    }
    const head = opinion
      ? `${opinion}${rec.hardOpinionPossibleScore != null ? `\n倾向分数：${rec.hardOpinionPossibleScore} 分（仅供参考，分数由你定）` : ''}`
      : '';
    const reasons = reasonLines.join('\n');
    const bodyText = head && reasons ? `${head}\n${reasons}` : (head || reasons || 'AI 未能唯一确定给分');
    text.textContent = `${bodyText}\n${weekly
      ? '请对照本题评分标准、官方答案和原卷逐点评分；分数只由老师确定。'
      : '可以点「生成意见」让 AI 再看一遍原卷，给你一份辅助判卷意见；它不会改分。'}`;
  }
  const btn = $('btnGenHardOpinion');
  if (btn) {
    btn.hidden = reviewReadOnly || weeklyReviewModeNow();
    btn.textContent = opinion ? '重生成意见' : '生成意见';
  }
}

function renderReviewItem() {
  const item = reviewCurrent();
  if (!item) return;
  const rec = weeklyReviewRecord(item);
  const weeklyAllMode = weeklyAllReviewModeNow();
  if ($('reviewWeeklyQuestion')) $('reviewWeeklyQuestion').hidden = !weeklyAllMode;
  viewedItems.add(reviewItemKey(item));
  // 尾卷是一卷一阅：列表里只放「已经判好、等老师放行」的那几份，所以一判好就只有 1 份，
  // 顶栏写成 1 / 1 老师会以为尾卷只剩一份（2026-12-03 08:51 截图问的就是这个）。
  // F193（老师 2026-12-09 12:32「数量没和尾卷对应上」）：直判模式下分母不能用写死的 12——
  // 网站已阅453/总463 时只剩10份，却显示核对 1/12，老师一眼看出对不上。
  // 分母用真实剩余尾卷数 tailLeftTotal()（按网站还差多少 + 已判未交取大），
  // 保底不小于当前序号，避免分母小于分子。老版固定12只在"还没读到网站进度"时兜底。
  let tailDenom = reviewItems.length;
  const isTailDirect = !!(rec && rec.tailDirect);
  // 父页投影的待核尾卷只带 tail 标签；它没有 AI 分是走逐份直评通道，不能叫“难卷”。
  const weeklyPendingTail = isTailDirect && weeklyReviewModeNow()
    && (item.reviewQueues || []).includes('tail') && !(item.reviewQueues || []).some(k => k !== 'tail');
  if (TailLease.review) {
    try {
      const v = currentView || {};
      // F214（老师「核对页分母10 和 待批改9 对不上」）：直接用 v.todo（=total−done，
      // done=录入真分），和仪表盘「未批」完全同一个字段、同一口径，必然一致。
      // 旧版用 total−v.done 单独算，和 todo 差1（核对10 vs 未批9）。
      // todo 不可用时（没读到进度）退回 tailLeftTotal/keepTail 兜底。
      let realLeft = Number(v.todo);
      if (!Number.isFinite(realLeft) || realLeft < 0) {
        realLeft = Number(tailLeftTotal()) || Number(offlineKeepTail()) || 0;
      }
      // F218（老师「分母按这次点进去的份数固定」）：直判尾卷分母 = 本次已交份数 + 当前剩余。
      // 交一份→已交+1、剩余−1，两者之和恒定 = 点进去那一刻的剩余总数（如9），
      // 所以显示 1/9→2/9→…→9/9，分母不随判卷递减。
      // F232：分子用 reviewSeq（显示序号=已交+1），不再用 reviewIndex（已固定0做数组索引）。
      const denomBase = isTailDirect ? (reviewSeq - 1) + realLeft : realLeft;
      tailDenom = Math.max(denomBase || reviewItems.length, reviewSeq);
    } catch (e) { tailDenom = Math.max(offlineKeepTail(), reviewItems.length); }
  }
  $('reviewIndex').textContent = `${isTailDirect ? reviewSeq : reviewIndex + 1} / ${tailDenom}`;
  if ($('reviewScope')) {
    // F331：核对页只显示当前一份尾卷，但「本次记录」是本地已落盘的本次任务记录总数，
    // 不是 reviewItems.length（尾卷直判恒为1）。「网站已阅」必须用真实 siteDone，
    // 不能拿 view.done（本地已录真分的份数）冒充。两者口径不同，不能再混用。
    const siteDone = Number((currentView && currentView.siteDone) || 0);
    const localDone = Number((currentView && currentView.localDone) || 0);
    const gap = Math.max(0, siteDone - localDone);
    $('reviewScope').textContent = weeklyAllMode
      ? `当前显示 ${reviewItems.length} 份批阅记录 · 当前第${item.weeklyQuestionNo}题 · 可回看分数、逐点理由和红框`
      : (weeklyReviewModeNow()
      ? `全部题目共 ${reviewItems.length} 份待办 · 当前第${item.weeklyQuestionNo}题 · 不切换子会话`
      : `本次记录 ${localDone} · 网站已阅 ${siteDone}/${Number((currentView && currentView.total) || 0)}${gap ? `（差 ${gap} 份，网站已阅含外部或历史占位记录）` : ''}${item.needsRecheck ? ' · 需按新意见复核' : ''}`);
  }
  $('reviewNo').textContent = weeklyReviewModeNow()
    ? `第${item.weeklyQuestionNo}题 · ${item.no} · ${(item.reviewQueues || []).map(k => ({ hard: '难卷', recheck: '二评', audit: '抽检', tail: '尾卷' }[k] || k)).join('/')}`
    : String(item.no);
  // 全部记录回看时，主显示必须是最终采纳分（老师分优先），AI 原分仅在
  // 与最终分不同时作为附注保留；不能把老师定分后的卷继续显示成 AI 0 分。
  const finalReviewScore = item.score == null ? item.aiScore : item.score;
  if ($('reviewAiLabel')) $('reviewAiLabel').textContent = weeklyAllMode ? '最终分数：' : 'AI 分：';
  $('reviewAi').textContent = finalReviewScore == null
    ? (weeklyPendingTail ? '—（待核尾卷）' : '—（难卷）') : String(finalReviewScore);
  if ($('reviewAiRaw')) {
    $('reviewAiRaw').textContent = weeklyAllMode && finalReviewScore != null && item.aiScore != null
      && Number(finalReviewScore) !== Number(item.aiScore)
      ? `（原始 AI 分：${item.aiScore}）` : '';
  }
  // 归档只读：打分框被隐藏，教师分要在右侧明确显示，不能让老师看不到最终结果
  if ($('archiveScoreLine')) {
    $('archiveScoreLine').hidden = !reviewReadOnly;
    if (reviewReadOnly) $('archiveScoreVal').textContent = item.score == null ? '—' : String(item.score);
  }
  // F164（老师 10:26「得分点明细不用写」）：撤销 F157 机械明细，只显示 AI 理由本身。
  // 理由已由 F158 要求逐点写「学生写了什么→得/不得分原因」，不需要再列 got/max。
  $('reviewReason').textContent = String(item.reason || rec.reason || '').trim() || 'AI 判断';
  $('reviewImg').src = item.image || rec.image || '';
  if (!item.image && !rec.image) fillImageElement($('reviewImg'), rec, item.weeklyOwnerId || undefined);
  const boxSource = Array.isArray(rec.annotations) && rec.annotations.length
    ? rec.annotations : (Array.isArray(rec.offlineAnnotations) ? rec.offlineAnnotations : []);
  draftAnnotations = boxSource.map(a => ({ ...a }));
  renderAnnotations(draftAnnotations);
  // 已提交的意见不再回填输入框（避免误以为没提交），记录统一显示在下方
  if ($('teacherComment')) {
    $('teacherComment').value = '';
    $('teacherComment').placeholder = rec.teacherComment
      ? '本次已提交的意见见下方记录；在这里再写会追加一条并同步网站'
      : '写给后续评分参考：这份为什么给/不给分。提交后自动清空，下面留记录';
  }
  renderCommentLog(rec, item);
  const done = !!item.resolved;
  // 记录上的标记比闸门快照新：以记录为准
  const needs = !!(item.needsRecheck || rec.needsRecheck);
  const tailTeacherOnly = !!(weeklyReviewModeNow() && (weeklyPendingTail || isTailDirect));
  const status = $('reviewStatus');
  status.textContent = weeklyAllMode
    ? (rec.needsRecheck ? '需按教师新意见复核' : (rec.score == null ? '已批改（尚无分数）' : `已批改：${rec.score} 分${rec.score !== item.aiScore && item.aiScore != null ? `（AI ${item.aiScore} 分）` : ''}`))
    : needs
    ? '需按教师新意见复核'
    : (tailTeacherOnly
      ? (done ? '已提交教师分 ' + (item.score == null ? '—' : item.score) : '需要老师判分')
      : (done ? (item.score != null && item.score !== item.aiScore ? '已核对：教师分 ' + item.score : '已核对：没问题') : '未核对'));
  status.className = 'review-status' + (done && !needs ? ' ok' : '');
  // F119：第三批（尾卷期）显示 AI 接管状态——start.flag 存在=AI 已接管；缓存由定时器刷新。
  try {
    const bs = $('batch3AiStatus');
    if (bs && atTailPause()) {
      bs.hidden = false;
      // F143：API 模式全程不需要 WB——不显示"点核对按钮复制指令"那套 WB 话术。
      if (cfg && cfg.aiMode && cfg.aiMode !== 'wbproxy') {
        bs.innerHTML = 'API 内置 AI：<b>批改中 · 无需 WorkBuddy</b>（核对页直接确认，AI 自动继续判下一份）';
        bs.style.color = '#047857';
      } else {
        const on = !!window.__batch3AiOn;
        $('batch3AiState').textContent = on ? 'AI 已接管' : '等待 AI 接管（点核对按钮会复制指令）';
        $('batch3AiState').style.color = on ? '#047857' : '#b45309';
      }
    } else if (bs) { bs.hidden = true; }
  } catch (e) {}
  // 打分框一律是**整卷总分**：网站回评只认整卷分，
  // 只有「同类卷」列表上的分数才是这一空的得分（老师 14:4x 纠正：只改列表，不动这里）。
  const scoreInput = $('reviewScore');
  if (weeklyReviewModeNow() && Number(item.weeklyFullScore) > 0) scoreInput.max = String(item.weeklyFullScore);
  else scoreInput.removeAttribute('max');
  scoreInput.step = weeklyReviewModeNow() && Number(item.weeklyScoreStep) > 0 ? String(item.weeklyScoreStep) : '0.5';
  if (item.placeholder) {
    scoreInput.value = '';
    scoreInput.placeholder = PLACEHOLDER_MARK;
    scoreInput.title = '这是 0 分占位，还没有真分；填了教师分才会改';
  } else {
    scoreInput.value = item.score == null ? '' : String(item.score);
    scoreInput.placeholder = '';
    scoreInput.title = '';
  }
  if ($('reviewScoreLabel')) $('reviewScoreLabel').textContent = weeklyReviewModeNow()
    ? `教师打分（满分 ${item.weeklyFullScore || '—'} 分）` : '教师打分';
  if ($('reviewScoreOk')) $('reviewScoreOk').textContent = '按此分通过';
  if ($('reviewTip')) {
    $('reviewTip').textContent = reviewReadOnly
      ? '本任务已归档（只读）：左边是原卷与得分点红框，右边是 AI 分、判断理由和教师意见。可以上一份/下一份查看，改分、回评、标注、找同类卷等操作已关闭。'
      : (tailTeacherOnly
        ? '需要老师判分：对照评分标准看原卷，填写教师分后点「按此分通过」。提交并回读确认后，会直接留在本页读取下一份尾卷，不跳回工作台。'
      : (weeklyAllMode
        ? '辅助批阅模式：可回看本次周测五道题的全部原始记录、最终分数、逐点理由与老师标注的红框；顶部题号选择只切换显示范围，不改成绩和原卷。'
      : (weeklyReviewModeNow()
        ? '这里汇总周测全部题目的待办。难卷填本题教师分后点「按此分通过」，会记回对应子任务并按原流程写回网站；二评核对后点「没问题」或改分提交。提交后自动留在此清单并切到下一份，不会跳去子会话。'
        : '没问题的卷不用改，点「没问题」确认；有问题或要改分数，填教师分走网站回评。提交后意见进下面的记录，填错了点「撤回判例」会把分数、意见、得分点一起收回并同步到网站。同一条意见涉及多份卷时，点「找同类卷」把这些卷一次找出来批量改分。选完自动切下一份，随时可回看重改。')));
  }
  const simBtn = $('btnFindSimilar');
  if (simBtn) simBtn.hidden = weeklyReviewModeNow();
  const hard = !weeklyPendingTail && !!(item.hard || item.aiScore == null || rec.offlineState === 'undecided');
  // 老师 2026-12-04 14:19：尾卷点「没问题」或提交分数后，确认按钮不能再按——
  // 不能再按出下一份卷的进度态（判卷中/正在标注得分点）。已确认就锁住两个确认按钮，
  // 状态明确写"已确认、待交卷"，让老师清楚这份等主按钮交卷、不是已经进到下一份。
  const tailLocked = !!(TailLease.review && item.resolved);
  for (const id of ['reviewOk', 'reviewScoreOk']) {
    const el = $(id);
    if (!el) continue;
    if (tailLocked) el.dataset.locked = '1'; else delete el.dataset.locked;
  }
  $('reviewOk').hidden = tailTeacherOnly;
  $('reviewOk').disabled = tailLocked || hard || tailTeacherOnly;
  $('reviewScoreOk').disabled = tailLocked;
  $('reviewOk').title = tailLocked
    ? '这份尾卷已确认，等主按钮交卷；交完才会切到下一份'
    : (tailTeacherOnly ? '尾卷需要老师判分，请填写教师分后点「按此分通过」' : (hard ? '难卷没有 AI 分，请用教师打分' : ''));
  if ($('reviewScoreOk')) {
    $('reviewScoreOk').textContent = tailTeacherOnly && tailLocked ? '已提交，正在读取下一份…' : '按此分通过';
  }
  renderReviewCaseList(item.no);
  renderHardOpinionBox(rec, hard);
  // 尾卷一次只放行一份：不让它在这个列表里前后跳，避免把已放行的旧尾卷再交一次。
  $('reviewPrev').disabled = TailLease.review || reviewIndex <= 0;
  $('reviewNext').disabled = TailLease.review || reviewIndex >= reviewItems.length - 1;
}

// 给按钮挂一个「忙态」：跑起来先变灰改字，跑完恢复。
// 复核/改分这类要等网站回评的操作，没有忙态老师会以为没点上。
function bindBusy(id, fn, busyText) {
  const el = $(id);
  if (!el) return;
  el.onclick = async () => {
    if (el.dataset.busy === '1') return;
    const old = el.textContent;
    const wasDisabled = el.disabled;
    el.dataset.busy = '1';
    el.disabled = true;
    el.textContent = busyText || '处理中…';
    try { await fn(); }
    catch (e) { toast((e && e.message) || String(e), true); }
    finally {
      // 老师 2026-12-04 14:19：尾卷确认后 renderReviewItem 会把确认按钮锁住（已确认待交卷），
      // 不能再无条件解开——否则按钮又可按、跳成下一份的进度态。
      // 恢复原则：fn 里若重渲染过（dataset.busy 还在但 disabled 已被 renderReviewItem 改写），
      // 以 renderReviewItem 的最终状态为准；否则恢复点击前的状态。
      if (el.isConnected) {
        delete el.dataset.busy;
        // 老师 2026-12-04 15:31：文案必须先恢复——点击前是「没问题」，提交后不该永远停在
        // 「提交中…」。尾卷确认后按钮锁住（data-locked）只锁 disabled、不锁文案：
        // 文案恢复成「没问题」（或 renderReviewItem 写的新文案），只是不能再按。
        if (el.dataset.locked === '1') {
          el.textContent = old;   // 恢复点击前文案，绝不停在"提交中…"
          return;
        }
        el.disabled = wasDisabled;
        el.textContent = old;
      }
    }
  };
}

async function weeklyReviewDecide(act, item, override, comment) {
  const owner = reviewOwnerPayload(item);
  const key = reviewItemKey(item);
  // 尾卷由老师逐份看原卷定分，走原有「直判尾卷」通道直接交网站并拿回读证明；
  // 只在这一次 IPC 里切到所属子会话，页面仍留在父任务的统一核对页。
  if (item.tailDirect) {
    if (act !== 'correct') { toast('尾卷请填写教师分后点「按此分通过」', true, 6000); return; }
    const busy = await window.api.tailDirectSubmit({ no: item.no, score: override, reason: comment, ...owner }).catch(e => ({ ok: false, error: String((e && e.message) || e) }));
    if (!busy || !busy.ok) {
      toast((busy && busy.error) || '尾卷提交网站失败，当前记录未计为已交', true, 10000);
      return;
    }
    if ($('teacherComment')) $('teacherComment').value = '';
    toast('已按教师分 ' + override + ' 交到网站并回读确认，继续读取下一份周测尾卷…', false, 6000);
    await refreshWeeklyParentPlan();
    if (!weeklyReviewModeNow()) return;
    showWeeklyTailSwitching();
    const fetched = await weeklyTailFetchNext({ afterSubmit: true, planFresh: true });
    if (!weeklyReviewModeNow()) return;
    if (!fetched || !fetched.ok) {
      weeklyReviewLoading = false;
      if ($('reviewStatus')) {
        $('reviewStatus').textContent = '已提交教师分；读取下一份失败';
        $('reviewStatus').className = 'review-status';
      }
      if ($('reviewTip')) $('reviewTip').textContent = '教师分已提交并回读确认。下一份尾卷暂时没读到，请点右上角主按钮重试。';
      updateStartButton();
      return;
    }
    return;
  }
  const ok = await applyDecision(item.no, act, override, comment, draftAnnotations, false, null, owner);
  if (!ok) return;
  if ($('teacherComment')) $('teacherComment').value = '';
  if (!weeklyReviewModeNow()) return;
  if (!reviewItems.length) {
    toast('周测跨题待办已全部处理完；已保存的成绩由软件自动写回，不需要再切子会话', false, 8000);
    await refreshStats(true);
    closeReview();
    updateStartButton();
    return;
  }
  renderReviewItem();
  focusWeeklyRubricForCurrent();
  const left = weeklyReviewUi && weeklyReviewUi.counts ? Number(weeklyReviewUi.counts.total || reviewItems.length) : reviewItems.length;
  toast(`已保存，仍留在周测统一待办；还剩 ${left} 份，已自动跳到下一份`, false, 5000);
}

function showWeeklyTailSwitching() {
  if (!weeklyReviewModeNow()) return;
  weeklyReviewLoading = true;
  const st = $('reviewStatus');
  if (st) {
    st.textContent = '已提交教师分，正在读取下一份尾卷…';
    st.className = 'review-status';
  }
  if ($('reviewTip')) $('reviewTip').textContent = '教师分已回读确认，正在切换到下一份尾卷，请稍候…';
  const scoreBtn = $('reviewScoreOk');
  if (scoreBtn) {
    scoreBtn.dataset.locked = '1';
    scoreBtn.disabled = true;
    scoreBtn.textContent = '正在读取下一份…';
  }
  for (const id of ['reviewOk', 'reviewPrev', 'reviewNext']) {
    const el = $(id);
    if (el) { el.dataset.locked = '1'; el.disabled = true; }
  }
}

async function reviewDecide(act) {
  if (reviewReadOnly) { toast('本任务已归档，不能改分或回评', true); return; }
  const item = reviewCurrent();
  if (!item) return;
  let override;
  if (act === 'correct') {
    const raw = $('reviewScore').value;
    if (String(raw).trim() === '') { toast('请填写教师分数', true); return; }
    override = Number(raw);
  }
  const comment = ($('teacherComment') && $('teacherComment').value || '').trim();
  if (weeklyReviewModeNow()) return weeklyReviewDecide(act, item, override, comment);
  // F178：老师直判尾卷——走专用提交（直接交网站，不依赖主控/AI/回评路径）
  if (item.tailDirect && act === 'correct') {
    if (TailLease.recovering) { toast('正在重新抓取尾卷，请稍候…'); return; }
    const pauseTok = TailLease.pause('tail-direct-submit');
    try {
      let dr = null;
      try {
        dr = await window.api.tailDirectSubmit({ no: item.no, score: override, reason: comment });
      } catch (e) {
        dr = { ok: false, error: '提交失败：' + ((e && e.message) || e) };
      }
      if (!dr || !dr.ok) {
        if (dr && dr.lost) {
          // F331：绝不因检测到换卷就作废记录。保留原记录和老师刚填的分值，由老师决定是否重新进入/再提交。
          toast((dr && dr.error) || '网站当前卷已变化，这次没有提交；本地记录和已填分值仍保留。', true, 8000);
          return;
        }
        toast((dr && dr.error) || '提交失败', true);
        return;
      }
      toast('已按教师分 ' + override + ' 直接交到网站');
      if (dr.identityWarning) toast(dr.identityWarning, true, 9000);
      item.resolved = true;
      item.score = override;
      // 提交成功先同步主进程的权威会话，再判断是否还有下一份。
      // 最后一份交完网站不会换卷；旧逻辑仍空等 18 秒换卷，界面停在旧分数且不提醒结束。
      await refreshSession();
      const remainingTail = ((currentSession && currentSession.records) || [])
        .filter(r => r && r.tailDirect && r.score == null && !r.siteSubmitted && r.siteSubmitState !== 'submitted').length;
      const allDoneNow = !!(currentView && Number(currentView.done) >= Number(currentView.total)
        && Number(currentView.todo || 0) === 0);
      // 本地尾卷逐份抓取，提交后通常没有第二份未提交记录；是否还有下一份要看
      // 本轮剩余的尾卷额度，不能拿 remainingTail==0 当“全交完”，否则每份都会退出。
      const canonicalTailLeft = Number(currentView && currentView.canonical && currentView.canonical.tailPending) || 0;
      const tailLeft = Math.max(remainingTail, canonicalTailLeft);
      if (!tailLeft || allDoneNow) {
        if ($('teacherComment')) $('teacherComment').value = '';
        if (allDoneNow) toast('最后一份已提交成功，本轮批改已全部完成（' + currentView.done + '/' + currentView.total + '）', false, 7000);
        else toast('尾卷已全部提交，本轮没有待处理的尾卷了', false, 6000);
        closeReview();
        updateStartButton();
        return;
      }
      // F182b（老师纠正）：直判模式有判例、没连 WB 时，**软件绝不自己复核改分**——
      // 那等于绕过二评、AI 自己给自己打分。只提醒老师连 WB 走正规二评流程。
      try {
        const pendN = ((currentSession && currentSession.records) || [])
          .filter(r => r && r.needsRecheck && !r.allReviewed && !r.recheckState).length;
        if (pendN) {
          toast(`已按老师分交网站。有 ${pendN} 份同类卷待按判例复核——请重开 WorkBuddy 会话进二评，由新子代理复核（软件不会自己改分）`, true, 8000);
        }
      } catch (e) {}
      // F185：连续模式——提交成功后等网站换卷、自动抓下一份（不重复点按钮）
      // 旧版在这里先等一次整会话刷新（实测 1.6~3.7 秒），再开始等换卷和抓新卷。
      // 主进程已经保存了 dr.record；直接把它交给 advance 识别刚交的卷，成功后抓下一份时只刷新一次。
      const advanced = await tailDirectAdvance(item.no, dr.record);
      if (!advanced) {
        // F250：删掉 F235 的"判完自动比对"（同 F229）——比对改主按钮触发建二评表单（F244/F247），
        // 自动比对会建残缺批次、和表单抢锁/抓图。advance 失败只重画核对列表，不再自动比对。
        await refreshSession();
        renderReviewItem();
      }
      return;
    } finally {
      TailLease.release(pauseTok);
      TailLease.miss = 0;
    }
  }
  const ok = await applyDecision(item.no, act, override, comment, draftAnnotations, reviewAllMode, reviewPointTag);
  if (!ok) return;
  if (reviewPointTag && comment) toast('已记为「' + pointTagText(reviewPointTag) + '」的判例');
  // 提交成功：意见进下方记录，输入框清空
  if ($('teacherComment')) $('teacherComment').value = '';
  item.resolved = true;
  if (act === 'correct') item.score = clampMaxScore(roundStep(override, cfg.scoreStep));
  const last = reviewIndex >= reviewItems.length - 1;
  // 尾卷一卷一阅：列表里虽然还有别的尾卷，这一份放行后也要走闸门流水线，
  // 不能在列表里顺延到下一份（下一份由软件提交后再原地切进来）。
  if (!last && !TailLease.review) {
    reviewIndex++;
    renderReviewItem();
    return;
  }
  renderReviewItem();

  // 判 AI 判不了的那几份：判完最后一份就回去，把接下来的动作交回主按钮（它已经知道下一步是复核还是同步）
  if (reviewOnlyMode && !reviewAuditMode) {
    toast(reviewBlockerMode ? '这批待办都处理完了，剩下的交给主按钮就行' : '这几份都判完了，剩下的交给主按钮就行');
    await refreshStats(true);
    closeReview();
    const leftJudge = Number((currentView || {}).pendingJudgement || 0);
    const leftFeedback = reviewBlockerMode ? Number((currentView || {}).feedbackPending || 0) : 0;
    if (!leftJudge && !leftFeedback) autoContinueAfterJudge();
    return;
  }
  // 从归类里抽着看：判完就回去接着挑，不触发任何自动流水线
  if (reviewPickMode) {
    toast('这份看完了；写下的批改意见已经进判例，回同类卷按这句话改');
    await refreshStats(true);
    return;
  }
  // 闸门最后一份：不再让老师点「核对完成，继续批改」，直接放行 → 复核 → 同步 → 接着批改
  if (!reviewAllMode && gateBlocking()) {
    await afterGateDone();
  } else if (!reviewAllMode && currentView && currentView.gate) {
    // 抽检池：看一份销一份，剩下的攒着；批改一直在跑，不需要放行
    const left = pendingAudit();
    toast(left > 0
      ? `这份看完了，待核对还剩 ${left} 份攒着，随时回来看；批改没停`
      : '这批待核对的都销完了；抽到的攒够判例再按同类卷批量改，批改没受影响');
    // 尾卷暂停期：抽检卷核完就自动跳到难卷、再跳到尾卷（老师 2026-12-03 08:20）
    if (left <= 0 && await openNextTailQueue()) return;
  } else {
    toast('本轮已全部核对');
  }
}

function reviewGo(delta) {
  const next = reviewIndex + delta;
  if (next < 0 || next >= reviewItems.length) return;
  reviewIndex = next;
  renderReviewItem();
  focusWeeklyRubricForCurrent();
}

// 核对页快速跳转：卷号 / 密号 / 第几份；只切换显示，不提交、不改分
function reviewJump() {
  const input = $('reviewJumpInput');
  const raw = (input && input.value || '').trim();
  if (!raw) { toast('请输入卷号、密号或第几份', true); return; }
  if (!reviewItems.length) { toast('当前没有可跳转的答卷', true); return; }
  const records = (currentSession && currentSession.records) || [];
  const low = raw.toLowerCase();
  let idx = -1;

  // 1) 卷号 / 密号精确匹配
  const exact = records.find(r => String(r.no || '') === raw || String(r.paperSecret || r.secret || '') === raw);
  if (exact) idx = reviewItems.findIndex(it => String(it.no || '') === String(exact.no));

  // 2) 「5」「第5份」「#5」按当前列表第几份
  if (idx < 0) {
    const m = raw.match(/^(?:第\s*)?#?\s*(\d+)\s*份?$/);
    if (m) {
      const n = Number(m[1]);
      if (Number.isInteger(n) && n >= 1 && n <= reviewItems.length) idx = n - 1;
    }
  }

  // 3) 卷号 / 密号模糊匹配
  if (idx < 0) {
    const rec = records.find(r =>
      String(r.no || '').toLowerCase().includes(low) ||
      String(r.paperSecret || r.secret || '').toLowerCase().includes(low)
    );
    if (rec) idx = reviewItems.findIndex(it => String(it.no || '') === String(rec.no));
  }

  if (idx < 0) { toast('没有找到这份答卷', true); return; }
  reviewIndex = idx;
  renderReviewItem();
  focusWeeklyRubricForCurrent();
  if (input) input.value = '';
  toast(`已跳到第 ${idx + 1} 份`);
}

// 防闪：批改中每次 refreshSession 都会调这里，整表 innerHTML 重建会让滚动位置/缩略图/老师
// 正在填的输入全重置（老师 2026-12-01 截图「表格一直闪」）。内容没变就直接跳过。
let _gateTableSig = null;
function renderGateTable(v) {
  const body = $('checkBody');
  if (!body) return;
  // F129（2026-12-07 23:17）：尾卷期 gate 变 tail（items 只剩1份尾卷），35 份未核抽检卷从列表消失。
  // 有 auditPool 时优先显示它——和老师点主按钮「核对 N 份抽检卷」进去看到的是同一批卷（同一口径）。
  // 用卷号数组伪装成 gate.items，点「核对这份」走 openReview(no) 的 onlyNos 链路，不碰尾卷放行。
  const auditPool = (v && v.auditPool) || [];
  const items = auditPool.length
    ? auditPool.map(no => ({ no: String(no), reason: '抽检卷（尾卷期补核）' }))
    : ((v && v.gate && v.gate.items) || []);
  // 指纹只看数据：题号+分数+核对状态+红框数；不含老师正在输入的内容。
  const sig = String((currentSession && currentSession.id) || '') + '|' + checkPage + '|'
    + String((v && v.gate && v.gate.type) || '') + '|' + (auditPool.length ? 'audit:' + auditPool.join(',') : '') + '|'
    + items.map(it => {
      const rec = (currentSession && currentSession.records || []).find(r => String(r.no) === String(it.no)) || {};
      return [it.no, rec.score, rec.aiScore, rec.checked, rec.siteReviewed, rec.hard,
        Array.isArray(rec.annotations) ? rec.annotations.length : 0].join('~');
    }).join('||');
  if (sig === _gateTableSig) return;
  _gateTableSig = sig;
  body.innerHTML = '';
  const gateKey = currentSession
    ? `${currentSession.id}|${v.gate ? v.gate.type + '|' + v.gate.createdAt + '|' + v.gate.items.join(',') : ''}`
    : '';
  if (gateKey !== viewedGateKey) {
    viewedGateKey = gateKey;
    viewedItems = new Set();
  }
  if (!v.gate || !v.gate.items.length) {
    body.innerHTML = '<tr><td colspan="6" class="empty">暂无待核对答卷</td></tr>';
    const pg = $('checkPager'); if (pg) pg.hidden = true;
    return;
  }
  checkPage = bindSimplePager('checkPager', 'checkPrev', 'checkNext', 'checkPageInfo',
    v.gate.items.length, REVIEW_PAGE_SIZE, checkPage,
    (p) => { checkPage = p; renderGateTable(currentView); jumpToTableHead('checkTable'); }) || 1;
  const pageItems = v.gate.items.slice((checkPage - 1) * REVIEW_PAGE_SIZE, checkPage * REVIEW_PAGE_SIZE);
  pageItems.forEach(item => {
    const rec = (currentSession.records || []).find(r => r.no === item.no)
      || { no: item.no, image: item.image, imageFile: item.imageFile };
    const viewed = viewedItems.has(item.no);
    const tr = document.createElement('tr');
    const tdPaper = document.createElement('td');
    if (rec.image || rec.imageFile) {
      const im = document.createElement('img');
      im.className = 'paper-thumb';
      fillThumbElement(im, rec);
      im.alt = '原卷缩略图';
      im.title = '点击查看原卷大图';
      im.dataset.act = 'view';
      im.dataset.no = item.no;
      im.dataset.title = item.paperTitle || rec.paperTitle || '';
      tdPaper.appendChild(im);
    } else {
      tdPaper.innerHTML = '<span class="paper-none">无原图</span>';
    }
    if (viewed) {
      const seen = document.createElement('div');
      seen.className = 'paper-seen';
      seen.textContent = '已看原卷';
      tdPaper.appendChild(seen);
    }
    tr.appendChild(tdPaper);
    const tdReason = document.createElement('td');
    if (item.hard) {
      const tag = document.createElement('span');
      tag.className = 'tag hard';
      tag.textContent = '难卷 ';
      tdReason.appendChild(tag);
    }
    if (rec.needsRecheck && !rec.allReviewed) {
      const tag = document.createElement('span');
      tag.className = 'tag hard';
      tag.textContent = '新意见待复核 ';
      tdReason.appendChild(tag);
    }
    tdReason.appendChild(document.createTextNode(item.reason || rec.reason || 'AI 判断'));
    tr.appendChild(tdReason);
    const tdAi = document.createElement('td');
    tdAi.textContent = item.aiScore == null ? '—' : item.aiScore;
    tr.appendChild(tdAi);
    const tdTeacher = document.createElement('td');
    const input = document.createElement('input');
    input.type = 'number';
    input.className = 'teacher-score';
    input.step = String(cfg.scoreStep || 0.5);
    if (item.placeholder) {
      input.value = '';
      input.placeholder = PLACEHOLDER_MARK;
      input.title = '这是 0 分占位，还没有真分；填了教师分才会改';
    } else {
      input.value = item.score == null ? '' : String(item.score);
    }
    input.dataset.no = item.no;
    input.style.width = '72px';
    input.style.padding = '5px 6px';
    input.style.border = '1px solid #d5d9de';
    input.style.borderRadius = '6px';
    tdTeacher.appendChild(input);
    tr.appendChild(tdTeacher);
    const tdOp = document.createElement('td');
    tdOp.className = 'row-actions';
    if (item.resolved) {
      const ok = document.createElement('span');
      ok.className = 'tag ok';
      ok.textContent = '已核对 ';
      tdOp.appendChild(ok);
    }
    const rb = document.createElement('button');
    rb.dataset.act = 'review';
    rb.dataset.no = item.no;
    rb.textContent = item.resolved ? '回看' : '核对这份';
    rb.title = '打开核对窗口，看原卷后选「没问题」或填教师分，选完自动下一份';
    tdOp.appendChild(rb);
    tr.appendChild(tdOp);
    body.appendChild(tr);
  });
}

// 历史答卷表跟「待核对答卷」同款：左边原卷占一半，右边是理由 / AI 分 / 教师分。
// 不再显示 32 位密号；来源、难卷、0 分占位这类信息改成理由前面的小标签。
const RECORD_PAGE_SIZE = 10;
let recordPage = 1;
let recordRowsSource = [];

function updateRecordPager(total) {
  const pager = $('recordPager');
  const info = $('recordPageInfo');
  const prev = $('recordPrev');
  const next = $('recordNext');
  if (!pager) return;
  const pages = Math.max(1, Math.ceil(total / RECORD_PAGE_SIZE));
  recordPage = Math.min(Math.max(1, Number(recordPage) || 1), pages);
  pager.hidden = total <= RECORD_PAGE_SIZE;
  if (info) info.textContent = `第 ${recordPage} / ${pages} 页 · 每页 ${RECORD_PAGE_SIZE} 份 · 共 ${total} 份`;
  if (prev) prev.disabled = recordPage <= 1;
  if (next) next.disabled = recordPage >= pages;
}

function renderRecordRows(rows, page) {
  recordRowsSource = rows || [];
  if (Number(page) > 0) recordPage = Number(page);
  const body = $('recordBody');
  body.innerHTML = '';
  updateRecordPager(recordRowsSource.length);
  if (!recordRowsSource.length) {
    body.innerHTML = '<tr><td colspan="4" class="empty">暂无记录</td></tr>';
    return;
  }
  // 只渲染当前页，历史任务上千份也不一次铺满屏幕。
  // 排序（老师 2026-12-01 定的）：已标红框的卷在前，新卷在表格末尾；组内保持原录入倒序。
  // 以前这里无条件 reverse，把历史页 selectHistoryRecord 做的「红框在前」排序整个颠倒，
  // 变成新卷在前、红框在后——老师截图反馈没生效，根因就在这。
  const all = recordRowsSource.slice().map((r, i) => ({ r, i })).sort((a, b) => {
    const ab = Array.isArray(a.r.annotations) && a.r.annotations.length > 0 ? 1 : 0;
    const bb = Array.isArray(b.r.annotations) && b.r.annotations.length > 0 ? 1 : 0;
    return bb - ab || b.i - a.i;   // 红框在前；同组内后录入的排前（原 reverse 效果）
  }).map(x => x.r);
  const from = (recordPage - 1) * RECORD_PAGE_SIZE;
  all.slice(from, from + RECORD_PAGE_SIZE).forEach(r => {
    const tr = document.createElement('tr');

    const tdPaper = document.createElement('td');
    if (r.image || r.imageFile) {
      // 历史答卷表也和核对页一样把红框叠在原卷上：老师翻历史时能看到当时判在哪里得分。
      const wrap = document.createElement('div');
      wrap.className = 'paper-thumb-wrap';
      const im = document.createElement('img');
      im.className = 'paper-thumb';
      fillThumbElement(im, r, historySelectedId);
      im.alt = '原卷缩略图';
      im.title = '点击查看原卷大图';
      im.dataset.act = 'view';
      im.dataset.no = r.no || '';
      im.dataset.title = r.paperTitle || '';
      im.loading = 'lazy';
      im.decoding = 'async';
      wrap.appendChild(im);
      const layer = document.createElement('div');
      layer.className = 'annotation-layer record-annotation-layer';
      wrap.appendChild(layer);
      tdPaper.appendChild(wrap);
      // 标签走和核对页同一个归一化函数，旧记录里的自由文字在这里就收敛成「得分点N·X分」。
      (Array.isArray(r.annotations) ? r.annotations : []).forEach((a, i) => {
        const d = document.createElement('div');
        d.className = 'annotation-box record-annotation-box';
        d.style.left = (Number(a.x) || 0) + '%';
        d.style.top = (Number(a.y) || 0) + '%';
        d.style.width = (Number(a.w) || 0) + '%';
        d.style.height = (Number(a.h) || 0) + '%';
        d.textContent = annotationLabelOf(a, i);
        layer.appendChild(d);
      });
    } else {
      const none = document.createElement('span');
      none.className = 'paper-none';
      none.textContent = '无原图';
      tdPaper.appendChild(none);
    }
    tr.appendChild(tdPaper);

    const tdReason = document.createElement('td');
    const addTag = (text, cls) => {
      if (!text) return;
      const tag = document.createElement('span');
      tag.className = 'tag' + (cls ? ' ' + cls : '');
      tag.textContent = text + ' ';
      tdReason.appendChild(tag);
    };
    if (r.hard) addTag('难卷', 'hard');
    if (r.source) addTag('来源：' + r.source, 'muted');
    if (Array.isArray(r.annotations) && r.annotations.length) addTag(`红框 ${r.annotations.length} 处`, 'muted');
    if (isPlaceholderScore(r)) addTag('待补真分', 'hard');
    tdReason.appendChild(document.createTextNode(r.reason || r.teacherReason || 'AI 判断'));
    tr.appendChild(tdReason);

    const tdAi = document.createElement('td');
    tdAi.textContent = r.aiScore == null ? '—' : r.aiScore;
    tr.appendChild(tdAi);

    const tdTeacher = document.createElement('td');
    tdTeacher.textContent = isPlaceholderScore(r) ? PLACEHOLDER_MARK : (r.score == null ? '待教师批改' : r.score);
    tr.appendChild(tdTeacher);

    body.appendChild(tr);
  });
}

// 防闪：记录表同样每次 refreshSession 全量重建，内容没变就跳过。
let _recordsSig = null;
function renderRecords() {
  const rows = (currentSession && currentSession.records) || [];
  const sig = String((currentSession && currentSession.id) || '') + '|' + recordPage + '|'
    + rows.map(r => [r.no, r.score, r.aiScore, r.resolved, r.hard, r.pendingReview,
      Array.isArray(r.annotations) ? r.annotations.length : 0].join('~')).join('||');
  if (sig === _recordsSig) return;
  _recordsSig = sig;
  renderRecordRows(rows, recordPage);
}

let historySelectedId = null;
function resetHistorySelection() {
  historySelectedId = null;
  pendingDeleteId = null;
  recordPage = 1;
  recordRowsSource = [];
  const panel = $('historyRecordsPanel');
  if (panel) panel.hidden = true;
  const pager = $('recordPager');
  if (pager) pager.hidden = true;
  const body = $('recordBody');
  if (body) body.innerHTML = '<tr><td colspan="4" class="empty">先从上面选中一条任务，才显示这份任务的答卷记录</td></tr>';
  document.querySelectorAll('#sessionList .profile-card').forEach(c => c.classList.remove('selected'));
}

// 点卡片本体只选中看答卷，再点同一张就取消；切换当前任务只靠「打开」按钮。
async function selectHistoryRecord(id) {
  if (historySelectedId === id) {
    resetHistorySelection();
    await renderSessionList();
    return;
  }
  // 卡片上还展开着删除提醒时，点卡片本体先收起提醒，免得误删。
  if (pendingDeleteId) {
    pendingDeleteId = null;
    await renderSessionList();
  }
  const r = await window.api.sessionHistoryRecords(id);
  if (!r || !r.ok) { toast((r && r.error) || '读取历史记录失败', true); return; }
  historySelectedId = id;
  document.querySelectorAll('#sessionList .profile-card').forEach(c => c.classList.toggle('selected', c.dataset.id === id));
  const panel = $('historyRecordsPanel');
  if (panel) panel.hidden = false;
  const rows = r.records || [];
  // 历史记录同辅助批阅：已标好红框的卷排前；只改列表顺序，不改记录内容。
  rows.sort((a, b) => Number(Array.isArray(b && b.annotations) && b.annotations.length > 0)
    - Number(Array.isArray(a && a.annotations) && a.annotations.length > 0));
  if ($('historyRecordsTitle')) $('historyRecordsTitle').textContent = `${r.config.subject || '未分科'} · ${r.config.teacher || '未署名'} 的答卷`;
  if ($('historyRecordsMeta')) $('historyRecordsMeta').textContent = `${r.view.phaseLabel} · ${rows.length} 份 · ${String((r.view.archivedAt || '')).slice(0, 16).replace('T', ' ')}`;
  recordPage = 1;
  const pager = $('recordPager');
  if (pager) pager.hidden = true;
  if (!rows.length) {
    $('recordBody').innerHTML = '<tr><td colspan="4" class="empty">这条任务还没有答卷记录</td></tr>';
    return;
  }
  renderRecordRows(rows, 1);
}

async function renderSessionList() {
  const list = await window.api.sessionList();
  const box = $('sessionList');
  box.innerHTML = '';
  if (!list.length) {
    box.innerHTML = '<div class="pmeta">还没有历次批阅记录</div>';
    return;
  }
  // 一个任务 = 一张卡片；点卡片本体只是选中看下面的答卷，按钮才做切换/同类卷。
  list.slice(0, 20).forEach(s => {   // F260：多显示几条，避免有数据的老任务被挤出列表
    const card = document.createElement('div');
    card.className = 'profile-card' + (historySelectedId === s.id ? ' selected' : '');
    card.dataset.id = s.id;
    card.onclick = () => selectHistoryRecord(s.id);
    const name = document.createElement('div');
    name.className = 'pname';
    // F260b：题号 + 创建时间放前面，老师一眼看清是哪次任务、什么时候建的
    const created = String(s.createdAt || s.updatedAt || '').slice(0, 16).replace('T', ' ');
    name.textContent = `${s.question || '未填题号'} · ${s.subject || '未分科'} · ${s.teacher || '未署名'}`;
    const meta = document.createElement('div');
    meta.className = 'pmeta';
    meta.textContent = `${s.imported ? '导入 · ' : ''}${created} · ${s.phase} · ${s.done}/${s.total} 份 · 难卷 ${s.hard}`;
    card.appendChild(name);
    card.appendChild(meta);
    const ops = document.createElement('div');
    ops.className = 'history-card-ops';
    const open = document.createElement('button');
    open.className = 'btn tiny';
    open.textContent = '打开';
    open.title = '切到这条批阅记录；归档任务进去只能看';
    open.onclick = e => { e.stopPropagation(); openHistorySession(s.id); };
    const sim = document.createElement('button');
    sim.className = 'btn tiny ghost';
    sim.textContent = '同类卷';
    sim.title = '打开这条记录并按已有教师意见看同类卷（归档任务只读）';
    sim.onclick = e => { e.stopPropagation(); openHistorySession(s.id, true); };
    // F296：历史任务再次二评（归档只读不显示）——重建该任务的二评表单+批次
    let again = null;
    if (!s.archived) {
      again = document.createElement('button');
      again.className = 'btn tiny ghost';
      again.textContent = '再次二评';
      again.title = '用这条任务的记录和网站回评表重建二评批次，重新复核打分（会切到这条任务）';
      again.onclick = e => { e.stopPropagation(); restartSecondReview(s.id); };
    }
    const del = document.createElement('button');
    del.className = 'btn tiny ghost danger';
    del.textContent = pendingDeleteId === s.id ? '取消删除' : '删除';
    del.title = '删除这条批阅记录及其全部相关内容（删除前有提醒）';
    del.onclick = e => { e.stopPropagation(); pendingDeleteId === s.id ? cancelDelete() : armDelete(card, s); };
    ops.appendChild(open);
    ops.appendChild(sim);
    if (again) ops.appendChild(again);
    const exp = document.createElement('button');
    exp.className = 'btn tiny ghost';
    exp.textContent = '导出记录';
    exp.title = '导出这份批阅记录（成绩、红框、同类卷、原卷），可分享给其他老师';
    exp.onclick = e => { e.stopPropagation(); exportRecordPackage(s.id); };
    ops.appendChild(exp);
    ops.appendChild(del);
    card.appendChild(ops);
    box.appendChild(card);
  });
}

// 删除是两步：先点「删除」在卡片上展开提醒 + 确认/取消，绝不一点就删。
let pendingDeleteId = null;
function cancelDelete() {
  pendingDeleteId = null;
  renderSessionList();
}
function armDelete(card, s) {
  pendingDeleteId = s.id;
  card.classList.add('delete-armed');
  const ops = card.querySelector('.history-card-ops');
  if (!ops) return;
  ops.innerHTML = '';
  const warn = document.createElement('div');
  warn.className = 'delete-warn';
  warn.textContent = `确定删除「${s.subject || '未分科'} · ${s.teacher || '未署名'}」这条任务及其全部相关数据？`
    + (currentSession && currentSession.id === s.id ? '当前任务的代理目录和离线队列也会一起清走。' : '')
    + ' 文件会移到 _trash，误删可找回。';
  const yes = document.createElement('button');
  yes.className = 'btn tiny danger';
  yes.textContent = '确认删除';
  yes.onclick = e => { e.stopPropagation(); deleteHistorySession(s); };
  const no = document.createElement('button');
  no.className = 'btn tiny';
  no.textContent = '取消';
  no.onclick = e => { e.stopPropagation(); cancelDelete(); };
  ops.appendChild(warn);
  ops.appendChild(yes);
  ops.appendChild(no);
}

// 删除历史任务：提醒已经在卡片上展开，只有点「确认删除」才真正动手。
async function deleteHistorySession(s) {
  const r = await window.api.sessionDelete(s.id);
  if (!r || !r.ok) { toast((r && r.error) || '删除失败', true); return; }
  resetHistorySelection();
  await refreshSession();
  if (r.isCurrent) {
    switchView('workspace');
    toast(`已删除本任务，相关文件移到 ${r.trash}`);
  } else {
    toast('已删除这条历史记录，相关文件已移到回收目录');
  }
}

// 从历史记录切换会话：主进程只改当前指针和该会话的配置，成绩一个不动。
async function openHistorySession(id, wantSimilar = false) {
  const r = await window.api.sessionOpen(id);
  if (!r || !r.ok) { toast((r && r.error) || '打开历史记录失败', true); return; }
  cfg = await window.api.readConfig();
  currentSession = r.session;
  currentView = r.view;
  syncKeepTailFieldFromConfig();
  // 切换会话时，旧的二评完成标记和计时器不能跟着新会话走。
  resetSecondProgressState();
  await refreshSession();
  switchView('dashboard');
  // 历史会话不是只换本地文件：未归档任务必须把受控窗口重新绑到该会话自己的站点。
  // 原来只 sessionOpen，上一站的页面（例如上进）会留着，智学任务用过卷就报未确认分发量。
  if (!currentView.archived && cfg.siteUrl) {
    if ($('wsSiteUrl')) $('wsSiteUrl').value = cfg.siteUrl;
    try { await workspaceOpenSite('continue'); } catch (e) {}
  }
  if (wantSimilar) {
    await openSimilar('');
    return;
  }
  toast(currentView && currentView.archived
    ? '已打开归档记录（只读）：可查看答卷和同类卷，不能再操作网站'
    : '已切换到这条历史记录');
}

// F296（老师 12-10「增加历史任务的再次二评功能」）：从历史卡片直接重建某任务的二评批次。
// 场景：旧任务二评没做完被新任务清掉信号(F295)、或改了口径想重评——切到那条会话，
// 用它的记录+网站回评表重建二评表单/批次（复用 reconcileThenSecond），不需要重走四步向导。
// 归档任务只读，不提供此入口。
async function restartSecondReview(id) {
  if (!id) return;
  // 先确认这条任务不是归档（归档只读，不能建二评批次）
  const list = await window.api.sessionList().catch(() => []);
  const target = (list || []).find(s => String(s.id) === String(id));
  if (target && target.archived) { toast('这条任务已归档、成绩只读，不能再发起二评', true); return; }
  // 当前正在跑的任务：真正清掉上一轮二评批次和逐卷复核状态，再走原来的
  // “建二评表单 → 派活/复制复核指令 → 收结果逐点多数”流程。只清复核态，
  // 一评分、原图、红框、抽检/教师意见全部保留，也不写网站。
  if (currentSession && String(currentSession.id) === String(id)
      && window.api && typeof window.api.secondReviewRestart === 'function') {
    const rr = await window.api.secondReviewRestart();
    if (!rr || !rr.ok) { toast((rr && rr.error) || '再次二评失败，请重试', true); return; }
    try { if (recheckWatchTimer) clearInterval(recheckWatchTimer); recheckWatchTimer = null; } catch (e) {}
    try { recheckApplied.clear(); } catch (e) {}
  }
  const r = await window.api.sessionOpen(id);
  if (!r || !r.ok) { toast((r && r.error) || '打开历史记录失败', true); return; }
  // 双保险：sessionOpen 后会话本身标记归档 → 停（已切指针，但只切回去看、不建批次）
  if (r.session && r.session.archived) {
    toast('这条任务已归档、成绩只读，不能再发起二评', true);
    cfg = await window.api.readConfig();
    currentSession = r.session; currentView = r.view;
    try { await refreshSession(); } catch (e) {}
    switchView('dashboard');
    return;
  }
  cfg = await window.api.readConfig();
  currentSession = r.session;
  currentView = r.view;
  syncKeepTailFieldFromConfig();
  // 清掉本会话的二评进度残留（若之前有），让重建从0开始
  resetSecondProgressState();
  await refreshSession();
  switchView('dashboard');
  toast(`已清掉上一轮二评状态，正在重建二评表单（一评分、原图和抽检结果保留）…`, false, 5000);
  await reconcileThenSecond();
}

function fillDashSummary() {
  const sc = (currentSession && currentSession.config) || cfg || {};
  const set = (id, val) => { const el = $(id); if (el) el.textContent = val || '—'; };
  const who = [sc.subject || cfg.subject, sc.teacher || cfg.teacher].filter(Boolean).join(' · ');
  const list = sc.assignment || cfg.assignment || assignment || [];
  const items = (Array.isArray(list) ? list : []).map(a => a && a.no).filter(Boolean).join('、');
  let host = '';
  try { host = new URL(sc.siteUrl || cfg.siteUrl || '').hostname; } catch (e) {}
  set('dashWho', who);
  set('dashItems', items);
  set('dashAiMode', cfg.aiMode === 'wbproxy' ? 'WorkBuddy 代理' : (cfg.aiMode === 'workbuddy' ? 'WorkBuddy 模型' : '自带密钥'));
  set('dashSite', host);
}

function fmtPerPaper(ms) {
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec} 秒/份`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s ? `${m} 分 ${s} 秒/份` : `${m} 分/份`;
}

// ---------- AI 真分写回速度 ----------
// 只数子代理判完后真正写回网站的分；教师回评/定分、尾卷逐份人工确认和网站已阅占位都不算机器产能。
// speedDone 与主进程 canonical.speedDone 同源（session-stats），滑动窗口 3 分钟算斜率（份/分钟）。
// 已批改写回数字包含教师确认的最终分，所以这里的速度明确叫“AI 出分速度”，不去冒充网站已阅增量。
let doneSamples = [];
function noteDoneSample(done) {
  const n = Number(done);
  if (!Number.isFinite(n)) return;
  const now = Date.now();
  const last = doneSamples[doneSamples.length - 1];
  // 数字没动也记，但 5 秒记一次就够；动了立刻记，斜率才跟得上
  if (last && last.n === n && now - last.t < 5000) return;
  doneSamples.push({ t: now, n });
  while (doneSamples.length > 240) doneSamples.shift();
  while (doneSamples.length > 2 && now - doneSamples[0].t > 180000) doneSamples.shift();
}
function doneRatePerMin() {
  if (doneSamples.length < 2) return 0;
  const a = doneSamples[0], b = doneSamples[doneSamples.length - 1];
  const dt = (b.t - a.t) / 1000;
  const dn = b.n - a.n;
  // 窗口不到 10 秒、或者数字在倒退（网站改派/重新计数），都不报速度
  if (dt < 10 || dn <= 0) return 0;
  return (dn / dt) * 60;
}
function fmtRate(r) {
  return r >= 10 ? String(Math.round(r)) : r.toFixed(1);
}

// 与主进程 machineSpeedRec 同口径；只用于统计，不能参与任何业务计数。
function isMachineSpeedRecord(r) {
  if (!r || r.score == null || /教师/.test(String(r.source || ''))) return false;
  if (r.tailPred || r.tailConfirm || r.tailDirect) return false;
  // 零分直通只是结清采集时已存在于网站的占位，不是一次新的真分写入；
  // 仍计入已批改/均分，但不能进入写入速度与预计剩余时间。
  if (r.offlineProof && r.offlineProof.kind === 'collect-zero') return false;
  return r.offlineState ? r.offlineState === 'rescored' : true;
}
// 速度按「机器真正完成」的卷算：
// - 普通批改：task.json 写入 → result.json 写入（evalMs）；
// - 离线批改：AI 真分写回完成（offlineRescoredAt），且排除教师回评/尾卷人工。
//   写回间隔是相邻两次 AI 真分写回完成时间的平均间隔；不是 offlineQueuedAt → offlineRescoredAt 的排队时长。
function rescorePaceMs(recs) {
  const ts = (recs || [])
    .map(r => new Date(r.offlineRescoredAt || '').getTime())
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  if (ts.length < 2) return 0;
  return (ts[ts.length - 1] - ts[0]) / (ts.length - 1);
}
function legacyGradingSpeedText() {
  const rate = doneRatePerMin();
  const swapTxt = siteSwap.n >= 3 ? `（换卷 ${(siteSwap.avgMs / 1000).toFixed(1)} 秒/份）` : '';
  const rateTxt = rate > 0 ? `约 ${fmtRate(rate)} 份/分钟${swapTxt}` : '';
  const all = (currentSession && currentSession.records) || [];
  // 只取本轮（本次点开始/继续之后）过卷的：中断再开始就是一张白纸，不背上一轮的账。
  const thisRun = all.filter(r => inThisRun(r.offlineQueuedAt, r.createdAt));
  const off = thisRun
    .filter(r => isMachineSpeedRecord(r) && r.offlineQueuedAt && r.offlineRescoredAt && Number.isFinite(new Date(r.offlineRescoredAt).getTime()))
    .sort((a, b) => new Date(a.offlineRescoredAt).getTime() - new Date(b.offlineRescoredAt).getTime());
  const avg = arr => arr.reduce((a, b) => a + b, 0) / arr.length;
  if (off.length) {
    const near = off.slice(-20);
    const parts = [];
    if (rateTxt) parts.push(rateTxt);
    // 判分耗时按子代理自报的 judgeMs（看图→写结论）单列，样本与上面的已写回真分同集合。
    const judged = off.map(r => Number(r.offlineJudgeMs)).filter(n => n > 0);
    if (judged.length >= 3) {
      const jAvg = avg(judged.slice(-20));
      window.__jyLastJudgeMs = Number(jAvg) || 0;   // 换卷耗时对比判分速度时要用
      parts.push(`判分均耗 ${fmtPerPaper(jAvg)}（近 ${Math.min(20, judged.length)} 份）`);
    }
    const nearPace = rescorePaceMs(near);
    const allPace = rescorePaceMs(off);
    if (nearPace > 0) parts.push(`写回间隔 ${fmtPerPaper(nearPace)}（近 ${near.length} 份）`);
    if (allPace > 0 && off.length > near.length) parts.push(`本轮均值 ${fmtPerPaper(allPace)}（${off.length} 份）`);
    return parts.join(' · ');
  }
  const recs = thisRun.filter(r => isMachineSpeedRecord(r) && Number(r.evalMs) > 0);
  if (!recs.length) return rateTxt || (gradingRunStartedAt ? '本轮统计中…' : '—');
  const near = recs.slice(-20);
  const parts = rateTxt ? [rateTxt] : [];
  parts.push(`${fmtPerPaper(avg(near))}（近 ${near.length} 份）`);
  if (recs.length > near.length) parts.push(`整轮平均 ${fmtPerPaper(avg(recs))}（${recs.length} 份）`);
  return parts.join(' · ');
}

// 完整口径放悬浮说明里，不占版面
function legacyGradingSpeedTitle() {
  const rate = doneRatePerMin();
  const rateTxt = rate > 0
    ? `近 3 分钟 AI 真分写回净增 ${fmtRate(rate)} 份/分钟`
    : '最近 3 分钟没有新增 AI 写回真分（或刚开始跑），暂时没有机器出分速度';
  const all = (currentSession && currentSession.records) || [];
  const thisRun = all.filter(r => inThisRun(r.offlineQueuedAt, r.createdAt));
  const offList = thisRun.filter(r => isMachineSpeedRecord(r) && r.offlineQueuedAt && r.offlineRescoredAt
    && Number.isFinite(new Date(r.offlineRescoredAt).getTime()));
  const off = offList.length;
  const judged = offList.filter(r => Number(r.offlineJudgeMs) > 0).length;
  const scope = '只统计本次开始后由 AI 判完并写回的真分；教师回评/定分、尾卷人工确认、已过卷占位均不计入';
  if (!off) return `${rateTxt}；${scope}；单份耗时只统计本次开始后的 evalMs，中断后重新开始会清零`;
  return `${rateTxt}；${scope}；判分均耗=子代理自报从看图到得出结论（有 ${judged} 份样本，取近 20 份平均）；写回间隔=相邻两次 AI 真分写完的时间间隔（近 ${Math.min(20, off)} 份），不是单次数据库写入延时，也不含排队等待；本轮均值=本次全部 AI 已写回份的平均写回间隔（${off} 份）；换卷耗时另看“换卷”`;
}

// ---------- 真实录入速度（离线模式唯一口径）----------
// 不用 AI 判定的速率，也不从页面计数差值猜速度：只用主进程记录的、已成功写入网站真分的完成时间。
// 教师先定分排队的卷，在软件实际回写成功后才拿到 offlineRescoredAt，因此也自然计入；排队等待不计入。
let liveWriteMetrics = { ok: false, sessionId: '', generatedAt: '', count: 0, lastAt: '', recent: [] };
function normalizeWriteMetrics(wm) {
  const recent = (Array.isArray(wm && wm.recent) ? wm.recent : [])
    .map(v => Number.isFinite(Number(v)) ? Number(v) : Date.parse(String(v || '')))
    .filter(Number.isFinite).sort((a, b) => a - b);
  let lastMs = Date.parse(String((wm && wm.lastAt) || ''));
  if (!Number.isFinite(lastMs)) lastMs = recent.length ? recent[recent.length - 1] : 0;
  return {
    ok: true,
    sessionId: String((wm && wm.sessionId) || ''),
    generatedAt: String((wm && wm.generatedAt) || ''),
    count: Math.max(0, Number(wm && wm.count) || recent.length),
    lastAt: lastMs ? new Date(lastMs).toISOString() : '',
    recent: recent.slice(-40).map(t => new Date(t).toISOString())
  };
}
function rememberWriteMetrics(st) {
  const wm = st && st.writeMetrics;
  if (!wm || !wm.ok) return false;
  const next = normalizeWriteMetrics(wm);
  const prev = liveWriteMetrics;
  // 轻量轮询与整包刷新可能并发返回：同一会话只接受不早于已应用快照的结果。
  if (prev.ok && prev.sessionId && next.sessionId === prev.sessionId) {
    const nt = Date.parse(next.generatedAt || ''), pt = Date.parse(prev.generatedAt || '');
    if (Number.isFinite(nt) && Number.isFinite(pt) && nt < pt) return false;
  }
  liveWriteMetrics = next;
  return true;
}
function writeMetricsFromLoadedSession() {
  const recs = (currentSession && currentSession.records) || [];
  const times = recs.filter(r => r && r.score != null && r.score !== '' && Number.isFinite(Number(r.score)))
    .map(r => Date.parse(String(r.offlineRescoredAt || ''))).filter(Number.isFinite).sort((a, b) => a - b);
  return normalizeWriteMetrics({
    sessionId: String((currentSession && currentSession.id) || ''),
    count: times.length,
    lastAt: times.length ? new Date(times[times.length - 1]).toISOString() : '',
    recent: times.slice(-40).map(t => new Date(t).toISOString())
  });
}
function activeWriteMetrics() {
  return liveWriteMetrics.ok ? liveWriteMetrics : writeMetricsFromLoadedSession();
}
function writeSpeedStats(metrics) {
  const m = metrics || activeWriteMetrics();
  const ts = ((m && m.recent) || []).map(v => Date.parse(v)).filter(Number.isFinite).sort((a, b) => a - b);
  const lastAtMs = ts.length ? ts[ts.length - 1] : Date.parse((m && m.lastAt) || '') || 0;
  const count = Math.max(0, Number(m && m.count) || 0);
  if (ts.length < 2) return { ok: false, count: Math.max(count, ts.length), lastAtMs, sample: 0, avgGapMs: 0, ratePerMin: 0 };
  // 最多取最近 20 个间隔（21 个完成时间点），相邻间隔的真实平均就是这批写入的吞吐。
  const pts = ts.slice(-21);
  const gaps = [];
  for (let i = 1; i < pts.length; i++) if (pts[i] > pts[i - 1]) gaps.push(pts[i] - pts[i - 1]);
  if (!gaps.length) return { ok: false, count: Math.max(count, ts.length), lastAtMs, sample: 0, avgGapMs: 0, ratePerMin: 0 };
  const avgGapMs = gaps.reduce((a, b) => a + b, 0) / gaps.length;
  return { ok: true, count: Math.max(count, ts.length), lastAtMs, sample: gaps.length, avgGapMs, ratePerMin: 60000 / avgGapMs };
}
function fmtWallClock(ms) {
  if (!Number.isFinite(Number(ms)) || Number(ms) <= 0) return '—';
  const d = new Date(Number(ms));
  const p = n => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function gradingSpeedText() {
  if (!offlineOn()) return legacyGradingSpeedText();
  const sp = writeSpeedStats(activeWriteMetrics());
  if (!sp.count) return '—';
  if (!sp.ok) return `已录入 ${sp.count} 份真分 · 暂未形成两次写入间隔`;
  return `真实录入 约 ${fmtRate(sp.ratePerMin)} 份/分钟 · 最后写入 ${fmtWallClock(sp.lastAtMs)}`;
}
function gradingSpeedTitle() {
  if (!offlineOn()) return legacyGradingSpeedTitle();
  const sp = writeSpeedStats(activeWriteMetrics());
  const scope = '只统计已经成功写入网站真分并记录完成时间的答卷：包含 AI 判分后的实际录入和教师定分后由软件排队实际录入的答卷；不含 AI 思考/判分耗时、等待老师时间、0 分过卷占位和待回写数量';
  if (!sp.count) return `${scope}；目前还没有真实分数写入，不给假速度`;
  if (!sp.ok) return `已真实写入 ${sp.count} 份，但目前不足两次写入，暂不能计算稳定速率；${scope}`;
  return `按最近 ${sp.sample} 次真实写入的平均间隔 ${fmtPerPaper(sp.avgGapMs)} 计算，约 ${fmtRate(sp.ratePerMin)} 份/分钟；最后一份实际写入成功于 ${fmtWallClock(sp.lastAtMs)}；${scope}`;
}

function offlineWriteEtaInfo(status) {
  const cv = canonicalView(currentView || {});
  const judging = Math.max(0, Number(cv.queued) || 0);
  const rescoring = Math.max(0, Number(cv.awaitingRescore) || 0);
  const undecided = Math.max(0, Number(cv.awaitingTeacher) || 0);
  const tailN = Math.max(0, Number(cv.tailPending) || 0);
  const pending = judging + rescoring;
  const todo = Math.max(0, Number(cv.todo) || 0);
  if (!pending) return { done: true, pending: 0, judging: 0, rescoring: 0, undecided, tailN, todo };
  if (status) rememberWriteMetrics(status);
  const speed = writeSpeedStats(activeWriteMetrics());
  const etaAtMs = speed.ok ? speed.lastAtMs + rescoring * speed.avgGapMs : 0;
  return {
    done: false, pending, judging, rescoring, undecided, tailN, todo,
    confident: !!speed.ok, speed, lastWriteMs: speed.lastAtMs || 0, etaAtMs,
    basis: speed.ok
      ? `最近 ${speed.sample} 个真实写入间隔平均 ${fmtPerPaper(speed.avgGapMs)}；预计时间 = 最后一次实际写入 ${fmtWallClock(speed.lastAtMs)} + 待回写 ${rescoring} 份 × 实测间隔`
      : '真实写入样本不足两笔，暂不预计完成时间'
  };
}

// ---------- 预计完成时间 ----------
// 老师最关心的两个数：还要多久、几点能走。所以别只给百分比。
// 口径（跟「阅卷速度」那张卡分开写，免得两个数对不上时说不清）：
//   没判完的（wait + sent）按「单份判分耗时 ÷ 在线路数」估；
//   判好待回评的按每份 1.5 秒估（回评是一轮脉冲、几十份连写，比单份开页面快得多）。
// 拿不到 judgeMs（新任务刚开始/子代理还没自报）时退回观测吞吐：最近几分钟判完了多少份。
// 阅卷速度只算「本轮」：每次点开始/继续都重置，中断后再开始不沿用上一轮样本。
let gradingRunStartedAt = 0;
let etaSamples = [];
function inThisRun(iso, fallback) {
  // 还没点过开始：历史样本一律不算，界面显示「—」，避免把上一轮速度当成当前速度。
  if (!gradingRunStartedAt) return false;
  const t = new Date(iso || fallback || '').getTime();
  return Number.isFinite(t) && t >= gradingRunStartedAt;
}
function etaObservedRate(status) {
  const c = (status && status.counts) || {};
  // 与顶栏阅卷速度同一分子：AI 判完并写回的真分；教师回评/尾卷人工不算机器吞吐。
  const finished = Number(status && status.speedDone != null ? status.speedDone : c.rescored) || 0;
  const now = Date.now();
  etaSamples.push({ t: now, finished });
  while (etaSamples.length > 60) etaSamples.shift();               // 3 秒一采，最多留 3 分钟
  while (etaSamples.length > 2 && now - etaSamples[0].t > 300000) etaSamples.shift();
  const a = etaSamples[0], b = etaSamples[etaSamples.length - 1];
  const dt = (b.t - a.t) / 1000;
  if (dt < 15 || b.finished <= a.finished) return 0;
  return (b.finished - a.finished) / dt;                          // 份/秒
}
function fmtEtaDur(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s < 60) return `${Math.max(1, s)} 秒`;
  if (s < 3600) {
    const m = Math.floor(s / 60), r = s % 60;
    return r ? `${m} 分 ${r} 秒` : `${m} 分`;
  }
  const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60);
  return m ? `${h} 小时 ${m} 分` : `${h} 小时`;
}
function offlineEtaInfo(status) {
  const cv = canonicalView(currentView || {});
  // ETA 只估机器还要做完的部分：待AI判 + 已判待写回。老师定分、尾卷核对是人工环节，不给假时间。
  const poolJudge = Math.max(0, Number(cv.queued) || 0);
  const rescoring = Math.max(0, Number(cv.awaitingRescore) || 0);
  const undecided = Math.max(0, Number(cv.awaitingTeacher) || 0);
  const tailN = Math.max(0, Number(cv.tailPending) || 0);
  const lanesTotal = Number(status && status.lanes) || offlineLanesN() || 1;
  const etaPages = poolJudge + rescoring;
  const judging = poolJudge;
  const pending = judging + rescoring;
  const todo = Math.max(0, Number(cv.todo) || 0);
  if (!pending) return { done: true, pending: 0, undecided, awaitingTeacher: undecided, etaPages, tailN, todo };
  // 在线路数只用来「打折」：刚派活时子代理还没写心跳，这时候按总路数算才不会吓人；
  // 已经判起来以后（有路在线）就按真在线的算，掉了的路不该被算进产能。
  const laneStates = (status && status.laneState) || [];
  // 只按「手上还有活的路」算产能：第 3 路判完 10/10 后没来得及写最后心跳，
  // 不代表拖慢剩下 2 份。把它算进 7/8 只会吓老师，ETA 也跟着虚高。
  const activeLanes = laneStates.filter(x => x && Number(x.pending) > 0);
  const onlineActive = activeLanes.filter(x => x && x.online).length;
  const onlineN = activeLanes.length ? onlineActive : laneStates.filter(x => x && x.online).length;
  const effLanes = Math.max(1, onlineActive || activeLanes.length || onlineN || lanesTotal);
  const all = (currentSession && currentSession.records) || [];
  const jm = all.filter(r => inThisRun(r.offlineQueuedAt, r.createdAt) && Number(r.offlineJudgeMs) > 0
    && !/教师/.test(String(r.source || '')) && !(r.tailPred || r.tailConfirm || r.tailDirect)
    && (r.offlineState === 'graded' || r.offlineState === 'rescored'))
    .map(r => Number(r.offlineJudgeMs)).slice(-30);
  const avgJudge = jm.length >= 3 ? jm.reduce((a, b) => a + b, 0) / jm.length / 1000 : 0;
  let perPaper = 0, basis = '', confident = true;
  if (avgJudge > 0) {
    perPaper = avgJudge / effLanes;
    basis = `单份判分 ${fmtEtaDur(avgJudge)} ÷ ${effLanes} 路`;
  } else {
    const rate = etaObservedRate(status);
    if (rate > 0) { perPaper = 1 / rate; basis = `按最近实测 ${(rate * 60).toFixed(1)} 份/分钟推算`; }
    // 一份都还没判完时没有任何实测，硬给个时间只会骗人：这时候如实说「正在估算」。
    else { perPaper = 10; basis = '还没有实测速度，先按每份 10 秒粗估'; confident = false; }
  }
  const judgingSec = Math.max(0, judging * perPaper);
  // 回评是一轮脉冲：几十份连着写，比单份开页面快，按每份 1.5 秒估
  const rescoreSec = Math.max(0, rescoring * 1.5);
  return { done: false, pending, judging, rescoring, undecided, awaitingTeacher: undecided, etaPages, tailN, todo,
    judgingSec, rescoreSec, confident,
    sec: judgingSec + rescoreSec, basis, onlineN, lanesTotal,
    activeLanes: activeLanes.length, onlineActive };
}
// 普通（单路 AI）批改也照样给预计：待批份数 × 近 20 份的实测单份评分耗时
function onlineEtaInfo() {
  const cv = canonicalView(currentView || {});
  const todo = Number(cv.todo) || 0;
  if (!todo) return { done: true, pending: 0 };
  const recs = ((currentSession && currentSession.records) || [])
    .filter(r => inThisRun(r.createdAt) && isMachineSpeedRecord(r) && Number(r.evalMs) > 0).map(r => Number(r.evalMs)).slice(-20);
  const avg = recs.length >= 3 ? recs.reduce((a, b) => a + b, 0) / recs.length / 1000 : 0;
  const sec = todo * (avg || 30);
  return { done: false, pending: todo, sec, basis: avg ? `单份评分 ${fmtEtaDur(avg)}` : '还没有实测速度，暂按每份 30 秒估' };
}
// 过卷 ETA 只按最近连续确认到账的样本估，不把暂停/重启造成的长空档当成网站速度。
// 用中位数抵抗偶发网络抖动；样本不足就不报时间。倒计时只在真正的收集循环运行时给出。
function collectEtaEstimate(cvNow, now = Date.now()) {
  const cap = Math.max(0, Number(cvNow.collectTarget) || 0);
  const passed = Math.max(0, Number(cvNow.passed) || 0);
  const left = Math.max(0, cap - passed);
  const times = ((currentSession && currentSession.records) || [])
    .map(r => Date.parse(r && r.collectCount && r.collectCount.confirmedAt))
    .filter(Number.isFinite).sort((a, b) => a - b);
  const gaps = [];
  for (let i = 1; i < times.length; i++) {
    const ms = times[i] - times[i - 1];
    // 连续过卷通常约 1 秒；>=15 秒是暂停、重启或异常等待，不作为速度样本。
    if (ms >= 300 && ms <= 15000) gaps.push(ms);
  }
  const recent = gaps.slice(-15);
  if (left <= 0 || recent.length < 3) return { left, confident: false, n: recent.length };
  const sorted = recent.slice().sort((a, b) => a - b);
  const medianMs = sorted[Math.floor(sorted.length / 2)];
  const sec = left * medianMs / 1000;
  const perMinute = 60 / (medianMs / 1000);
  return { left, confident: true, n: recent.length, medianMs, sec, perMinute };
}
function collectionEtaCopy(cvNow) {
  const cap = Math.max(0, Number(cvNow.collectTarget) || 0);
  const passed = Math.max(0, Number(cvNow.passed) || 0);
  const left = Math.max(0, cap - passed);
  if (left <= 0) return { txt: '收集完成 · 待分8路判分', title: '原卷收集已完成' };
  const eta = collectEtaEstimate(cvNow);
  const base = `正在收集原卷 · 待收集 ${left} 份（只下载不判分，收集完成再分8路判分）`;
  if (!eta.confident) {
    return { txt: `${base} · 速度统计中`, title: '至少取得 4 份连续到账样本后才估算过卷完成时间' };
  }
  const now = new Date();
  const at = new Date(now.getTime() + eta.sec * 1000);
  const clock = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
  const speed = `最近每份约 ${(eta.medianMs / 1000).toFixed(2)} 秒，约 ${eta.perMinute.toFixed(1)} 份/分钟`;
  const active = typeof running !== 'undefined' && running && !(typeof apiAutoPaused !== 'undefined' && apiAutoPaused);
  const txt = active
    ? `预计 ${clock} 完成过卷（约 ${fmtEtaDur(eta.sec)}，还剩 ${left} 份） · 只下载不判分`
    : `点继续过卷后预计还需约 ${fmtEtaDur(eta.sec)}（还剩 ${left} 份，只下载不判分）`;
  return { txt, title: `${speed}；按最近 ${eta.n} 个连续到账间隔的中位数估算，速度变化会更新` };
}
function renderEtaLegacy(status) {
  const chip = $('etaChip'), line = $('offlineEta');
  if (!chip && !line) return;
  // 离线池还有活就按「多路并行」算；切到尾卷模式（最后十几份用软件自己判）就按单路算
  // F324（老师截图「还剩201份」是判分todo、收集期不对）：收集期整段用收集口径——
  // 待收集=cap-passed(与"待收集"卡片同源)，不复用判分ETA(onlineEtaInfo的v.todo)。
  const cvNow = canonicalView(currentView || {});
  if (cvNow.collecting && currentView && !currentView.archived && currentView.phase !== 'done') {
    const copy = collectionEtaCopy(cvNow);
    if (chip) { chip.textContent = copy.txt; chip.title = copy.title; chip.hidden = false; }
    if (line) { line.textContent = copy.txt; line.title = copy.title; line.hidden = false; }
    return;
  }
  const info = offlineOn() ? offlineEtaInfo(status) : onlineEtaInfo();
  // 老师 2026-12-02 13:17：即使已完成也显示状态说明（不要整行消失）。
  const show = !!info && (offlineOn() || running);
  if (chip) chip.hidden = !show;
  if (line) line.hidden = !show;
  if (!show) return;
  if (info.done) {
    const ledgerIssue = ledgerIssueOf(currentView);
    if (ledgerIssue) {
      const txt = `成绩待核对 · 网站已阅 ${ledgerIssue.siteDone}/${ledgerIssue.total} · 本机已确认 ${ledgerIssue.localFinalDone}/${ledgerIssue.total} · 网站还剩 ${ledgerIssue.siteRemaining} 份未阅`;
      if (chip) { chip.textContent = txt; chip.title = ledgerIssue.message; chip.hidden = false; }
      if (line) { line.textContent = txt; line.title = ledgerIssue.message; line.hidden = false; }
      return;
    }
    // 没活可做时给一行贴合现状的说明，不再空白
    const c0 = canonicalView(currentView || {});
    const teacherLeft = Math.max(0, Number(c0.awaitingTeacher) || 0);
    const tailLeft = Math.max(0, Number(c0.tailPending) || 0);
    let txt = '本轮批改已完成';
    if (Number(c0.todo) > 0) {
      const waits = [];
      if (teacherLeft > 0) waits.push(`待老师定分 ${teacherLeft} 份`);
      if (tailLeft > 0) waits.push(`待确认尾卷 ${tailLeft} 份`);
      txt = `AI 批改已结束${waits.length ? ' · ' + waits.join('、') : ` · 待批改 ${c0.todo} 份`}`;
    }
    if (chip) { chip.textContent = txt; chip.hidden = false; }
    if (line) { line.textContent = txt; line.hidden = false; }
    return;
  }
  // 一份都还没判完：不给假时间，直说在估算（否则第一次会甩出「约 5 分」这种差好几倍的数）
  if (info.confident === false) {
    // F323：收集期还没派子代理、不判分——别写"等子代理判分耗时"
    const collecting = !!cvNow.collecting && currentView && !currentView.archived && currentView.phase !== 'done';
    const html = collecting
      ? `正在收集原卷 · 还剩 ${info.pending} 份（收集期只下载不判分，不估算判分时间）`
      : `正在估算完成时间 · 还剩 ${info.pending} 份（等子代理报第一份判分耗时）`;
    if (chip) { chip.innerHTML = html; chip.title = info.basis; }
    if (line) { line.innerHTML = html; line.title = info.basis; }
    return;
  }
  const bits = [];
  // 老师 2026-11-30 定的口径：预计结束时间按「整轮待批改 - 尾卷」算。
  // 旧文案只报池子里在判/待录的几份，还有十几份没过卷时也说「约 2 秒写完」，骗人。
  // 现在总数用 etaPages，时间点算到判完+录入完，再拆开说明这几份分别在哪个阶段。
  const etaPages = Number(info.etaPages) > 0 ? Number(info.etaPages) : info.pending;
  const etaSec = info.judgingSec + Number(info.rescoreSec || 0);
  const atEnd = new Date(Date.now() + etaSec * 1000);
  const hh = String(atEnd.getHours()).padStart(2, '0');
  const mm = String(atEnd.getMinutes()).padStart(2, '0');
  if (Number(info.judging) > 0) {
    bits.push(`预计 <b>${hh}:${mm}</b> AI 批改完成`);
    bits.push(`AI 队列还剩 ${etaPages} 份`);
    if (Number(info.rescoring) > 0) bits.push(`${info.rescoring} 份待回写`);
  } else {
    // 老师 2026-12-02 13:06：贴近现状——离线批改已判完，但要看是真还在录入、还是已进尾卷等老师确认。
    const rescoring = Number(info.rescoring) || 0;
    const tailN = Number(info.tailN) || 0;
    if (rescoring > 0) {
      bits.push(`AI 已判完，正在回写真分 <b>${rescoring}</b> 份`);
      bits.push(`约 ${fmtEtaDur(info.rescoreSec)} 写完`);
    } else if (tailN > 0 && Number(info.awaitingTeacher) > 0) {
      bits.push(`AI 批改已结束，待老师定分 ${info.awaitingTeacher} 份、确认尾卷 <b>${tailN}</b> 份`);
    } else if (tailN > 0) {
      bits.push(`AI 批改已结束，正在等老师确认 <b>${tailN}</b> 份尾卷`);
    } else if (Number(info.awaitingTeacher) > 0) {
      bits.push(`AI 批改已结束，待老师定分 <b>${info.awaitingTeacher}</b> 份`);
    } else {
      bits.push('离线批改已完成');
    }
  }
  // 只报「还有活却没人在线」的路。判完最后一轮但没来得及写心跳的路（实测第 3 路 10/10）
  // 不该被算成掉线：它既不影响剩下几份的速度，也不会拖住 ETA。
  if (Number(info.activeLanes) > 0 && Number(info.onlineActive) < Number(info.activeLanes)) {
    bits.push(`仅 ${info.onlineActive}/${info.activeLanes} 路在线`);
  }
  const html = bits.join(' · ');
  if (chip) chip.innerHTML = html;
  if (line) line.innerHTML = html;
  const title = [
    `口径：AI 还要处理 ${Number(info.etaPages) || info.pending} 份（待AI判 ${Number(info.judging) || 0} + 待回写 ${Number(info.rescoring) || 0}）`,
    info.basis,
    info.undecided ? `另有 ${info.undecided} 份待老师定分，不计入预计` : '',
    Number(info.tailN) > 0 ? `另有 ${Number(info.tailN)} 份尾卷待老师确认，不计入预计` : '',
    '按当前 AI 真分写回速度推算，路数或速度一变会跟着更新'
  ].filter(Boolean).join('；');
  if (chip) chip.title = title;
  if (line) line.title = title;
}
// 离线模式预计完成时间只拥抱实测：没有两笔真实写入就不报时间；AI 还在判的份数单独列明、不假装能预测。
function renderEta(status) {
  // 周测父任务本身不判卷，旧单题 ETA「AI 批改已结束 · 待批改 N 份」不能盖到周测进度下面；
  // refreshEta 定时回来时会重新走这里，所以在这里拦，而不是只在 paintWeeklyParentChrome 里藏一次。
  if (weeklyParentNow()) {
    const chip = $('etaChip'), line = $('offlineEta');
    if (chip) chip.hidden = true;
    if (line) line.hidden = true;
    return;
  }
  if (!offlineOn()) { renderEtaLegacy(status); return; }
  const chip = $('etaChip'), line = $('offlineEta');
  if (!chip && !line) return;
  const cvNow = canonicalView(currentView || {});
  if (cvNow.collecting && currentView && !currentView.archived && currentView.phase !== 'done') {
    const copy = collectionEtaCopy(cvNow);
    if (chip) { chip.textContent = copy.txt; chip.title = copy.title; chip.hidden = false; }
    if (line) { line.textContent = copy.txt; line.title = copy.title; line.hidden = false; }
    return;
  }
  const info = offlineWriteEtaInfo(status);
  if (chip) chip.hidden = false;
  if (line) line.hidden = false;
  if (info.done) {
    const ledgerIssue = ledgerIssueOf(currentView);
    if (ledgerIssue) {
      const txt = `成绩待核对 · 网站已阅 ${ledgerIssue.siteDone}/${ledgerIssue.total} · 本机已确认 ${ledgerIssue.localFinalDone}/${ledgerIssue.total} · 网站还剩 ${ledgerIssue.siteRemaining} 份未阅`;
      if (chip) { chip.textContent = txt; chip.title = ledgerIssue.message; chip.hidden = false; }
      if (line) { line.textContent = txt; line.title = ledgerIssue.message; line.hidden = false; }
      return;
    }
    const c0 = canonicalView(currentView || {});
    const teacherLeft = Math.max(0, Number(c0.awaitingTeacher) || 0);
    const tailLeft = Math.max(0, Number(c0.tailPending) || 0);
    let txt = '本轮批改已完成';
    if (Number(c0.todo) > 0) {
      const waits = [];
      if (teacherLeft > 0) waits.push(`待老师定分 ${teacherLeft} 份`);
      if (tailLeft > 0) waits.push(`待确认尾卷 ${tailLeft} 份`);
      txt = `AI 批改已结束${waits.length ? ' · ' + waits.join('、') : ` · 待批改 ${c0.todo} 份`}`;
    }
    if (chip) { chip.textContent = txt; chip.hidden = false; }
    if (line) { line.textContent = txt; line.hidden = false; }
    return;
  }
  const sp = info.speed || writeSpeedStats(activeWriteMetrics());
  let txt = '';
  if (Number(info.rescoring) <= 0 && Number(info.judging) > 0) {
    txt = (apiModeNow() && !apiAutoMode)
      ? `独立 AI 待启动 · 待AI判 ${info.judging} 份 · ${cfg && cfg.apiKey ? '点主按钮开始' : '请先配置接口、密钥和模型'}`
      : `AI 判分中 · 待AI判 ${info.judging} 份 · 暂无待回写真分，不估算判分时间`;
    if (sp.ok) txt += ` · 最后写入 ${fmtWallClock(sp.lastAtMs)}`;
  } else if (!info.confident) {
    const bits = [`正在录入真分 ${info.rescoring} 份`];
    if (sp.lastAtMs) bits.push(`已写入 ${sp.count} 份 · 最后写入 ${fmtWallClock(sp.lastAtMs)}`);
    else bits.push('尚无真实写入');
    bits.push('样本不足两笔，暂不预计完成时间');
    if (Number(info.judging) > 0) bits.push(`另有 ${info.judging} 份待AI判分，不计时`);
    txt = bits.join(' · ');
  } else {
    const eta = fmtWallClock(info.etaAtMs);
    const overdue = info.etaAtMs < Date.now();
    const bits = [overdue
      ? `按最近真实写入节奏预计 ${eta} 已到点 · 仍待回写 ${info.rescoring} 份`
      : `按最近真实写入节奏 · 预计 ${eta} 真分录完 · 待回写 ${info.rescoring} 份`];
    bits.push(`最后写入 ${fmtWallClock(info.lastWriteMs)}`);
    if (Number(info.judging) > 0) bits.push(`另有 ${info.judging} 份待AI判分，不计时`);
    txt = bits.join(' · ');
  }
  if (chip) chip.textContent = txt;
  if (line) line.textContent = txt;
  const detail = [
    `口径：${info.basis}`,
    '只按最后一份真实写入时间和实测平均间隔预测待回写真分；不把AI判分、老师思考等待、0分过卷占位或页面倒计时当作速度',
    info.judging ? `待AI判 ${info.judging} 份尚无实际写入时间，不并入预计` : '',
    info.undecided ? `另有 ${info.undecided} 份待老师定分` : '',
    info.tailN ? `另有 ${info.tailN} 份尾卷待老师确认` : ''
  ].filter(Boolean).join('；');
  if (chip) chip.title = detail;
  if (line) line.title = detail;
}
async function refreshEta() {
  if (!offlineOn()) { renderEta(null); return; }
  let st = null;
  try { st = await window.api.offlineStatus(); } catch (e) { st = null; }
  renderEta(st);
}

// 后台连接只在「没接管上 / 掉了」时才露出来：正常批改时老师不需要看到它
let siteNeedsReconnect = false;
function syncMenuVisibility() {
  const b = $('btnOpenSite');
  if (!b) return;
  // 归档后连「打开网站」的入口也不给：任务只读留存，别再碰网站
  if (currentView && currentView.archived) { b.hidden = true; return; }
  b.hidden = !(!wsLoggedIn || siteNeedsReconnect);
  b.textContent = siteNeedsReconnect ? '重新连接阅卷网站' : '后台连接阅卷网站';
}

// 老师 2026-12-03 22:36：辅助批阅按钮的双进度渐变——
// 基准 = 已过卷数（辅助批阅全部记录数），红框进度 + 判分进度两种渐变色动画。
// 全标红框→蓝；全判分→淡绿；都标好红框→现在的淡蓝。
function updateReviewAllProgress(v) {
  const btn = $('btnReviewAllHeader');
  if (!btn) return;
  const cv = canonicalView(v);
  const recs = ((currentSession && currentSession.records) || []);
  // 红框和判分都以“实际已过卷份数”为分母；未过卷的留尾不能算进分母。
  const base = Math.max(0, Number(cv.passed) || 0);
  if (!base) {
    btn.style.removeProperty('background'); btn.style.removeProperty('--ra-box'); btn.style.removeProperty('--ra-score');
    btn.classList.remove('ra-blue', 'ra-green');
    btn.title = '辅助批阅模式：载入本任务全部记录'; return;
  }
  // 【老师 2026-12-07 22:28 重申·红框进度口径·不可改】原话：
  //   "有分数的要画红框，画了的才算进度；难卷因为按零分算所以算进度，其他的已按这个要求去处理。"
  // 即：难卷(hard/wasHard/offlineDoubt)算进度（按0分算、不用画框）；非难卷**真画了框才算**（有分没画不算）。
  // 12-05 定、F122(12-07 22:16)曾错改成"难卷不算"→ F123 回退。以后碰这里先读本注释、别改口径。
  // F130（2026-12-07 23:22，老师定）：复核改分后旧框作废——挂 boxesNeedRedraw 的卷
  // 即使有旧框也不算红框进度，等重画完成标记清掉才算。难卷口径不变（仍算进度）。
  const boxed = recs.filter(r => r && (r.hard || r.wasHard || r.offlineDoubt
    || (Array.isArray(r.offlineAnnotations) && r.offlineAnnotations.length)
    || (Array.isArray(r.annotations) && r.annotations.length)
    // 标注子代理已明确返回 0 分空结果：已处理，不再等一个不存在的框。
    || (Number(r.offlineScore) === 0
        && String(r.offlineAnnotationSource || '') === '标注子代理' && !!r.offlineAnnotationAt)))
    .filter(r => !(r && r.boxesNeedRedraw)).length;
  // 老师 2026-12-04 15:34：辅助批阅按钮的"判分 N/M"不能用 score!=null——
  // 0分占位卷 score=0（非null）会被误算成"已判分"。按老师口径（v339）0分占位只是过卷、
  // 不算真判；只有回评真分（rescored / 老师定分）才算已判。
  // 【老师 2026-12-07 22:28 重申·判分进度口径·不可改】原话：
  //   "判分就是 AI 已经判断过的，和已批改应该是一样的。"
  // 即 AI 判断过(score!=null+rescored)算判分进度；难卷算已判(否则卡99/100)。F122 曾错改、F123 回退。
  // 注意：这是"判分进度"口径，和"颜色显示"是两回事——颜色要真实反映百分比(F123 已修不互相拉满)。
  // “判分”是 AI/流程已经判过（含判不了、待回写），不是已过卷的占位零分。
  const scored = Math.min(base, Math.max(0, Number(cv.judged) || 0));
  const boxedShown = Math.min(base, boxed);
  const percentText = n => n >= base ? 100 : Math.min(99, Math.round(n / base * 100));
  const boxPct = percentText(boxedShown);
  const scorePct = percentText(scored);
  // 老师 23:30：没判分时**无色**（只过卷不算进度）——透明背景、淡边框；
  // 有进度时用 CSS 变量设两个半透明渐变层的宽度（红框/判分），透明感、边框柔和、不硬切。
  btn.classList.remove('ra-blue', 'ra-green');
  btn.style.removeProperty('background');
  // F123（2026-12-07 22:21，老师定）：两层进度各自独立——判分到100%不等于红框到100%。
  // 旧代码 scorePct>=100 时把 --ra-box 也强制 100%（判分989/989、红框681/989 却显示双满），
  // 老师要"颜色显示真实进度"，所以红框/判分各按自己百分比填充，不互相拉满。
  if (scorePct > 0 || boxPct > 0) {
    btn.style.setProperty('--ra-box', boxPct + '%');
    btn.style.setProperty('--ra-score', scorePct + '%');
    const allDone = scored >= base && boxedShown >= base;
    if (allDone) btn.classList.add('ra-green');
    else if (boxPct >= 100) btn.classList.add('ra-blue');
    btn.title = `辅助批阅：判分 ${scored}/${base}、红框 ${boxedShown}/${base}` + (allDone ? '（全部判完）' : '');
  } else {
    // 只过卷没判分：无色（清掉变量，透明背景）
    btn.style.removeProperty('--ra-box');
    btn.style.removeProperty('--ra-score');
    btn.title = `辅助批阅模式：载入本任务全部记录（已过卷 ${base}，尚未判分）`;
  }
}

// F277（老师 2026-12-10 02:25「二评的进度要和一评一样显示」）：二评期间把顶部主进度条/文字
// 切到二评口径（recheckBatchPoll 的 items.length / total），像一评那样实时走。非二评阶段不碰，
// 保持一评显示——改的只是显示，不读分不写分、不挡任何流程（老师铁律：辅助不卡主线）。
let _secondProgressTimer = null;
// 二评进度是“当前会话”的临时态：历史切换、新建任务、批次结束时都要显式收掉，
// 否则上一会话的 __secondComplete=true 会让下一会话主按钮误判为“二评已判满”。
function resetSecondProgressState() {
  window.__secondComplete = false;
  window.__secondDone = 0;
  window.__secondTotal = 0;
  window.__secondLiveProgress = null;
  if (_secondProgressTimer) { try { clearInterval(_secondProgressTimer); } catch (e) {} _secondProgressTimer = null; }
}
// 把已经取到的二评进度同步画上去。renderSession 每几秒会先按一评口径重画一次；
// 若不在这里同步补回，进度条就会在“一评100%”和“二评0%”之间来回跳。
function applySecondProgressCache(v) {
  const p = window.__secondLiveProgress;
  if (!p || !p.active || !(v && v.secondRecheck && !v.archived && v.phase !== 'done')) return;
  const done = Math.max(0, Number(p.done) || 0), total = Math.max(0, Number(p.total) || 0);
  if ($('progressBar')) $('progressBar').style.width = (total > 0 ? Math.round(done / total * 100) : 0) + '%';
  const laneText = (p.lanes || []).filter(L => L.total > 0).map(L => `第${L.lane}路 ${L.done}/${L.total}`).join(' · ');
  if ($('progressTxt')) {
    if (p.complete) {
      const info = typeof secondPendingInfo === 'function' ? secondPendingInfo() : { n: 0 };
      $('progressTxt').textContent = `二评完成 ${done}/${total} · ${typeof secondPendingLabel === 'function' ? secondPendingLabel() : ''}`;
      $('progressTxt').title = `二评四路已判满 ${done}/${total}；待老师定 ${info.n || 0} 份`;
    } else {
      const firstDone = typeof canonicalView === 'function' ? (canonicalView(v).finalDone || 0) : 0;
      $('progressTxt').textContent = `${done > 0 ? '二评中' : '二评已启动'} 已判 ${done}/${total} · 一评 ${Number(firstDone) || 0}/${Number(v.total) || 0}`;
      $('progressTxt').title = `二评（复核）实时进度 ${done}/${total} 份${laneText ? '；' + laneText : ''}。四路子代理判完写最终结果后才入账。`;
    }
  }
  if (!p.complete) {
    const secondLine = `二评进行中 · 已判 ${done}/${total} · 判满后自动入账`;
    for (const id of ['etaChip', 'offlineEta']) {
      const el = $(id);
      if (el && !el.hidden) { el.textContent = secondLine; el.title = '二评四路子代理实时判卷进度，最终结果写入后才会更新一评成绩'; }
    }
    if ($('apiRunHead') && /本轮批改已完成/.test($('apiRunHead').textContent || '')) $('apiRunHead').textContent = '二评复核运行中';
  }
  const b = $('btnStart');
  if (b && (b.dataset.act === 'reconcile' || b.dataset.act === 'second-enter')) {
    if (p.complete) {
      b.textContent = typeof secondPendingLabel === 'function' ? secondPendingLabel() : '二评已判满';
      b.title = '二评已判满，点此逐份定难卷/分歧卷';
    } else {
      b.textContent = `二评中 ${done}/${total}`;
      b.title = `二评四路子代理判卷进度 ${done}/${total}${laneText ? '（' + laneText + '）' : ''}；点此可重发复核指令`;
    }
  }
  if (!p.complete && $('dashSub') && /^【二评已就绪】/.test(String($('dashSub').textContent || ''))) {
    $('dashSub').textContent = `【二评进行中】已判 ${done}/${total} 份${laneText ? '（' + laneText + '）' : ''}，实时进度每 5 秒刷新`;
  }
}
async function paintSecondProgress() {
  const v = currentView;
  const isSecond = !!(v && v.secondRecheck && !v.archived && v.phase !== 'done');
  if (!isSecond) {
    resetSecondProgressState();
    return;
  }
  try {
    const [st, pr] = await Promise.all([
      window.api.recheckBatchPoll().catch(() => null),
      window.api.recheckBatchProgress ? window.api.recheckBatchProgress().catch(() => null) : Promise.resolve(null)
    ]);
    if (st && st.ok) {
      const items = Array.isArray(st.items) ? st.items : [];
      const finalDone = items.length;
      const progressDone = Number(pr && pr.ok && !pr.foreign ? pr.done : 0) || 0;
      const done = Math.max(finalDone, progressDone);
      const total = Number(st.total) || 0;
      const batchAt = String(st.createdAt || '');
      seedRecheckApplied(items, batchAt);
      const applied = items.filter(it => it && recheckApplied.has(recheckApplyKey(batchAt, it.no))).length;
      // F278：判满标记（result 覆盖 batch）供同步的 nextAction 读，切回核对期用。
      // 2026-12-18 修复：必须二评结果全部“应用到记录”才算完成，不能只看结果文件条数
      // （否则应用失败/重启未收结果时，界面会误报二评完成）。
      // 老师亲手定分后，记录可能已结案（recheckState 清空/teacher、needsRecheck 清掉），
      // 但本页重载后内存里的 applied 缓存会归零；此时只要二评结果齐且已经没有待定卷，就算完成。
      const noSecondPending = typeof secondPendingInfo === 'function' && secondPendingInfo().n === 0;
      // 完成只能按已落最终 result.json 并已应用的条数判定；过程文件只用于显示。
      window.__secondComplete = !!(total > 0 && finalDone >= total && (applied >= total || noSecondPending));
      window.__secondDone = done; window.__secondTotal = total;
      window.__secondLiveProgress = { active: true, done, total, complete: window.__secondComplete, lanes: (pr && pr.ok && Array.isArray(pr.lanes)) ? pr.lanes : [] };
      if (window.__secondComplete && _secondProgressTimer) { clearInterval(_secondProgressTimer); _secondProgressTimer = null; }
      applySecondProgressCache(v);
    }
  } catch (e) {}
  if (!_secondProgressTimer) {
    _secondProgressTimer = setInterval(() => {
      const vv = currentView;
      if (vv && vv.secondRecheck && !vv.archived && vv.phase !== 'done') paintSecondProgress();
      else if (_secondProgressTimer) { clearInterval(_secondProgressTimer); _secondProgressTimer = null; }
    }, 5000);
  }
}

function renderSession() {
  const v = currentView;
  renderAuditLevel();
  if (!v) {
    $('mTotal').textContent = '0'; $('mDone').textContent = '0'; $('mTodo').textContent = '0'; $('mCheck').textContent = '0'; $('mHard').textContent = '0'; $('mAvg').textContent = '—';
    $('dashSub').textContent = '请先走阅卷向导新建任务';
    fillDashSummary();
    $('gateBanner').hidden = true;
    renderLedgerBanner(null);
    if ($('reviewPanel')) $('reviewPanel').hidden = true;
    $('checkBody').innerHTML = '<tr><td colspan="5" class="empty">暂无待核对答卷</td></tr>';
    $('recordBody').innerHTML = '<tr><td colspan="4" class="empty">暂无记录</td></tr>';
    $('progressBar').style.width = '0%';
    $('progressTxt').textContent = '尚未开始';
    if ($('speedChip')) $('speedChip').textContent = '阅卷速度 —';
    if ($('archiveBanner')) $('archiveBanner').hidden = true;
    updateStartButton();
    syncMenuVisibility();
    reportLiveProgress();
    return;
  }
  const cv = canonicalView(v);
  $('mTotal').textContent = v.total;
  // F312/F313（老师「上下数字不统一」）：收集期顶部三个卡也走"收集"口径，与下方进度条一致——
  // 已收集=passed、待收集=cap-passed、均分=—（还没判分），label 同步改成"已收集/待收集"。
  const inCollect = !!cv.collecting && !v.archived && v.phase !== 'done';
  const ledgerIssue = inCollect ? null : renderLedgerBanner(v);
  if (inCollect) {
    const cap = Number(cv.collectTarget) || 0;
    const passed = Number(cv.passed) || 0;
    $('mDoneLabel') && ($('mDoneLabel').textContent = '已收集');
    $('mDone').textContent = passed;
    $('mTodoLabel') && ($('mTodoLabel').textContent = '待收集');
    $('mTodo').textContent = Math.max(0, cap - passed);
    const tp = $('mTodoParts'); if (tp) tp.textContent = `留尾 ${offlineKeepTail()}`;
    $('mAvgLabel') && ($('mAvgLabel').textContent = '均分(未判)');
    $('mAvg').textContent = '—';
  } else if (ledgerIssue) {
    $('mDoneLabel') && ($('mDoneLabel').textContent = '本机已确认');
    $('mTodoLabel') && ($('mTodoLabel').textContent = '网站未阅');
    $('mAvgLabel') && ($('mAvgLabel').textContent = '批改均分');
    $('mDone').textContent = cv.finalDone;
    $('mTodo').textContent = ledgerIssue.siteRemaining;
    const tp = $('mTodoParts');
    if (tp) { tp.textContent = `含 ${ledgerIssue.unattributedSite} 条差异待核对`; tp.hidden = false; }
  } else {
    $('mDoneLabel') && ($('mDoneLabel').textContent = '已批改');
    $('mTodoLabel') && ($('mTodoLabel').textContent = '待批改');
    $('mAvgLabel') && ($('mAvgLabel').textContent = '批改均分');
    $('mDone').textContent = cv.finalDone;
    $('mTodo').textContent = cv.todo;
  }
  // 口径统一：顶部待核对=下方「核对」(pending)；顶部难卷=下方「判」(pendingJudgement)
  $('mCheck').textContent = Number(v.auditSampled || 0) > 0 ? Number(v.auditSampled) : Number(v.pending || 0);  // F124
  // 难卷口径：和「判 N 份」/难卷列表同源（v.hardTodo），不要用 siteDone−done（含排队占位卷）。
  // 这里数的是「还要老师定分」的份数；老师定完分的卷 hard 标记不清，用 v.hard 会一直挂着旧数字
  // （2026-12-03 08:52：难卷格显示 4，可那 4 份老师早定完分、也交到网站了）。
  $('mHard').textContent = Math.max(0, Number(cv.awaitingTeacher || 0));
  // F325：这句通用赋值在收集期会把上面写的"—"覆盖成0.1→和refreshStats反复打架、卡片闪烁
  if (!inCollect) {
    $('mAvg').textContent = (v.avgScore != null && Number.isFinite(Number(v.avgScore)))
      ? Number(v.avgScore).toFixed(1) : '—';
  }
  // 副标题显示真实任务/进度，不用会话ID；网站已阅与本次记录分开展示
  const progressText = sessionCountText(v);
  // F182：二评就绪必须主动提醒老师——直判模式不连 WB，靠 wake-main.flag 叫不醒任何人。
  const secondReady = !!(v.secondRecheck && !v.archived && v.phase !== 'done');
  $('dashSub').textContent = secondReady
    ? (apiModeNow()
      ? ((cfg && cfg.apiKey) ? '【二评已就绪】独立 AI 已配置：点主按钮开始二评，结果会自动收回来' : '【二评已就绪】请先配置独立 AI 的接口、密钥和模型，再点主按钮开始二评')
      : '【二评已就绪】请重开一个 WorkBuddy 会话 → 点主按钮复制复核指令 → 粘贴派新代理复核（不连 WB 也能点主按钮看提示）')
    : [sessionTaskLabel(currentSession), (apiModeNow() && !apiAutoMode && /判分中/.test(cv.statusLabel || '')) ? '独立 AI 待启动' : (cv.statusLabel || v.phaseLabel), progressText].filter(Boolean).join(' · ');
  renderWeeklyParentSummary();
  // 归档横幅：明确告诉老师成绩只读、网站已断开、待办已清空
  if ($('archiveBanner')) {
    $('archiveBanner').hidden = !v.archived;
    if (v.archived) {
      const atText = v.archivedAt ? new Date(v.archivedAt).toLocaleString('zh-CN') : '';
      $('archiveBannerTxt').textContent = `${sessionTaskLabel(currentSession) || '本任务'}${atText ? ' · ' + atText : ''} 归档：成绩与原卷只读留存，阅卷网站已断开，剩余核对/判/复核/同步待办已清空。`;
    }
  }
  fillDashSummary();
  $('gateBanner').hidden = !v.gate;
  if (v.gate) {
    $('gateTitle').textContent = v.gate.title;
    const feedbackTip = v.feedbackPending ? ` 另有 ${v.feedbackPending} 份因新批改意见待复核，会自动复核。` : '';
    const auditTotalShown = Math.max(0, Number(v.auditSampled || (v.gate.items || []).length) || 0);
    const auditLeftShown = Number(v.pendingAudit || 0);
    const auditDoneShown = Math.max(0, auditTotalShown - auditLeftShown);
    $('gateDesc').textContent = (v.gate.blocking === false)
      // 抽检池：攒着看，不拦批改
      ? `抽到的 ${auditTotalShown} 份攒在这儿，已核 ${auditDoneShown} 份，还剩 ${auditLeftShown} 份没看。批改一直在跑，不用先核这批；点「待核对」慢慢看，看一份销一份。看到 AI 判得不对的，直接改分并写下批改意见——同类卷会按这句话改。` + feedbackTip
      // 尾卷：不是抽检，是「一卷一阅」——AI 判好但没提交，老师放行一份软件才交一份
      : (v.gate.type === 'tail'
        ? `最后这段改成「一卷一阅」：这一份 AI 已经判好，但**还没交到网站**。点右上角主按钮「核对 1 份尾卷」进去看原卷，没问题就点「没问题」放行，判得不对就直接打教师分；放行之后软件才把这份的分写回网站、再判下一份。`
        : `本轮抽了 ${v.gate.items.length} 份要你核，还剩 ${v.gate.unresolved.length} 份。点右上角主按钮「抽检 ${v.gate.unresolved.length} 份」进去：一份原卷、两个选项（没问题 / 教师打分），选完自动下一份，随时可「上一份（回看）」。核完最后一份会自动放行、复核、接着批改，不用再点第二个按钮。`) + feedbackTip;
  }
  // 老师 2026-12-04 01:51：彻底删除「先复核同类卷，再继续」横幅——
  // 同类卷复核是后台活，不该用横幅拦在老师面前、让人以为还没批完。
  // gateBanner 本身保留，仍用于真闸门（试阅/抽检/难卷/尾卷）提示。
  renderGateTable(v);
  renderPendingReviews();
  renderWritebackManualReviews();
  renderRecords();
  // 老师 2026-12-03 22:36：「辅助批阅模式」按钮用渐变色显示两个进度——
  // 红框进度 + 判分进度，基准 = 已过卷数（= 辅助批阅全部记录数，不是 total）。
  // 全标红框→变蓝；全判分→淡绿；现在是都标好红框的淡蓝。
  updateReviewAllProgress(v);
  $('progressBar').style.width = Math.round((Number(cv.progress) || 0) * 100) + '%';
  // 进度文字固定单行：右侧面板较窄，用短标签保留关键信息，避免“份”被挤到第二行
  // F204（老师截图「已评451/待批12/难卷3，是不是改过的尾卷进了难卷？」）：
  // 旧口径 siteDone−done 把「网站已交、本地未录入的同步滞后差」当难卷——那3份其实是
  // 已提交的尾卷/占位卷，不是难卷，误导老师。改用真实待定分难卷数（和顶部卡片/难卷列表同源）。
  const hardForText = Math.max(0, Number(cv.awaitingTeacher || 0));
  $('progressTxt').textContent = ledgerIssue
    ? `本机已确认 ${ledgerIssue.localFinalDone}/${ledgerIssue.total} · 网站已阅 ${ledgerIssue.siteDone}/${ledgerIssue.total} · 多出 ${ledgerIssue.unattributedSite} 条待核对 · 网站剩余 ${ledgerIssue.siteRemaining} 份未阅`
    : `已批改 ${cv.finalDone}/${cv.total} · 待批改 ${cv.todo} · 难卷 ${hardForText}`;
  // F283（1期 collectFirst）：收集模式显示"已收集N/上限"，进度条按收集数走（过卷到留尾点）
  if (inCollect) {
    const collected = Number(cv.passed) || 0;
    const cap = Number(cv.collectTarget) || 0;
    $('progressTxt').textContent = `${collected >= cap && cap > 0 ? '已收集' : '收集中'} ${collected}/${cap} · 只下载不判分 · 到留尾点分8路判分`;
    $('progressTxt').title = `一评重构1期：过卷下载原图+攒本地收集表，只收集不判分；到 ${cap} 份（留尾 ${offlineKeepTail()}）后分8路判分`;
    $('progressBar').style.width = (cap > 0 ? Math.round(Math.min(1, collected / cap) * 100) : 0) + '%';
  } else if (collectDispatched()) {
    // F284（2期）：已派8路、正在判分——进度跟随一评正常口径（done随录入涨），标题点明阶段
    // F309：判满目标扣外部基线（与2期nextAction一致）
    const cap = Math.max(0, (Number(v.total) || 0) - offlineKeepTail() - Math.max(0, Number((cfg && cfg.siteExternalRead) || 0)));
    $('progressTxt').title = `一评重构2期：8路评分+红框+分类判分中，已批改 ${cv.finalDone}/${v.total}；判满后点主按钮切尾卷`;
  } else if (ledgerIssue) {
    $('progressTxt').title = ledgerIssue.message;
  } else if ($('progressTxt')) {
    $('progressTxt').title = `已批改 ${cv.finalDone}/${v.total}（本机已写回真分） · 待批改 ${cv.todo}：待AI判 ${cv.queued}、待回写 ${cv.awaitingRescore}、待老师定分 ${cv.awaitingTeacher}、待确认尾卷 ${cv.tailPending}。网站已阅 ${v.siteDone}/${v.total} 只作换卷/流程参考，不等同于真分进度。`;
  }
  if ($('speedChip')) {
    $('speedChip').textContent = `阅卷速度 ${gradingSpeedText()}`;
    $('speedChip').title = gradingSpeedTitle();
  }
  // 预计完成时间挂在进度条下面，随每次刷新重算（离线模式或有活在跑才显示）
  if (offlineOn() || running) refreshEta();
  updateStartButton();
  syncMenuVisibility();
  reportLiveProgress();
  applySecondProgressCache(v); // 先同步用上次进度盖住一评口径，避免每轮刷新回跳
  paintSecondProgress();   // F277：二评期间进度条切到二评口径
}

// ---------- 同类卷：写完意见后把同类问题找出来，批量标复核 / 批量改分并同步网站回评 ----------
// 布局和核对页一致：左原卷+评分标准，右侧候选卷和批量操作（v1xx 起不再是弹窗）
let similarData = null;
const similarSelected = new Set();
let similarArmed = { at: 0 };
let similarFrom = 'dashboard';     // 退出时回到来处
let similarPreviewNo = '';         // 左栏正在看的那份
let simBand = 'all';               // 候选卷分档：all / high / mid / low
let simRecheckFilter = '';         // AI 复核结论筛选：'' / same / changed / undecided
let simExpanded = false;           // 是否展开全部候选
let simVisibleNos = [];            // 当前档位下看到的卷号（全选只作用于这一批）
let lastStuckReport = '';

// 待复核横幅的文案：这批若是「分数已定、只重画红框」，必须说清楚不改分，
// 否则老师会以为点一下就又去改网站上的分数。

// 卡住提示：把「诊断结论」变成「能点的动作」——跳到 WorkBuddy / 复制「修复」/ 看报告。
// 心跳没了（alive=false）说明助手已经不在，跳过去也没人接活，这时主按钮换成复制「修复」提示重开。
function stuckAgo(sec) {
  const n = Number(sec) || 0;
  if (n < 60) return `${n} 秒`;
  if (n < 3600) return `${Math.floor(n / 60)} 分 ${n % 60} 秒`;
  return `${Math.floor(n / 3600)} 小时 ${Math.floor((n % 3600) / 60)} 分`;
}

function renderStuckCard(p, isReport) {
  const card = $('stuckCard');
  if (!card) return;
  // 「结果其实已经写好了」是迟到结果/残留 task 的误报：真分要么已经接住，
  // 要么老师点右上角主按钮就会接上，不需要给他一张卡去点「修复」。
  if (isReport && (p.action || 'fix') === 'continue') { hideStuckCard(); return; }
  const age = Number(p.ageSec || p.taskAgeSec || p.stuckSec || 0);
  const alive = p.alive !== false;
  // action=continue：结果其实已经就绪，只是没接住——这时不该让老师去「修复」，点继续批改就好
  const action = p.action || 'fix';
  const needFix = action !== 'continue';
  card.hidden = false;
  card.classList.toggle('hint', !isReport);
  if ($('stuckTitle')) {
    $('stuckTitle').textContent = isReport
      ? (needFix ? (alive ? '改卷助手还在，但这一份卡住了' : '改卷助手掉线了') : '这一份结果已经在本地了')
      : (alive ? '改卷助手有点慢' : '改卷助手没动静了');
  }
  // 「已经 2 小时」只在真的卡住时才有意义；结果就绪的情况说时间反而误导
  if ($('stuckAge')) $('stuckAge').textContent = (needFix && age) ? `已经 ${stuckAgo(age)}` : '';
  if ($('stuckDesc')) {
    const head = isReport
      ? (p.verdict || '结果没接住，或者网站没换卷。')
      : (alive
        ? '这一份比平时慢很多，可能正在看图；再等下去会一直停在这里。'
        : '它可能已经不在轮询了，软件这边会一直等不到结果。');
    $('stuckDesc').textContent = needFix
      ? head + ' 在那个会话里回一句「修复」，它会自己读现场文件修——不用复制别的东西。'
      : head;
  }
  if ($('stuckReport')) $('stuckReport').hidden = !lastStuckReport;
  if ($('stuckJump')) {
    $('stuckJump').hidden = !needFix;
    $('stuckJump').textContent = alive ? '跳到 WorkBuddy' : '打开 WorkBuddy 重开会话';
  }
  if ($('stuckFix')) $('stuckFix').hidden = !needFix;
  if ($('stuckFixHint')) {
    // 别写死按钮名：主按钮此刻可能写着「复核 199 份」「同步 3 份」，写死会指错地方
    const btnText = ($('btnStart') && $('btnStart').textContent.trim()) || '主按钮';
    $('stuckFixHint').textContent = !needFix
      ? `不用修复：点右上角「${btnText}」就会接上，不会重评。`
      : (alive
        ? '在那个会话里回一句「修复」就行（点右边已经复制，粘上回车即可）。'
        : '助手已掉线，修不了自己：重开一个会话，粘上改卷指令后再说「修复」。');
  }
}

function hideStuckCard() {
  const card = $('stuckCard');
  if (card) card.hidden = true;
}

const simShortNo = n => (String(n || '').length > 10 ? '…' + String(n).slice(-8) : String(n || ''));
// 分档按「相对最高分」算，不写死阈值：换种子时不会出现「高 0 份」这种看着像坏了的档
const simBandOf = (sim, max) => {
  const m = Number(max) || 0;
  if (m <= 0) return 'low';
  if (sim >= m * 0.9) return 'high';
  if (sim >= m * 0.7) return 'mid';
  return 'low';
};

async function openSimilar(no, opts = {}) {
  const active = document.querySelector('.view.active');
  if (active && active.id && active.id !== 'view-similar') similarFrom = active.id.replace('view-', '');
  const seedNo = String(no || (reviewCurrent() && reviewCurrent().no) || '');
  let r;
  const payload = { no: seedNo };
  // 周测辅助批阅把多题投影成了当前页记录；找同类卷只读种子卷所属的那道题，
  // 不能拿整批 434 份投影当候选池，也不为打开结果去解析其它题的记录。
  const cur = reviewCurrent();
  const ownerId = String(opts.ownerId || (cur && cur.weeklyOwnerId) || '').trim();
  if (ownerId && (!currentSession || ownerId !== String(currentSession.id || ''))) payload.ownerId = ownerId;
  if (Number.isInteger(opts.pointIndex)) payload.pointIndex = opts.pointIndex;
  try { r = await window.api.sessionSimilar(payload); }
  catch (e) { toast('找同类卷失败：' + ((e && e.message) || e), true); return; }
  if (!r || !r.ok) { toast((r && r.error) || '没找到同类卷', true); return; }
  similarData = r;
  similarSelected.clear();
  similarArmed = { at: 0 };
  similarPreviewNo = '';
  simBand = 'all';
  simRecheckFilter = '';
  if (!opts.keepExpanded) simExpanded = false;
  if ($('simScore')) $('simScore').value = '';
  if ($('simApply')) { $('simApply').textContent = '改成这个分并同步回评'; $('simApply').classList.remove('danger'); }
  // 归档会话的同类卷列表同样只读：保留候选与意见，隐藏改分/同步/复核操作
  if ($('view-similar')) $('view-similar').classList.toggle('readonly', !!(currentView && currentView.archived));
  if ($('simTip') && currentView && currentView.archived) {
    $('simTip').textContent = '本任务已归档（只读）：可看同类卷和教师意见，改分、同步回评、复核操作已关闭。';
  }
  switchView('similar');
  renderSimilar();
  renderSimSeedView();
}

function closeSimilar() {
  const back = similarFrom || 'dashboard';
  switchView(back);
  if (back === 'review') renderReviewItem();
}

// ---------- AI 先复核（抽检的真正用法）----------
// 老师抽一小批定口径 → AI 拿这份口径把同类卷逐份复核 → 判不了的才回到老师手上。
// 复核只读本地已存的原卷图，不动网站、不改评分标准。
let recheckRunning = false;
let recheckStop = false;

// 复核 prompt：把这条意见当判例，问「这一份算不算同一种问题、该得几分」
function buildRecheckPrompt(rec) {
  const opinion = String(rec.feedbackComment || rec.teacherComment || '').trim();
  const cases = buildTeacherCaseNotes();
  const gradePoints = (Array.isArray(rec.points) ? rec.points : []).map(p => ({ id: String(p.id || ''), max: Number(p.max), got: Number(p.got) }));
  const list = (cfg.assignment || []).map(a => `- ${a.no || '题目'}：${a.title || '按评分标准给分'}${a.fullScore != null ? `（满分 ${a.fullScore}）` : ''}`).join('\n');
  return [
    '你是复核助手。这份答卷之前已经判过分，现在老师看了同类卷，指出了同一个得分点上的问题，请你按老师的口径重新判这一份。',
    '',
    '【老师的意见（本次复核的唯一依据）】',
    opinion || '（老师没有写文字意见，只要求复核）',
    '',
    '【本次评分标准（最高优先）】',
    cfg.rubric || '（未提供）',
    '',
    '【题目分配】',
    list || '（未列出）',
    '【本次满分】' + cfg.maxScore + '　【给分步长】' + cfg.scoreStep,
    '',
    '【老师核定过的判例（同一场考试的真实判例）】',
    cases || '（暂无其他判例）',
    '',
    '【这份卷之前的结果】',
    `AI 原判 ${rec.aiScore == null ? '（无）' : rec.aiScore + ' 分'}${String(rec.reason || '').trim() ? `；原判理由：${String(rec.reason).slice(0, 200)}` : ''}`,
    `当前分数 ${rec.score == null ? '（无）' : rec.score + ' 分'}`,
    `原判逐得分点（id/max/got）：${JSON.stringify(gradePoints)}`,
    '',
    '【怎么判】',
    '1. 先看这份卷在这个得分点上的写法，是不是和老师说的那种问题一样。',
    '2. 一样 → 按老师口径判断。若与原分不同，必须从原判逐得分点中选唯一一个 id，只修改它的 got，其他点不得改；改后的整卷 score 必须等于所有点 got 的总和。',
    '3. 不一样，但标准能唯一确定 → 也按标准给分，decidable=true，并在 why 里说明不同在哪。',
    '4. 只有这几种情况才 decidable=false：字迹/涂改看不清、写法介于两种判法之间、老师的口径没覆盖到这个情形、标准本身有歧义。判不了就不要猜分。',
    '5. 分数必须是给分步长的整数倍，不超过满分。',
    '6. 绝不允许把某个得分点的分数当成整卷总分；没有唯一命中且自洽的 point 就不要报改分。',
    '',
    '【返回格式】只返回严格 JSON，不要 Markdown，不要解释文字：',
    '{"decidable": true或false, "score": 数字或null, "sameAsCase": true或false, "why": "为什么这么判（40 字内）", "doubt": "判不了时卡在哪（没有就空字符串）", "point": {"id": "原判中的得分点id", "max": 原满分, "got": 改后该点得分}}'
  ].join('\n');
}

function parseRecheckAnswer(text) {
  let obj = null;
  try { obj = JSON.parse(String(text)); }
  catch {
    const m = String(text).match(/\{[\s\S]*\}/);
    if (m) { try { obj = JSON.parse(m[0]); } catch {} }
  }
  if (!obj) return { state: 'undecided', doubt: 'AI 返回不是 JSON：' + String(text).slice(0, 80), why: '' };
  const why = String(obj.why || '').slice(0, 200);
  const doubt = String(obj.doubt || '').slice(0, 200);
  if (obj.decidable === false) return { state: 'undecided', why, doubt: doubt || why || 'AI 判断不了' };
  let score = obj.score;
  if (score == null || score === '') return { state: 'undecided', why, doubt: doubt || 'AI 说能判但没给分' };
  score = Number(score);
  if (!Number.isFinite(score)) return { state: 'undecided', why, doubt: doubt || 'AI 给的分数不是数字' };
  // 不在这里悄悄四舍五入或截断；主进程会用评分契约和原判逐点校验。
  const point = obj.point && typeof obj.point === 'object' && !Array.isArray(obj.point) ? obj.point : null;
  return { state: 'changed', score, why, doubt: '', point };
}

// 复核批次：一次把整批交给复核子代理（它读本地 batch.json，不碰网站），
// 这边按 3 秒一轮读 result.json，判好一份应用一份，判不了的交回老师。
// F139（2026-12-08）：API 模式内置 AI 复核——全程不碰 WorkBuddy。
// 复用 recheckBatchStart 建批（筛卷/判例/skipped）+ recheckBatchPoll 读结果 +
// sessionRecheckApply 落库（changed/undecided/teacher/三评多数决全在）；
// 只把「谁判」从 WB 子代理换成前端内置 AI：读 batch.json → 逐份 aiScore → 写 result.json/third.json。
async function recheckRecordsViaAi(nos, opts = {}) {
  const list = (nos || []).filter(Boolean);
  const stat = { total: list.length, same: 0, changed: 0, undecided: 0, teacher: 0, failed: 0, skipped: 0, lastError: '', aborted: '', viaAi: true };
  const t0 = Date.now();
  if (!list.length && !opts.existingBatch) return stat;
  // 二评批次已经由 secondBuildForm 建好。这里直接接管该批次，不能再建一次，
  // 也不能把“收结果”交给只等待 WorkBuddy 写入子代理结果的旧监听。
  let start = null;
  if (opts.existingBatch) {
    const pend = await window.api.recheckBatchPoll().catch(() => null);
    if (!pend || !pend.ok || !(Number(pend.total) > 0)) {
      stat.aborted = (pend && pend.error) || '没有可接管的二评批次，请重新点主按钮';
      return stat;
    }
    start = { ok: true, count: Number(pend.total), skipped: 0, createdAt: pend.createdAt };
    stat.total = Number(pend.total);
  } else {
    start = await window.api.recheckBatchStart({
      nos: list, cases: buildTeacherCaseNotes(), rubric: cfg.rubric || '',
      seedNo: opts.seedNo || '', includeZero: !!opts.includeZero, second: !!opts.second
    });
  }
  if (!start || !start.ok) {
    stat.aborted = (start && start.error) || '复核批次没建起来';
    stat.sec = Math.round((Date.now() - t0) / 1000);
    return stat;
  }
  stat.skipped = Number(start.skipped) || 0;
  if (!start.count) { stat.sec = Math.round((Date.now() - t0) / 1000); await refreshStats(true); return stat; }
  const batchInfo = await window.api.recheckAiBatch();
  if (!batchInfo || !batchInfo.ok || !(batchInfo.lanes || []).length) {
    stat.aborted = '读不到复核批次（内置 AI 复核失败）';
    stat.sec = Math.round((Date.now() - t0) / 1000);
    return stat;
  }
  const ai = getAiParams();
  if (!ai.endpoint || !ai.apiKey || !ai.model) {
    stat.aborted = 'API 未配置（端点/密钥/模型名），无法内置复核';
    stat.sec = Math.round((Date.now() - t0) / 1000);
    return stat;
  }
  const applied = new Set();      // 内置 AI 已判的卷号
  const appliedDone = new Set();  // 已通过 sessionRecheckApply 落库的卷号（防重复应用）
  for (const lane of batchInfo.lanes) {
    if (recheckStop) { stat.aborted = '老师停止了'; break; }
    const items = lane.items || [];
    const rows = [];
    const third = [];
    for (const it of items) {
      if (recheckStop) { stat.aborted = '老师停止了'; break; }
      try {
        // 图片：batch 里是相对文件名（img-001.jpg），和 batch.json 同目录；拼成 data URL。
        let img = '';
        if (it.image) {
          try { img = await window.api.recheckAiImage({ lane: lane.lane, image: it.image }); } catch (e) {}
        }
        // fixedScore = 老师定死的分（只重画红框、不改分）：不调 AI 判分，原分回写。
        if (it.fixedScore != null) {
          rows.push({ no: it.no, decidable: true, score: Number(it.fixedScore), why: '老师已定分，按原分重画红框', point: it.pointTag || null });
          applied.add(it.no);
          continue;
        }
        const caseText = (lane.cases || []).map(c => String(c && (c.text || c.why || '') || '')).filter(Boolean).join('\n').slice(0, 4000);
        const firstRoundPrompt = [
          '你是复核子代理，按老师的批改意见和判例复核这一份卷。',
          '评分标准：' + String(lane.rubric || '').slice(0, 6000),
          '老师判例与意见：' + (caseText || '（无）'),
          '本题满分：' + (lane.maxScore != null ? lane.maxScore : (cfg.maxScore || '')),
          '这份卷：AI 原判 ' + (it.aiScore != null ? it.aiScore : '无') + ' 分、当前 ' + (it.score != null ? it.score : '无') + ' 分；原判理由：' + (it.reason || '无'),
          '原判逐得分点（id/max/got）：' + JSON.stringify((Array.isArray(it.points) ? it.points : []).map(p => ({ id: String(p.id || ''), max: Number(p.max), got: Number(p.got) }))),
          '老师这条意见：' + (it.opinion || '无'),
          it.pointTag ? ('只复核这个得分点：' + String(it.pointTag.name || it.pointTag.label || it.pointTag.k) + '，原来 ' + (it.pointTag.got != null ? it.pointTag.got : '?') + ' 分') : '请从老师意见里识别针对哪个得分点',
          '逐条判断原判对不对：对就保持原分；不对只改老师指出那一个得分点的 got，整卷 score 必须等于全部点 got 合计；看不清就判不了。不得把单点分当整卷总分。',
          '严格只输出 JSON（不要 markdown、不要解释）：{"decidable":true|false,"score":数字或null,"why":"40字内","point":{"id":"得分点id","name":"名称","max":满分,"got":得分,"why":"理由"},"annotations":[]}',
          '改分必须给出 point（id 必须唯一命中原判逐得分点中的一项，max 必须等于原点满分，只改 got）；看不见请返回 decidable:false。判不了输出 {"decidable":false,"score":null,"why":"卡在哪","doubt":"理由"}；score 必须是 ' + (lane.scoreStep || cfg.scoreStep || 0.5) + ' 的整数倍且不超过满分。'
        ];
        const secondRoundPrompt = [
          '你是二评子代理。请重新看原卷和评分标准，对整张卷的每一个得分点独立投票；一评结果只是一票，不是标准答案。',
          '评分标准：' + String(lane.rubric || '').slice(0, 6000),
          '老师判例与意见：' + (caseText || '（无）'),
          '本题满分：' + (lane.maxScore != null ? lane.maxScore : (cfg.maxScore || '')),
          '一评逐点票（id/max/got，只供写完后比较）：' + JSON.stringify((Array.isArray(it.points) ? it.points : []).map(p => ({ id: String(p.id || ''), max: Number(p.max), got: Number(p.got) }))),
          '逐点独立判断：每点有 got，why 只简述学生该点实际写了什么/漏了什么（例如“答出物质循环受阻”“只写保护生态，未说明对栖息地的影响”），不要写开头“得分点一”，不要自写得几分/不得分，由软件按 got 统一生成“得分点一：……，得几分/不得分”。got>0 的描述不得说未答，got=0 的描述不得写答出给分依据。禁止先定总分再反推点分，禁止沿用一评分数凑答案。',
          '返回每个得分点（id/max/顺序同一评 points 完全一致），score 必须等于你所有点 got 之和，并通过步长/范围/满点和校验；任何一点缺依据就 decidable=false。',
          '严格只输出 JSON：{"decidable":true|false,"score":各点got合计,"points":[{"id":"得分点1","max":2,"got":1,"why":"学生该点实际答案简述"}],"why":"40字内","doubt":"","annotations":[]}。判不了 {"decidable":false,"score":null,"points":null,"why":"卡点","doubt":"卡点"}；score 步长 ' + (lane.scoreStep || cfg.scoreStep || 0.5) + '，不超过满分。'
        ];
        const prompt = (lane.second ? secondRoundPrompt : firstRoundPrompt).join('\n');
        const ans = await window.api.aiScore({ images: img ? [img] : [], prompt, ai });
        if (!ans || !ans.ok) { stat.failed++; stat.lastError = String((ans && ans.error) || 'AI 请求失败'); continue; }
        const raw = String(ans.answer || '').trim();
        let p2 = null;
        try {
          const m = raw.match(/\{[\s\S]*\}/);
          p2 = JSON.parse(m ? m[0] : raw);
        } catch (e) {}
        if (!p2) { stat.failed++; stat.lastError = 'AI 返回不是 JSON'; continue; }
        const undec = p2.decidable === false || p2.score == null;
        const votePoints = Array.isArray(p2.points) ? p2.points.slice(0, 30).map(p => ({
          id: String(p && p.id || ''), max: Number(p && p.max), got: Number(p && p.got), why: String(p && p.why || '').slice(0, 1000)
        })) : null;
        const row = {
          no: it.no,
          decidable: !undec,
          score: undec ? null : Number(p2.score),
          why: String(p2.why || '').slice(0, 300),
          doubt: undec ? String(p2.doubt || p2.why || 'AI 判不了') : '',
          points: votePoints,
          point: p2.point && typeof p2.point === 'object' ? p2.point : (it.pointTag || null),
          annotations: Array.isArray(p2.annotations) ? p2.annotations : []
        };
        rows.push(row);
        applied.add(it.no);
        // 二评只要有逐点分歧/无效/判不了就再取第三张完整逐点票，由主进程逐点取多数。
        const voteDiffers = !votePoints || votePoints.length !== (Array.isArray(it.points) ? it.points.length : -1)
          || votePoints.some((p, i) => {
            const b = it.points && it.points[i];
            return !b || p.id !== String(b.id || '') || Math.abs(p.got - Number(b.got)) > 1e-7;
          });
        if (lane.second && (undec || voteDiffers || Number(row.score) !== Number(it.score))) {
          try {
            const thirdPrompt = lane.second
              ? prompt + '\n\n【第三评·完整逐点独立票】一评与二评存在逐点分歧或二评无效。请重新看原卷和评分标准，对全部得分点独立给 got 与学生答案简述 why，并输出完整 points。why 不要写“得分点一”、不要自写得几分/不得分，软件按 got 统一拼成“得分点一：……，得几分/不得分”。每点三票中至少2票相同才采纳该点；不要三个总分取多数。严格只输出 JSON：{"decidable":true|false,"score":各点got合计,"points":[{"id":"得分点1","max":2,"got":1,"why":"学生该点实际答案简述"}],"why":"20字内","doubt":""}。判不了 points=null,score=null,decidable=false。'
              : prompt + '\n\n【第三阶段·独立再评】上面已有两方意见（原判 ' + (it.score != null ? it.score : '无') + '、复核 ' + (row.score != null ? row.score : '判不了') + '）。请完全独立再看一次原卷，只输出 {"decidable":true|false,"score":数字或null,"why":"20字内"}，不要参考那一方。';
            const a3 = await window.api.aiScore({
              images: img ? [img] : [],
              prompt: thirdPrompt,
              ai
            });
            if (a3 && a3.ok) {
              const m3 = String(a3.answer || '').match(/\{[\s\S]*\}/);
              const p3 = m3 ? JSON.parse(m3[0]) : null;
              if (p3) third.push({
                no: it.no, score: p3.score == null ? null : Number(p3.score), decidable: p3.decidable !== false,
                why: String(p3.why || '').slice(0, 200), doubt: String(p3.doubt || '').slice(0, 300),
                points: Array.isArray(p3.points) ? p3.points.slice(0, 30).map(p => ({
                  id: String(p && p.id || ''), max: Number(p && p.max), got: Number(p && p.got), why: String(p && p.why || '').slice(0, 1000)
                })) : null
              });
            }
          } catch (e) {}
        }
      } catch (e) {
        stat.failed++; stat.lastError = (e && e.message) || String(e);
      }
      if (opts.onTick) opts.onTick(applied.size, start.count, it.no);
    }
    const wr = await window.api.recheckAiResult({ lane: lane.lane, items: rows, third });
    if (!wr || !wr.ok) { stat.aborted = '写复核结果失败（内置 AI）'; break; }
    // 等现有 poll+apply 链把这一路结果落库（createdAt 已匹配，poll 会认）——
    // 复用 recheckRecords WB 分支同一套 apply 逻辑，不重写判定/三评。
    for (let wait = 0; wait < 20; wait++) {
      await sleep(500);
      const pr = await window.api.recheckBatchPoll();
      if (!pr || !pr.ok || !pr.items || !pr.items.length) continue;
      let got = 0;
      const batchAt = String(pr.createdAt || '');
      for (const it of pr.items) {
        if (!it.no || appliedDone.has(it.no)) continue;
        const out = it.decidable === false
          ? { state: 'undecided', doubt: it.doubt || it.why || 'AI 判断不了', why: it.why }
          : (it.score == null
            ? { state: 'undecided', doubt: 'AI 说能判但没给分', why: it.why }
            : { state: 'changed', score: Number(it.score), why: it.why, doubt: '' });
        const wr = await window.api.sessionRecheckApply({ no: it.no, ...out, point: it.point || null, points: Array.isArray(it.points) ? it.points : null, annotations: it.annotations || null, boxOnly: it.fixedScore != null, second: !!it.second, force: !!opts.force || !!it.second, batchAt });
        if (!wr || !wr.ok) { if (!(wr && wr.skipped)) stat.failed++; continue; }
        appliedDone.add(it.no);
        const st = wr.state || out.state;
        if (st === 'same') stat.same++;
        else if (st === 'teacher') stat.teacher++;
        else if (st === 'changed') stat.changed++;
        else stat.undecided++;
        if (opts.onTick) opts.onTick(appliedDone.size, start.count, it.no);
        got++;
      }
      if (appliedDone.size >= Math.min(start.count, applied.size)) break;
      if (!got && wait >= 8) break;   // 4 秒没新结果，别死等
    }
    await refreshStats();
  }
  stat.sec = Math.round((Date.now() - t0) / 1000);
  await refreshStats(true);
  if (!stat.aborted) {
    try { await window.api.gradeResumeMark(); } catch (e) {}
    if (opts.second) {
      if (!start || appliedDone.size < Number(start.count || 0)) {
        stat.aborted = `独立 AI 二评只处理了 ${appliedDone.size}/${Number((start && start.count) || 0)} 份，结果还不完整；请检查接口/密钥后重新点主按钮`;
        return stat;
      }
      // 与 WorkBuddy 分支的收工口径一致：三评/待定卷留在后端待办里，全部维持原判则正常收工。
      try { await window.api.sessionFinish({}); window.__secondComplete = true; } catch (e) {}
      await refreshSession();
      await refreshStats(true);
    }
    // 内置 AI 模式不 wakeWb——wakeGradeAgentIfNeeded 本身有 aiMode!==wbproxy 护卫。
  }
  return stat;
}

async function recheckRecords(nos, opts = {}) {
  // F139：API 模式（自带密钥/DeepSeek）全程不依赖 WB——复核也走内置 AI。
  if (cfg && cfg.aiMode && cfg.aiMode !== 'wbproxy') return recheckRecordsViaAi(nos, opts);
  const list = (nos || []).filter(Boolean);
  // skipped = 该得分点本来就 0 分、复核必然同判，不占队列的那批（§12③）
  const stat = { total: list.length, same: 0, changed: 0, undecided: 0, teacher: 0, failed: 0, skipped: 0, lastError: '', aborted: '' };
  const t0 = Date.now();
  if (!list.length) return stat;
  const start = await window.api.recheckBatchStart({
    nos: list,
    cases: buildTeacherCaseNotes(),
    rubric: cfg.rubric || '',
    // 种子卷号：主进程靠它认出这句意见说的是哪个得分点，才敢把「该点已 0 分」的卷筛掉
    seedNo: opts.seedNo || '',
    includeZero: !!opts.includeZero,
    second: !!opts.second   // 完成全部阅卷后的二评：changed/undecided 要转三评，不能直接改分
  });
  // 建批次失败（多半是上一批还在跑）：绝不能去 cancel，那会把正在跑的那一批删掉
  if (!start || !start.ok) {
    stat.aborted = (start && start.error) || '复核批次没建起来';
    stat.busy = !!(start && start.busy);
    stat.busyIdle = !!(start && start.batchIdle);
    stat.sec = Math.round((Date.now() - t0) / 1000);   // 别显示「undefined 秒」
    return stat;
  }
  stat.skipped = Number(start.skipped) || 0;
  const batchTotal = Number(start.count) || 0;
  // 与兜底监听 applyOneRecheckItem 对齐：同一批次按 batchAt 去重，二评结果允许强制落库。
  const batchAt = String(start.createdAt || '');
  if (!batchTotal) {
    stat.sec = Math.round((Date.now() - t0) / 1000);
    await refreshStats(true);
    return stat;
  }

  // 点启动这一刻就把复核指令放进剪贴板并拉起 WorkBuddy：
  // 子代理没在跑的话，老师本来也得等 30 秒超时才看到提示，等于白等。
  // 复制不依赖批次文件，先复制，再等着轮询结果。
  // 多路也只需要**一条**指令：会话内并行派生 N 个复核子代理，老师不用一路一路粘、更不用开一堆对话。
  const laneList = Array.isArray(start.lanes) ? start.lanes : [];
  const multiLane = laneList.length > 1;
  let woke = { copied: false, launched: false };
  try {
    const w = await window.api.recheckInstruction();
    if (w && w.copied) {
      woke = { copied: true, launched: !!w.launched };
      setSimRecheckTip(multiLane
        ? `复核拆成 ${laneList.length} 路，指令已复制：粘到**当前这个会话**里就行，它会一条消息并行起 ${laneList.length} 个复核子代理，不用开新对话`
        : (w.launched
          ? '复核指令已复制，WorkBuddy 已打开：粘到当前会话发送，子代理会接着判这 ' + batchTotal + ' 份'
          : '复核指令已在剪贴板：打开 WorkBuddy 粘到当前会话发送，子代理会接着判这 ' + batchTotal + ' 份'));
    }
  } catch (e) {}
  // 老师 2026-12-02 12:46：复核不需要弹这个面板——只需要一条总控指令粘到当前会话，
  // 它会一条消息并行起全部复核子代理；逐路面板全是"待判 14/14"、没用还打断老师。
  // 老师要看可从入口手动打开，这里不再自动跳。
  if (multiLane) {
    renderRecheckLanes(laneList, null);   // 只更新数据，不弹窗
  }

  const applied = new Set();
  let idle = 0;
  let lastSeen = 0;
  // 子代理还没开工时等多久才收工。指令在开跑那一刻就复制好了，接下来是老师去 WorkBuddy 粘贴、
  // 子代理读 batch.json 的时间——30 秒根本不够。收早了的结果是：老师粘完、子代理判完了，
  // 软件已经不在收结果了，只好再点一次（老师原话「我点了才去复制的，怎么还要点吗」）。
  // 所以复制成功的批次给足 10 分钟，没复制成功（比如剪贴板被别的程序占了）才按 30 秒算。
  let idleNoStart = Math.ceil((woke.copied ? 10 * 60 * 1000 : 30000) / 3000);
  // 多路时不能按单路的 90 秒算「停在中途」：四路并行，某一路判到一半歇一下很正常
  const idleLimit = Math.ceil((multiLane ? 180000 : 90000) / 3000);
  while (true) {
    if (recheckStop) { stat.aborted = '老师停止了'; break; }
    await sleep(3000);
    const r = await window.api.recheckBatchPoll();
    if (!r || !r.ok) { stat.aborted = (r && r.error) || '读复核结果失败'; break; }
    // result.json 是上一批留下的（createdAt 对不上）：一条都不能应用，否则会把旧结论重放成新分
    if (r.stale) {
      stat.aborted = 'result.json 是上一批的旧结果（和本批次对不上），已整批忽略；让复核子代理重新读 batch.json 再判';
      break;
    }
    const items = r.items || [];
    if (items.length > lastSeen) idle = 0; else idle++;
    lastSeen = Math.max(lastSeen, items.length);
    // 多路面板：每一路判到哪儿了（别让老师对着静止的「待判 9/9」猜）
    if (multiLane && Array.isArray(r.lanes) && r.lanes.length) {
      const dm = {};
      r.lanes.forEach(L => { dm[L.lane] = Number(L.done) || 0; });
      renderRecheckLanes(r.lanes, dm);
    }
    for (const it of items) {
      const applyKey = recheckApplyKey(batchAt, it.no);
      if (!it.no || applied.has(applyKey)) continue;
      applied.add(applyKey);
      const out = it.decidable === false
        ? { state: 'undecided', doubt: it.doubt || it.why || 'AI 判断不了', why: it.why }
        : (it.score == null
          ? { state: 'undecided', doubt: 'AI 说能判但没给分', why: it.why }
          : { state: 'changed', score: Number(it.score), why: it.why, doubt: '' });
      // point：复核子代理顺手回填的得分点状态，补历史卷的空缺
      const wr = await window.api.sessionRecheckApply({ no: it.no, ...out, point: it.point || null, points: Array.isArray(it.points) ? it.points : null, annotations: it.annotations || null, boxOnly: it.fixedScore != null, second: !!it.second, force: !!(it.second || opts.force), batchAt });
      if (!wr || !wr.ok) {
        // skipped = 这份已经判过了（旧结论重放或子代理重复给结果），不算失败，直接跳过
        if (!(wr && wr.skipped)) stat.failed++;
        continue;
      }
      const st = wr.state || out.state;
      if (st === 'same') stat.same++;
      else if (st === 'teacher') stat.teacher++;
      else if (st === 'changed') stat.changed++;
      else stat.undecided++;
      if (opts.onTick) opts.onTick(applied.size, batchTotal, it.no);
      // 判一份就地减一个数（1 秒节流），列表不重建；每 20 份做一次全量对齐防漂移
      await refreshStats();
      if (applied.size % 20 === 0) await refreshSession();
    }
    if (applied.size >= batchTotal) break;
    if (!r.seen) {
      // 提示别一直是同一句：老师要知道"现在只差你去粘一下"，而不是软件在转圈
      if (idle === Math.ceil(20000 / 3000)) {
        setSimRecheckTip(woke.copied
          ? '批次已备好，指令在剪贴板：粘到当前这个会话里发送就行（不用新建对话），子代理读完会自动开判'
          : '批次已备好，正在等复核子代理开工；点「复制复核指令」把指令交给它');
      }
      if (idle >= idleNoStart) { stat.aborted = '复核子代理还没开工（result.json 一直没出现）'; break; }
    }
    if (r.seen && idle >= idleLimit) { stat.aborted = '复核子代理停在中途（90 秒没有新结果）'; break; }
  }
  stat.sec = Math.round((Date.now() - t0) / 1000);
  await refreshStats(true);   // 收工对齐一次，数字必须和后台一致
  if (!stat.aborted && applied.size >= batchTotal) {
    // 正常判完才交接：写一个只含时间戳的标记，让仍在复核轮询里的批改会话回到 task.json；
    // 同时把批改指令重新复制到剪贴板，旧会话真死了也能靠粘贴救回来。
    try { await window.api.gradeResumeMark(); } catch (e) {}
    await wakeGradeAgentIfNeeded();
  }
  // 只有老师主动「停止」才作废这一批：子代理没开工、结果读不出来这些都要留着，
  // 因为指令已经复制过去了，子代理一粘贴就得靠 batch.json 干活（删了它等于把活撤了）。
  if (stat.aborted && /老师停止/.test(stat.aborted)) { try { await window.api.recheckBatchCancel(); } catch (e) {} }
  stat.woke = woke;
  return stat;
}

function recheckStatText(s) {
  return `复核 ${s.total} 份（${s.sec} 秒）：原判正确 ${s.same}、按判例改分 ${s.changed}、判不了 ${s.undecided}`
    + (s.skipped ? `、该点本来就 0 分不送复核 ${s.skipped}` : '')
    + (s.teacher ? `、老师已定分 ${s.teacher}（AI 不覆盖）` : '')
    + (s.failed ? `、写回失败 ${s.failed}` : '')
    + (s.aborted ? `｜已中断：${s.aborted}` : '')
    + (s.lastError ? `｜${String(s.lastError).slice(0, 60)}` : '');
}

// 同类卷页面上的「AI 先复核」
async function runAiRecheck() {
  if (recheckRunning) { toast('复核正在跑，等这批完', true); return; }
  if (running) { toast('批改正在跑，先停止批改再复核', true); return; }
  const items = (similarData && similarData.items) || [];
  // 该得分点本来就 0 分的默认不送（复核必然「原判对」）；老师勾了「也送去复核」才带上
  const includeZero = !!($('simIncludeZero') && $('simIncludeZero').checked);
  const targets = items
    .filter(it => it.needsRecheck && !it.recheckState)
    // 要按老师定的分重画红框的，就算该点本来就 0 分也得送：不画就还是挂着旧框
    .filter(it => includeZero || it.pointState !== 'zero' || it.boxesNeedRedraw)
    .map(it => it.no);
  if (!targets.length) {
    const zero = items.filter(it => it.needsRecheck && !it.recheckState && it.pointState === 'zero').length;
    toast(zero ? `剩下 ${zero} 份这个得分点本来就 0 分，复核必然同判，不用送；要送就勾「也送去复核」` : '这一批没有等着复核的卷', true);
    return;
  }
  const seedNo = (similarData.seed && similarData.seed.no) || '';
  recheckRunning = true;
  recheckStop = false;
  setSimRecheckTip('已把这一批放到本地目录，等复核子代理开工；它没反应就点左边「复制复核指令」把它起起来');
  let stat = null;
  try {
    stat = await recheckRecords(targets, {
      seedNo,
      includeZero,
      onTick: (i, n, no) => setSimRecheckTip(`复核子代理已判 ${i}/${n} · ${simShortNo(no)}`)
    });
    await refreshSession();
    if (seedNo) { try { await openSimilar(seedNo); } catch (e) {} }
  } catch (e) {
    stat = { total: targets.length, same: 0, changed: 0, undecided: 0, teacher: 0, failed: 0, sec: 0, lastError: String((e && e.message) || e), aborted: '复核流程出错' };
  } finally {
    recheckRunning = false;
    // 收工后必须把按钮/统计刷回来，否则按钮会一直卡在「正在复核…」
    renderSimRecheck((similarData && similarData.items) || []);
    if (typeof updateStartButton === 'function') updateStartButton();
  }
  if (stat) {
    setSimRecheckTip(recheckStatText(stat));
    if (stat.aborted) {
      // 上一批卡住时给个出口：作废它再重开，不用干等 10 分钟
      if (stat.busy && $('simBatchAbandon')) {
        $('simBatchAbandon').hidden = false;
        $('simBatchAbandon').onclick = () => abandonStuckBatch('ai');
      }
      toast('复核没跑完：' + stat.aborted, true);
    } else if ($('simBatchAbandon')) {
      $('simBatchAbandon').hidden = true;
    }
  }
}

// 老师把 AI 的复核分改回去了 = 判例变了一个版本。按旧判例判出来的那批（AI 改过分、
// 还没同步回网站）必须按新口径重判一遍，否则同一套错口径会一路套到同步。
// 只动「还没写进网站」的：已经写进网站的再翻一遍等于再改一次分，得老师亲手决定。
async function runRelearnRecheck() {
  if (recheckRunning) { toast('复核正在跑，等这批完再重判', true); return; }
  if (running) { toast('批改正在跑，先停止批改再重判', true); return; }
  const stale = ((currentSession && currentSession.records) || [])
    .filter(r => r.recheckStale && r.recheckState === 'changed' && r.siteSyncPending);
  if (!stale.length) { toast('没有要按新判例重判的卷', true); return; }
  const nos = stale.map(r => String(r.no));
  const seedNo = (similarData && similarData.seed && similarData.seed.no)
    || String((stale[0] && stale[0].recheckStaleBy) || '');
  recheckRunning = true;
  recheckStop = false;
  if ($('simBatchAbandon')) $('simBatchAbandon').hidden = true;
  updateStartButton();
  setSimRecheckTip(`判例已更新：按新判例重判 ${nos.length} 份，判完再看要不要同步`);
  let stat = null;
  try {
    stat = await recheckRecords(nos, {
      seedNo,
      force: true,          // 这些卷本来已有结论，是要覆盖重判，不是重复应用
      includeZero: true,    // 已经在队列里的，不能因为「该点 0 分」被悄悄跳过留在旧结论上
      onTick: (i, n, no) => setSimRecheckTip(`按新判例重判 ${i}/${n} · ${simShortNo(no)}`)
    });
    await refreshSession();
    if (seedNo) { try { await openSimilar(seedNo); } catch (e) {} }
  } catch (e) {
    stat = { total: nos.length, same: 0, changed: 0, undecided: 0, teacher: 0, failed: 0, sec: 0, lastError: String((e && e.message) || e), aborted: '重判出错' };
  } finally {
    recheckRunning = false;
    renderSimRecheck((similarData && similarData.items) || []);
    if (typeof updateStartButton === 'function') updateStartButton();
  }
  if (stat) {
    setSimRecheckTip(recheckStatText(stat) + '（按新判例重判）');
    if (stat.aborted) {
      // 上一批卡住（子代理没接上）：给一个「作废这批、重新开始」的出口，别让老师干等 10 分钟
      if (stat.busy && $('simBatchAbandon')) {
        $('simBatchAbandon').hidden = false;
        $('simBatchAbandon').onclick = () => abandonStuckBatch('relearn');
      }
      // 子代理没开工是重判最常见的一种「卡住」：顺手把复核指令复制好，老师粘一下就行
      let extra = '';
      if (/还没开工/.test(stat.aborted)) {
        // 开跑那一刻已经复制过一遍：这里只补提示，别再把 WorkBuddy 拉起来一次
        if (stat.woke && stat.woke.copied) {
          extra = '；复核指令已在剪贴板，粘到当前这个会话里发送即可（不用新建对话）';
        } else {
          try {
            const w = await window.api.recheckInstruction();
            if (w && w.copied) extra = w.launched ? '；已把复核指令复制好并打开 WorkBuddy，粘到当前会话发送即可' : '；已复制复核指令，请粘到当前这个会话里发送';
          } catch (e) {}
        }
      }
      toast(`重判没跑完（${stat.aborted}）${extra}。重判完再点主按钮，会接着往下走`, true);
    } else if ($('simBatchAbandon')) {
      $('simBatchAbandon').hidden = true;
    }
  }
}

// 上一批复核卡住时的出口：作废那一批（连它的原卷图一起删），然后按同样的意图重开一批
let abandonArmed = 0;
async function abandonStuckBatch(kind) {
  const now = Date.now();
  if (now - abandonArmed > 6000) {     // 第一次点只提示，6 秒内再点一次才真作废
    abandonArmed = now;
    toast('作废会把上一批（还没出结果的）整体删掉，确认请再点一次', true);
    setTimeout(() => { if (Date.now() - abandonArmed >= 5900) abandonArmed = 0; }, 6200);
    return;
  }
  abandonArmed = 0;
  try { await window.api.recheckBatchCancel(); } catch (e) {}
  if ($('simBatchAbandon')) $('simBatchAbandon').hidden = true;
  setSimRecheckTip('上一批已作废，正在重新开一批…');
  if (kind === 'relearn') await runRelearnRecheck();
  else await runAiRecheck();
}

// 抽检之后先复核：开新卷之前把上一轮的意见都让复核子代理判一遍。
// 返回 true 才允许继续阅新卷（判不了的那些算老师的事，不拦着）。
async function recheckBeforeGrading(todoCount, opts = {}) {
  // 防重入：startGrading 和 runGradingLoop 都会走到这里，不拦住就会连着建好几个批次，
  // 每建一次都把同一批结论重放一遍（2026-11-29 00:20 的乱子就是这么来的）
  if (recheckRunning) {
    toast('复核正在跑，等这一批判完再看', true);
    return false;
  }
  // 已经有批次在判（哪怕子代理还没写出第一条结果）：接上收结果就行，别再建一批
  try {
    const pend = await window.api.recheckBatchPoll();
    const age = pend && pend.createdAt ? Date.now() - Number(pend.createdAt) : Infinity;
    // 一分钟都没出结果、又过了 10 分钟：当作僵尸批次，别再傻等（和主进程 recheckBatchBusy 同一口径）
    if (pend && pend.ok && Number(pend.total) > 0 && (pend.items || []).length < Number(pend.total) && age < 10 * 60 * 1000) {
      watchRecheckResults(`这批 ${pend.total} 份还在判（已出 ${(pend.items || []).length} 条），接着等就行`);
      return true;
    }
  } catch (e) {}
  const all = (currentSession && currentSession.records) || [];
  // 判例被老师改过之后，按旧判例判出来的那批也要先重判：不能让旧口径的结论留在队列里，
  // 更不能让它们跟着下一批一起被同步到网站。
  const staleNos = all
    .filter(r => r.recheckStale && r.recheckState === 'changed' && r.siteSyncPending && (r.image || r.imageFile))
    .map(r => String(r.no));
  const nos = [...new Set([
    ...staleNos,
    ...all.filter(r => r.needsRecheck && !r.recheckState && (r.image || r.imageFile)).map(r => r.no)
  ])];
  if (!nos.length) return true;
  toast(staleNos.length
    ? `判例已更新：先按新判例重判 ${staleNos.length} 份旧结论，判完再阅新卷`
    : `抽检后先复核：${nos.length} 份同类卷交给复核子代理，判完再阅新卷`);
  recheckRunning = true;
  recheckStop = false;
  updateStartButton();   // 立刻变「正在复核…」，不让老师以为没点上
  try {
    const stat = await recheckRecords(nos, {
      force: staleNos.length > 0,   // 旧结论要覆盖重判，不是重复应用
      includeZero: staleNos.length > 0,
      seedNo: opts.seedNo || '',
      second: !!opts.second,
      onTick: (i, n, no) => {
        const t = `复核 ${i}/${n} · ${simShortNo(no)}`;
        if ($('progressTxt')) $('progressTxt').textContent = t;
        setSimRecheckTip(t);
      }
    });
    await refreshSession();
    toast(recheckStatText(stat));
    if (stat.aborted) {
      // 子代理没开工是复核最常见的一种「卡住」：顺手把复核指令复制好并叫出 WorkBuddy，
      // 老师只要粘一下发送，不用自己去同类卷页面找按钮
      let extra = '';
      if (/还没开工/.test(stat.aborted)) {
        // 开跑那一刻已经复制过一遍：这里只补提示，别再把 WorkBuddy 拉起来一次
        if (stat.woke && stat.woke.copied) {
          extra = '；复核指令已在剪贴板，粘到当前这个会话里发送即可（不用新建对话）';
        } else {
          try {
            const w = await window.api.recheckInstruction();
            if (w && w.copied) extra = w.launched ? '；已把复核指令复制好并打开 WorkBuddy，粘到当前会话发送即可' : '；已复制复核指令，请粘到当前这个会话里发送';
          } catch (e) {}
        }
      }
      toast(`复核没做完（${stat.aborted}）${extra}。复核好了再点主按钮，会接着往下走`, true);
      return false;
    }
    if (Number(currentView && currentView.recheckTodo) > 0) {
      toast(`还有 ${currentView.recheckTodo} 份没复核完，先不阅新卷`, true);
      return false;
    }
    return true;
  } finally {
    recheckRunning = false;
    updateStartButton();
  }
}

function setSimRecheckTip(text) {
  if ($('simRecheckTip')) { $('simRecheckTip').textContent = text || ''; $('simRecheckTip').hidden = !text; }
}

// 候选行右上角的小标签：优先显示 AI 复核结论，其次才是「同意见 / 待回评」
function recheckTag(it) {
  // 判例改过之后，按旧判例判出来的结论必须先重判，别让老师拿旧结论去同步
  if (it.recheckStale) return '<span class="sim-row-tag doubt" title="这条结论是按旧判例判的，判例已被老师改过，要按新判例重判">待重判</span>';
  // 老师定的分和 AI 不一样：分数已经定了，红框要等 AI 按这个分重新看过
  if (it.boxesNeedRedraw) return '<span class="sim-row-tag doubt" title="老师定的分和 AI 不一样，要等 AI 按这个分重画得分点红框">待重看</span>';
  const st = String(it.recheckState || '');
  if (st === 'undecided') return '<span class="sim-row-tag doubt">AI 判不了</span>';
  if (st === 'changed') return `<span class="sim-row-tag ai">AI 改 ${it.recheckScore == null ? '' : esc(it.recheckScore)}</span>`;
  if (st === 'same') return '<span class="sim-row-tag ok">原判对</span>';
  if (st === 'teacher') return '<span class="sim-row-tag ok">老师定分</span>';
  if (it.sameOpinion) return '<span class="sim-row-tag same">同意见</span>';
  if (it.score != null && it.aiScore != null && Number(it.score) !== Number(it.aiScore)) return '<span class="sim-row-tag">已改</span>';
  if (it.pendingReview) return '<span class="sim-row-tag">待回评</span>';
  // 该得分点状态：这一列让老师一眼看出「这份那个点到底有没有分」
  if (it.pointState === 'zero') return '<span class="sim-row-tag zero" title="这个得分点本来就 0 分，复核必然判原判对，不送复核">该点 0 分</span>';
  if (it.pointState === 'full') return '<span class="sim-row-tag ok">该点已有分</span>';
  if (it.pointState === 'partial') return '<span class="sim-row-tag">该点部分得分</span>';
  return '';
}

function renderSimRecheck(items) {
  const rc = (similarData && similarData.recheck) || { todo: 0, same: 0, changed: 0, undecided: 0, teacher: 0, syncPending: 0 };
  // 待重判的份数按整份会话算，不按当前同类卷这一批算：
  // 老师改一份分，受影响的往往不止这一类卷，按钮上写的数必须和真会重判的数一致。
  const staleN = ((currentSession && currentSession.records) || [])
    .filter(r => r.recheckStale && r.recheckState === 'changed' && r.siteSyncPending).length;
  if ($('simRecheckStat')) {
    const bits = [];
    if (rc.todo) bits.push(`待复核 ${rc.todo}`);
    if (rc.same) bits.push(`原判正确 ${rc.same}`);
    if (rc.changed) bits.push(`按判例改分 ${rc.changed}`);
    if (rc.undecided) bits.push(`判不了 ${rc.undecided}`);
    if (rc.teacher) bits.push(`老师已定分 ${rc.teacher}`);
    // 判例被老师改过之后，旧结论不能当数：这一条必须显眼，不然老师会拿旧判例的结果去同步
    if (staleN) bits.push(`判例已更新待重判 ${staleN}`);
    $('simRecheckStat').textContent = bits.length
      ? bits.join(' · ')
      : '这一批都已复核完，没有要老师看的';
  }
  if ($('simRelearn')) {
    $('simRelearn').hidden = !staleN || recheckRunning;
    $('simRelearn').textContent = `按新判例重判 ${staleN} 份`;
    $('simRelearn').title = '老师改过分、把 AI 的判法改回去了：这几份的结论是按旧判例判的，要按新口径重判一遍';
  }
  const btn = $('simAiRecheck');
  if (btn) {
    btn.disabled = recheckRunning || !rc.todo;
    btn.textContent = recheckRunning ? '正在复核…' : (rc.todo ? `AI 先复核 ${rc.todo} 份` : 'AI 已复核完');
  }
  if ($('simAiStop')) $('simAiStop').hidden = !recheckRunning;
  // 复核/同步正在跑的时候，这些按钮点下去会另起一批或改网站：直接禁用，不给误点
  const busyNow = recheckRunning || syncing;
  ['simAiRecheck', 'simRelearn', 'simSyncSite', 'simApply'].forEach(id => {
    const el = $(id);
    if (el) el.disabled = busyNow;
  });
  // 老师 2026-12-03 21:00：看改分/同步回评入口已删——同类卷改分有 judgmentNote 标注，
  // 老师直接在这页看标注判断对不对，不再跳独立的看改分列表或点同步。
  if ($('simViewChanged')) $('simViewChanged').hidden = true;
  if ($('simSyncSite')) $('simSyncSite').hidden = true;
  // 复核完给两个快捷筛选：只看 AI 判不了的 / 只看 AI 已定的
  const chips = $('simChips');
  if (chips) {
    // 先摘掉上一轮的复核筛选，避免重渲染时越叠越多
    chips.querySelectorAll('.sim-chip.rc').forEach(el => el.remove());
    if (rc.undecided || rc.same || rc.changed || rc.teacher) {
      const rcChip = (key, label, n) => `<button class="sim-chip rc${simRecheckFilter === key ? ' active' : ''}" data-rc="${key}">${label} <b>${n}</b></button>`;
      chips.insertAdjacentHTML('beforeend',
        rcChip('undecided', 'AI 判不了', rc.undecided)
        + rcChip('changed', 'AI 改过分', rc.changed)
        + rcChip('same', 'AI 原判对', rc.same)
        + rcChip('teacher', '老师定分', rc.teacher));
    }
  }
}

// 把改过分但还没回评到网站的卷逐份改回去（每份先改网站，成功才清标记，失败单独列出）。
// 不只同类卷页面用：核对完、判完后主按钮也走这里，老师不用自己记得回来点同步。
async function syncPendingToSite(list) {
  // 防重入：老师连点、或同时有两条路径触发，会让同一份被反复回评改分。
  // 一旦有一批在走，后面来的直接拒绝，等这一批收工。
  if (syncing) {
    toast('正在同步，等这一批走完再点，别重复按', true);
    return { ok: 0, failed: [], busy: true };
  }
  const recs = (currentSession && currentSession.records) || [];
  const pendingSet = new Set(recs.filter(r => r.siteSyncPending).map(r => String(r.no)));
  const nos = (list && list.length ? list.map(x => String((x && x.no) || x)) : [...pendingSet])
    .filter(no => pendingSet.has(no));
  // 判例被老师改过、结论还是旧判例下的产物：这种不能直接同步，先按新判例重判
  const staleSet = new Set(recs.filter(r => r.recheckStale).map(r => String(r.no)));
  const staleSkipped = nos.filter(no => staleSet.has(no));
  const toSync = nos.filter(no => !staleSet.has(no));
  if (!toSync.length) {
    toast(staleSkipped.length
      ? `这 ${staleSkipped.length} 份是按旧判例判的，先点「按新判例重判」，判完再同步`
      : '没有待同步的改分', true);
    return { ok: 0, failed: [], stale: staleSkipped.length };
  }
  if (staleSkipped.length) {
    toast(`先跳过 ${staleSkipped.length} 份按旧判例判的，同步完剩下 ${toSync.length} 份再重判它们`, true);
  }
  const btn = $('simSyncSite');
  if (btn) btn.disabled = true;
  syncing = true;
  updateStartButton();          // 主按钮立刻变「同步中…」并禁用，防止二次触发
  let ok = 0;
  const failed = [];
  try {
    for (const no of toSync) {
      const label = `同步回评 ${ok + failed.length + 1}/${toSync.length} · ${simShortNo(no)}`;
      setSimRecheckTip(label);
      if ($('progressTxt') && running === false) $('progressTxt').textContent = label;
      const rec = recs.find(r => String(r.no) === no);
      if (!rec || rec.score == null) { failed.push(`${no}（没有分数）`); continue; }
      let r;
      try { r = await siteReviewRescore(rec.no, rec.score, rec); }
      catch (e) { r = { ok: false, error: (e && e.message) || String(e) }; }
      if (!r || !r.ok) { failed.push(`${no}（${(r && r.error) || '网站没改成功'}）`); continue; }
      await window.api.sessionMarkSubmitted({ no: rec.no });
      ok++;
      await sleep(600);
    }
  } finally {
    if (btn) btn.disabled = false;
    syncing = false;
    updateStartButton();
    await refreshSession();
    await refreshStats(true);
    const seedNo = (similarData && similarData.seed && similarData.seed.no) || '';
    const sv = document.getElementById('view-similar');
    if (seedNo && sv && sv.classList.contains('active')) await openSimilar(seedNo);
    setSimRecheckTip(failed.length
      ? `同步完成 ${ok} 份，失败 ${failed.length} 份：${failed.slice(0, 3).join('；')}`
      : `已把 ${ok} 份改分同步回评到网站`);
  }
  if (failed.length) {
    toast(`同步 ${ok} 份成功，${failed.length} 份失败（多数是网站没打开或掉线）；主按钮会一直显示「同步 N 份」`, true);
  } else {
    toast(`已把 ${ok} 份改分同步回评到网站${staleSkipped.length ? `；另有 ${staleSkipped.length} 份按旧判例判的，要先「按新判例重判」` : ''}`);
  }
  return { ok, failed, stale: staleSkipped.length };
}

// 同类卷页面上的「同步回评」按钮：只同步这一批里改过分的
async function syncRecheckToSite() {
  const items = ((similarData && similarData.items) || []).filter(it => it.recheckState === 'changed' && it.siteSyncPending);
  if (!items.length) { toast('没有待同步的复核改分', true); return; }
  await syncPendingToSite(items.map(it => it.no));
}

async function stopAiRecheck() {
  if (!recheckRunning) return;
  recheckStop = true;
  toast('正在收尾当前这一份，随后停下');
}


function updateSimilarCount() {
  if ($('similarCount')) $('similarCount').textContent = `已选 ${similarSelected.size} 份`;
  if ($('simAll')) $('simAll').checked = !!simVisibleNos.length && simVisibleNos.every(no => similarSelected.has(no));
}

// 左栏：种子卷原图 + 评分标准；顶部一条「当前看的是哪一份」的信息条
function renderSimSeedView() {
  if (!similarData) return;
  const seed = similarData.seed || {};
  if ($('simSeedNo')) $('simSeedNo').textContent = seed.no || '—';
  if ($('simSeedText')) {
    const op = String(seed.opinion || '').trim();
    $('simSeedText').textContent = op ? '· 老师补充：' + (op.length > 46 ? op.slice(0, 46) + '…' : op) : '· 这份还没写补充意见';
  }
  renderSimPreview(seed.no || '');
  if ($('simRubricText')) renderReviewRubric('simRubricText', 'simRubricMeta');
}

// 左栏切到某一份：顶部信息条只放「卷号 / 分数 / 理由 / 老师补充」，候选列表保持干净
function renderSimPreview(no) {
  const recs = (currentSession && currentSession.records) || [];
  const rec = recs.find(r => String(r.no) === String(no)) || {};
  similarPreviewNo = String(no || '');
  if ($('simImg')) {
    $('simImg').src = rec.image || '';
    if (!rec.image) fillImageElement($('simImg'), rec);
  }
  if ($('simCurNo')) $('simCurNo').textContent = similarPreviewNo || '—';
  // 一眼能看到分数：大字放当前分（还没教师分时显示 AI 分），旁边补 AI 分
  const bigScore = rec.score != null ? rec.score : rec.aiScore;
  if ($('simCurBig')) $('simCurBig').textContent = bigScore == null ? '—' : `${bigScore} 分`;
  if ($('simCurScore')) {
    const bits = [];
    if (rec.aiScore != null) bits.push(`AI ${rec.aiScore} 分`);
    if (rec.score != null && rec.aiScore != null && Number(rec.score) !== Number(rec.aiScore)) bits.push(`老师改 ${rec.score} 分`);
    $('simCurScore').textContent = bits.join(' · ');
  }
  // 得分点红框：直接叠在原卷上，和核对页一致
  const boxes = Array.isArray(rec.annotations) ? rec.annotations : [];
  renderAnnotations(boxes, 'simAnnotationLayer');
  if ($('simCurBoxes')) {
    // 分数改过之后旧红框会作废：这里必须说清楚「为什么没有框」，
    // 否则老师会以为红框一直没跟着分变（2026-11-29 02:28 的疑问就是这个）。
    const clearedWhy = String(rec.annotationsClearedWhy || '');
    $('simCurBoxes').textContent = boxes.length
      ? `红框 ${boxes.length} 处`
      : (rec.boxesNeedRedraw ? '红框待重画' : (clearedWhy ? '红框已作废' : '无红框'));
    $('simCurBoxes').title = boxes.length
      ? '得分点红框已画在原卷上'
      : (rec.boxesNeedRedraw
        ? '这份的分数是老师定的、和 AI 不一样：要等 AI 按这个分重新看过再画红框'
        : (clearedWhy || '这份没有得分点红框（AI 当时没给出可定位的位置）'));
  }
  // 入选理由：为什么这份算同类
  if ($('simCurWhy')) {
    const item = ((similarData && similarData.items) || []).find(x => String(x.no) === String(no));
    if (item) {
      const pct = Math.round(Number(item.sim) * 100);
      const hit = (item.hits || []).join('、');
      if (item.sameOpinion) {
        $('simCurWhy').textContent = `入选理由：这份已经写下同一条意见${hit ? `（「${hit}」）` : ''}，是按这条意见回评的直接对象`;
      } else {
        $('simCurWhy').textContent = `入选理由：相似度 ${pct}%${hit ? `，与种子卷共享「${hit}」` : '，理由措辞与种子卷相近'}`;
      }
      $('simCurWhy').hidden = false;
    } else {
      $('simCurWhy').textContent = '种子卷（老师补充意见就来自这份）';
      $('simCurWhy').hidden = false;
    }
    // AI 复核结论贴在入选理由后面：判不了的要让老师一眼看到卡在哪
    const cur = ((similarData && similarData.items) || []).find(x => String(x.no) === String(no));
    if (cur && cur.recheckState === 'undecided') {
      $('simCurWhy').textContent += ` · AI 判不了：${cur.recheckDoubt || '理由不足'}`;
    } else if (cur && cur.recheckState === 'changed') {
      $('simCurWhy').textContent += ` · AI 按判例复核改为 ${cur.recheckScore} 分`;
      // 老师 2026-12-03 21:17：标注按哪条判例、改了哪个点、从几分改到几分——老师一眼看对不对
      const jn = cur.judgmentNote;
      if (jn) {
        const pt = jn.point && jn.point.id ? `（${jn.point.id} ${jn.point.got}/${jn.point.max}）` : '';
        $('simCurWhy').textContent += ` · 标注：${jn.by || '判例'} ${jn.from ?? '—'}→${jn.to ?? '—'} 分${pt}；${String(jn.why || '').slice(0, 40)}`;
      }
    } else if (cur && cur.recheckState === 'same') {
      $('simCurWhy').textContent += ' · AI 复核认为原判正确';
    }
  }
  if ($('simCurTag')) {
    const st = String(rec.recheckState || '');
    const cf = rec.recheckConflict;
    // 老师把 AI 的复核分改回去了：这里必须两个分都摆出来，
    // 否则老师看到的只是「老师定分」，看不出 AI 判错过、判例已经改了口径。
    const tag = rec.boxesNeedRedraw
      ? `老师定 ${rec.score} 分 · 待 AI 重看红框`
      : cf && cf.score != null
      ? `AI 判 ${cf.score} 分 → 老师定 ${rec.score} 分`
      : st === 'undecided' ? 'AI 判不了' : st === 'changed' ? `AI 复核改 ${rec.recheckScore} 分`
      : st === 'same' ? 'AI 复核：原判对'
      : (rec.needsRecheck ? '待复核' : (rec.pendingReview ? '待回评' : (rec.allReviewed || rec.reviewedAt ? '已核对' : '')));
    $('simCurTag').textContent = tag;
    $('simCurTag').hidden = !tag;
  }
  if ($('simCurReason')) $('simCurReason').textContent = rec.reason || '（没有 AI 判断理由）';
  if ($('simCurOpinion')) {
    const op = String(rec.teacherComment || rec.feedbackComment || '').trim();
    $('simCurOpinion').textContent = op ? '老师补充：' + op : '';
    $('simCurOpinion').hidden = !op;
  }
  Array.from(document.querySelectorAll('#simList .sim-row')).forEach(row => {
    row.classList.toggle('active', row.dataset.viewNo === String(no));
  });
  if ($('simImageInner')) $('simImageInner').scrollTop = 0;
  // 翻卷按钮：翻到头的那一边直接灰掉，老师不会点了没反应还以为卡住
  const nos = Array.isArray(simVisibleNos) ? simVisibleNos : [];
  const at = nos.indexOf(String(no));
  if ($('simPrev')) $('simPrev').disabled = at < 0 ? nos.length === 0 : at === 0;
  if ($('simNext')) $('simNext').disabled = at < 0 ? nos.length === 0 : at >= nos.length - 1;
}

// 逐份翻卷：只在「当前筛出来的这批」里前后走，不跨到别的结论里去。
// 翻到第 13 份以后列表默认只显示 12 条，先自动展开，否则高亮的行根本看不见。
function simStep(dir) {
  const nos = Array.isArray(simVisibleNos) ? simVisibleNos : [];
  if (!nos.length) { toast('当前没有可翻的卷', true); return; }
  let i = nos.indexOf(String(similarPreviewNo || ''));
  if (i < 0) i = dir > 0 ? -1 : nos.length;
  const j = Math.max(0, Math.min(nos.length - 1, i + dir));
  if (j === i) return;
  const needExpand = !simExpanded && j >= 12;
  if (needExpand) { simExpanded = true; renderSimilar(); }
  renderSimPreview(nos[j]);
  const row = Array.from(document.querySelectorAll('#simList .sim-row'))
    .find(r => r.dataset.viewNo === nos[j]);
  Array.from(document.querySelectorAll('#simList .sim-row'))
    .forEach(r => r.classList.toggle('active', r === row));
  if (row && row.scrollIntoView) row.scrollIntoView({ block: 'nearest' });
}

function renderSimilar() {
  if (!similarData) return;
  const seed = similarData.seed || {};
  const items = similarData.items || [];
  if ($('simCount')) $('simCount').textContent = String(similarData.total || items.length);

  // 分档：高 ≥45%，中 30~45%，低 <30%，点一下只看这一档
  const maxSim = items.length ? Number(items[0].sim) : 0;
  const counts = { high: 0, mid: 0, low: 0 };
  items.forEach(it => { counts[simBandOf(Number(it.sim), maxSim)]++; });
  if ($('simChips')) {
    const chip = (key, label, n) => `<button class="sim-chip${simBand === key ? ' active' : ''}" data-band="${key}">${label} <b>${n}</b></button>`;
    $('simChips').innerHTML = chip('all', '全部', items.length) + chip('high', '高', counts.high) + chip('mid', '中', counts.mid) + chip('low', '低', counts.low);
  }
  if ($('simCriteria')) $('simCriteria').textContent = similarData.criteria || '';

  // 该得分点的分布：老师先知道这一批有多杂，才不会把「本来就 0 分」的卷白送复核
  if ($('simPointStat')) {
    const rc0 = similarData.recheck || {};
    const d = similarData.doubt || {};
    const bits = [];
    if (d.resolved) {
      bits.push(`这句意见说的是 <b>${esc(d.text || d.ids.join('、'))}</b>`);
      if (rc0.pointFull) bits.push(`该点已有分 ${rc0.pointFull} 份`);
      if (rc0.pointZero) bits.push(`该点本来就 0 分 ${rc0.pointZero} 份<b class="sim-zero">（不送复核）</b>`);
      if (rc0.pointUnknown) bits.push(`未记录 ${rc0.pointUnknown} 份`);
    } else {
      bits.push('这批还没记录结构化得分点，分不清这个点有没有分 —— 所以一份都没筛，全部照旧送复核');
    }
    $('simPointStat').innerHTML = bits.join(' · ');
    $('simPointStat').hidden = false;
  }
  // 有「本来就 0 分」的卷才露出那个开关，没得选就不占地方
  if ($('simIncludeZeroWrap')) $('simIncludeZeroWrap').hidden = !(similarData.recheck && similarData.recheck.pointZero);

  // AI 复核：抽检的真正用途——AI 先按判例过一遍，判不了的才留给老师
  renderSimRecheck(items);

  // 问题类别收进折叠块，只有一类时不占地方
  const groups = similarData.groups || [];
  if ($('simGroupsWrap')) $('simGroupsWrap').hidden = !groups.length;
  if ($('simGroupSummary')) {
    $('simGroupSummary').textContent = groups.length
      ? `· ${groups.length} 类 · 共 ${groups.reduce((a, g) => a + g.count, 0)} 份`
      : '· 暂无';
  }
  if ($('simGroups')) {
    $('simGroups').innerHTML = groups.length
      ? groups.map((g, i) => `<div class="similar-group${g.ownNos.includes(seed.no) ? ' active' : ''}" data-g="${i}" title="${esc(g.comment)}">
          <div><span class="sg-num">${g.count} 份</span>${g.source === 'classify-agent' ? '<span class="sg-agent">看图</span>' : ''}${esc(String(g.comment).slice(0, 28))}${String(g.comment).length > 28 ? '…' : ''}</div>
          <div class="sg-text">${g.source === 'classify-agent' ? '子代理归类' : '已注明'} ${g.ownNos.length} 份 · 同类 ${g.matchNos.length} 份</div>
        </div>`).join('')
      : '<div class="pmeta">还没有老师写过补充意见。</div>';
  }

  // 候选列表：一行一份，默认只列 12 条，其余点「显示全部」
  let list = simBand === 'all' ? items : items.filter(it => simBandOf(Number(it.sim), maxSim) === simBand);
  if (simRecheckFilter) list = list.filter(it => (it.recheckState || '') === simRecheckFilter);
  const limit = simExpanded ? list.length : 12;
  const shown = list.slice(0, limit);
  simVisibleNos = list.map(it => it.no);
  if ($('simList')) {
    $('simList').innerHTML = shown.length
      ? shown.map(it => {
        const tag = recheckTag(it);
        const fromAgent = it.source === 'classify-agent';
        const why = fromAgent ? String((it.hits && it.hits[0]) || '同一根因') : '';
        const rowTitle = fromAgent
          ? `${it.no}（子代理看图归类：${why}）`
          : `${it.no}（相似度 ${Math.round(Number(it.sim) * 100)}%）`;
        return `<div class="sim-row${similarPreviewNo === it.no ? ' active' : ''}" data-view-no="${esc(it.no)}" title="${esc(rowTitle)}">
          <input type="checkbox" class="sim-pick" data-no="${esc(it.no)}"${similarSelected.has(it.no) ? ' checked' : ''}>
          <span class="sim-row-no">${esc(simShortNo(it.no))}</span>
          ${tag}
          <span class="sim-row-sim">${fromAgent ? '看图' : Math.round(Number(it.sim) * 100) + '%'}</span>
        </div>`;
      }).join('')
      : '<div class="pmeta">这一档没有卷，换个档看看。</div>';
  }
  if ($('simMore')) {
    $('simMore').hidden = list.length <= 12;
    $('simMore').textContent = simExpanded ? '收起' : `显示全部 ${list.length} 份`;
  }
  updateSimilarCount();
}

// 标为待复核：只写标记，不改任何分数
async function markSimilarFeedbacks() {
  const nos = Array.from(similarSelected);
  if (!nos.length) { toast('先勾选要标记的卷', true); return; }
  const seed = (similarData && similarData.seed) || {};
  const comment = String(seed.opinion || seed.text || '').slice(0, 300) || '同类卷：按这条意见复核';
  const r = await window.api.sessionFeedbackMark({ nos, comment, from: seed.no || '' });
  if (!r || !r.ok) { toast((r && r.error) || '标记失败', true); return; }
  toast(`已把 ${r.count} 份标为待复核，可在「辅助批阅模式」逐份看原卷`);
  await refreshSession();
  await openSimilar(seed.no || '');
}

// 批量改分：每份先改网站回评，成功后才落本地（可撤销），失败的单独列出
async function applySimilarScore() {
  const raw = $('simScore') ? $('simScore').value : '';
  if (String(raw).trim() === '') { toast('先填一个统一分数', true); return; }
  const score = Number(raw);
  if (!Number.isFinite(score)) { toast('分数不是有效数字', true); return; }
  const nos = Array.from(similarSelected);
  if (!nos.length) { toast('先勾选要改分的卷', true); return; }
  const finalScore = clampMaxScore(roundStep(score, cfg.scoreStep));
  // 这一步会真的改网站回评，必须两次点击确认
  if (Date.now() - similarArmed.at > 6000) {
    similarArmed = { at: Date.now() };
    const b = $('simApply');
    if (b) { b.textContent = `确认改 ${nos.length} 份为 ${finalScore} 分`; b.classList.add('danger'); }
    toast(`将把 ${nos.length} 份改成 ${finalScore} 分并同步网站回评，确认请再点一次`);
    setTimeout(() => {
      if (similarArmed.at && Date.now() - similarArmed.at >= 6000) {
        similarArmed = { at: 0 };
        const bt = $('simApply');
        if (bt) { bt.textContent = '改成这个分并同步回评'; bt.classList.remove('danger'); }
      }
    }, 6200);
    return;
  }
  similarArmed = { at: 0 };
  const btn = $('simApply');
  if (btn) { btn.disabled = true; btn.textContent = '同步中…'; btn.classList.remove('danger'); }
  const okNos = [], failed = [];
  try {
    for (let i = 0; i < nos.length; i++) {
      const no = nos[i];
      const rec = ((currentSession && currentSession.records) || []).find(r => String(r.no) === String(no)) || {};
      if (btn) btn.textContent = `同步中… ${i + 1}/${nos.length}`;
      if ($('simTip')) $('simTip').textContent = `正在把 ${no} 改成 ${finalScore} 分并同步网站回评（${i + 1}/${nos.length}）…`;
      let siteOk = false, siteErr = '';
      try {
        const rr = await siteReviewRescore(no, finalScore, rec);
        siteOk = !!(rr && rr.ok);
        siteErr = (rr && rr.error) || '';
      } catch (e) { siteErr = (e && e.message) || String(e); }
      // 网站没改成功就不动本地，避免两边分数不一致
      if (!siteOk) { failed.push(`${no}（网站：${siteErr || '未知错误'}）`); continue; }
      const wr = await window.api.sessionReviewScore({
        no, score: finalScore,
        reason: '同类卷统一改分',
        teacherComment: rec.teacherComment || '',
        annotations: rec.annotations || [],
        // 上面 siteReviewRescore 已真实回写并回读校验成功；这是教师直判的网站侧证明，
        // 不能再让主进程把这份卷当成“本地定分、待回写”重复录一遍。
        siteReviewed: true
      });
      if (wr && wr.ok) okNos.push(no); else failed.push(`${no}（本地写回失败）`);
      await sleep(600);
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '改成这个分并同步回评'; }
  }
  await refreshSession();
  const seedNo = similarData && similarData.seed ? similarData.seed.no : '';
  await openSimilar(seedNo);
  if ($('simTip')) {
    $('simTip').textContent = failed.length
      ? `成功 ${okNos.length} 份；失败 ${failed.length} 份：${failed.join('；')}`
      : `已把 ${okNos.length} 份改成 ${finalScore} 分，并同步到网站回评`;
  }
  toast(failed.length
    ? `改好 ${okNos.length} 份，${failed.length} 份没改成（原因见右侧说明）`
    : `已把 ${okNos.length} 份改成 ${finalScore} 分并同步回评`, !!failed.length);
}

// 批改中每份都会走 refreshSession→这里整表重建，滚动位置/缩略图/老师正在填的输入全部重置，
// 页面看起来就是「一直在闪」。只有难卷数据真的变了才重建；重建前后保住老师已填的分数和依据。
let _pendingReviewsSig = null;
function renderPendingReviews(force) {
  const body = $('reviewPendingBody');
  const panel = $('reviewPanel');
  if (!body || !panel) return;
  const rows = ((currentSession && currentSession.records) || []).filter(r =>
    window.TeacherReviewQueue.needsTeacher(r));
  // 指纹不含 teacherComment / 教师分输入：老师正在填的字不能成为「数据变了」的触发条件
  const sig = String((currentSession && currentSession.id) || '') + '#'
    + rows.map(r => [r.no, r.aiScore, r.hardOpinion, r.hardOpinionPossibleScore, r.feedbackComment,
      r.offlineDoubt, r.reason, r.recheckDoubt, r.imageFile, r.imageStamp].join('~')).join('||');
  if (!force && sig === _pendingReviewsSig) return;
  _pendingReviewsSig = sig;
  const saved = {};
  body.querySelectorAll('input.teacher-score, input.pending-note').forEach(el => {
    if (el.value) saved[String(el.dataset.no) + '|' + el.className] = el.value;
  });
  renderPendingReviewsInner();
  body.querySelectorAll('input.teacher-score, input.pending-note').forEach(el => {
    const k = String(el.dataset.no) + '|' + el.className;
    if (saved[k] != null) el.value = saved[k];
  });
}

// 自动回写有限重试的终点：不是删记录、不是假装成功，而是把同一份答卷摆到老师面前。
// 列表直接读主进程已经落盘的 writebackManualReview；点“已核对”才清标记给新的三次预算。
function renderWritebackManualReviews() {
  const panel = $('writebackManualPanel');
  const body = $('writebackManualBody');
  if (!panel || !body) return;
  const rows = ((currentSession && currentSession.records) || []).filter(r =>
    r && r.offlineState === 'graded' && r.writebackManualReview);
  panel.hidden = rows.length === 0;
  if (!rows.length) {
    body.innerHTML = '<tr><td colspan="5" class="empty">暂无待核对的回写</td></tr>';
    return;
  }
  body.innerHTML = rows.map(r => {
    const m = r.writebackManualReview || {};
    const tried = Number(m.attempts) || 0;
    const how = m.reason === 'requires-teacher'
      ? `需你核对（停在第 ${tried} 次）`
      : `已自动尝试 ${tried}/${Number(window.WritebackRetryPolicy && window.WritebackRetryPolicy.MAX_AUTO_ATTEMPTS) || 3} 次`;
    return `<tr data-manual-no="${esc(r.no)}">`
      + `<td><b>${esc(r.no)}</b><div class="pending-reason">本地分数和原卷保留，网站实际分数待核对</div></td>`
      + `<td><b>${esc(r.offlineScore)}</b> 分</td>`
      + `<td>${esc(how)}</td>`
      + `<td><div class="pending-reason" title="${esc(m.error || '')}">${esc(String(m.error || '未确认成功').slice(0, 180))}</div></td>`
      + `<td><button class="btn tiny" type="button" data-act="manual-requeue" data-no="${esc(r.no)}">已核对，重试回写</button></td>`
      + '</tr>';
  }).join('');
  body.onclick = async (ev) => {
    const btn = ev.target && ev.target.closest ? ev.target.closest('button[data-act="manual-requeue"]') : null;
    if (!btn || btn.disabled) return;
    const no = btn.getAttribute('data-no') || '';
    btn.disabled = true;
    btn.textContent = '正在重新排队…';
    try {
      const rr = await window.api.sessionWritebackManualRequeue({ no });
      if (!rr || !rr.ok) {
        toast((rr && rr.error) || '重新排队失败', true);
      } else {
        toast('已重新排队：下一次先只读核对网站实际分数，已一致会直接结账，不会重复提交');
      }
    } catch (err) {
      toast('重新排队失败：' + ((err && err.message) || err), true);
    }
    await refreshSession();
  };
}

// 老师 2026-12-02 12:15：难卷列表/核对答卷都分页，5 份一页；换页跳回表头（同历史记录）。
const REVIEW_PAGE_SIZE = 5;
let reviewPage = 1;
let checkPage = 1;
function bindSimplePager(pagerId, prevId, nextId, infoId, total, size, page, onPage) {
  const pager = $(pagerId), prev = $(prevId), next = $(nextId), info = $(infoId);
  if (!pager) return;
  const pages = Math.max(1, Math.ceil(total / size));
  const p = Math.min(Math.max(1, page), pages);
  pager.hidden = total <= size;
  if (info) info.textContent = `第 ${p} / ${pages} 页 · 每页 ${size} 份 · 共 ${total} 份`;
  if (prev) { prev.disabled = p <= 1; prev.onclick = () => { onPage(p - 1); }; }
  if (next) { next.disabled = p >= pages; next.onclick = () => { onPage(p + 1); }; }
  return p;
}
function jumpToTableHead(tableId) {
  const t = $(tableId);
  if (!t) return;
  try { t.scrollIntoView({ block: 'start', behavior: 'smooth' }); } catch (e) { t.scrollIntoView(); }
}

function renderPendingReviewsInner() {
  const panel = $('reviewPanel');
  const body = $('reviewPendingBody');
  if (!panel || !body) return;
  // 只收真正还未定分的难卷。已结账的历史记录可能残留 recheckState/hard，不能再次展示成可提交回评。
  const rows = ((currentSession && currentSession.records) || []).filter(r =>
    window.TeacherReviewQueue.needsTeacher(r));
  panel.hidden = rows.length === 0;
  if (!rows.length) {
    body.innerHTML = '<tr><td colspan="5" class="empty">暂无难卷</td></tr>';
    const pg = $('reviewPager'); if (pg) pg.hidden = true;
    return;
  }
  // 分页器必须用自己独立的按钮 id：以前这里传的是 reviewPrev/reviewNext，
  // 和核对页「上一份/下一份」重名（HTML id 不唯一），bindSimplePager 会把核对页按钮的
  // onclick 覆盖成翻页、并设成 disabled，导致辅助批阅模式点「下一份」没反应。
  reviewPage = bindSimplePager('reviewPager', 'reviewPagePrev', 'reviewPageNext', 'reviewPageInfo',
    rows.length, REVIEW_PAGE_SIZE, reviewPage, (p) => { reviewPage = p; renderPendingReviews(); jumpToTableHead('reviewTable'); }) || 1;
  const pageRows = rows.slice((reviewPage - 1) * REVIEW_PAGE_SIZE, reviewPage * REVIEW_PAGE_SIZE);
  body.innerHTML = pageRows.map(r => {
    const no = esc(r.no);
    // 列结构与「待核对答卷」一致：原卷(含卷号小字) / AI 意见 / AI 分 / 教师分 / 操作
    const thumb = (r.image || r.imageFile)
      ? `<img class="paper-thumb lazy-image" data-no="${no}" alt="原卷缩略图" title="点击查看原卷大图" data-act="review-view">`
      : '<span class="paper-none">无原图</span>';
    const fb = r.feedbackComment ? `<div class="pending-reason">教师意见：${esc(r.feedbackComment)}</div>` : '';
    // 老师不要的是「生成 AI 意见」按钮，不是意见本身：已经生成的意见照常在列表显示，
    // 只是不再放按钮让老师重复生成。没有意见时才显示「AI 判不了」的原因。
    const opinion = String(r.hardOpinion || '').trim();
    const reasonLines = hardReasonLines(r);
    const reasonHtml = reasonLines.map(x => esc(x)).join('<br>');
    const aiText = opinion
      ? `AI 辅助意见：${esc(opinion)}${r.hardOpinionPossibleScore != null ? `（倾向 ${esc(r.hardOpinionPossibleScore)} 分）` : ''}${reasonHtml ? `<br>${reasonHtml}` : ''}`
      : (reasonHtml || 'AI 判不了：看不清或超出评分标准');
    // 判断依据只放老师自己为这份填过的话。别把「教师意见」那一行也塞进输入框：
    // 上面已经单独显示，塞进来就像提交完没清空，还会在提交时被当成新写的依据再写一遍。
    const noteVal = String(r.teacherComment || '');
    return `<tr>
      <td>${thumb}<div class="paper-no">#${no}</div></td>
      <td><div class="pending-reason">${aiText}</div><div class="pending-reason">暂交 0 分 · 等待教师定分回评</div>${fb}
        <input class="pending-note" data-no="${no}" type="text" value="${esc(noteVal)}" placeholder="判断依据（可留空；填了会作为后续同类卷的判例）"></td>
      <td>${r.aiScore == null ? '难卷' : esc(r.aiScore)}</td>
      <td><input class="teacher-score" data-no="${no}" type="number" step="${esc(cfg.scoreStep || 0.5)}" min="0" max="${esc(cfg.maxScore || '')}" placeholder="教师分"></td>
      <td class="row-actions"><button class="btn tiny primary" data-act="review-submit" data-no="${no}">教师定分回评</button></td>
    </tr>`;
  }).join('');
}

// ---------- 尾卷暂停期：三类卷的固定入口 ----------
// 老师 2026-12-03 08:20 定：
//   「到尾卷暂停，主按钮应该是变成核对卷的入口，然后难卷的入口，最后是尾卷的入口。
//     如果在核对页则这三种卷自己跳转，如果改完了某一种卷中途退出核对页，则变成当时对应的按钮。」
// 也就是尾卷暂停期**不再**按「先闸门后待办」那套通用顺序，而是固定这三类：
//   ① 核对卷（抽检池，攒着看的那些）→ ② 难卷（AI 判不了、等老师定分）→ ③ 尾卷（一卷一阅）
// 哪一类清空就自动轮到下一类；老师中途退出核对页，主按钮就显示当时该做的那一类。

// 「难卷」这个数字只算「还要老师定分」的份数：v.hardTodo 由主进程给（hard 标记且未定分），
// 老数据没有这个字段时退回 v.hard。老师定完分的卷 hard 标记不清，用总数会一直挂着旧数字
// （2026-12-03 08:52 老师截图问「难卷怎么没有先改完」——那 4 份其实早就定分并交上去了）。
function hardTodoOf(v) {
  const o = v || {};
  // 唯一口径：直接数当前会话里「还要老师定分」的卷，不看快照里带过来的 hard/hardTodo。
  // 以前先读快照字段、读不到再退回 hard 总数，两条来源不一致时数字就来回跳
  // （2026-12-03 09:13 老师截图：难卷 4 一直闪）。
  const recs = (currentSession && currentSession.records) || [];
  if (recs.length) return recs.filter(r => window.TeacherReviewQueue.needsTeacher(r)).length;
  return Number(o.hardTodo != null ? o.hardTodo : (o.hard || 0)) || 0;
}

// 尾卷点判据（唯一口径）：网站已阅 或 本地已过卷，任一到达留尾点，就算进了尾卷期。
// 为什么要取两者的较大值（2026-12-03 08:06 查出来的死结）：
//   离线过卷到 feedLimit 就停，但难卷判不了（交不了 0 分占位）和待录没交的卷会一直挂在本地，
//   网站已阅就永久停在 949（1000−12−33−6），判据是 siteDone>=987 → 永远进不了尾卷，
//   主按钮一直「继续批改」，点了也没卷可过，主循环空转。
//   passed 是「已经过卷进流水线」的份数，它到 feedLimit 就说明该过的卷过完了，
//   这时候就该开始尾卷，不能再等网站那个数。
function tailPointReached(v) {
  const o = v || currentView || {};
  if (!offlineOn()) return false;
  const totalN = Number(o.total || 0);
  if (totalN <= 0) return false;
  const keep = offlineKeepTail();
  // F223（老师 2026-12-09 14:54 定·统一两套口径）：到没到尾卷期 = 任务量 − 已阅量 ≤ 留尾数，
  // 即 siteDone >= total − keep。和 main.js 的 firstPassDone（F221）完全同一个判据、同一个数据源。
  // 旧版用本地 done 且多减1（done>=total-keep-1），和阶段判断的 siteDone 口径并存会在边界打架。
  // 已阅量跟随网站（老师定的权威源）；难卷/未交的保护由 stage 的 tailUnfinished 负责，不在这里堆。
  const siteDoneN = Number(o.siteDone != null ? o.siteDone : 0);
  const extBase = Math.max(0, Number((cfg && cfg.siteExternalRead) || 0));
  return siteDoneN >= Math.max(0, totalN - keep - extBase);
}

// 是否已经进入尾卷暂停期：到留尾点（或已在尾卷模式）。
function atTailPause() {
  const v = currentView || {};
  // 已经在尾卷闸门里：一定是尾卷暂停期，跟模式无关。
  if (v.gate && v.gate.type === 'tail') return true;
  // 只有离线并行批改才有「留尾那几份」这个概念（普通模式是一份一份顺着判的）。
  if (!offlineOn()) return false;
  if (offlineTailMode) return true;
  return tailPointReached(v);
}

// 尾卷还剩几份没交到网站：按「网站还差多少份没阅」算（尾卷每确认一份才交一份，这个数会往下走），
// 再和「AI 判好但没提交」的份数取大，防止网站已阅量同步滞后时显示成 0。
function tailLeftTotal() {
  const v = currentView || {};
  const totalN = Number(v.total || 0);
  const recs = (currentSession && currentSession.records) || [];
  // 老师 2026-12-03 15:11：尾卷全交完后主按钮还显示「判 12 份尾卷」、卡在等换卷。
  // 根因：siteDone/passed 是**滞后的界面快照**（实测 done=100 时它们还是 88），
  // 用它算 bySite=100-88=12，于是永远剩 12 份、二评不触发。
  // 改：尾卷剩余只信会话记录这个权威来源——tailConfirm 的卷，交了就不算剩。
  const tailRecs = recs.filter(r => r && !!(r.tailPred || r.tailConfirm));
  // F203：只数「有教师分的未交卷」——#2/#3 这类抓卷假记录 score=null、根本没判，
  // 旧口径把它们算成"已确认待交"→ 老师已交2份却还显示"交3份"（老师截图）。
  const judgedUnsent = tailRecs.filter(r =>
    r.score != null && r.siteSubmitState !== 'submitted' && !r.siteSubmitted).length;
  // 尾卷期统一以主进程已对账的尾卷桶为准：本机真实回写 + 老师逐份核准的外部记录。
  // 例如 32 份、留尾 12、老师已核写回 4 份，剩余待确认是 8，不是固定留尾 12。
  // 已经判好但尚未提交网站的卷仍要保留，避免网站已阅数同步滞后把待交份数抹掉。
  const reconciled = progressReconcileOf(v);
  if (offlineOn() && atTailPause() && reconciled && reconciled.checked) {
    return Math.max(0, Number(reconciled.displayTailPending) || 0, judgedUnsent);
  }
  // 全部卷都已判定并录入后，不能再把 keepTail 当成"还剩 12 份尾卷要判"——
  // 否则收齐 89 份后再由 AI 判完的正常收尾会卡在"直接判尾卷"入口，进不了核对回评表/二评。
  if (totalN > 0 && Number(v.done || 0) >= totalN) return judgedUnsent;
  if (tailRecs.length) {
    // F211（老师「数据不统一」截图：主按钮剩11、待批改9、待确认9份尾卷）：
    // 旧口径 = 固定keepTail(11) − 已交，和真实的 total−done(9) 对不上。
    // 改：尾卷剩余 = 真实没批改的份数(total−done)，和待批改/进度口径统一。
    // 网站已阅含占位/别人批的，done才是录了真分的——剩多少没判就看 total−done。
    const realLeft = Math.max(0, totalN - Number(v.done || 0));
    return Math.max(realLeft, judgedUnsent);
  }
  // 还没有任何尾卷落库：老师 2026-12-04 00:24 修——尾卷是软件主动留的 keepTail 份，
  // 数量固定，不能用 total - siteDone 估。假站过完 100 份时 siteDone=100 会把
  // "网站过了但本地没判的卷"错算成尾卷（实测 tailLeft 变 3、按钮乱跳）。
  // 只有真的到了留尾点（passed 达到 total-keepTail）才算还有 keepTail 份尾卷要判。
  const siteDoneN = Number(v.siteDone != null ? v.siteDone : 0);
  const passedN = Number(v.passed != null ? v.passed : 0);
  const keep = offlineKeepTail();
  // 老师 2026-12-04 08:22「无论什么情况都不应该卡死」：
  // 网站已发完（siteDone>=total）但本地落库没跟上（passed<total）时，
  // 那些"网站过了、本地没处理"的卷必须当尾卷接管，否则 tailLeft=0 →
  // 主循环 feedDone 时直接 return finish、又不真收工 → 空转卡死（轮次9实测 siteDone=98/passed=52）。
  if (totalN > 0 && siteDoneN >= totalN && passedN < totalN) {
    return Math.max(0, totalN - passedN);
  }
  if (!atTailPause()) {
    // 还没到留尾点、网站还有卷：不算尾卷（前面那批普通卷还在判）
    return 0;
  }
  // 到留尾点、还没落库：尾卷固定 keepTail 份
  return keep;
}

// 尾卷暂停期的下一类卷：① 核对卷 → ② 难卷 → ③ 尾卷。没有可做的就返回 null。
// 核对页里「这一类改完了」和主按钮「现在该点哪个」共用这一个判断，两处口径不会走偏。
function tailQueueAction() {
  const v = currentView || {};
  // F129（2026-12-07 23:17）：尾卷期 gate 变 tail，pendingAudit 只在 gate.blocking===false 才算 → 恒为 0，
  // 35 份未核抽检卷从入口消失。改读 auditPool（buildView 从 records.auditSampled 重建的未核卷号）。
  const auditNos = (v.auditPool || []);
  const auditLeft = auditNos.length || Number(v.pendingAudit || 0)
    || (v.gate && v.gate.blocking === false ? Number(v.pending || 0) : 0);
  if (auditLeft > 0) return { kind: 'review', n: auditLeft, audit: true, auditNos };
  const hardLeft = Number(v.pendingJudgement || 0);
  if (hardLeft > 0) return { kind: 'judge', n: hardLeft };
  const tailGateLeft = (v.gate && v.gate.type === 'tail') ? ((v.gate.unresolved || []).length) : 0;
  // 已经有判好、等着老师逐份放行的尾卷：这才是「核对尾卷」的入口。
  const recs = (currentSession && currentSession.records) || [];
  // F209：只数「有教师分」的待交卷——score=null 的抓卷假记录不算"已确认尾卷"
  // （老师没给分却显示"交2份已确认"就是这里漏了 score 过滤，和 tailLeftTotal 口径要一致）。
  const judgedUnsent = recs.filter(r => !!(r.tailPred || r.tailConfirm)
    && r.score != null
    && r.siteSubmitState !== 'submitted' && !r.siteSubmitted).length;
  const tailLeft = tailLeftTotal();
  // 核对入口上的份数只算「现在真能核的」（闸门里未放行的 + 判好没交的），
  // 不要把还没判的那几份也算进来——按钮写「核对 12 份」点进去只有 1 份，老师会以为丢卷。
  // 还没判的部分由第三类「判 N 份尾卷」自己报数。
  if (tailGateLeft > 0) return { kind: 'review', n: tailGateLeft, tail: true, tailRest: tailLeft };
  // 判好了、老师也放行了，但那一份还没真正交到网站（回评/提交失败、或上一轮被别的闸门打断）：
  // 这时候没有闸门，进核对页只会是空列表，得交给主循环先把这一份交掉，再判下一份。
  if (judgedUnsent > 0) return { kind: 'grade', n: judgedUnsent, tailRun: true, tailSubmit: true };
  // 尾卷还没判出来（网站留的那几份 AI 还没看）：第三类入口是「去判」，不是「去核」——
  // 判好的第一份会自动开一张单人闸门，那时候按钮才变成「核对 N 份尾卷」。
  if (tailLeft > 0) return { kind: 'grade', n: tailLeft, tailRun: true };
  return null;
}

// 老师 2026-12-03 16:32：批改全部完成（含尾卷全交）后，日常同类卷复核是后台活，
// 不该占主按钮显示「复核 57 份」+ 横幅「先复核同类卷，再继续」——那会让老师以为没批完。
// 二评（recheck-request.json 存在）才是收尾该做的，日常复核只留在「待处理」格子里。
function allWorkDone(v) {
  const o = v || currentView || {};
  const totalN = Number(o.total || 0);
  const doneN = Number(o.done || 0);
  if (!totalN || doneN < totalN) return false;
  // 尾卷必须全交（tailLeftTotal 已在 v282 改成按会话记录算，全交返回 0）
  if (typeof tailLeftTotal === 'function' && tailLeftTotal() > 0) return false;
  // 还有老师要处理的难卷/待核对也不算完成
  if (Number(o.hard || 0) > 0 || Number(o.pending || 0) > 0) return false;
  // 判分待定/二评三评待老师处理的卷也不能当完成
  if (Number(o.pendingJudgement || 0) > 0) return false;
  if (typeof secondPendingInfo === 'function' && secondPendingInfo().n > 0) return false;
  // 老师 2026-12-04 15:25 轮次16实测：尾卷交完后这里就 true → 按钮"请新建任务"，
  // 但二评批次25份摆在那一件没做。后端 sessionFinish 有 guard（phase='done' 只在
  // 二评三评全完成后设置），前端这里必须同口径：有二评批次且后端没真收工 → 不算完成。
  // F289（200份全时序实测）：二评4路全"维持原判"时没有三评、后端收工逻辑不触发→phase停在running、
  // 按钮卡在"二评完成"点下去提示"没有待判的卷"、老师以为卡死。二评已判满(__secondComplete)+无待定 → 算完成。
  if (o.secondRecheck && o.phase !== 'done' && !window.__secondComplete) return false;
  return true;
}

// ---------- 主按钮：一个按钮走完全流程 ----------
// 老师只看按钮上写着什么就点：核对 → 判 → 复核 → 同步 → 继续批改。
// 顺序不是随便排的：闸门必须先过（口径没确认就往下批会错一片）；
// 判不了的要老师给分（那是唯一没人能替的一步）；复核要在同步之前（复核会改分）；
// 同步要在继续批改之前（否则老师以为页面上是最终分）。
// 例外是尾卷暂停期：那一段固定走 tailQueueAction()（核对卷 → 难卷 → 尾卷）。
// ===== 周测父任务的主按钮：分发 N 路子代理改卷 =====
// 只有周测父任务（config.weekly.enabled===true 且自己不是 weeklyParent 子会话）走这一条；
// 普通单题会话的 nextAction/主按钮逻辑完全不受影响。计划来自 weekly-plan（只读）。
let weeklyParentPlan = null;
let _weeklyParentPlanFor = '';
function weeklyParentNow() {
  if (!currentSession || !currentSession.config) return null;
  if (currentView && currentView.archived === true) return null;
  const w = currentSession.config.weekly;
  if (!w || w.enabled !== true) return null;
  if (currentSession.config.weeklyParent && currentSession.config.weeklyParent.parentId) return null;
  try { if (typeof WeeklyMode === 'object' && WeeklyMode && WeeklyMode.weeklyParentOf && WeeklyMode.weeklyParentOf(currentSession)) return null; } catch (e) {}
  return w;
}
function weeklyParentAct() {
  if (!weeklyParentNow()) return null;
  const sid = String(currentSession.id || '');
  if (_weeklyParentPlanFor !== sid || !weeklyParentPlan) return { kind: 'weekly-loading', n: 0 };
  const p = weeklyParentPlan;
  if (p.ok === false) return { kind: 'weekly-error', n: 0, error: p.error || '周测进度读取失败' };
  if (!p.enabled) return null;
  const lanes = Array.isArray(p.lanes) ? p.lanes : [];
  if (!lanes.length) return { kind: 'weekly-loading', n: 0 };
  const waiting = lanes.filter(l => l.ready !== true);
  if (waiting.length) return { kind: 'weekly-collecting', n: lanes.length, waiting: waiting.length, nos: waiting.map(l => l.no) };
  try {
    const flowApi = (typeof WeeklySiteFlow === 'object' && WeeklySiteFlow) ? WeeklySiteFlow : null;
    if (flowApi && typeof flowApi.chooseAction === 'function') {
      const picked = flowApi.chooseAction(p, { loggedIn: !!wsLoggedIn, phase: weeklyFlowState().phase });
      if (picked) return picked;
    }
  } catch (e) {}
  return { kind: 'weekly-dispatch', n: lanes.length };
}
async function refreshWeeklyParentPlan() {
  if (!currentSession || !window.api.weeklyPlan) return null;
  const sid = currentSession.id;
  let res = null;
  try { res = await window.api.weeklyPlan({ parentId: sid }); } catch (e) { res = { ok: false, error: (e && e.message) || String(e) }; }
  if (currentSession && currentSession.id === sid) { weeklyParentPlan = res; _weeklyParentPlanFor = sid; }
  return res;
}
// 周测后台采集（隐藏子窗口）的进度状态：主窗口只记录并展示，不参与采集本身。
let weeklyBgStatus = { parentId: '', running: false, text: '', no: 0, at: 0, error: '', collected: 0, target: 0, total: 0, keepTail: 0, event: '' };
// 周测后台采集因登录中断后，老师在内嵌窗口里完成登录/验证，主窗口自动续跑，
// 不用再手动点一次主按钮。只在当前父任务仍是同一份、且网站确实已登录时启动。
let _weeklyLoginResumeToken = 0;
let _weeklyLoginResumeTimer = 0;
function cancelWeeklyLoginResume() {
  _weeklyLoginResumeToken++;
  if (_weeklyLoginResumeTimer) { clearTimeout(_weeklyLoginResumeTimer); _weeklyLoginResumeTimer = 0; }
}
function resumeWeeklyAfterLogin(pid) {
  const parentId = String(pid || '');
  if (!parentId) return;
  const token = ++_weeklyLoginResumeToken;
  if (_weeklyLoginResumeTimer) { clearTimeout(_weeklyLoginResumeTimer); _weeklyLoginResumeTimer = 0; }
  const startedAt = Date.now();
  const poll = async () => {
    if (token !== _weeklyLoginResumeToken) return;
    if (String((currentSession && currentSession.id) || '') !== parentId) return;
    let bg = null;
    try { bg = await window.api.weeklyBgStatus(); } catch (e) {}
    if (bg && bg.running && String(bg.parentId || '') === parentId) return;
    let st = null;
    try { st = await window.api.siteReadStatus(); } catch (e) {}
    const onSite = !!(st && st.ok === true);
    const loggedIn = onSite && st.loginPage !== true && !SiteStage.needsLogin(st)
      && (st.ready === true || st.taskList === true || st.hasPaper === true || !!st.teacherText);
    if (loggedIn) {
      let rs = null;
      try { rs = await window.api.weeklyBgStart({ parentId }); }
      catch (e) { rs = { ok: false, error: (e && e.message) || String(e) }; }
      if (rs && rs.ok) {
        toast('阅卷网站已登录，自动继续周测过卷', false, 6000);
        return;
      }
    }
    if (Date.now() - startedAt < 15 * 60 * 1000 && token === _weeklyLoginResumeToken) {
      _weeklyLoginResumeTimer = setTimeout(poll, 1500);
    }
  };
  _weeklyLoginResumeTimer = setTimeout(poll, 1500);
}
function applyWeeklyBgProgress(p) {
  const d = p && typeof p === 'object' ? p : {};
  const pid = String(d.parentId || '');
  if (!pid) return;
  const ev = String(d.event || '');
  if (ev === 'done') { applyWeeklyBgDone({ parentId: pid, result: d.result || null }); return; }
  cancelWeeklyLoginResume();
  const no = Number(d.no) || 0;
  const keepPrev = pid === String(weeklyBgStatus.parentId || '') && no === Number(weeklyBgStatus.no || 0) && ev !== 'progress';
  weeklyBgStatus = {
    parentId: pid, running: true, text: String(d.text || weeklyBgStatus.text || ''), no: no || (ev === 'progress' ? Number(weeklyBgStatus.no) || 0 : 0), at: Date.now(), error: '',
    collected: d.collected != null ? Math.max(0, Number(d.collected) || 0) : (keepPrev ? Number(weeklyBgStatus.collected) || 0 : 0),
    target: d.target != null ? Math.max(0, Number(d.target) || 0) : (keepPrev ? Number(weeklyBgStatus.target) || 0 : 0),
    total: d.total != null ? Math.max(0, Number(d.total) || 0) : (keepPrev ? Number(weeklyBgStatus.total) || 0 : 0),
    keepTail: d.keepTail != null ? Math.max(0, Number(d.keepTail) || 0) : (keepPrev ? Number(weeklyBgStatus.keepTail) || 0 : 0),
    event: ev
  };
  // 逐份进度只刷新工作台采集口径，不弹 toast 刷屏；其余节点（开题/换题/整题收齐）才提示。
  if (d.text && ev !== 'progress') { try { toast(String(d.text), false, 6000); } catch (e) {} }
  const sid = String((currentSession && currentSession.id) || '');
  if (sid && sid === pid) {
    if (ev !== 'progress') {
      try { refreshWeeklyParentPlan().then(() => { try { updateStartButton(); } catch (e) {} }).catch(() => {}); } catch (e) {}
    }
    try { updateStartButton(); } catch (e) {}
  }
}
function applyWeeklyBgDone(p) {
  const d = p && typeof p === 'object' ? p : {};
  const pid = String(d.parentId || '');
  const res = d.result && typeof d.result === 'object' ? d.result : null;
  const ok = !!(res && res.ok === true && res.allCollected === true);
  if (pid) {
    weeklyBgStatus = { parentId: pid, running: false, no: 0, at: Date.now(),
      text: ok ? '周测逐题过卷已全部完成' : '周测后台采集结束但还有题没收满',
      error: ok ? '' : String((res && (res.error || res.reason)) || '') };
  }
  if (ok) toast('周测逐题过卷已全部完成；下一步接入逐题评分与写回', false, 10000);
  else {
    const err = String((res && res.error) || '周测过卷未全部完成，已完成部分保留在各自子会话');
    toast(err, true, 10000);
    // 采集在后台窗口里运行；需要老师登录时，把它明确弹到前台，不能只在一个隐藏窗口里提示。
    if (/登录/.test(err)) {
      try {
        if (window.api.siteShowWindow) Promise.resolve(window.api.siteShowWindow({ manual: true })).catch(() => {});
      } catch (e) {}
      resumeWeeklyAfterLogin(pid);
    } else {
      cancelWeeklyLoginResume();
    }
  }
  const sid = String((currentSession && currentSession.id) || '');
  if (sid && sid === pid) {
    try { refreshWeeklyParentPlan().then(() => { try { updateStartButton(); } catch (e) {} }).catch(() => {}); } catch (e) {}
    try { updateStartButton(); } catch (e) {}
  }
}
// 周测父任务的轮询只服务已经分发出去的少量子会话；试阅/未分发时没有子会话，不能每 5 秒读一遍全部历史。
// 全部批完后的完成态也不再空转；普通单题任务没有 config.weekly.enabled，直接不进入这里。
function weeklyParentJobsNeeded() {
  if (!weeklyParentNow()) return false;
  const sid = String(currentSession.id || '');
  const p = _weeklyParentPlanFor === sid ? weeklyParentPlan : null;
  if (!p || p.ok !== true || p.enabled !== true || !Array.isArray(p.lanes)) return false;
  const hasChildren = p.lanes.some(l => l && Array.isArray(l.children) && l.children.length > 0);
  if (!hasChildren) return false;
  const act = weeklyParentAct();
  if (!act || act.kind === 'weekly-done') return false;
  // 过卷/登录/读取阶段不需要池轮询和网站写回；这两个周期任务会触发整库扫描，
  // 只在全部子题收齐、真正进入判分/回写阶段后才启用，避免拖慢登录和采集。
  if (act.kind === 'weekly-collecting' || act.kind === 'weekly-loading' || act.kind === 'weekly-error') return false;
  if (weeklyBgStatus && weeklyBgStatus.running && String(weeklyBgStatus.parentId || '') === sid) return false;
  // AI 在途或账本有待对账/待写回/写入中才需要节拍；只剩老师判分（难卷等）或留尾时彻底停轮询。
  try {
    const flowApi = (typeof WeeklySiteFlow === 'object' && WeeklySiteFlow) ? WeeklySiteFlow : null;
    if (flowApi && typeof flowApi.hasBackgroundWork === 'function' && !flowApi.hasBackgroundWork(p)) return false;
  } catch (e) {}
  return true;
}

// ===== 周测父任务：AI 分收齐后由老师接管受控阅卷网站 → 回读对账 → 逐题写回 → 落回子任务记录 =====
// 这是旧单题「回评写分」的周测专用版本：只动受控网站里的成绩，不改站点地址/账号/父会话配置，
// 也不走旧单题向导。周期执行在主进程同一把单飞锁内；这里只做节拍、界面进度、登录等待与提示。
let _weeklySiteFlow = { sid: '', phase: 'idle', lastAutoKey: '', probeAt: 0, note: '', error: '', lastResult: null };
let _weeklyLoginToken = 0;
let _weeklySiteCycleBusy = false;
let _weeklySiteCycleSid = '';
let _weeklyLandingTryAt = 0;
function weeklyFlowState() {
  const sid = String((currentSession && currentSession.id) || '');
  if (_weeklySiteFlow.sid !== sid) {
    _weeklySiteFlow = { sid, phase: (_weeklySiteCycleBusy && _weeklySiteCycleSid === sid) ? 'writing' : 'idle',
      lastAutoKey: '', probeAt: 0, note: '', error: '', lastResult: null };
  }
  return _weeklySiteFlow;
}
function weeklySiteUsableStatus(st) {
  return !!(st && st.ok === true && (st.ready === true || st.taskList === true));
}
// 智学网登录后先落到教师首页：只有状态明确已登录、却既非任务列表也非阅卷页时，才透过站点适配器点「考试阅卷」。
// 复用适配器自己的页面识别，节流 2.5 秒，避免处在阅卷页加载过渡态时来回踢页。
async function weeklyAdvanceSiteToTaskList(st, flow) {
  if (!st || st.ok !== true || st.loginPage === true || weeklySiteUsableStatus(st)) return false;
  if (flow && flow.usableSeen) return false;
  if (Date.now() - _weeklyLandingTryAt < 2500) return false;
  const adapter = (typeof currentSiteAdapter === 'function') ? currentSiteAdapter() : null;
  if (!adapter || adapter.id !== 'zhixue' || typeof adapter.code !== 'function') return false;
  _weeklyLandingTryAt = Date.now();
  try { await window.api.siteEval(adapter.code('goTaskList')); } catch (e) {}
  return true;
}
async function weeklyRevealSiteForFlow(opts) {
  let shown = null;
  try { if (typeof siteEmbedShowInFlow === 'function') shown = await siteEmbedShowInFlow(opts || {}); } catch (e) {}
  if (!shown) {
    try { if (window.api.siteShowWindow) await window.api.siteShowWindow({ manual: true }); } catch (e) {}
  }
  return !!shown;
}
async function weeklyRunSiteWriteback(opts) {
  const flow = weeklyFlowState();
  const sid = flow.sid;
  if (!window.api.weeklyLedgerCycle) { toast('当前版本缺少周测写回接口，请更新后重试', true, 6000); return { ok: false, code: 'weekly-writeback-api-missing' }; }
  if (_weeklySiteCycleBusy) {
    if (!(opts && opts.auto)) toast('周测成绩正在写回，请等这一轮走完（不会重复提交）', false, 4000);
    return { ok: false, code: 'weekly-cycle-busy' };
  }
  const adapter = (typeof currentSiteAdapter === 'function') ? currentSiteAdapter() : null;
  if (!adapter || adapter.id !== 'zhixue') {
    toast('周测自动写回目前仅支持智学网阅卷网站（每题独立回评+回读确认）', true, 8000);
    return { ok: false, code: 'weekly-site-unsupported' };
  }
  _weeklySiteCycleBusy = true;
  _weeklySiteCycleSid = sid;
  flow.phase = 'writing'; flow.error = ''; flow.note = ''; flow.lastResult = null;
  if (!(opts && opts.auto)) toast('开始写回周测成绩：先只读对账未确认回执，再逐份写回并回读确认…', false, 5000);
  updateStartButton();
  // 主进程写回时会临时切到各题子会话；显式按父任务 id 只读计划，才能在本轮进行中持续显示真实进度。
  let progressBusy = false;
  const timer = setInterval(async () => {
    if (progressBusy || !currentSession || String(currentSession.id) !== sid) return;
    progressBusy = true;
    try {
      await refreshWeeklyParentPlan();
      if (currentSession && String(currentSession.id) === sid) { paintWeeklyParentChrome(); updateStartButton(); }
    } catch (e) {} finally { progressBusy = false; }
  }, 1500);
  let res = null;
  try {
    res = await window.api.weeklyLedgerCycle({ parentId: sid });
  } catch (e) {
    res = { ok: false, code: 'weekly-writeback-ipc-failed', error: String((e && e.message) || e) };
  } finally {
    clearInterval(timer);
    _weeklySiteCycleBusy = false;
    _weeklySiteCycleSid = '';
  }
  if (!res || typeof res !== 'object') res = { ok: false, code: 'weekly-writeback-no-result', error: '主进程没有返回写回结果' };
  const out = WeeklySiteFlow.outcomeText(res);
  flow.lastResult = res;
  flow.note = out.text;
  flow.error = out.ok ? '' : out.text;
  if (currentSession && String(currentSession.id) === sid && _weeklySiteFlow === flow) {
    await refreshWeeklyParentPlan();
    flow.phase = 'idle';
    if (!out.ok && out.counts.written === 0 && out.counts.reconciled === 0 && WeeklySiteFlow.looksLikeLoginProblem(res)) { wsLoggedIn = false; flow.usableSeen = false; }
    updateStartButton();
    toast(out.text, !out.ok, out.ok ? 8000 : 15000);
  }
  return res;
}
let _weeklyTakeoverTailNext = false;
async function weeklyStartSiteTakeover() {
  const flow = weeklyFlowState();
  const sid = flow.sid;
  const adapter = (typeof currentSiteAdapter === 'function') ? currentSiteAdapter() : null;
  if (!adapter || adapter.id !== 'zhixue') { toast('周测自动写回目前仅支持智学网阅卷网站；请在站点地址填智学网网址', true, 8000); return; }
  if (flow.phase === 'writing' || _weeklySiteCycleBusy) { toast('周测成绩正在写回，请等这一轮走完（不会重复提交）', false, 4000); return; }
  if (flow.phase === 'connecting') {
    try { if (window.api.siteShowWindow) await window.api.siteShowWindow({ manual: true }); } catch (e) {}
    toast('正在等待阅卷网站登录确认：请在弹出的受控网站窗口完成登录/验证，成功后会自动写回', false, 6000);
    return;
  }
  if (!cfg.siteUrl) { toast('请先在第1步保存阅卷网站地址，再点接管', true, 6000); return; }
  if (siteEmbedDismissed) siteEmbedDismissed = false;
  flow.phase = 'connecting'; flow.usableSeen = false; flow.lastAutoKey = ''; flow.note = ''; flow.error = ''; flow.probeAt = Date.now();
  const token = ++_weeklyLoginToken;
  const alive = () => !!(currentSession && String(currentSession.id) === sid && _weeklySiteFlow === flow && _weeklyLoginToken === token);
  updateStartButton();
  toast('正在接管阅卷网站：打开受控网站并检查登录状态…', false, 5000);
  let ready = false;
  try {
    let st = await siteStatusLite();
    if (!alive()) return;
    if (weeklySiteUsableStatus(st)) {
      ready = true;
    } else {
      let opened = null;
      try { opened = await window.api.openGradingSite(cfg.siteUrl); } catch (e) { opened = { ok: false, error: String((e && e.message) || e) }; }
      if (!alive()) return;
      if (!opened || opened.ok === false) throw new Error((opened && (opened.error || opened.code)) || '打开阅卷网站失败');
      let cred = null;
      try { cred = await window.api.loadCredential(cfg.siteUrl); } catch (e) { cred = { ok: false }; }
      if (!alive()) return;
      const hasCred = !!(cred && cred.ok);
      let teacherVerify = false;
      let submitted = false, submittedAt = 0, manualShown = false;
      if (hasCred) {
        for (let i = 0; i < 15; i++) {
          await new Promise(r => setTimeout(r, 1000));
          if (!alive()) return;
          st = await siteStatusLite();
          if (!alive()) return;
          if (weeklySiteUsableStatus(st)) { ready = true; flow.usableSeen = true; break; }
          if (await weeklyAdvanceSiteToTaskList(st, flow) && !alive()) return;
          let a = null;
          if (!submitted) { try { a = await window.api.siteAutofillLogin(); } catch (e) { a = null; } if (!alive()) return; }
          if (a && a.ok && a.phase === 'teacher-verify') { teacherVerify = true; break; }
          if (a && a.ok && (a.submitted === true || a.phase === 'filled')) {
            if (!submitted) submittedAt = Date.now();
            submitted = true;
          }
          if (submitted && Date.now() - submittedAt >= 8000 && !manualShown) {
            manualShown = true;
            await weeklyRevealSiteForFlow({ reason: 'login', title: '请确认阅卷网站登录', subtitle: '账号密码已由软件填入；如出现滑块/验证码或登录确认，请在网站窗口完成，进入任务列表后会自动开始写回', badge: '周测自动写回 · 等待登录确认' });
            if (!alive()) return;
          }
        }
      }
      if (!alive()) return;
      if (!ready && !weeklySiteUsableStatus(st)) {
        // 先把受控网站显出来（内嵌面板或已有的悬浮/受控窗口），让老师能亲手登录/过验证。
        if (!manualShown) {
          const badCred = !!(cred && cred.error && /无效|密码|验证码|过期|重新登录|未保存|占位/.test(String(cred.error)));
          const opts = teacherVerify
            ? { reason: 'verify', title: '请完成阅卷网站验证', subtitle: '账号密码已自动填好，请在新弹出的阅卷网站完成滑块/验证码，进入任务列表后会自动写回', badge: '周测自动写回 · 等待老师验证' }
            : { reason: 'login', title: badCred ? '请重新登录阅卷网站' : '请登录阅卷网站', subtitle: badCred ? '保存的凭据未能登录：请在阅卷网站重新输入账号密码并完成验证；登录成功后会自动回写周测成绩' : '请在阅卷网站登录并进入阅卷任务列表；登录成功后会自动写回周测成绩，无需再点主按钮', badge: '周测自动写回 · 等待老师登录' };
          await weeklyRevealSiteForFlow(opts);
          if (!alive()) return;
        }
        toast(teacherVerify ? '账号密码已填好：请在阅卷网站完成滑块/验证码，进入任务列表后会自动写回' : '请在弹出的阅卷网站完成登录；进入任务列表后会自动写回周测成绩', false, 9000);
        const deadline = Date.now() + 10 * 60 * 1000;
        while (alive() && Date.now() < deadline) {
          await new Promise(r => setTimeout(r, 1500));
          if (!alive()) return;
          st = await siteStatusLite();
          if (!alive()) return;
          if (weeklySiteUsableStatus(st)) { ready = true; flow.usableSeen = true; break; }
          if (await weeklyAdvanceSiteToTaskList(st, flow) && !alive()) return;
        }
        if (!alive()) return;
        if (!ready) throw new Error('等待登录/验证确认超时，请重新点击接管');
      }
    }
    if (!alive() || !ready) return;
    // 尾卷阶段沿用同一套登录/验证等待；就绪后不进入分数写回，而是抓下一份尾卷到统一核对页。
    if (_weeklyTakeoverTailNext) {
      wsLoggedIn = true; flow.phase = 'idle'; flow.lastAutoKey = '';
      _weeklyTakeoverTailNext = false;
      try { if (window.api.siteHideWindow) await window.api.siteHideWindow(); } catch (e) {}
      if (!alive()) return;
      await refreshWeeklyParentPlan();
      if (!alive()) return;
      updateStartButton();
      await weeklyTailFetchNext({ afterLogin: true });
      return;
    }
    // 接管成功后紧接着写回；在跨 await 前就切到 writing，避免后台 1.8 秒节拍抢跑成并发周期。
    flow.phase = 'writing'; flow.error = ''; flow.note = ''; flow.lastResult = null; flow.lastAutoKey = '';
    wsLoggedIn = true;
    try { if (window.api.siteHideWindow) await window.api.siteHideWindow(); } catch (e) {}
    if (!alive()) return;
    await refreshWeeklyParentPlan();
    if (!alive()) return;
    updateStartButton();
    toast('已接管阅卷网站，正在把待写回成绩写入智学网…', false, 5000);
    await weeklyRunSiteWriteback();
  } catch (e) {
    const msg = String((e && e.message) || e || '未知错误');
    if (_weeklySiteFlow === flow) { flow.phase = 'idle'; flow.error = msg; flow.note = ''; }
    if (currentSession && String(currentSession.id) === sid && _weeklySiteFlow === flow) {
      updateStartButton();
      toast('接管未完成：' + msg, true, 12000);
    }
  } finally {
    _weeklyTakeoverTailNext = false;
    if (_weeklySiteFlow === flow && flow.phase === 'connecting') {
      flow.phase = 'idle';
      if (currentSession && String(currentSession.id) === sid) updateStartButton();
    }
  }
}
// 周测统一入口的尾卷阶段：每次取网站当前题尚未提交的最后一份留尾卷，落到对应子会话记录里，
// 再交给父任务同一张核对页。记录仍归子会话，抓取只在该子会话作用域内执行，不切当前会话。
let _weeklyTailFetchBusy = false;
async function weeklyTailFetchNext(opts) {
  const flow = weeklyFlowState();
  const sid = flow.sid;
  if (_weeklyTailFetchBusy) { if (!(opts && opts.afterSubmit)) toast('正在读取周测尾卷，请稍候…', false, 3000); return { ok: false, busy: true }; }
  if (!weeklyParentNow()) return { ok: false };
  if (!wsLoggedIn && !(opts && opts.afterLogin)) {
    _weeklyTakeoverTailNext = true;
    await weeklyStartSiteTakeover();
    return { ok: false, connecting: true };
  }
  _weeklyTailFetchBusy = true;
  try {
    // 已在周测统一核对页里判尾卷时，切换下一份全程留在原页：只替换待办快照，
    // 不退出核对、不刷新工作台、也不扫描历史会话。
    const stayInline = weeklyReviewModeNow();
    if (!(opts && opts.planFresh)) await refreshWeeklyParentPlan();
    const p = weeklyParentPlan;
    if (!p || p.ok !== true || !p.enabled || _weeklyParentPlanFor !== sid) { toast('周测进度读取失败，暂时不能进入尾卷', true, 6000); return { ok: false }; }
    const sm = WeeklySiteFlow.summarize(p);
    if (sm.reviewTotal > 0) {
      if (stayInline && weeklyReviewModeNow()) {
        const ok = await refreshWeeklyReview('', { skipParentPlan: true });
        if (ok && weeklyReviewModeNow() && reviewItems.length) { renderReviewItem(); return { ok: true, existing: true, inline: true }; }
        if (weeklyReviewModeNow()) await closeWeeklyReview();
        return { ok: !!ok, existing: true, done: !ok };
      }
      await openWeeklyReviewUnified();
      return { ok: true, existing: true };
    }
    if (!(sm.tailRemaining > 0)) {
      if (stayInline && weeklyReviewModeNow()) {
        const ok = await refreshWeeklyReview('', { skipParentPlan: true });
        if (ok && weeklyReviewModeNow() && reviewItems.length) { renderReviewItem(); return { ok: true, existing: true, inline: true }; }
        if (weeklyReviewModeNow()) await closeWeeklyReview();
        return { ok: !!ok, done: true };
      }
      updateStartButton();
      return { ok: true, done: true };
    }
    const lanes = (Array.isArray(p.lanes) ? p.lanes : [])
      .map(l => ({ lane: l, remaining: Math.max(0, (Number(l.totalPapers) || 0) - (Number(l.collected) || 0) - Math.max(0, Math.floor(Number(l.dedupeDrops) || 0))),
        childId: String((Array.isArray(l.children) && l.children[0]) || '') }))
      .filter(x => x.remaining > 0 && x.childId)
      .sort((a, b) => (Number(a.lane.lane) || 0) - (Number(b.lane.lane) || 0));
    if (!lanes.length) { toast('没有找到可读取的周测尾卷题目，请刷新进度后重试', true, 6000); return { ok: false }; }
    const target = lanes[0].lane;
    // childId 在排队用的包装对象上；lane 本身只有 children 数组。别把两者混用，否则
    // tail-direct-fetch 会丢周测归属，把尾卷错写进父会话的 records。
    const targetChildId = lanes[0].childId;
    let st = await siteStatusLite();
    if (!weeklySiteUsableStatus(st)) {
      if (st && st.ok === true && st.loginPage !== true) {
        try { await weeklyAdvanceSiteToTaskList(st, flow); } catch (e) {}
        await new Promise(r => setTimeout(r, 1400));
        st = await siteStatusLite();
      }
    }
    if (!weeklySiteUsableStatus(st)) {
      wsLoggedIn = false; flow.usableSeen = false;
      // 登录等待完成后会回调 weeklyTailFetchNext；这里先释放忙碌标志，否则回调会直接返回。
      _weeklyTailFetchBusy = false;
      _weeklyTakeoverTailNext = true;
      await weeklyStartSiteTakeover();
      return { ok: false, connecting: true };
    }
    const adapter = (typeof currentSiteAdapter === 'function') ? currentSiteAdapter() : null;
    if (!adapter || adapter.id !== 'zhixue' || typeof adapter.code !== 'function') { toast('周测尾卷目前仅支持智学网阅卷网站', true, 6000); return { ok: false }; }
    const wantQ = String(target.no || '').trim();
    toast(`正在进入第${wantQ}题的尾卷：把网站切到正确题号并读取原卷…`, false, 5000);
    let wr = await window.api.siteEval(adapter.code('clickTask', { targetNo: wantQ })).catch(e => ({ ok: false, error: String((e && e.message) || e) }));
    let clicked = wr && wr.ok ? wr.value : wr;
    if (!clicked || clicked.ok !== true) { toast('切到第' + wantQ + '题阅卷页失败：' + ((clicked && (clicked.error || clicked.code)) || '网站未就绪'), true, 9000); return { ok: false }; }
    let st2 = null;
    for (let i = 0; i < 24; i++) {
      await new Promise(r => setTimeout(r, 300));
      st2 = await siteStatusLite();
      if (st2 && st2.ok === true && st2.ready === true && String(st2.currentQuestionNo || '') === wantQ) break;
    }
    if (!st2 || st2.ok !== true || st2.ready !== true || String(st2.currentQuestionNo || '') !== wantQ) {
      toast(`网站还没停在第${wantQ}题阅卷页，未抓取尾卷（不会把别题的原卷存进本题）`, true, 8000);
      return { ok: false };
    }
    // 等答题图真正加载并稳定，避免刚切题就截到上一题的残影。
    await new Promise(r => setTimeout(r, 600));
    const r = await window.api.tailDirectFetch({ weeklyOwnerId: String(targetChildId || ''), weeklyParentId: sid });
    if (!r || !r.ok) { toast('读取周测尾卷失败：' + ((r && r.error) || '未知错误'), true, 9000); return { ok: false }; }
    if (r.reused && r.record && r.record.siteSubmitted === true && r.record.score != null) {
      toast('网站当前还是刚交过的尾卷，还没自动换到下一份；请等网站换卷后再点主按钮', false, 7000);
      return { ok: false, stale: true };
    }
    await refreshWeeklyParentPlan();
    if (stayInline && weeklyReviewModeNow()) {
      const ok = await refreshWeeklyReview('', { skipParentPlan: true });
      if (ok && weeklyReviewModeNow() && reviewItems.length) {
        renderReviewItem();
        focusWeeklyRubricForCurrent();
        toast('已直接切到下一份尾卷：看原卷填教师分，点「按此分通过」继续', false, 7000);
        return { ok: true, no: r.no, inline: true };
      }
      if (weeklyReviewModeNow()) {
        toast('尾卷已取到，但待办清单暂时没有显示出来；请点右上角主按钮重试', true, 8000);
        return { ok: false, no: r.no };
      }
    }
    const opened = await openWeeklyReviewUnified();
    if (opened === false) toast('尾卷已取到，但打开周测统一核对页失败；请点主按钮重试', true, 8000);
    else toast('周测尾卷已进入统一核对页：看原卷填教师分，点「按此分通过」后自动读下一份', false, 7000);
    return { ok: true, no: r.no };
  } catch (e) {
    toast('读取周测尾卷失败：' + ((e && e.message) || e), true, 9000);
    return { ok: false };
  } finally {
    _weeklyTailFetchBusy = false;
    if (currentSession && String(currentSession.id) === sid) updateStartButton();
  }
}
async function weeklySiteAutoTick() {
  const flow = weeklyFlowState();
  if (flow.phase !== 'idle' || _weeklySiteCycleBusy || !weeklyParentNow() || document.hidden) return;
  const sid = flow.sid;
  if (!weeklyParentPlan || _weeklyParentPlanFor !== sid || weeklyParentPlan.ok !== true || weeklyParentPlan.enabled !== true) return;
  const summary = WeeklySiteFlow.summarize(weeklyParentPlan);
  // 老师手工定分的卷会先把记录变成 rescored（overall.pending=0），但账本中新结果仍可能是
  // pending/writing/unknown；不能因此停止对账写回，否则手工分只留在本机、永远不进来源账本。
  if (!summary.ready || (summary.pending <= 0 && summary.ledgerPending + summary.ledgerWriting + summary.ledgerUnknown <= 0)) return;
  if (!wsLoggedIn) {
    if (Date.now() - (flow.probeAt || 0) < 3000) return;
    flow.probeAt = Date.now();
    const st = await siteStatusLite();
    if (!(currentSession && String(currentSession.id) === sid && _weeklySiteFlow === flow && flow.phase === 'idle')) return;
    if (weeklySiteUsableStatus(st)) {
      wsLoggedIn = true; flow.usableSeen = true; flow.lastAutoKey = ''; updateStartButton();
    } else if (await weeklyAdvanceSiteToTaskList(st, flow)) {
      updateStartButton();
    }
    return;
  }
  const signatureOf = s => [s.pending, s.ledgerPending, s.ledgerWriting, s.ledgerUnknown, s.written, s.ledgerWritten].join(':');
  const sig = signatureOf(summary);
  if (flow.lastAutoKey === sig) return;
  flow.lastAutoKey = sig;
  await weeklyRunSiteWriteback({ auto: true });
  if (currentSession && String(currentSession.id) === sid && _weeklySiteFlow === flow && flow.phase === 'idle') {
    flow.lastAutoKey = signatureOf(WeeklySiteFlow.summarize(weeklyParentPlan));
  }
}

// ===== 周测父任务的状态呈现：只汇总各题子会话，不用旧单题「已批改 0/79」口径 =====
// 所有刷新路径（renderSession / applyLiveStats / refreshStatsInner / 验收通知）最终都调 updateStartButton，
// 由它在 renderTodoBar 之后统一调用本函数覆盖文案；非周测父任务直接返回，不碰任何 DOM。
let _weeklySummaryPaintKey = '';
// 周测父任务回归原版工作台观感：六格 KPI、进度条、题目/抽检说明沿用单题工作台标签与排版，
// 只把数值换成各题合计；原先的绿色「周测各题独立进度」框不再显示（该元素仍保留给 renderWeeklyParentSummary 取计划）。
function paintWeeklyParentChrome() {
  const box = $('weeklySummary');
  if (!weeklyParentNow()) {
    _weeklySummaryPaintKey = '';
    if (box) box.hidden = true;
    return;
  }
  if (box) { box.hidden = true; box.textContent = ''; }
  const sid = String((currentSession && currentSession.id) || '');
  const plan = (_weeklyParentPlanFor === sid && weeklyParentPlan) ? weeklyParentPlan : null;
  const badPlan = !!(plan && plan.ok === false);
  const readyPlan = !!(plan && plan.ok === true && plan.enabled === true && Array.isArray(plan.lanes) && plan.lanes.length > 0);
  const setT = (id, t) => { const el = $(id); if (el) el.textContent = String(t); };
  const partsEl = $('mTodoParts');
  // 原版静态标签：父任务可能被原版 renderSession 按旧单题阶段改成「已收集 / 均分(未判)」等，这里一律还原。
  setT('mTotalLabel', '总份数');
  setT('mDoneLabel', '已批改');
  setT('mTodoLabel', '待批改');
  setT('mAvgLabel', '五题总分均分');
  setT('mCheckLabel', '抽检');
  setT('mHardLabel', '需要老师判分');
  setT('dashItemsLabel', '本次题目');
  setT('dashAuditLabel', '抽检强度');
  if (!readyPlan) {
    // 刚切进周测父任务、IPC 还没回来（或失败）时先把旧单题的 79 份/0 份盖成读取态，避免闪错数字。
    for (const id of ['mTotal', 'mDone', 'mTodo', 'mAvg', 'mCheck', 'mHard']) setT(id, badPlan ? '—' : '…');
    if (partsEl) { partsEl.hidden = true; partsEl.textContent = ''; }
    setT('dashItems', '…');
    setT('dashSub', sessionTaskLabel(currentSession) + (badPlan ? ' · 周测进度读取失败' : ' · 正在读取周测进度…'));
    setT('progressTxt', badPlan ? ('周测进度读取失败：' + (plan.error || '未知错误') + '（点主按钮重试）') : '正在读取周测各题进度…');
    if ($('progressBar')) $('progressBar').style.width = '0%';
    if ($('etaChip')) $('etaChip').hidden = true;
    if ($('offlineEta')) $('offlineEta').hidden = true;
    const none = $('todoNone');
    if (none) { none.hidden = false; none.textContent = badPlan ? '周测进度读取失败：点右边主按钮重试，不会改任何数据' : '正在读取周测各题进度…'; }
    const offline = $('todoOffline'); if (offline) { offline.hidden = true; offline.textContent = ''; offline.title = ''; }
    return;
  }
  const lanes = plan.lanes;
  const overall = plan.overall || {};
  // 老师已确认删除的重影卷不再计入有效总份数，否则“已批改+待批改”会多出一份，
  // 且与主按钮的剩余尾卷数不一致。
  const sumTotal = lanes.reduce((a, l) => a + Math.max(0, (Number(l.totalPapers) || 0) - Math.max(0, Math.floor(Number(l.dedupeDrops) || 0))), 0);
  const scored = Math.max(0, Number(overall.scored) || 0);
  const reviewCounts = plan.review && plan.review.counts ? plan.review.counts : null;
  const hard = reviewCounts ? Math.max(0, Number(reviewCounts.hard) || 0) : Math.max(0, Number(overall.undecided) || 0);
  const reviewTodoTotal = reviewCounts
    ? ['hard', 'recheck', 'audit', 'tail'].reduce((a, k) => a + Math.max(0, Number(reviewCounts[k]) || 0), 0)
    : hard;
  const pendingWrite = Math.max(0, Number(overall.pending) || 0);
  const written = Math.max(0, Number(overall.written) || 0);
  let ledgerInfo = { ledgerPending: 0, ledgerWriting: 0, ledgerUnknown: 0 };
  try {
    if (typeof WeeklySiteFlow === 'object' && WeeklySiteFlow && typeof WeeklySiteFlow.summarize === 'function') ledgerInfo = WeeklySiteFlow.summarize(plan);
  } catch (e) {}
  const reconcileCount = Math.max(0, Number(ledgerInfo.ledgerUnknown) || 0);
  // 待老师定分(hard)的卷不能混进写回数：这里只把仍是已判记录对应的有效账本项算作待写回。
  const pendingAction = Math.max(
    0,
    (Number(ledgerInfo.ledgerPending) || 0) + (Number(ledgerInfo.ledgerWriting) || 0),
    pendingWrite - Math.min(pendingWrite, reconcileCount)
  );
  const writeTotal = written + pendingWrite;
  const writeProgress = writeTotal > 0 ? ` · 已写回 ${written}/${writeTotal}` : '';
  // 老师口径（2026-12-30）：父页「已批改」按网站已确认录入的卷计算，包含本次可回读的写回卷
  // 和采集时网站已确认的零分卷（collect-zero）。尚未录入的 graded 卷单列待写回，不能叫已批改。
  const enteredRaw = Number(overall.entered);
  const entered = Number.isFinite(enteredRaw) ? Math.max(0, enteredRaw) : Math.max(0, scored - pendingWrite);
  const todo = Math.max(0, sumTotal - entered);
  // 周测看板均分：五道题的最终得分合计再对“五题均有成绩”的学生求均分，
  // 不把 5 道题的分数混在一起求单题均分；待录入的题不按缺考 0 分压低总分。
  const enteredAvg = overall.enteredTotalAvgScore;
  const avgText = (enteredAvg != null && Number.isFinite(Number(enteredAvg))) ? Number(enteredAvg).toFixed(1) : '—';
  const checkedNow = Math.max(0, Number((currentView && currentView.auditSampled) || 0));
  // 周测父页的 review.counts.tail 才是真正的待核尾卷；不能用“总待批改 - 难卷 - 待回写”
  // 反推，否则 AI 尚未判的题会全部被显示成“待核尾卷”（实测 425 份）。
  const tailLeft = reviewCounts
    ? Math.max(0, Number(reviewCounts.tail) || 0)
    : Math.max(0, todo - hard - pendingWrite);
  // 后台过卷期间按普通单题采集期口径显示：已收集/待收集/均分(未判)，进度条走收集进度，
  // 并把当前题已收份数实时合入，而不是等整题收齐才动一次数字。
  const bgMine = !!(weeklyBgStatus && weeklyBgStatus.running && weeklyBgStatus.parentId === sid);
  const collectLanes = lanes.map(l => {
    let collected = Math.max(0, Number(l.collected) || 0);
    let target = Math.max(0, Number(l.target) || 0);
    const total = Math.max(0, Number(l.totalPapers) || 0);
    let keepTail = Math.max(0, Number(l.keepTail) || 0);
    if (bgMine && String(l.no) === String(weeklyBgStatus.no)) {
      collected = Math.max(collected, Math.max(0, Number(weeklyBgStatus.collected) || 0));
      if (Number(weeklyBgStatus.target) > 0) target = Math.max(0, Number(weeklyBgStatus.target) || 0);
      if (Number(weeklyBgStatus.keepTail) > 0) keepTail = Math.max(0, Number(weeklyBgStatus.keepTail) || 0);
    }
    if (target > 0) collected = Math.min(collected, target);
    return { no: l.no, collected, target, total, keepTail };
  });
  const sumCollectTarget = collectLanes.reduce((a, l) => a + l.target, 0);
  const sumCollected = collectLanes.reduce((a, l) => a + l.collected, 0);
  const sumKeepTail = collectLanes.reduce((a, l) => a + l.keepTail, 0);
  // 尚未过卷的普通卷与配置要保留的尾卷是两回事：前者是待收集，后者才是留尾。
  // 重启后后台采集状态可能已丢失，但仍应按“已收数”拆开显示，不能把全部未收集卷都叫留尾。
  // 直接用每题的目标减已收数：人工确认删除的重影卷只降低该题有效目标，
  // 不能因为它仍占原始 totalPapers 就永久显示“待收集 1”。
  const pendingCollect = collectLanes.reduce((sum, lane) => sum + Math.max(0, lane.target - lane.collected), 0);
  const allLanesReady = lanes.length > 0 && lanes.every(l => l.ready === true);
  const collectingBg = bgMine && !allLanesReady;
  const curCollect = collectLanes.find(l => String(l.no) === String(weeklyBgStatus.no))
    || collectLanes.find(l => l.target > 0 && l.collected < l.target) || collectLanes[0] || null;
  if (collectingBg) {
    const todoCollect = Math.max(0, sumCollectTarget - sumCollected);
    setT('mDoneLabel', '已收集');
    setT('mTodoLabel', '待收集');
    setT('mAvgLabel', '均分(未判)');
    setT('mTotal', sumTotal);
    setT('mDone', sumCollected);
    setT('mTodo', todoCollect);
    setT('mAvg', '—');
    setT('mCheck', checkedNow);
    setT('mHard', 0);
    if (partsEl) { partsEl.textContent = `留尾 ${sumKeepTail}`; partsEl.hidden = false; }
    setT('dashItems', lanes.map(l => `第${l.no}题`).join('、'));
    const curNote = curCollect ? `周测第${curCollect.no}题：已收 ${curCollect.collected}/${curCollect.target} 份（留尾 ${curCollect.keepTail}）` : '';
    setT('dashSub', [sessionTaskLabel(currentSession), '收集中', `已收集 ${sumCollected}/${sumCollectTarget} · 待收集 ${todoCollect}`, curNote].filter(Boolean).join(' · '));
    if ($('progressBar')) $('progressBar').style.width = (sumCollectTarget > 0 ? Math.round(Math.max(0, Math.min(1, sumCollected / sumCollectTarget)) * 100) : 0) + '%';
    setT('progressTxt', `收集中 ${sumCollected}/${sumCollectTarget} · 只下载不判分 · 到留尾点分8路判分`);
    if ($('progressTxt')) $('progressTxt').title = `周测逐题过卷：合计已收集 ${sumCollected}/${sumCollectTarget} 份${curNote ? '；' + curNote : ''}。只下载不判分，收齐各题后按题分路判分。`;
    const etaHtml = todoCollect > 0
      ? `正在收集原卷 · 待收集 ${todoCollect} 份（只下载不判分，收集完成再分8路判分）`
      : '收集完成 · 待分8路判分';
    if ($('etaChip')) { $('etaChip').textContent = etaHtml; $('etaChip').title = '周测逐题收集：每份落盘后立即更新进度'; $('etaChip').hidden = false; }
    if ($('offlineEta')) { $('offlineEta').textContent = etaHtml; $('offlineEta').title = '周测逐题收集：每份落盘后立即更新进度'; $('offlineEta').hidden = false; }
    const none = $('todoNone');
    if (none) { none.hidden = false; none.textContent = curNote ? `正在收集周测原卷：${curNote}；收齐后自动进入下一题` : '正在收集周测原卷：按题顺序逐题过卷'; }
    const offline = $('todoOffline');
    if (offline) { offline.hidden = false; offline.textContent = `正在收集原卷 · 已收集 ${sumCollected}/${sumCollectTarget} · 待收集 ${todoCollect}`; offline.title = '周测逐题收集进度合计'; }
    return;
  }
  setT('mTotal', sumTotal);
  setT('mDone', entered);
  setT('mTodo', todo);
  setT('mAvg', avgText);
  setT('mCheck', checkedNow);
  setT('mHard', hard);
  if (partsEl) {
    const parts = [];
    if (hard > 0) parts.push(`需要老师判分 ${hard}`);
    if (pendingAction > 0) parts.push(`待写回 ${pendingAction}`);
    if (reconcileCount > 0) parts.push(`待自动写回 ${reconcileCount}`);
    if (pendingCollect > 0) parts.push(`待收集 ${pendingCollect}`);
    if (sumKeepTail > 0) parts.push(`留尾 ${sumKeepTail}`);
    if (tailLeft > 0) parts.push(`待核尾卷 ${tailLeft}`);
    partsEl.textContent = parts.join(' + ');
    partsEl.hidden = !parts.length;
  }
  setT('dashItems', lanes.map(l => `第${l.no}题`).join('、'));
  const statusText = todo <= 0 ? '批改完成' : '待继续批改';
  setT('dashSub', [sessionTaskLabel(currentSession), statusText, `已批改 ${entered}/${sumTotal} · 待批改 ${todo} · 需要老师判分 ${hard}`].filter(Boolean).join(' · '));
  if ($('progressBar')) $('progressBar').style.width = (sumTotal > 0 ? Math.round(Math.max(0, Math.min(1, entered / sumTotal)) * 100) : 0) + '%';
  setT('progressTxt', `已批改 ${entered}/${sumTotal} · 待批改 ${todo} · 需要老师判分 ${hard}${writeProgress}`);
  if ($('progressTxt')) $('progressTxt').title = `已批改 ${entered}/${sumTotal}：网站已确认录入分数的卷，含本次写回并回读确认 ${written} 份、采集时网站已确认的零分卷 ${Math.max(0, entered - written)} 份。已出分共 ${scored} 份${pendingAction > 0 ? `，其中待写回 ${pendingAction} 份` : ''}${reconcileCount > 0 ? `；待自动写回 ${reconcileCount} 份（普通 AI 已判成绩不需要老师判分，自动核对后直接写回；不会重复提交）` : ''}。待批改 ${todo}：需要老师判分 ${hard} 份，不会自动写回网站${pendingCollect > 0 ? `；还有 ${pendingCollect} 份尚未过卷收集` : ''}${sumKeepTail > 0 ? `；按配置保留留尾 ${sumKeepTail} 份` : ''}${tailLeft > 0 ? `；待核尾卷 ${tailLeft} 份` : ''}。`;
  // 后台采集（隐藏子窗口）正在逐题过卷时，把当前题进度补在副标题与进度文字后面。
  const bgNote = (weeklyBgStatus && weeklyBgStatus.running && weeklyBgStatus.parentId === sid && weeklyBgStatus.text) ? weeklyBgStatus.text : '';
  if (bgNote) {
    setT('dashSub', [sessionTaskLabel(currentSession), statusText, `已批改 ${entered}/${sumTotal} · 待批改 ${todo} · 需要老师判分 ${hard}`, bgNote].filter(Boolean).join(' · '));
    setT('progressTxt', `已批改 ${entered}/${sumTotal} · 待批改 ${todo} · 需要老师判分 ${hard}${writeProgress} · ${bgNote}`);
  }
  if ($('etaChip')) $('etaChip').hidden = true;
  if ($('offlineEta')) $('offlineEta').hidden = true;
  const none = $('todoNone');
  if (none) {
    none.hidden = false;
    const onlyHard = !!(reviewCounts && hard > 0 && !(Number(reviewCounts.recheck) || 0) && !(Number(reviewCounts.audit) || 0) && !(Number(reviewCounts.tail) || 0));
    none.textContent = reviewTodoTotal > 0
      ? (onlyHard
        ? `有 ${hard} 份需要老师判分，不会自动写回智学网；${reconcileCount > 0 ? `另有 ${reconcileCount} 份普通 AI 已判成绩不需要老师判分，正在自动核对并直接写回；` : ''}${pendingCollect > 0 ? `还有 ${pendingCollect} 份尚未过卷收集；` : ''}${sumKeepTail > 0 ? `按配置保留留尾 ${sumKeepTail} 份；` : ''}点右边主按钮在同一张核对页逐份看原卷判分`
        : `有 ${reviewTodoTotal} 份周测待办（需要老师判分、二评、抽检、尾卷）待你处理；其中 ${hard} 份需要老师判分，不会自动写回；点右边主按钮在统一核对页逐份看`)
      : tailLeft > 0
        ? `还有 ${tailLeft} 份周测留尾卷待核对；点右边主按钮读取当前尾卷，在同一张统一核对页逐份看原卷填分，不用切子会话`
        : '没有要你动手的，点右边主按钮继续批改就行';
  }
  const offline = $('todoOffline');
  if (offline) {
    const bits = [];
    if (writeTotal > 0) bits.push(`已写回 ${written}/${writeTotal}`);
    if (pendingAction > 0) bits.push(`待写回 ${pendingAction}`);
    if (reconcileCount > 0) bits.push(`待自动写回 ${reconcileCount}`);
    if (hard > 0) bits.push(`需要老师判分 ${hard}`);
    if (reviewTodoTotal === 0 && tailLeft > 0) bits.push(`待核尾卷 ${tailLeft}`);
    const lanesN = Number(((currentSession.config || {}).offline || {}).lanes) || 8;
    offline.hidden = false;
    offline.textContent = `离线 ${lanesN} 路 · ` + (bits.length ? bits.join(' · ') : 'AI 队列空');
    offline.title = `周测各题合计：已出分 ${scored} 份、已确认写回 ${written} 份、待写回 ${pendingAction} 份、待自动写回 ${reconcileCount} 份（普通 AI 已判成绩不需要老师判分，自动核对后直接写回）、需要老师判分 ${hard} 份（只在统一核对页看原卷定分，不会自动写回网站）。实际判分/写回仍在各题子会话自己的目录里。`;
  }
}

// 周测父任务只汇总不判卷：WB 子代理把结果写进各题的 p1/result.jsonl 后，仍要软件自己把它们入账。
// 工作台停留在周测父任务时每 5 秒静默调用一次 weekly-pool-poll（只入账，不做任何网站写回/回评/盘点；主进程自带单飞锁）。
let _weeklyPoolPollBusy = false;
async function weeklyPoolPollTick() {
  if (_weeklyPoolPollBusy || document.hidden || !weeklyParentNow() || !window.api.weeklyPoolPoll) return;
  const sid = String((currentSession && currentSession.id) || '');
  _weeklyPoolPollBusy = true;
  try {
    let res = null;
    try { res = await window.api.weeklyPoolPoll({ parentId: sid }); } catch (e) { res = null; }
    // 忙/暂时失败：下一轮静默重试，不刷屏；真正的未归档/损坏由后台记录和主进程日志承接。
    if (!res || res.ok !== true) return;
    if (!currentSession || currentSession.id !== sid) return;
    await refreshWeeklyParentPlan();
    if (!currentSession || currentSession.id !== sid) return;
    updateStartButton();
  } finally { _weeklyPoolPollBusy = false; }
}

function nextAction() {
  const v = currentView || {};
  const wAct = weeklyParentAct();
  if (wAct) return wAct;
  // 网站记录已经超出本机可归属的范围：两本账没核清之前，不继续按“本机还剩 N 份尾卷”催录。
  const ledgerIssue = ledgerIssueOf(v);
  if (ledgerIssue) return { kind: 'ledger-blocked', n: ledgerIssue.unattributedSite, siteRemaining: ledgerIssue.siteRemaining };
  // 二评已判满但网站回评还没写完时，即使会话已被标成 done，也不能直接跳到下一题。
  const offLeft = v.offline || {};
  if (v.secondRecheck && Number(offLeft.waitingRescore || 0) > 0) return { kind: 'rescore', n: Number(offLeft.waitingRescore || 0) };
  // 【完成态先于收集阶段】首评→尾卷→回评写网站都完成后，会话可能还留着
  // offlinePhase=dispatched/ready（切题、续跑、或老师手工补分后不会自动清）。
  // 这些阶段分支在下面只看 passed/done，会把“89 份真分全部完成”重新解释成
  // “已判满 89，等切尾卷”。完成态必须先收口，否则完成后的按钮永远点不到下一题。
  // 只有离线队列确实静止（没有在派/在判/待定/待回评）且全部已回写，才认完成，
  // 避免批改仍在进行时抢跑。
  const offStillActive = Number(offLeft.wait || 0) + Number(offLeft.sent || 0)
    + Number(offLeft.graded || 0) + Number(offLeft.undecided || 0)
    + Number(offLeft.waitingRescore || 0);
  const offlineFinal = !offLeft.enabled
    || (offStillActive === 0 && Number(offLeft.rescored || 0) >= Number(v.total || 0));
  if (!v.archived && allWorkDone(v) && offlineFinal) return examContinueOrDone();
  // F283（1期 collectFirst）：收集模式到留尾点后不进尾卷、不收工——按钮显示「收集完成·待派8路」并待命。
  if (collectFirstOn() && !v.archived && v.phase !== 'done') {
    const extBase = Math.max(0, Number((cfg && cfg.siteExternalRead) || 0));
    const totalN = Number(v.total) || 0;
    const passedN = Number(v.passed) || 0;
    const cap = Math.max(0, totalN - offlineKeepTail() - extBase);
    if (totalN <= 0) {
      // 分发量还没读出来：不猜、不跳过，按钮可点重试并显示等待原因
      return { kind: 'collect-feeding', n: 0, done: passedN, waitTotal: true };
    }
    if (cap <= 0) {
      // 分发量全部属于留尾/外部已阅，没有可占位卷了
      if (passedN > 0) return { kind: 'collected', n: passedN };
      return { kind: 'collect-ready', n: 0, noCollect: true };
    }
    if (passedN >= cap) return { kind: 'collected', n: cap };
    // 登录/继续任务只到任务列表待命，尚未点主按钮时不能写成“收集中”。
    // 收集循环实际在跑（running=true）才显示实时收集进度。
    return { kind: 'collect-feeding', n: cap, done: passedN, idle: !running };
  }
  // F284（2期 判满先待命）：dispatched 阶段8路判满（done 达到收集上限）→ 按钮显示"待命切尾卷"，
  // 老师手动点一下才关收集模式、进尾卷（老师定的"判满先待命"，不自动切）。
  // F309：2期判满目标=1期实际收集数(total-keepTail-外部基线)，外部卷没被收集、不会判，
  // 不扣基线会永远差外部那几份判不满、卡在"8路判分中"。
  const extBaseAction = Math.max(0, Number((cfg && cfg.siteExternalRead) || 0));
  if (collectReady() && !v.archived && v.phase !== 'done') {
    const totalN = Number(v.total) || 0;
    const passedN = Number(v.passed) || 0;
    const cap = Math.max(0, totalN - offlineKeepTail() - extBaseAction);
    // 判分目标以本地实际收集到的份数为准，避免网站已阅/外部卷或分发量中途变动把目标改歪
    const target = passedN > 0 ? passedN : cap;
    // 8路已经全部判完并回写后，collectReady 只是收集阶段的残留标记，
    // 不能让主按钮永远停在“8路已判满/点此切尾卷”。继续走下面的尾卷/核对入口。
    const off = v.offline || {};
    const offlineGradedAll = !!off.enabled && target > 0
      && Number(off.sent || 0) === 0 && Number(off.wait || 0) === 0
      && (Number(off.graded || 0) + Number(off.undecided || 0) + Number(off.rescored || 0)) >= target;
    if (!offlineGradedAll) {
      return { kind: 'collect-ready', n: target, ...(target <= 0 ? { noCollect: true } : {}) };
    }
  }
  if (collectDispatched() && !v.archived && v.phase !== 'done') {
    const totalN = Number(v.total) || 0;
    const passedN = Number(v.passed) || 0;
    const cap = Math.max(0, totalN - offlineKeepTail() - extBaseAction);
    const target = passedN > 0 ? passedN : cap;
    const dn = Number(v.done) || 0;
    if (target > 0 && dn >= target) return { kind: 'collect-ready', n: target };
    // F343：网站已全判完 (siteDone>=total) 时，即使本地 done 没判满，也不能再显示「8路判分中」——
    // 落到下面的 siteAllWithGap → reconcile（核对回评表补分+判难卷）。
    const sdNow = Number(v.siteDone) || 0;
    const siteFinished = totalN > 0 && sdNow >= totalN;
    if (target <= 0) return { kind: 'collect-ready', n: 0, noCollect: true };
    if (!siteFinished) {
      // 收集模式只收 target 份（total - 留尾），网站已阅会停在 target，不能等 siteDone>=total。
      // 离线判分全部回齐（graded+undecided>=target，且 sent/wait=0）后，v.done 仍要等回评才增长；
      // 此处直接放行到「核对回评表」，不要在主按钮上卡成 collect-running。
      const off = v.offline || {};
      const offlineGradedAll = !!off.enabled && target > 0
        && Number(off.sent || 0) === 0 && Number(off.wait || 0) === 0
        && (Number(off.graded || 0) + Number(off.undecided || 0) + Number(off.rescored || 0)) >= target;
      if (v.secondRecheck && !window.__secondComplete) return { kind: 'second-enter', n: 0 };
      if (offlineGradedAll) {
        // 首评必须覆盖整道题：难卷、抽检、尾卷全部有分之后，才能进二评。
        // 之前这里直接返回 reconcile，77 份主批一判完就抢跑二评，把剩余 12 份尾卷晾在一边。
        if (!window.__secondComplete && !v.secondRecheck) {
          const auditLeftEarly = Number((v.auditPool || []).length || 0) || Number(v.pendingAudit || 0);
          if (auditLeftEarly > 0) {
            const qa = tailQueueAction();
            if (qa) return qa;
            return { kind: 'review', n: auditLeftEarly, audit: true, auditNos: v.auditPool || [] };
          }
          const preSecond = tailQueueAction();
          if (preSecond) return preSecond;
        }
        // 二评已判满且没有待定卷时，不能再回 reconcile（那里会提示“没有待判的卷”后原地打转）。
        // 还有回评没写回网站就继续写；全部写完才交给下一题/完成。
        const pending2 = Number(v.hard || 0) + Number(v.pending || 0) + Number(v.recheckTodo || 0)
          + Number(v.pendingJudgement || 0)
          + (typeof secondPendingInfo === 'function' ? secondPendingInfo().n : 0);
        // 第一遍判完/录完仍交给“核对回评表并进入二评”；不能把主按钮改成“继续下一题”。
        // 切换题目由独立按钮（进入任意题）负责，主按钮始终保留回评入口。
        return { kind: 'reconcile', n: 0 };
      }
      return { kind: 'collect-running', n: target, done: dn,
        waitingStart: !apiModeNow() && !collectStartFlagOn, interrupted: !!collectInterrupted };
    }
    // siteFinished=true：不return，继续往下走到核对/难卷入口。
  }
  // F249（老师 19:22 审查「不符合时期的闸」）：一评判完（done>=total、未归档、非done）后
  // 就是「表单期」——下面那些 gate/抽检/难卷/定分闸都是判卷期的，若还有残留值不该再挡
  // 回评表单入口。把判完判断提到所有判卷期闸门之前（尾卷暂停期仍优先：那是判卷尾巴）。
  const totalN = Number(v.total || 0);
  const doneN = Number(v.done || 0);
  const siteDoneN = Number(v.siteDone || 0);
  const doneAll = totalN > 0 && doneN >= totalN;
  // F264（老师 23:50「已阅要以网站最优先」+「走回评比对补分」）：
  // 网站已阅已到总份数（如826/826），但本地因0分占位只算了743——这83份缺口正是回评表要补的。
  // 这种情况直接进"核对回评表"，不被尾卷暂停/尾卷直判抢走（那两条是逐份看原卷，不是补占位）。
  const siteAllWithGap = totalN > 0 && siteDoneN >= totalN && doneN < totalN;
  if ((doneAll || siteAllWithGap) && !v.archived && v.phase !== 'done') {
    if (!siteAllWithGap && atTailPause()) { const tailAct = tailQueueAction(); if (tailAct) return tailAct; }
    return { kind: 'reconcile', n: 0 };
  }
  // 尾卷暂停期：固定「核对卷 → 难卷 → 尾卷」，先于通用闸门/待办顺序。
  // 这一段网站已经不再给新卷了，老师要过的就是这三类，不用再看同步/复核那套优先级。
  // 注意这里**不受 skipTestTodo 影响**：测试版以前把难卷整个藏掉，
  // 到尾卷就只剩「继续批改」，老师根本找不到定分入口（2026-12-03 08:06 问的就是这个）。
  // F128（2026-12-07 23:10，老师定「主按钮显示顺序也要是核对→难卷→尾卷」）：
  // 这一段必须放在 gradeSessionDown 之前。F102 加 gradeSessionDown 时尾卷还靠会话判卷，
  // F119 改成一评收工、会话靠点核对按钮唤醒后，尾卷期会话心跳本就是停的 → gradeSessionDown
  // 恒为真 → 主按钮永远显示「复制指令（唤醒）」、盖掉三类顺序；openNextTailQueue 拿到
  // agentdown 也不跳。唤醒入口在尾卷期三类按钮统一处理（mainAction F131 块 batch3MarkStart+wakeWb），
  // 所以这里让三类优先不会丢唤醒，反而才是老师要的顺序。
  if (atTailPause() && !v.archived && v.phase !== 'done') {
    const tailAct = tailQueueAction();
    if (tailAct) return tailAct;
  }
  // 评分会话掉线且缓冲顶满（非尾卷）：任何「继续批改」都点不动。
  if (gradeSessionDown) return { kind: 'agentdown', ...gradeSessionDown };
  // 老师 2026-11-30：演练测试里抽检卷/难卷不算进测试，不能拿它们把主按钮占住。
  // 正式版完全不变，继续按闸门处理。
  const skipTestTodo = !!v.testMode;
  // 只有拦截闸门抢主按钮；抽检池是攒着的，不占主按钮。
  // 测试版只跳过「难卷闸门」（难卷不算进测试），尾卷的一卷一阅仍照常要老师确认。
  const gate = v.gate || {};
  const skipThisGate = skipTestTodo && gate.type === 'hard';
  const gateLeft = (!skipThisGate && gateBlocking()) ? ((gate.unresolved || []).length) : 0;
  if (gateLeft) return { kind: 'review', n: gateLeft, tail: gate.type === 'tail' };
  // 老师 2026-12-02 09:04：收尾阶段只剩抽检待核对卷时，主按钮直接进核对页。
  // 以前的串行优先级会让 recheck/blocker 抢在核对前面，老师明明只想核卷却被叫去复核。
  // 现在核对优先：核对页是老师的活，复核/同类卷交给子代理并行做（见 mainAction）。
  const checkLeft = Number(v.pending || 0);
  const allGraded = Number(v.todo || 0) <= Number(v.hard || 0) || Number(v.offline && v.offline.graded) === 0;
  if (checkLeft > 0 && allGraded) return { kind: 'review', n: checkLeft };
  // 离线判分这一轮收尾时，把「难卷 + 新意见」合成主按钮的待办入口。
  // 以前它们只出现在底部 toast 里，老师找不到入口；主按钮还写着「继续批改」，
  // 一点又被 tail blocker 弹回来，像卡住一样。
  const off = v.offline || {};
  const offlineIdle = !off.enabled || ((Number(off.wait) || 0) + (Number(off.sent) || 0) + (Number(off.graded) || 0) === 0);
  if (offlineIdle) {
    const hardN = skipTestTodo ? 0 : Number(v.pendingJudgeBlocking || 0);
    const fbN = skipTestTodo ? 0 : Number(v.feedbackPending || 0);
    if (hardN + fbN > 0) return { kind: 'blocker', n: hardN + fbN, hardN, fbN };
  }
  const judge = Number(v.pendingJudgement || 0);
  if (judge && !skipTestTodo) {
    // 离线并行批改判不了的那几份，网站已经交过 0 分，不会卡住换卷：
    // 卷子还没过完就先让位给「继续批改」，等过完卷（todo 归零）再一起催老师定分。
    const stillGrading = offlineOn() && Number(v.todo || 0) > 0;
    const hard = stillGrading ? Number(v.pendingJudgeBlocking || 0) : judge;
    if (hard) return { kind: 'judge', n: hard };
  }
  // F244/F249：判完的 reconcile 入口已提到函数开头（表单期优先于判卷期闸门）。
  // 老会话：二评批次已建但 total 读不到（走不到开头那段）仍给进二评入口。
  // F289：二评已判满且无待定卷 → 不再给 second-enter（那会点进去提示"没有待判的卷"卡住老师），
  // 让流程走到 done/归档；只有二评还在判或还有待定卷时才占主按钮。
  if (v.secondRecheck && !v.archived && v.phase !== 'done' && !window.__secondComplete) {
    return { kind: 'second-enter', n: 0 };
  }
  // 二评已经全部应用后，主按钮明确提供“再次二评”。复用历史任务的原入口：
  // 只重建二评批次，不重走一评、不动网站分数；抽检核对仍走“核对抽检卷”。
  if (v.secondRecheck && window.__secondComplete && !v.archived && v.phase !== 'done') {
    return { kind: 'second-again', n: 0 };
  }
  // 日常同类卷复核仍是后台活（老师 12-03 口径），不占主按钮；只有二评批次（secondRecheck）占。
  // 判例被老师改过、旧结论还没重判：这一步必须排在同步前面，
  // 否则会把按旧口径判出来的分直接写回网站。
  const stale = Number(v.caseStale || 0);
  if (stale) return { kind: 'relearn', n: stale };
  // 老师 2026-12-03 21:00：同步按钮删掉——AI 卷改分（一评/三评）已直接回评、
  // 老师卷不写网站、驳回/撤回已删，没有「等老师点同步」的场景。
  // syncPending 若还有残留（老会话），不再占主按钮，由后台回评自行消化。
  // F291：本任务已 done 但网站又追加了卷 → 主按钮给「继续批改」入口（老师确认后才续）。
  // 排在 done 前面；老师不点就一直是 done 态，绝不自动改 phase。
  if (v.phase === 'done' && resumeExtraPapers > 0) {
    return { kind: 'resume-task', n: resumeExtraPapers };
  }
  if (v.phase === 'done' || allWorkDone(v)) return examContinueOrDone();
  return { kind: 'grade', n: Number(v.todo || 0) };
}

// 同一场考试的多道题：当前题收工后主按钮不退回“新建任务”，而是继续同场下一题。
// 仅在真正完成的态询问网站适配器；老站点/无适配器仍按原逻辑。
function examContinueOrDone() {
  const v = currentView || {};
  // 同题收工闸：整题没完成（含尾卷未收/未判）就绝不提供切换下一题。
  if (Number(v.total || 0) > 0 && (Number(v.done || 0) < Number(v.total || 0) || tailLeftTotal() > 0)) {
    const tailAct = tailQueueAction();
    if (tailAct) return tailAct;
    return { kind: 'grade', n: Math.max(1, Number(v.todo || 0)) };
  }
  // 主按钮固定保留“核对回评表并进入二评”。切换下一题/任意题由顶部独立按钮负责，
  // 不能再把主按钮偷换成“继续下一题”（否则老师没有核对回评表的入口）。
  if (!v.archived && v.phase !== 'done') return { kind: 'reconcile', n: 0 };
  return { kind: 'done', n: 0 };
}

let examAdvanceBusy = false;
let examResumeTimer = null;
// 切换题目 = 进入一个全新的任务阶段。尾卷/回评/旧题已阅量都是上一题的全局运行态，
// 不能带进下一题；否则 reviewTailMode/tailDirectLoop 会一直占着站点，旧 siteReadCountHint
// 还会被 noteSiteSubmitted 从 86 继续加，让收集循环误以为已经收满而停下。
function resetQuestionRuntimeState() {
  reviewItems = [];
  reviewIndex = 0;
  reviewSeq = 0;
  // 切题即结束上一题的全部尾卷阶段：清空独占/共享租约、作废旧 token、计数归零。
  TailLease.reset();
  tailPrefetch = null;
  tailPrefetchBusy = false;
  offlineTailMode = false;
  offlineDeadSince = 0;
  siteAllDone = false;
  noNewPaperReloginDone = false;
  siteReadCountHint = -1;
  siteTotalHint = 0;
  allowNextSiteRead = true;
  lastTaskListSync = Date.now();
}
async function continueExamNextQuestion(targetNo) {
  if (examAdvanceBusy) return;
  examAdvanceBusy = true;
  const manualNo = targetNo != null ? String(targetNo).replace(/[^0-9]/g, '') : '';
  const manual = !!manualNo;
  const stopWaitingLogin = () => {
    if (examResumeTimer) { try { clearInterval(examResumeTimer); } catch (e) {} examResumeTimer = null; }
  };
  try {
    if (!currentSession || !currentView || currentView.archived) { toast('当前没有可继续的考试任务', true); return; }
    if (!manual && (Number(currentView.done || 0) < Number(currentView.total || 0) || tailLeftTotal() > 0)) {
      toast('当前题还没全部完成（还有尾卷/未判卷），先完成当前题再切换下一题', true, 8000);
      return;
    }
    const adapter = currentSiteAdapter();
    if (!adapter) { toast('当前任务没有可用的站点适配器，请新建任务', true); return; }
    let st = await window.api.siteReadStatus().catch(() => null);
    if (SiteStage.needsLogin(st)) {
      try { await openSiteForTeacherView(); } catch (e) {}
      try { await window.api.siteAutofillLogin(); } catch (e) {}
      toast(manual ? `请先在智学网页面完成验证并登录；登录后软件会自动接着切换到第 ${manualNo} 题` : '请先在智学网页面完成验证并登录；登录后软件会自动接着切到下一题', false, 10000);
      stopWaitingLogin();
      examResumeTimer = setInterval(async () => {
        const s = await window.api.siteReadStatus().catch(() => null);
        if (SiteStage.isLoggedIn(s)) {
          stopWaitingLogin();
          examAdvanceBusy = false;
          try { await continueExamNextQuestion(manualNo || undefined); } catch (e) {}
        }
      }, 1500);
      return;
    }
    stopWaitingLogin();
    // 批完题后网站常保留「阅卷记录」浮层：底层仍是已登录阅卷页，但浮层会让 ready=false。
    // 换题前先正常关闭它，不能把“已登录、只是浮层未关”误报成无法连接阅卷页。
    if (SiteStage.inReviewOverlay(st)) {
      try { await window.api.siteEval(adapter.code('reviewClose')); } catch (e) {}
      await sleep(350);
      st = await window.api.siteReadStatus().catch(() => null);
      if (!SiteStage.isLoggedIn(st)) { toast('读取智学网状态失败，请稍后重试', true); return; }
    }
    // 登录后可能先在智学网首页：由适配器点「考试阅卷」进入任务列表。
    if (SiteStage.needsTaskListEntry(st)) {
      try { await window.api.siteEval(adapter.code('goTaskList')); } catch (e) {}
      await sleep(1800);
      st = await window.api.siteReadStatus().catch(() => null);
    }
    if (!SiteStage.isLoggedIn(st)) { toast('读取智学网状态失败，请稍后重试', true); return; }
    // 在任务列表先进入阅卷页，才能拿到完整题号列表/当前题号（不能凭 17..21 猜）。
    if (SiteStage.inTaskList(st)) {
      // 传一个非空占位题号：当前主进程的适配器分支还没重载（旧版会把空目标对象化）；
      // 适配器对空白目标会视为“只进阅卷页、不切题”，兼容旧/新主进程。
      const entered = await window.api.siteClickTask(' ').catch(() => null);
      if (!entered || !entered.ok) {
        toast((entered && entered.error) || '无法进入阅卷页（可能已阅完），请检查网站后重试', true, 9000);
        return;
      }
      // 适配器改为顶层导航后，等待页面真正加载出阅卷控件；否则会拿旧任务列表当阅卷页读取。
      st = null;
      for (let i = 0; i < 30; i++) {
        await sleep(500);
        const s0 = await window.api.siteReadStatus().catch(() => null);
        if (SiteStage.isMarking(s0)) { st = s0; break; }
      }
      if (!st) {
        toast('已打开阅卷页，但还没有读到题目列表，请稍后重试', true, 9000);
        return;
      }
    }
    let qs = (st && Array.isArray(st.questions)) ? st.questions : [];
    let asn = await window.api.siteReadAssignment().catch(() => null);
    // 智学网阅卷页默认总先打开第17题；当前题必须以本地会话的目标题号为准，不能拿网站默认题。
    let curNo = '';
    try { curNo = String((currentSession && currentSession.config && currentSession.config.selectedTaskNo) || '').replace(/[^0-9]/g, ''); } catch (e) {}
    if (!curNo) { try { curNo = String((asn && asn.items && asn.items[0] && asn.items[0].no) || st.questionTitle || '').replace(/[^0-9]/g, ''); } catch (e) {} }
    if (!qs.length) {
      // 当前离线状态没有题号表时，再从适配器读取一次当前页（不猜题号）。
      st = await window.api.siteReadStatus().catch(() => null);
      qs = (st && Array.isArray(st.questions)) ? st.questions : [];
    }
    const nums = qs.map(x => String((x && x.no) || '').trim()).filter(Boolean);
    if (!nums.length) { toast(manual ? '没有读到本场考试的题号列表，无法切换题目' : '没有读到本场考试的题号列表，无法自动切下一题', true, 9000); return; }
    let nextNo = '';
    if (manual) {
      if (manualNo === curNo) { toast(`当前已经在第 ${manualNo} 题`, false, 5000); return; }
      if (!nums.includes(manualNo)) { toast(`第 ${manualNo} 题不在本场题号列表中（${nums.join('、')}）`, true, 9000); return; }
      nextNo = manualNo;
    } else {
      const ci = nums.indexOf(curNo);
      nextNo = ci >= 0 ? nums[ci + 1] : nums.find(n => Number(n) > Number(curNo || 0));
    }
    if (!nextNo) {
      cfg.examAllDone = true;
      await window.api.writeConfig(cfg).catch(() => null);
      toast('本场考试所有题目已经批完，没有下一题了', false, 8000);
      await refreshSession().catch(() => null);
      return;
    }
    const clicked = await window.api.siteClickTask(nextNo).catch(() => null);
    if (!clicked || !clicked.ok) { toast((clicked && clicked.error) || `切换到第 ${nextNo} 题失败`, true, 9000); return; }
    let na = null;
    for (let i = 0; i < 20; i++) {
      await sleep(500);
      const r = await window.api.siteReadAssignment().catch(() => null);
      if (r && r.ok && Array.isArray(r.items) && r.items.some(x => String(x.no) === String(nextNo))) { na = r; break; }
    }
    if (!na) {
      toast(`第 ${nextNo} 题页面没有读取成功，请检查网站后点重试`, true, 9000);
      return;
    }
    const nextItem = (na.items || []).find(x => String(x.no) === String(nextNo)) || { no: nextNo, fullScore: null, title: '' };
    const oldId = String(currentSession.id || '');
    const oldCfg = JSON.parse(JSON.stringify(cfg || currentSession.config || {}));
    const nextCfg = JSON.parse(JSON.stringify(cfg || currentSession.config || {}));
    nextCfg.assignment = [{ no: String(nextNo), title: nextItem.title || '', fullScore: nextItem.fullScore != null ? nextItem.fullScore : null }];
    nextCfg.assignmentConfirmed = true;
    nextCfg.selectedTaskNo = String(nextNo);
    const qidx = nums.indexOf(nextNo);
    nextCfg.selectedTaskRowIdx = qidx >= 0 ? qidx : 0;
    if (nextItem.fullScore != null) nextCfg.maxScore = nextItem.fullScore;
    nextCfg.totalPapers = Number(na.totalPapers) || nextCfg.totalPapers || 0;
    nextCfg.siteReadCount = 0;
    nextCfg.siteExternalRead = 0;
    nextCfg.offline = Object.assign({}, nextCfg.offline || {}, { collectFirst: true });
    nextCfg.examTaskId = nextCfg.examTaskId || oldId;
    nextCfg.examTitle = nextCfg.examTitle || st.examTitle || '';
    nextCfg.examQuestions = nums;
    nextCfg.examAllDone = false;
    cfg = nextCfg;
    await window.api.writeConfig(cfg).catch(() => null);
    const r = await window.api.sessionNew({ config: cfg, rubric: cfg.rubric || '' });
    if (!r || !r.ok) { cfg = oldCfg; toast((r && r.error) || '新建下一题任务失败', true); return; }
    currentSession = r.session;
    currentView = r.view;
    resetQuestionRuntimeState();
    try { resetSecondProgressState(); } catch (e) {}
    if (typeof resumeExtraPapers !== 'undefined') resumeExtraPapers = 0;
    try { await window.api.collectSetPhase('collect'); } catch (e) {}
    const rr = await window.api.sessionSummary();
    if (rr && rr.ok) { currentSession = rr.session; currentView = rr.view; }
    switchView('dashboard');
    renderSession();
    await refreshStats(true);
    toast(manual ? `已切换到第 ${nextNo} 题，阅卷页已同步；回到工作台后点主按钮开始过卷` : `已切到第 ${nextNo} 题并回到工作台，点主按钮开始过卷`, false, 9000);
    // 切题只准备工作台和新任务，不自动过卷；老师点主按钮才运行收集循环。
  } catch (e) {
    toast((manual ? '切换题目失败：' : '切换下一题失败：') + ((e && e.message) || e), true, 9000);
  } finally {
    examAdvanceBusy = false;
  }
}

// 独立换题入口：主按钮仍然负责二评；这里只把软件当前任务和智学网阅卷页同步切到老师选的题号。
function pickQuestionFromList(nums, currentNo) {
  return new Promise(resolve => {
    const old = document.getElementById('questionPickMask');
    if (old) old.remove();
    const mask = document.createElement('div');
    mask.id = 'questionPickMask';
    mask.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(15,23,42,.38);display:flex;align-items:center;justify-content:center;padding:24px;';
    const box = document.createElement('div');
    box.style.cssText = 'width:min(440px,92vw);background:#fff;border-radius:16px;box-shadow:0 24px 70px rgba(15,23,42,.28);padding:24px 26px 20px;color:#0f172a;font-family:inherit;';
    const title = document.createElement('div');
    title.textContent = '切换题目';
    title.style.cssText = 'font-size:20px;font-weight:700;margin-bottom:6px;';
    const note = document.createElement('div');
    note.textContent = '选择后，软件当前任务和智学网阅卷页会同步切到该题；当前进度保留在历史记录里。';
    note.style.cssText = 'font-size:14px;line-height:1.6;color:#64748b;';
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;flex-wrap:wrap;gap:10px;margin:16px 0 18px;';
    nums.forEach(no => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn' + (no === currentNo ? ' primary' : '');
      b.textContent = no === currentNo ? `第 ${no} 题（当前）` : `第 ${no} 题`;
      b.style.cssText = 'min-width:96px;';
      if (no === currentNo) b.disabled = true;
      b.onclick = () => { mask.remove(); resolve(no); };
      row.appendChild(b);
    });
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'btn ghost';
    cancel.textContent = '取消';
    cancel.onclick = () => { mask.remove(); resolve(''); };
    box.appendChild(title);
    box.appendChild(note);
    box.appendChild(row);
    box.appendChild(cancel);
    mask.appendChild(box);
    mask.addEventListener('click', e => { if (e.target === mask) { mask.remove(); resolve(''); } });
    document.body.appendChild(mask);
  });
}

async function chooseQuestionToSwitch() {
  if (examAdvanceBusy) { toast('正在切换题目，请稍候…', false, 5000); return; }
  if (!currentSession || !currentView || currentView.archived) { toast('当前没有可切换的阅卷任务', true, 5000); return; }
  try {
    const adapter = currentSiteAdapter();
    let st = await window.api.siteReadStatus().catch(() => null);
    if (SiteStage.needsLogin(st)) {
      toast('请先在智学网窗口登录并打开阅卷页，再点「切换题目」', true, 8000);
      return;
    }
    // 阅卷记录浮层不是未登录，也不代表阅卷页不可用：先正常关闭浮层再读题号列表。
    if (SiteStage.inReviewOverlay(st) && adapter) {
      try { await window.api.siteEval(adapter.code('reviewClose')); } catch (e) {}
      await sleep(350);
      st = await window.api.siteReadStatus().catch(() => null);
      if (SiteStage.needsLogin(st)) { toast('无法读取阅卷页状态，请稍后重试', true, 8000); return; }
    }
    if (SiteStage.needsTaskListEntry(st)) {
      if (adapter) { try { await window.api.siteEval(adapter.code('goTaskList')); } catch (e) {} await sleep(1800); st = await window.api.siteReadStatus().catch(() => null); }
    }
    if (SiteStage.inTaskList(st)) {
      const entered = await window.api.siteClickTask(' ').catch(() => null);
      if (entered && entered.ok) {
        for (let i = 0; i < 30; i++) {
          await sleep(500);
          const s0 = await window.api.siteReadStatus().catch(() => null);
          if (SiteStage.isMarking(s0)) { st = s0; break; }
        }
      }
    }
    if (!SiteStage.isMarking(st)) { toast('无法连接智学网阅卷页，请确认网站已打开并登录', true, 8000); return; }
    const nums = (Array.isArray(st.questions) ? st.questions : []).map(x => String((x && x.no) || '').trim()).filter(Boolean);
    if (!nums.length) { toast('没有读到本场考试的题号列表，请确认智学网已进入阅卷页', true, 8000); return; }
    let curNo = '';
    try { curNo = String((currentSession && currentSession.config && currentSession.config.selectedTaskNo) || '').replace(/[^0-9]/g, ''); } catch (e) {}
    if (!curNo) curNo = String(st.currentQuestionNo || '').replace(/[^0-9]/g, '');
    const pick = await pickQuestionFromList(nums, curNo);
    if (!pick || pick === curNo) return;
    await continueExamNextQuestion(pick);
  } catch (e) {
    toast('切换题目失败：' + ((e && e.message) || e), true, 9000);
  }
}

// F280：二评待定卷文案（难卷=二评没给分recheckScore空、分歧=给了分但没达成一致）。
// 三处（进度条文字/异步paint/主按钮）统一调它们，避免口径漂移。
// 注意：这两个函数必须放在 mainButtonText 外面——原来嵌在 switch 里只是本函数局部声明，
// allWorkDone/nextAction/paintSecondProgress 里的同名调用实际找不到，pending 计数会静默变成 0。
function secondPendingInfo() {
  const records = ((currentSession && currentSession.records) || []);
  if (window.RecheckState && typeof window.RecheckState.secondPendingInfo === 'function') {
    return window.RecheckState.secondPendingInfo(records);
  }
  const pend = records.filter(r => ['third-pending','teacher-confirm','undecided'].includes(r && r.recheckState));
  const hardN = pend.filter(r => r.recheckScore == null).length;
  return { n: pend.length, hardN, disputeN: pend.length - hardN };
}
function secondPendingLabel() {
  const { n, hardN, disputeN } = secondPendingInfo();
  return n ? `判 ${n} 份（难卷${hardN}+分歧${disputeN}）` : '二评完成';
}

function mainButtonText(act) {
  // v399：停跳待命态只拦「还在等评分结果」的批次（wait/sent）。graded 是结果已到、
  // 等软件回评；undecided 是等老师定分。这两类以及已收齐的 rescored 都不是在等子代理，
  // 不能拿它们盖掉 collect-ready 的「8路已判满（点此切尾卷）」。
  const _offNow = (currentView && currentView.offline) || {};
  const _offPending = Number(_offNow.wait || 0) + Number(_offNow.sent || 0);
  if (laneStandby && running && _offPending > 0) return '等待子代理接管（进度已保住）';
  switch (act.kind) {
    case 'second-again': return '再次二评';
    case 'ledger-blocked': return `打开成绩核对（网站比本机多 ${act.n} 条记录）`;
    case 'agentdown': return '复制指令（唤醒新会话续批）';
    // 尾卷不是抽检：它还没交给网站，要老师逐份看原卷放行，文案必须说清楚。
    // 尾卷暂停期这三类按老师定的顺序出现：核对卷 → 难卷 → 尾卷，文案直接写清是哪一类。
    case 'review': return act.tail
      ? `核对 ${act.n} 份尾卷（一卷一阅）`
      : (act.audit ? `核对 ${act.n} 份抽检卷（点开逐份看）` : `抽检 ${act.n} 份（点开逐份看）`);
    case 'blocker': return `处理 ${act.n} 份待办`;
    case 'judge': return `判 ${act.n} 份 AI 判不了的`;
// F278b（老师 09:36「判17和核对回评表一直来回跳」）：判满时同步就用「判N份」，
    // 不让异步 paintSecondProgress 覆盖成不同文字——两处打架才来回跳，统一口径即消除。
    case 'reconcile':
    case 'second-enter': {
      if (window.__secondComplete) return secondPendingLabel();   // F280 统一文案
      if (apiModeNow()) return (cfg && cfg.apiKey) ? '进入独立 AI 二评' : '配置独立 AI 后进入二评（缺密钥）';
      return act.kind === 'reconcile' ? '核对回评表并进入二评' : '唤醒 WB 进入二评';
    }
    case 'recheck': return `复核 ${act.n} 份同类卷`;
    case 'relearn': return `按新判例重判 ${act.n} 份`;
    case 'rescore': return `回评写分 ${act.n} 份（点此写回网站）`;
    case 'collected': return `收集完成 ${act.n} 份（分8路判分）`;   // F283
    case 'collect-feeding': return act.waitTotal
      ? '读取分发量中…（点此重试）'
      : (act.idle
        ? (Number(act.done) > 0 ? `继续过卷（已收 ${act.done} 份）` : '开始过卷（只下载原卷，不判分）')
        : `收集中 ${act.done}/${act.n}`);   // F312
    case 'collect-running':
      if (apiModeNow() && !apiAutoMode) return (cfg && cfg.apiKey) ? '启动独立 AI 判分（8路）' : '配置独立 AI 后开始判分（缺密钥）';
      return act.waitingStart
        ? '等待评分服务开始（点此重试）'
        : (act.interrupted ? '8路判分中断（点此继续）' : `8路判分中 ${act.done}/${act.n}`);   // F284
    case 'collect-ready': return act.noCollect ? '题量已全部留尾（点此进入尾卷）' : `8路已判满 ${act.n} 份（点此切尾卷）`;   // F284
    case 'resume-task': return `网站新增 ${act.n} 份 · 点此继续`;   // F291
    case 'continue-exam': return '继续下一题（同一场考试）';
    case 'done': return '请新建任务';
    // 尾卷暂停期的第三类入口：尾卷还没判出来的那一段，按钮写清楚是「去判」不是「去核」，
    // 否则老师会以为点进去能核卷，结果是一张空列表（2026-12-03 08:40 自测发现）。
    // F143：API 模式不靠老师点按钮"去判尾卷"——内置 worker 自动判，文案改成讲清这一点。
    case 'grade': return act.tailSubmit
      ? (apiModeNow() ? `API 自动交尾卷（${act.n} 份待交）` : `交 ${act.n} 份已确认的尾卷（交完判下一份）`)
      : (act.tailRun
        ? `直接判尾卷（剩 ${act.n} 份，看原卷填分；AI 同步画框分类）`
        : (apiModeNow() ? 'API 批改中（无需 WorkBuddy）' : '复制指令（开新会话续批）'));
    case 'weekly-loading': return '读取周测进度…';
    case 'weekly-error': return '周测进度读取失败（点此重试）';
    case 'weekly-collecting': return `周测过卷中（已收齐 ${act.n - act.waiting}/${act.n} 题）`;
    case 'weekly-dispatch': return `分发 ${act.n} 路子代理改卷`;
    case 'weekly-takeover': {
      if (act.connecting) return '正在接管阅卷网站（等待登录）…';
      const un = Math.max(0, Number(act.unknown) || 0);
      const pendingN = Math.max(0, Number(act.pending) || 0);
      const onlyReconcile = un > 0 && pendingN > 0 && pendingN <= un;
      return onlyReconcile ? `接管阅卷网站并自动写回 ${act.n || 0} 份成绩` : `接管阅卷网站并写回 ${act.n || 0} 份`;
    }
    case 'weekly-writing': {
      const ov = weeklyParentPlan && weeklyParentPlan.ok === true ? weeklyParentPlan.overall : null;
      const doneN = Math.max(0, Number(ov && ov.written) || 0);
      const leftN = Math.max(0, Number(ov && ov.pending) || Number(act.n) || 0);
      return `正在核对并写回周测成绩…（已写回 ${doneN}/${doneN + leftN} 份）`;
    }
    case 'weekly-writeback': return `写回 ${act.n || 0} 份成绩到智学网`;
    case 'weekly-reconcile': return `自动核对并写回 ${act.n || 0} 份成绩`;
    case 'weekly-hard': return `需要老师判分 ${act.n || 0} 份`;
    case 'weekly-review': {
      const onlyHard = act.hard > 0 && !act.recheck && !act.audit && !act.tail;
      return onlyHard ? `需要老师判分 ${act.hard} 份` : (act.hard > 0
        ? `处理 ${act.n || 0} 份周测待办（其中 ${act.hard} 份需要老师判分）`
        : `处理 ${act.n || 0} 份周测待办（全部题目）`);
    }
    case 'weekly-tail': return act.connecting ? '正在接管阅卷网站（读取尾卷）…' : `开始周测尾卷（还剩 ${act.n || 0} 份）`;
    case 'weekly-done': return '周测全部批改完成';
    // F148：API 模式全程没有 WB 主控任务，不显示「复制指令开新会话续批」
    default: return apiModeNow()
      ? 'API 批改中（核对页确认即可，无需 WorkBuddy）'
      : '复制指令（开新会话续批）';
  }
}

function mainButtonTip(act) {
  switch (act.kind) {
    case 'ledger-blocked': return `网站记录与本机账不一致：多出 ${act.n} 条没有本机归属的已阅记录，网站还剩 ${act.siteRemaining} 份未阅。点击打开只读核对页，把两边的记录并排看清楚；核对期间不会继续回写、猜归属或按旧尾卷数取卷`;
    case 'agentdown': return act.waitingStart
      ? `已复制新会话指令，评分会话还没心跳（等老师粘贴发送并回复「开始」）；${act.inflight} 份卷顶在缓冲里，不会丢。回复「开始」后自动接着判，别点「继续批改」空等`
      : `评分会话心跳 ${act.ageSec} 秒没刷新，${act.inflight} 份卷顶在判分缓冲里。点这里复制新会话指令并打开 WorkBuddy；回复「开始」后这批卷会接着判，不会丢`;
    case 'collected': return '留尾点已到：点这里生成8路静态清单并复制 WorkBuddy 指令；只有你在 WorkBuddy 回复「开始」后，子代理才开始判分';
    case 'collect-feeding': return act.waitTotal
      ? '网站分发量还没读到，当前不会过卷；点这里重试过卷收集，并检查网站任务列表/登录状态'
      : (act.idle
        ? '网站已登录并在任务列表待命；点这里才进入阅卷页开始（或继续）过卷，只下载原卷、不判分。到留尾点后会变成「收集完成（分8路判分）」'
        : '当前只过卷下载原卷，不判分；到留尾点后主按钮会变成「收集完成（分8路判分）」');
    case 'collect-running': return act.waitingStart
      ? '已复制8路指令并打开 WorkBuddy，正在等你粘贴发送并回复「开始」；若还没开始，点这里可重新复制指令'
      : (act.interrupted
        ? '8路判分已中断：回评速度长时间没有增长。点这里会重新复制指令并恢复监控，去 WorkBuddy 粘贴发送、回复「开始」后继续'
        : '8路子代理正在判分；软件每5秒自动收结果并回评，判满后主按钮会变成「切尾卷」');
    case 'collect-ready': return act.noCollect
      ? '题量全部落在留尾区，没有可再过卷的份数；点这里退出收集模式，进入尾卷逐份判'
      : '8路已判满并录入；点这里退出收集模式，进入尾卷逐份判剩下的留尾卷';
    case 'review': return atTailPause()
      ? (act.tail
        ? `现在有 ${act.n} 份 AI 判好等你放行（尾卷总共还剩 ${act.tailRest} 份没交）。尾卷判好先不交网站：你逐份看原卷和逐点理由，确认或改分后才写回，交一份少一份`
        : '尾卷暂停期先核对抽检卷：看一份销一份，核完自动跳到难卷、再跳到尾卷，中途退出主按钮会跟着变')
      : '这一轮抽出来的卷要看一遍；看完最后一份会自动放行、复核、接着批改，不用再点别的';
    case 'rescore': return `二评已判满、待定卷已定分；还有 ${act.n} 份真分没写回网站。请确认智学网窗口已登录，再点这里把这 ${act.n} 份写回网站；写完后才进入下一题`;
    case 'blocker': return `进尾卷前要先把这些处理完：${Number(act.hardN) || 0} 份 AI 判不了的难卷 + ${Number(act.fbN) || 0} 份新批改意见。点开逐份看原卷和 AI 辅助意见，给分或确认后自动回到主流程`;
    case 'judge': return atTailPause()
      ? '尾卷暂停期第二类：这些卷 AI 判不了，只有老师能定分；判完自动跳到尾卷核对'
      : '这些卷 AI 判不了，只有老师能定分；判完自动往下走';
    case 'reconcile': return '全部卷已判完。点这里逐行核对网站回评表（补齐本地没记录的卷、揪出占位卷），自动建好二评批次并跟上二评入口';
    case 'second-enter': return '尾卷已判完、二评批次就绪。点这里复制复核指令并打开 WorkBuddy，把指令粘到新会话发送，新子代理会做二评（不复用一评会话）';
    case 'recheck': return '按老师给过的判例，让复核子代理把同类卷判一遍，判完自动同步改分并接着批改';
    case 'relearn': return '老师改过分、把 AI 的判法改回去了：这几份的结论是按旧判例判的，要先按新口径重判一遍';
    case 'continue-exam': return '当前题已批完；点这里自动切到同一场考试的下一题，沿用已登录网站和已上传的材料，不重新走新建任务向导';
    case 'done': return '本次任务已经批完，新任务要点这里';
    case 'grade': return atTailPause() && act.tailRun
      ? (act.tailSubmit
        ? '这一份你已经确认过了，只是还没交到网站（上一轮被同步/复核打断）。点这里先交掉它，交完接着判下一份'
        : '尾卷是网站最后留的那几份，AI 还没看；点这里让软件逐份判，判好一份就开一份核对，你确认后才写回网站')
      : (apiModeNow() ? 'API 内置 AI 批改中；尾卷会在核对页逐份出现，你确认即可，全程不用 WorkBuddy。若 AI 尾卷卡住，点工具栏「直接判尾卷」自己看原卷填分、直接交网站' : '复制本次改卷指令并打开 WorkBuddy，粘贴发送、回复「开始」后新会话接着判下一批（每批 500 份）');
    case 'weekly-loading': return '正在读取周测各题的过卷与判分进度，稍等';
    case 'weekly-error': return '周测进度读取失败，点这里重试；不会改任何数据';
    case 'weekly-collecting': return `周测还有第${(act.nos || []).join('、')}题没到留尾点：点这里只刷新进度，不判分。周测过卷按题逐道来，先逐题过卷收齐`;
    case 'weekly-dispatch': return `所有题都已收齐：点这里复制周测总控口令，去 WorkBuddy 新会话粘贴发送。WB 在会话里收到老师对标准答案的确认后立即派 ${act.n} 个评分子代理，软件只后台接收 rubric 和评分结果`;
    case 'weekly-takeover': {
      if (act.connecting) return '正在接管阅卷网站：已打开受控网站，请在弹出的窗口完成登录/滑块或验证码；看到阅卷任务列表后会自动对账/写回，不用再点主按钮';
      const un = Math.max(0, Number(act.unknown) || 0);
      const pendingN = Math.max(0, Number(act.pending) || 0);
      if (un > 0 && pendingN > 0 && pendingN <= un) return `周测有 ${un} 份普通 AI 已判成绩回执尚未确认，不需要老师判分。点这里接管阅卷网站并登录，程序会自动核对：已到账则记账，网站仍是旧分则重新排队直接写回 AI 成绩；不会重复提交，也不会覆盖需要老师判分的难卷`;
      return `周测还有 ${act.n} 份普通 AI 已判成绩待写回网站，不需要老师判分。点这里用受控阅卷网站接管，登录到任务列表后自动按题写回并回读确认；需要老师判分的难卷不会自动写回`;
    }
    case 'weekly-writing': return '程序正在自动核对未确认回执（同一道题只盘点一次，有超时保护），再按题逐份写回并回读确认；普通 AI 已判成绩不需要老师判分，网站仍是旧分时会重新排队直接写回。每确认一份就立即同步子任务记录并刷新已写回份数；需要老师判分的难卷不会自动覆盖';
    case 'weekly-writeback': return `AI 已判出 ${act.n} 份普通成绩，不需要老师判分。点这里自动核对并写回；重新排队后经智学网回评通道逐份写回并回读确认；写回成功后会自动更新各题子任务的已写回记录，没确认的不会算已写回`;
    case 'weekly-reconcile': return `有 ${act.n} 份普通 AI 已判成绩的回执未确认，不需要老师判分。程序会自动核对智学网阅卷记录表：确认已到账就记账；网站仍是旧分则重新排队直接写回 AI 成绩；不会重复提交已确认项，也不会覆盖需要老师判分的难卷`;
    case 'weekly-hard': return `周测还有 ${act.n} 份需要老师判分（AI 判不了），请老师看原卷定分，不会自动写回网站。点这里在统一核对页逐份查看并填写教师分数；已写回的成绩会自动同步回子任务记录`;
    case 'weekly-review': {
      const bits = [];
      if (act.hard) bits.push(`需要老师判分 ${act.hard}`);
      if (act.recheck) bits.push(`二评 ${act.recheck}`);
      if (act.audit) bits.push(`抽检 ${act.audit}`);
      if (act.tail) bits.push(`尾卷 ${act.tail}`);
      const hardNote = act.hard ? `其中 ${act.hard} 份需要老师判分：请老师看原卷定分，只保存在本机核对页，不会自动写回网站；定分后按教师分走写回。` : '';
      return `周测全部题目共有 ${act.n} 份待老师处理（${bits.join('、') || '统一待办'}）。${hardNote}点这里在同一张核对页逐份看原卷、定分或核对，点卷号可跨题跳转`;
    }
    case 'weekly-tail': return act.connecting
      ? '正在等待阅卷网站登录/验证完成；进入任务列表后会自动切到对应题目，读取下一份周测尾卷'
      : `周测三题还有 ${act.n} 份留尾卷没有核对。点这里接管网站并按题号读取当前尾卷，在周测统一核对页逐份看原卷填分；交完一份自动换下一份，全部交完才结束`;
    case 'weekly-done': return '三题的 AI 判分、难卷/二评/抽检和留尾卷已全部处理完，成绩已录入网站；点此处只提示完成，不会重复提交';
    // F148：API 模式不提示复制主控指令
    default: return apiModeNow()
      ? 'API 内置 AI 批改中，无需复制指令或重开 WorkBuddy；用工作台的暂停/结束按钮控制'
      : '复制本次改卷指令并打开 WorkBuddy，粘贴发送、回复「开始」后新会话接着判下一批（每批 500 份）';
  }
}

// 停下来等老师的那种状态：有判不了的分、或者改分还没同步回网站
function standingBlock() {
  const v = currentView || {};
  // 测试版不拿抽检/难卷当阻塞；正式版照旧。
  const skipTestTodo = !!v.testMode;
  if (!skipTestTodo && Number(v.pendingJudgement || 0) > 0) {
    toast(`有 ${v.pendingJudgement} 份 AI 判不了，得老师定分；点主按钮「判 ${v.pendingJudgement} 份」`, true);
    return true;
  }
  if (!skipTestTodo && Number(v.feedbackPending || 0) > 0) {
    toast(`有 ${v.feedbackPending} 份新批改意见还没处理；点主按钮「处理 ${v.feedbackPending} 份待办」`, true);
    return true;
  }
  // 老师 2026-12-03 21:00：同步按钮删掉，syncPending 不再拦任何流程
  if (Number(v.caseStale || 0) > 0) {
    toast(`判例已经被你改过：有 ${v.caseStale} 份的结论是按旧判例判的，点主按钮「按新判例重判」`, true);
    return true;
  }
  return false;
}

// AI 判不了的卷：老师从这里定分。待办条与主按钮共用，避免主按钮在「还有新卷要过」时
// 把「判 N 份」误判成「继续批改」，老师点不到定分页（2026-11-30 01:08 的坑）。
function openUndecidedReview() {
  // F278（老师 09:29「走回评、在核对页老师给分软件直接回评录入」）：二评后待定卷的状态不只有
  // undecided，还有三评没达成多数的 third-pending 和交老师确认的 teacher-confirm——这几类都要能进
  // 核对页逐份定分（填分走 siteReviewRescore 直接回评录入网站）。只收 undecided 会漏掉二评这17份。
  const nos = [...new Set(((currentSession && currentSession.records) || [])
    .filter(r => ['undecided', 'third-pending', 'teacher-confirm'].includes(r && r.recheckState))
    .map(r => String(r && r.no || '')).filter(Boolean))];
  if (!nos.length) { toast('没有待判的卷了'); return; }
  openReview(null, false, nos);
}

// 周测父页的难卷入口：父任务本身没有答卷记录，难卷保存在对应题目的子会话里。
// 按 plan 里各题的 undecided 数找到有难卷的那道题，只切本地会话并打开老师定分页；
// 不改动任何分数、不启动子代理。写回进行中禁止切会话，避免打断正在运行的受控网站操作。
async function openWeeklyHardReview() {
  if (_weeklySiteCycleBusy || _weeklySiteFlow.phase === 'writing') {
    toast('周测成绩正在写回网站，请等这一轮写回完成后再处理难卷（切换会话会打断网站操作）', true, 8000);
    return false;
  }
  const plan = weeklyParentPlan && weeklyParentPlan.ok === true && Array.isArray(weeklyParentPlan.lanes) ? weeklyParentPlan : null;
  const lane = plan ? plan.lanes.find(l => Number(l.undecided) > 0 && Array.isArray(l.children) && l.children.length === 1) : null;
  if (!lane) { toast('周测当前没有待老师定分的难卷'); return false; }
  if (!window.api.sessionOpen) { toast('当前版本无法打开对应题目子会话，请更新后重试', true, 6000); return false; }
  let r = null;
  try { r = await window.api.sessionOpen(String(lane.children[0])); } catch (e) { r = { ok: false, error: (e && e.message) || String(e) }; }
  if (!r || !r.ok) { toast('打开第' + lane.no + '题难卷失败：' + ((r && r.error) || '未知错误'), true, 8000); return false; }
  cfg = await window.api.readConfig();
  currentSession = r.session;
  currentView = r.view;
  resetSecondProgressState();
  await refreshSession();
  switchView('dashboard');
  toast(`已切到第${lane.no}题（${lane.undecided} 份难卷待老师定分）；请逐份看原卷填分，不会改动其他已写回成绩`);
  openUndecidedReview();
  return true;
}

// 独立入口：「抽检」只走抽检队列，绝不因为尾卷闸门而跳到尾卷。
function openAuditOnly() {
  const act = tailQueueAction();
  const n = (act && act.audit) ? (Number(act.n) || 0) : 0;
  if (n > 0) {
    const nos = (act && Array.isArray(act.auditNos))
      ? act.auditNos : ((currentView && currentView.auditPool) || []);
    if (nos.length) {
      openReview(null, false, nos);
      return true;
    }
    if (!(currentView && currentView.gate && currentView.gate.type === 'tail')) {
      openReview();
      return true;
    }
  }
  toast('当前没有待核对的抽检卷', true);
  return false;
}

// 独立入口：「尾卷」直接进尾卷闸门/待交尾卷/老师直判；不改变主按钮的 抽检→难卷→尾卷 顺序。
async function openTailOnly() {
  const ledgerIssue = ledgerIssueOf(currentView);
  if (ledgerIssue) { toast(ledgerIssue.message, true, 15000); return false; }
  if (!currentSession) { toast('请先新建任务', true); return false; }
  if (TailLease.fetching) { toast('正在进入/抓取尾卷，请稍候…'); return false; }
  if (TailLease.loop) {
    if (TailLease.review) {
      switchView('review');
      return true;
    }
    const active = tailActiveRecord();
    if (active && openTailReviewInPlace(active.no)) {
      TailLease.miss = 0;
      return true;
    }
    TailLease.revoke('loop');
  }
  const v = currentView || {};
  const gate = v.gate || {};
  if (gate.type === 'tail') {
    const it0 = (gate.items || [])[0];
    const no0 = it0 && (typeof it0 === 'string' ? it0 : it0.no);
    if (no0 && openTailReviewInPlace(no0)) return true;
  }
  const unsent = ((currentSession && currentSession.records) || []).find(r =>
    r && (r.tailPred || r.tailConfirm) && r.score != null && !r.siteSubmitted && r.siteSubmitState !== 'submitted'
  );
  if (unsent && openTailReviewInPlace(unsent.no)) return true;
  if (atTailPause() && Number(tailLeftTotal()) > 0) {
    return await tailDirectFetchAndShow();
  }
  toast('当前没有待处理的尾卷', true);
  return false;
}

// 主按钮「处理 N 份待办」：难卷 + 新批改意见合成一个清单，逐份看原卷/AI 意见后定分或确认。
// 老师 2026-11-30 要的是「要处理的事件入口放主按钮」，不再只弹一条 toast 让他自己找。
function openBlockerReview() {
  const recs = (currentSession && currentSession.records) || [];
  const nos = [...new Set(recs.filter(r =>
    r.recheckState === 'undecided' || (r.needsRecheck && !r.allReviewed)
  ).map(r => String(r.no)))];
  if (!nos.length) { toast('没有要处理的待办了'); return; }
  openReview(null, false, nos, false, null, false, true);
}

// 主按钮「评分会话已掉线」：只重开会话，不自己过卷、不写任何占位分。
// 旧 sent 卷还留在会话里，新会话起来后由主循环继续收结果/转派。
async function recoverGradeSession(act) {
  toast(act.waitingStart
    ? `新会话还没心跳：请在 WorkBuddy 粘贴刚复制的指令并回复「开始」；${act.inflight} 份卷还在缓冲里，不会丢`
    : `评分会话心跳 ${act.ageSec} 秒没刷新，${act.inflight} 份卷顶在缓冲里；现在复制新会话指令并打开 WorkBuddy`, true);
  const w = await window.api.wakeWorkbuddy();
  if (w && w.copied) {
    toast(w.launched
      ? '已复制新会话指令并打开 WorkBuddy；请粘贴发送，核对评分要点后回复「开始」'
      : (`已复制新会话指令` + (w.error ? '；' + w.error : '，请手动打开 WorkBuddy 粘贴发送')), !!(w.error && !w.launched));
  } else {
    toast((w && w.error) || '复制评分会话指令失败', true);
    return;
  }
  const ready = await waitForGradeAgent('wbproxy');
  if (ready.ready) {
    gradeSessionDown = null;
    updateStartButton();
    // F102:尾卷暂停期新会话起来后，主按钮是核对/难卷/尾卷（不是"继续批改"）
    toast(atTailPause() ? '评分会话已恢复，点主按钮继续核对（核对→难卷→尾卷）' : '评分会话已恢复，点主按钮继续批改');
  } else {
    toast(ready.reason + '；还没有开始批改，回 WorkBuddy 回复「开始」后再点主按钮', true);
  }
}

async function mainAction() {
  // F275 诊断（老师"点了没反应"）：记录点主按钮时的真实状态，看清走哪个分支——
  // 之前诊断只有 dialog-handler-installed、无 reconcile-*，怀疑按钮被前面的分支拦掉没进 reconcileThenSecond。
  try {
    const _btn = $('btnStart');
    window.api.tailDiagWrite('main-action-enter', {
      btnText: _btn ? (_btn.innerText || '').replace(/\s+/g,' ').trim().slice(0,80) : '',
      btnDataset: _btn ? JSON.stringify(Object.assign({}, _btn.dataset)).slice(0,200) : '',
      running: !!running, syncing: !!syncing, recheckRunning: !!recheckRunning,
      archived: !!(currentView && currentView.archived),
      actBeforeRefresh: (()=>{ try { const a = nextAction(); return a && a.kind; } catch(e){ return 'ERR:'+e.message; } })(),
      phase: (currentView && currentView.phase) || (currentSession && currentSession.phase) || ''
    });
  } catch (e) {}
  if (currentView && currentView.archived) { toast('本任务已归档，不能继续操作；请新建任务', true); return; }
  const ledgerAtEntry = ledgerIssueOf(currentView);
  if (ledgerAtEntry) { openGradeReconcile(); return; }
  // 老师 2026-12-04 00:44/01:56：running=true 时如果 nextAction 是老师的活（judge/blocker/review/tail，
  // 以及尾卷判卷 grade+tailRun），不能一句"正在批改中"拦掉——尾卷暂停期主循环常驻 running=true，
  // 老师点按钮是进核对页（尾卷页准备好才能跳），不冲突。只有真正过卷判分（grade 非 tailRun / agentdown）才拦。
  if (running) {
    const _act = nextAction();
    const tailGrade = _act && _act.kind === 'grade' && _act.tailRun;
    // F098（2026-12-07 18:38）：grade 状态主按钮改为"复制指令"——老师点它是开新会话续批，
    // 不是重复启动循环，所以 running 时也要放行（否则点不动）。
    // F286（200份全时序实测）：收集模式三态（collected/collect-running/collect-ready）在 running=true 时也要放行——
    // 判满后主循环仍 running，老师点"切尾卷"被这句拦掉=卡在判满态进不了尾卷。
    if (!tailGrade && !['judge', 'blocker', 'review', 'tail', 'grade', 'agentdown', 'reconcile', 'second-enter', 'second-again', 'continue-exam',
      ...COLLECT_ACTION_KINDS, ...WEEKLY_ACTION_KINDS].includes(_act && _act.kind)) {
      toast('正在批改中，不用重复点'); return;
    }
  }
  // 同步已经在跑：主按钮不接活（同一批回评不能并发改网站）。
  // 但收集阶段的主按钮是状态恢复入口：上一轮同步若卡住，老师必须能点主按钮继续过卷/派活，
  // 否则按钮看起来可点、点下去却被这句拦死。收集状态本身不写回评，放行是安全的。
  if (syncing) {
    const _syncAct = nextAction();
    if (![...COLLECT_ACTION_KINDS, ...WEEKLY_ACTION_KINDS].includes(_syncAct && _syncAct.kind)) {
      toast('正在同步回评，等这一批走完再操作', true); return;
    }
  }
  // 先拉一次轻量数字：按钮上写的是哪一步，就真的做哪一步，不按过期状态派活
  await refreshStats(true);
  let act = nextAction();
  if (act.kind === 'ledger-blocked') {
    openGradeReconcile();
    return;
  }
  try { window.api.tailDiagWrite('main-action-after-refresh', { actKind: act && act.kind, running: !!running, syncing: !!syncing, recheckRunning: !!recheckRunning }); } catch (e) {}
  // ===== 周测父任务主按钮：只刷新进度 / 生成各题子代理指令并复制总控口令 =====
  if (act.kind === 'weekly-loading' || act.kind === 'weekly-error' || act.kind === 'weekly-collecting') {
    // 第一次点（刚打开计划未到 / 上次读取失败 / 进度可能已变）：先拉最新周测计划。
    // 如果拉完发现已经全部收齐且标准答案都已验收，就顺势继续分发，老师不用再点第二次。
    const wasError = act.kind === 'weekly-error';
    const wasCollecting = act.kind === 'weekly-collecting';
    const oldError = (act.error || '').toString();
    await refreshWeeklyParentPlan();
    updateStartButton();
    act = nextAction();
    if (act.kind === 'weekly-loading' || act.kind === 'weekly-error' || act.kind === 'weekly-collecting') {
      if (act.kind === 'weekly-collecting') {
        // 逐题过卷由隐藏后台窗口按题顺序执行；主窗口这里只查看/续跑，不自己跑采集。
        let bg = null;
        try { bg = await window.api.weeklyBgStatus(); } catch (e) { bg = null; }
        const parentId = String((currentSession && currentSession.id) || '');
        const bgRunning = !!(bg && bg.ok && bg.running && String(bg.parentId || '') === parentId);
        if (bgRunning) {
          const note = (bg.lastProgress && bg.lastProgress.text) || '后台正在逐题过卷';
          toast(`周测后台采集进行中：${note}。第${(act.nos || []).join('、')}题还没到留尾点，收齐后会自动更新；当前不派子代理、不判分`, false, 6000);
        } else {
          cancelWeeklyLoginResume();
          let rs = null;
          try { rs = await window.api.weeklyBgStart({ parentId }); } catch (e) { rs = { ok: false, error: (e && e.message) || String(e) }; }
          if (rs && rs.ok) toast(`周测后台采集已继续：第${(act.nos || []).join('、')}题还没收齐，已收的卷不会重收`, false, 6000);
          else toast(`周测还没收齐：第${(act.nos || []).join('、')}题没到留尾点；后台采集没能继续：${(rs && rs.error) || '未知错误'}`, true, 8000);
        }
      } else if (act.kind === 'weekly-error') {
        toast('周测进度读取失败：' + (act.error || '未知错误'), true, 4000);
      } else if (wasError) {
        toast('周测进度读取失败：' + (oldError || '未知错误'), true, 4000);
      } else {
        toast('已刷新周测进度', false, 4000);
      }
      return;
    }
  }
  if (act.kind === 'weekly-dispatch') {
    if (collectActionBusy) return;
    collectActionBusy = true;
    try {
      toast('正在为周测各题生成子代理清单并复制总控口令…', false, 4000);
      const r = await window.api.weeklyDispatch({ parentId: currentSession && currentSession.id }).catch((e) => ({ ok: false, error: e && e.message ? e.message : String(e) }));
      if (!r || !r.ok) {
        toast('周测分发准备失败：' + ((r && r.error) || '未知错误'), true, 12000);
        if (r && ['weekly-rubric-missing', 'weekly-not-collected', 'weekly-children-missing', 'weekly-prepare-failed'].includes(r.code)) {
          await refreshWeeklyParentPlan();
        }
        return;
      }
      const c = await window.api.copyText(r.clipboard).catch(() => ({ ok: false }));
      toast((c && c.ok ? '已复制周测总控口令' : '已备好清单，但复制口令失败；点主按钮重试')
        + `：${r.laneCount} 道题各一路子代理（${(r.names || []).join(' / ')}）。去 WorkBuddy 新会话粘贴发送；WB 收到老师对标准答案的确认后直接派子代理，软件只后台接收 rubric 和结果，不审批、不阻塞`, !(c && c.ok), 15000);
    } finally {
      collectActionBusy = false;
      updateStartButton();
    }
    return;
  }
  if (act.kind === 'weekly-takeover') {
    if (act.connecting) {
      try { if (window.api.siteShowWindow) await window.api.siteShowWindow({ manual: true }); } catch (e) {}
      toast('正在等待阅卷网站登录确认：请在弹出的受控网站窗口完成登录/验证，进入任务列表后会自动写回', false, 6000);
      return;
    }
    // 接管会打开/显示受控阅卷网站并等老师登录（可能几分钟）；不要阻塞主按钮的点击处理。
    weeklyStartSiteTakeover().catch(() => {});
    return;
  }
  if (act.kind === 'weekly-writeback' || act.kind === 'weekly-reconcile') {
    await weeklyRunSiteWriteback();
    return;
  }
  if (act.kind === 'weekly-writing') {
    toast('周测成绩正在写回网站并回读确认；请看按钮上的剩余份数，等这一轮走完（不会重复提交）', false, 5000);
    return;
  }
  if (act.kind === 'weekly-hard') {
    if (typeof openWeeklyHardReview === 'function') openWeeklyHardReview();
    return;
  }
  if (act.kind === 'weekly-review') {
    if (typeof openWeeklyReviewUnified === 'function') await openWeeklyReviewUnified();
    return;
  }
  if (act.kind === 'weekly-tail') {
    if (act.connecting) {
      try { if (window.api.siteShowWindow) await window.api.siteShowWindow({ manual: true }); } catch (e) {}
      toast('正在等待阅卷网站验证完成：请在弹出的窗口完成登录/滑块；进入任务列表后会自动读取尾卷', false, 6000);
      return;
    }
    weeklyTailFetchNext().catch(e => toast('读取周测尾卷失败：' + ((e && e.message) || e), true, 8000));
    return;
  }
  if (act.kind === 'weekly-done') {
    toast('周测三题已全部批改并录入完成，没有剩余尾卷或待办', false, 5000);
    return;
  }
  // 核对/难卷只是打开本地已收到的卷，绝不能顺手 wakeWorkbuddy：
  // wake 会删 start.flag/hello、重发总控指令，还可能刷新 rubric-source；
  // 2026-12-23 实测：AI 已验收第21题并回写84份，点“判37份AI判不了的”却触发这里，
  // 把状态拉回等待 WB，并误清已验收的标准答案缓存。需要重发指令时用明确的唤醒按钮。
  // 真正的 grade 入口在下方有自己的 wake 逻辑，API 模式另走内置 worker。
  // F098（2026-12-07 18:38）：老师定强制每批 500 份+主按钮改"复制指令"——
  // grade 状态（非尾卷）点主按钮 = 复制本次改卷指令并打开 WorkBuddy，老师开新会话续下一批，
  // 不在本会话继续过卷（单会话跑到 ~650 必崩 WB，分 500 一批换会话避开）。
  // 尾卷（tailRun/tailSubmit）保持原逻辑：尾卷要逐份判+核对，不能复制指令跳过。
  if (act.kind === 'grade' && !act.tailRun && !act.tailSubmit) {
    // F138：API 模式不唤醒 WB；API 批改由「用 API 开始批改」入口驱动，主按钮不适用。
    if (apiAutoMode) { toast('当前是 API 批改模式，请在第4步 API 面板操作（暂停/继续/结束）', true); return; }
    await wakeWb();
    return;
  }
  // 老师 2026-12-02 09:04：核对页与复核可以并行——老师边核卷，子代理边复核有改变的同类卷。
  // recheckRunning 只拦「重建复核批次」，不拦核对页（review）/题卷定分（judge）这类老师的活。
  if (recheckRunning && act.kind === 'recheck') {
    toast('这一批复核还在判，软件接着收结果，不用再点', true);
    return;
  }
  // F249：reconcile/second-enter 是「一评结束后的表单期」入口，日常复核(recheckRunning)是判卷期后台活，
  // 两者不冲突——表单该建就建、二评入口该给就给，不能被后台日常复核挡掉。
  if (recheckRunning && !['review', 'judge', 'tail', 'grade', 'reconcile', 'second-enter', ...COLLECT_ACTION_KINDS, ...WEEKLY_ACTION_KINDS].includes(act.kind)) {
    toast('复核正在逐份判，等这一批判完再操作', true); return;
  }
  // F278（老师 09:28「二评判完切回核对页逐份定17份」）：二评result判满时，主按钮不再建表单/进二评，
  // 直接打开待定卷核对页（third-pending/teacher-confirm/undecided）。判满标记由 F277 轮询写入。
  if (act.kind === 'second-again') {
    await restartSecondReview(currentSession && currentSession.id);
    return;
  }
  if (window.__secondComplete && (act.kind === 'reconcile' || act.kind === 'second-enter')) {
    openUndecidedReview(); return;
  }
  // F283：收集完成态——1期只攒卷，点击提示等2期派活；不做任何过卷/判分动作
  // F312：收集期未到留尾点——点主按钮只是确保过卷在跑，绝不判分/派子代理（老师还没到派活时期）
  if (act.kind === 'collect-feeding') {
    if (!running) {
      // 启动异步收集；失败只提示这一处，不覆盖循环内部给出的具体错误
      runGradingLoop().catch((e) => {
        toast('过卷收集启动异常：' + (e && e.message ? e.message : String(e)), true);
        updateStartButton();
      });
      return;
    }
    toast(act.waitTotal
      ? '网站分发量还没读到，先检查阅卷网站登录/任务列表，再点主按钮重试'
      : `正在过卷收集 ${act.done}/${act.n}，这一期只下载原卷、不判分；收集完成再点主按钮分8路`,
      !!act.waitTotal, 6000);
    return;
  }
  if (act.kind === 'collected') {
    if (collectActionBusy) return;
    collectActionBusy = true;
    try {
      // F284（2期）：补建pK图+pool索引 → 写完成标记 → 建静态8路清单 → 切 dispatched → 复制总控指令。
      // 静态清单必须等 collectPrepareDispatch 建好 pool/index.jsonl 之后再建，否则必报"索引空"。
      toast('正在准备8路判分（建静态清单+复制指令）…', false, 4000);
      const prep = await window.api.collectPrepareDispatch().catch((e) => ({ ok: false, error: e && e.message ? e.message : String(e) }));
      if (!prep || !prep.ok) { toast('判分准备失败：' + ((prep && prep.error) || '未知错误') + '，点主按钮重试', true); return; }
      const mc = await window.api.collectMarkComplete().catch((e) => ({ ok: false, error: e && e.message ? e.message : String(e) }));
      if (mc && mc.ok === false) { toast('写收集完成标记失败：' + (mc.error || '未知错误') + '，点主按钮重试', true); return; }
      const bb = await window.api.gradeBuildStaticBatches().catch((e) => ({ ok: false, error: e && e.message ? e.message : String(e) }));
      // AI 主控还没把标准答案整理好时，不挡老师进入下一步：先把已收齐的卷交给 AI，
      // 主控提交 rubric.ai.json 后由软件自动重建8路清单；老师不用再点一次或手工确认。
      const waitingAiRubric = !!(bb && !bb.ok && bb.waitingRubric);
      if (!bb || (!bb.ok && !waitingAiRubric)) { toast('生成8路静态清单失败：' + ((bb && bb.error) || '未知错误') + '，点主按钮重试', true); return; }
      const ps = await window.api.collectSetPhase('dispatched').catch((e) => ({ ok: false, error: e && e.message ? e.message : String(e) }));
      if (!ps || !ps.ok) { toast('切换判分阶段失败：' + ((ps && ps.error) || '未知错误') + '，点主按钮重试', true); return; }
      await refreshSession();   // phase在会话里，refresh后 collectDispatched() 即生效
      // 静态 8 路：卷已按班分进 p1..p8/batch.json，子代理自己读自己的文件夹；
      // 这里不再调用 offlineDispatch 动态派活；红框/分类的 dispatch 由 offlinePoll 每5秒重建。
      // 复制一评总控指令（8路评分+1路红框+1路分类），老师在WB新会话粘贴发送、回复"开始"开始判分
      collectStartFlagOn = false;
      collectInterrupted = false;
      collectLastSpeedDone = -1;
      collectNoSpeedSince = 0;
      const w = await window.api.wakeWorkbuddy().catch((e) => ({ copied: false, error: e && e.message ? e.message : String(e) }));
      const laneCount = Array.isArray(bb.lanes) ? bb.lanes.length : prep.lanes;
      toast(waitingAiRubric
        ? `已收齐 ${prep.total} 份卷${prep.noImage ? `（${prep.noImage}份图缺失）` : ''}；` + (w && w.copied
          ? 'AI 指令已复制到 WorkBuddy。发送后 AI 会直接从原答案整理评分标准，核对页自动显示并开始判分，无需确认。'
          : 'AI 指令复制失败，请点主按钮重试。')
        : `已备好 ${prep.total} 份静态清单（${laneCount}路）${prep.noImage ? `，${prep.noImage}份图缺失` : ''}；`
          + (w && w.copied ? '8路指令已复制，去WB新会话粘贴发送，AI 会自动核对原答案并开始判分'
            : '已切换判分阶段，但复制指令失败；点主按钮重试复制'), !w || !w.copied, 15000);
    } finally {
      collectActionBusy = false;
      updateStartButton();
    }
    return;
  }
  // F284：8路判分中，点主按钮=恢复键——未开始/中断时重发指令；正常判分中不打扰子代理，只恢复监控
  if (act.kind === 'collect-running') {
    if (collectActionBusy) return;
    collectActionBusy = true;
    try {
      if (apiModeNow() && !apiAutoMode) {
        if (!cfg || !cfg.apiKey) {
          toast('当前是独立 AI 模式，但还没填 API 密钥。请点右上角「新建 / 更换阅卷任务」，在第 5 步填写自己的接口、密钥和模型；保存后才能开始。', true, 14000);
          return;
        }
        await apiStartGrading();
        return;
      }
      let started = collectStartFlagOn;
      try {
        const sf = await window.api.startFlagState();
        started = !!(sf && sf.exists);
      } catch (e) {}
      collectStartFlagOn = started;
      const interrupted = !!act.interrupted;
      const wasRunning = running;
      if (!running) {
        runGradingLoop().catch((e) => {
          toast('恢复8路判分监控失败：' + (e && e.message ? e.message : String(e)), true);
          updateStartButton();
        });
      }
      if (!apiModeNow() && (!started || interrupted)) {
        // 还没开始，或判分已中断：重发指令/重开 WB；不自动判分，等老师粘贴发送并回复「开始」
        const w = await window.api.wakeWorkbuddy().catch((e) => ({ copied: false, error: e && e.message ? e.message : String(e) }));
        collectStartFlagOn = false;   // wakeWorkbuddy 明确删除 start.flag
        collectInterrupted = false;
        collectLastSpeedDone = -1;
        collectNoSpeedSince = 0;
        toast(w && w.copied
          ? (interrupted
            ? '8路判分已中断，指令已重新复制；去 WorkBuddy 粘贴发送并回复「开始」继续'
            : '8路指令已重新复制；去 WorkBuddy 粘贴发送并回复「开始」')
          : '复制指令失败，请稍后再点', !w || !w.copied, 8000);
      } else if (apiModeNow()) {
        toast(interrupted
          ? '8路判分已中断，已重试恢复判分监控；当前是 API 模式，不唤醒 WorkBuddy'
          : '已重试恢复判分监控；当前是 API 模式，不唤醒 WorkBuddy', false, 6000);
      } else {
        toast(wasRunning
          ? '8路判分中；软件每5秒自动收结果/回评'
          : '8路判分监控已恢复；软件每5秒自动收结果/回评', false, 6000);
      }
    } finally {
      collectActionBusy = false;
      updateStartButton();
    }
    return;
  }
  // F284（判满先待命）：老师点此确认切尾卷——关掉收集模式，主循环按正常流程进尾卷期
  if (act.kind === 'collect-ready') {
    if (collectActionBusy) return;
    collectActionBusy = true;
    try {
      // 权威源在会话：清 offlinePhase 即退出收集模式（config.collectFirst 是启动开关，不动它，避免重开会话回滚）
      const ps = await window.api.collectSetPhase('').catch((e) => ({ ok: false, error: e && e.message ? e.message : String(e) }));
      if (!ps || !ps.ok) { toast('退出收集模式失败：' + ((ps && ps.error) || '未知错误') + '，点主按钮重试', true); return; }
      await refreshSession();
      collectStartFlagOn = false;
      collectInterrupted = false;
      collectLastSpeedDone = -1;
      collectNoSpeedSince = 0;
      toast(act.noCollect
        ? '题量全部留尾，已退出收集模式；尾卷逐份判'
        : '8路判分已完成收集模式；已退出收集，尾卷逐份判剩下的留尾卷', false, 12000);
    } finally {
      collectActionBusy = false;
      updateStartButton();
    }
    return;
  }
  // F244/F250：主按钮＝建二评表单→表单满才进二评（复制指令开 WB）。
  if (act.kind === 'reconcile' || act.kind === 'second-enter') { await reconcileThenSecond(); return; }
  if (act.kind === 'rescore') {
    const st = await offlineRescoreBatch(999);
    if (st.busy) toast('回评正在写，请稍等', false, 2500);
    else if (st.integrityHeld) toast('自动回写已锁定，本次没有继续提交：' + (st.stopped || '请先核对网站成绩'), true, 15000);
    else if (st.done) toast(`离线补分：已写回 ${st.done} 份` + (st.fail ? `，${st.fail} 份没写进去` : ''));
    else if (st.fail) toast(`${st.fail} 份没写进去，请检查阅卷窗口登录和回评列表`, true);
    await refreshSession();
    return;
  }
  if (act.kind === 'agentdown') { await recoverGradeSession(act); return; }
  if (act.kind === 'review') {
    // F119/F131：尾卷期点核对=开第三批——唤醒已收敛到 mainAction 开头的 F131 统一块（三类按钮共用），
    // 这里只负责进对应核对页（改分软件能做），AI 接管后才开始复核。第三批结束闸门见 mainButtonText。
    // F129（2026-12-07 23:17）：主按钮「核对 N 份抽检卷」进去要看的是 auditPool 那批卷，
    // 不是 gate.items（尾卷期只剩 1 份尾卷）。用 onlyNos 模式按卷号开，确认后 allReviewed 自动销卷。
    if (act.audit && Array.isArray(act.auditNos) && act.auditNos.length) {
      openReview(null, false, act.auditNos);
    } else {
      openReview();
    }
    return;
  }
  if (act.kind === 'blocker') { openBlockerReview(); return; }
  if (act.kind === 'judge') { openUndecidedReview(); return; }
  if (act.kind === 'recheck') {
    // 已经有批次在判：绝对不能重建（重建会把子代理正在读的那一批换掉，它写回的结果会因
    // createdAt 对不上被整批丢弃）。这里只把「收结果」接上，老师不用再点。
    let pend = null;
    try { pend = await window.api.recheckBatchPoll(); } catch (e) { pend = null; }
    const pendAge = pend && pend.createdAt ? Date.now() - Number(pend.createdAt) : Infinity;
    if (pend && pend.ok && Number(pend.total) > 0 && (pend.items || []).length < Number(pend.total) && pendAge < 30 * 60 * 1000) {
      watchRecheckResults(`这批 ${pend.total} 份还在判（已出 ${(pend.items || []).length} 条），接着等就行，不用再点`);
      toast('这一批已经在判了，软件接着收结果，不用再点复核');
      return;
    }
    const ok = await recheckBeforeGrading(act.n);
    if (!ok) return;
    await refreshStats(true);
    // 老师 2026-12-03 21:00：AI 卷改分已直接回评，syncPending 不挡流程
    if (standingBlock()) return;
    runGradingLoop();
    return;
  }
  if (act.kind === 'relearn') { await runRelearnRecheck(); return; }
  // F291：本任务已 done、网站又追加新卷——老师点「点此继续」先确认，确认后跳新建任务向导
  // 按网站最新分发量续批。不自动改 phase、不自动续跑，旧任务成绩保留在历史记录。
  if (act.kind === 'resume-task') {
    const ok = await askResumeConfirm(`网站新增了 ${act.n} 份待判卷。要现在继续批改吗？`);
    if (!ok) return;
    resumeExtraPapers = 0;
    switchView('setup');
    setWizardStep(1);
    toast('已进入新建任务向导，按网站最新分发量继续批改');
    return;
  }
  if (act.kind === 'continue-exam') {
    await continueExamNextQuestion();
    return;
  }
  if (act.kind === 'done') {
    switchView('setup');
    setWizardStep(1);
    toast('本次任务已完成，可以新建下一个任务');
    return;
  }
  // F191：尾卷默认走「老师直接判」——主按钮和工具栏「直接判尾卷」是同一个入口，
  // 都走 tailDirectFetchAndShow（连续判：判完自动抓下一份）。旧版这里是单份直判、判完不换卷，
  // 老师点主按钮就走进旧逻辑 → 卡住不换卷。两个入口必须合一，行为一致。
  if (act.kind === 'grade' && act.tailRun && window.api.tailDirectFetch) {
    await tailDirectFetchAndShow();
    return;
  }
  // F143：API 模式全程由内置 worker 驱动——不重复起 WB 主循环（会双份过卷/双份判分）。
  if (apiModeNow()) {
    if (apiAutoMode && running) toast('API 批改正在运行：尾卷默认由你直接看原卷填分；AI 会自动画框分类', false, 6000);
    else toast('请在第4步「用 API 开始批改」启动内置 AI；尾卷点主按钮即可自己填分', true, 8000);
    return;
  }
  startGrading();
}

// 核对完最后一份后的自动流水线：放行 → 复核 → 同步 → 接着批改
let gatePipelineBusy = false;
async function afterGateDone() {
  if (gatePipelineBusy) return;
  // 尾卷闸门是「一卷一阅」的一份一闸门：放行后要留在核对页等下一份，不能弹回工作台。
  const wasTail = !!(currentView && currentView.gate && currentView.gate.type === 'tail');
  gatePipelineBusy = true;
  try {
    const ap = await window.api.sessionApprove();
    if (!ap || !ap.ok) { toast((ap && ap.error) || '放行失败', true); return; }
    await refreshSession();
    if (wasTail) toast('这一份尾卷已放行，正在提交并准备下一份…');
    else closeReview();

    const todo = Number((currentView || {}).recheckTodo || 0);
    if (todo > 0) {
      const ok = await recheckBeforeGrading(todo);
      if (!ok) return;                 // 复核没跑完：停在原地，主按钮会写「复核 N 份」
    }
    await refreshStats(true);
    // 老师 2026-12-02 12:54：核对闸门批完 = 老师已逐份看过，这批改分自动同步回网站，
    // 不再让老师多点一次「同步」（那次确认已经包含在逐份核对里了）。
    // 只同步本闸门里核对过的卷，不影响别处产生的待同步改分（那些仍要老师确认）。
    const gateNos = ((currentView && currentView.gate && currentView.gate.items) || [])
      .filter(it => it && it.resolved).map(it => String(it.no));
    if (gateNos.length && Number((currentView || {}).syncPending) > 0) {
      await syncPendingToSite(gateNos.map(no => ({ no })));
      await refreshSession();
      await refreshStats(true);
    }
    // 先让老师把判不了的判掉：批完抽检就该接着批难卷——自动跳难卷核对页（老师 12:54）
    if (Number((currentView || {}).pendingJudgement) > 0) {
      const recs = (currentSession && currentSession.records) || [];
      const hardNos = [...new Set(recs.filter(r => r.recheckState === 'undecided'
        || (r.score == null && r.offlineState === 'undecided')).map(r => String(r.no)))];
      if (hardNos.length) {
        toast(`抽检批完了，接着判 ${hardNos.length} 份难卷`, false);
        openReview(null, false, hardNos);   // 自动跳难卷核对页，老师接着批
        return;
      }
    }
    // 老师 2026-12-03 21:00：AI 卷改分已直接回评，syncPending 不挡流程
    if (standingBlock()) return;
    if (Number((currentView || {}).recheckTodo || 0) > 0) { updateStartButton(); return; }
    // 尾卷暂停期：核对卷核完 → 先看难卷 → 再进尾卷（老师 2026-12-03 08:20）
    if (await openNextTailQueue()) return;
    toast('接着批改');
    // F154：闸门确认后必须重启循环——尾卷闸 break 时 running 还挂着 true，
    // 普通 runGradingLoop() 会被 if(running) 挡住，老师确认后没人判下一份。
    runGradingLoop({ force: true });
  } finally {
    gatePipelineBusy = false;
    updateStartButton();
  }
}

// 尾卷暂停期：核对页里三类卷自己往下跳（老师 2026-12-03 08:20 定）。
// ① 核对卷（抽检池）→ ② 难卷 → ③ 尾卷：一类改完就自动开下一类，老师不用退回工作台再点按钮。
// 返回 true 表示已经接手（核对页已经切到下一类），调用它的地方就别再 closeReview/开主循环了。
async function openNextTailQueue() {
  if (!atTailPause()) return false;
  await refreshStats(true);
  const a = nextAction();
  // 开了核对页才算接手：万一列表是空的（数据刚被别处清掉），openReview 只会弹一句 toast 不切视图，
  // 这时候要是返回 true，调用方就会跳过「接着批改」，整条流水线停在这儿。
  const opened = () => !!($('view-review') && $('view-review').classList.contains('active'));
  if (a.kind === 'review' && a.tail) {
    // 尾卷闸门是一份一开的：闸门在就直接进核对页，等软件判好下一份原地换。
    if (currentView && currentView.gate && currentView.gate.type === 'tail') {
      toast(`接着核对尾卷（还剩 ${tailLeftTotal()} 份，一份一份来）`, false);
      openReview();
      return opened();
    }
    return false;   // 尾卷还没判出来：交给主循环去判，别在这儿空开一个空列表
  }
  if (a.kind === 'judge') {
    toast(`接着判 ${a.n} 份 AI 判不了的卷`, false);
    openUndecidedReview();
    return opened();
  }
  if (a.kind === 'review' && a.audit) {
    toast(`接着核对 ${a.n} 份抽检卷`, false);
    // F129：尾卷期抽检池走 auditNos（onlyNos 模式），不读 gate.items（尾卷那1份）
    if (Array.isArray(a.auditNos) && a.auditNos.length) openReview(null, false, a.auditNos);
    else openReview();
    return opened();
  }
  return false;
}

// 判完 AI 判不了的那几份之后：只往前走，不替老师同步改分
// （2026-11-29 01:51 的教训：这里原来自动 syncPendingToSite，老师判完最后一份，
//   40 多份改分就被默默回评到网站了，老师根本不知道。改学生分数只能老师点。）
async function autoContinueAfterJudge() {
  if (gatePipelineBusy) return;
  gatePipelineBusy = true;
  try {
    await refreshStats(true);
    if (standingBlock()) return;
    // 老师 2026-12-02 12:57：难卷批完，如果 AI 复核有问题（recheckTodo>0），
    // 先把这些有问题的卷推到核对页让老师看，而不是直接进尾卷核对页。
    if (Number((currentView || {}).recheckTodo || 0) > 0) {
      const recs = (currentSession && currentSession.records) || [];
      const problemNos = [...new Set(recs.filter(r =>
        (r.needsRecheck && !r.allReviewed) || r.recheckState === 'undecided'
        || (r.recheckState === 'changed' && r.siteSyncPending)
      ).map(r => String(r.no)))];
      if (problemNos.length) {
        toast(`难卷判完了，${problemNos.length} 份复核有问题的卷先看一遍，再进尾卷`, false);
        openReview(null, false, problemNos, false, null, false, true);
        return;
      }
      updateStartButton();
      return;
    }
    const ph = String((currentView || {}).phase || '');
    if (ph === 'done') return;
    // 尾卷暂停期：难卷判完直接跳尾卷核对（老师 2026-12-03 08:20 定的「三类卷自己跳转」）
    if (await openNextTailQueue()) return;
    toast('接着批改');
    // F154：难卷闸确认后同样要 force 重启（running 可能还挂着 true）
    runGradingLoop({ force: true });
  } finally {
    gatePipelineBusy = false;
    updateStartButton();
  }
}

function updateStartButton() {
  const b = $('btnStart');
  const gated = gateBlocking();
  const archived = !!(currentView && currentView.archived);
  if ($('btnArchiveTask')) $('btnArchiveTask').hidden = archived;
  if ($('btnArchiveHeader')) $('btnArchiveHeader').hidden = archived;
  if ($('btnSecondAgain')) $('btnSecondAgain').hidden = !(currentView && currentView.secondRecheck
    && window.__secondComplete && !archived && currentView.phase !== 'done');
  // F178：尾卷期显示「直接判尾卷」——绕开主控/AI预判，老师看原卷填分。
  // F199：工具栏「直接判尾卷」按钮已删——尾卷判卷统一走主按钮（F191 已让主按钮走连续判）。
  if (b && archived) {
    b.disabled = true;
    b.textContent = '已归档（只读）';
    b.title = '本任务已归档，不能再操作阅卷网站；请新建任务';
    b.classList.remove('main-act-judge');
    if ($('btnAuditNow')) { $('btnAuditNow').disabled = true; $('btnAuditNow').title = '任务已归档，不能抽检'; }
    return;
  }
  const quarantined = writebackQuarantineOf(currentView);
  if (b && quarantined) {
    b.dataset.act = 'writeback-quarantined';
    b.disabled = true;
    b.textContent = `自动回写已锁定（${quarantined.length} 份待核对）`;
    b.title = '提交后的全表核验未通过；软件不会再自动提交/重试。请先在智学网核对相应学生成绩：' + String(quarantined[0].error || quarantined[0].code || '');
    b.classList.remove('main-act-judge');
    return;
  }
  if (b) {
    const act = nextAction();
    b.dataset.act = act.kind;
    // v374 老逻辑（2026-12-04）：二评不需要页面入口，批次就绪后按钮锁"正在二评"并禁用。
    // F246（2026-12-09 老师实测卡点）：这条把 F244 的 reconcile/second-enter 盖掉了——
    // 二评批次一建好按钮就禁用，老师点不到"核对回评表并进入二评"，回评比对→二评衔接卡死。
    // 改：reconcile/second-enter 加入豁免名单，二评入口按钮照常显示、可点；
    // 只有真正"二评在后台跑且老师无事可做"时才保留禁用态。
    // F290（200份全时序按钮实测）：豁免名单必须含 'done'——二评判满无待定时 nextAction 返回 done，
    // 旧名单没有 done → secondRunning=true → 按钮禁用、卡在"正在二评200/200"、老师点不动也进不了归档。
    const secondRunning = !!(currentView && currentView.secondRecheck && !currentView.archived
      && currentView.phase !== 'done'
      && !['review', 'judge', 'blocker', 'relearn', 'reconcile', 'second-enter', 'done', 'continue-exam', 'resume-task', ...COLLECT_ACTION_KINDS, ...WEEKLY_ACTION_KINDS].includes(act.kind));
    if (secondRunning) {
      b.dataset.act = 'second';
      b.disabled = true;
      // 2026-12-05 老师定：二评按钮显示实时进度「正在二评 10/100」，不是死等。
      // recheckBatchPoll 是纯读 IPC（读 manifest+lane result 组装 items/total），不写数据。
      const paint = async () => {
        try {
          const st = await window.api.recheckBatchPoll().catch(() => null);
          const done = st && st.ok && Array.isArray(st.items) ? st.items.length : 0;
          const total = st && st.ok && Number(st.total) ? Number(st.total) : 100;
          if (b.dataset.act === 'second') b.textContent = `正在二评 ${done}/${total}`;
          window.__secondDone = done; window.__secondTotal = total;
        } catch (e) {}
      };
      paint();
      if (!window.__secondPollTimer) {
        window.__secondPollTimer = setInterval(() => {
          if ($('btnStart') && $('btnStart').dataset.act === 'second') paint();
          else if (window.__secondPollTimer) { clearInterval(window.__secondPollTimer); window.__secondPollTimer = null; }
        }, 5000);
      }
      // F148：API 模式复核已内置（F139），不是 WB 主控子代理
      b.title = apiModeNow()
        ? '二评由软件内置 AI 在后台执行（用你填的密钥），判完自动继续；这里不需要操作'
        : '二评由主控子代理在后台执行，判完会自动继续；这里不需要操作';
      b.classList.remove('main-act-judge');
      return;
    }
    // 闸门没核完时按钮就是「核对」，必须能点；批改/复核/同步正在跑才禁用，避免老师连点两次
    // 例外（2026-12-03 08:46）：复核是「子代理并行做」的后台活，老师这边的核对/定分/判尾卷
    // 不能被它一起禁用——否则尾卷暂停期只有 31 份复核在等子代理时，主按钮上写「正在复核…」
    // 且点不动，老师连「判 12 份尾卷」都点不着（和 mainAction 里的放行清单同一口径）。
    // F249：reconcile/second-enter（表单期）加入豁免——后台日常复核/主循环残留都不该禁用
    // 二评表单入口（一评已结束，没有判卷主线可保护）。
    const formPhase = act.kind === 'reconcile' || act.kind === 'second-enter';
    const recheckBlocking = !!recheckRunning && !['review', 'judge', 'tail', 'grade', 'reconcile', 'second-enter', 'continue-exam', 'resume-task', ...COLLECT_ACTION_KINDS, ...WEEKLY_ACTION_KINDS].includes(act.kind);
    // 老师 2026-12-04 01:56：尾卷期按钮始终显示时序表的下一步动作（判 N 份尾卷 / 核对尾卷），
    // 不显示"正在判下一份尾卷…"这种进度态、也不禁用——尾卷判卷是后台的，
    // 老师点按钮是进核对页（尾卷页准备好才能跳转），两者不冲突。
    // 只有非尾卷期的普通批改才禁用防连点。
    const tailPhase = atTailPause();
    const ledgerBlocked = act.kind === 'ledger-blocked';
    // F328：收集四态（收集中/待派8路/8路判分中/判满待切尾卷）必须始终可点——
    // 主循环running、后台复核、同步都不能把主按钮锁成「批改中…」；点击由mainAction按真实阶段恢复。
    const collectAction = COLLECT_ACTION_KINDS.includes(act.kind) || WEEKLY_ACTION_KINDS.includes(act.kind);
    // F249：表单期(reconcile/second-enter)不被 running 残留禁用——一评已结束，
    // 主循环若还没退干净也不该挡住老师建表单/进二评。
    // 周测写回正由主进程单飞执行时按钮只显示进度、暂时禁用防连点；接管等待登录时仍可点（把网站窗口叫出来）。
    b.disabled = (act.kind === 'weekly-writing' || act.kind === 'weekly-done') ? true
      : (formPhase || collectAction || ledgerBlocked ? false
        : (tailPhase ? (recheckBlocking || !!syncing) : (!!running || recheckBlocking || !!syncing)));
    b.textContent = formPhase || collectAction || ledgerBlocked ? mainButtonText(act)
      : ((!tailPhase && running) ? '批改中…'
      : (recheckBlocking ? '正在复核…' : (syncing ? '同步中…' : mainButtonText(act))));
    b.title = (formPhase || collectAction || ledgerBlocked) ? mainButtonTip(act)
      : ((!tailPhase && running) ? '正在批改，先别重复点'
      : (recheckBlocking ? '复核子代理正在逐份判，判完会自动往下走'
        : (syncing ? '正在逐份改回网站，等这一批走完再点' : mainButtonTip(act))));
    b.classList.toggle('main-act-judge', act.kind === 'judge');
  }
  // 立即抽检只在批改进行中可用：闸门未过、任务结束、还没开始时都点不动
  const au = $('btnAuditNow');
  if (au) {
    const ph = String((currentView && currentView.phase) || '');
    au.disabled = !currentView || gated || ph === 'done' || (ph !== 'running' && ph !== 'trial');
    au.title = au.disabled
      ? (gated ? '难卷闸门没放行，先核对完这份' : '批改进行中才能立刻抽检')
      : '立刻抽一批已批改的卷摆到「待核对」里，攒着看不打断批改';

  }
  renderTodoBar();
  // 周测父任务：在通用逻辑之后统一覆盖成逐题汇总口径（非周测会话直接返回，不碰 DOM）
  paintWeeklyParentChrome();
}

// 待办一屏：四个数字（待核对 / 待判 / 待复核 / 待同步），点哪个跳哪
function renderTodoBar() {
  const bar = $('todoBar');
  if (!bar) return;
  const v = currentView;
  bar.hidden = !v;
  if (!v) return;
  const cv = canonicalView(v);
  const ledgerIssue = ledgerIssueOf(v);
  // F129：抽检只数真正待核对的抽检卷，不再混入尾卷闸门——尾卷有了自己的独立入口。
  const auditAction = tailQueueAction();
  const reviewTodoN = (auditAction && auditAction.audit) ? (Number(auditAction.n) || 0) : 0;
  // 尾卷独立入口：尾卷闸门、已判未交、剩余留尾三者取最大；不改变主按钮的 抽检→难卷→尾卷 顺序。
  let tailLeftN = 0;
  try { tailLeftN = Number(tailLeftTotal()) || 0; } catch (e) {}
  const tailGateN = (v.gate && v.gate.type === 'tail' && Array.isArray(v.gate.unresolved))
    ? v.gate.unresolved.length : 0;
  const tailUnsentN = ((currentSession && currentSession.records) || []).filter(r =>
    r && (r.tailPred || r.tailConfirm) && r.score != null && !r.siteSubmitted && r.siteSubmitState !== 'submitted'
  ).length;
  // 两本账有差异时，不能一边显示“网站还剩 8 份未阅”，一边按本机旧账挂出“尾卷 12 份”入口。
  const tailTodoN = ledgerIssue ? 0 : Math.max(tailGateN, tailUnsentN, tailLeftN);
  // 周测父任务：难卷保存在对应题目的子会话里。父页仍复用原版「难卷 N 份」待办胶囊，
  // 但数字取周测计划各题合计，点击后按题打开子会话的定分页（不是让老师自己去历史记录里找）。
  const weeklyParentTodo = (typeof weeklyParentNow === 'function' && !!weeklyParentNow());
  const weeklyReviewCounts = weeklyParentTodo && weeklyParentPlan && weeklyParentPlan.ok === true && weeklyParentPlan.review
    ? weeklyParentPlan.review.counts : null;
  const weeklyCount = (k) => Math.max(0, Number(weeklyReviewCounts && weeklyReviewCounts[k]) || 0);
  const weeklyHardN = weeklyReviewCounts
    ? weeklyCount('hard')
    : (weeklyParentTodo && weeklyParentPlan && weeklyParentPlan.ok === true
      ? Math.max(0, Number(weeklyParentPlan.overall && weeklyParentPlan.overall.undecided) || 0) : 0);
  const weeklyReviewN = weeklyReviewCounts
    ? ['hard', 'recheck', 'audit', 'tail'].reduce((a, k) => a + weeklyCount(k), 0) : 0;
  const items = v ? [
    { kind: 'review', el: 'todoReview', n: weeklyParentTodo && weeklyReviewCounts ? weeklyReviewN : reviewTodoN, weeklyAll: !!(weeklyParentTodo && weeklyReviewCounts) },
    // 「未给分归类」是分类入口，不是催办：老师想看就看，不看不影响批改
    { kind: 'classify', el: 'todoClassify', n: weeklyParentTodo ? Number((weeklyParentPlan && weeklyParentPlan.classifyGroups) || 0) : Number(v.classifyGroups || 0), entry: true },
    { kind: 'judge', el: 'todoJudge', n: weeklyParentTodo ? 0 : Number(v.pendingJudgement || 0), weeklyParent: weeklyParentTodo },
    { kind: 'tail', el: 'todoTail', n: weeklyParentTodo ? 0 : tailTodoN }
    // 2026-12-05：去掉「复核 N 份」pill——日常同类卷复核是后台活，不占催办入口（老师 12-03 口径）。
    // 复核入口保留在核对页/日志里可看。
    // 老师 2026-12-03 20:35 去掉「同步」pill；21:00 去掉「看改分」pill——
    // AI 卷改分已直接回评，老师改分/看改分统一到同类卷的标注里，不再有独立入口。
  ] : [];
  let any = false;
  items.forEach(it => {
    const pill = bar.querySelector(`[data-todo="${it.kind}"]`);
    if (pill && it.kind === 'review') {
      pill.innerHTML = it.weeklyAll
        ? `周测待办 <b id="todoReview">${it.n}</b> 份`
        : '抽检 <b id="todoReview">0</b> 份';
    }
    const num = $(it.el);
    if (num) num.textContent = String(it.n);
    if (pill) pill.hidden = !it.n;
    // F106/F107：三个 pill 都带进度条（像辅助批阅按钮）。
    // 同类卷=子代理分组涉及份数/已批改份数（子代理活）；核对、判=老师已处理份数/对应总数（老师的活）。
    let progDone = null, progTotal = 0, progTip = '';
    if (it.kind === 'classify') {
      progDone = Number(cv.classifyCovered || 0);
      progTotal = Number(cv.classifyTotal || 0);
      progTip = `同类卷：已归类覆盖 ${progDone}/${progTotal} 份已判待归类卷（分子分母同一集合；不含教师已定分卷，也不拿已过卷或已批改总数当分母）；数字是组数，点进去看每个得分点下的写法`;
    } else if (it.kind === 'review') {
      if (it.weeklyAll) {
        progDone = null; progTotal = 0;
        const parts = [['hard', '难卷'], ['recheck', '二评'], ['audit', '抽检'], ['tail', '尾卷']]
          .filter(([k]) => weeklyCount(k) > 0).map(([k, name]) => `${name} ${weeklyCount(k)} 份`);
        progTip = `周测全部题目共 ${it.n} 份待办：${parts.join('、') || '无'}；点这里在同一张核对页逐份处理，不再跳去子会话`;
        if (pill) { pill.style.removeProperty('--cl-progress'); pill.title = progTip; }
      } else {
        progDone = Number(v.auditResolved || 0); progTotal = Number(v.auditTotal || 0);
        progTip = `核对：你已核对 ${progDone}/${progTotal} 份`;
      }
    } else if (it.kind === 'judge') {
      if (it.weeklyParent) {
        progDone = null; progTotal = 0;
        progTip = `周测难卷 ${weeklyHardN} 份待老师定分；点这里切到有难卷的题目并打开定分页`;
        if (pill) { pill.style.removeProperty('--cl-progress'); pill.title = progTip; }
      } else {
        progDone = Number(v.judgeResolved || 0); progTotal = Number(v.judgeTotal || 0);
        progTip = `判：你已定分 ${progDone}/${progTotal} 份难卷`;
      }
    }
    if (pill && progDone != null) {
      const pct = progTotal > 0 ? Math.max(0, Math.min(100, Math.round(progDone / progTotal * 100))) : 0;
      pill.style.setProperty('--cl-progress', pct + '%');
      pill.title = progTip;
    }
    if (pill && it.kind === 'tail') {
      pill.title = '尾卷：看原卷填教师分、按此分通过；提交后自动抓网站下一份。';
    }
    // 「看改分」「未给分归类」只是入口，不算「待你处理」，别把「没有要你动手的」这句话顶掉
    if (it.n && it.kind !== 'changed' && !it.entry) any = true;
  });
  // 同步 pill 已从 items 移除，显式藏掉静态元素（否则它保持上一次的显示状态）
  const syncPill = bar.querySelector('[data-todo="sync"]');
  if (syncPill) syncPill.hidden = true;
  if ($('todoNone')) {
    $('todoNone').hidden = any;
    // F313：收集期这句"点主按钮继续批改"会误导（没派子代理、没在批改）
    if (ledgerIssue) {
      $('todoNone').textContent = `先核对网站多出的 ${ledgerIssue.unattributedSite} 条已阅记录；核清前不继续尾卷录入`;
    } else if (!any && collectFirstOn() && currentView && !currentView.archived && currentView.phase !== 'done') {
      $('todoNone').textContent = '正在过卷收集，不用动手；收集完成后点主按钮「收集完成·分8路」再判分';
    } else if (!any) {
      $('todoNone').textContent = '没有要你动手的，点右边主按钮继续批改就行';
    }
  }
  // 离线并行批改：把队列进度摆出来。老师最该盯的是「判好还没回评」——
  // 那个数大于 0 就意味着网站上还挂着 0 分。
  // 开关关掉也照常显示：队列没结的卷还在网站上挂着 0 分，不能因为关了开关就看不见。
  if ($('todoOffline')) {
    const o = v.offline || {};
    if (o.enabled || cv.queued || cv.awaitingRescore || cv.awaitingTeacher) {
      // F323：收集期没派子代理、不判分——别显示"判分中/等判"，显示收集进度
      if (cv.collecting && !v.archived && v.phase !== 'done') {
        $('todoOffline').innerHTML = `过卷收集 · 已下载 ${Number(cv.passed) || 0} 份（未派子代理）`;
        $('todoOffline').hidden = false;
      } else {
      const bits = [];
      if (cv.queued) bits.push(`待AI判 ${cv.queued}`);
      if (cv.awaitingRescore) bits.push(`待回写 ${cv.awaitingRescore}`);
      if (cv.awaitingTeacher) bits.push(`待老师定分 ${cv.awaitingTeacher}`);
      $('todoOffline').innerHTML = `离线 ${o.lanes || 8} 路 · ` + (bits.length ? bits.join(' · ') : 'AI 队列空');
      $('todoOffline').hidden = false;
      }
      $('todoOffline').title = o.enabled
        ? `队列口径：待AI判 ${cv.queued}、待回写 ${cv.awaitingRescore}、待老师定分 ${cv.awaitingTeacher}。只表示机器当前欠账；已由AI写回真分 ${cv.speedDone} 份，网站已阅 ${cv.passed} 份仅作换取下一卷的流程参考。`
        : '离线并行批改已关，但这些卷还没结（网站上仍是 0 分）；点「判 N 份」定分写回去';
    } else {
      $('todoOffline').hidden = true;
    }
  }
  // 该得分点本来就 0 分的卷不进复核队列（复核必然同判），但要让老师知道它们去哪了（§12③）
  if ($('todoSkipZero')) {
    const z = Number(v.recheckSkipZero || 0);
    $('todoSkipZero').textContent = z ? `本来就 0 分 ${z} 份（不送复核）` : '';
    $('todoSkipZero').hidden = !z;
  }
}

// 立即抽检：额外开一次核对闸门，不动原有的周期计数
async function auditNow() {
  if (!currentSession) { toast('请先新建任务并开始批改', true); return; }
  if (gateBlocking()) { toast('难卷闸门没放行，先核对完再抽检', true); return; }
  const ph = String((currentView && currentView.phase) || '');
  if (ph !== 'running' && ph !== 'trial') { toast('批改还没开始，暂时没有可抽的记录', true); return; }
  const btn = $('btnAuditNow');
  if (btn) btn.disabled = true;
  try {
    const r = await window.api.sessionDraw();
    if (!r.ok) { toast(r.error || '抽检失败', true); return; }
    await refreshSession();
    const n = (currentView && currentView.gate) ? currentView.gate.items.length : 0;
    if (n) toast(`已抽出 ${n} 份摆到「待核对」里，看一份销一份；不影响批改`);
    else toast('没有可抽的记录', true);
  } finally {
    // 不能无脑把按钮放开：抽检成功后会进入闸门，此时按钮必须保持禁用
    updateStartButton();
  }
}

async function approveGate() {
  const r = await window.api.sessionApprove();
  if (!r.ok) { toast(r.error, true); return; }
  await refreshSession();
  toast('已放行，继续批改');
  runGradingLoop();
}

async function wakeWb() {
  const btn = $('btnWakeWb');
  if (btn) { btn.disabled = true; btn.textContent = '已复制'; }
  try {
    cfg = collectConfig();
    await window.api.writeConfig(cfg);
    const r = await window.api.wakeWorkbuddy();
    if (r && r.copied) {
      toast(r.launched
        ? '已复制本次改卷指令并打开 WorkBuddy，粘贴发送即可'
        : ('已复制本次改卷指令' + (r.error ? '；' + r.error : '，请到 WorkBuddy 粘贴发送')), !!(r.error && !r.launched));
      } else {
      toast((r && r.error) || '复制指令失败', true);
    }
  } catch (e) {
    toast('复制指令失败：' + (e && e.message ? e.message : String(e)), true);
  } finally {
    if (btn) {
      setTimeout(() => { btn.disabled = false; btn.textContent = '复制指令给 WorkBuddy'; }, 1800);
    }
  }
}

// 复核结束后把批改会话接回来：复核和批改可能用的是同一个 WorkBuddy 会话，
// 复核指令是「盯 batch.json」，不重新唤醒就会一直停在那儿，task.json 没人接。
// 这个文件标记只管流程，不碰任何分数。
async function wakeGradeAgentIfNeeded() {
  try {
    if (cfg && cfg.aiMode && cfg.aiMode !== 'wbproxy') return;
    const v = currentView || {};
    if (v.phase === 'done' || Number(v.todo || 0) <= 0) return;
    const w = await window.api.wakeWorkbuddy();
    if (w && w.copied) {
      toast(w.launched
        ? '复核完成：已复制继续批改指令并打开 WorkBuddy，粘贴发送就接着批'
        : ('复核完成：已复制继续批改指令' + (w.error ? '；' + w.error : '，请回 WorkBuddy 粘贴发送')), !!(w.error && !w.launched));
    }
  } catch (e) {
    // 唤醒失败不能挡住后面的批改循环：软件仍会照常投卷，老师可手动点「复制指令给 WorkBuddy」
  }
}

async function openSite() {
  // 工作台的「后台连接阅卷网站」= 自动登录读取并直接接管，不弹网站窗口
  await workspaceOpenSite('continue');
}

async function waitSiteReady() {
  const t0 = Date.now();
  while (Date.now() - t0 < 20000) {
    const r = await window.api.siteReadPaper();
    if (r.ok && (r.no || r.url)) return r;
    await sleep(600);
  }
  return null;
}

function roundStep(v, step) {
  const s = Number(step) > 0 ? Number(step) : 1;
  return Number((Math.round(Number(v) / s) * s).toFixed(4));
}

// 网站输入框会按满分截断；软件先夹紧，避免本地记录与网站实际分值不一致
function clampMaxScore(v) {
  const m = Number(cfg.maxScore) || Number(((assignment || []).find(a => a.fullScore != null) || {}).fullScore);
  return Number.isFinite(m) && m >= 0 ? Math.min(Number(v), m) : Number(v);
}

// 结构化得分点（§12）：AI 按评分标准逐点给的状态，是「同类卷按得分点收窄」的唯一依据。
// 没有就返回空数组——绝不从 reason 文本反推（同一正则换个窗口能从 67 跳到 137，不可信）。
function normalizeAiPoints(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  list.slice(0, 30).forEach((p, i) => {
    if (!p || typeof p !== 'object') return;
    const max = Number(p.max);
    if (!Number.isFinite(max) || max <= 0) return;
    let id = String(p.id || p.label || '').trim().replace(/\s+/g, '').slice(0, 24);
    if (!id) id = `得分点${i + 1}`;
    let uniq = id, n = 1;
    while (seen.has(uniq)) { n++; uniq = `${id}#${n}`; }
    seen.add(uniq);
    const gotRaw = Number(p.got);
    const got = Number.isFinite(gotRaw) ? Math.max(0, Math.min(max, gotRaw)) : 0;
    out.push({
      id: uniq,
      label: String(p.label || '').trim().slice(0, 40),
      max,
      got: roundStep(got, cfg.scoreStep),
      why: String(p.why || '').trim().slice(0, 80)
    });
  });
  return out;
}

// AI 标注保留有效红框；标签分值按最终得分重新分配，避免“框还在但分数对不上”。
// 只有定位不到任何有效框时才返回空数组，不再因为标签不一致把整组框全丢掉。
function normalizeAiAnnotations(list, score, hard, reason, points) {
  if (hard || score == null || !Array.isArray(list)) return [];
  const step = Number(cfg.scoreStep) > 0 ? Number(cfg.scoreStep) : 1;
  const unit = Math.min(step, 0.5);
  const total = Math.max(0, Number(score));
  let anns = list.slice(0, 20).map(a => ({
    x: Math.max(0, Math.min(100, Number(a && a.x) || 0)),
    y: Math.max(0, Math.min(100, Number(a && a.y) || 0)),
    w: Math.max(0, Math.min(100, Number(a && a.w) || 0)),
    h: Math.max(0, Math.min(100, Number(a && a.h) || 0))
  })).filter(a => a.w >= 3 && a.h >= 2);
  if (!anns.length || total <= 0) return [];
  if (anns.length > Math.floor(total / unit + 1e-6)) {
    anns = anns.slice(0, Math.max(1, Math.floor(total / unit + 1e-6)));
  }
  // 先从理由里提取实际给分点，如「给1分」「得分点1（1分）」
  const hits = [];
  const re = /(?:给|得|命中|记|计|得分点\d+（|（)\s*([0-9]+(?:\.[0-9]+)?)\s*分/g;
  let m;
  while ((m = re.exec(String(reason || ''))) !== null) {
    const v = roundStep(Number(m[1]), step);
    if (v > 0 && v <= total) hits.push(v);
  }
  let labels = null;
  if (hits.length && hits.length <= anns.length && Math.abs(hits.reduce((a, b) => a + b, 0) - total) < 1e-6) {
    anns = anns.slice(0, hits.length);
    labels = hits;
  } else {
    labels = [];
    let left = total;
    const per = roundStep(total / anns.length, step);
    for (let i = 0; i < anns.length; i++) {
      const v = i === anns.length - 1 ? left : Math.max(unit, Math.min(left - unit, per));
      labels.push(roundStep(v, step));
      left = roundStep(left - labels[i], step);
    }
  }
  // 有结构化得分点时，标签写成「第2空·1分」：红框和 points 一一对上，
  // 老师看卷就知道这一处是哪个点得的，同类卷列表也能按点对齐。
  // 数量对不上就退回纯分值，绝不硬配。
  const scored = (Array.isArray(points) ? points : []).filter(p => p.got > 0);
  const usePoint = scored.length === anns.length;
  return anns.map((a, i) => {
    const pid = usePoint ? scored[i].id : '';
    return { ...a, score: labels[i], point: pid, label: pid ? `${pid}·${labels[i]}分` : `${labels[i]}分` };
  });
}

function parseAiAnswer(text) {
  let obj = null;
  try { obj = JSON.parse(String(text)); }
  catch {
    const m = String(text).match(/\{[\s\S]*\}/);
    if (m) { try { obj = JSON.parse(m[0]); } catch {} }
  }
  if (!obj) return { score: null, confidence: 0, reason: 'AI 返回不是 JSON：' + String(text).slice(0, 120), hard: true, points: [], annotations: [] };
  let score = obj.score;
  if (score === '' || score == null) score = null;
  else {
    score = Number(score);
    if (!Number.isFinite(score)) score = null;
    else {
      score = roundStep(score, cfg.scoreStep);
      score = Math.min(Number(cfg.maxScore) || score, Math.max(0, score));
    }
  }
  let confidence = Number(obj.confidence);
  if (!Number.isFinite(confidence)) confidence = null;
  const reason = String(obj.reason || '');
  const hard = obj.hard === true || score == null || (confidence != null && confidence < 0.5 && /看不清|无法|不确定|模糊|潦草/.test(reason));
  const points = normalizeAiPoints(obj.points);
  const annotations = normalizeAiAnnotations(obj.annotations, score, hard, reason, points);
  return { score, confidence, reason, hard, points, annotations };
}

// 老师材料。**必须去重**：同一份文件常常既在「全部材料」里、又在「原题 / 评分标准」里各存一份，
// 旧写法把三处都推一遍 —— 实测本次原题 8632 字推了 2 遍、评分标准 3821 字推了 2 遍，
// prompt 从 30.8K 字虚胖到 18.4K 才算正常。每份卷都要付这个 prefill，白烧。
function buildReferenceMaterials() {
  const images = [];
  const cands = [];
  ['all', 'original', 'answer', 'rubric'].forEach(k => {
    const m = materials[k] || {};
    if ((m.text || '').trim()) cands.push({ label: MATERIAL_LABELS[k], name: '', text: String(m.text) });
    (m.files || []).forEach(f => {
      if (f.type === 'text' && (f.text || '').trim()) {
        cands.push({ label: MATERIAL_LABELS[k], name: String(f.name || ''), text: String(f.text) });
      } else if (f.type === 'image' && f.dataURL && images.length < 6) {
        images.push(f.dataURL);
      }
    });
  });
  const norms = cands.map(c => c.text.replace(/\s+/g, ''));
  const keep = cands.filter((c, i) => {
    const n = norms[i];
    if (!n) return false;
    // 同一个内容已经在前面收过 → 丢
    for (let j = 0; j < i; j++) if (norms[j] === n) return false;
    // 被别的块整段包住（「全部材料」天然含原题和评分标准）→ 丢，留长的那个
    for (let j = 0; j < norms.length; j++) {
      if (j !== i && norms[j].length > n.length && norms[j].indexOf(n) >= 0) return false;
    }
    return true;
  });
  const textParts = keep.map(c => c.name
    ? `【${c.label}：${c.name}】\n${c.text}`
    : `【${c.label}（老师粘贴）】\n${c.text}`);
  return { text: textParts.join('\n\n'), images };
}

// 老师判例：同一场考试里最贴近本次 std 的依据，后续评分必须参考。
// 两个坑：① 不能只取最近 6 条，更早的意见也是本场同题判例；
// ② feedback 链路写的是 feedbackComment，必须一起算，否则「待复核意见」永远进不了判例。
const TEACHER_CASES_TYPICAL = 8;    // 典型判例上限：每类问题取一条，不堆大量重复
const TEACHER_CASES_WEAK = 3;       // 「确认没问题」的判例最多补 3 条
const TEACHER_CASES_CHARS = 2600;   // 字符预算，避免 prompt 越滚越大把评分拖慢
const TEACHER_CASES_FIXES = 4;      // 「AI 判例理解纠正」最多带几条：只留最近被老师改回来的

// 老师意见的读法：它是「对 AI 判分理由的补充/纠正」，不是另起一条标准。
// 判例里必须先摆 AI 原判，再摆老师核定的分和补充说明，AI 才能顺着补充去理解同一个得分点。
function clip60(s) {
  const t = String(s || '').trim();
  return t.length > 60 ? t.slice(0, 60) + '…' : t;
}

// 软件自己写的流程性理由不算判例内容，别塞进 prompt 干扰判断
const CASE_REASON_NOISE = /^(教师看原卷后回评难卷|同类卷统一改分|难卷先暂交0分|暂交 0 分)$/;

// 「这条意见针对哪个得分点」显示成一句话：第一空 · 得分点2（CO2补偿点更低）
function pointTagText(t) {
  if (!t || !t.k) return '';
  const n = String(t.name || '').trim();
  const lb = String(t.label || '').trim();
  if (n && lb) return `${n}（${lb}）`;
  return n || lb;
}

function teacherCaseText(r) {
  if (!r) return '';
  const clean = s => String(s || '').trim().replace(/[。；;，,]+$/, '');
  const op = clean(r.teacherComment || r.feedbackComment);
  let tr = clean(r.teacherReason);
  if (CASE_REASON_NOISE.test(tr)) tr = '';
  const parts = [];
  if (op) parts.push(`老师补充：${op}`);
  // 判例必须写清针对哪个点：只写「老师核定 X 分」，AI 会拿它去套整卷，
  // 得分点1 的判法被套到得分点2 上就是这么来的（老师 15:17 要的）。
  const pt = r.teacherPoint || r.feedbackPoint;
  if (pt && pt.k) {
    const got = pt.got == null ? '' : `，该点原判 ${pt.got} 分${pt.max != null ? ` / 满分 ${pt.max}` : ''}`;
    parts.push(`这条意见针对「${pointTagText(pt)}」${got}`);
  }
  if (tr && tr !== op) parts.push(`老师理由：${tr}`);
  // AI 原判已由调用方拼在行首，这里不再重复
  return parts.join('；');
}

// 空白卷（0 分、理由里写明空白/未作答、且没有红框）不进判例
function isBlankPaperRec(r) {
  if (!r || Number(r.score) !== 0) return false;
  const text = `${r.reason || ''} ${r.teacherComment || ''} ${r.feedbackComment || ''}`;
  if (!/空白|未作答|未作|未写|没写|白卷/.test(text)) return false;
  return !(Array.isArray(r.annotations) && r.annotations.length);
}

function buildTeacherCaseNotes() {
  const recs = (currentSession && currentSession.records) || [];
  const strong = [], weak = [];
  recs.forEach(r => {
    if (!r || r.score == null) return;
    if (isBlankPaperRec(r)) return;
    // 必须老师真的核定过（核对 / 改分 / 回评）才算判例：
    // 只是被标了「待按此意见复核」的卷还没定论，尤其暂交 0 分的卷不能教 AI 给 0 分。
    const reviewed = !!(r.allReviewed || r.reviewedAt || /教师/.test(String(r.source || '')));
    if (!reviewed) return;
    if (r.pendingReview && !r.reviewedAt) return;
    const opinion = String(r.teacherComment || r.feedbackComment || r.teacherReason || '').trim();
    const changed = r.aiScore != null && Number(r.score) !== Number(r.aiScore);
    const byTeacher = /教师/.test(String(r.source || ''));
    if (!opinion && !changed && !byTeacher && !r.allReviewed) return;
    (opinion || changed || byTeacher ? strong : weak).push(r);
  });

  // 「只挑典型的」：同一条补充意见只作为一条判例，优先留带红框的那份（老师对照得分点最方便）
  const picked = [];
  const seen = new Set();
  strong.slice().reverse().forEach(r => {
    const opinion = String(r.teacherComment || r.feedbackComment || r.teacherReason || '').replace(/\s+/g, '');
    const key = opinion ? `op:${opinion}` : `sc:${r.score}`;
    if (seen.has(key)) {
      // 同一意见已收录：只有当已收录那份没红框、这份有红框时才替换
      const idx = picked.findIndex(x => x.key === key);
      if (idx >= 0 && !picked[idx].hasBox && Array.isArray(r.annotations) && r.annotations.length) {
        picked[idx] = { key, r, hasBox: true };
      }
      return;
    }
    if (picked.length >= TEACHER_CASES_TYPICAL) return;
    seen.add(key);
    picked.push({ key, r, hasBox: !!(Array.isArray(r.annotations) && r.annotations.length) });
  });
  // 「确认没问题」的只补少量，够 AI 知道哪些写法可以放行即可
  const weakPicked = weak.slice(-TEACHER_CASES_WEAK);

  const lines = [];
  let used = 0, dropped = 0;
  picked.map(x => x.r).concat(weakPicked).forEach(r => {
    // 先摆 AI 原判，再摆老师核定分和补充，形式和老师核对时的思考顺序一致
    const aiPart = r.aiScore != null
      ? `AI 原判 ${r.aiScore} 分${String(r.reason || '').trim() ? `（${clip60(r.reason)}）` : ''}`
      : (String(r.reason || '').trim() ? `AI 判断：${clip60(r.reason)}` : 'AI 判断');
    const extra = teacherCaseText(r);
    const line = `- 卷号 ${r.no || '难卷'}：${aiPart} → 老师核定 ${r.score} 分${extra ? `；${extra}` : ''}`;
    if (used + line.length > TEACHER_CASES_CHARS && lines.length) { dropped++; return; }
    lines.push(line);
    used += line.length + 1;
  });
  if (!lines.length && !recs.some(r => r && r.recheckConflict)) return '';
  // 老师亲手推翻过 AI 的复核结论：这几条是 AI 把判例套错了的地方，必须原样摆给 AI 看。
  // 只写「老师核定 X 分」是不够的——AI 会以为自己的判法没错，下一批照样套同一个错口径。
  const fixes = recs
    .filter(r => r && r.recheckConflict && r.score != null)
    .slice(-TEACHER_CASES_FIXES)
    .map(r => {
      const c = r.recheckConflict || {};
      const aiSc = c.score == null ? null : Number(c.score);
      const teSc = Number(r.score);
      const dir = aiSc == null ? '' : (teSc > aiSc ? 'AI 判低了' : 'AI 判高了');
      const op = String(r.teacherComment || r.feedbackComment || '').trim();
      return `- 卷号 ${r.no || '难卷'}：同一写法 AI 按判例判 ${aiSc == null ? '—' : aiSc + ' 分'}，老师改成 ${teSc} 分${dir ? `（${dir}）` : ''}${op ? `；老师补充：${clip60(op)}` : ''}`;
    });
  const body = lines.join('\n');
  const tail = dropped
    ? `（本场共 ${lines.length + dropped} 条可作判例，按典型程度列出 ${lines.length} 条）\n${body}`
    : body;
  if (!fixes.length) return tail;
  const blocks = [];
  if (tail) blocks.push(tail, '');
  blocks.push(
    '【AI 判例理解纠正（老师亲手改回来的，必须据此修正口径）】',
    ...fixes,
    '纠正记录的读法：这些分是老师在**同一份卷、同一个得分点**上对 AI 判法的直接否定。再遇到同样写法，一律按老师改后的分判，不要退回原来那套更严/更松的理解。'
  );
  return blocks.join('\n');
}

function buildPrompt(paper, referenceText) {
  const list = (cfg.assignment || []).map(a => `- ${a.no || '题目'}：${a.title || '按上传的评分标准给分'}${a.fullScore != null ? `（满分 ${a.fullScore}）` : ''}`).join('\n');
  const teacherNotes = buildTeacherCaseNotes();
  return [
    '你是严格的阅卷评分助手。只依据老师给出的评分标准给分，不得自行增加或删减给分点。',
    '',
    '【本次确认过的题目分配】',
    list || '（未列出，按老师材料判断）',
    '',
    '【页面识别题目】',
    String(paper.title || paper.pageTitle || ''),
    '【页面识别满分】' + (paper.fullScore == null ? '未识别' : paper.fullScore),
    '【本次满分】' + cfg.maxScore,
    '【给分步长】' + cfg.scoreStep,
    '',
    '【老师提供的材料（原题 / 答案 / 评分标准）】',
    referenceText || '（未提供文字材料）',
    '',
    '【本次评分标准（最高优先，冲突时一律以此为准）】',
    cfg.rubric || '（未提供）',
    '',
    '【老师补充过的判例（同一场考试的真实判例）】',
    teacherNotes || '（暂无）',
    '判例的读法：老师的话是在 AI 原判基础上补充/纠正**同一个得分点**的判法（例如「存在比较时没写 McG，就无法说明哪个组更大，所以该点不得分」），不是另起一条新标准。遇到同类卷面，按补充后的口径判断同一个得分点，不要自行扩大成新规则。',
    '',
    '【判定规则】',
    '- 标准写清的分值必须照给，不能四舍五入到标准之外的分数。',
    '【逐空对位·答非所问不给分·老师 2026-12-08 10:28 定】每个得分点必须到它**对应的那个空位**找答案，不能扫整张卷看到相关词就给分：①先把评分标准每个得分点对应到卷面具体空位（如「你的观点：」「理由：」、①②③那行各是一个空）；②逐空只读**写在这个空里**的内容判该空的分，别处写的再像也不算；③答非所问 got=0——该空写的内容完全不是在回答这个空的问题（如「理由：」空写净光合速率数值而非曲线对比），才叫答非所问；④绝不把写在 A 空的话挪去给 B 空的分。',
    '【否定意思按语境·老师 10:28 纠正】标准写「写出否定意思即可」时不要死抠有没有「不认同」三个字：题目问「该曲线是否说明了X？」学生答「未说明/无法说明/不能说明/未体现/没说明」就是否定（该曲线没有说明X），算否定意思、给1分（软件本地粗分也把「未说明/不能说明」判为否定，口径一致）。只有明确肯定（说明了/能说明）或答非所问才不得分。',
    '- 看不清、答案超出标准覆盖范围、或无法唯一确定给分时，判为难卷：hard=true，score=null，不要猜分。',
    '- 其余情况给出 score；reason 和每个 points[].why 都按统一的逐点格式写。',
    '',
    '【理由唯一统一格式·老师 2026-12-26 01:47 定】reason 固定写成「得分点一：简述学生实际答案，得几分/不得分；得分点二：……，不得分。」每个得分点一句，用分号连接，200 字以内。序号用中文、后半句只能由 got 决定。points[].why 只写“学生实际答案的简述”（20~40字，概括不抄原文，不写开头“得分点一”，不写“得几分/不得分/未得分”，软件会自动加序号和结果）；不得自写不同格式、原因推理、评分标准或前言后语。',
    '【返回格式】只返回严格 JSON，不要 Markdown，不要解释文字：',
    '{"score": 数字或null, "confidence": 0到1的数字, "reason": "得分点一：学生答案简述，得1分；得分点二：学生答案简述，不得分。", "points": [{"id":"得分点1","max":1,"got":1,"why":"学生答案简述"},{"id":"得分点2","max":1,"got":0,"why":"学生答案简述"}], "hard": true或false, "annotations": [{"x":0,"y":0,"w":0,"h":0,"score":1,"label":"1分"}]}',
    'annotations 给得分点红框：x/y/w/h 是相对原卷图的百分比(0-100)，label 写该点得分。',
    '【红框定位·必读】原卷图上部(y约0-20%)通常是印刷体题干、题号、得分点标签——**绝对不要框这些**；学生手写答案在题干下方的作答区(y约25-85%)。红框必须落在手写笔迹上、完整包住该得分点那一整段手写答案，不要框到印刷体题干/标签/空白横线/批改痕迹。',
    '【宁缺勿错】若你无法从图上分辨手写答案的确切位置，或框只能落在题干/标签上，就给 annotations:[]（空数组）——错框比无框更糟。绝对不要把框放在图片顶部 20% 内。',
    '所有 annotation 的分数标签相加必须等于 score，数量也要与理由里实际给分的点一致；只要有一个框定位不准或分值对不上，就给空数组，不要给近似框。'
  ].join('\n');
}

// 难卷辅助意见：AI 第一次判不了也要给老师一份「倾向 + 理由」，只辅助、不定分。
// 老师 2026-11-30：「难卷 AI 也要给意见，辅助老师判卷。」
function buildHardOpinionPrompt(rec) {
  const refs = buildReferenceMaterials();
  const notes = buildTeacherCaseNotes();
  const doubt = String(rec.offlineDoubt || rec.reason || rec.recheckDoubt || '之前未能唯一确定给分').trim();
  return [
    '你是难卷辅助判卷助手。这份卷之前被判为难卷，现在只给老师一份辅助意见，不替老师定最终分。',
    '',
    '【本次评分标准】',
    cfg.rubric || '（未提供）',
    '',
    '【原题 / 答案 / 评分细则】',
    refs.text || '（未提供文字材料）',
    '',
    '【老师判例】',
    notes || '（暂无）',
    '',
    `【这一份之前判不了的原因】${doubt}`,
    '',
    '【要求】',
    '- 再看一遍原卷，按评分标准逐点说明学生写了什么、哪些点能计分、哪些点不能计分。',
    '- 可以给出「倾向几分」和主要卡点，但必须说明这只是参考；看不清的地方直说看不清，不要猜字。',
    '- 不写 annotations/红框（红框由专门的标注子代理负责），不改任何记录分数。',
    '- opinion 不超过 160 字，直接写给老师看的话，不要复述评分标准原文。',
    '',
    '【返回格式】只返回严格 JSON：',
    '{"opinion":"给老师的辅助意见","possibleScore":数字或null}'
  ].join('\n');
}

async function generateHardOpinion(no) {
  if (reviewReadOnly) { toast('归档任务只读，不能生成新意见', true); return; }
  if (weeklyReviewModeNow()) { toast('周测统一待办请对照评分标准和官方答案定分；不在这里生成额外 AI 意见', true); return; }
  const rec = ((currentSession && currentSession.records) || []).find(r => String(r.no) === String(no));
  if (!rec) { toast('未找到这份答卷', true); return; }
  const localImage = rec.image || await recordImage(rec);
  if (!localImage) { toast('这份卷没有本地原图，暂时没法生成辅助意见', true); return; }
  if (!window.api.sessionHardOpinion) { toast('当前版本不支持保存 AI 辅助意见，请升级后重试', true); return; }
  const btn = $('btnGenHardOpinion');
  if (btn && btn.dataset.busy === '1') return;
  if (btn) { btn.dataset.busy = '1'; btn.disabled = true; btn.textContent = '生成中…'; }
  try {
    const refs = buildReferenceMaterials();
    const ai = await window.api.aiScore({
      images: [localImage, ...refs.images],
      prompt: buildHardOpinionPrompt(rec),
      ai: getAiParams()
    });
    if (!ai || !ai.ok) throw new Error((ai && ai.error) || '评分会话没有返回意见');
    let data = {};
    try {
      const m = String(ai.answer || '').match(/\{[\s\S]*\}/);
      if (m) data = JSON.parse(m[0]);
    } catch (e) {}
    const opinion = String(data.opinion || data.reason || ai.answer || '').trim();
    if (!opinion) throw new Error('AI 返回里没有可用意见');
    const r = await window.api.sessionHardOpinion({
      no: String(no), opinion, possibleScore: data.possibleScore, by: 'AI'
    });
    if (!r || !r.ok) throw new Error((r && r.error) || '保存意见失败');
    toast('AI 辅助意见已生成，只作参考，分数仍由你定');
    await refreshSession();
    renderReviewItem();
    renderPendingReviews();
  } catch (e) {
    toast('生成 AI 辅助意见失败：' + ((e && e.message) || String(e)), true);
  } finally {
    if (btn && btn.isConnected) { delete btn.dataset.busy; btn.disabled = false; btn.textContent = '生成意见'; }
  }
}

// 每成功提交一份新答卷，网站「已阅量」+1；待批改随网站真实进度递减
async function noteSiteSubmitted() {
  if (siteReadCountHint < 0) {
    siteReadCountHint = Math.max(0, Number((currentSession && currentSession.config && currentSession.config.siteReadCount) || 0));
  }
  siteReadCountHint = Math.max(0, Math.floor(siteReadCountHint) + 1);
  cfg.siteReadCount = siteReadCountHint;
  try { await window.api.writeConfig(cfg); } catch (e) {}
}

// 换卷耗时采样（老师 02:04：真站录入可能是瓶颈，假站 2.7 秒/份、真站约 6 秒/份）。
// 每次「提交 → 拿到下一份」记一次耗时，滑窗 20 次取均值；超过判分速度就提醒一次。
const siteSwap = { n: 0, avgMs: 0, lastMs: 0, samples: [] };
function noteSwap(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  siteSwap.n++;
  siteSwap.lastMs = ms;
  siteSwap.samples.push(ms);
  if (siteSwap.samples.length > 20) siteSwap.samples.shift();
  siteSwap.avgMs = Math.round(siteSwap.samples.reduce((a, b) => a + b, 0) / siteSwap.samples.length);
  // 真站换卷 6 秒/份 = 10 份/分，比 8 路判分（约 12~13 份/分）慢 → 录入会变瓶颈。
  // 只在第一次判定时提醒一次，不反复弹。
  try {
    const judgeMs = Number(window.__jyLastJudgeMs || 0);
    if (!window.__jySwapWarned && judgeMs > 0 && siteSwap.avgMs > judgeMs * 2.2 && siteSwap.samples.length >= 5) {
      window.__jySwapWarned = true;
      toast(`网站换卷 ${(siteSwap.avgMs / 1000).toFixed(1)} 秒/份，比判分慢：录入会变成瓶颈，后面进度会被换卷卡住（这是网站的物理上限，不是软件卡）`, false);
    }
  } catch (e) {}
}
async function waitNextPaper(oldNo) {
  const swapT0 = Date.now();
  let last = null;
  for (let i = 0; i < 3; i++) {
    last = await window.api.siteWaitNext(oldNo, 20000);
    if (last && last.ok) { noteSwap(Date.now() - swapT0); return last; }
    // 等待失败（不管是主进程兜底抢答，还是网站根本没换卷）：通知主进程「瞄一眼」再试一次。
    // 现在阅卷网站是挂在工作台里的内嵌/隐藏视图（不再切独立窗口），不再用
    // siteShowWindow + siteSetSilent(false) 把窗口弹到老师脸上；主进程的 site-peek
    // 只返回状态、不闪现页面（隐藏视图本身仍有布局，网页元素度量有效）。
    if (last && !last.ok) {
      // 老师 2026-12-03 16:32：批改全部完成后网站已经停在回评页，换卷不会再来，
      // 这时再 site-peek 把网站弹到老师脸上纯属打扰（截图反馈）。收尾阶段一律不 peek。
      const finished = (typeof allWorkDone === 'function') && allWorkDone();
      if (!finished) {
        if (window.api.sitePeek) {
          try { await window.api.sitePeek({ ms: 3000 }); } catch (e) {}
        }
      }
    }
    // F253：换卷失败时也可能正是网站 tinyint 溢出停判——这里也检测一次，有错就自动重登。
    // （主循环的 20 秒轮询在 await waitNextPaper 期间走不到，必须在等待内部也覆盖。）
    try {
      const sr = await window.api.siteReadStatus().catch(() => null);
      if (sr && sr.siteError) { await reloginOnSiteError(sr.siteError); return { ok: false, error: '网站报错，已自动重新登录，请等恢复后重试' }; }
    } catch (e) {}
    if (i < 2) {
      toast('网站还在换卷，正在自动重试，不用手动操作');
      await sleep(200);
    }
  }
  return last || { ok: false, error: '等待换卷超时' };
}

// 提交分数/0 分占位后，网站是否真的收下：不能把 siteSubmitScore 的点击成功当成成功。
// 先读一次提交前状态，再看已阅量、批改完成状态或当前卷身份是否变化。
async function readSiteStatusForSubmitProof() {
  try {
    const st = await window.api.siteReadStatus();
    return st && st.ok ? st : null;
  } catch (e) { return null; }
}

async function waitScoreSubmitAccepted(rec, beforeStatus, timeoutMs) {
  const deadline = Date.now() + Math.max(2000, Number(timeoutMs) || 12000);
  const beforeRead = beforeStatus ? Number(beforeStatus.readCount) : NaN;
  const beforeAllDone = !!(beforeStatus && beforeStatus.allDone);
  const hasIdentity = !!(rec && tailRecordHasIdentity(rec));
  let last = null;
  while (Date.now() < deadline) {
    let st = null;
    try { st = await window.api.siteReadStatus(); } catch (e) {}
    if (!SiteStage.isLoggedIn(st)) { await sleep(50); continue; }
    last = st;
    const afterRead = Number(st.readCount);
    if (Number.isFinite(beforeRead) && Number.isFinite(afterRead) && afterRead > beforeRead) {
      return { ok: true, by: 'readCount', status: st };
    }
    if (SiteStage.isAllDone(st) && !beforeAllDone) return { ok: true, by: 'allDone', status: st };
    if (hasIdentity && (st.hasPaper || st.hasEditor)) {
      let cur = null;
      try { cur = await window.api.siteReadPaper(); } catch (e) {}
      if (cur && cur.ok && !tailSiteMatchesRecord(rec, cur)) {
        return { ok: true, by: 'new-paper', current: cur, status: st };
      }
    }
    // 先立即读一次；未确认时每 50ms 轻量轮询，避免成功已经落定还固定多等 160ms。
    await sleep(50);
  }
  return {
    ok: false,
    error: '点击了提交，但没能在限时内确认网站已收分/换卷；本地没有记为已提交。请先看网站当前卷，不要在未确认时重复提交。',
    last
  };
}

// 收集期网站偶发停在“数据获取中，请稍后”，但零分其实已被后端收下（只是当前页计数/图片没刷新）。
// 此时不能干等超时后把 running 置 false；也不能盲目再交一次0分，否则可能把0分打到下一份。
// 先像人工一样退回任务列表→重新进入当前题，重读真实已阅量/当前卷身份；只有确认仍是同一卷
// 且已阅量未增加时，才允许再补交一次并重新取证。
async function recoverHungCollectSubmit(rec, beforeStatus) {
  if (!collectFirstOn()) return { ok: false, error: '非收集期不走零分补交恢复' };
  const beforeRead = Number(beforeStatus && beforeStatus.readCount);
  const url = String((cfg && cfg.siteUrl) || (currentSession && currentSession.config && currentSession.config.siteUrl) || '').trim();
  toast('网站换卷加载卡住，正在重新进入任务核对是否已收分…', false, 5000);
  try {
    // 优先点站内“返回任务列表”，这是真站能正常刷新已阅计数的路径；只做导航，不碰分数。
    const clicked = await siteEvalSafe(`(() => {
      const text = e => String((e && (e.innerText || e.textContent)) || '').replace(/\\s+/g, ' ').trim();
      const el = Array.from(document.querySelectorAll('a,button,span,div'))
        .filter(e => text(e) === '返回任务列表').sort((a, b) => a.querySelectorAll('*').length - b.querySelectorAll('*').length)[0];
      if (!el) return false;
      const clickable = el.closest('a,button') || el;
      clickable.click();
      return true;
    })()`);
    let st = null;
    for (let i = 0; i < 24; i++) {
      await sleep(500);
      try { st = await window.api.siteReadStatus(); } catch (e) { st = null; }
      if (st && (SiteStage.inTaskList(st) || SiteStage.isAllDone(st) || (Number(st.readCount) > beforeRead && st.hasPaper))) break;
    }
    if (SiteStage.inTaskList(st)) {
      let reopened = null;
      try { reopened = await siteClickTaskForCurrent(); } catch (e) {}
      await sleep(1200);
      if (!reopened || !reopened.ok) {
        // 回退到整套受控窗口恢复（重载入口、自动登录、接管任务）；force不会清登录 Cookie。
        if (url) { try { await ensureSiteOpen(true); } catch (e) {} }
        await sleep(1200);
      }
    } else if ((SiteStage.needsLogin(st) || (!st.hasPaper && !st.taskList)) && url) {
      try { await ensureSiteOpen(true); } catch (e) {}
      await sleep(1200);
    }
    try { st = await window.api.siteReadStatus(); } catch (e) { st = null; }
    if (!SiteStage.isLoggedIn(st)) return { ok: false, error: '重新进入任务后读不到网站状态' };
    const afterRead = Number(st.readCount);
    if (Number.isFinite(beforeRead) && Number.isFinite(afterRead) && afterRead > beforeRead) {
      return { ok: true, by: 'reopened-readCount', status: st };
    }
    if (st.allDone) return { ok: true, by: 'reopened-allDone', status: st };
    if (st.hasPaper || st.hasEditor) {
      let cur = null;
      try { cur = await window.api.siteReadPaper(); } catch (e) {}
      if (cur && cur.ok && !tailSiteMatchesRecord(rec, cur)) {
        return { ok: true, by: 'reopened-new-paper', current: cur, status: st };
      }
      // 已安全重进，真实计数没涨且台面仍是同一份未收分的卷：同一份补交零分，等待回执。
      const againBefore = await readSiteStatusForSubmitProof();
      const submit = await window.api.siteSubmitScore(0);
      if (!submit || !submit.ok) return { ok: false, error: '补交零分失败：' + ((submit && submit.error) || '未知错误') };
      const again = await waitScoreSubmitAccepted(rec, againBefore, 20000);
      if (again.ok) return again;
      return { ok: false, error: '重新进入并补交后仍未确认网站收分：' + (again.error || '') };
    }
    return { ok: false, error: '重新进入后网站仍未回到可核对状态', status: st };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

// ---------- 离线并行批改（先过卷、几路子代理并行判、凑批回评补真分） ----------
// 为什么这么干：网站换一份卷只要 3~4 秒，模型判一份中位 34 秒 —— 慢在判分，不在网站。
// 所以先「过卷」把网站喂饱（暂交 0 分立刻换下一份），判分交给几路子代理拿本地原图并行判，
// 判好攒够一批再一次性走网站「回评」把真分写回去。
function offlineOn() { return !!(cfg && cfg.offline && cfg.offline.enabled); }
function offlineLanesN() {
  return Math.max(1, Math.min(8, Math.floor(Number(cfg && cfg.offline && cfg.offline.lanes) || 8)));
}
// 末尾留几份不提前交 0 分（改用软件自己判）：全交完网站会判「批改完成」，回评窗口一关，
// 前面那些 0 分就再也改不回来了。老师默认 12 份。
function offlineKeepTail() {
  const n = Number(cfg && cfg.offline && cfg.offline.keepTail);
  return Math.max(0, Math.min(40, Number.isFinite(n) ? Math.floor(n) : 12));
}
// 周测的通用留尾数只有一份，优先级高于各题JSON里的旧 keepTail；普通任务仍用 offline.keepTail。
function weeklyKeepTailScope() {
  return !!((cfg && cfg.weekly && cfg.weekly.enabled)
    || ($('wsWeeklyOn') && $('wsWeeklyOn').checked)
    || (currentSession && weeklyParentNow && weeklyParentNow()));
}
function weeklyKeepTail() {
  const v = cfg && cfg.weekly && cfg.weekly.keepTail;
  if (v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v))) {
    return Math.max(0, Math.min(40, Math.floor(Number(v))));
  }
  return offlineKeepTail();
}
// 从历史记录打开另一个会话时，配置已换成该会话的快照；这一个输入框也必须跟着换，
// 否则周测父页会显示上一个普通任务的留尾数（实际保存的仍是周测共享值）。
function syncKeepTailFieldFromConfig() {
  // 周测开关也属于会话快照。不先同步它，刚从周测父页切到普通子页时，
  // 旧勾选会让这个框继续走周测分支并显示错误的值。
  fillWeeklyEditor();
  const tail = $('offlineKeepTail');
  if (tail) tail.value = weeklyKeepTailScope() ? weeklyKeepTail() : (cfg && cfg.offline ? (cfg.offline.keepTail ?? 12) : 12);
  syncOfflineUI();
}
// F283/F284（2026-12-10 一评重构）：收集模式三子阶段——
//   'collect'    1期：只过卷下载+攒本地收集表，不派活不录入（collectFirstOn()=true）
//   'dispatched' 2期已派活：卷已收齐，恢复录入/进度/派活补位，但不再过卷
//   'ready'      判满待命：8路判完，等老师手动切尾卷
// 【权威源=会话 s.offlinePhase，不是 config】：config 会被 sessionOpen 用会话快照覆盖（切会话/重开就丢phase），
// 会话才是跟任务走的 truth。collectFirst 开关启动前手动设 config，建会话时固化进会话。
// 无 collectFirst 或未知值 = 旧流程（collectFirstOn()=false）。
function collectPhase() {
  const s = currentSession;
  return s ? String(s.offlinePhase || '') : '';
}
function collectFirstOn() { return collectPhase() === 'collect'; }
function collectDispatched() { return collectPhase() === 'dispatched'; }
function collectReady() { return collectPhase() === 'ready'; }
function collectPipelineStage() { return collectFirstOn() || collectDispatched() || collectReady(); }
// 收集阶段过卷到留尾点时的统一短路：只判断是否真收够（F326b），返回 true=已到留尾点；
// 写完成标记/建静态8路清单统一放到主按钮 collected 动作里，等 collectPrepareDispatch 建出索引后再做。
async function collectFeedDoneShortCircuit(keepTail, passedN) {
  if (!collectFirstOn()) return false;
  // F326b（老师「新版本要修复类似问题」）：写完成标记+报完成前**先核对真收够没有**——
  // 目标 = total - keepTail - 外部卷基线；passedN 没到就绝不写标记/绝不振"完成"，返回false继续过卷。
  // 这样即使上层 feedDone 因 siteDone 虚高误判，这里也能兜住、不再误报完成/停过卷。
  const extBase = Math.max(0, Number((cfg && cfg.siteExternalRead) || 0));
  const total = Number(currentView && currentView.total) || 0;
  const target = Math.max(0, total - keepTail - extBase);
  if (target > 0 && Number(passedN) < target) {
    try { window.api.tailDiagWrite('collect-done-rejected', { passedN, target, keepTail, extBase }); } catch (e) {}
    return false;
  }
  // 这里只负责"收集是否到留尾点"的短路判断；写完成标记/建静态8路清单由主按钮
  // collected 动作在 collectPrepareDispatch 建出 pool/index.jsonl 之后统一做。
  // 否则在收集期就调 gradeBuildStaticBatches 会因索引还没建而每轮报错、并反复弹失败提示。
  return true;
}
function offlineBatchN() {
  return Math.max(1, Math.min(200, Math.floor(Number(cfg && cfg.offline && cfg.offline.batchSize) || 30)));
}
function syncOfflineUI() {
  const on = !!($('offlineOn') && $('offlineOn').checked);
  if ($('offlineFields')) $('offlineFields').hidden = !on;
  if ($('btnOfflineAgents')) $('btnOfflineAgents').hidden = !on;
  const tail = $('offlineKeepTail');
  if (tail) {
    const weekly = weeklyKeepTailScope();
    tail.title = weekly
      ? '周测通用设置：所有题共用同一留尾数，只影响周测；已收的卷不撤回，已完成的任务不追溯'
      : '普通单题留尾：最后这几份不提前交0分，改成软件自己判（周测请在周测模式中设置统一的留尾数）';
    const label = tail.closest('label');
    if (label) label.title = tail.title;
  }
}

// 多通道面板：复核和离线批改共用（同一套 lane 概念，只是指令不同）
let lanePanelKind = 'offline';

function lanePanelOpen(kind) {
  lanePanelKind = kind === 'recheck' ? 'recheck' : 'offline';
  const view = $('offlineAgentsView');
  if (!view) return;
  const title = view.querySelector('.mini-head b');
  if (title) title.textContent = lanePanelKind === 'recheck' ? '启动各路复核子代理' : '启动各路批改子代理';
  const hint = view.querySelector('.mini-hint');
  if (hint) {
    hint.textContent = lanePanelKind === 'recheck'
      ? '复核已经拆成几路，但只需要一条指令：粘到当前这个会话里，它会一条消息并行起全部复核子代理，不用开多个对话。这一屏只是看每路判到哪了。'
      : '每一路都要在 WorkBuddy 里开一个新会话，粘一次对应那一路的指令。四路互不干扰，判完会自动接下一批。';
  }
  view.hidden = false;
  if ($('offlineLaneList')) $('offlineLaneList').dataset.kind = lanePanelKind;
}

function laneRowHtml(k, state, withCopy, label) {
  const noText = label || `第 ${k} 路`;
  const copyAttr = typeof k === 'number' ? String(k) : '';
  return `<div class="offline-lane-row" data-lane="${typeof k === 'number' ? k : String(k)}">`
    + `<span class="lane-no">${noText}</span>`
    + `<span class="lane-state">${state}</span>`
    // 复核只有一条总控指令（会话内并行派生），逐路按钮会误导老师去开多个对话，所以不给
    + (withCopy === false || !copyAttr ? '' : `<button class="btn tiny" data-copy-lane="${copyAttr}">复制指令</button>`)
    + `</div>`;
}

function renderOfflineLanes(status) {
  const list = $('offlineLaneList');
  if (!list || lanePanelKind !== 'offline') return;
  const n = (status && Number(status.lanes)) || offlineLanesN();
  const laneState = (status && status.laneState) || [];
  const counts = (status && status.counts) || {};
  const scoringPending = (Number(counts.wait) || 0) + (Number(counts.sent) || 0);
  list.dataset.kind = 'offline';
  list.innerHTML = Array.from({ length: n }, (_, i) => {
    const st = laneState.find(x => Number(x.lane) === i + 1) || {};
    // 分区账本会累积历史批次；本轮真分已全部入库时，不能再用旧的 done/total
    // 把已收工的路显示成“还有几份没判”，也不该继续提示老师复制指令去派活。
    if (scoringPending === 0) {
      return laneRowHtml(i + 1, '<span style="color:#2e9e5b">✓</span> · 本轮结果已收齐，不再等本路接活', false);
    }
    // 心跳是「这一路到底接上没有」的唯一硬证据：子代理每轮轮询都写一次，
    // 90 秒没写就当它没接上（或者已经退出了），别再让老师干等。
    const seen = st.lastSeenSec == null ? null : Number(st.lastSeenSec);
    const online = seen != null && seen <= 90;
    const pending = Number(st.pending) || 0;
    const stopped = !!st.stopped;
    const ago = seen == null ? '没接过活'
      : (seen < 90 ? `${seen} 秒前` : `${Math.round(seen / 60)} 分钟前`);
    const work = st.busy
      ? `判分中 <b>${Number(st.done) || 0}/${Number(st.total) || 0}</b> 份`
      : (pending > 0 ? `还有 <b>${pending}</b> 份没判` : '空闲，等新卷');
    // 五种状态分开说：已收工 / 在线 / 有活但掉线 / 本轮已判完 / 待命。
    // 判满但没写最后心跳的路（实测第 3 路 10/10）按「已完成」认，不再误报掉线。
    const doneAll = Number(st.total) > 0 && Number(st.done) >= Number(st.total);
    const dot = stopped ? '<span style="color:#8a9099">●</span> 已收工'
      : (online ? '<span style="color:#2e9e5b">●</span> 在线'
        : (pending > 0
          ? (seen == null ? '<span style="color:#c0392b">●</span> 未接' : '<span style="color:#c0392b">●</span> 掉线')
          : (doneAll ? '<span style="color:#8a9099">●</span> 已完成' : '<span style="color:#8a9099">○</span> 待命')));
    return laneRowHtml(i + 1, `${dot} · ${work}（${ago}）`);
  }).join('');
  // 标注子代理单独一行：老师能从这里看出红框是不是另起一路在画，而不是混在评分里。
  const ann = status && status.annotation;
  if (ann && ann.everActive) {
    const aSeen = ann.lastSeenSec == null ? null : Number(ann.lastSeenSec);
    const aOnline = aSeen != null && aSeen <= 90;
    const aPending = Number(ann.pending) || 0;
    const aTotal = Number(ann.total) || 0;
    const aDone = Number(ann.done) || 0;
    const aQueued = Number(ann.queued) || 0;
    const aComplete = aTotal > 0 && aPending === 0;
    const aAgo = aSeen == null ? '没接过活'
      : (aSeen < 90 ? `${aSeen} 秒前` : `${Math.round(aSeen / 60)} 分钟前`);
    // 框来自独立红框路 + 评分路转岗写回的标注，最终都并入 records。
    // 全部入库后不再显示「在线/掉线/等待」，以免把已经完成的结果说成还在跑。
    const aDot = aComplete ? '<span style="color:#2e9e5b">✓</span> 已完成'
      : (ann.stopped ? '<span style="color:#8a9099">●</span> 已收工'
        : (aOnline ? '<span style="color:#2e9e5b">●</span> 在线'
          : (aPending > 0 ? '<span style="color:#c0392b">●</span> 掉线'
            : (aTotal > 0 ? '<span style="color:#8a9099">●</span> 已完成' : '<span style="color:#8a9099">○</span> 待命'))));
    const aWork = aComplete
      ? `已入库 <b>${aDone}/${aTotal}</b> 份红框${aQueued > 0 ? ` · 盘上还有 ${aQueued} 份待并入` : ''}`
      : (aPending > 0 ? `标框中 <b>${aDone}/${aTotal}</b> 份${aQueued > 0 ? ` · 盘上 ${aQueued} 份待并入` : ''}`
        : '空闲，等评分结论');
    list.innerHTML += laneRowHtml('annotate', `${aDot} · ${aWork}${aComplete ? '' : `（${aAgo}）`}`, false, '红框标注');
  }
  // 同类卷分类子代理单独一行：它不判分、不画框，老师要能一眼看出它在不在。
  const cls = status && status.classify;
  if (cls && cls.everActive) {
    const cSeen = cls.lastSeenSec == null ? null : Number(cls.lastSeenSec);
    const cOnline = cSeen != null && cSeen <= 90;
    const cAgo = cSeen == null ? '没接过活'
      : (cSeen < 90 ? `${cSeen} 秒前` : `${Math.round(cSeen / 60)} 分钟前`);
    const cGroups = Number(cls.groups) || 0;
    const cTotal = Number(cls.total) || 0;
    const cCovered = Number(cls.covered) || 0;
    const cPending = Number(cls.pending) || 0;
    const cStale = Number(cls.stale) || 0;
    const cComplete = cTotal > 0 && cPending === 0 && cStale === 0;
    // 分类结果是单独的结果流（独立分类路或评分路转岗写入），不保存到 records；
    // 因此单独报「任务覆盖」，完成时不要把仍会刷新的分类心跳说成还在改卷。
    const cDot = cComplete ? '<span style="color:#2e9e5b">✓</span> 已完成'
      : (cls.stopped ? '<span style="color:#8a9099">●</span> 已收工'
        : (cOnline ? '<span style="color:#2e9e5b">●</span> 在线'
          : '<span style="color:#c0392b">●</span> 掉线'));
    const cWork = cTotal > 0
      ? (cComplete ? `已取回 <b>${cCovered}/${cTotal}</b> 份结果 · <b>${cGroups}</b> 组`
        : (cPending > 0 ? `已归类 <b>${cCovered}/${cTotal}</b> 份 · 还差 ${cPending} 份`
          : `任务快照已更新，等新分类结果（旧 ${cStale} 组）`))
      : (cGroups > 0 ? `已分出 <b>${cGroups}</b> 组` : '等待已录入真分');
    list.innerHTML += laneRowHtml('classify', `${cDot} · ${cWork}${cComplete ? '' : `（${cAgo}）`}`, false, '同类卷分类');
  }
  renderEta(status);
}

// 复核批次刚建好：把这一批拆成哪几路摆出来（只看进度，不需要逐路复制指令）
function renderRecheckLanes(lanes, doneMap) {
  const list = $('offlineLaneList');
  if (!list) return;
  list.dataset.kind = 'recheck';
  list.innerHTML = (lanes || []).map(L => {
    const done = doneMap && doneMap[L.lane] ? doneMap[L.lane] : 0;
    const total = Number(L.total) || 0;
    return laneRowHtml(L.lane, done >= total && total > 0
      ? `判完（<b>${total}</b> 份）`
      : `待判 <b>${Math.max(0, total - done)}</b> / ${total} 份`, false);
  }).join('');
}

async function refreshOfflineLanes() {
  if (lanePanelKind !== 'offline') return;
  try { renderOfflineLanes(await window.api.offlineStatus()); } catch (e) {}
}

async function startOfflineAgents() {
  lanePanelOpen('offline');
  await refreshOfflineLanes();
}

function closeOfflineAgents() {
  if ($('offlineAgentsView')) $('offlineAgentsView').hidden = true;
}

// 判好的那一批走网站「回评」把真分写回去，写完把占位 0 分换成真分
// F352（老师18:39「其余时期只有回评一条路」）：回评必须单实例——F338看门狗每5秒一轮，
// 但一轮16份要1-2分钟，下一轮并发操作同一受控窗口互相踩→689份只成零星5份。
// 用包装函数加锁：原逻辑改名 _impl，包装层负责加锁/解锁，所有早return都能解锁。
// 智学网新收录的稳定行身份（id + userCode）只在正常交卷前后各盘点一次；
// 唯一新增行绑定到这份记录，之后回写/重试/重启只认绑定身份，绝不再用 readCount - idx。
let siteReviewRowBaseline = null;
function siteReviewSessionKey() {
  return String((currentSession && currentSession.id) || '');
}
async function captureSiteReviewBaseline() {
  const adapter = currentSiteAdapter();
  if (!adapter || adapter.id !== 'zhixue') return { ok: true, skipped: true };
  if (!window.api.siteReviewInventory) return { ok: false, code: 'identity-api-missing', error: '阅卷记录身份盘点接口未加载' };
  if (!window.SiteReviewIdentity) return { ok: false, code: 'identity-api-missing', error: '阅卷记录身份核对模块未加载' };
  const sid = siteReviewSessionKey();
  // 每次交卷前都重新盘点。尾卷直判由主进程绑定，不会更新这里的缓存；
  // 若沿用上一份的缓存，下一次正常交卷会把“尾卷新增行 + 本次新增行”误判成两条新增。
  siteReviewRowBaseline = null;
  let last = null;
  for (let tries = 0; tries < 2; tries++) {
    try { last = await window.api.siteReviewInventory(); } catch (e) { last = { ok: false, error: (e && e.message) || String(e) }; }
    if (last && last.ok && Array.isArray(last.rows)) {
      siteReviewRowBaseline = { sid, rows: last.rows };
      return { ok: true, rows: last.rows };
    }
    await sleep(250);
  }
  return { ok: false, code: 'identity-baseline-failed', error: (last && last.error) || '交卷前无法读取网站阅卷记录身份' };
}
async function bindSiteReviewRowAfterSubmit(recNo) {
  const adapter = currentSiteAdapter();
  if (!adapter || adapter.id !== 'zhixue') return { ok: true, skipped: true };
  if (!window.api.sessionBindSiteReviewRow || !window.SiteReviewIdentity) return { ok: false, error: '身份绑定接口未加载' };
  const sid = siteReviewSessionKey();
  const before = siteReviewRowBaseline && siteReviewRowBaseline.sid === sid ? siteReviewRowBaseline.rows : null;
  if (!before) return { ok: false, error: '交卷前没有稳定的阅卷记录基线，不能安全绑定新增行' };
  let last = null;
  for (let tries = 0; tries < 3; tries++) {
    try { last = await window.api.siteReviewInventory(); } catch (e) { last = { ok: false, error: (e && e.message) || String(e) }; }
    if (!last || !last.ok || !Array.isArray(last.rows)) { await sleep(350); continue; }
    const diff = window.SiteReviewIdentity.bindNewRow(before, last.rows);
    if (!diff.ok) {
      if (diff.code === 'no-new-row') { await sleep(350); continue; }
      return diff;
    }
    const saved = await window.api.sessionBindSiteReviewRow({ no: recNo, identity: diff.identity });
    if (!saved || !saved.ok) return saved || { ok: false, error: '主进程拒绝保存阅卷行身份' };
    siteReviewRowBaseline = { sid, rows: last.rows };
    return { ok: true, identity: diff.identity };
  }
  return { ok: false, code: 'identity-new-row-not-found', error: (last && last.error) || '交卷后网站没有恰好新增一条可识别的阅卷记录' };
}

let rescoreBatchRunning = false;
async function offlineRescoreBatch(limit) {
  const held = writebackQuarantineOf(currentView);
  if (held) return { done: 0, fail: 0, dropped: 0, total: 0, integrityHeld: true, stopped: '任务已锁定：请先核对网站成绩' };
  if (tailStageOwnsSite()) return { done: 0, fail: 0, dropped: 0, total: 0, stopped: 'tail-stage', busy: false };
  if (rescoreBatchRunning) return { done: 0, fail: 0, dropped: 0, total: 0, stopped: 'busy', busy: true };
  rescoreBatchRunning = true;
  try { return await offlineRescoreBatchImpl(limit); }
  finally { rescoreBatchRunning = false; }
}
async function offlineRescoreBatchImpl(limit) {
  const st = { done: 0, fail: 0, dropped: 0, total: 0, stopped: '' };
  let plan = null;
  try { plan = await window.api.offlineRescorePlan(); } catch (e) { plan = null; }
  if (!plan || !plan.ok) { st.stopped = (plan && plan.error) || '读离线队列失败'; return st; }
  if (Number(plan.quarantineCount) > 0 || (Array.isArray(plan.quarantined) && plan.quarantined.length)) {
    st.integrityHeld = true;
    st.stopped = '任务已锁定：存在回写提交后未能证明全表未改他人的记录，请先核对网站成绩';
    return st;
  }
  // 原来每批只录 rollSize（8 路=8 份），录入时软件会离开阅卷页，恢复一次就是 3 秒左右，
  // 100 份要恢复十几次。现在只要判分已经攒出 backlog，就把这一批扩到「两路一轮」；
  // 仍是「够一路一轮就录」，不会为了凑批推迟第一次回评。过完卷/全掉线时照旧全录。
  const baseCap = Math.max(1, Number(limit) || Number(plan.rollSize) || offlineBatchN());
  const burstCap = Math.max(baseCap, offlineLanesN() * 2);
  const cap = Math.max(1, Math.min(burstCap, plan.items.length));
  const items = plan.items.slice(0, cap);
  st.total = items.length;
  if (!items.length) return st;
  // 本批开始时主进程已经确认写回的份数（固定基线）。批内 syncLiveStats 每 1.5 秒会把
  // currentView.offline.rescored 更新为最新值，它已经包含本批刚成功的份数；
  // 若再拿 currentView 的值 + st.done，同一份会被加两遍，界面上就会“已写 26/20 份”。
  // 进度只允许取「基线 + 本批增量」或主进程最新真实值，两者取大，永不把同一份累加两次。
  const baseRescored = Math.max(0, Number((plan.counts && plan.counts.rescored) || 0));
  const maxRescored = baseRescored + st.total;
  const opened = await ensureSiteOpen();
  if (!opened.ok) { st.stopped = opened.error || '阅卷窗口打不开'; return st; }
  // 上进同一回评表：回读当前行时只读顺手定位下一份，已确认到账后再点开这行。
  // 缓存只保存 rowId，每次仍用密号重取活 DOM；找不到就回退完整定位。
  const readAheadHints = new Map();
  for (const it of items) {
    // 有些考试/学校不显示密号（如王鼎秋 Q17）。没有密号时，siteReviewRescore
    // 会改用提交时间、分数以及原卷指纹在批阅记录里定位，不能再在这里直接跳过。
    const rec = (currentSession.records || []).find(r => String(r.no) === String(it.no)) || it;
    const nextItem = items[items.indexOf(it) + 1] || null;
    const nextRec = nextItem ? ((currentSession.records || []).find(r => String(r.no) === String(nextItem.no)) || nextItem) : null;
    const nextSecret = String((nextRec && (nextRec.paperSecret || nextRec.secret)) || '').trim();
    const readAheadSecrets = nextRec && nextSecret ? [nextSecret] : [];
    const prelocated = readAheadHints.get(it.no) || null;
    let r = null;
    try {
      // 单份回评最长 150 秒：正常一份是「开面板 1.2s + 认行 0.5s + 填分提交 1s」不到 5 秒；
      // 超过 150 秒一定是某一步的网页 promise 没回来（定位逐张比对也会在这里被截断），
      // 与其为了这一份把整轮挂死，不如记成失败、继续下一份。
      const rr = await withTimeout(siteReviewRescore(it.no, it.score, rec, true, undefined, true, readAheadSecrets, prelocated), 150000, '回评' + String(it.no).slice(0, 8));
      r = rr && rr.__timeout
        ? { ok: false, code: 'review-call-timeout', localUncertain: true, error: '回评调用等待超时，主进程操作是否已提交尚不确定；已锁定写回，不能自动重试' }
        : rr;
      if (rr && rr.ok && rr.reviewPanelKeptOpen && nextItem && nextSecret && rr.nextRows && rr.nextRows[nextSecret]) {
        readAheadHints.set(nextItem.no, rr.nextRows[nextSecret]);
      }
    } catch (e) { r = { ok: false, code: 'review-call-exception', localUncertain: true, error: '回评调用异常，主进程操作是否已提交尚不确定；已锁定写回：' + String((e && e.message) || e) }; }
    if (r && !r.ok && (r.quarantined || r.localUncertain)) {
      // 主进程已落库的情况不再重复写。渲染层超时/异常可能只是不再等待主进程，
      // 实际提交仍可能继续，因此必须通过持久隔离让重启后也不会自动重试。
      if (r.localUncertain && !r.quarantined) {
        try {
          await window.api.sessionOfflineScore({ no: it.no, failNote: r.error, generation: it.generation,
            quarantine: true, quarantineCode: r.code || 'review-call-unconfirmed' });
        } catch (e) {}
      }
      st.identityBlocked = true;
      st.integrityHeld = true;
      st.identityCode = String(r.code || 'post-submit-unverified');
      st.stopped = String(r.error || '回写提交后的全表核对未通过，已锁定自动回写');
      break;
    }
    if (r && !r.ok && r.manualReview) {
      // 主进程已把“有限自动重试已耗尽/必须老师判断”的标记持久化在答卷上。
      // 这里只如实报出这份，不能再调用 failNote 把它改记成可自动重来的普通失败，
      // 也不能用空行规则删除记录。老师核对后可在面板里主动重新排队。
      st.fail++;
      st.manualCount = (st.manualCount || 0) + 1;
      st.failItems = st.failItems || [];
      if (st.failItems.length < 20) st.failItems.push({ no: it.no, secret: it.paperSecret,
        attempts: r.attempts, manual: true, error: String(r.error || '需要老师核对网站实际分数').slice(0, 120) });
      continue;
    }
    if (r && !r.ok && /^(identity-|site-review-identity-|review-inventory)/.test(String(r.code || ''))) {
      // 非自动预算路径的身份错误仍立即停批，绝不猜行号；自动路径已经由主进程
      // 记到具体答卷并返回 manualReview，必须优先归到上面那份待老师核对清单。
      st.identityBlocked = true;
      st.identityCode = r.code;
      st.stopped = String(r.error || '网站阅卷身份核对失败');
      break;
    }
    if (r && r.ok) {
      // 回写结账必须带本轮计划的 generation：主进程会校验分值和代号一致才允许 graded→rescored，
      // 分数/代号已被教师改分、失败退回或重排更新时，这份迟到的成功结果会被拒绝（不覆盖新状态）。
      let settled = null;
      try { settled = await window.api.sessionOfflineScore({ no: it.no, score: it.score, generation: it.generation }); } catch (e) { settled = { ok: false, error: String((e && e.message) || e) }; }
      if (settled && settled.ok) {
        st.done++;
      } else {
        st.fail++;
        const smsg = String((settled && settled.error) || '回写结果本地结账被拒绝：分数或回写代号已变');
        st.failItems = st.failItems || [];
        if (st.failItems.length < 20) st.failItems.push({ no: it.no, secret: it.paperSecret, error: smsg.slice(0, 80) });
        // 代号过期说明本地已有更新的一次待回写尝试：绝不能用旧失败结果把它退回/覆盖，只如实报错。
        if (!settled || settled.code !== 'stale-generation') {
          try { await window.api.sessionOfflineScore({ no: it.no, failNote: smsg, generation: it.generation }); } catch (e) {}
        }
        continue;
      }
    } else {
      st.fail++;
      const msg = String((r && r.error) || '');
      if (r && r.retryScheduled) st.retryCount = (st.retryCount || 0) + 1;
      if (r && r.deferred) st.deferred = (st.deferred || 0) + 1;
      // 不再按“第二次找不到行就删除答卷”处理：有限重试预算由主进程管理，
      // 到点后自动尝试；耗尽后仍保留答卷和分数交老师，不丢进度、不伪造成功。
      // 把失败原因写进这条记录：老师点开这一份就能看到「为什么没写进去、该手工做什么」，
      // 不然只剩一条 count 级的 toast，回头根本对不上是哪几份。
      try {
        await window.api.sessionOfflineScore({
          no: it.no, failNote: msg, generation: it.generation,
          deferRetry: !!(r && r.deferred && r.retryScheduled), deferCode: r && r.code,
          deferMs: 1200
        });
      } catch (e) {}
      // 只有「回评面板本身进不去」才整批停下（后面每份都会一样失败）。
      // 「这一份在批阅记录里找不到密号 / 不在列表里 / 点开不是这一份」都是个体的卷的问题，
      // 不该拖累同批其它卷 —— 记成失败继续往下写，最后如实报给老师手工处理。
      if (!(r && r.retryScheduled) && /打不开回评|定位回评记录失败/.test(msg)) { st.stopped = msg; break; }
      st.failItems = st.failItems || [];
      if (st.failItems.length < 20) st.failItems.push({ no: it.no, secret: it.paperSecret,
        attempts: r && r.attempts, maxAutoAttempts: r && r.maxAutoAttempts,
        retryScheduled: !!(r && r.retryScheduled), nextRetryAt: r && r.nextRetryAt, error: msg.slice(0, 80) });
      // 连续失败太多说明整条链坏了，别再空跑
      if (r && r.retryScheduled) continue;
      st.consecutiveFail = (st.consecutiveFail || 0) + 1;
      if (st.consecutiveFail >= 3) { st.stopped = '连续 3 份回评失败，先停下：' + msg.slice(0, 60); break; }
      continue;
    }
    st.consecutiveFail = 0;
    // 老师 2026-12-23：只在本批录入完成后再核对/刷新一次，不在中途每 4 份统计或重绘。
    // 回评时受控窗口与主线程都留给网站；中间只轻量写进度文本，不抢 UI/站点。
    try {
      const liveRescored = Math.max(0, Number(((currentView || {}).offline || {}).rescored || 0));
      const p = Math.min(maxRescored, Math.max(liveRescored, baseRescored + st.done));
      const txt = $('progressTxt');
      if (txt) txt.textContent = `正在回写真分 ${p} 份 · 本批已写 ${st.done}/${st.total}`;
    } catch (e) {}
  }
  // 录入全部结束后只做一次完整核对；中途只写进度文字，不刷新大列表/统计。
  // 回评可能分成多批（每批窗口有上限），因此要确认待回写池真的为空才刷新；
  // 异常停下时立即刷新，让老师看到实际录了多少，便于处理。
  let pendingAfter = null;
  try { pendingAfter = await window.api.offlineRescorePlan(); } catch (e) {}
  const hasMorePending = !!(pendingAfter && pendingAfter.ok
    && Array.isArray(pendingAfter.items) && pendingAfter.items.length);
  if (!hasMorePending || st.stopped || st.fail) {
    await refreshSession();
    try { await refreshStats(true); } catch (e) {}
  }
  return st;
}

// 回评会停在「回评」榜单/榜单上的那一卷，过卷前必须先回到正常阅卷页：
// 否则 siteReadPaper 读到的不是网站刚换的新卷，就会出现「重复过同一份」和「等待换卷超时」。
// 下载源卷 和 回评 用的是同一个受控窗口，只能一段一段来 —— 这就是「脉冲式」的那道闸。
async function restoreMarkingView() {
  // 新站点通过适配器上报 ready/reviewOpen，并用自己的 reviewClose 退出回评。
  // 共享控制器不认站点名或 DOM 选择器；只有适配器关不掉/不在阅卷页时才重载。
  let managed = null;
  try {
    const cur = await window.api.siteReadStatus();
    if (cur && cur.ok && cur.adapter) managed = cur;
  } catch (e) {}
  if (managed) {
    const restored = now => !!(now && now.adapter === managed.adapter && SiteStage.isMarking(now));
    if (restored(managed)) return { ok: true, restored: false };
    if (SiteStage.inReviewOverlay(managed)) {
      try {
        const adapter = currentSiteAdapter();
        if (adapter && adapter.id === managed.adapter && typeof adapter.code === 'function') {
          await window.api.siteEval(adapter.code('reviewClose'));
        }
      } catch (e) {}
      for (let i = 0; i < 40; i++) {
        await sleep(60);
        try {
          const now = await window.api.siteReadStatus();
          if (restored(now)) return { ok: true, restored: true };
        } catch (e) {}
      }
    }
    // 仅当真实关闭没有生效（或已不在正常阅卷页）时才重载，并轮询就绪代替固定睡 3 秒。
    try { await window.api.siteEval('location.reload()'); } catch (e) {}
    for (let i = 0; i < 120; i++) {
      await sleep(80);
      try {
        const now = await window.api.siteReadStatus();
        if (restored(now)) return { ok: true, restored: true };
      } catch (e) {}
    }
    return { ok: true, restored: true, ready: false };
  }
  let v = null;
  try {
    const r = await window.api.siteEval('(()=>({url:location.href, hasEditor:!!document.querySelector("#submitMark"), hasImg:!!document.querySelector("img[data-stu]")}))()');
    v = r && r.ok ? r.value : null;
  } catch (e) { v = null; }
  if (v && v.hasEditor && v.hasImg) return { ok: true, restored: false };
  try {
    // 回评面板可能还开着：先按网站自己的关闭入口退出来
    await window.api.siteEval('(()=>{try{if(typeof Mark!=="undefined"&&Mark.closeReview)Mark.closeReview();}catch(e){}} return 1;})()');
  } catch (e) {}
  await sleep(400);
  try {
    const again = await window.api.siteEval('(()=>({hasEditor:!!document.querySelector("#submitMark"), hasImg:!!document.querySelector("img[data-stu]"), onList:/\\/mark\\/?$/i.test(location.pathname)}))()');
    const g = again && again.ok ? again.value : null;
    if (g && g.hasEditor && g.hasImg) return { ok: true, restored: true };
    if (g && g.onList) { await siteClickTaskForCurrent(); await sleep(2500); }
    else { await window.api.siteEval('location.reload()'); await sleep(3000); }
  } catch (e) {}
  return { ok: true, restored: true };
}

// 给 8 路子代理发收工信号（stop.txt）。
// 老师 2026-11-30 提的「子代理改卷的收工信号」：以前一轮正常批完从来不写 stop.txt，
// 只有清场才写，于是子代理永远每 10 秒轮询，WorkBuddy 会话不释放、界面看着一直「在线」。
// 现在批完/老师停止就统一发一次；开跑时再全部撤掉（撤不干净会「心跳在线但 judged 全 0」）。
let lastLaneStopAt = 0;
// 进度对齐：网站「已阅量」是**任务级**的，别的老师批同一任务的份也计在里面；
// 而软件批改时一直停在答题卡页，读不到任务列表，本地只能「每交一份 +1」。
// 两个老师同时批时，本地会越来越落后于网站 —— 老师看到的进度就是错的。
// 所以批改过程中每 2 分钟用隐藏窗口（共用 cookie，不动受控窗口）读一次任务页，以网站为准。
let lastTaskListSync = 0;
// 本次强制对齐从任务列表实际读到的分发量；0 表示尚未取得可信读数。
let lastTaskListAuthoritativeTotal = 0;
// F291（老师 12-29「二评结束后分发量变了、还有阅卷任务怎么办」）：
// 本任务已 done 后，网站又分发了新卷——只提示+等老师确认，不自动改 phase、不自动续跑。
// 记下待续份数，主按钮变「网站新增N份·点此继续」；老师点+确认后才跳新建任务向导。
let resumeExtraPapers = 0;
const TASK_LIST_SYNC_MS = 2 * 60 * 1000;
// 老师 2026-12-04 09:15：网站已阅 vs 本地记录差别大时，对**本地没记录的卷**逐个去回评列表复核——
// 有本地记录的不用管（软件知道它在判/已录状态）；没记录的分两类：
//   回评表里非0分 = 别人真批的，算已阅；0分 = 之前意外中断残留的占位，不算。
// 读回评表所有行的 {no, score}（data-no 或行内文本里的卷号），交给调用方按本地记录做差集。
async function readReviewRows(_retry) {
  try {
    // F347：重试时面板已开，只等数据加载，不再重复 ensureReviewPanel（避免把开着的面板又点关）。
    if (!_retry) {
      const opened = await ensureReviewPanel();
      if (!opened || !opened.ok) {
      // F242（老师诊断 rows=0）：读不到回评表时写诊断——是面板没打开还是别的，下次定位。
      try { window.api.tailDiagWrite('reconcile-panel-open-fail', { error: opened && opened.error, opened }); } catch (e) {}
      return null;
      }
    }
    // F231：回评表分页——沿用 locateReviewRow 里现成的 page.len(-1) 一次全展开（一行代码），
    // 不再自己写逐页遍历。全展开后读全部行；密号取法同 F230（真站密号在 row.id 里）。
    // 回评表读取统一走 src/site-control/review.js（和回评填分/回读共用同一套页面操作）
    const r = await siteEvalSafe(window.SiteControlReview.scripts.readAllRows());
    const v = r && r.value;
    // F346：读0行时补诊断——受控窗口到底在哪个页面、有没有回评按钮、DOM行数，一锤定音。
    // 老师截图(另一可见浏览器)回评表463行正常，但软件受控窗口读到0——需确认是不是两个窗口。
    try {
      let ctx = null;
      const cr = await siteEvalSafe(`(() => {
        const vis = n => !!(n && n.offsetParent !== null);
        const btns = Array.from(document.querySelectorAll('a,button,span,div,li'))
          .filter(vis).filter(n => /回评/.test((n.innerText||'')))
          .slice(0,10).map(n => (n.innerText||'').replace(/\\s+/g,' ').trim().slice(0,30));
        return { path: location.pathname, href: location.href.slice(0,120), btns,
          tabRows: document.querySelectorAll('#reviewTab tbody tr').length,
          hasPanel: !!document.getElementById('reviewPanel'), bodyLen: (document.body.innerText||'').length };
      })()`);
      ctx = cr && cr.value;
      window.api.tailDiagWrite('reconcile-read-rows', { ok: !!(v && v.ok), count: v && v.rows ? v.rows.length : 0,
        by: v && v.by, error: v && v.error, rowSample: v && v.rowSample, ctx });
    } catch (e) { try { window.api.tailDiagWrite('reconcile-read-rows', { ok: !!(v&&v.ok), count: v&&v.rows?v.rows.length:0, by:v&&v.by }); } catch(e2){} }
    if (v && v.ok && v.rows && v.rows.length) return v.rows;
    // F347：回评表数据异步加载中(0行/pending)——等1.5秒重读，最多3轮；老师截图463行是真有数据的。
    const retry = Number(_retry) || 0;
    if (retry < 3) {
      try { window.api.tailDiagWrite('reconcile-read-retry', { retry: retry + 1, pending: !!(v && v.pending), error: v && v.error }); } catch (e) {}
      await sleep(1500);
      return await readReviewRows(retry + 1);
    }
    return null;
  } catch (e) { return null; }
}

// F228（老师「软件逐行过、比对记录：有的比对分数不抓图，没有的抓图」）：
// 二评前逐行过回评表。本地有记录(密号匹配)→比对本地分/网站分、记差异线索、不抓图；
// 本地无记录→点开该回评行、抓原图→交给后端补记录并重建二评批次。全程不卡判卷主线。
let reconcileBusy = false;
// F250：reconcileDone 已删（旧比对 F236 的锁，随旧比对一起作废）。表单期只靠 reconcileBusy 防重复点。
// F237（老师诊断包看不到比对有没有跑）：比对链路每步写诊断到 USER_DIR（tail-diag-write），
// 复用直判诊断同一文件，下次诊断包能直接看到比对跑到哪一步、卡在哪。
function reconDiag(step, detail) {
  try { window.api.tailDiagWrite('reconcile-' + step, detail || {}); } catch (e) {}
}

// F244：复制二评复核指令 + 打开 WB（reconcile 主按钮比对完后自动接上；second-enter 也复用）。
async function launchSecondRecheck() {
  // 独立 AI 同样接管二评：表单创建时后端已经建好批次，这里直接读批、逐路请求模型并应用结果。
  // 不能再复制“打开 WorkBuddy 粘贴”的指令——默认配置早已没有 WorkBuddy，复制了也没人执行。
  if (apiModeNow()) {
    if (!cfg || !cfg.apiKey) {
      toast('还没有配置独立 AI 的密钥：请到「新建/更换阅卷任务」第 5 步填写接口、密钥和模型，再点主按钮开始二评', true, 12000);
      return;
    }
    if (recheckRunning) { toast('独立 AI 二评正在运行，不用重复点', false, 4000); return; }
    recheckRunning = true;
    recheckStop = false;
    updateStartButton();
    setSimRecheckTip('独立 AI 正在接管二评批次，逐份复核并自动收结果…');
    try {
      const stat = await recheckRecordsViaAi([], {
        existingBatch: true, second: true, force: true,
        onTick: (i, n, no) => {
          const t = `独立 AI 二评 ${i}/${n} · ${simShortNo(no)}`;
          if ($('progressTxt')) $('progressTxt').textContent = t;
          setSimRecheckTip(t);
        }
      });
      await refreshSession();
      if (stat.aborted) toast('独立 AI 二评没有完成：' + stat.aborted, true, 12000);
      else toast(recheckStatText(stat) + '（独立 AI 二评）');
    } catch (e) {
      toast('独立 AI 二评失败：' + (e && e.message || e), true, 12000);
    } finally {
      recheckRunning = false;
      await refreshSession().catch(() => {});
      updateStartButton();
    }
    return;
  }
  try {
    const w = await window.api.recheckInstruction();
    if (w && w.copied) {
      toast(w.launched
        ? '二评复核指令已复制、WorkBuddy 已打开：粘到新会话发送，新子代理会做二评'
        : '二评复核指令已复制：请打开 WorkBuddy、粘到新会话发送');
    } else {
      toast((w && w.error) || '复制复核指令失败，请重试', true);
    }
  } catch (e) { toast('复制复核指令失败：' + (e && e.message || e), true); }
}

// F244：主按钮触发回评比对 → 建二评批次 → 复制指令开 WB，一条龙。
// F247/F248（老师 19:17 定的二评表单口径）：比对在一评结束后做、没有主线可卡——
// 按任务总数建一份表单，本地有的直接用、没有的逐份抓图填满，每份凑齐 成绩/原图/记录，
// 这份表单就是二评内容。表单满才进二评；没满就明确告诉老师差几份、补齐再来，
// 不再套"保护主线、失败也放行"那套（那是判卷中才需要的，这里不适用）。不写网站、不改成绩。
async function buildSecondForm() {
  if (!window.api.secondBuildForm) return { ok: false, error: '后端不支持二评表单' };
  // 智学网是独立的「阅卷记录/个人阅卷」页面，没有旧站的 #reviewTab/回评面板。
  // 二评直接用本地一评 records 建表，避免 readReviewRows→ensureReviewPanel 走旧站 /mark 恢复导航。
  const ad = (typeof currentSiteAdapter === 'function') ? currentSiteAdapter() : null;
  if (ad && ad.id === 'zhixue') {
    reconDiag('form-no-rows-use-local-zhixue', {});
    return await window.api.secondBuildForm([]).catch(e => ({ ok: false, error: String(e && e.message || e) }));
  }
  // F271（老师 01:43「之前不是已经实现抓图吗」+「回评在答题卡页」）：**不要导航离页**。
  // 回评入口在答题卡页，ensureReviewPanel 自己会在当前页打开回评面板（历史14:18实测读到740行）。
  // F265/F269 曾强行回 /mark/ 任务列表 → 反而读不到回评表，已回退。
  const rows = await readReviewRows();          // 全量行（密号+网站分，F241 已能读全463）
  // F344（老师17:53「一评的表直接变成二评的回评表」）：网站任务完成后回评按钮消失、读不到表，
  // 不再报错卡死——传空数组让后端直接用一评本地 records（三要素齐）建二评表单。
  if (!rows || !rows.length) {
    reconDiag('form-no-rows-use-local', {});
    return await window.api.secondBuildForm([]).catch(e => ({ ok: false, error: String(e && e.message || e) }));
  }
  // 本地已有密号 → 无需抓图；缺的逐份点开回评行抓原图
  const local = new Map(((currentSession && currentSession.records) || [])
    .map(r => [String((r && r.paperSecret) || '').trim(), r]).filter(x => x[0]));
  const out = [];
  let opened = 0;
  for (const row of rows) {
    const secret = String(row.no || '').trim();
    const score = Number(row.score);
    if (!secret || !Number.isFinite(score)) continue;
    const rec = local.get(secret);
    // 本地有记录且有原图 → 直接进表单（成绩用本地、原图已有、记录就是 rec）
    if (rec && rec.image) { out.push({ secret, score }); continue; }
    // 本地没有 / 缺原图 → 逐份点开回评行抓图填满
    try {
      const okPanel = await ensureReviewPanel();
      if (!okPanel || !okPanel.ok) { reconDiag('form-panel-fail', { secret }); out.push({ secret, score, imageFail: true }); continue; }
      const flip = await siteEvalSafe(window.SiteControlReview.scripts.clickRow(secret));
      if (!flip || !flip.value || !flip.value.ok) { out.push({ secret, score, imageFail: true }); continue; }
      opened++;
      await sleep(350);
      const img = await captureSiteImageForReview();
      out.push({ secret, score, image: img || '', imageFail: !img });
    } catch (e) { out.push({ secret, score, imageFail: true }); }
  }
  reconDiag('form-to-backend', { rows: out.length, opened });
  const r = await window.api.secondBuildForm(out).catch(e => ({ ok: false, error: String(e && e.message || e) }));
  reconDiag('form-result', { ok: !!(r && r.ok), total: r && r.total, ready: r && r.ready, complete: r && r.complete, added: r && r.added, error: r && r.error });
  return r;
}

async function reconcileThenSecond() {
  // F276 诊断：确认到底进没进这个函数、busy锁状态（前面点了没反应、无reconcile日志）
  try { window.api.tailDiagWrite('reconcile-enter', { busy: !!reconcileBusy, hasSecondBuild: !!(window.api && window.api.secondBuildForm) }); } catch (e) {}
  if (reconcileBusy) { toast('表单正在建，别重复点', true); return; }
  // 2026-12-18：二评批次一旦在判，重复点主按钮只重新复制复核指令/进待定处理，
  // 绝不再建表单、不走 forceSecond 重建批次，否则会把在途子代理的结果全部作废。
  if (currentView && currentView.secondRecheck) {
    if (!window.__secondComplete) {
      if (apiModeNow()) { await launchSecondRecheck(); return; }
      toast('二评批次已经在判：这里只重新复制复核指令，不会重建批次', false, 6000);
      await launchSecondRecheck();
    } else {
      toast('二评已判满，请直接处理待定卷', false, 4000);
      openUndecidedReview();
    }
    return;
  }
  reconcileBusy = true;
  try {
    toast('正在按任务总数建二评表单：本地有的直接用，没有的逐份抓图补全（成绩/原图/记录三样齐）…', false, 6000);
    let form = null;
    try { form = await buildSecondForm(); }
    catch (e) { reconDiag('form-exception', { error: String(e && e.message || e) }); }
    const batchFailed = !!(form && form.recheck && form.recheck.ok === false);
    if (form && form.ok && form.complete && !batchFailed) {
      // 表单满（三要素齐）= 二评内容就绪 → 后端已用表单建好二评批次，这里跟上入口
      toast(`二评表单已建全：${form.ready}/${form.total} 份三要素齐全，二评批次就绪`, false, 9000);
      await refreshSession();
      await launchSecondRecheck();
    } else {
      // D4：网站回评表没建全时，不直接死路。老师可以明确选择只用本地已保存的原卷/成绩
      // 重建二评（不改网站成绩）；这是老师点确认的降级路径，不是自动跳过缺卷。
      if (!batchFailed) {
        const got = form && form.ok ? `${form.ready}/${form.total}` : '0/0';
        const why = form && form.error ? form.error : '部分卷三要素没凑齐（原图抓取失败）';
        const msg = `网站回评表只建到 ${got} 份：${why}。\n可以只用本地已保存的原卷、成绩和记录重建二评表单；不会抓提取缺的网站图片，也不会改网站成绩。本地也缺图时仍不能继续。`;
        let useLocal = false;
        try { useLocal = await askSecondLocalConfirm(msg); } catch (e) { useLocal = false; }
        if (useLocal) {
          let local = null;
          try { local = await window.api.secondBuildForm([]); }
          catch (e) { local = { ok: false, error: String((e && e.message) || e) }; }
          const localBatchFailed = !!(local && local.recheck && local.recheck.ok === false);
          if (local && local.ok && local.complete && !localBatchFailed) {
            toast(`已按本地记录重建二评表单：${local.ready}/${local.total} 份原图/成绩/记录齐全，二评批次就绪`, false, 9000);
            reconDiag('form-local-fallback-ok', { ready: local.ready, total: local.total, added: local.added });
            await refreshSession();
            await launchSecondRecheck();
            return;
          }
          const localReason = localBatchFailed
            ? `二评批次创建失败：${(local.recheck && local.recheck.error) || '请稍后重试'}`
            : ((local && local.error) || '本地记录里还有卷缺原图或成绩，不能重建完整二评表单');
          toast(`本地记录也没能建全二评表单（${local && local.ok ? `${local.ready}/${local.total}` : '0/0'} 份）：${localReason}`, true, 10000);
          reconDiag('form-local-fallback-fail', { ready: local && local.ready, total: local && local.total, error: local && local.error, batchError: local && local.recheck && local.recheck.error });
          return;
        }
      }
      // 表单没满且老师未选择本地降级——明确差几份、补齐再来（F248：一评已结束，没有主线要保护）
      const got = form && form.ok ? `${form.ready}/${form.total}` : '0/0';
      const reason = batchFailed
        ? `二评批次创建失败：${(form.recheck && form.recheck.error) || '请稍后重试'}`
        : (form && form.error ? form.error : '部分卷三要素没凑齐（原图抓取失败）');
      toast(`二评表单还没建全（${got} 份）：${reason}。请检查回评入口/网络后再点一次，表单齐了才进二评`, true, 10000);
      reconDiag('form-incomplete-no-second', { ready: form && form.ready, total: form && form.total, error: form && form.error, batchError: form && form.recheck && form.recheck.error });
    }
  } finally { reconcileBusy = false; }
}
// F250：旧比对 reconcileExternalForSecond / _reconcileExternalImpl 已删（被 F247 buildSecondForm 取代）。

// 回评抓图：复用受控窗口取图（captureSiteImage 走 site-image IPC），拿 dataURL
async function captureSiteImageForReview() {
  try {
    const r = await window.api.siteImage();
    if (r && r.ok && r.dataURL) return r.dataURL;
  } catch (e) {}
  return '';
}

async function syncSiteTaskList(force) {
  if (!window.api.siteSyncTaskList) return;
  // 周测父任务禁止走旧单题的“已阅量校准/回评表”巡检：智学没有旧站 #reviewTab，
  // ensureReviewPanel 的空白页自救会把正在按题写回的阅卷页重载回默认第19题，
  // 造成第20/21题题号不符、WebFrame destroyed、已写回的题号被重置。周测进度只认各题账本。
  if (typeof weeklyParentNow === 'function' && weeklyParentNow()) return;
  if (!force && Date.now() - lastTaskListSync < TASK_LIST_SYNC_MS) return;
  lastTaskListSync = Date.now();
  if (force) lastTaskListAuthoritativeTotal = 0;
  // 网站读取是异步的；读的过程中老师可能已经点了「切换题目」。
  // 迟到的旧题读数绝不能写进新题会话（否则上一题 86/86 会把新题直接冲成假完成）。
  const syncingSessionId = String((currentSession && currentSession.id) || '');
  const stillSameSession = () => String((currentSession && currentSession.id) || '') === syncingSessionId;
  let r = null;
  try {
    // 后台任务列表窗口可能正在被上一轮对齐占用；开始过卷前不能把 busy 当成“无需校正”。
    const deadline = force ? Date.now() + 12000 : 0;
    do {
      r = await window.api.siteSyncTaskList();
      if (r && r.busy && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 250));
      else break;
    } while (Date.now() < deadline);
  } catch (e) { return; }
  if (!stillSameSession()) return;
  // 读不到（没登录 / 掉线 / 超时 / 落到登录页）就静默退回本地推进，绝不能因此把批改停住。
  // 必须有 totalPapers 才算真的读到任务列表：登录页也能解析出 0/0，拿它对齐会把已阅量冲成 0。
  if (!r || !r.ok || !TaskSelection.adapterStatusIsAuthoritative(r) || !(Number(r.totalPapers) > 0)) return;
  // F169（老师 23:03「时不时要去任务列表页确认分发阅卷量有没有变」）：
  // 这个隐藏窗口本来就每2分钟读一次任务列表、r.totalPapers 就是分发量，
  // 原来只读已阅量、把分发量丢了。现在记下分发量，变化就提示老师——
  // **不擅自改老师已 pin 的份数**（那轮批多少是老师的决定），只提示、由老师定夺。
  try {
    const d = await window.api.siteNoteDistributed(Number(r.totalPapers));
    if (!stillSameSession()) return;
    // F263：分发量是总份数的唯一权威；它变了要跟着改。若任务表已经是新分发量、
    // 但本地被别的路径（例如阅卷页计划量）写偏，也必须按任务表校正回来。
    const authoritativeTotal = Number(r.totalPapers) > 0 ? Number(r.totalPapers) : 0;
    lastTaskListAuthoritativeTotal = authoritativeTotal;
    const sessionTotal = Number(currentSession && currentSession.config && currentSession.config.totalPapers);
    const drifted = authoritativeTotal > 0
      && (Number(cfg.totalPapers) !== authoritativeTotal || sessionTotal !== authoritativeTotal);
    if (drifted || (d && d.changed)) {
      cfg.totalPapers = authoritativeTotal || (d && d.to) || cfg.totalPapers;
      if (currentSession && currentSession.config) currentSession.config.totalPapers = cfg.totalPapers;
      if ($('totalPapers')) $('totalPapers').value = cfg.totalPapers;
      if ($('wsTotal')) $('wsTotal').value = cfg.totalPapers;
      cfg.totalAuthority = 'task-list-distributed';
      try { await window.api.writeConfig(cfg); } catch (e) {}
      finally { delete cfg.totalAuthority; }
      await refreshStats(true);
      // F291：本任务已 done 后分发量又变大 = 网站追加了新卷，还有阅卷任务没完成。
      // 不自动改 phase、不自动续跑（老师拍板「提示确认再续」）——记下待续份数，
      // 主按钮变「网站新增N份·点此继续」，老师点它、确认后才跳新建任务向导。
      if (d && d.changed && currentView && currentView.phase === 'done' && d.to > d.from) {
        resumeExtraPapers = Math.max(resumeExtraPapers || 0, d.to - d.from);
        toast(`网站新增了 ${d.to - d.from} 份待判卷！点主按钮「继续批改」接着判（旧任务成绩已保留）`, false, 9000);
      } else if (d && d.changed) {
        toast(`网站分发阅卷量从 ${d.from} 变为 ${d.to} 份，总份数已自动更新`, false, 6000);
      } else {
        toast(`已按任务表现行分发量校正总份数为 ${cfg.totalPapers} 份（阅卷页计划量不计入）`, false, 6000);
      }
      try { updateStartButton(); } catch (e) {}
    }
  } catch (e) {}
  const rc = Number(r.readCount);
  if (!Number.isFinite(rc) || rc < 0) return;
  if (!stillSameSession()) return;
  // F323（老师「还是在跳回评列表」）：收集期过卷交0分占位，网站已阅涨、本地记录也在涨，
  // 这个差额校准会误判"有本地没记录的卷"→readReviewRows打开回评列表，打断过卷(跳回评)。
  // 收集期根本不判分、不需要回评比对（那是判完一评后核对0分占位用的）——直接跳过整段比对。
  if (collectFirstOn() && currentView && !currentView.archived && currentView.phase !== 'done') {
    siteReadCountHint = Math.max(0, Math.floor(rc));
    cfg.siteReadCount = siteReadCountHint;
    try { await window.api.writeConfig(cfg); } catch (e) {}
    return;
  }
  // 老师 2026-12-04 09:06/09:10：任务列表"已阅量"分不清两类——真批改的卷 vs 0分占位
  // （本会话暂交 + 之前意外中断残留）。回评列表有每卷分数，能精确区分。
  const localRecords = Number((currentSession && currentSession.records && currentSession.records.length) || 0);
  const before = Number((cfg && cfg.siteReadCount) || 0);
  let useRead = Math.max(0, Math.floor(rc));
  // 老师 2026-12-04 09:15：网站已阅 vs 本地记录差别大 → 对本地没记录的卷逐个去回评列表复核：
  //   软件有已阅记录的卷 → 不用管（本地知道它在判/已录）；
  //   本地没记录的卷 → 查回评表分数：非0分=别人真批的（算已阅），0分=之前中断残留占位（不算）。
  // 校准后 useRead = 本地记录数 + 本地无记录但回评表非0分的卷数。
  if (rc > localRecords + 40) {
    const rows = await readReviewRows();
    if (!rows) {
      // F190：换电脑/新会话本地0记录、又读不到回评表时，不能让进度永远停在 0——
      // 用网站原始已阅量兜底（可能含占位、略偏高，但比显示 0 准），并提示老师。
      if (localRecords === 0 && rc > 0) {
        siteReadCountHint = Math.max(0, Math.floor(rc));
        cfg.siteReadCount = siteReadCountHint;
        try { await window.api.writeConfig(cfg); } catch (e) {}
        await refreshStats(true);
        toast(`已从网站读到进度 ${rc} 份（新会话本地无记录、回评表暂不可读，先按网站已阅显示）`, false, 6000);
      }
      return;   // 读不到回评表就不做精确校准，等下轮
    }
    const allLocalRecs = (currentSession && currentSession.records) || [];
    const localNos = new Set(allLocalRecs.map(r => String(r.no)));
    // 老师 09:40：0分占位卷（哪怕本地有记录、正在一评）**不算已阅量**——
    // 它只是过卷，要继续一评判出真分。只有本地有真分的记录才算已阅。
    const localScored = allLocalRecs.filter(r => {
      if (!r || !r.no) return false;
      if (r.offlineState && r.offlineState !== 'rescored') return false;  // 未回评真分=占位
      const sc = r.score != null ? r.score : r.offlineScore;
      return Number.isFinite(Number(sc));   // 有分就算（含真批0分）
    }).length;
    let outsideScored = 0;
    for (const row of rows) {
      if (!row.no || localNos.has(String(row.no))) continue;  // 本地有记录→不用管
      if (Number.isFinite(row.score) && row.score > 0) outsideScored++;  // 本地无记录且非0分→别人真批
    }
    useRead = localScored + outsideScored;
  }
  // F195（老师截图「判了一份尾卷进度从452变成1」）：网站读数会抖/读错（停在答题卡页时
  // SITE_STATUS_CODE 可能把题号等当已阅量），绝不能让进度暴跌。before>10 且新值跌超2 → 忽略本次。
  // 小幅回落（换卷重读差1~2）允许；新任务重置由 collectConfig 走 786 行那条，不受影响。
  // F262：新建/切换任务后的第一次网站读数强制接受——换题了数字变小是正常的（24题826→25题3），
  // 不能被暴跌保护挡住，否则一直显示旧题的826。之后恢复正常保护。
  if (allowNextSiteRead) {
    allowNextSiteRead = false;
    try { await window.api.tailDiagWrite('progress-first-read-accepted', { before, siteRead: rc, useRead }); } catch (e) {}
  } else if (before > 10 && useRead < before - 2) {
    siteReadCountHint = before;
    try { await window.api.tailDiagWrite('progress-drop-ignored', { before, siteRead: rc, useRead }); } catch (e) {}
    return;
  }
  siteReadCountHint = useRead;
  cfg.siteReadCount = siteReadCountHint;
  try { await window.api.writeConfig(cfg); } catch (e) {}
  if (siteReadCountHint !== before) await refreshStats(true);
}
// 收尾读一次网站的权威数字：批改过程中软件一直停在答题卡页，「平均分」只有任务列表页才有。
// 不回列表读一次，界面上的均分会一直停在开工那次（实测 0.2，真值 2.4）。
async function snapshotSiteStats() {
  try {
    // F316：不强行跳 /mark/（Wujie 顶层直跳会白屏）；只读当前页的状态。
    await window.api.siteReadStatus();       // 内部会 noteSiteAvgScore + noteSiteReadCount
    await refreshStats(true);
  } catch (e) {}
}
async function offlineFinishLanes(reason, keepAnnotation, force, handoffToLanes) {
  if (!offlineOn()) return null;
  // 收工只发一次，别在 break 里连发；但进尾卷这一次是不同信号（留红框 / 转岗画框），
  // 即使 5 秒内刚发过全停也要覆盖写一遍（否则评分路收不到，一直空转到 phase=done）。
  if (!force && Date.now() - lastLaneStopAt < 5000) return null;
  lastLaneStopAt = Date.now();
  try {
    const r = await window.api.offlineFinishLanes({
      reason: reason || '本轮批改完成',
      keepAnnotation: !!keepAnnotation,
      handoffToLanes: !!handoffToLanes
    });
    if (handoffToLanes && r && r.ok) {
      toast(`评分子代理已转入画框收尾（按各自分区并行标完红框），红框标注路已收工`);
    } else if (r && r.ok && (r.stopped || []).length) {
      const ann = r.annotationStopped ? '，红框标注路也已通知' : (keepAnnotation ? '，红框标注路继续把已判卷标完' : '');
      toast(`本轮结束，已通知 ${r.stopped.length} 路评分子代理收工${ann}（子代理回一句「第 N 路收工」就停）`);
    }
    return r;
  } catch (e) { return null; }
}

let offlineToastAt = 0;
let offlineStallSince = 0;
// F253（老师 2026-12-09 22:07 改口径）：不做定期重进了——改成「只要网站出现 tinyint 溢出，
// 工作台就自动重新登录」。软件 site-read-status 已能检测 siteError（F173），这里被动触发重登。
let siteErrorReloginBusy = false;
let lastSiteErrorReloginAt = 0;
let lastSiteErrorCheckAt = 0;
// F254（老师 2026-12-09 22:23）：评判中第一次出现「没有一份真新卷」（=换卷拿不到新卷、
// waitNextPaper 两次都失败）就重新登录阅卷平台继续批改。标志保证本轮只自动重登一次，
// 重登后仍拿不到就按老逻辑 break 交老师，不无限循环。
let noNewPaperReloginDone = false;
// 检测到网站报 tinyint 溢出 → 强制重新登录（ensureSiteOpen(true) 走完整登录链）。
// 冷却 60 秒防反复重登；失败静默、不卡主线（老师会看到 toast，能手动接管）。
async function reloginOnSiteError(siteError) {
  if (siteErrorReloginBusy || Date.now() - lastSiteErrorReloginAt < 60000) return false;
  siteErrorReloginBusy = true;
  lastSiteErrorReloginAt = Date.now();
  const at = new Date().toISOString();
  try {
    try { window.api.tailDiagWrite('site-error-relogin', { at, siteError }); } catch (e) {}
    toast(`网站报错（${siteError}），正在自动重新登录恢复改卷…`, true, 6000);
    const rec = await ensureSiteOpen(true);   // force：报错层盖着、页面看似在答题卡，也要重登
    try { window.api.tailDiagWrite('site-error-relogin-result', { at, ok: !!(rec && rec.ok), recovered: rec && rec.recovered, error: rec && rec.error }); } catch (e) {}
    if (rec && rec.ok) toast('网站已重新登录，继续改卷', false, 4000);
    else toast('自动重新登录没成功，请在阅卷窗口手动登录一次', true, 8000);
    return !!(rec && rec.ok);
  } catch (e) {
    try { window.api.tailDiagWrite('site-error-relogin-exception', { at, error: String(e && e.message || e) }); } catch (e2) {}
    return false;
  } finally { siteErrorReloginBusy = false; }
}
// 下载原卷和回评共用同一个受控窗口：上一轮实测每轮无条件补图，会让「判完→录回网站」多花约 4 秒。
// dispatchOffline() 在派活发现 noImage 时已经会按需补图，这里只保留低频兜底（30 秒一次），
// 避免软件在回评前后反复碰同一个窗口，把脉冲节奏切成碎片。
let lastPaperRefetchAt = 0;
// 网站已经判「批改完成」/没有可批的卷了：这时候不能再等新卷。
// 实测（假站 40 份全交满）：本地过卷数停在 38，passed < total，主循环就一直等答题卡，
// 白等 5 分钟，队列里剩下的几份也永远回评不上。等卷时读到这个就提前收卷子那一步。
let siteAllDone = false;
// 离线子代理全掉线：不能让主循环在「缓冲已满」分支里空转，
// 已判的先录、没判的直接交回老师（2026-11-30 00:50 的坑）。
let offlineDeadSince = 0;
async function offlineLanesDead() {
  let st = null;
  try { st = await window.api.offlineStatus(); } catch (e) { return { dead: false, online: 0, detail: '' }; }
  const lanes = (st && st.laneState) || [];
  if (!lanes.length) return { dead: false, online: 0, detail: '' };
  // 已经收到收工信号的路不算「掉线」：它是按软件要求退出的，不是接不上。
  // 以前把这种路也算进去，于是「本轮已批完」之后界面和日志一律报「8 路全掉线」，
  // 主循环还会走 deadLong 的兜底分支去用评分会话重判——纯属自己吓自己。
  const live = lanes.filter(x => x && !x.stopped);
  const online = live.filter(x => x.online).length;
  const working = live.filter(x => Number(x.pending) > 0);
  const ages = live.map(x => Number(x && x.lastSeenSec)).filter(v => Number.isFinite(v));
  const minAge = ages.length ? Math.min.apply(null, ages) : Infinity;
  // 只有「确实还有卷等着判、却没有任何一路在线」才算死；没活可判的空闲不算。
  const dead = working.length > 0 && online === 0 && minAge > 90;
  return { dead, online, minAge, lanes: lanes.length, working: working.length, stopped: lanes.length - live.length };
}
// 尾卷模式：离线池判完、不再过卷以后，剩下的十几份改用软件自己判（普通模式）。
// 这是为了保住网站的回评窗口 —— 全交成 0 分会被判「批改完成」，前面的分就写不回去了。
let offlineTailMode = false;
let offlineTailSessionId = '';
// 派活统一走这里：一批里若有卷没带上原卷图（老会话/取图失败），先让软件自己把图下回来再重派一次。
// 子代理没有图只能回「判不了」，那等于把一份本来能判的卷变成难卷 —— 老师明确说过不该这样。
async function dispatchOffline(opts) {
  let r = null;
  try { r = await window.api.offlineDispatch(opts); } catch (e) { return null; }
  if (r && Number(r.noImage) > 0 && window.api.paperRefetchImages) {
    try {
      const rf = await window.api.paperRefetchImages();
      if (rf && rf.filled) {
        toast(`有 ${rf.filled} 份原卷没带上，已由软件自动下载并重新派给子代理`);
        await refreshSession();
        try { r = await window.api.offlineDispatch(opts); } catch (e) {}
      }
    } catch (e) {}
  }
  return r;
}
// 通道在线情况：谁没写心跳、而且确实还有卷等着判，就把路号点出来。
// 以前只会说一句「子代理好像没接上」，老师不知道该叫哪一路；现在直接点名。
// 已经收工的路、没有活的路都不点名——那不是故障，别让老师白折腾。
async function offlineLaneHint() {
  try {
    const st = await window.api.offlineStatus();
    if (!st || !st.ok) return '';
    const off = (st.laneState || []).filter(x => !x.online && !x.stopped && Number(x.pending) > 0);
    if (!off.length) return '';
    const names = off.map(x => '第 ' + x.lane + ' 路').join('、');
    const never = off.every(x => x.lastSeenSec == null);
    if (never) return `；${names}还没接上活，点「⋯ → 复制各路批改指令」把这${off.length}路叫起来`;
    const worst = Math.max(...off.map(x => Number(x.lastSeenSec) || 0));
    return `；${names}还有卷没判、已经 ${Math.max(1, Math.round(worst / 60))} 分钟没心跳，点「⋯ → 复制各路批改指令」把它们叫起来`;
  } catch (e) { return ''; }
}

// 0 分占位没交上的卷（写记录与交 0 分之间被中断）：网站上没有它，判了也回评不进去。
// 老师定的口径（2026-11-29 21:05）：「没交上的这份不用管，因为没判，删掉即可」——
// 所以能补交就补交（网站还停在这份卷上时），补不上就直接从本轮移除，不留待办、不打断批改。
async function offlineZeroPending() {
  const recs = (currentSession && currentSession.records) || [];
  const pend = recs.filter(r => r.offlineState === 'wait' && r.zeroPending);
  if (!pend.length) return { fixed: 0, dropped: 0 };
  let paper = null;
  try { paper = await window.api.siteReadPaper(); } catch (e) { paper = null; }
  let fixed = 0;
  let dropped = 0;
  let unverified = 0;
  for (const r of pend) {
    const same = !!(paper && paper.ok && String(paper.no || '') && String(paper.no) === String(r.no));
    if (same) {
      const identityBaseline = await captureSiteReviewBaseline();
      if (!identityBaseline.ok) {
        unverified++;
        toast('无法核对网站阅卷记录身份，暂未补交这份占位卷：' + identityBaseline.error, true);
        continue;
      }
      const before = await readSiteStatusForSubmitProof();
      let sub = null;
      try { sub = await window.api.siteSubmitScore(0); } catch (e) { sub = null; }
      if (sub && sub.ok) {
        const proof = await waitScoreSubmitAccepted(r, before, 12000);
        if (!proof.ok) {
          unverified++;
          try { if (window.api.sessionMarkSubmitted) await window.api.sessionMarkSubmitted({ no: r.no, state: 'failed' }); } catch (e) {}
          continue;
        }
        // 网站已经收下这份0分占位：先尝试认领唯一新增的网站行。认领失败也不能再自动补交，
        // 记为已提交但撤下 zeroPending，后续自动回写会因缺少身份绑定而拒绝。
        let identityBound = { ok: false, error: '身份绑定接口未加载' };
        try { identityBound = await bindSiteReviewRowAfterSubmit(r.no); } catch (e) { identityBound = { ok: false, error: (e && e.message) || String(e) }; }
        if (!identityBound.ok) {
          if (window.api.sessionMarkSubmitted) {
            await window.api.sessionMarkSubmitted({ no: r.no, state: 'submitted', clearZeroPending: true, identityError: '交卷后未能绑定网站行：' + ((identityBound && identityBound.error) || '未知原因') });
          }
          unverified++;
          toast('这份占位卷已交到网站，但未能绑定学生身份：' + ((identityBound && identityBound.error) || '未知原因') + '；已停止自动回写，请核对网站名单', true);
          continue;
        }
        if (window.api.sessionMarkSubmitted) await window.api.sessionMarkSubmitted({ no: r.no, state: 'submitted', clearZeroPending: true });
        delete r.zeroPending;
        fixed++;
        continue;
      }
    }
    // 交不上：这份卷网站上没有、也从没判过，直接删掉（session-drop-record 会记一条痕迹备查）
    let d = null;
    try { d = await window.api.sessionDropRecord({ no: r.no, force: true }); } catch (e) { d = null; }
    if (d && d.ok) dropped++;
    else { r.zeroPending = false; }   // 删不掉就别再挂着，免得每轮都来一遍
  }
  if (fixed) toast(`已补交 ${fixed} 份 0 分占位，这些卷继续正常判`);
  if (dropped) toast(`已移除 ${dropped} 份「0 分没交上」的卷（没判过，不算在本轮里）`);
  if (unverified) toast(`有 ${unverified} 份 0 分占位提交后没等到网站确认，仍保留待补交`, true);
  if (fixed || dropped || unverified) await refreshSession();
  return { fixed, dropped, unverified };
}

// 离线子代理全掉线、但评分会话（老师本来就在用的那一路）还在线时的兜底。
// 拿本地已经存好的原卷图逐份交给评分会话判，结论走 offlineSelfResult 落库
// （和子代理同一套 applyOfflineResult：先到先得、判不了进难卷），下一轮由
// offlineRescoreBatch 原样回评，不需要老师重开任务、也不产生假分。
// 2026-11-30 的坑：老师配的是单路评分会话，离线 8 路没接上，16 份占位卷顶满缓冲，
// 主循环每轮都 break，点「继续批改」永远被弹回——这里让会话顶上来把活干完。
async function offlineSelfJudge(recs) {
  const list = (recs || []).filter(r => r && (r.image || r.imageFile) && r.offlineState === 'sent'
    && r.offlineResolvedBy !== '教师');
  if (!list.length) return { judged: 0, undecided: 0, total: 0, proxyDead: false };
  const refs = buildReferenceMaterials();
  let judged = 0, undecided = 0, proxyDead = false;
  const items = [];
  for (const r of list) {
    const localImage = r.image || await recordImage(r);
    if (!localImage) continue;
    const ai = await window.api.aiScore({
      images: [localImage, ...refs.images],
      prompt: buildPrompt({ title: r.paperTitle || '', fullScore: cfg.maxScore }, refs.text),
      ai: getAiParams()
    });
    if (!ai.ok) {
      // 评分会话也掉了：别一份份空等到超时，立刻收手让老师去重开，迟到的结果会进缓存
      if (ai.proxyDead) { proxyDead = true; break; }
      continue;
    }
    const p = parseAiAnswer(ai.answer);
    items.push({
      no: r.no,
      score: p.hard ? null : p.score,
      decidable: !p.hard,
      why: p.reason || '',
      points: p.points || [],
      annotations: p.annotations || [],
      judgeMs: ai.elapsedMs
    });
    if (p.hard) undecided++; else judged++;
  }
  if (items.length) {
    try { await window.api.offlineSelfResult({ items }); } catch (e) {}
  }
  return { judged, undecided, total: items.length, proxyDead };
}

/* 按网站已阅量收集的最短路径：下载原卷 → 记下已阅量 → 交 0 分占位 → 已阅量 +1 → 换到下一份。
 * 不在每一份上打开/盘点回评名单。收齐后只核对一次完整名单，一次绑定所有新原卷的学生。 */
function collectCountAvailable() {
  try {
    const ad = currentSiteAdapter();
    let host = '';
    try { host = new URL(String((cfg && cfg.siteUrl) || '')).hostname.toLowerCase(); } catch (e) {}
    // 上进旧页面走 main 里独立注册的 sipd 适配器，渲染层暂不加载其回评扩展；
    // 这里只按站点启用通用“已阅量收据”能力，具体提交/读状态仍由主进程路由到对应适配器。
    const countSite = !!(ad && ad.id === 'zhixue') || /(^|\.)sipd\.cn$/.test(host);
    return !!(countSite && window.CollectCount && window.api.sessionCollectCount
      && window.api.siteReadStatus && window.api.siteReadPaper && window.api.sessionBindSiteReviewRow);
  } catch (e) { return false; }
}
function rememberCollectRecord(rec, render = true) {
  if (!rec || !currentSession || !Array.isArray(currentSession.records)) return;
  const ix = currentSession.records.findIndex(r => r && String(r.no) === String(rec.no || ''));
  if (ix >= 0) currentSession.records[ix] = rec; else currentSession.records.push(rec);
  if (render) { try { renderSession(); } catch (e) {} }
}
// 连续两次读数只需短间隔保持一致，避免每份原卷为确认一个已经显示的数字固定等半秒。
// 提交后的确认仍单独进行，且必须读到已阅量真实增长，不能靠缩短间隔跳过验证。
const COLLECT_COUNT_SETTLE_MS = 100;
const COLLECT_COUNT_RETRY_MS = 120;
async function readCollectCountStatus(waitMs) {
  const wait = waitMs === undefined ? 5000 : Math.max(0, Number(waitMs) || 0);
  const deadline = Date.now() + wait;
  let last = { ok: false, error: '暂时读不到阅卷页的已阅数' };
  let candidate = null;
  while (true) {
    try {
      const st = await window.api.siteReadStatus();
      if (!st || !st.ok) last = { ok: false, error: (st && st.error) || '暂时读不到阅卷页的已阅数' };
      else if (st.loginPage || st.stage === 'login') return { ok: false, error: '阅卷网站需要重新登录' };
      else {
        const read = Number(st.readCount);
        // 上进阅卷页只有计划量（仅作为已阅数合法性的上界）；任务份数仍由任务表分发量负责，
        // 这里的 total 只供收据校验，不回写 cfg.totalPapers。
        const total = Number(st.totalPapers) > 0 ? Number(st.totalPapers) : Number(st.planned);
        const valid = st.ready === true && st.hasPaper === true && Number.isInteger(read) && read >= 0
          && Number.isInteger(total) && total > 0 && read <= total;
        if (!valid) { candidate = null; last = { ok: false, error: '阅卷页还在加载，暂时读不到有效的已阅数' }; }
        else if (candidate && candidate.readCount === read && candidate.total === total) {
          return { ...st, readCount: read, totalPapers: total };
        } else {
          // 页面异步刷新/换卷的瞬间可能短暂显示旧数字或0；连续两次一致才当成可用的当前值。
          candidate = { readCount: read, total };
          last = { ok: false, error: '阅卷页正在刷新，正在确认已阅数' };
        }
      }
    } catch (e) { candidate = null; last = { ok: false, error: (e && e.message) || String(e) }; }
    if (Date.now() >= deadline) return last;
          await sleep(COLLECT_COUNT_SETTLE_MS);
  }
}
function collectFeedTarget() {
  const total = Number((currentSession && currentSession.config && currentSession.config.totalPapers) || (currentView && currentView.total) || 0);
  // 与界面的留尾保护使用同一个口径：0 合法，缺失才用默认12，绝不能用 || 把0换成3。
  const tail = offlineKeepTail();
  const external = Math.max(0, Number((cfg && cfg.siteExternalRead) || 0));
  return Math.max(0, total - tail - external);
}
async function waitCollectReadCount(rec, timeoutMs) {
  const baseline = Number(rec && rec.collectCount && rec.collectCount.baseline);
  const deadline = Date.now() + Math.max(1000, Number(timeoutMs) || 30000);
  let last = { ok: false, error: '还没读到阅卷页的已阅数' };
  while (true) {
    const st = await readCollectCountStatus(5000);
    if (st.ok) {
      const checked = window.CollectCount.classifyReadCount(baseline, st.readCount);
      if (checked.accepted) return { ...checked, status: st };
      // 页面过渡中偶尔会短暂读到旧值/跳变；在总超时内继续确认，不把瞬时读数当成最终结论。
      last = checked.ok ? { ok: false, error: `阅卷页已阅数仍是 ${baseline}` } : { ok: false, error: checked.error };
    } else last = st;
    if (Date.now() >= deadline) return last;
    await sleep(COLLECT_COUNT_RETRY_MS);
  }
}
// 上进提交 0 分后，网站会自动切到下一份。一次 status 同时带回已阅量、当前密号、
// 图片是否 loaded；只有同一快照里“已阅数确实 +1”且“密号已换成另一份且新图就绪”才继续。
// 两次一致再放行，避免把换页过渡中的半加载状态当成新卷。
async function waitReceiptAndNextPaper(rec, timeoutMs) {
  const baseline = Number(rec && rec.collectCount && rec.collectCount.baseline);
  const oldId = String((rec && (rec.no || rec.paperSecret)) || '');
  const deadline = Date.now() + Math.max(1000, Number(timeoutMs) || 30000);
  let last = { ok: false, error: '还没读到换卷后的已阅数与新密号' };
  let candidate = '';
  while (true) {
    let st;
    try { st = await window.api.siteReadStatus(); } catch (e) { st = { ok: false, error: (e && e.message) || String(e) }; }
    if (st && st.ok && st.ready === true) {
      const checked = window.CollectCount.classifyReadCount(baseline, Number(st.readCount));
      const id = String(st.currentPaperSecret || st.currentPaperId || '');
      const switched = !!(st.paperLoaded && st.hasPaper && id && oldId && id !== oldId);
      if (checked && checked.accepted && switched) {
        const key = Number(st.readCount) + '|' + id;
        if (candidate === key) return { ...checked, status: st, next: { ok: true, no: st.currentPaperId || id, secret: id, src: st.paperSrc || '' } };
        candidate = key;
      } else {
        candidate = '';
        last = { ok: false, error: switched ? ((checked && checked.error) || '已切到新卷但已阅量还没确认增加') : '还没确认新原卷已加载并换号' };
      }
    } else { candidate = ''; last = { ok: false, error: (st && st.error) || '阅卷页状态暂不可用' }; }
    if (Date.now() >= deadline) return last;
    await sleep(COLLECT_COUNT_RETRY_MS);
  }
}
async function confirmCollectedByCount(rec, seen) {
  let confirmed;
  try { confirmed = await window.api.sessionCollectCount({ op: 'confirm', no: rec.no, readCount: seen }); }
  catch (e) { confirmed = { ok: false, error: (e && e.message) || String(e) }; }
  if (!confirmed || !confirmed.ok) {
    toast('已阅数增加了，但保存交卷结果失败：' + ((confirmed && confirmed.error) || '未知错误') + '。已暂停，不会再次提交 0 分。', true, 15000);
    return false;
  }
  // 热路径只回填这一份的确认结果，不每份 sessionSummary 拉回整份会话和原图。
  if (confirmed.view) currentView = confirmed.view;
  if (confirmed.record) rememberCollectRecord(confirmed.record);
  const count = Math.max(0, Number(seen) || 0);
  siteReadCountHint = Math.max(0, count);
  if (!cfg || typeof cfg !== 'object') cfg = {};
  cfg.siteReadCount = Math.max(Number(cfg.siteReadCount) || 0, count);
  try { await window.api.writeConfig(cfg); } catch (e) {}
  return true;
}
async function readCollectInventory() {
  if (!window.api || !window.api.siteReviewInventory) return { ok: false, error: '当前环境没有提供网站阅卷名单读取接口' };
  let last = null;
  for (let tries = 0; tries < 3; tries++) {
    try { last = await window.api.siteReviewInventory(); } catch (e) { last = { ok: false, error: (e && e.message) || String(e) }; }
    if (last && last.ok && Array.isArray(last.rows)) return last;
    await sleep(350);
  }
  return { ok: false, error: (last && last.error) || '网站没有返回完整阅卷名单' };
}
async function bindCollectedIdentitiesOnce() {
  // 一次名单盘点+逐份保存不是事务：若只成功了一部分，已保存的 siteIdentity 必须保留，
  // 下一轮重新盘点时 planBatchBind 会跳过这些已绑定行，只补剩余行（纯函数已覆盖幂等）。
  // 这里最多连续补绑三轮，不能把一次瞬时失败留成“收齐了但部分原卷永远没有学生身份”。
  let lastFailure = '';
  for (let round = 0; round < 3; round++) {
    const records = (currentSession && currentSession.records) || [];
    const unbound = records.filter(r => r && !(window.SiteReviewIdentity && window.SiteReviewIdentity.identityOf(r.siteIdentity)));
    if (!unbound.length) return true;
    const inv = await readCollectInventory();
    if (!inv.ok) {
      lastFailure = '暂时读不到完整名单：' + inv.error;
      if (round + 1 < 3) { await sleep(500); continue; }
      toast('原卷已收齐，但' + lastFailure + '。没有猜绑任何学生，请稍后点继续核对。', true, 18000);
      return false;
    }
    const plan = window.CollectCount.planBatchBind(records, inv.rows);
    if (!plan.ok) {
      toast('收齐后的名单核对未通过：' + plan.error + '。没有自动绑定，请打开成绩核对检查。', true, 20000);
      return false;
    }
    let failed = null;
    let boundCount = plan.assignments.length;
    const duplicateExtras = Array.isArray(plan.duplicateExtras) ? plan.duplicateExtras : [];
    // 先去掉“正好落在网站重影行号槽位”的本地重复收集记录：删除是独立的可审计动作，
    // 不动网站、不猜学生；其余记录按各自原有顺序正常绑定，不会错位。
    if (duplicateExtras.length) {
      const droppedNos = [];
      for (const extra of duplicateExtras) {
        let dropped;
        try {
          dropped = await window.api.sessionDropRecord({ no: extra.no, force: true, dedupe: true, reason: extra.error || extra.reason || '网站重影重复记录' });
        } catch (e) { dropped = { ok: false, error: (e && e.message) || String(e) }; }
        if (!dropped || !dropped.ok) { failed = { item: { no: extra.no }, error: (dropped && dropped.error) || '删除重复记录失败' }; break; }
        droppedNos.push(extra.no);
      }
      if (!failed) {
        await refreshSession();
        // 删除记录改变了本地份数/学生名单的对应关系，重新盘点一次后再绑定，避免用旧计划错位。
        const again = await readCollectInventory();
        if (!again.ok) { failed = { item: { no: '批量名单' }, error: '删除重影记录后读不到完整名单：' + again.error }; }
        else {
          const replan = window.CollectCount.planBatchBind((currentSession && currentSession.records) || [], again.rows);
          if (!replan.ok) failed = { item: { no: '批量名单' }, error: replan.error };
          else {
            plan.assignments = replan.assignments;
            boundCount = plan.assignments.length;
            if (droppedNos.length) toast(`已自动去重 ${droppedNos.length} 份网站重影收集记录（${droppedNos.slice(0, 3).join('、')}${droppedNos.length > 3 ? ' 等' : ''}），其余原卷继续按名单绑定。`, false, 15000);
          }
        }
      }
    }
    if (plan.assignments.length && typeof window.api.sessionBindSiteReviewRows === 'function') {
      let bound;
      try { bound = await window.api.sessionBindSiteReviewRows({ items: plan.assignments, source: 'collect-count' }); }
      catch (e) { bound = { ok: false, error: (e && e.message) || String(e) }; }
      if (!bound || !bound.ok) failed = { item: { no: '批量名单' }, error: (bound && bound.error) || '未知错误' };
      else boundCount = Number.isFinite(Number(bound.bound)) ? Number(bound.bound) : plan.assignments.length;
    } else {
      for (const item of plan.assignments) {
        let bound;
        try { bound = await window.api.sessionBindSiteReviewRow({ no: item.no, identity: item.identity, source: 'collect-count' }); }
        catch (e) { bound = { ok: false, error: (e && e.message) || String(e) }; }
        if (!bound || !bound.ok) { failed = { item, error: (bound && bound.error) || '未知错误' }; break; }
      }
    }
    if (!failed) {
      await refreshSession();
      const remaining = ((currentSession && currentSession.records) || []).filter(r => r
        && !(window.SiteReviewIdentity && window.SiteReviewIdentity.identityOf(r.siteIdentity)));
      if (remaining.length) {
        const names = remaining.slice(0, 5).map(r => r.no || '未命名记录').join('、');
        lastFailure = `网站名单已核对，但仍有 ${remaining.length} 份原卷没有绑定网站学生身份（${names}${remaining.length > 5 ? ' 等' : ''}）`;
        if (round + 1 < 3) { await sleep(500); continue; }
        break;
      }
      toast(`全部 ${records.length} 份原卷已收齐并核对网站名单，${boundCount} 份新原卷已一次绑定学生，可以开始判分。`, false, 15000);
      return true;
    }
    lastFailure = '保存原卷 ' + failed.item.no + ' 的学生身份失败：' + failed.error;
    // 刷新拿到已成功保存的身份，下一轮只补尚未绑定的记录，不覆盖、不重排已成功项。
    await refreshSession();
    if (round + 1 < 3) await sleep(500);
  }
  toast('名单已核对，但' + lastFailure + '。已成功的绑定已保留，没有继续猜绑；请点继续核对剩余原卷。', true, 18000);
  return false;
}
async function offlineCollectOnlyStep(paper, retryDepth = 0) {
  const records = (currentSession && currentSession.records) || [];
  const target = collectFeedTarget();
  const progress = window.CollectCount.validateCollectionProgress(records);
  if (!progress.ok) {
    toast('过卷记录需要人工核对：' + progress.error + '。已暂停，没有重新提交任何 0 分。', true, 20000);
    return 'break';
  }
  if (records.length >= target) {
    // 到留尾点只做一次名单盘点绑定；之后停下交回老师「收集完成」，不能空转继续找下一份。
    if (!await bindCollectedIdentitiesOnce()) return 'break';
    return 'break';
  }
  const last = records[records.length - 1];
  const freshCountRecord = !!(last && last.collectByCount === true && last.siteSubmitState === 'unknown'
    && !last.collectCount && !last.collectReceipt);
  let rec = null;
  let retrying = false;
  let baseline = NaN;
  if (last && !(last.siteSubmitted && last.siteSubmitState === 'submitted') && !freshCountRecord) {
    // 上一份已经点过 0 分，但还没确认交上。只读已阅数，不盘点名单、不猜学生。
    const st = await readCollectCountStatus(5000);
    if (!st.ok) { toast(st.error + '。已暂停，登录或恢复阅卷页后点继续；不会重复提交。', true, 18000); return 'break'; }
    baseline = Number(last.collectCount && last.collectCount.baseline);
    if (!Number.isInteger(baseline) || baseline < 0) baseline = Number(last.collectReceipt && last.collectReceipt.beforeReadCount);
    // 绝不按记录条数/行号猜基线，否则会把后来的已阅份数算到这一份头上并错误重交。
    if (!Number.isInteger(baseline) || baseline < 0) { toast('这份原卷没有可核对的有效提交前已阅数；已暂停，不会自动重交。', true, 18000); return 'break'; }
    const checked = window.CollectCount.classifyReadCount(baseline, st.readCount);
    if (!checked.ok) { toast(checked.error + '。已暂停，不会再次提交 0 分。', true, 18000); return 'break'; }
    if (checked.accepted) {
      if (!await confirmCollectedByCount(last, checked.readCount)) return 'break';
      if (records.length >= target) {
        if (!await bindCollectedIdentitiesOnce()) return 'break';
        return 'break';
      }
      const next = await waitNextPaper(last.no);
      if (!next || !next.ok) { toast('阅卷页已阅数已增加，这份 0 分占位已交上；但还没确认网站切到新原卷。稍后点继续，不会重复提交。', true, 18000); return 'break'; }
      return 'continue';
    }
    let currentPaper;
    try { currentPaper = await window.api.siteReadPaper(); } catch (e) { currentPaper = null; }
    if (!currentPaper || !currentPaper.ok || !currentPaper.no) { toast('暂时读不到网站当前原卷，无法确认上次 0 分是否交上；已暂停，不会重复提交。', true, 18000); return 'break'; }
    if (String(currentPaper.no || '') !== String(last.no || '')) { toast('网站原卷已经切换，但已阅数没有增加。已暂停，请核对网站成绩和名单，不能把 0 分补交到下一份。', true, 18000); return 'break'; }
    rec = last; retrying = true;
  } else {
    // 正常下一份：只下载原卷并记下提交前的已阅数。
    if (!paper || !paper.no) { toast('本轮已没有下一份可收，软件已暂停；不会重复提交。', true, 15000); return 'break'; }
    const sameNo = records.find(r => r && String(r.no || '') === String(paper.no));
    if (sameNo && (sameNo.siteIdentity || sameNo.siteSubmitted || sameNo.collectCount || sameNo.collectReceipt || (sameNo.offlineState && sameNo.offlineState !== 'wait'))) {
      toast('当前原卷已有过卷记录，不能重复下载覆盖；已暂停，请核对网站是否已换卷。', true, 15000); return 'break';
    }
    let capturedBaseline = NaN;
    if (!sameNo) {
      const img = await window.api.siteImage();
      if (!img || !img.ok) throw new Error('取图失败：' + ((img && img.error) || '没有读到原卷'));
      const no = paper.no || `第${records.length + 1}份`;
      const saved = await window.api.sessionRecord({ no, score: 0, aiScore: null, image: img.dataURL, paperUrl: paper.url || '', paperTitle: paper.title || paper.pageTitle || '', paperSecret: paper.secret || '', reason: '智学网过卷收集：原卷已下载，等待老师正式批改', annotations: [], points: [], offlineWait: true, collectByCount: true });
      if (!saved || !saved.ok) throw new Error((saved && saved.error) || '保存原卷记录失败');
      // session-record 已返回新记录和最新视图；就地合并，保留本轮轻量实例继续
      // prepare/submit。全量 refreshSession 留到阶段切换或异常兜底再做。
      if (saved.view) currentView = saved.view;
      rememberCollectRecord(saved.record);
      rec = ((currentSession && currentSession.records) || []).find(r => r && String(r.no || '') === String(no));
      // 取图时的页面快照已包含同一份卷的已阅量，直接作为提交前基线，不再为它单独串行读取。
      // 只接受同一卷、页面已就绪且有完整计数的快照；否则仍走稳定读数兜底，绝不猜基线。
      const snap = window.CollectCount.baselineFromCapture(img, no);
      if (snap.ok) capturedBaseline = snap.readCount;
    } else rec = sameNo;
    if (!rec) throw new Error('保存原卷记录失败');
    if (Number.isInteger(capturedBaseline) && capturedBaseline >= 0) baseline = capturedBaseline;
    else {
      const st = await readCollectCountStatus();
      const count = Number(st.readCount);
      if (!st.ok || !Number.isInteger(count) || count < 0) { toast('保存了原卷，但暂时读不到阅卷页已阅数，尚未提交 0 分。请检查登录后点继续。', true, 15000); return 'break'; }
      baseline = count;
    }
  }
  const prepared = await window.api.sessionCollectCount({ op: 'prepare', no: rec.no, baseline });
  if (!prepared || !prepared.ok || !prepared.record) { toast('保存交卷前已阅数失败：' + ((prepared && prepared.error) || '未知错误') + '。尚未提交 0 分。', true, 15000); return 'break'; }
  // prepare 只给刚保存的同一份补基线，不重绘；提交确认后统一刷新一次即可。
  rememberCollectRecord(prepared.record, false); rec = prepared.record;
  const submit = await window.api.siteSubmitScore(0);
  if (!submit || !submit.ok) { toast('提交 0 分占位没有成功：' + ((submit && submit.error) || '网站没有响应') + '。原卷已保存，点继续会重新确认；不会自动提交下一份。', true, 15000); return 'break'; }
  // 上进的状态快照同时包含已阅量、当前密号和图片就绪；只读一次即可同时确认
  // “上一份 0 分已入账”与“网站已切到下一份且原图加载完成”。其他站点保持原流程。
  let isSipd = false;
  try { isSipd = /(^|\.)sipd\.cn$/i.test(new URL(String((cfg && cfg.siteUrl) || '')).hostname); } catch (e) {}
  let proof, next;
  if (isSipd) {
    proof = await waitReceiptAndNextPaper(rec, 30000);
    next = proof && proof.next;
  } else {
    proof = await waitCollectReadCount(rec, 30000);
    next = proof && proof.ok ? await waitNextPaper(rec.no) : null;
  }
  if (!proof.ok) {
    // 偶发站点接口/校验未落账：只在已等待完整确认窗口、已阅数仍等于本份基线、网站仍是同一份原卷时自动重试一次。
    // 递归进入前会重新读状态；若第一次提交最终入账，会直接走确认分支，不会重复提交。
    if (retryDepth < 1) {
      const retryState = await readCollectCountStatus(5000);
      const retryPaper = retryState.ok ? await window.api.siteReadPaper() : null;
      const baselineNow = Number(rec && rec.collectCount && rec.collectCount.baseline);
      const stillSame = retryState.ok && Number(retryState.readCount) === baselineNow
        && retryPaper && retryPaper.ok && String(retryPaper.no || '') === String(rec.no || '');
      if (stillSame) {
        toast('提交 0 分后还没确认已阅数增加，网站仍是同一份原卷；正在自动重试一次，不会重交已入账的卷。', false, 8000);
        await sleep(1000);
        return await offlineCollectOnlyStep(paper, retryDepth + 1);
      }
    }
    toast('已点提交 0 分，但还没确认已阅数增加：' + (proof.error || '') + '。稍后点继续会再确认；不会自动提交下一份。', true, 18000);
    return 'break';
  }
  if (!await confirmCollectedByCount(rec, proof.readCount)) return 'break';
  const after = (currentSession && currentSession.records) || [];
  if (after.length >= target) {
    if (!await bindCollectedIdentitiesOnce()) return 'break';
    return 'break';
  }
  if (!next || !next.ok) { toast('已确认这份 0 分占位交上（已阅数已增加），但还没确认网站切到新原卷。稍后点继续，不会重复提交这份。', true, 18000); return 'break'; }
  return 'continue';
}

async function offlineStep(paper) {
  // 换会话就把尾卷模式清掉，否则新任务会直接跳过离线批改
  const sid = String((currentSession && currentSession.id) || '');
  if (sid && sid !== offlineTailSessionId) { offlineTailSessionId = sid; offlineTailMode = false; }
  // 一期收集只下载原卷，不判分、不派活。上面的评分结果轮询、零分补交、回评计划、
  // 路心跳在这里都没有消费者；此前每收一份仍同步调用它们，再加上一次完整 refreshStats，
  // 白白占掉网站换卷之外的时间。只走收集必需链路，进入正式判分后仍用原逻辑。
  const collectOnly = collectFirstOn();
  // 智学网收集只走这份独立、可恢复的过卷收据流程；下面的旧补交/重进/回评分支完全不介入。
  if (collectOnly && collectCountAvailable()) return await offlineCollectOnlyStep(paper);
  let plan = null;
  if (!collectOnly) {
  // 先把已经判好的收进来（读文件，很便宜）
  try { await window.api.offlinePoll(); } catch (e) {}
  // 派活前补缺图：子代理手里没有图就只能判「判不了」。
  // 低频兜底即可——派活本身会在 noImage 时立即补图；这里不再每轮无条件碰受控窗口，
  // 否则会和紧接着的回评抢同一个窗口，实测把 judged→rescored 从 16 秒拖到 20 秒。
  if (Date.now() - lastPaperRefetchAt > 30 * 1000) {
    lastPaperRefetchAt = Date.now();
    try {
      const rf = await window.api.paperRefetchImages();
      if (rf && rf.filled) { toast(`已由软件自动下载 ${rf.filled} 份原卷`); await refreshSession(); }
    } catch (e) {}
  }
  // 先把「0 分占位没交上」的卷清掉：能补交就补，补不上直接移除（没判过的卷，不影响进度），
  // 别让它们一直算在 inflight 里空等。
  try { await offlineZeroPending(); } catch (e) {}
  try { plan = await window.api.offlineRescorePlan(); } catch (e) { plan = null; }
  }
  const counts = (plan && plan.counts) || {};
  const laneState = collectOnly ? { dead: false, online: 0, lanes: offlineLanesN() } : await offlineLanesDead();
  const deadLong = !!laneState.dead && (Date.now() - (offlineDeadSince || (offlineDeadSince = Date.now())) > 60 * 1000);
  if (!laneState.dead) offlineDeadSince = 0;
  // 网站上已经没有新卷了（份数到齐）：剩下的就是消化积压，不再往下过卷。
  // 离线模式看「过卷份数 passed」，不能看「已完成 done」——done 只算回评写完的。
  const passedN = Number(currentView && currentView.passed != null ? currentView.passed : 0);
  const totalN = Number(currentView && currentView.total ? currentView.total : 0);
  // 末尾留的那十几份不提前交 0 分：交满了网站会判「批改完成」，回评窗口一关，前面的 0 分就救不回来。
  // 所以过卷停在 total - keepTail，剩下的用软件自己判（真分直接提交，网站那侧还没「完成」）。
  const keepTail = offlineKeepTail();
  // v401（2026-12-05）：分批模式——feedLimit 按当前批上界（400/800/…），不是全程 total-keepTail。
  // 最后一批才应用 keepTail；中间批不设尾卷、不弹抽检/难卷，全留给最后批统一处理。
  let batch = null;
  try {
    // 同一会话的分批上界在收集期间不会变化；缓存一次，别每份卷都同步跨一次 IPC。
    if (collectOnly && window.__collectBatchInfo && window.__collectBatchInfo.sid === sid) batch = window.__collectBatchInfo.value;
    else {
      batch = await window.api.batchInfo();
      if (collectOnly && batch && batch.ok) window.__collectBatchInfo = { sid, value: batch };
    }
  } catch (e) {}
  const batchUpper = batch && batch.ok && batch.enabled ? Number(batch.upper) : 0;
  // F309（老师「本地收883但网站886、外部3份吃掉留尾」）：外部卷=本轮开始前网站已判的份数，
  // 它们占着网站已阅、但不该占留尾名额。收集目标 feedLimit 要扣掉外部基线：
  //   total=895、keepTail=12、外部=3 → 本地只收 895-12-3=880，
  //   网站已阅=外部3+本轮880=883，留尾正好=895-883=12份（不扣的话收883→网站886→只剩9份）。
  const externalBase = Math.max(0, Number((cfg && cfg.siteExternalRead) || 0));
  const feedLimit = batchUpper > 0
    ? Math.max(0, batchUpper - (batch.isLast ? keepTail : 0) - externalBase)
    : (totalN > 0 ? Math.max(0, totalN - keepTail - externalBase) : 0);
  // 网站已经说「批改完成」：不再有卷可过，等价于过卷到顶。
  // 不这么处理的话，passed 永远差那几份，主循环会一直去读新卷，白等 5 分钟后报错退出。
  // 老师 2026-12-04 08:22「无论什么情况都不该卡死」：网站已阅到齐也视为没卷可过——
  // 假站/真站过完 total 后 siteAllDone 标志未必置上，但 siteDone>=total 是硬事实；
  // 此时继续过卷只会白等换卷超时（轮次9：siteDone=98、passed=52 卡死）。
  // F309：siteDone 同样扣外部基线，与上面的 feedLimit 同口径——只用本轮过卷数判提前停。
  const siteDoneForFeed = Math.max(0, Number(currentView && currentView.siteDone != null ? currentView.siteDone : 0) - externalBase);
  // 老师 2026-12-04 12:24：网站已阅到留尾点就别再过卷了——剩下的就是留尾份，
  // 再过卷只会把网站发完、白等换卷超时（轮次12：siteDone=99、passed=54、网站已被过到100、
  // 本地21份sent没判却一直等换卷卡死）。网站已阅 >= 留尾点时停止过卷、转去消化本地积压。
  // F326（老师截图「才314份就报收集完成」）：收集期绝不能用 siteDone>=feedLimit 停过卷——
  // 旧任务没外部卷基线、siteDone虚高到883(=feedLimit)→canFeed=false→报完成、实际才收314。
  // 收集期只在"网站真判完全部(total)"或"本地收够(passed>=feedLimit)"才停；后者由canFeed管。
  const siteExhausted = totalN > 0 && siteDoneForFeed >= (collectFirstOn() ? totalN : feedLimit);
  const canFeed = (siteAllDone || siteExhausted) ? false : (totalN > 0 ? passedN < feedLimit : true);
  const feedDone = !canFeed;                     // 不再过卷（等价于旧代码里的 noMorePapers）

  const tailLeft = totalN > 0 ? Math.max(0, totalN - passedN) : 0;
  const inflight = (Number(counts.wait) || 0) + (Number(counts.sent) || 0) + (Number(counts.graded) || 0);
  // 缓冲：池里始终给每路留一手活，软件在录入的时候子代理也别空等。
  // （过卷要等网站换卷约 6 秒/份，8 路判分约 4 秒/份，过卷赶不上判分是物理上限，
  //   这里只保证「不因为软件忙录入把缓冲吃空」。）
  // 动态投喂：只按当前在线路数决定缓冲，不再固定 16 份顶满。
  // 在线少时少喂，避免 16 份 sent 全压在两三路上；全掉线时由 deadLong 单独处理。
  const onlineForFeed = Math.max(0, Number(laneState.online) || 0);
  // 老师 2026-12-06 12:03 定：在判池恒 32（02:04 定调），不随"在线路数"缩小。
  // 原逻辑按 online*4：8路掉1路→bufferTarget 28，但 inflight 30 含掉线路占的池位
  // → inflight>=bufferTarget 卡在④闸门不过卷 → 死路占池位、活路没活干、过卷停滞（本轮 read 2份/分）。
  // 固定 8路*4=32，掉路时池位不缩、过卷继续；死路名下的 sent 由软件 rescueDeadLaneWork 回收。
  const bufferTarget = Math.max(4, offlineLanesN() * 4);
  // 回评刚失败、晾着等老师手工补提交的那几份：它们状态还是 graded，算进 inflight 就是永远等不完。
  // 单列出来，剩下全是它们时就直接收工并如实告诉老师，别再空转。
  const blockedByTeacher = Number((plan && plan.blocked) || 0);
  const onlyTeacherLeft = inflight > 0 && blockedByTeacher >= inflight;

  // ① 判好的够「一路一轮」就录（或者卷子已经过完，剩多少补多少）：先把网站上的 0 分换掉，
  //    别让 0 分在网站上挂太久 —— 老师在网站上看到的分数必须是真分。
  //    这是接力滚动：判分和录入同时跑，池子里始终只积压个位数，不再「先攒半小时、再连录半小时」。
  //    这一轮只录入、不过卷，做完把阅卷页恢复好再继续过卷，
  //    下载源卷和录入共用同一个受控窗口，混在一起会互相踩（实测会读错卷）。
  if (plan && plan.ok && plan.items.length && (plan.ready || feedDone || deadLong) && !collectFirstOn()) {
    // 子代理全掉线时，不足「一路一轮」的也必须录：0 分占位挂在网站上比晚录更糟。
    const cap = (feedDone || deadLong) ? plan.items.length : (Number(plan.rollSize) || offlineBatchN());
    if (deadLong && !feedDone) toast(`离线子代理全掉线（${laneState.online}/${laneState.lanes} 路在线），先把已判的 ${plan.items.length} 份录回网站；没判的会交回老师`, true);
    const st = await offlineRescoreBatch(cap);
    if (st && st.integrityHeld) {
      running = false;
      const qmsg = '自动回写已锁定，不会再自动提交或重试：' + String(st.stopped || '请先在智学网核对相关学生成绩');
      toast(qmsg, true, 20000);
      try { await refreshSession(); } catch (e) {}
      try { await refreshStats(true); } catch (e) {}
      updateStartButton();
      return 'integrity-hold';
    }
    if (st && st.identityBlocked) {
      // 旧记录没有交卷时的网站行绑定，或绑定已对不上：暂停自动回写并明确告知，不能用旧序号继续猜。
      if (window.__offlineIdentityPauseMsg !== st.stopped) {
        window.__offlineIdentityPauseMsg = st.stopped;
        toast('自动回写已暂停：' + st.stopped, true);
      }
      await sleep(2500);
      return 'continue';
    }
    window.__offlineIdentityPauseMsg = '';
    // 另一条调用者正在录分：不是失败，不弹红字，也绝不能 restoreMarkingView() 把人踢出回评记录。
    if (st && (st.busy || st.stopped === 'tail-stage')) {
      await sleep(1200);
      return 'continue';
    }
    const manualCount = Number(st.manualCount) || 0;
    const retryCount = Number(st.retryCount) || 0;
    if (st.done || retryCount || manualCount) toast(`离线录分：已写回 ${st.done || 0} 份`
      + (retryCount ? `，${retryCount} 份稍后自动重试` : '')
      + (manualCount ? `，${manualCount} 份待你核对回写` : ''));
    if (st.dropped) toast(`${st.dropped} 份网站没有收录（0 分没固定住），已从本轮记录移除`, true);
    if (st.fail && (st.failItems || []).length) {
      const firstManual = st.failItems.find(x => x.manual);
      const firstRetry = st.failItems.find(x => x.retryScheduled);
      if (firstManual) toast(`回写需你核对：卷号 ${firstManual.secret || firstManual.no} 已自动尝试 ${firstManual.attempts || 0} 次仍未确认；`
        + String(firstManual.error || '').slice(0, 70) + '。本地分数保留了，请核对后在工作台点「已核对，重试回写」', true, 16000);
      else if (firstRetry) toast(`回写暂时未确认成功：卷号 ${firstRetry.secret || firstRetry.no} 第 ${firstRetry.attempts || 1}/${firstRetry.maxAutoAttempts || 3} 次，稍后会自动重试`, true);
      else {
        const first = st.failItems[0];
        toast(`回写未完成：卷号 ${first.secret || first.no} ${String(first.error || '').slice(0, 70)}`, true);
      }
    }
    if (st.stopped) toast('离线补分中断：' + st.stopped + '；剩下的下次继续', true);
    await restoreMarkingView();
    // offlineRescoreBatch 已做完整刷新；不要再向主进程读一遍整份会话（含全部原图 manifest）。
    offlineStallSince = 0;
    // 注意：这里不能清 offlineDeadSince —— 子代理仍然全掉线，清了下一轮又会去喂新占位。
    return 'continue';
  }

  // ② 不再过卷、池子也清空了：最后那几份改用软件自己判（普通模式）。
  //    为什么要留：全交 0 分的话网站会判「批改完成」，回评窗口一关，前面判好的分就再也写不回去。
  if (feedDone && inflight === 0) {
    // F284：判满待命态——8路判完写 ready 后，每轮都在这里挡住、不自动进尾卷（老师点主按钮才切）
    if (collectReady()) {
      // 判满待命：等老师点主按钮切尾卷；主循环必须睡着等，不能每轮空转重绘按钮
      await sleep(1000);
      return 'continue';
    }
    // F283：收集阶段过卷到留尾点 → 待命，不写完成标记/不建静态清单（等主按钮 collected 统一做）
    if (await collectFeedDoneShortCircuit(keepTail, passedN)) {
      await sleep(1000);
      return 'continue';
    }
    // F284（2期判满先待命）：dispatched 阶段8路判完、池子清空 → 写 ready 标记就待命，
    // 绝不自动进尾卷（老师 10:52 定「判满先待命」）——老师点主按钮手动切尾卷。
    if (collectDispatched()) {
      const pr = await window.api.collectSetPhase('ready').catch((e) => ({ ok: false, error: e && e.message ? e.message : String(e) }));
      if (!pr || !pr.ok) {
        toast('写入判满待命状态失败：' + ((pr && pr.error) || '未知错误') + '；请点主按钮重试', true, 10000);
        await sleep(2000);
        return 'continue';
      }
      toast('8路评分+红框+分类已全部判完录入；请点主按钮切换到尾卷，逐份判剩下的留尾卷', false, 15000);
      await sleep(1000);
      return 'continue';
    }
    // v404（2026-12-05，老师定的分批语义）：中间批（非最后批）过卷到本批上界、且池子消化完
    // → 这一批的全时序走完，写 batch-N-done.flag 后就地待命等下一批，**绝不进尾卷**。
    // 之前 bug：tailLeft=total-passed（1000-400=600）被当成尾卷，done=394 误入 tail_gate。
    // 抽检/难卷在中间批照常产生、老师可点核对页处理，但不设阻塞闸门（见 main.js buildView）。
    if (batch && batch.ok && batch.enabled && !batch.isLast) {
      try { await window.api.batchMarkDone(); } catch (e) {}
      toast(`第 ${batch.current} 批（前 ${batch.upper} 份）已判完录完；抽检/难卷可在核对页随时处理，接着开第 ${batch.current + 1} 批`, false, 12000);
      return 'continue';
    }
    if (tailLeft <= 0 || totalN <= 0) return 'finish';
    // 老师 2026-12-03 17:40 修正（阻断级）：原来这里 `siteAllDone → return 'finish'`，
    // 但**留尾设计下网站只发 total−keepTail 份**，readCount 到 88 假站就判「全done」，
    // 此时尾卷 12 份还没判 → 提前 sessionFinish + 给 8 路写 stop.txt → 尾卷永远走不动。
    // 正确做法：网站没卷 = 该进尾卷模式（软件自己判那 keepTail 份），不是收工。
    if (siteAllDone && tailLeft > 0) {
      toast(`网站已发完前 ${passedN} 份，最后 ${tailLeft} 份按留尾规则由软件自己判，今年一卷一阅`, true);
      // 落到下面的 !offlineTailMode 分支去开尾卷模式，不 return finish
    }
    // 老师 2026-12-02 09:04：核对卷批完就自动跳尾卷，同类卷/复核/红框在尾卷期**继续并行工作**。
    // 旧逻辑在这里用 blockers 拦着不让进尾卷（难卷/意见/复核没处理完就 break），
    // 会把尾卷拖住、甚至被网站判完成切掉回评入口。现在改成"通知 + 并行推进"，不拦路：
    // 难卷/抽检意见留给老师在「判 N 份」里处理，复核交给子代理并行做。
    if (!offlineTailMode) {
      const parallel = [];
      if (Number(currentView.recheckTodo) > 0) parallel.push(`${currentView.recheckTodo} 份同类卷复核`);
      if (Number(currentView.feedbackPending) > 0) parallel.push(`${currentView.feedbackPending} 份抽检意见`);
      if (parallel.length) toast(`进入尾卷：${parallel.join('、')}由子代理并行继续，你只需逐份确认尾卷`, true);
      // 唤醒复核子代理并行做有改变的同类卷（不阻塞尾卷）
      // 不 await（2026-12-03 08:46 实测）：这是「子代理并行做」的活，等它会把进尾卷这一步
      // 卡在这里最多 10 分钟（批次建好等子代理开工），老师看不到尾卷，offlineTailMode 也一直不开。
      if (Number(currentView.recheckTodo) > 0 && !recheckRunning) {
        recheckBeforeGrading(Number(currentView.recheckTodo)).catch(() => {});
      }
    }
    if (!offlineTailMode) {
      // F119（2026-12-07 22:06）：到尾卷点 = 第二批结束，但不自动进尾卷循环——
      // 必须老师点核对按钮唤醒第三批（写 batch3-start.flag）才进。没 flag 就停在批2结束态等老师。
      let b3 = null;
      try { b3 = await window.api.batch3StartState().catch(() => null); } catch (e) {}
      if (!(b3 && b3.exists)) {
        toast('第二批已到结束点（评分/红框/分类收尾中）；请点「核对」按钮唤醒第三批，AI 接管后才进尾卷', false, 12000);
        await sleep(1000);
        return 'continue';
      }
      offlineTailMode = true;
      // 三清一存（老师 02:25）：先清 pending/hard/feedback 并写 offline/pause-state.json，
      // 再给各路发收工/转岗信号。断点落盘之后，老师隔几小时回来、甚至关机重启都能回到同一状态。
      try { await window.api.offlinePauseState('到尾卷点，三清一存'); } catch (e) {}
      // 老师 23:20「到尾卷子代理为什么不停」+ 23:41「评分路去接红框活」：
      // 进入尾卷后这几份由评分会话自己判，离线评分路没判分活了。给它们写 handoff.txt
      // 转去按 part==k 并行画框（红框路此时收工退场，避免重复）；不用 stop 让它们空转。
      await offlineFinishLanes('离线部分已判完，评分路转入画框收尾', false, true, true);
      toast(`离线部分已判完，最后 ${tailLeft} 份改成「一卷一阅」：AI 判好先不录入，你确认一份、软件才录一份；评分子代理已转去并行画框收尾`);
      // 这里必须立刻刷新：进入尾卷后主循环会停在「一卷一阅」等老师确认，
      // 不再有离线回评那一条 refreshSession() 路径。旧代码只发 handoff/toast，
      // 界面会卡在最后一次刷新的份数（实测后台 88/88、界面还显示 79/100）。
      await refreshSession();
      await refreshStats(true);
    }
    return 'fallback';
  }

  // ②' 只剩「回评没写进去、要老师手工补提交」的那几份：别再等，直接交回老师
  if (feedDone && onlyTeacherLeft) {
    toast(`${blockedByTeacher} 份回评没写进去（多半是当初 0 分没交上），已交回老师手工处理；`
      + '处理完点「继续批改」会自动重试回评', true);
    return 'finish';
  }

  // ③ 卷子过完了但还有卷在判：只能等。等太久（子代理没接上）就交回老师，别在这儿空转
  if (feedDone) {
    // F283：收集阶段过卷到留尾点（池里还有卷）→ 同样短路待命，不派活/不超时清场/不进尾卷
    if (await collectFeedDoneShortCircuit(keepTail, passedN)) { await sleep(1000); return 'continue'; }

    // 过完卷就再没有「过卷时顺手派活」这一步了：这里必须继续喂空闲通道，
    // 否则子代理判完一批、把通道腾出来以后，仍卡在 wait 里的那几份永远派不出去，
    // 最后只能等 5 分钟超时交回老师。
    // 收集/8路静态判分期不再逐份动态派活：评分路读 pK/batch.json，红框/分类路由 offlinePoll 每5秒重建输入。
    if (!collectPipelineStage()) {
      try { await dispatchOffline({ force: true }); } catch (e) {}
    }
    // 老师 2026-12-04 14:36：尾卷阶段 feedDone=true 是**正常状态**（网站过完88份、停止过卷、
    // 剩下由主控逐份判尾卷）。此时 5 分钟超时清场会误把正常尾卷等待当卡死 → offlineReset
    // → 停心跳/清 hello/写 pK/stop.txt → 主控看到"本轮结束"结束回合、二评没人接（轮次15实测）。
    // 尾卷/二评/三评阶段绝不走这个超时清场，让主循环一直等信号。
    // 收集/8路判分期同理：8路子代理可能判超过5分钟，绝不能按旧动态派活的超时清场。
    const inTailFlow = !!(typeof atTailPause === 'function' && atTailPause())
      || (currentView && currentView.phase === 'tail_gate')
      || (typeof currentView !== 'undefined' && currentView && currentView.recheckTodo > 0)
      || collectDispatched();
    if (!offlineStallSince) offlineStallSince = Date.now();
    if (!inTailFlow && Date.now() - offlineStallSince > 5 * 60 * 1000) {

      toast(`离线队列还剩 ${inflight} 份没人判（子代理可能没接上），已交回老师处理`, true);
      try { await window.api.offlineReset(); } catch (e) {}
      await refreshSession();
      return 'finish';
    }
    await refreshStats();
    if (Date.now() - offlineToastAt > 30000) {
      offlineToastAt = Date.now();
      toast(`卷子已经过完了，还在等子代理判剩下的 ${inflight} 份` + (counts.graded ? '' : (await offlineLaneHint())), true);
    }
    await sleep(2000);
    return 'continue';
  }

  // ④ 缓冲够了（判分跟不上过卷）：别再往下过了，等子代理判完再喂，免得把网站上的卷都交成 0 分。
  // F283：collectFirst 模式没有子代理消费，inflight 只涨不降——跳过缓冲闸门，靠 feedLimit(total-keepTail) 硬上限停过卷。
  if (inflight >= bufferTarget && !collectPipelineStage()) {
    // 同上：不过卷的这一轮也要把 wait 里的卷派给刚腾出来的通道
    try { await dispatchOffline({ force: true }); } catch (e) {}
    await refreshStats();
    // 子代理全停了：原来这里每 3 秒空转一次、还等「凑够一路」，结果是 0 分占位一直挂网站、
    // 老师点「继续批改」跑一轮就被弹回（2026-11-30 的死循环）。
    // 现在：评分会话还在线就拿它把卡住的 sent 卷判掉并落库（真分，不是假分），
    // 下一轮 ① 会把 graded 回评录回网站；会话也不在线才交回老师、明确说出哪里没接上。
    if (deadLong) {
      const ag = await gradeAgentStatus();
      if (ag.ready) {
        const sentRecs = ((currentSession && currentSession.records) || [])
          .filter(r => r && r.offlineState === 'sent' && (r.image || r.imageFile) && r.offlineResolvedBy !== '教师');
        if (sentRecs.length) {
          if (Date.now() - offlineToastAt > 30000) {
            offlineToastAt = Date.now();
            toast(`离线 ${laneState.lanes} 路没接上，正在用评分会话把卡住的 ${sentRecs.length} 份判掉，判好自动回评到网站`, true);
          }
          const jr = await offlineSelfJudge(sentRecs);
          await refreshSession();
          if (jr.total) {
            const tip = jr.judged ? `评分会话已判 ${jr.judged} 份` : '';
            const hardTip = jr.undecided ? `${tip ? '，' : ''}${jr.undecided} 份判不了已交老师定分` : '';
            toast(`${tip}${hardTip}；正在把真分写回网站`, true);
          }
          // 落库后回本轮开头：① 会拿 graded 去回评。若一份都没判出来（会话刚掉），
          // 别空转，落到下面的交回老师分支。
          if (jr.total && !jr.proxyDead) { offlineStallSince = 0; return 'continue'; }
        }
      }
      if (Date.now() - offlineToastAt > 30000) {
        offlineToastAt = Date.now();
        const who = ag.ready
          ? `离线 ${laneState.lanes} 路和评分会话都没接上`
          : '评分会话没接上（回 WorkBuddy 回复「开始」）';
        toast(`${who}，还有 ${counts.sent || 0} 份没人判；已停止过卷，别让 0 分占位继续挂着`, true);
      }
      return 'break';
    }
    if (Date.now() - offlineToastAt > 30000) {
      offlineToastAt = Date.now();
      toast(`离线缓冲已满 ${inflight} 份，先等子代理判完（已判待录入 ${counts.graded || 0} 份）`
        + (counts.graded ? '' : (await offlineLaneHint())), true);
    }
    await sleep(1500);
    return 'continue';
  }

  // ⑤ 过卷前审查（老师 2026-12-04 15:50：过卷前要确认未评卷都审查好，才允许过卷）
  // 网站已阅数 vs 本地记录数——差额 = 网站收了0分占位、但本地没落记录的卷（脱节）。
  // 轮次17实测：网站90、本地50、差40份 → done虚高、过早进尾卷、尾卷在残缺数据上跑。
  // 有脱节就停止过卷，让兜底子代理(advisor)审查并回报主控，不许继续把0分占位挂到网站。
  const siteReadForAudit = Number((currentView && currentView.siteDone) || 0);
  const localRecN = ((currentSession && currentSession.records) || []).length;
  const unrecordedGap = Math.max(0, siteReadForAudit - localRecN);
  // 老师 2026-12-04 16:40 正本清源：轮次19的 8 vs 5 差3是**真脱节**（假站从0重置无快照），
  // v356 把它当"正常启动基准差"放宽闸是错的——等于放行脱节。已修根因（换卷重试不再重复交0分），
  // 这里恢复严格审查：测试模式 siteDone-localRecN>2 就拦（真站有别人批的卷、差额正常不拦）。
  const auditOn = !!(currentView && currentView.testMode);
  if (auditOn && unrecordedGap > 2) {
    if (Date.now() - offlineToastAt > 30000) {
      offlineToastAt = Date.now();
      toast(`过卷前审查：网站已阅 ${siteReadForAudit}、本地记录 ${localRecN}，有 ${unrecordedGap} 份卷网站收了0分但本地没记录——已停止过卷，等兜底代理审查补录，不许继续挂0分占位`, true);
    }
    return 'break';
  }
  // ⑤ 过卷：取图 → 落地记录（暂 0 分）→ 提交 → 立刻派给空闲通道

  const img = await window.api.siteImage();
  if (!img.ok) throw new Error('取图失败：' + img.error);
  const no = paper.no || `第${(currentSession.records || []).length + 1}份`;
  const rec = await window.api.sessionRecord({
    no,
    score: 0,
    aiScore: null,
    image: img.dataURL,
    paperUrl: paper.url || '',
    paperTitle: paper.title || paper.pageTitle || '',
    paperSecret: paper.secret || '',
    reason: '离线并行批改：已过卷，等子代理判分',
    annotations: [],
    points: [],
    offlineWait: true
  });
  if (!rec.ok) throw new Error(rec.error);
  // 同一密号重复下发时，sessionRecord 会复用原记录（返回 dup:true 和原记录的卷号），
  // 后面的「已提交」标记必须打在**那条原有记录**上，否则标记落在新建的空卷号上、等于没打。
  const recNo = (rec.record && rec.record.no) || no;
  // 性能修复：session-record 已把新记录写盘并返回最新 { record, view }。
  // 以前每收一份都 await refreshSession()（再整包 session-summary + 重新渲染），实测是过卷慢的大头；
  // 这里直接用返回值合入内存并只做一次渲染，不再多跑一轮 IPC 读盘。
  if (rec.view && rec.record && currentSession && Array.isArray(currentSession.records)) {
    const ix = currentSession.records.findIndex(r => r && String(r.no) === String(rec.record.no || recNo));
    if (ix >= 0) currentSession.records[ix] = rec.record;
    else currentSession.records.push(rec.record);
    currentView = rec.view;
    renderSession();
  } else {
    await refreshSession();
  }
  // v366：同一密号被重复下发时 sessionRecord 会复用原记录；这条记录若已经交过 0 分，
  // 再交一次会打到网站已换好的下一卷（0 分错挂 / 重复提交）。已交过就跳过提交，只补派活。
  const alreadySubmitted = !!(rec.record && (rec.record.siteSubmitState === 'submitted' || rec.record.siteSubmitted));
  let zeroProofOk = alreadySubmitted;
  if (!alreadySubmitted) {
    // 交卷前先只读盘点网站阅卷记录；拿不到稳定基线就不交占位 0 分，免得又产生无法认领的网站行。
    const identityBefore = await captureSiteReviewBaseline();
    if (!identityBefore.ok) {
      toast('无法读取网站阅卷记录身份，暂未提交这份占位卷：' + identityBefore.error, true);
      return 'break';
    }
    const before = await readSiteStatusForSubmitProof();
    const submit = await window.api.siteSubmitScore(0);
    if (!submit.ok) throw new Error('暂交 0 分失败：' + submit.error);
    let proof = await waitScoreSubmitAccepted(rec.record, before, 12000);
    if (!proof.ok && collectOnly) {
      // 真站偶发“数据获取中”卡住：实际已收分但当前页不更新。自动重进任务复核，避免停在4/78。
      proof = await recoverHungCollectSubmit(rec.record, before);
    }
    if (!proof.ok) {
      try { if (window.api.sessionMarkSubmitted) await window.api.sessionMarkSubmitted({ no: recNo, state: 'failed' }); } catch (e) {}
      toast(proof.error, true);
      return 'break';
    }
    zeroProofOk = true;
    if (window.api.sessionMarkSubmitted) await window.api.sessionMarkSubmitted({ no: recNo, state: 'submitted' });
    // 交卷成功后立刻把唯一新增行绑定到这份本地记录；后续回写只改这个学生，不再依赖会移动的序号。
    try {
      const identityBound = await bindSiteReviewRowAfterSubmit(recNo);
      if (!identityBound.ok) {
        // 回执计数可能短暂先变，但全表没有唯一新增行就不能算已提交。
        // 撤销本地 submitted 标记，避免留下一份网站根本不存在的“幽灵已交卷”。
        try { if (window.api.sessionMarkSubmitted) await window.api.sessionMarkSubmitted({ no: recNo, state: 'failed' }); } catch (e) {}
        toast('未能确认这份卷已写入网站，本地已撤销提交标记：' + identityBound.error + '；已暂停继续过卷和自动回写，请先核对网站名单', true);
        return 'break';
      }
    } catch (e) {
      try { if (window.api.sessionMarkSubmitted) await window.api.sessionMarkSubmitted({ no: recNo, state: 'failed' }); } catch (e2) {}
      toast('核对这份卷是否写入网站时异常，本地已撤销提交标记：' + ((e && e.message) || e) + '；已暂停继续过卷和自动回写，请先核对网站名单', true);
      return 'break';
    }
  }
  // 过完立刻派活：子代理手里马上就有卷可判，不用等凑批
  // F283：collectFirst/静态8路阶段不逐份派活，派活只在 collected 时一次性完成
  if (!collectPipelineStage()) {
    try { await dispatchOffline(); } catch (e) {}
  }
  // rec.view 已随 sessionRecord 返回并渲染；收集期无需每份再跑一遍完整统计/复核轮询。
  if (!collectOnly) await refreshStats();
  offlineStallSince = 0;
  if (!collectPipelineStage() && gateBlocking()) { toast('本轮闸门已生成，请先核对'); return 'break'; }
  // 份数已经到齐：不用再等下一卷。等下去必然超时，还会弹一条「等待换卷超时」
  // 看起来像报错，老师会以为出问题了；剩下的交给下面的消化逻辑。
  // 老师 2026-12-04 08:17：网站已阅到齐也要跳过换卷——假站/真站过完 total 份后没卷了，
  // 但本地 passed 可能还落后（判分/录入跟不上），只看 passed>=total 会白等换卷直到超时、
  // 主循环空转、尾卷永远触发不了（轮次9实测：siteDone=100、passed=52，卡死）。
  if (currentView && Number(currentView.total) > 0
    && (Number(currentView.passed != null ? currentView.passed : currentView.done) >= Number(currentView.total)
        || Number(currentView.siteDone || 0) >= Number(currentView.total))) {
    // 老师 2026-12-04 09:05：这里原本无条件 noteSiteSubmitted()——但"份数到齐跳过换卷"
    // 并没有真的再提交一份，每循环一次 +1 会让 siteReadCount 虚涨（实测涨到98、
    // 本地只有52条记录），造成"网站过完、本地没跟上"的假象、进而卡死。
    // 只有真的 siteSubmitScore 成功才 note（在下面的新卷提交成功后调）。
    return 'continue';
  }
  let next = await waitNextPaper(no);
  if (!next.ok) {
    // 老师 2026-12-04 16:40：原实现这里**再交一次 0 分**——但 0 分已经在上面 siteSubmitScore 交过了，
    // waitNextPaper 超时多半只是换卷慢/遮罩挡住，不是没提交。重复交会打到"已经换好的下一卷"，
    // 造成假站记了卷A已阅、本地记录是卷B → 脱节（轮次19的 8 vs 5 就是这么来的）。
    // 正确做法：只清提示层、再等一次换卷，绝不重复提交分数。
    try { await dismissSiteTips(); } catch (e) {}
    next = await waitNextPaper(no);
  }
  if (!next.ok) {
    // F254：第一次「没有一份真新卷」（两次换卷都失败）→ 自动重新登录阅卷平台、再试一次换卷。
    // 用标志保证本轮只自动重登一次；重登后仍拿不到新卷就按老逻辑 break 交老师，绝不无限循环。
    if (!noNewPaperReloginDone) {
      noNewPaperReloginDone = true;
      try {
        const at = new Date().toISOString();
        try { window.api.tailDiagWrite('no-new-paper-relogin', { at, error: next.error }); } catch (e) {}
        toast('没拿到真新卷，正在自动重新登录阅卷平台后继续批改…', true, 6000);
        const rec = await ensureSiteOpen(true);
        if (rec && rec.ok) {
          try { await dismissSiteTips(); } catch (e) {}
          next = await waitNextPaper(no);   // 重登后再试一次换卷
          if (next.ok) {
            try { window.api.tailDiagWrite('no-new-paper-relogin-ok', { at }); } catch (e) {}
            toast('已重新登录并拿到新卷，继续批改', false, 4000);
          }
        }
      } catch (e) {
        try { window.api.tailDiagWrite('no-new-paper-relogin-exception', { error: String(e && e.message || e) }); } catch (e2) {}
      }
    }
  }
  if (!next.ok) {
    if (!zeroProofOk) {
      if (window.api.sessionMarkSubmitted) await window.api.sessionMarkSubmitted({ no: recNo, state: 'failed' });
    }
    toast(next.error + (zeroProofOk
      ? '；这一份已确认交上，但没等到下一卷，这不算提交失败，请不要重复提交；网站换卷后再继续'
      : '；这一份暂 0 分可能没交上，已标记待补交；手动换卷后可再次点击继续批改'), true);
    return 'break';
  }
  await noteSiteSubmitted();
  return 'continue';
}

async function runGradingLoop(opts = {}) {

  // F154：闸门确认后的续跑（force）——尾卷闸 break 时 running 仍 true 但循环已退出，
  // 必须允许重启；否则老师核对页点确认后没人判下一份（按钮到不了下一步）。
  if (opts.force) running = false;
  if (running) return;
  // F156：暂停/结束信号在新一轮开跑时统一清零（原来的 F132 补丁只清 WB 模式，
  // 现在两种模式共用暂停/结束控制，改到 running=true 处统一处理，见 7325 附近）。
  // 复核在跑就别再进来：这里会再调一次 recheckBeforeGrading，叠着建批次会把旧结论重复应用
  // 例外：尾卷暂停期；收集/8路静态判分阶段也不该被后台复核挡住。
  const collectStageEntry = collectPipelineStage();
  if (recheckRunning && !atTailPause() && !collectStageEntry) { toast('复核还没跑完，先等它判完再继续批改', true); return; }
  if (!currentSession || (currentView && currentView.phase === 'done')) { toast('请先通过阅卷向导新建任务', true); return; }
  const quarantineAtEntry = writebackQuarantineOf(currentView);
  if (quarantineAtEntry) {
    running = false;
    toast('自动回写已锁定，本次没有继续提交：' + String(quarantineAtEntry[0].error || quarantineAtEntry[0].code || '请先核对网站成绩'), true, 20000);
    updateStartButton();
    return;
  }
  const ledgerAtEntry = ledgerIssueOf(currentView);
  if (ledgerAtEntry) { toast(ledgerAtEntry.message, true, 15000); updateStartButton(); return; }
  // 所有自动续跑路径的最后一道闸：没有 WorkBuddy 评分会话就不读卷、不过卷、不写占位。
  // F283（1期 collectFirst）：收集模式不派活、不需要评分会话，跳过这道闸直接过卷收集。
  // 8路静态判分期同样不需要主会话心跳：子代理已各自读 pK/batch.json 在判，监控循环要能重启。
  if (!collectStageEntry) {
    const agent = await gradeAgentStatus();
    if (!agent.ready) {

      toast(agent.reason + '；不会自动批改，打开评分会话后再点主按钮继续', true);
      updateStartButton();
      return;
    }
  }
  // 评分会话已就绪，但受控阅卷网站可能被关掉/软件重启过。
  // 旧代码直接进循环，网站没开就空等 5 分钟才提示老师手动重连（2026-11-30 20:14「怎么卡住了」）。
  // 开循环前先自动恢复网站；继续任务硬静默恢复后再压回后台。
  try {
    const st = await window.api.siteWindowStatus();
    let startPage = null;
    if (st && st.ok) {
      try { startPage = await window.api.siteReadStatus(); } catch (e) { startPage = null; }
    }
    const startNeedsLogin = !!(startPage && !SiteStage.isAllDone(startPage)
      && (SiteStage.needsLogin(startPage) || startPage.loginPage
        || (!startPage.hasPaper && !startPage.ready && !startPage.taskList)));
    if (!st || !st.ok || startNeedsLogin) {
      const rec = await ensureSiteOpen();
      if (!rec.ok) {
        toast((rec.needLogin ? '阅卷网站需要老师登录：' : '阅卷网站自动恢复失败：')
          + (rec.error || '未知错误') + '。登录成功后点主按钮继续过卷', true);
        updateStartButton();
        return;
      }
      if (siteHardSilent) {
        try { await window.api.siteSetSilent(true); } catch (e) {}
        try { await window.api.siteHideWindow(); } catch (e) {}
      }
    }
  } catch (e) {
    toast('检查阅卷网站状态失败：' + (e && e.message ? e.message : String(e)), true);
    updateStartButton();
    return;
  }
  if (!collectStageEntry && gateBlocking()) { toast('闸门待核对，请先核对', true); return; }
  // AI 判不了的卷必须老师先定分，否则批新卷会把待办淹没、再也找不到入口。
  // 这是最后一道闸：continue 任务、向导、自动 takeover 任何一条路进来都拦住。
  // 例外：离线并行批改判不了的那几份（网站上已经交过 0 分），卷子没批完就先不拦，
  // 否则一份看不清的卷就能把整条流水线停住；等过完卷主按钮自然会变成「判 N 份」。
  if (!collectStageEntry) {
    const stillGrading = offlineOn() && Number(currentView.todo || 0) > 0;
    const mustJudge = stillGrading ? Number(currentView.pendingJudgeBlocking || 0) : Number(currentView.pendingJudgement || 0);
    if (mustJudge > 0) {
      toast(`还有 ${mustJudge} 份 AI 判不了的没定分，先点「判 ${mustJudge} 份」处理完再批新卷`, true);
      updateStartButton();
      return;
    }
  }
  // 老师 2026-12-03 19:05 定稿：「抽检之后优先复核」里的「复核」= 老师亲自核对抽检卷（核对闸门），
  // 由 gateBlocking() 在 6613/6985 拦——那个才该挡开跑。
  // 判例被老师改过后、同类卷 needsRecheck 走复核子代理——这是后台活，不该挡老师阅新卷。
  // 原来这里同步 await recheckBeforeGrading + if(!ok) return，把子代理的活写成「复核没做完不阅新卷」，
  // 张冠李戴：老师改一个判例→同类卷标复核→开跑被自己挡住（轮次2 88份时「复核23份」挡住尾卷）。
  // 改成后台触发：不 await、不 return，复核在后台跑，结果由 watchRecheckResults 收。
  if (!atTailPause() && !collectStageEntry && Number(currentView.recheckTodo) > 0) {
    recheckBeforeGrading(Number(currentView.recheckTodo)).catch(() => {});
  }
  // 速度、ETA 都从本次开始重新算；上一轮中断前的样本一律不带进来。
  // 老师 2026-12-04 09:33：速度=**我们开始批之后已阅量的变化**——
  // 起点必须是本次点开始的时刻，所以 doneSamples（速度的真实样本）必须一起清空。
  // 原来只清了 etaSamples、漏了 doneSamples，开跑后速度仍混着开跑前的采样点、
  // 甚至把上一轮中断前的已阅量涨跌幅算进本次速度（实测踩过）。
  gradingRunStartedAt = Date.now();
  etaSamples = [];
  doneSamples = [];
  running = true;
  // F156：新一轮开跑清掉上一轮的暂停/结束信号（两种模式共用，替代 F132 只清 WB 的旧补丁）
  apiAutoPaused = false;
  apiAutoStop = false;

  // 开跑就把上一轮的收工信号撤掉：不清的话子代理一看到 stop.txt 就退回合，
  // 现象是「8 路心跳都在、judged 全 0」（实测踩过）。
  if (offlineOn() && window.api.offlineClearStops) {
    try { await window.api.offlineClearStops(); } catch (e) {}
  }
  lastLaneStopAt = 0;
  siteAllDone = false;   // 新的一轮从「网站还有卷」开始判断
  noNewPaperReloginDone = false;   // F254：新一轮允许再一次「没真新卷就重登」
  lastTaskListSync = Date.now();   // 2 分钟后第一次回任务列表对齐已阅量
  updateStartButton();
  let aiTimeouts = 0;
  try {
    while (true) {

      // 回评批次结束时 offlineRescoreBatchImpl 已做过完整刷新；紧接着的主循环
      // 不再马上重复拉一次整包会话。距上次完整渲染超过 1 秒才在这里补刷新。
      // 收集期每份结果已经由局部 record/view 合并，不在这里每份再拉整包会话：
      // 会话随原图增长，这份开销也会越来越慢。阶段切换时会单独完整刷新。
      if ((!collectFirstOn() || !lastFullRefreshAt)
          && (!lastFullRefreshAt || Date.now() - lastFullRefreshAt >= 1000)) await refreshSession();
      const quarantineInLoop = writebackQuarantineOf(currentView);
      if (quarantineInLoop) {
        running = false;
        updateStartButton();
        toast('自动回写已锁定，已停止批改和自动重试：' + String(quarantineInLoop[0].error || quarantineInLoop[0].code || '请先核对网站成绩'), true, 20000);
        break;
      }
      const ledgerInLoop = ledgerIssueOf(currentView);
      if (ledgerInLoop) {
        running = false;
        updateStartButton();
        toast(ledgerInLoop.message, true, 15000);
        break;
      }

      // F137（老师 2026-12-07 23:59 定「暂停要停过卷+停判分、结束保进度」）：
      // F156 扩展到 WB 模式：暂停/结束按钮两种模式都可用。
      // apiAutoStop=点「结束批改」→ 干净退出主循环，running=false、进度已落库保留。
      if (apiAutoStop) {
        running = false;
        updateStartButton();
        toast('批改已结束，进度已保留');
        try { window.api.apiRunClear(); } catch (e) {}   // F144：清续跑标记（API 模式才有，幂等）
        break;
      }
      // apiAutoPaused=点「暂停批改」→ 主循环停过卷（不再读新卷/不再挂0分占位），
      // 但不 break：已在飞的那份由 worker/子代理自己交完；老师点「继续」后恢复。
      // 这里短 sleep 防 CPU 空转。
      while (apiAutoPaused && !apiAutoStop) {
        await sleep(600);
        if (currentView && currentView.archived) break;
        if (apiAutoStop) break;
      }
      if (apiAutoStop) {
        running = false; updateStartButton(); toast('批改已结束，进度已保留');
        try { window.api.apiRunClear(); } catch (e) {}
        break;
      }

      // 老师可能在批改中点「归档」：下一轮立刻停，别再过卷/交分
      if (currentView && currentView.archived) { toast('本任务已归档，批改已停止'); break; }
      if (currentView.phase === 'done') { toast('本次批改已完成'); break; }
      if (!collectPipelineStage() && gateBlocking()) { toast('闸门待核对：' + currentView.gate.title + '，先核对这一批再继续'); break; }
      // 进度对齐网站：网站「已阅量」是任务级的（别的老师批的也算），本地只能每交一份 +1，
      // 越批越落后。每 2 分钟后台读一次任务页，以网站为准（失败就静默退回本地）。
      await syncSiteTaskList();

      // F253：低频检测网站错误（tinyint 溢出等）——20 秒一次，出现就自动重新登录。
      // 不再定期重进（F252 作废）；改被动触发，更精准。重登有 60 秒冷却、失败静默不卡主线。
      if (Date.now() - lastSiteErrorCheckAt > 20000) {
        lastSiteErrorCheckAt = Date.now();
        try {
          const sr = await window.api.siteReadStatus().catch(() => null);
          if (sr && sr.siteError) await reloginOnSiteError(sr.siteError);
        } catch (e) {}
      }

      // 离线模式不能在这儿收工：records 的份数到齐了，网站上还挂着没补分的 0 分卷。
      // 交给 offlineStep 把积压消化完再收（它判完队列空了会返回 'finish'）。
      // 普通模式、或者离线已切到「尾卷模式」（最后十几份用软件自己判），done 到齐就能收工
      // 尾卷判好了但还没提交（等老师确认）的，不能算完成：done 只按「有没有分」算，会把这类算进去
      const tailUnsent = ((currentSession && currentSession.records) || []).filter(r => !!(r.tailPred || r.tailConfirm)
        && r.siteSubmitState !== 'submitted' && !r.siteSubmitted).length;
      if ((!offlineOn() || offlineTailMode) && currentView.total > 0
        && currentView.done >= currentView.total && tailUnsent === 0) {
        await window.api.sessionFinish({ gradeOnly: true });
        await refreshSession();
        if (offlineOn()) await offlineFinishLanes('本轮批改完成');
        await snapshotSiteStats();
        toast('本次批改已完成');
        break;
      }
      // 离线模式 + 卷子已经过完（含末尾留的那部分也不再过卷，即 feedLimit 到顶）：
      // 不再读新卷，直接把还在判的等回来、把判好的录入掉
      if (offlineOn() && !offlineTailMode && currentView.total > 0
        && Number(currentView.passed != null ? currentView.passed : 0) >= Number(currentView.total)) {
        const step = await offlineStep(null);
        if (step === 'break') break;
        if (step === 'finish') {
          await window.api.sessionFinish({ gradeOnly: true });
          await refreshSession();
          // 活干完了：给 8 路子代理发收工信号，别让它们每 10 秒空转一晚上
          await offlineFinishLanes('本轮批改完成');
          await snapshotSiteStats();
          toast('本次批改已完成');
          break;
        }
        continue;
      }
      // 必须先读到真正的答题卡原图；接管瞬间答题卡可能还没渲染完。
      // 老师说「开始」后这里要一直等，不能 20 秒读不到就退出把按钮打回「继续批改」。
      let paper = null;
      let waited = 0;
      let bounced = '';

      while (!paper || !(paper.ok && paper.no && paper.url)) {
        try { paper = await window.api.siteReadPaper(); } catch (e) { paper = null; }
        if (paper && paper.ok && paper.no && paper.url) { siteAllDone = false; break; }
        // 进第 4 步后先立即点「阅卷」进答题卡；之后每 5 秒补一次（慢跳转/会话重建后仍能进）。
        // 原来要 waited=30 才第一次点，老师点完第 4 步后白等约 30 秒才看到卷子，像卡住。
        // siteReadPaper 在任务列表页会很快返回失败，所以 waited=0 可直接尝试。
        if (waited % 5 === 0) {
          try { await window.api.siteSetSilent(true); } catch (e) {}
          try { await window.api.siteHideWindow(); } catch (e) {}
          try { await siteClickTaskForCurrent(); } catch (e) {}
          // 掉了/回到登录页：别再空转，停下来让老师重新连
          if (waited >= 120 && waited % 30 === 0) {
            const st = await siteStatusLite();
            if (st && (st.loginPage || st.ok === false)) { bounced = '阅卷网站掉回登录页了'; break; }
          }
        }
        // 网站判「批改完成」了就别再等：本地过卷数可能还没到 total（份数对不上、
        // 或几份回评没写进去被移除），死等 5 分钟只会让队列里剩下那几份永远落不了库。
        if (waited > 0 && waited % 15 === 0) {
          const st2 = await siteStatusLite();
          if (st2 && st2.allDone) { siteAllDone = true; break; }
        }
        // 读不到卷超过 5 分钟：停下来，别让老师对着一动不动的界面等
        if (waited >= 300) { bounced = '5 分钟没读到新的答题卡'; break; }
        waited++;
        await sleep(1000);
      }
      if (siteAllDone && !(paper && paper.ok && paper.no && paper.url)) {
        // 没卷可过了：交给 offlineStep 把还在判的等回来、把判好的录回去，然后收工。
        const step = await offlineStep(null);
        if (step === 'break') break;
        if (step === 'finish') {
          await window.api.sessionFinish({ gradeOnly: true });
          await refreshSession();
          await offlineFinishLanes('本轮批改完成');
          await snapshotSiteStats();
          toast('本次批改已完成');
          break;
        }
        continue;
      }
      if (bounced) {
        siteNeedsReconnect = true;
        syncMenuVisibility();
        toast(`${bounced}：点右上角「⋯ → 重新连接阅卷网站」，连上后再点主按钮继续`, true);
        break;
      }

      // 老师填分未提交，或难卷暂交 0 分未成功：先把这一份提交掉，网站才会换下一卷
      const pendingTeacher = (currentSession.records || []).find(r => {
        const notSubmitted = r.siteSubmitState ? r.siteSubmitState !== 'submitted' : !r.siteSubmitted;
        return notSubmitted && r.score != null
          && (r.source === '教师' || !!(r.tailPred || r.tailConfirm)
            || (r.hard && String(r.source || '').includes('暂0分')));
      });
      if (pendingTeacher) {
        // v380 尾卷硬闸（老师 2026-12-05 01:38）：AI 对尾卷只能读原卷+预判（写 tailPred），
        // 绝不能把预判分数提交到网站。只有老师在核对页点确认（写 tailConfirm）后，主循环才提交。
        // 非尾卷（难卷老师定分/抽检改分）走原路径，不受此闸影响。
        if ((pendingTeacher.tailPred || pendingTeacher.tailConfirm) && !pendingTeacher.tailConfirm) {
          toast('这份尾卷是 AI 预判分，按硬闸不能提交网站——请在核对页逐点核对、点确认后才提交', true);
          break;
        }
        const samePaper = !paper.no || !pendingTeacher.no || String(paper.no) === String(pendingTeacher.no);
        // 只在**真的提交成功**之后才标 submitted。以前不管交没交都标，网站上的 0 分就永远换不掉了。
        if (!samePaper) {
          // 网站已经不在这一份上了。尾卷期遇到这种情况只可能是「上一轮其实已经交过，提交标记丢了」——
          // 尾卷一份一确认，网站已阅量往前走就是提交成功的证据。以前这里一律 break 并让老师手动核对，
          // 尾卷期直接卡死在这一份上（2026-12-03 09:06 实测）。
          // 所以尾卷自愈：按已交记账、继续判网站现在这一份；非尾卷期保持原来的保守处理。
          if (atTailPause() && (pendingTeacher.tailPred || pendingTeacher.tailConfirm)) {
            try { if (window.api.sessionMarkSubmitted) await window.api.sessionMarkSubmitted({ no: pendingTeacher.no, state: 'submitted' }); } catch (e) {}
            await refreshSession();
            toast('这一份网站已经收过了（提交标记丢了），按已交记账，接着判下一份', false);
            continue;
          }
          toast('网站当前不是这一份了（可能上一轮已经交过）：先回阅卷页核对再点继续批改', true);
          break;
        }
        const identityBaseline = await captureSiteReviewBaseline();
        if (!identityBaseline.ok) {
          toast('交卷前无法核对网站阅卷记录身份，暂未提交：' + identityBaseline.error, true);
          break;
        }
        const before = await readSiteStatusForSubmitProof();
        const t = await window.api.siteSubmitScore(pendingTeacher.score);
        if (!t.ok) throw new Error('提交老师填分失败：' + t.error);
        const proof = await waitScoreSubmitAccepted(pendingTeacher, before, 12000);
        if (!proof.ok) {
          try { if (window.api.sessionMarkSubmitted) await window.api.sessionMarkSubmitted({ no: pendingTeacher.no, state: 'failed' }); } catch (e) {}
          toast(proof.error, true);
          break;
        }
        if (window.api.sessionMarkSubmitted) await window.api.sessionMarkSubmitted({ no: pendingTeacher.no, state: 'submitted' });
        await refreshSession();
        let identityBound = { ok: false, error: '身份绑定接口未加载' };
        try { identityBound = await bindSiteReviewRowAfterSubmit(pendingTeacher.no); } catch (e) { identityBound = { ok: false, error: (e && e.message) || String(e) }; }
        if (!identityBound.ok) {
          if (window.api.sessionMarkSubmitted) await window.api.sessionMarkSubmitted({ no: pendingTeacher.no, state: 'submitted', identityError: '交卷后未能绑定网站行：' + ((identityBound && identityBound.error) || '未知原因') });
          toast('这份卷已交到网站，但未能绑定学生身份：' + ((identityBound && identityBound.error) || '未知原因') + '；已暂停自动回写，请先核对网站名单', true);
          break;
        }
        // 尾卷确认提交时页面常停在回评面板/回评列表：先回正常阅卷页，再去等换卷，
        // 否则读到的不是新卷，主循环会一直空转（实测 running=true 但不往下走）。
        try { await restoreMarkingView(); } catch (e) {}
        let waited = await waitNextPaper(pendingTeacher.no || paper.no);
        if (!waited.ok) {
          // 提交按钮可能被残留提示层挡住；收分已经确认，清提示层后再等换卷，绝不能再点一次提交。
          try { await dismissSiteTips(); } catch (e) {}
          waited = await waitNextPaper(pendingTeacher.no || paper.no);
        }
        // 收分成功已经确认，不能再补点一次提交：那会打到网站已经换好的下一卷。
        if (!waited.ok) { toast(waited.error + '；这一份已确认交上，但没等到下一卷，请不要重复提交；网站换卷后再点继续', true); break; }
        continue;
      }

      // ---------- 离线并行批改：这一轮「过卷」或者「录入」，不在这里判分 ----------
      // 判分交给几路离线子代理（各自读自己分区），主循环负责把网站喂饱 + 把真分写回去。
      // 尾卷模式（offlineTailMode）下不再过卷，落到下面的普通流程用软件自己判最后那十几份。
      if (offlineOn() && !offlineTailMode) {
        const step = await offlineStep(paper);
        if (step === 'break') break;
        if (step === 'finish') {
          await window.api.sessionFinish({ gradeOnly: true });
          await refreshSession();
          // 这条 finish 分支原先漏发收工信号：离线卷子消化完直接完成，也要通知子代理收工
          await offlineFinishLanes('本轮批改完成');
          await snapshotSiteStats();
          toast('本次批改已完成');
          break;
        }
        if (step !== 'fallback') continue;   // 过卷/录入都做完了，下一轮重新读卷
      }

      // ---------- 尾卷：一卷一阅，AI 判完先不录入，等老师确认 ----------
      // 为什么不一判就交：最后这十几份是「网站还没判完」的保命份额，交一份少一份，
      // 而且老师要在每一步都能改分，所以这里判完就停，等他点「继续批改」。
      if (offlineOn() && offlineTailMode) {
        const recs0 = (currentSession && currentSession.records) || [];
        const doneThisPaper = recs0.find(r => !!(r.tailPred || r.tailConfirm)
          && String(r.no) === String(paper.no || ''));
        if (doneThisPaper) {
          // 分已经判出来了但没提交成功（或者 AI 判不了），别再重判一份新的
          toast(Number.isFinite(Number(doneThisPaper.score))
            ? '这一份还没提交成功：点「继续批改」重试提交，成功后才判下一份'
            : '这一份 AI 判不了：先在「判 N 份」里定分，定完点「继续批改」', true);
          break;
        }
        const noT = paper.no || `第${recs0.length + 1}份`;
        // 老师 2026-12-02 13:36：用主控派子代理预判好的第一份（卷号必须匹配），老师不用等 AI。
        // 预判结果由主控通过 IPC 注入 tailPrefetch（见 site-prefetch IPC）。
        const usePrefetch = tailPrefetch && String(tailPrefetch.no || '') === String(paper.no || '')
          && Date.now() - tailPrefetch.at < 30 * 60 * 1000;
        let img, parsedT;
        if (usePrefetch) {
          const ir = await window.api.siteImage();   // 图仍从网站取（预判只给了分数）
          img = ir.ok ? ir : { ok: true, dataURL: '' };
          parsedT = { score: tailPrefetch.score, reason: tailPrefetch.reason, points: tailPrefetch.points,
            annotations: tailPrefetch.annotations || [], hard: !!tailPrefetch.hard, confidence: null };
          toast('第一份尾卷已提前判好，直接显示');
        } else {
          const imgR = await window.api.siteImage();
          if (!imgR.ok) throw new Error('取图失败：' + imgR.error);
          img = imgR;
          const refsT = buildReferenceMaterials();
          const aiT = await window.api.aiScore({
            images: [img.dataURL, ...refsT.images],
            prompt: buildPrompt(paper, refsT.text),
            ai: getAiParams()
          });
          if (!aiT.ok) throw new Error('AI 评分失败（尾卷）：' + aiT.error);
          parsedT = parseAiAnswer(aiT.answer);
        }
        tailPrefetch = null;   // 用掉（或作废）预判缓存，下一份重新走正常流程
        const saveT = await window.api.sessionRecord({
          no: noT,
          score: parsedT.score,
          aiScore: parsedT.score,
          confidence: parsedT.confidence,
          reason: parsedT.reason || '',
          image: img.dataURL,
          paperUrl: paper.url || '',
          paperTitle: paper.title || paper.pageTitle || '',
          paperSecret: paper.secret || '',
          annotations: parsedT.annotations || [],
          points: parsedT.points || [],
          hard: !!parsedT.hard,
          evalMs: (typeof aiT !== 'undefined' && aiT && aiT.elapsedMs) ? aiT.elapsedMs : 0,   // 预判分支没有 aiT
          tailPred: true
        });
        if (!saveT.ok) throw new Error(saveT.error);
        await refreshSession();
        const tailTotal = Math.max(0, Number(currentView.total) || 0) - Math.max(0, Number(currentView.passed) || 0);
        const leftNow = Math.max(1, tailTotal);
        // 落到核对页：老师要能看着原卷和逐点理由确认，不能只给一句 toast 让他盲点「继续批改」。
        // 尾卷「一卷一阅」：上一份放行后核对页没关，这里直接把当前这份换成新落库的尾卷，
        // 不让老师被弹回工作台再点一次（2026-12-02 13:52）。
        let placed = false;
        try { placed = openTailReviewInPlace(noT); } catch (e) {}
        if (!placed) {
          try { switchView('dashboard'); } catch (e) {}
          try { $('checkTable') && $('checkTable').scrollIntoView({ block: 'start', behavior: 'smooth' }); } catch (e) {}
        }
        toast(Number.isFinite(Number(parsedT.score))
          ? `尾卷还剩 ${leftNow} 份：这一份 AI 判 ${parsedT.score} 分，已在核对页切到这一份，看完点「没问题」放行，软件才录入并判下一份`
          : `尾卷还剩 ${leftNow} 份：这一份 AI 判不了，先在核对页定分，定完点「按此分通过」`, !Number.isFinite(Number(parsedT.score)));
        break;
      }

      const img = await window.api.siteImage();
      if (!img.ok) throw new Error('取图失败：' + img.error);

      const refs = buildReferenceMaterials();
      const ai = await window.api.aiScore({
        images: [img.dataURL, ...refs.images],
        prompt: buildPrompt(paper, refs.text),
        ai: getAiParams()
      });
      if (!ai.ok) {
        // 超时不要直接把整个循环抛停：同一份重投一次。
        // 主进程在超时后仍会盯 result.json，迟到的结果会写进指纹缓存，
        // 重投时直接命中，不会再等满一次超时。
        // 代理掉线时重投没有意义（投了也没人接），直接停下来告诉老师去重开，
        // 别让他在这儿白等第二次超时。
        if (ai.timedOut && ai.proxyDead) {
          throw new Error(ai.error);
        }
        if (ai.timedOut && aiTimeouts < 1) {
          aiTimeouts++;
          toast('这一份等结果超时，重投一次（迟到的结果会被自动接住）', true);
          // 停 10 秒再重投：让代理把上一轮的结果写完（迟到结果会进指纹缓存，
          // 重投时直接命中，不再占一次模型调用）
          await new Promise(r => setTimeout(r, 10000));
          continue;
        }
        throw new Error('AI 评分失败（重试一次仍失败，点「继续批改」可再试）：' + ai.error);
      }
      aiTimeouts = 0;

      const parsed = parseAiAnswer(ai.answer);
      const threshold = Number(cfg.confidenceThreshold);
      const hard = parsed.hard || (parsed.confidence != null && Number.isFinite(threshold) && parsed.confidence < threshold);
      const no = paper.no || `第${(currentSession.records || []).length + 1}份`;
      const rec = await window.api.sessionRecord({
        no,
        score: parsed.score,
        aiScore: parsed.score,
        confidence: parsed.confidence,
        reason: parsed.reason || (hard ? 'AI 置信度不足' : ''),
        image: img.dataURL,
        paperUrl: paper.url || '',
        paperTitle: paper.title || paper.pageTitle || '',
        paperSecret: paper.secret || '',
        annotations: parsed.annotations || [],
        points: parsed.points || [],
        hard,
        evalMs: ai.elapsedMs,
        zeroSubmit: true
      });
      if (!rec.ok) throw new Error(rec.error);
      await refreshSession();

      // 难卷先交 0 分让网站换卷，真实分数由老师在阅卷网站「回评」里改，循环不中断
      const submitScore = hard ? 0 : parsed.score;
      const identityBaseline = await captureSiteReviewBaseline();
      if (!identityBaseline.ok) {
        toast('交卷前无法核对网站阅卷记录身份，暂未提交这份卷：' + identityBaseline.error, true);
        break;
      }
      const before = await readSiteStatusForSubmitProof();
      const submit = await window.api.siteSubmitScore(submitScore);
      if (!submit.ok) throw new Error('填分提交失败：' + submit.error);
      const proof = await waitScoreSubmitAccepted(rec.record, before, 12000);
      if (!proof.ok) {
        try { if (window.api.sessionMarkSubmitted) await window.api.sessionMarkSubmitted({ no, state: 'failed' }); } catch (e) {}
        toast(proof.error, true);
        break;
      }
      if (window.api.sessionMarkSubmitted) await window.api.sessionMarkSubmitted({ no });
      await noteSiteSubmitted();
      await refreshSession();
      // 这份已经由网站确认收分；只有认领到唯一新增的稳定学生行，后续才允许自动回写。
      let identityBound = { ok: false, error: '身份绑定接口未加载' };
      try { identityBound = await bindSiteReviewRowAfterSubmit((rec.record && rec.record.no) || no); } catch (e) { identityBound = { ok: false, error: (e && e.message) || String(e) }; }
      if (!identityBound.ok) {
        try { if (window.api.sessionMarkSubmitted) await window.api.sessionMarkSubmitted({ no: (rec.record && rec.record.no) || no, state: 'submitted', identityError: '交卷后未能绑定网站行：' + ((identityBound && identityBound.error) || '未知原因') }); } catch (e) {}
        await refreshSession();
        toast('这份卷已交到网站，但未能绑定学生身份：' + ((identityBound && identityBound.error) || '未知原因') + '；已暂停自动回写，请先核对网站名单', true);
        break;
      }
      if (hard) toast('难卷已暂给 0 分通过，老师可在阅卷网站回评改分；继续下一份');
      if (!collectPipelineStage() && gateBlocking()) { toast('本轮闸门已生成，请先核对'); break; }
      const next = await waitNextPaper(no);
      if (!next.ok) { toast(next.error + '；手动换卷后可再次点击继续批改', true); break; }
    }
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    if (/网站|登录|401|掉线|断开|没打开|窗口|换卷/.test(msg)) {
      siteNeedsReconnect = true;
      syncMenuVisibility();
    }
    toast(msg, true);
  } finally {
    running = false;
    // 批改循环退出（完成/闸门/异常/老师中断）都要把内嵌网站收回后台，
    // 否则它一直盖在软件上，老师看着像「跳到了阅卷网站、回不来工作台」。
    // 收回后顶部工具栏也会随视图一起隐藏；老师想对照可随时点「重新读取」再看。
    try {
      const st = await window.api.siteWindowStatus();
      if (st && st.visible) await window.api.siteHideWindow();
    } catch (e) {}
    updateStartButton();
  }
}

async function prepareGradingUI() {
  // 老师要求：开始批改不要再最小化 WorkBuddy（评分会话要留在桌面方便照看）。
  // 只把软件窗口带回前台，不动其它窗口。
  try { if (window.api.focusMainWindow) await window.api.focusMainWindow(); } catch (e) {}
}

async function startGrading() {
  cfg = collectConfig();
  await window.api.writeConfig(cfg);
  await refreshSession();
  if (currentView && currentView.archived) { toast('本任务已归档，不能继续批改；请新建任务', true); updateStartButton(); return; }
  // 老师 2026-12-03 17:24：评尾卷时点「交已确认的尾卷」经过这里，无条件 switchView('dashboard')
  // 会把老师从核对页弹回工作台，等下一份判出来才切回来（几十秒空白）。
  // 尾卷暂停期本来就该留在核对页等下一份（见 5094 注释 + _改前必读踩坑），这里不切。
  if (!atTailPause()) switchView('dashboard');
  if (running) { toast('正在批改中，不用重复点继续'); return; }
  if (!currentSession || (currentView && currentView.phase === 'done')) {
    switchView('setup');
    setWizardStep(1);
    toast('请先走阅卷向导新建任务', true);
    return;
  }
  if (gateBlocking()) { toast('闸门未放行，请先核对', true); return; }
  // 抽检后先复核再阅新卷：这里先拦一道，别等唤醒完 WorkBuddy 才发现还要复核
  // 尾卷暂停期同样不拦（同 runGradingLoop 里的说明）：这一段只判留尾卷，二评等尾卷确认完再走
  if (!atTailPause() && Number(currentView.recheckTodo) > 0) {
    const ok = await recheckBeforeGrading(Number(currentView.recheckTodo));
    if (!ok) return;
  }
  // 继续任务硬静默：唤醒和重开网站都不能把受控窗口带出来
  if (siteHardSilent) {
    try { await window.api.siteSetSilent(true); } catch (e) {}
    try { await window.api.siteHideWindow(); } catch (e) {}
  }
  if (cfg.aiMode === 'wbproxy') {
    // 老师 2026-12-02 13:10：不要用 offlineTailMode 内存变量判断（重启后是 false，会误走唤醒）！
    // 用数据判据：网站已阅到达留尾点（siteDone >= total−keepTail）且会话在线 → 直接进循环判尾卷，
    // 不复制"新建会话+8路指令"（那会把老师踢去开新会话、进度不动）。
    // F283（1期 collectFirst）：收集模式不派活、不需要评分会话心跳——跳过下面整段"唤醒WB等心跳"，
    // 直接进评分循环去过卷收集（循环内已按 collectFirst 跳过派活/录分/缓冲闸）。
    if (collectFirstOn()) {
      await prepareGradingUI();
      runGradingLoop();
      await refreshStats(true);
      return;
    }
    const agentNow = await window.api.gradeAgentState().catch(() => null);
    const agentAlive = !!(agentNow && agentNow.alive);
    // 和主按钮/循环用同一个判据：难卷没定分、待录没交时网站已阅会卡住，不能只看 siteDone
    const atTailPoint = tailPointReached(currentView);
    if (offlineOn() && atTailPoint && agentAlive) {
      // 已到留尾点、会话在线：直接进循环判下一份尾卷，不复制指令
    } else {
      const w = await window.api.wakeWorkbuddy();
      const what = offlineOn() ? '新建会话 + 8 路子代理指令' : '评分代理指令';
      if (w && w.copied) {
        toast(w.launched
          ? `已复制「${what}」并打开 WorkBuddy；请在新会话里粘贴发送，8 路子代理起来后自动继续`
          : (`已复制「${what}」` + (w.error ? '；' + w.error : '，请手动打开 WorkBuddy 粘贴发送') + '；没有评分会话心跳前不会读卷'), !!(w.error && !w.launched));
      } else {
        toast((w && w.error) || '复制评分代理指令失败', true);
      }
      const ready = await waitForGradeAgent(cfg.aiMode);
      if (!ready.ready) {
        toast(ready.reason + '；没有开始批改，回 WorkBuddy 回复「开始」后再点主按钮', true);
        updateStartButton();
        return;
      }
    }
  }
  // WorkBuddy 会话已就绪（或不是代理模式）才进评分循环；答题卡没渲染出来时由循环内部持续等待。
  // 不再在这里重开网站把老师踢回登录页，也不再因为一次读卷失败就退出。
  await prepareGradingUI();
  toast('已开始批改，正在等待并读取当前答题卡');
  runGradingLoop();
}

async function exportCsv() {
  // 老师 2026-12-03 21:00：改分已直接回评，不再因 syncPending 拦导出
  await refreshStats(true);
  const rows = ((currentSession && currentSession.records) || []).map(r => ({
    no: r.no, score: r.score, aiScore: r.aiScore, source: r.source, hard: r.hard,
    reason: r.reason || r.teacherReason, teacherComment: r.teacherComment || '', annotations: r.annotations || []
  }));
  if (!rows.length) { toast('暂无可导出的成绩', true); return; }
  const r = await window.api.exportCsv(rows);
  if (r.ok) toast('已导出：' + r.file);
}

async function exportRecordPackage(sessionId) {
  if (!sessionId) { toast('先选中要导出的任务', true); return; }
  let r;
  try { r = await window.api.exportRecordPackage(sessionId); }
  catch (e) { toast('导出失败：' + ((e && e.message) || e), true); return; }
  if (!r || !r.ok) {
    if (r && r.canceled) return;
    toast((r && r.error) || '导出失败', true);
    return;
  }
  toast(`已导出批阅记录：${r.records} 份答卷、原卷 ${r.images || 0} 张、同类卷 ${r.groups || 0} 组；可发给其他老师用「导入批阅记录」打开（只读）`);
}

async function importRecordPackage() {
  let r;
  try { r = await window.api.importRecordPackage(); }
  catch (e) { toast('导入失败：' + ((e && e.message) || e), true); return; }
  if (!r || !r.ok) {
    if (r && r.canceled) return;
    toast((r && r.error) || '导入失败', true);
    return;
  }
  await renderSessionList();
  await selectHistoryRecord(r.id);
  toast(`已导入批阅记录：${r.records} 份答卷、原卷 ${r.images || 0} 张、同类卷 ${r.groups || 0} 组；已按只读历史记录打开`);
}

// ---------- 开始改卷工作区 ----------
let wsLoggedIn = false;
let wsInfoConfirmed = false;
// 每次打开/换账号递增；已发出的登录填表、自动登录轮询发现代数变化就自行退出。
let wsOpenAttempt = 0;
let wsOpenInFlight = false;
let wsAuthEpoch = null;
// 本次连接已经到过任务列表：老师随后点「阅卷」时，SPA 要过几秒才出现答题卡。
// 这段过渡不能再点回任务列表，否则会把老师刚打开的阅卷页踢走。
let wsLoginReachedTaskList = false;
let wsAccountRows = [];
let wsAccountTeachers = new Map();
let wsAccountLookup = 0;
// 受控窗口自动恢复期间为真：禁止 finishWorkspaceLogin 弹接管确认框阻塞主进程
let siteRecovering = false;
// 后台自动连接（工作台按钮/第一步）：接管成功后正常进入第 2 步，区别于回评恢复
let siteAutoConnect = false;
// 新建任务：自动登录到任务列表就停，等老师在网站点「开始改卷」后再接管
let siteAwaitTeacherStart = false;
// 继续任务：接管完成后直接启动 WorkBuddy 评分循环，不需要老师再点开始批改
let siteAutoStart = false;
// 继续任务硬静默：整条接管链路禁止显示受控网站窗口
let siteHardSilent = false;
// 本轮接管已经完成：防止 watchSiteLogin 与 onSiteReady 重复进入，第二次走旧路径弹确认框
let siteAutoTakeoverDone = false;
// 新建任务接管确认框点了「信息有误」：顶部工具栏这次先回第 2 步，而不是回工作台首页
let siteConfirmCanceled = false;
let wsNextTimer = null;
let siteHistory = [];

// ---------- 内嵌阅卷网站显示状态 ----------
// 主进程是显示状态的唯一权威：内嵌/悬浮/隐藏任何变化都会推 site-embed-state。
// 收起（点提示栏「收起网站」或关悬浮查看窗）只隐藏显示，webContents 不销毁，登录/批改继续。
let siteDisplayMode = 'hidden';
let siteEmbedDismissed = false;

function applySiteEmbedState(p) {
  const mode = String((p && p.mode) || 'hidden');
  siteDisplayMode = mode;
  const shell = $('siteEmbedShell');
  if (!shell) return;
  const visible = !!(p && (p.visible || mode === 'embed'));
  if (!visible) { shell.hidden = true; return; }
  if ($('siteEmbedTitle')) $('siteEmbedTitle').textContent = String((p && p.title) || '阅卷网站');
  if ($('siteEmbedSub')) $('siteEmbedSub').textContent = String((p && p.subtitle) || '请在此页面完成操作；软件会在后台继续运行。');
  if ($('siteEmbedBadge')) $('siteEmbedBadge').textContent = String((p && p.badge) || '');
  shell.hidden = false;
}

// 自动流程（登录/验证码/任务列表等待）只有在老师没有主动收起时才展示内嵌页面；
// 老师正在看的悬浮查看窗也绝不抢回内嵌。
async function siteEmbedShowInFlow(opts) {
  if (siteEmbedDismissed || siteDisplayMode === 'float') return null;
  if (!window.api || typeof window.api.siteEmbedShow !== 'function') return null;
  try {
    const st = await window.api.siteEmbedShow(opts || {});
    if (st && st.ok) applySiteEmbedState(st);
    return st || null;
  } catch (e) { return null; }
}

// 老师主动点「收起网站」：只收起显示，后台站点操作继续；本轮自动流程不再重新弹出。
async function siteEmbedHideByTeacher() {
  siteEmbedDismissed = true;
  try { if (window.api && window.api.siteHideWindow) await window.api.siteHideWindow({ manual: true }); } catch (e) {}
  applySiteEmbedState({ visible: false, mode: 'hidden' });
}

const DEFAULT_SITE_SUGGESTION = 'https://www.sipd.cn/';

async function loadSiteHistory() {
  try {
    const rows = await window.api.listSites();
    siteHistory = Array.isArray(rows) ? rows : [];
  } catch (e) {
    siteHistory = [];
  }
  // 内置常用网址：只作为候选供点选，不默认填进输入框（老师要求）。
  if (!siteHistory.some(s => String(s.url || '') === DEFAULT_SITE_SUGGESTION)) {
    siteHistory = [{ url: DEFAULT_SITE_SUGGESTION, subject: '常用' }, ...siteHistory];
  }
  renderSiteHistory();
}

function renderSiteHistory() {
  const box = $('wsSiteHistoryBox');
  const list = $('wsSiteHistory');
  const chips = $('wsSiteHistoryChips');
  if (list) {
    list.innerHTML = '';
    siteHistory.forEach(s => {
      const opt = document.createElement('option');
      opt.value = String(s.url || '');
      opt.label = String(s.subject || '阅卷网站');
      list.appendChild(opt);
    });
  }
  if (chips) {
    chips.innerHTML = '';
    siteHistory.slice(0, 5).forEach(s => {
      const u = String(s.url || '');
      const b = document.createElement('button');
      b.className = 'ws-site-chip';
      b.type = 'button';
      b.textContent = (s.subject ? s.subject + ' · ' : '') + u;
      b.title = u;
      b.onclick = async () => {
        if ($('wsSiteUrl')) { $('wsSiteUrl').value = u; $('wsSiteUrl').focus(); }
        await wsOnSiteUrlChanged();
        toast('已填入最近使用的阅卷网址');
      };
      chips.appendChild(b);
    });
  }
  if (box) box.hidden = siteHistory.length === 0;
}

function scheduleWsNext() {
  // 第 3 步不自动跳转：老师传完材料后自己点「下一步」，避免误跳
  return;
}

function wsMarkStep(card, stateEl, done, text) {
  if (card) card.classList.toggle('done', !!done);
  if (stateEl) {
    stateEl.textContent = text;
    stateEl.style.color = done ? '#0f6e56' : '';
  }
}

function fillWorkspaceForm() {
  if ($('wsSiteUrl')) $('wsSiteUrl').value = cfg.siteUrl || '';
  if ($('wsSubject')) $('wsSubject').value = cfg.subject || '';
  if ($('wsTeacher')) $('wsTeacher').value = cfg.teacher || '';
  if ($('wsTotal')) $('wsTotal').value = cfg.totalPapers || 0;
  if ($('wsMaxScore')) $('wsMaxScore').value = cfg.maxScore || 60;
  fillWeeklyEditor();
}

let weeklyUiNotice = '';

function fillWeeklyEditor() {
  if (!$('wsWeeklyOn') || !$('wsWeeklyJson')) return;
  const raw = cfg.weekly || { enabled: false, questions: [] };
  $('wsWeeklyOn').checked = !!raw.enabled;
  $('wsWeeklyJson').value = JSON.stringify(Array.isArray(raw.questions) ? raw.questions : [], null, 2);
  if ($('wsWeeklyKeepTail')) {
    const rawTail = Number(raw.keepTail);
    const fallback = Number(cfg && cfg.offline && cfg.offline.keepTail);
    const tail = Number.isFinite(rawTail) ? rawTail : (Number.isFinite(fallback) ? fallback : 3);
    $('wsWeeklyKeepTail').value = Math.max(0, Math.min(40, Math.floor(tail)));
  }
  if ($('wsWeeklyHint')) $('wsWeeklyHint').textContent = raw.enabled ? '周测已启用' : '';
}

let weeklyTailTimer = null;
let weeklyTailSeq = 0;
function scheduleWeeklyTailSave(delay = 220) {
  const el = $('wsWeeklyKeepTail');
  if (!el || !$('wsWeeklyOn') || !$('wsWeeklyOn').checked || !cfg.weekly || cfg.weekly.enabled !== true) return;
  const text = String(el.value || '').trim();
  if (!/^\d+$/.test(text)) return;
  const n = Math.max(0, Math.min(40, parseInt(text, 10)));
  // 先在内存里改这个小数字并更新提示，输入框不重建、不失焦；写盘走专用快通道。
  cfg.weekly.keepTail = n;
  if (Array.isArray(cfg.weekly.questions)) for (const q of cfg.weekly.questions) q.keepTail = n;
  if ($('wsWeeklyHint')) $('wsWeeklyHint').textContent = `周测已启用（${(cfg.weekly.questions || []).length} 题，各题统一留尾 ${n} 份）· 保存中…`;
  clearTimeout(weeklyTailTimer);
  const seq = ++weeklyTailSeq;
  weeklyTailTimer = setTimeout(async () => {
    weeklyTailTimer = null;
    try {
      const r = await window.api.weeklySetKeepTail(n);
      if (seq !== weeklyTailSeq) return;
      if (!r || !r.ok) { toast((r && r.error) || '留尾数保存失败', true); return; }
      if ($('wsWeeklyHint')) $('wsWeeklyHint').textContent = `周测已启用（${(cfg.weekly.questions || []).length} 题，各题统一留尾 ${r.value} 份）· 已保存`;
    } catch (err) {
      if (seq === weeklyTailSeq) toast('留尾数保存失败：' + String(err && err.message || err), true);
    }
  }, delay);
}

async function saveWeeklyEditor() {
  if (!$('wsWeeklyOn')) return false;
  weeklyUiNotice = '';
  const wantOn = !!$('wsWeeklyOn').checked;
  const tailEl = $('wsWeeklyKeepTail');
  const prev = weeklyKeepTail();
  const commonTail = Math.max(0, Math.min(40, Math.floor(num(tailEl && tailEl.value, prev))));
  if (tailEl) tailEl.value = commonTail;
  // 已经启用的周测只改留尾数：只更新这一项，不复制/重建整卷材料，也不全量写历史。
  if (wantOn && cfg.weekly && cfg.weekly.enabled === true && Array.isArray(cfg.weekly.questions)) {
    clearTimeout(weeklyTailTimer);
    weeklyTailTimer = null;
    const seq = ++weeklyTailSeq;
    cfg.weekly.keepTail = commonTail;
    for (const q of cfg.weekly.questions) q.keepTail = commonTail;
    const r = await window.api.weeklySetKeepTail(commonTail);
    if (seq !== weeklyTailSeq) return true;
    if (!r || !r.ok) { toast((r && r.error) || '留尾数保存失败', true); return false; }
    if ($('wsWeeklyHint')) $('wsWeeklyHint').textContent = `周测已启用（${cfg.weekly.questions.length} 题，各题统一留尾 ${commonTail} 份）· 已保存`;
    return true;
  }
  // 向导里的题目表/材料才是老师的输入。这里只保存给内部调度器用的结构化配置，
  // 老师不需要接触 JSON；旧版已经配置好的逐题周测（如3题）可原样保留。
  // collectConfig 会从另一张只作兼容的题目表重新读 assignment；先留存老师此刻
  // 在第2步看到的行，随后自动配置和保存都明确用这份，不能又被旧表覆盖回去。
  const weeklyRows = collectWsAssignment && $('wsAssignBox') && $('wsAssignBox').querySelector('.ws-assign-row') ? collectWsAssignment() : assignment.slice();
  // collectConfig 还会用兼容输入框里的文字覆写 materials.*.text；自动配置必须
  // 读取第3步此刻真实的文件/粘贴内容，不能只读那些旧输入框。
  const weeklyMaterials = JSON.parse(JSON.stringify(materials));
  assignment = weeklyRows;
  cfg = collectConfig();
  cfg.assignment = weeklyRows;
  materials = weeklyMaterials;
  cfg.materials = JSON.parse(JSON.stringify(weeklyMaterials));
  if (!wantOn) {
    cfg.weekly = { ...(cfg.weekly || { enabled: false, questions: [] }), enabled: false, keepTail: commonTail };
    await window.api.writeConfig(cfg);
    renderWorkspace();
    if ($('wsWeeklyHint')) $('wsWeeklyHint').textContent = '';
    return true;
  }
  const built = WeeklyMode.buildWeeklyFromWorkspace({
    assignment: weeklyRows,
    materials: weeklyMaterials,
    totalPapers: Math.max(0, Math.floor(num(($('wsTotal') || {}).value, cfg.totalPapers || 0))),
    keepTail: commonTail,
    questions: (cfg.weekly && Array.isArray(cfg.weekly.questions)) ? cfg.weekly.questions : []
  });
  if (!built.ok) {
    $('wsWeeklyOn').checked = false;
    cfg.weekly = { ...(cfg.weekly || {}), enabled: false, keepTail: commonTail };
    await window.api.writeConfig(cfg);
    renderWorkspace();
    weeklyUiNotice = '未启用：' + built.error;
    if ($('wsWeeklyHint')) $('wsWeeklyHint').textContent = weeklyUiNotice;
    toast(built.error, true);
    return false;
  }
  cfg.weekly = built;
  await window.api.writeConfig(cfg);
  fillWeeklyEditor();
  renderWorkspace();
  if ($('wsWeeklyHint')) $('wsWeeklyHint').textContent = `已自动配置 ${built.questions.length} 道周测题（各题统一留尾 ${built.keepTail} 份）`;
  return true;
}

function weeklyWorkspaceState() {
  if (!window.WeeklyMode) return { on: false, ok: false, error: '周测模块未加载' };
  const norm = WeeklyMode.normalizeWeeklyConfig(cfg.weekly || { enabled: false, questions: [] }, weeklyKeepTail());
  if (!norm.ok) return { on: true, ok: false, error: norm.error, norm };
  const has = m => !!(m && ((m.text || '').trim() || (Array.isArray(m.files) && m.files.length)));
  const bad = norm.enabled ? norm.questions.find(q => !q.materials || !has(q.materials.rubric) || (!has(q.materials.original) && !has(q.materials.answer))) : null;
  return { on: norm.enabled, ok: norm.ok && !bad, error: bad ? `第${bad.no}题还缺原题/答案或评分标准` : '', norm };
}

function collectWsAssignment() {
  return Array.from(document.querySelectorAll('#wsAssignBox .ws-assign-row[data-idx]')).map(row => {
    const i = Number(row.dataset.idx);
    const val = field => {
      const el = row.querySelector(`[data-wsfield="${field}"]`);
      return el ? el.value.trim() : '';
    };
    return { no: val('no'), title: row.dataset.title || '', fullScore: num(val('fullScore'), null) || null };
  });
}

function renderWsAssignment() {
  const box = $('wsAssignBox');
  if (!box) return;
  box.innerHTML = '';
  if (!assignment.length) {
    box.innerHTML = '<div class="ws-assign-empty">未读取到题目，请点「重新读取」或手动添加</div>';
    return;
  }
  assignment.forEach((a, i) => {
    const row = document.createElement('div');
    row.className = 'ws-assign-row';
    row.dataset.idx = i;
    row.dataset.title = a.title || ''; // 题目/给分点列已去掉，保留原值供 AI 评分
    [['no', a.no, '题号'], ['fullScore', a.fullScore == null ? '' : a.fullScore, '满分']].forEach(([field, value, ph]) => {
      const input = document.createElement('input');
      input.dataset.wsfield = field;
      input.value = value == null ? '' : value;
      input.placeholder = ph;
      if (field === 'fullScore') input.type = 'number';
      row.appendChild(input);
    });
    const del = document.createElement('button');
    del.className = 'ws-del';
    del.textContent = '×';
    del.title = '删除这道题';
    del.onclick = () => {
      assignment = collectWsAssignment();
      assignment.splice(i, 1);
      renderWsAssignment();
    };
    row.appendChild(del);
    box.appendChild(row);
  });
}

function addWsAssignment() {
  assignment = collectWsAssignment();
  assignment.push({ no: String(assignment.length + 1), title: '', fullScore: null });
  renderWsAssignment();
}

// ---------- 抽检强度 ----------
// 老师不用算数字：四档直接映射到底层的试阅/抽检参数。custom = 老师自己改过第 4 步的数字
const AUDIT_LEVELS = {
  strict: { label: '严格', trialCount: 50, trialSample: 15, auditEvery: 20, auditSample: 8 },
  normal: { label: '标准', trialCount: 100, trialSample: 20, auditEvery: 50, auditSample: 8 },
  loose: { label: '宽松', trialCount: 100, trialSample: 15, auditEvery: 200, auditSample: 5 },
  once: { label: '只在开头看一次', trialCount: 100, trialSample: 20, auditEvery: 0, auditSample: 8 }
};
const AUDIT_KEYS = ['trialCount', 'trialSample', 'auditEvery', 'auditSample'];

function auditLevelOf(c) {
  const src = c || cfg || {};
  for (const k of Object.keys(AUDIT_LEVELS)) {
    if (AUDIT_KEYS.every(x => Number(src[x]) === Number(AUDIT_LEVELS[k][x]))) return k;
  }
  return 'custom';
}

function renderAuditLevel() {
  if (!cfg || cfg.trialCount == null) return;
  // 选择控件只在准备向导第 2 步；工作台上只显示一行文字（改密度走「⋯ → 调整抽检强度」）
  const boxes = [$('wsAuditLevel')].filter(Boolean);
  const lv = auditLevelOf(cfg);
  boxes.forEach(box => box.querySelectorAll('.ws-audit-opt').forEach(b => {
    const on = b.dataset.level === lv;
    b.classList.toggle('active', on);
    if (b.dataset.level === 'custom') b.hidden = !on;
  }));
  const total = Number(($('wsTotal') && $('wsTotal').value) || cfg.totalPapers || 0);
  const trial = Math.max(1, Number(cfg.trialCount) || 100);
  const sample = Number(cfg.trialSample) || 0;
  const every = Number(cfg.auditEvery) || 0;
  const per = Number(cfg.auditSample) || 0;
  const head = `先试阅 ${trial} 份抽 ${sample} 份给你看`;
  const custom = lv === 'custom' ? '（自定义参数，可在高级设置第 4 步里改）' : '';
  const LEVEL_NAME = { strict: '严格', normal: '标准', loose: '宽松', once: '只在开头看一次', custom: '自定义' };

  const wsHint = $('wsAuditHint');
  if (wsHint) {
    if (!every) {
      wsHint.textContent = `${head}；之后不再周期抽检，攒池不打断批改。难卷也不停：先暂交 0 分让网站换卷，之后在阅卷网站「回评」里改`;
    } else {
      const stops = total > trial ? Math.ceil((total - trial) / every) : 0;
      wsHint.textContent = `${head}；之后每 ${every} 份抽 ${per} 份`
        + (total > trial ? `，本任务约再攒 ${stops} 批` : '') + custom + '；只攒卷，不暂停批改';
    }
  }

  // 工作台：一行说清现在是什么强度，不占地方也不给误触
  const line = $('dashAuditLine');
  if (line) {
    const name = LEVEL_NAME[lv] || '自定义';
    const body = every ? `${name}（每 ${every} 份抽 ${per} 份，不暂停）` : `${name}（之后不再周期抽检）`;
    line.textContent = body;
    line.title = `${head}；改密度：右上角「⋯ → 调整抽检强度」`;
  }
}

// 只改这四个字段就写盘：避免走 collectConfig 时把工作台还没提交的其它字段一起冲掉
async function applyAuditLevel(level) {
  const L = AUDIT_LEVELS[level];
  if (!L) return;
  if ($('trialCount')) $('trialCount').value = L.trialCount;
  if ($('trialSample')) $('trialSample').value = L.trialSample;
  if ($('auditEvery')) $('auditEvery').value = L.auditEvery;
  if ($('auditSample')) $('auditSample').value = L.auditSample;
  cfg = { ...cfg, trialCount: L.trialCount, trialSample: L.trialSample, auditEvery: L.auditEvery, auditSample: L.auditSample };
  await window.api.writeConfig(cfg);
  // 正在改卷时，闸门读的是会话自己的 config：必须同时写进会话，否则「改了不生效、还得回第 2 步重开」
  try {
    await window.api.sessionAuditLevel({
      trialCount: L.trialCount, trialSample: L.trialSample, auditEvery: L.auditEvery, auditSample: L.auditSample
    });
  } catch (e) {}
  renderAuditLevel();
  renderAuditLevelPicker();
  toast(`抽检强度：${L.label}${L.auditEvery ? `（每 ${L.auditEvery} 份抽 ${L.auditSample} 份，不暂停）` : '（之后不再周期抽检）'}，立刻生效`);
}

// 「⋯ → 调整抽检强度」：就地弹小面板，不切页面——切走会把正在跑的同步/批改打断（2026-11-29 04:08）
function renderAuditLevelPicker() {
  const box = $('auditLevelOpts');
  if (!box || !cfg) return;
  const lv = auditLevelOf(cfg);
  box.querySelectorAll('.ws-audit-opt').forEach(b => {
    const on = b.dataset.level === lv;
    b.classList.toggle('active', on);
    if (b.dataset.level === 'custom') b.hidden = !on;
  });
  const hint = $('auditLevelHint');
  if (hint) {
    const trial = Math.max(1, Number(cfg.trialCount) || 100);
    const sample = Number(cfg.trialSample) || 0;
    const every = Number(cfg.auditEvery) || 0;
    const per = Number(cfg.auditSample) || 0;
    hint.textContent = `现在是：先试阅 ${trial} 份抽 ${sample} 份给你看`
      + (every ? `；之后每 ${every} 份抽 ${per} 份` : '；之后不再周期抽检')
      + '；只攒待核对池，不暂停批改';
  }
}

// F173：网站异常记录面板（从「⋯ → 查看网站异常记录」进入）
async function openSiteExceptions() {
  const box = $('siteExceptionView');
  if (!box) return;
  box.hidden = false;
  const list = $('siteExceptionList');
  if (!list) return;
  list.innerHTML = '<div class="mini-hint">加载中…</div>';
  try {
    const r = await window.api.siteExceptionList();
    const items = (r && r.items) || [];
    if (!items.length) { list.innerHTML = '<div class="mini-hint">暂无网站异常记录</div>'; return; }
    list.innerHTML = items.slice().reverse().map(x => {
      const t = String(x.at || '').replace('T', ' ').slice(0, 19);
      return `<div class="exception-item"><b>${t}</b> · ${escHtml(String(x.type || ''))}${x.count > 1 ? '（连续 ' + x.count + ' 次）' : ''}<div class="exception-detail">${escHtml(String(x.detail || ''))}</div></div>`;
    }).join('');
  } catch (e) { list.innerHTML = '<div class="mini-hint">读取失败：' + escHtml(String(e && e.message || e)) + '</div>'; }
}

// 成绩差异核对：读取两本账；只有没有本机归属的网站旧记录才允许老师看原卷后手动给分。
// 教师核对记录独立于本机 AI 记录保存，不按分数/行号认领。只有老师逐条核对并确认的归属才计入已核对；
// 差异未全部核清前主流程保持暂停，全部归属清楚后才解除保护。
let gradeReconcileTicket = 0;
let lastGradeReconcileModel = null;
let gradeManualDraft = null;
let gradeManualBusy = false;

function setGradeReconcileStatus(text, kind) {
  const status = $('gradeReconcileStatus');
  if (!status) return;
  status.textContent = text || '';
  status.className = 'reconcile-status' + (kind ? ' ' + kind : '');
}

function resetGradeManualDraft() {
  gradeManualDraft = null;
  if ($('gradeManualReview')) $('gradeManualReview').hidden = true;
  if ($('gradeManualImage')) $('gradeManualImage').removeAttribute('src');
  if ($('gradeManualScore')) $('gradeManualScore').value = '';
  if ($('gradeManualResult')) { $('gradeManualResult').textContent = ''; $('gradeManualResult').className = 'reconcile-status'; }
  if ($('gradeReconcileColumns')) $('gradeReconcileColumns').hidden = false;
  if ($('gradeReconcileNote')) $('gradeReconcileNote').hidden = false;
  if ($('gradeReconcileRefresh')) $('gradeReconcileRefresh').hidden = false;
  if ($('gradeReconcileOpenSite')) $('gradeReconcileOpenSite').hidden = false;
  if ($('gradeReconcileTitle')) $('gradeReconcileTitle').textContent = '成绩核对';
}

function syncGradeManualControls() {
  ['gradeReconcileClose', 'gradeManualBack', 'gradeManualCancel'].forEach(id => { if ($(id)) $(id).disabled = gradeManualBusy; });
  if ($('gradeManualScore')) $('gradeManualScore').disabled = gradeManualBusy;
  if ($('gradeManualSave')) $('gradeManualSave').disabled = gradeManualBusy;
  if ($('gradeReconcileRefresh')) $('gradeReconcileRefresh').disabled = gradeManualBusy;
  document.querySelectorAll('#gradeReconcileSite .reconcile-act').forEach(b => { b.disabled = gradeManualBusy; });
}

function paintGradeReconcile(inventory, statusText, statusKind) {
  const modelApi = window.GradeReconcileView;
  if (!modelApi) {
    setGradeReconcileStatus('核对页面脚本没有加载，请刷新软件后重试', 'error');
    return null;
  }
  const model = modelApi.build({
    localRecords: (currentSession && Array.isArray(currentSession.records)) ? currentSession.records : [],
    manualRecords: (currentSession && Array.isArray(currentSession.siteManualReviews)) ? currentSession.siteManualReviews : [],
    inventory,
    issue: ledgerIssueOf(currentView) || {}
  });
  lastGradeReconcileModel = model;
  const esc = v => escHtml(String(v === undefined || v === null ? '' : v));
  const empty = '<div class="reconcile-empty">暂无可展示的记录</div>';
  const localTable = model.local.length
    ? '<table class="reconcile-table"><thead><tr><th>#</th><th>本机记录号</th><th class="num">本机最终分</th><th>记录状态</th></tr></thead><tbody>'
      + model.local.map(r => `<tr><td>${r.order}</td><td>${esc(r.no)}</td><td class="num">${esc(r.score)}</td><td>${esc(r.state)}</td></tr>`).join('')
      + '</tbody></table>'
    : empty;
  const actionLabel = r => ({ 'manual-grade': '看原卷给分', 'manual-correct': '查看 / 更正给分', 'manual-view-locked': '核对结果 / 恢复处理' })[r.action] || '';
  const siteTable = model.inventoryOk
    ? (model.site.length
      ? '<table class="reconcile-table"><thead><tr><th>网站行号</th><th>考生编号 / 记录 ID</th><th class="num">网站得分</th><th>归属</th><th>操作</th></tr></thead><tbody>'
        + model.site.map((r, i) => `<tr><td>${esc(r.rowNo)}</td><td><div>${esc(r.userCode)}</div><div class="mini-note">${esc(r.id)}</div></td><td class="num">${esc(r.score)}</td><td><span class="reconcile-owner ${esc(r.ownership)}">${esc(r.ownerLabel)}</span></td><td>${r.action === 'none' ? '<span class="mini-note">—</span>' : `<button type="button" class="reconcile-act" data-grade-site-index="${i}"${gradeManualBusy ? ' disabled' : ''}>${esc(actionLabel(r))}</button>`}</td></tr>`).join('')
        + '</tbody></table>'
      : '<div class="reconcile-empty">网站返回成功，但没有读到任何阅卷记录</div>')
    : '<div class="reconcile-empty">还没有读到网站记录<br>请确认网站已登录、停留在本次阅卷任务，再点「重新读取网站记录」</div>';
  if ($('gradeReconcileSummary')) $('gradeReconcileSummary').textContent = model.summary;
  if ($('gradeReconcileLocal')) $('gradeReconcileLocal').innerHTML = localTable;
  if ($('gradeReconcileSite')) $('gradeReconcileSite').innerHTML = siteTable;
  if ($('gradeReconcileLocalCount')) $('gradeReconcileLocalCount').textContent = model.localCount + ' 条 · 已绑定 ' + model.localBoundCount;
  if ($('gradeReconcileSiteCount')) $('gradeReconcileSiteCount').textContent = model.inventoryOk
    ? model.siteCount + ' 条已阅 · 老师已核 ' + model.manualVerifiedCount
    : '未读到';
  setGradeReconcileStatus(statusText || '', statusKind || '');
  return model;
}

async function refreshGradeReconcile(notice, noticeKind) {
  const ticket = ++gradeReconcileTicket;
  const btn = $('gradeReconcileRefresh');
  if (btn) btn.disabled = true;
  paintGradeReconcile(null, '正在读取网站阅卷记录…', '');
  let inventory;
  try {
    if (!window.api || !window.api.siteReviewInventory) inventory = { ok: false, error: '当前环境没有提供网站阅卷记录读取接口' };
    else inventory = await window.api.siteReviewInventory();
    if (!inventory || typeof inventory !== 'object') inventory = { ok: false, error: '网站盘点没有返回有效结果' };
  } catch (e) {
    inventory = { ok: false, error: (e && e.message) || String(e) };
  }
  if (ticket !== gradeReconcileTicket) return;
  if (inventory.ok === true) {
    const n = Array.isArray(inventory.rows) ? inventory.rows.length : 0;
    const model = paintGradeReconcile(inventory, notice || `盘点完成：网站读到 ${n} 条阅卷记录。只有标为「无本机归属」的记录才能点「看原卷给分」；其他记录未改动。`, noticeKind || '');
    if (btn) btn.disabled = gradeManualBusy;
    return model;
  }
  const why = inventory.error || '网站阅卷记录读取失败';
  paintGradeReconcile(inventory, notice || ('读取失败：' + why + '。尚未改分；请检查网站登录状态后重试。'), noticeKind || (notice ? '' : 'error'));
  if (btn) btn.disabled = gradeManualBusy;
}

function openGradeReconcile() {
  const box = $('gradeReconcileView');
  if (!box) { toast('成绩核对面板没有加载，请刷新软件后重试', true, 10000); return false; }
  gradeManualBusy = false;
  resetGradeManualDraft();
  box.hidden = false;
  refreshGradeReconcile();
  return true;
}

function closeGradeReconcile() {
  if (gradeManualBusy) return false;
  gradeReconcileTicket++;
  resetGradeManualDraft();
  if ($('gradeReconcileView')) $('gradeReconcileView').hidden = true;
  if ($('gradeReconcileRefresh')) $('gradeReconcileRefresh').disabled = false;
  if ($('gradeReconcileClose')) $('gradeReconcileClose').disabled = false;
  return true;
}

function backFromGradeManualReview() {
  if (gradeManualBusy) return;
  gradeReconcileTicket++;
  resetGradeManualDraft();
  syncGradeManualControls();
  setGradeReconcileStatus('已返回网站记录名单；尚未提交任何分数。', '');
}

async function openGradeManualReviewForSite(index) {
  if (gradeManualBusy) return;
  const row = lastGradeReconcileModel && lastGradeReconcileModel.site[Number(index)];
  if (!row || !row.identity || row.action === 'none' || row.action === 'local') return;
  if (!window.api || typeof window.api.siteReviewEvidence !== 'function') { setGradeReconcileStatus('当前版本不支持查看原卷，请刷新软件后重试。', 'error'); return; }
  const ticket = gradeReconcileTicket;
  gradeManualBusy = true;
  syncGradeManualControls();
  setGradeReconcileStatus('正在定位考生 ' + row.identity.userCode + ' 并读取网站原卷（只读）…', '');
  let resp;
  try { resp = await window.api.siteReviewEvidence({ identity: row.identity }); }
  catch (e) { resp = { ok: false, error: (e && e.message) || String(e) }; }
  gradeManualBusy = false;
  if (ticket !== gradeReconcileTicket || !$('gradeReconcileView') || $('gradeReconcileView').hidden) return;
  if (!resp || !resp.ok || !resp.evidence || !resp.evidence.imageDataUrl) {
    syncGradeManualControls();
    setGradeReconcileStatus((resp && resp.error) || '未能读取到当前学生的原卷，请重试。', 'error');
    return;
  }
  const ev = resp.evidence;
  const existing = ev.existingReview || null;
  gradeManualDraft = { identity: row.identity, evidence: ev, existing };
  if ($('gradeReconcileColumns')) $('gradeReconcileColumns').hidden = true;
  if ($('gradeReconcileNote')) $('gradeReconcileNote').hidden = true;
  if ($('gradeReconcileRefresh')) $('gradeReconcileRefresh').hidden = true;
  if ($('gradeReconcileOpenSite')) $('gradeReconcileOpenSite').hidden = true;
  if ($('gradeReconcileTitle')) $('gradeReconcileTitle').textContent = '成绩核对 · 看原卷给分';
  if ($('gradeManualReview')) $('gradeManualReview').hidden = false;
  if ($('gradeManualStudent')) $('gradeManualStudent').textContent = '考生 ' + row.identity.userCode;
  if ($('gradeManualMeta')) $('gradeManualMeta').textContent = '阅卷记录第 ' + ev.rowNo + ' 行 · 已核对当前选中考生身份';
  if ($('gradeManualImage')) { $('gradeManualImage').src = ev.imageDataUrl; $('gradeManualImage').alt = '考生 ' + row.identity.userCode + ' 的网站原卷'; }
  if ($('gradeManualCurrentScore')) $('gradeManualCurrentScore').textContent = window.GradeReconcileView.scoreLabel(ev.currentScore) + ' / ' + ev.maxScore + ' 分';
  if ($('gradeManualMax')) $('gradeManualMax').textContent = '满分 ' + ev.maxScore + ' 分 · 步长 ' + ev.scoreStep + ' 分';
  const input = $('gradeManualScore');
  if (input) { input.max = String(ev.maxScore); input.step = String(ev.scoreStep); input.value = existing && existing.status === 'verified' ? String(existing.score) : (Number.isFinite(Number(ev.currentScore)) ? String(ev.currentScore) : ''); }
  const prior = $('gradeManualPrior');
  const result = $('gradeManualResult');
  if (result) { result.textContent = ''; result.className = 'reconcile-status'; }
  if (existing && existing.status === 'verified') {
    if (prior) { prior.hidden = false; prior.className = 'manual-prior'; prior.textContent = '此前已登记老师给分 ' + window.GradeReconcileView.scoreLabel(existing.score) + ' 分。如需更正，请修改分数后保存；保存会更新这条老师核对记录。'; }
    if ($('gradeManualHint')) $('gradeManualHint').textContent = '请再次对照网站原卷和考生，确认或更正分数。保存时会重新确认当前原卷与本次所见一致，写入后重新打开回读并全表核对。';
    if ($('gradeManualSave')) $('gradeManualSave').textContent = '保存老师给分更正';
  } else if (existing) {
    if (prior) { prior.hidden = false; prior.className = 'manual-prior locked'; prior.textContent = '上次提交后的结果尚未确认，自动流程已暂停，不会自行重试。网站当前显示 ' + window.GradeReconcileView.scoreLabel(ev.currentScore) + ' 分。请核对网站阅卷记录和原卷：若网站已是老师给分，可直接确认保存；若尚未生效或需要更正，可填写正确的老师给分后由你明确提交。'; }
    if ($('gradeManualHint')) $('gradeManualHint').textContent = '本次由老师明确确认恢复处理，不是自动重试。若输入的分数与网站当前分数相同，只登记老师核对结果，不重复提交；不同才会重新提交并回读全表核对。';
    if ($('gradeManualSave')) $('gradeManualSave').textContent = '核对后由老师确认保存';
  } else {
    if (prior) { prior.hidden = true; prior.textContent = ''; prior.className = 'manual-prior'; }
    if ($('gradeManualHint')) $('gradeManualHint').textContent = '请只按网站显示的这名考生的原卷给分，不要用本地 AI 分数代替老师判断。保存时会写入网站这名学生，并重新打开回读；无法确认只改了该学生就立即锁定。';
    if ($('gradeManualSave')) $('gradeManualSave').textContent = '确认按老师给分保存';
  }
  syncGradeManualControls();
  setGradeReconcileStatus('已定位考生 ' + row.identity.userCode + ' 的原卷。查看原卷不会改分；填写老师给分并确认后才会保存。', '');
  if (input && !input.disabled) setTimeout(() => { try { input.focus(); } catch (e) {} }, 50);
}

async function saveGradeManualReview() {
  if (gradeManualBusy || !gradeManualDraft) return;
  const input = $('gradeManualScore');
  const result = $('gradeManualResult');
  const fail = msg => { if (result) { result.textContent = msg; result.className = 'reconcile-status error'; } if (input && !input.disabled) { try { input.focus(); } catch (e) {} } };
  if (!input) return;
  const raw = String(input.value == null ? '' : input.value).trim();
  if (raw === '') { fail('请先填写老师给分。'); return; }
  const score = Number(raw);
  const ev = gradeManualDraft.evidence;
  const max = Number(ev.maxScore);
  const step = Number(ev.scoreStep) > 0 ? Number(ev.scoreStep) : 0.5;
  if (!Number.isFinite(score) || score < 0 || score > max + 1e-9) { fail('老师给分必须在 0–' + max + ' 分之间。'); return; }
  if (Math.abs(score / step - Math.round(score / step)) > 1e-8) { fail('老师给分必须是 ' + step + ' 分的整数倍。'); return; }
  if (!window.api || typeof window.api.siteReviewManualGrade !== 'function') { fail('当前版本不支持老师核对写入，请刷新软件后重试。'); return; }
  const draft = gradeManualDraft;
  gradeManualBusy = true;
  syncGradeManualControls();
  if (result) { result.textContent = '正在提交老师给分，并重新打开核验、全表对账…请稍候。'; result.className = 'reconcile-status'; }
  setGradeReconcileStatus('正在保存老师给分并回读核对，请勿关闭窗口…', '');
  let resp;
  try { resp = await window.api.siteReviewManualGrade({ identity: draft.identity, score, evidenceSha256: draft.evidence.sha256 }); }
  catch (e) { resp = { ok: false, error: (e && e.message) || String(e) }; }
  gradeManualBusy = false;
  if (!resp || !resp.ok) {
    if (currentSession && resp && Array.isArray(resp.manualReviews)) currentSession.siteManualReviews = resp.manualReviews;
    if (resp && resp.record) gradeManualDraft.existing = resp.record;
    syncGradeManualControls();
    const msg = (resp && resp.error) || (resp && resp.quarantined ? '提交结果尚未确认，已锁定，不会自动重试。' : '保存失败，请重试。');
    if (result) { result.textContent = msg; result.className = 'reconcile-status error'; }
    setGradeReconcileStatus(msg, 'error');
    // 列表与详情同步到主进程刚写入的状态；返回名单时不再把已暂停的记录当作未处理。
    if (resp && resp.record && $('gradeManualPrior')) {
      $('gradeManualPrior').className = 'manual-prior locked';
      $('gradeManualPrior').textContent = '主进程已暂停这条记录，自动流程不会自行重试。请核对网站实际分数与原卷后，再决定确认已有结果或更正后提交。';
    }
    return;
  }
  if (currentSession && Array.isArray(resp.manualReviews)) currentSession.siteManualReviews = resp.manualReviews;
  if (Number.isFinite(Number(resp.externalRead))) {
    if (typeof cfg === 'object' && cfg) cfg.siteExternalRead = Number(resp.externalRead);
    if (currentSession && currentSession.config) currentSession.config.siteExternalRead = Number(resp.externalRead);
  }
  const successText = resp.skipped
    ? '网站该生原本已是老师给分 ' + resp.verifiedScore + ' 分，未重复提交；已登记老师的核对结果。'
    : '已保存老师给分 ' + resp.verifiedScore + ' 分，重新打开回读和全表核对均通过。';
  gradeReconcileTicket++;
  resetGradeManualDraft();
  syncGradeManualControls();
  try { await refreshStats(true); } catch (e) {}
  await refreshGradeReconcile(successText, 'success');
  toast(successText, false, 6000);
}

function openAuditLevel() {
  renderAuditLevelPicker();
  if ($('auditLevelView')) $('auditLevelView').hidden = false;
}

function closeAuditLevel() {
  if ($('auditLevelView')) $('auditLevelView').hidden = true;
}

function renderWorkspace() {
  const hasQuestion = ((materials.original?.files || []).length > 0 || !!(materials.original?.text || '').trim()) || ((materials.answer?.files || []).length > 0);
  const hasRubric = (materials.rubric?.files || []).length > 0 || !!(materials.rubric?.text || '').trim();
  const hasFiles = hasQuestion && hasRubric;
  // 第3步「下一步」：两框没传齐就置灰禁用，传齐了才可点
  const filesNext = $('btnWsFilesNext');
  if (filesNext) filesNext.disabled = !hasFiles;
  const total = Number(($('wsTotal') && $('wsTotal').value) || cfg.totalPapers || 0);
  const assigned = (cfg.assignment || []).length;
  const subject = String((cfg.subject || ($('wsSubject') && $('wsSubject').value) || '')).trim() || '本次阅卷';
  const siteAuthed = wsLoggedIn || wsLoginReachedTaskList;

  if ($('wsBrandSub')) {
    $('wsBrandSub').textContent = `${subject} · ${total > 0 ? '共 ' + total + ' 份' : '份数待识别'} · ${siteAuthed ? '已连接阅卷网站' : '未连接阅卷网站'}`;
  }

  wsMarkStep($('wsCard1'), $('wsLoginState'), siteAuthed, wsLoggedIn ? '已登录' : (wsLoginReachedTaskList ? '已登录 · 待选卷' : '未登录'));
  wsMarkStep($('wsCard2'), $('wsInfoState'), wsInfoConfirmed, wsInfoConfirmed ? '已确认' : '待确认');
  const filesLabel = hasFiles ? '题目+评分标准已上传' : `题目${hasQuestion ? '✓' : '×'} 评分标准${hasRubric ? '✓' : '×'}`;
  wsMarkStep($('wsCard3'), $('wsFilesState'), hasFiles, filesLabel);

  if ($('wsInfoLine')) {
    $('wsInfoLine').textContent = `题目：${assigned ? assigned + ' 道（可直接修改）' : '未读取'}　·　总份数：${total || '待识别'}　·　AI：WorkBuddy 代理（免密钥）`;
  }
  renderWsAssignment();
  renderWsFiles();
  renderAuditLevel();
  const weekly = weeklyWorkspaceState();
  if ($('weeklyBox')) $('weeklyBox').open = weekly.on || !!($('weeklyBox').open);
  if ($('wsWeeklyAutoInfo')) {
    const rows = assignment.length;
    const hasMat = ['original', 'answer', 'rubric'].filter(k => {
      const m = materials && materials[k];
      return m && (String(m.text || '').trim() || (Array.isArray(m.files) && m.files.length));
    }).length;
    $('wsWeeklyAutoInfo').textContent = rows >= 2
      ? `将自动使用第二步的 ${rows} 道题、${total || '待识别'} 份，以及第三步已上传的 ${hasMat}/3 类材料`
      : '请先在第二步识别至少两道题；勾选后自动使用题目、份数和第三步材料';
  }
  if ($('wsWeeklyHint')) {
    if (weekly.on) $('wsWeeklyHint').textContent = weekly.ok ? `周测已启用（${weekly.norm.questions.length} 题，各题统一留尾 ${weekly.norm.keepTail} 份）` : weekly.error;
    else $('wsWeeklyHint').textContent = weeklyUiNotice || '';
  }
  const checks = weekly.on ? [
    [wsLoggedIn, '登录阅卷网站'],
    [wsInfoConfirmed, '确认信息（周测按各题份数独立收集）'],
    [weekly.ok, weekly.error || '周测各题材料与通用留尾配置'],
    [cfg.aiMode === 'wbproxy', 'WorkBuddy 代理模式']
  ] : [
    [wsLoggedIn, '登录阅卷网站'],
    [wsInfoConfirmed, '确认信息'],
    [hasFiles, '上传原题 / 答案 / 评分标准'],
    [cfg.aiMode === 'wbproxy', 'WorkBuddy 代理模式']
  ];
  const ready = checks.every(x => x[0]);
  if ($('wsReadyList')) {
    $('wsReadyList').innerHTML = checks.map(c => `<div class="${c[0] ? 'ok' : ''}">${c[1]}</div>`).join('');
  }
  wsMarkStep($('wsCard4'), $('wsReadyState'), ready, ready ? '可以开始' : '待完成前面步骤');
  if ($('btnWsStart')) $('btnWsStart').disabled = !ready;
  if ($('btnWsStart')) $('btnWsStart').textContent = weekly.on ? '开始周测过卷（各题统一留尾）' : '开始过卷';
  reportLiveProgress();
}

let _weeklySummarySeq = 0;
async function renderWeeklyParentSummary() {
  const box = $('weeklySummary');
  if (!box) return;
  // 以当前会话自己的 config 为准（continue/restore 后全局 cfg 可能还是旧值）；只对周测父任务生效。
  if (!currentSession || !weeklyParentNow() || !window.api.weeklyPlan) {
    weeklyParentPlan = null; _weeklyParentPlanFor = ''; _weeklySummaryPaintKey = '';
    box.hidden = true;
    return;
  }
  const seq = ++_weeklySummarySeq;
  const sid = currentSession.id;
  try {
    const res = await window.api.weeklyPlan({ parentId: sid });
    if (seq !== _weeklySummarySeq || !currentSession || currentSession.id !== sid) return;
    weeklyParentPlan = res; _weeklyParentPlanFor = sid;
    // 面板、KPI 卡片、进度条、待办提示都由 paintWeeklyParentChrome 按同一份计划绘制。
    updateStartButton();
  } catch (e) {
    if (seq === _weeklySummarySeq) {
      weeklyParentPlan = { ok: false, error: (e && e.message) || String(e) }; _weeklyParentPlanFor = sid;
      updateStartButton();
    }
  }
}

function renderWsFiles() {
  // 左右两框分别渲染：题目(original) / 评分标准(rubric)
  [['wsChipsQuestion', 'original'], ['wsChipsRubric', 'rubric']].forEach(([boxId, kind]) => {
    const box = $(boxId);
    if (!box) return;
    box.innerHTML = '';
    const m = materials[kind] || { text: '', files: [] };
    (m.files || []).forEach((f, i) => {
      const chip = document.createElement('div');
      chip.className = 'ws-chip';
      const name = document.createElement('span');
      name.textContent = f.name;
      const del = document.createElement('button');
      del.className = 'del';
      del.textContent = '移除';
      del.onclick = () => {
        m.files.splice(i, 1);
        // 同步从 all 移除同名文件
        const ai = (materials.all.files || []).findIndex(x => x.name === f.name);
        if (ai >= 0) materials.all.files.splice(ai, 1);
        persistWorkspaceMaterials(); renderWorkspace();
      };
      chip.appendChild(name); chip.appendChild(del);
      box.appendChild(chip);
    });
    if ((m.text || '').trim()) {
      const chip = document.createElement('div');
      chip.className = 'ws-chip';
      const name = document.createElement('span');
      name.textContent = '粘贴文字：' + m.text.trim().slice(0, 30) + (m.text.trim().length > 30 ? '…' : '');
      chip.appendChild(name);
      box.appendChild(chip);
    }
    if (!(m.files || []).length && !(m.text || '').trim()) {
      box.innerHTML = '<div class="ws-assign-empty">还没上传</div>';
    }
  });
}

function guessKind(name) {
  const s = String(name || '');
  if (/评分|标准|细则|rubric|答案|answer|参考/i.test(s)) return '标准/答案';
  if (/原题|试题|试卷|question|题目/i.test(s)) return '原题';
  return '材料';
}

function persistWorkspaceMaterials() {
  cfg = collectConfig();
  window.api.writeConfig(cfg);
}

async function addWorkspacePaths(paths, kind) {
  const clean = (paths || []).filter(Boolean);
  if (!clean.length) return;
  const r = await window.api.parseFiles(clean);
  if (!r.ok || !r.files || !r.files.length) { toast('文件读取失败', true); return; }
  // 左右两框各自归类：题目→original，评分标准→rubric；兼容 all
  const k = (kind === 'original' || kind === 'rubric') ? kind : 'original';
  if (!materials[k]) materials[k] = { text: '', files: [] };
  materials[k].files.push(...r.files);
  materials.all.files.push(...r.files);
  persistWorkspaceMaterials();
  renderWorkspace();
  toast(`已加入 ${r.files.length} 个文件到${k === 'rubric' ? '评分标准' : '题目'}`);
  scheduleWsNext();
}

async function onWorkspaceDrop(e) {
  e.preventDefault();
  const box = e.currentTarget;
  if (box) box.classList.remove('over');
  const kind = box && box.dataset ? box.dataset.kind : 'original';
  const files = Array.from((e.dataTransfer && e.dataTransfer.files) || []);
  const paths = files.map(f => window.api.getFilePath(f)).filter(Boolean);
  if (paths.length) await addWorkspacePaths(paths, kind);
  else toast('请从文件资源管理器拖入文件', true);
}

function onWorkspacePaste(e) {
  const files = Array.from((e.clipboardData && e.clipboardData.files) || []);
  const paths = files.map(f => window.api.getFilePath(f)).filter(Boolean);
  if (paths.length) {
    e.preventDefault();
    addWorkspacePaths(paths);
    return;
  }
  const text = (e.clipboardData && e.clipboardData.getData('text')) || '';
  if (text.trim()) {
    e.preventDefault();
    materials.all.text = (materials.all.text ? materials.all.text + '\n\n' : '') + text.trim();
    // 粘贴文字归到题目（original），让题目框有内容
    if (!materials.original) materials.original = { text: '', files: [] };
    materials.original.text = (materials.original.text ? materials.original.text + '\n\n' : '') + text.trim();
    if ($('wsPasteBox')) $('wsPasteBox').textContent = '';
    persistWorkspaceMaterials();
    renderWorkspace();
    toast('文字已加入题目材料');
    scheduleWsNext();
  }
}

async function confirmWorkspaceInfo() {
  cfg.subject = ($('wsSubject') && $('wsSubject').value.trim()) || '';
  cfg.teacher = ($('wsTeacher') && $('wsTeacher').value.trim()) || '';
  cfg.siteUrl = ($('wsSiteUrl') && $('wsSiteUrl').value.trim()) || '';
  cfg.totalPapers = Math.max(0, Math.floor(num(($('wsTotal') && $('wsTotal').value) || 0, 0)));
  if (!cfg.subject) { toast('请填写科目', true); return; }
  if (!cfg.siteUrl) { toast('请填写阅卷网址', true); return; }
  assignment = collectWsAssignment();
  if (!assignment.length) { toast('请先读取或添加网站分配的题目', true); return; }
  // 题号必填；给分点说明可空（上传评分标准后再填，或让 AI 按标准自由评分）
  if (assignment.some(a => !a.no)) { toast('题号有空项，请补全', true); return; }
  // 满分不再单独填，直接用题目表格里的满分（避免两处分数打架）
  const withScore = assignment.find(a => a.fullScore != null);
  if (withScore) cfg.maxScore = Math.max(1, Number(withScore.fullScore) || cfg.maxScore);
  // 同步到原有题目确认表，后续批改与导出都使用同一份数据
  const confirmed = JSON.parse(JSON.stringify(assignment));
  renderAssignment();
  if ($('assignmentConfirm')) $('assignmentConfirm').checked = true;
  cfg = collectConfig();
  cfg.assignment = confirmed;
  if (withScore) cfg.maxScore = Math.max(1, Number(withScore.fullScore) || cfg.maxScore);
  // F255d：新任务走完向导、信息确认时，最后再钉一次 siteReadCount=0——
  // 之前向导第2步读题目/全局 cfg 可能把网站的旧已阅量（826）带进来，这里彻底清掉。
  if (newTaskWizard) cfg.siteReadCount = 0;
  // 留尾只按这一轮实际收到的卷计算；不拿可能属于上一题的 task-info 旧已阅量当基线，
  // 否则会误扣外部卷、提前进入尾卷且整题卡死。
  cfg.siteExternalRead = 0;
  // 钉死份数只是测试版跑 50 份小批量的手段；老师版不钉，份数跟网站走。
  // 不加这个标记，测试版接管时（会话里还没有记录）会被网站整站量覆盖：实测 5 份被写成 1085，
  // 主循环按 1085 - keepTail 一路过卷，58 秒就多交了 4 份 0 分出去。
  cfg.totalPinned = appIsTest ? true : false;
  assignment = confirmed;
  await window.api.writeConfig(cfg);
  fillConfigForm();
  wsInfoConfirmed = true;
  newTaskWizard = false;   // F255d：向导走完（信息已确认），现在才允许采纳网站已阅量
  allowNextSiteRead = true;  // F262：新任务第一次网站读数强制接受（换题后数字变小正常）
  renderWorkspace();
  showWorkspaceStep(3);
  toast('信息已确认');
  // F305：第二步「信息无误」后前端 currentView 还是新建空会话的旧值(总份数0/题目空)，
  // 但 writeConfig 已把 895/题目/selectedTaskNo 写进磁盘会话——刷新一次让它显示真实任务信息。
  // 只读、不改数据、不动 siteReadCount=0 的口径（新任务已阅量从0开始）。
  try { await refreshSession(); } catch (e) {}
  // F316：确认后不要在顶层窗口直接 location.href='/mark/'（Wujie 直跳会白屏）。
  // 重开网站入口页即可退出当前答题卡；真正开始过卷时，ensureSiteOpen/siteClickTaskForCurrent
  // 会按 cfg.selectedTaskNo 重新进入同一道题。
  try {
    const releaseUrl = (cfg.siteUrl || '').trim();
    if (releaseUrl) { await window.api.openGradingSite(releaseUrl); await sleep(1800); }
  } catch (e) {}
}

function wsSiteInputValue() {
  return String((($('wsSiteUrl') || {}).value) || '').trim();
}

function wsSetCredHint(text) {
  if ($('wsCredState')) $('wsCredState').textContent = text;
}

// 下拉里账号后面的老师姓名来自登录成功后网站的真实显示；没记录过的旧账号只显示账号，不猜。
function wsAccountLabel(account, teacherName) {
  const a = String(account || '').trim();
  const t = String(teacherName || '').replace(/[\r\n\t]/g, ' ').trim();
  return t ? `${a} · ${t}` : a;
}

function wsRenderAccountOptions(rows) {
  const teachers = new Map();
  const accounts = [];
  (Array.isArray(rows) ? rows : []).forEach(r => {
    const account = String((r && r.account) || (typeof r === 'string' ? r : '')).trim();
    if (!account) return;
    if (!accounts.includes(account)) accounts.push(account);
    const t = String((r && r.teacherName) || '').trim();
    if (t) teachers.set(account, t);
  });
  wsAccountRows = accounts;
  wsAccountTeachers = teachers;
  const list = $('wsAccountHistory');
  if (!list) return;
  list.innerHTML = '';
  wsAccountRows.forEach(account => {
    const opt = document.createElement('option');
    opt.value = account;
    const t = teachers.get(account) || '';
    if (t) opt.label = wsAccountLabel(account, t);
    list.appendChild(opt);
  });
}

async function wsRememberTeacherFromSite(r) {
  const name = String((r && r.teacherText) || '').replace(/[\r\n\t]/g, ' ').trim();
  if (!name || !window.api.rememberCredentialTeacher) return null;
  const u = wsSiteInputValue() || String((cfg && cfg.siteUrl) || '').trim();
  if (!u) return null;
  let saved = null;
  try { saved = await window.api.rememberCredentialTeacher(u, name); } catch (e) {}
  if (saved && saved.ok && saved.changed) {
    // 只刷新下拉的姓名和提示，不碰老师正在输入/已选的账号和密码框。
    await wsRefreshCredentialAccounts(u, { fillAccount: false, hint: true });
  }
  return saved;
}

// 登录成功后才让主进程提交老师亲手输入的账号密码；没抓到（例如用软件自动填入）就静默不提示。
async function wsConfirmCapturedCredential() {
  if (!window.api.confirmCapturedCredential) return null;
  let saved = null;
  try { saved = await window.api.confirmCapturedCredential(); } catch (e) {}
  if (saved && saved.ok && saved.saved) {
    toast('登录成功，已记住本次输入的账号密码，下次自动填入');
  }
  return saved;
}

async function wsLoadCredentialAccounts(site) {
  const u = String(site || '').trim();
  const seq = ++wsAccountLookup;
  if (!u) { wsRenderAccountOptions([]); return []; }
  let rows = [];
  try {
    const r = await window.api.loadCredentialAccounts(u);
    if (r && r.ok && Array.isArray(r.accounts)) rows = r.accounts;
  } catch (e) {}
  if (seq !== wsAccountLookup || wsSiteInputValue() !== u) return [];
  wsRenderAccountOptions(rows);
  return wsAccountRows.slice();
}

// 只读取账号名和“有没有可解密密码”，主进程不会把密码交给界面回显。
async function wsRefreshCredentialAccounts(site, opts = {}) {
  const u = String(site || '').trim();
  const rows = await wsLoadCredentialAccounts(u);
  if (!u || wsSiteInputValue() !== u) return { ok: false, stale: true };
  const seq = wsAccountLookup;
  let cred = null;
  try { cred = await window.api.loadCredential(u); } catch (e) {}
  if (seq !== wsAccountLookup || wsSiteInputValue() !== u) return { ok: false, stale: true };
  if (cred && cred.ok) {
    if (opts.fillAccount !== false && $('wsAccount')) {
      const el = $('wsAccount');
      const acct = cred.account || '';
      // 用户已经点进账号框（框内当前为空）时不要把账号名塞回去，否则 datalist 又只剩一条；
      // 先记下来，等选完或移开焦点仍为空时再恢复显示。
      if (document.activeElement === el && !String(el.value || '').trim() && acct) el.dataset.historyValue = acct;
      else el.value = acct;
    }
    if (opts.hint !== false) wsSetCredHint(`已选择本机保存的账号：${wsAccountLabel(cred.account || '（未记录账号名）', cred.teacherName)}。密码不会在界面回显；换账号可从历史中选择，或输入新账号和密码`);
    return { ok: true, cred, accounts: rows };
  }
  if (opts.fillAccount !== false && $('wsAccount')) {
    $('wsAccount').value = '';
    delete $('wsAccount').dataset.historyValue;
  }
  if (opts.hint !== false) wsSetCredHint(rows.length
    ? '该网址有历史账号：请在下拉中选择。首次使用新账号或修改密码时，请填写密码'
    : '密码只保存在本机且不会回显。手动登录成功后才会记住；之后选中历史账号即可使用');
  return { ok: false, cred, accounts: rows };
}

async function wsOnSiteUrlChanged() {
  wsAccountLookup++;
  if ($('wsAccount')) {
    $('wsAccount').value = '';
    delete $('wsAccount').dataset.historyValue;
  }
  if ($('wsPassword')) $('wsPassword').value = '';
  const u = wsSiteInputValue();
  if (!u) { wsRenderAccountOptions([]); wsSetCredHint('输入阅卷网址后，可选择该网址保存过的历史账号'); return; }
  await wsRefreshCredentialAccounts(u);
}

// 输入/选中了一个历史账号：只切换主进程的当前凭据，密码框始终保持为空。
async function wsUseHistoryAccount() {
  const u = wsSiteInputValue();
  const acct = String((($('wsAccount') || {}).value) || '').trim();
  if (!u || !acct) return { ok: false };
  const rows = await wsLoadCredentialAccounts(u);
  if ((!$('wsAccount') || $('wsAccount').value.trim() !== acct || wsSiteInputValue() !== u)) return { ok: false };
  if (!rows.some(r => String((r && r.account) || r) === acct)) return { ok: false, notHistory: true };
  let r = null;
  try { r = await window.api.selectCredential(u, acct); } catch (e) {}
  if (!$('wsAccount') || $('wsAccount').value.trim() !== acct || wsSiteInputValue() !== u) return { ok: false, stale: true };
  if (r && r.ok) {
    if ($('wsPassword')) $('wsPassword').value = '';
    wsSetCredHint(`已选择历史账号：${wsAccountLabel(acct, r.teacherName || wsAccountTeachers.get(acct))}。将使用本机保存的密码，不在界面回显；如需改密码可直接输入新密码`);
    return { ok: true };
  }
  return { ok: false, error: (r && r.error) || '读取本机保存的账号失败' };
}

async function workspaceOpenSite(mode = 'continue') {
  if (wsOpenInFlight) { toast('正在打开阅卷网站，请稍候', true); return; }
  wsOpenInFlight = true;
  try { return await workspaceOpenSiteCore(mode); }
  finally { wsOpenInFlight = false; }
}

async function workspaceOpenSiteCore(mode = 'continue') {
  const newTask = mode === 'new';
  const openAttempt = ++wsOpenAttempt;
  // 新一轮主动连接/改卷：允许按登录、验证、任务列表等阶段在内嵌页面提示老师。
  siteEmbedDismissed = false;
  wsLoginWatcher++; // 立即停旧登录轮询与填表/保存密码循环，避免它们在换账号期间回写。
  wsAuthEpoch = null;
  wsLoginReachedTaskList = false;
  const startWord = currentSiteAdapter() ? '阅卷' : '开始改卷';
  siteHardSilent = !newTask;
  siteAutoTakeoverDone = false;
  siteConfirmCanceled = false;
  cfg.siteUrl = ($('wsSiteUrl') && $('wsSiteUrl').value.trim()) || cfg.siteUrl;
  // 登录阶段始终静默；到任务列表后，新建任务才显示窗口给老师点「开始改卷」
  try { if (window.api.siteSetSilent) await window.api.siteSetSilent(true); } catch (e) {}
  if (!cfg.siteUrl) { toast('请先填写阅卷网址', true); return; }
  // 老师这次输入的网址/账号/密码：先按当前网址记住，自动登录直接用这三个值。
  // 只在老师确实填了账号和密码时保存；没填就用上次记住的（输入过一次就不用再输）。
  const typedAccount = ($('wsAccount') && $('wsAccount').value.trim()) || '';
  const typedPassword = ($('wsPassword') && $('wsPassword').value) || '';
  if (typedPassword && !typedAccount) {
    toast('请输入账号，或从历史账号中选择；只填密码无法保存', true);
    return;
  }
  if (typedAccount && typedPassword) {
    try {
      const saved = await window.api.saveCredential(typedAccount, typedPassword, cfg.siteUrl);
      if (!saved || !saved.ok) {
        toast((saved && saved.error) || '账号密码保存失败，不能自动登录', true);
        return;
      }
    } catch (e) { toast('账号密码保存失败：' + (e && e.message), true); return; }
    if (openAttempt !== wsOpenAttempt) return;
    if ($('wsPassword')) $('wsPassword').value = '';
    await wsLoadCredentialAccounts(cfg.siteUrl);
    if (openAttempt !== wsOpenAttempt) return;
  } else if (typedAccount) {
    // 可能刚在下拉中选了历史账号（change 尚在处理），这里再确认一次主进程的当前选择。
    let selected = null;
    try { selected = await window.api.selectCredential(cfg.siteUrl, typedAccount); } catch (e) {}
    if (openAttempt !== wsOpenAttempt) return;
    if (!selected || !selected.ok) {
      toast((selected && selected.error) || '未找到这个历史账号的本机密码，请重新输入密码', true);
      return;
    }
  }
  // 重新连接=新一轮接管：重置标志；siteRecovering 期间不弹原生确认框
  wsLoggedIn = false;
  wsInfoConfirmed = false;
  wsLoginWatcher++;
  siteRecovering = true;
  siteAutoConnect = !newTask;
  siteAwaitTeacherStart = newTask;
  // 登录只负责进入任务列表待命；不自动开始过卷/批改，必须由老师点主按钮。
  siteAutoStart = false;
  await window.api.writeConfig(cfg);
  if (openAttempt !== wsOpenAttempt) return;
  let r = null;
  try {
    r = newTask
      ? await window.api.openGradingSite(cfg.siteUrl, { freshLogin: true, reason: 'workspace-new' })
      : await window.api.openGradingSite(cfg.siteUrl);
  } catch (e) { r = { ok: false, error: (e && e.message) || String(e) }; }
  if (openAttempt !== wsOpenAttempt) return;
  if (!r.ok) {
    siteRecovering = false; siteAutoConnect = false; siteAwaitTeacherStart = false; siteAutoStart = false; siteHardSilent = false; siteAutoTakeoverDone = false;
    toast('连接失败：' + r.error, true); return;
  }
  wsAuthEpoch = r.epoch != null ? r.epoch : null;
  try {
    await window.api.rememberSite(cfg.siteUrl, cfg.subject);
    await loadSiteHistory();
  } catch (e) {}
  if (openAttempt !== wsOpenAttempt) return;
  try { await window.api.siteHideWindow(); } catch (e) {}
  if ($('wsLoginHint')) $('wsLoginHint').textContent = newTask
    ? `正在后台登录到任务列表；需要操作时会在软件内显示阅卷网站，完成后请你点「${startWord}」`
    : '正在后台自动登录并读取，不用操作网站';
  toast(newTask ? '正在后台登录到阅卷网站任务列表，需要你操作时会在软件内显示网站' : '正在后台连接并接管阅卷网站，需要时会在软件内显示网站');
  const hasCred = await window.api.loadCredential(cfg.siteUrl);
  if (openAttempt !== wsOpenAttempt) return;
  if (!hasCred.ok) {
    siteRecovering = false; siteAutoConnect = false; siteAwaitTeacherStart = false; siteAutoStart = false; siteHardSilent = false; siteAutoTakeoverDone = false;
    // 存坏了（比如被网站登录脚本写成 "false"）要明说是密码无效，别说成"没保存过"
    const bad = hasCred.error && /密码无效|密码为空|占位值|加密串/.test(hasCred.error);
    // 不只是新建：继续任务时如果安装版拿不到本机凭据，也必须把登录页交给老师，
    // 不能只在后台空等。上进还要求人工安全验证，弹出内嵌页后由老师完成登录即可。
    try {
      await siteEmbedShowInFlow({
        reason: 'login',
        title: bad ? '请重新登录阅卷网站' : '请登录阅卷网站',
        subtitle: bad ? '本机保存的登录信息已不可用。请在这个页面重新输入账号和密码，并完成登录。' : newTask ? '请在这个页面输入账号和密码完成登录；登录后软件会自动进入阅卷任务列表。' : '未找到可自动使用的本机凭据。请在这个页面登录；进入任务列表后先回到工作台待命，点主按钮才开始过卷。',
        badge: '等待登录'
      });
    } catch (e) {}
    if (openAttempt !== wsOpenAttempt) return;
    toast(bad ? (hasCred.error + '，请重新输入密码') : newTask ? '请在内嵌页面完成登录（也可点右下角「查看网站」）' : '未找到可自动使用的本机凭据，请在内嵌页面登录后继续', true);
    if ($('wsLoginHint')) $('wsLoginHint').textContent = bad ? '本机保存的密码无效，请重新输入密码' : newTask ? '请在上方内嵌页面输入账号和密码；收起页面不影响登录，可随时再查看' : '自动登录未完成，请在内嵌页面手动登录一次';
    if (!newTask) wsSetCredHint('未找到可用的本机凭据，请在第 1 步保存账号和密码后重试');
    watchSiteLogin();
    return;
  }
  // 智学网等带老师验证的站点：只帮老师填好账号密码并显示窗口，滑块/验证码由老师完成；
  // 后续由 watchSiteLogin 发现任务列表/答题卡页后继续，不再用旧站自动登录循环硬闯。
  const loginAdapter = currentSiteAdapter();
  if (loginAdapter) {
    (async () => {
      // 上进等可自动化站点：提交登录只发一次。成功后继续每秒调用自动填表，
      // 会在界面已经跳到任务列表/阅卷页时再次命中旧首页入口，造成登录后被踢回首页。
      // 智学仍有滑块验证，沿用上面的 advisor 分支，不在这里自动提交。
      let submitted = false;
      let submittedAt = 0;
      for (let i = 0; i < 15; i++) {
        await new Promise(r => setTimeout(r, 1000));
        if (openAttempt !== wsOpenAttempt) return;
        try {
          let a = null;
          if (!submitted) {
            a = await window.api.siteAutofillLogin();
            if (openAttempt !== wsOpenAttempt) return;
            if (a && a.ok && a.phase === 'teacher-verify') {
              try {
                await siteEmbedShowInFlow({
                  reason: 'verify',
                  title: '请完成验证后点击「阅卷」',
                  subtitle: '账号和密码已自动填好。请在这个页面完成滑块或验证码验证，进入任务列表后点击「阅卷」。',
                  badge: '等待完成验证'
                });
              } catch (e) {}
              if (openAttempt !== wsOpenAttempt) return;
              if ($('wsLoginHint')) $('wsLoginHint').textContent = '已填好账号密码，请在阅卷网站（内嵌页面或右下角查看）完成验证后继续';
              toast('请在阅卷网站页面完成验证码');
              return;
            }
            if (a && a.ok && (a.submitted || a.phase === 'filled')) {
              submitted = true;
              submittedAt = Date.now();
              toast(newTask ? '登录信息已提交，正在等待任务列表就绪' : '登录信息已提交，正在后台接管任务');
            }
          }
          const st = await siteStatusLite();
          if (openAttempt !== wsOpenAttempt) return;
          if (st && st.ok && (st.taskList || st.ready)) {
            // 只有登录成功后连续两次读到同一个已登录页，才认作真正就绪。
            // 首次提交后的第一帧可能还是旧首页/跳转中的中间页，不再对它补填或点击。
            await new Promise(r => setTimeout(r, 350));
            if (openAttempt !== wsOpenAttempt) return;
            const confirmed = await siteStatusLite();
            if (openAttempt !== wsOpenAttempt) return;
            if (confirmed && confirmed.ok && (confirmed.taskList || confirmed.ready)) {
              if (submitted) toast(newTask ? '已自动登录并进入任务列表，等你点「开始过卷」' : '已自动登录并恢复任务');
              return;
            }
          }
          if (submitted && Date.now() - submittedAt >= 8000 && i >= 8) {
            toast('登录信息已提交，但还未进入任务列表；请点「查看网站」确认登录状态', true, 12000);
          }
        } catch (e) {}
      }
      if (openAttempt === wsOpenAttempt && submitted && !wsLoggedIn) {
        try {
          await siteEmbedShowInFlow({
            reason: 'verify', title: '请检查阅卷网站登录状态',
            subtitle: '登录信息已提交，但没有识别到任务列表。请在页面确认是否还需要验证或重新登录；登录完成后软件会自动继续。',
            badge: '等待登录确认'
          });
        } catch (e) {}
      }
    })();
    watchSiteLogin();
    return;
  }
  (async () => {
    for (let i = 0; i < 15; i++) {
      await new Promise(r => setTimeout(r, 1000));
      if (openAttempt !== wsOpenAttempt) return;
      try {
        const a = await window.api.siteAutofillLogin();
        if (openAttempt !== wsOpenAttempt) return;
        if (a && a.ok) {
          if (a.submitted || a.phase === 'filled') {
            toast(newTask ? '已自动登录，正在进入任务列表' : '已自动登录，正在后台接管任务');
            await new Promise(r => setTimeout(r, 1200));
            if (openAttempt !== wsOpenAttempt) return;
            // F316：登录成功后绝不能再顶层 `location.href=origin+'/mark/'`。
            // 智学网是 SPA + Wujie，顶层硬跳会拿到空白容器，接着被误判成“仍在登录页”。
            // 让网站自己完成跳转；继续任务时才通过适配器点题目进入。
            if (!newTask) { try { await siteClickTaskForCurrent(); } catch (e) {} }
            await dismissSiteTips();
            return;
          }
          // entry-clicked / navigating：刚点开网上阅卷入口，等页面跳到登录页后再填
          if (a.phase === 'entry-clicked' || a.phase === 'navigating') continue;
        }
      } catch (e) {}
    }
    // 兜底：继续任务才自动点任务；新建任务必须等老师自己点「开始改卷」
    if (openAttempt === wsOpenAttempt && !newTask) { try { await siteClickTaskForCurrent(); } catch (e) {} }
  })();
  watchSiteLogin();
}

let wsLoginWatcher = 0;

async function finishWorkspaceLogin(r, auto) {
  // F301：记录调用栈——F300 挡了 onSiteReady 仍"跳"，说明还有别的路径调 finishWorkspaceLogin。
  // new Error().stack 直接给出调用者（watchSiteLogin / onSiteReady / workspaceCheckLogin / 启动恢复），
  // 一次复现就能定位真凶，不再猜。
  try { window.api.tailDiagWrite('F301-finish-stack', { auto, wsLoggedIn, siteAwaitTeacherStart, newTaskWizard, siteAutoTakeoverDone, siteRecovering, ready: !!(r && r.ready), stack: String(new Error().stack || '').split('\n').slice(1, 7).join(' | ') }); } catch (e) {}
  const loginAttempt = wsOpenAttempt;
  if (wsLoggedIn) return;
  wsLoggedIn = true;
  wsLoginWatcher++;
  // 记住「已经成功登录过」：以后恢复窗口走静默，不再弹首页/登录页
  try {
    if (window.api.siteRememberLogged) {
      const remembered = await window.api.siteRememberLogged(wsAuthEpoch);
      if (remembered && remembered.ok === false && (remembered.stale || remembered.resetting)) return;
    }
  } catch (e) {}
  if (loginAttempt !== wsOpenAttempt) return;
  // 前端 watchSiteLogin 没跑时，从主进程存的任务页信息文件补 hint
  try {
    const ti = await window.api.readTaskInfo();
    if (ti && ti.ok) {
      if (!siteTotalHint && Number(ti.totalPapers) > 0) siteTotalHint = Number(ti.totalPapers);
      if (ti.readCount != null && Number.isFinite(Number(ti.readCount)) && Number(ti.readCount) >= 0) siteReadCountHint = Number(ti.readCount);
      if (!siteSubjectHint && ti.subjectText) siteSubjectHint = String(ti.subjectText);
      if (!siteTeacherHint && ti.teacherText) siteTeacherHint = String(ti.teacherText);
    }
  } catch (e) {}
  if (loginAttempt !== wsOpenAttempt) return;
  // 科目兜底（老师反馈假站科目没识别）：接管时主动读一次网站状态拿科目。
  // 不能只靠 watchSiteLogin 的时序——老师点「开始改卷」快时，那条还没轮到读就被接管了。
  // siteReadStatus 在任务页走「已阅量 <科目>」、在阅卷页走标题兜底，两条都能给出科目。
  try {
    if (!siteSubjectHint) {
      const sr = await window.api.siteReadStatus();
      if (loginAttempt !== wsOpenAttempt) return;
      if (sr && sr.ok && sr.subjectText) siteSubjectHint = String(sr.subjectText);
    }
  } catch (e) {}
  // 份数是**老师这一轮的决定**，不是网站的事实。
  // 网站任务页给的是整站计划量（实测 1085），老师这一轮可能只要 30 份。
  // 一旦这一轮已经开批（会话里已经有记录），就绝不能用网站值覆盖 ——
  // 否则受控窗口每重载一次（回评后 restoreMarkingView 就会 reload）、每自动接管一次，
  // 份数就被改回 1085，软件会一路把整站的卷全过一遍。
  // roundStarted 还要认 totalPinned：向导第 2 步老师点过「信息无误」，
  // 这时会话里通常还是 0 条记录，只按记录数判会把刚定的份数立刻冲掉（v208 前的坑）。
  const roundStarted = !!(currentSession && (Number(cfg.totalPapers) > 0)
    && ((currentSession.records || []).length > 0 || cfg.totalPinned === true));
  if (roundStarted) siteTotalHint = Number(cfg.totalPapers);
  const useTotal = roundStarted ? Number(cfg.totalPapers) : (siteTotalHint || (r && r.totalPapers));
  const useSubject = siteSubjectHint || (r && r.subjectText);
  const useTeacher = siteTeacherHint || (r && r.teacherText);
  // 已阅量同样以网站为准；0 也是有效值，不能当成「未读到」
  const useRead = siteReadCountHint >= 0
    ? siteReadCountHint
    : (r && r.readCount != null && Number.isFinite(Number(r.readCount)) ? Number(r.readCount) : 0);
  // 网站任务页读到的信息是权威：接管时无条件覆盖旧值（老师还没在第 2 步核对过）
  if (useSubject) {
    cfg.subject = String(useSubject);
    if ($('wsSubject')) $('wsSubject').value = cfg.subject;
  }
  if (useTeacher && !cfg.teacher) {
    cfg.teacher = String(useTeacher);
    if ($('wsTeacher')) $('wsTeacher').value = cfg.teacher;
  }
  // F170（2026-12-08 23:06，老师「总份数被自动覆盖了」）：老师已在第2步确认并 pin 份数后，
  // 网站自动恢复/再次接管会走这里，原来无条件用 useTotal（旧 siteTotalHint=计划量487）
  // 覆盖老师手动改的 461。已确认/已 pin 就把份数当老师的决定，绝不再覆盖。
  const totalLocked = wsInfoConfirmed || cfg.totalPinned === true;
  if (useTotal && !totalLocked) {
    cfg.totalPapers = Number(useTotal);
    if ($('wsTotal')) $('wsTotal').value = cfg.totalPapers;
    if ($('totalPapers')) $('totalPapers').value = cfg.totalPapers;
  }
  cfg.siteReadCount = Math.max(0, Math.floor(Number(useRead) || 0));
  await window.api.writeConfig(cfg);
  if (loginAttempt !== wsOpenAttempt) return;
  // 先只读当前页（不重新打开网站），拿到题目和份数后请老师确认
  await workspaceReread();
  if (loginAttempt !== wsOpenAttempt) return;
  const adapterReadTotal = !!currentSiteAdapter();
  // workspaceReread 内部 readSiteAssignment 可能从阅卷页读回计划量覆盖掉分发量，这里再钉一次
  // 智学网单题以阅卷页读到的当前题量（89）为准，不能让列表合计（445）把它盖回去。
  if (useTotal && !totalLocked && !adapterReadTotal) {
    cfg.totalPapers = Number(useTotal);
    if ($('wsTotal')) $('wsTotal').value = cfg.totalPapers;
    if ($('totalPapers')) $('totalPapers').value = cfg.totalPapers;
  }
  cfg.siteReadCount = Math.max(0, Math.floor(Number(useRead) || 0));
  await window.api.writeConfig(cfg);
  if (loginAttempt !== wsOpenAttempt) return;
  wsLoginReachedTaskList = true;
  renderWorkspace();
  // 继续任务 / 工作台连接：接管后直接回工作台并启动 WorkBuddy 评分循环
  if (siteAutoConnect) {
    // 先钉住「本轮已接管」，onSiteReady 后到也不能再次进入 finishWorkspaceLogin。
    siteAutoTakeoverDone = true;
    const autoStart = siteAutoStart;
    siteAutoConnect = false;
    siteAutoStart = false;
    siteAwaitTeacherStart = false;
    siteRecovering = false;
    wsLoggedIn = true;
    wsInfoConfirmed = true;
    showWorkspaceStep(2);
    if (autoStart) {
      if (siteHardSilent) {
        try { await window.api.siteSetSilent(true); } catch (e) {}
        try { await window.api.siteHideWindow(); } catch (e) {}
      }
      switchView('dashboard');
      // 自动开始批改前必须先看还有没有待办：待判（AI 判不了的）、待复核、待同步、闸门没核完，
      // 任一条没清都不能往下批新卷。以前这里直接 startGrading()，老师点「继续上次」就
      // 被直接甩进批改页，待判的卷连入口都找不到了（2026-11-29 01:44 老师报的「点判断就跳转」）。
      await refreshSession();
      const v0 = currentView || {};
      const gateLeft = v0.gate ? ((v0.gate.unresolved || []).length) : 0;
      const judgeLeft = Number(v0.pendingJudgement || 0);
      const recheckLeft = Number(v0.recheckTodo || 0);
      const syncLeft = Number(v0.syncPending || 0);
      if (gateLeft || judgeLeft || recheckLeft || syncLeft) {
        const bits = [];
        if (gateLeft) bits.push(`抽检 ${gateLeft} 份`);
        if (judgeLeft) bits.push(`判 ${judgeLeft} 份 AI 判不了的`);
        if (recheckLeft) bits.push(`复核 ${recheckLeft} 份同类卷`);
        if (syncLeft) bits.push(`同步 ${syncLeft} 份改分`);
        updateStartButton();
        toast(`阅卷网站已接管，但还有${bits.join('、')}没处理完，先处理这些，不会自动往下批新卷`, true);
        return;
      }
      // 接管网站不等于有人评分。没打开 WorkBuddy 评分会话就只进工作台，
      // 绝不自动 startGrading()：以前这样会过卷、写 0 分占位，但没人能把真分写回来。
      const autoAgent = await gradeAgentStatus(cfg.aiMode);
      if (!autoAgent.ready) {
        updateStartButton();
        toast('阅卷网站已自动接管，但 WorkBuddy 评分会话还没打开；已进入工作台，不会自动批改。打开会话后再点主按钮继续', true);
        return;
      }
      toast('阅卷网站已自动接管，WorkBuddy 评分会话已就绪，开始批改');
      await startGrading();
    } else {
      // 登录只到任务列表待命，工作台不自动进阅卷页、不自动过卷。
      try { switchView('dashboard'); } catch (e) {}
      try { await refreshSession(); } catch (e) {}
      updateStartButton();
      toast('阅卷网站已登录并到达任务列表，工作台待命；点主按钮才开始过卷或批改');
    }
    return;
  }
  // 新建任务：老师点过网站「开始改卷」后到这里，必须先弹确认框让老师核对科目/份数/题目/满分。
  // 只拦新建任务（siteAwaitTeacherStart）；窗口自动恢复/继续任务仍走原来的静默路径。
  if (siteRecovering && siteAwaitTeacherStart) {
    // 老师能在网站点「开始改卷」说明网站窗口已经显示；这里再确保不是静默态，
    // 否则主进程 confirm-grading-info 会按静默规则直接放行，确认框就白设了。
    try { if (window.api.siteSetSilent) await window.api.siteSetSilent(false); } catch (e) {}
    // F292（老师真站截图「题目：未识别到」）：真站任务列表多道题（24(3-4)/25(1-2)/25(3)），
    // 老师点某题的「开始阅卷」= 已经选题，但新建任务时 assignment 被清空、确认框读内存 assignment
    // → 题目空。老师点完开始阅卷页面已在答题卡页，这里读当前页真实题号（site-read-assignment
    // 读 #answerPanel .panel-heading span），用老师点的那道题填确认框并同步 assignment/cfg。
    let confirmItems = (assignment || []).map(a => ({ no: a.no, fullScore: a.fullScore }));
    let confirmMax = Number(((assignment || []).find(a => a.fullScore != null) || {}).fullScore || cfg.maxScore || 0);
    if (!confirmItems.length || !confirmItems.some(x => String(x.no || '').trim() && x.no !== '总分')) {
      try {
        const read = await window.api.siteReadAssignment();
        if (read && read.ok && Array.isArray(read.items)) {
          const good = read.items.filter(x => String(x.no || '').trim() && x.no !== '总分');
          if (good.length) {
            confirmItems = good.map(x => ({ no: x.no, fullScore: x.fullScore }));
            confirmMax = Number((good.find(x => x.fullScore != null) || {}).fullScore || confirmMax);
            assignment = good.map(x => ({ no: x.no, title: '', fullScore: x.fullScore }));
            cfg = collectConfig();
            cfg.assignment = JSON.parse(JSON.stringify(assignment));
            if (confirmMax) cfg.maxScore = confirmMax;
            try { await window.api.writeConfig(cfg); } catch (e) {}
          }
        }
      } catch (e) {}
    }
    let takeoverConfirmed = true;
    try {
      const cr = await window.api.confirmGradingInfo({
        // F168b：科目用本次真站识别的 siteSubjectHint，不用 cfg.subject（旧缓存=生物）
        subject: String(siteSubjectHint || cfg.subject || ''),
        // 智学网单题以刚读到的阅卷页任务量为准（例如 92），不能传任务列表整卷合计（460）。
        total: Number(cfg.totalPapers || useTotal || 0),
        maxScore: confirmMax,
        items: confirmItems,
        auto: false
      });
      takeoverConfirmed = !cr || cr.ok !== false;
    } catch (e) {}
    siteAwaitTeacherStart = false;
    siteRecovering = false;
    if (takeoverConfirmed) {
      // 接管完成后把内嵌网站收起显示；网页不销毁，老师可用右下角「查看网站」随时再看。
      try { await window.api.siteHideWindow(); } catch (e) {}
      siteConfirmCanceled = false;
      siteAutoTakeoverDone = true;
      wsLoggedIn = true;
      // F304：确认框确认 ≠ 第2步信息确认——这是两个动作。确认框确认后到第二步待命，
      // wsInfoConfirmed 必须保持 false，等老师在第二步点「信息无误，下一步」才设 true
      // (confirmWorkspaceInfo)。原来这里设 true 导致步骤状态/份数锁/过卷闸全乱。
      wsInfoConfirmed = false;
      // newTaskWizard 从 doNewTask 起一直是 true，这里不重设——保持 F255/F255d 已阅量口径：
      // 向导期间不采纳网站已阅量(845行)、第二步确认时钉0(9399行)、确认后才允许采纳(9408行)。
      // F305：确认框确认后同样刷新 currentView——F292 刚把选题写进磁盘会话，
      // 前端还是空会话的0，刷新后第二步才显示真实的总份数/题目。只读、不动已阅量口径。
      try { await refreshSession(); } catch (e) {}
      try { switchView('workspace'); } catch (e) {}
      showWorkspaceStep(2);
      toast('已确认阅卷信息并接管网站，请在第二步核对后点「信息无误」');
      return;
    }
    // 老师点了「信息有误」：内嵌网站先留着供对照，可点提示栏「收起网站」或切回工作台第 2 步修改。
    siteConfirmCanceled = true;
    wsLoggedIn = true;
    wsInfoConfirmed = false;
    try { switchView('workspace'); } catch (e) {}
    showWorkspaceStep(2);
    toast('信息有误：已保留内嵌网站供对照，可点「收起网站」或切回工作台在第 2 步修改', true);
    return;
  }
  // 其他 siteRecovering（受控窗口自动恢复等）仍不弹确认框，避免后台恢复被模态框卡住。
  if (siteRecovering) {
    // 接管完成后收起内嵌视图（只隐藏，不销毁网页）。
    try { await window.api.siteHideWindow(); } catch (e) {}
    siteAutoTakeoverDone = true;
    siteAwaitTeacherStart = false;
    siteRecovering = false;
    wsLoggedIn = true;
    wsInfoConfirmed = true;
    showWorkspaceStep(2);
    toast('已接管阅卷网站，请继续完成第 2～4 步');
    return;
  }
  let confirmed = true;
  // 自动接管/继续任务/受控窗口恢复：都不再弹原生确认框。
  const skipConfirm = auto === true || siteHardSilent || siteRecovering || siteAwaitTeacherStart || siteAutoTakeoverDone;
  if (!skipConfirm) {
    try {
      const r = await window.api.confirmGradingInfo({
        // F168b：科目用本次真站识别的 siteSubjectHint，不用 cfg.subject（旧缓存=生物）
        subject: String(siteSubjectHint || cfg.subject || ''),
        total: Number(cfg.totalPapers || useTotal || 0),
        maxScore: Number(((assignment || []).find(a => a.fullScore != null) || {}).fullScore || cfg.maxScore || 0),
        items: (assignment || []).map(a => ({ no: a.no, fullScore: a.fullScore })),
        auto: false
      });
      confirmed = !r || r.ok !== false;
    } catch (e) {}
  }
  if (confirmed) {
    try { await window.api.siteHideWindow(); } catch (e) {}
    toast(auto ? '已接管阅卷网站，进入第 2 步' : '已连接阅卷网站，进入第 2 步');
  } else {
  // 老师认为信息有误：内嵌网站先保持显示，方便对照修改；第 2 步可直接改题号/份数
    toast('信息有误：已保留内嵌网站供对照，请在第 2 步修改题目和份数', true);
  }
  showWorkspaceStep(2);
}

// 单独高频盯着登录页：只让主进程跟踪老师亲手输入的那一组值并暂存在内存里，
// 这里绝不因为“看到了输入框有值”就保存（密码可能还没输完）；等下面确认登录成功再提交。
async function captureCredentialsLoop(token) {
  let tries = 0;
  const openAttempt = wsOpenAttempt;
  while (!wsLoggedIn && token === wsLoginWatcher && openAttempt === wsOpenAttempt && tries < 1200) {
    try {
      const c = await window.api.siteCaptureCredentials();
      if (token !== wsLoginWatcher || openAttempt !== wsOpenAttempt) return;
    } catch (e) {}
    tries++;
    await sleep(400);
  }
}

// 站点状态轻量读取：原 site-read-status 的任务页脚本在 sipd.cn 上会报错，
// 这里走已验证可用的 siteEval 通道，只取自动接管需要的几个字段。
const SITE_STATUS_LITE_CODE = `(() => {
  const t = document.body ? document.body.innerText : '';
  const all = Array.from(document.querySelectorAll('*')).map(e => (e.innerText || e.textContent || '')).join(' ') + ' ' + t;
  const u = location.href || '';
  const p = location.pathname || '';
  // 严格识别答题卡：任务列表上也可能有 #imageFullScreen 容器或隐藏面板，不能据此提前 ready。
  const paperBox = document.querySelector('#imageFullScreen') || document.querySelector('img[data-stu]');
  const paperImg = paperBox && paperBox.tagName === 'IMG' ? paperBox : (paperBox && paperBox.querySelector('img'));
  const paperSrc = paperImg ? (paperImg.currentSrc || paperImg.src || '') : '';
  const hasPaper = !!(paperImg && paperImg.getAttribute('data-stu') && /markpic|\\/scan\\//i.test(paperSrc) && paperImg.naturalWidth >= 500 && paperImg.naturalHeight >= 150);
  const hasEditor = !!((document.querySelector('.panel-item-input .ipt_score') || document.querySelector('#submitMark')) && location.pathname.indexOf('/view/') >= 0);
  const row = all.match(/(\\d+)\\s+(\\d+)\\s*[（(]分发结束[）)]\\s*(\\d+)/);
  const loginPage = /login|signin|passport|sso/i.test(u);
  const taskList = !hasPaper && !hasEditor && !loginPage && !/\\/view\\//i.test(p) && /\\/mark\\//i.test(p) && /计划阅卷量|开始阅卷|分发阅卷量/.test(all);
  const tm = all.match(/欢迎您[，,]\\s*([\\u4e00-\\u9fa5]{2,8})\\s*老师/);
  // 网站已判「批改完成」：主循环等新卷时靠这个提前收手，别再白等 5 分钟
  const allDone = !hasPaper && /批改完成|阅卷完成|已批改完|没有需要批改|暂无需要批改/.test(all);
  return { ok:true, taskList, loginPage, allDone, ready:hasPaper || hasEditor, url:u,
    totalPapers:row ? Number(row[2]) : 0, readCount:row ? Number(row[3]) : 0,
    teacherText:tm ? tm[1] : '' };
})()`;

async function siteStatusLite() {
  try {
    const siteAdapter = currentSiteAdapter();
    if (siteAdapter) {
      const r = await window.api.siteEval(siteAdapter.code('status'));
      return r && r.ok ? r.value : null;
    }
    const r = await window.api.siteEval(SITE_STATUS_LITE_CODE); return r && r.ok ? r.value : null;
  }
  catch (e) { return null; }
}

let siteTotalHint = 0; // 任务列表页读到的真实阅卷量，阅卷页可能只剩计划量
let siteReadCountHint = -1; // 网站任务页「已阅量」；-1 表示尚未读到，0 是真实读到的零
let siteSubjectHint = ''; // 任务列表页读到的科目
let siteTeacherHint = ''; // 任务列表页读到的老师姓名

async function watchSiteLogin() {
  const token = ++wsLoginWatcher;
  const openAttempt = wsOpenAttempt;
  let taskHinted = false;
  let credCaptureConfirmed = false;
  let landingTryAt = 0;
  const taskStartWord = currentSiteAdapter() ? '阅卷' : '开始改卷';
  captureCredentialsLoop(token);
  // 老师登录、找任务、点开任务可能很久：不设超时，接管成功或老师手动继续才停
  while (!wsLoggedIn && token === wsLoginWatcher && openAttempt === wsOpenAttempt) {
    try {
      let r = await siteStatusLite();
      // lite 通道失败才回落原 IPC：它在 sipd.cn 任务页会抛 Script failed to execute
      if (!r) { try { const old = await window.api.siteReadStatus(); if (old && old.ok) r = old; } catch (e) {} }
      if (openAttempt !== wsOpenAttempt || token !== wsLoginWatcher) return;
      // 任务列表页的「分发阅卷量」才权威；阅卷页只有计划量，绝不覆盖已读到的值
      if (r && r.ok && !r.ready) {
        // 同上：这一轮已经开始批了，份数以老师定的为准，别被整站计划量顶掉
        const started = !!(currentSession && (currentSession.records || []).length > 0
          && Number((currentSession.config || {}).totalPapers) > 0);
        // F168c（2026-12-08 23:02，老师截图第2步显示487而非分发量461）：
        // 阅卷页顶栏「计划量:487 已阅:1 分发中」没有分发量，SITE_STATUS_CODE 走计划量兜底读到487，
        // 会覆盖任务列表页已读到的真实分发量461。计划量≠要批的份数，不覆盖已有 hint。
        // F168c：阅卷页顶栏只有「计划量」没有分发量。先查 task-info 里主进程从任务列表页
        // 读到的分发量（更权威），有就用它；没有才用阅卷页的计划量兜底。
        if (!started && Number(r.totalPapers) > 0 && !siteTotalHint) {
          let authoritative = 0;
          try {
            const ti = await window.api.readTaskInfo();
            if (openAttempt !== wsOpenAttempt || token !== wsLoginWatcher) return;
            if (ti && ti.ok && Number(ti.totalPapers) > 0) authoritative = Number(ti.totalPapers);
          } catch (e) {}
          siteTotalHint = authoritative || Number(r.totalPapers);
        }
        if (started) siteTotalHint = Number(currentSession.config.totalPapers);
        if (r.taskList && r.readCount != null && Number.isFinite(Number(r.readCount)) && Number(r.readCount) >= 0) siteReadCountHint = Number(r.readCount);
        if (r.subjectText) siteSubjectHint = String(r.subjectText);
        if (r.teacherText) siteTeacherHint = String(r.teacherText);
      }
      // 已经看到真实任务列表/阅卷页（或带老师姓名的已登录状态）才算登录成功：
      // 此刻才提交老师在网站上亲手输入的账号密码，并记下网站显示的老师姓名。
      if (r && r.ok && (r.ready || r.taskList || r.teacherText)) {
        if (!credCaptureConfirmed) {
          credCaptureConfirmed = true;
          await wsConfirmCapturedCredential();
          if (openAttempt !== wsOpenAttempt || token !== wsLoginWatcher) return;
        }
        if (r.teacherText) wsRememberTeacherFromSite(r).catch(() => {});
      }
      // 老师在任务列表点某题「开始阅卷」→ 进阅卷页(ready) → 接管、弹确认框给老师核对。
      // F321：收集期过卷换卷也会被轮询读到 ready——这不是接管，绝不重新接管/碰回评，交给过卷循环。
      if (r && r.ok && r.ready && collectFirstOn() && currentView && !currentView.archived && currentView.phase !== 'done') return;
      // F304 重整：删掉 F297/F303 的"向导期间退回列表/挡接管"闸（基于错误理解、会挡老师真选题）。
      // 旧页残留由 doNewTask 一进来就回任务列表解决，这里不设多余闸。
      if (r && r.ok && r.ready) { await finishWorkspaceLogin(r, true); return; }
      if (r && r.ok && r.loginPage && $('wsLoginHint')) {
        $('wsLoginHint').textContent = currentSiteAdapter()
          ? '已填好账号密码，请在阅卷网站（内嵌页面或右下角查看）完成验证后继续'
          : '正在登录页自动填入账号密码…';
      }
      // 智学网登录后会先到教师首页；由站点适配器进入「考试阅卷」任务列表，后续再按现有流程接管。
      if (r && r.ok && !r.ready && !r.taskList && !r.loginPage && currentSiteAdapter()) {
        // 已经到过任务列表后，这里的过渡态是老师点「阅卷」后的 Wujie 微应用加载，
        // 不是教师首页。只能等它进入答题卡，绝不能调用 goTaskList 把刚点开的阅卷页踢回列表。
        if (wsLoginReachedTaskList) {
          if ($('wsLoginHint')) $('wsLoginHint').textContent = '已登录，正在打开阅卷页面，请稍候…';
        } else if (Date.now() - landingTryAt > 2500) {
          landingTryAt = Date.now();
          try { await window.api.siteEval(currentSiteAdapter().code('goTaskList')); } catch (e) {}
          if (openAttempt !== wsOpenAttempt || token !== wsLoginWatcher) return;
          if ($('wsLoginHint')) $('wsLoginHint').textContent = '已登录，正在进入考试阅卷任务列表…';
        }
        await sleep(500);
        continue;
      }
      // 任务列表页：新建任务只显示窗口等老师点「开始改卷」；继续任务才后台自动点任务
      if (r && r.ok && r.taskList && !taskHinted) {
        if (siteAwaitTeacherStart) {
          taskHinted = true;
          wsLoginReachedTaskList = true;
          renderWorkspace();
          try { await window.api.siteSetSilent(false); } catch (e) {}
          if (openAttempt !== wsOpenAttempt || token !== wsLoginWatcher) return;
          let shown = null;
          try {
            shown = await siteEmbedShowInFlow({
              reason: 'tasklist',
              title: '已到任务列表，请点击「阅卷」',
              subtitle: `请在这个页面点击「${taskStartWord}」（或「开始阅卷」）。软件会先请你核对题目和份数；确认后自动收起网站。`,
              badge: '等待老师点击'
            });
          } catch (e) {}
          if (openAttempt !== wsOpenAttempt || token !== wsLoginWatcher) return;
          const canSee = siteDisplayMode === 'embed' || siteDisplayMode === 'float' || !!(shown && shown.ok);
          if ($('wsLoginHint')) $('wsLoginHint').textContent = canSee
            ? `已到任务列表，请在内嵌页面点「${taskStartWord}」，软件会先请你核对信息再接管`
            : `已到任务列表。网站显示已收起，点右下角「查看网站」后点「${taskStartWord}」，软件会先请你核对信息`;
          toast(canSee
            ? `已到任务列表，请在内嵌页面点「${taskStartWord}」，接管前会请你核对题目和份数`
            : `已到任务列表，请点右下角「查看网站」后点「${taskStartWord}」`);
        } else {
          const clicked = await siteClickTaskForCurrent().catch(() => null);
          if (openAttempt !== wsOpenAttempt || token !== wsLoginWatcher) return;
          if (clicked && clicked.ok) {
            taskHinted = true;
            wsLoginReachedTaskList = true;
            renderWorkspace();
            // 继续任务：点完也立刻压回后台，避免网站窗口闪现
            if (siteHardSilent) {
              try { await window.api.siteSetSilent(true); } catch (e) {}
              if (openAttempt !== wsOpenAttempt || token !== wsLoginWatcher) return;
              try { await window.api.siteHideWindow(); } catch (e) {}
            }
            await dismissSiteTips();
            if (openAttempt !== wsOpenAttempt || token !== wsLoginWatcher) return;
            if ($('wsLoginHint')) $('wsLoginHint').textContent = '已自动登录，正在后台接管阅卷任务…';
          }
        }
      }
    } catch (e) {}
    await sleep(500);
  }
}

async function workspaceCheckLogin() {
  const r = await window.api.siteReadPaper();
  if (r.ok && (r.no || r.url)) await finishWorkspaceLogin(r, false);
  else toast('还没识别到答题卡，请确认已登录并显示试卷页', true);
}

// 第 2 步「重新读取」：老师明确要对照，用内嵌页面显示网站（不用悬浮查看窗），再读当前页
async function workspaceRereadWithSite() {
  // 老师要求对照网站：本轮允许内嵌显示（若之前手动收起过，这里重新打开）
  siteEmbedDismissed = false;
  try { if (window.api.siteSetSilent) await window.api.siteSetSilent(false); } catch (e) {}
  try {
    await siteEmbedShowInFlow({
      reason: 'reread',
      title: '请对照网站核对题目和份数',
      subtitle: '请在这个页面查看当前阅卷任务信息；软件会同时重新读取题目和份数。',
      badge: '对照核对'
    });
  } catch (e) {}
  await workspaceReread();
  toast('已在软件内显示阅卷网站，请对照核对题目和份数');
}

// 右下角悬浮按钮“查看网站”：随时把受控阅卷网站调出来给老师看。
// 这是唯一会以悬浮窗口显示网站的入口；后台静默批改时也能打开，且不改静默状态、不打断自动流程；
// 关闭悬浮窗只收起显示、不销毁网页，后台操作照常；自动流程的隐藏请求收不走老师正在查看的悬浮窗。
async function openSiteForTeacherView() {
  let wasDismissed = null;
  try {
    let st = null;
    try { st = await window.api.siteWindowStatus(); } catch (e) {}
    if (!st || !st.ok) {
      const url = String((($('wsSiteUrl') || {}).value) || (cfg && cfg.siteUrl) || '').trim();
      if (!url) { toast('请先填写阅卷网址，再打开网站查看', true); return; }
      const opened = await window.api.openGradingSite(url);
      if (opened && opened.ok === false) { toast(opened.error || '打开阅卷网站失败', true); return; }
    }
    // 老师主动选了悬浮查看：关闭后不再自动抢回内嵌，直到下一轮主动连接或老师再次要求对照。
    wasDismissed = siteEmbedDismissed;
    siteEmbedDismissed = true;
    const r = await window.api.siteShowWindow({ manual: true });
    if (!r || !r.ok) {
      siteEmbedDismissed = wasDismissed;
      toast((r && r.error) || '暂时无法打开阅卷网站，请稍后重试', true);
      return;
    }
    toast('已打开悬浮查看窗；关闭窗口只收起显示，后台批改照常进行');
  } catch (e) {
    if (wasDismissed !== null) siteEmbedDismissed = wasDismissed;
    toast('打开阅卷网站失败：' + ((e && e.message) || e), true);
  }
}

async function workspaceReread() {
  await readSiteAssignment(true);
  cfg = await window.api.readConfig();
  fillWorkspaceForm();
  renderWorkspace();
}

async function workspaceStart() {
  const weekly = weeklyWorkspaceState();
  if (weekly.on) return workspaceStartWeekly(weekly);
  if (!wsLoggedIn) { toast('请先登录阅卷网站', true); return; }
  if (!wsInfoConfirmed) { toast('请先确认信息', true); return; }
  const hasQuestion = ((materials.original?.files || []).length > 0 || !!(materials.original?.text || '').trim()) || ((materials.answer?.files || []).length > 0);
  const hasRubric = (materials.rubric?.files || []).length > 0 || !!(materials.rubric?.text || '').trim();
  if (!hasQuestion) { toast('请先在左边上传题目（原题或参考答案）', true); return; }
  if (!hasRubric) { toast('请先在右边上传评分标准', true); return; }

  // 「开始过卷」前先等一次真正的任务列表读数。启动时的后台首读可能还没回来，
  // 不能拿旧配置/整站计划量开跑——一旦先收了一份占位卷，旧会话份数就会把后续校正挡住。
  // 这属于所有任务列表制站点的公共启动闸；具体怎样识别分发量仍由站点适配器负责。
  await syncSiteTaskList(true);
  if (!(lastTaskListAuthoritativeTotal > 0)) {
    toast('还没从阅卷任务列表确认当前分发量，请稍后重试，避免按旧份数过卷', true, 8000);
    return;
  }
  cfg = collectConfig();
  // 第二步现在会展示智学网多题页识别出的整张题目表（供周测自动配置）。
  // 不勾周测时沿用普通单题流程：只批所选题/当前题，绝不把整张表误当成一道题。
  if (Array.isArray(cfg.assignment) && cfg.assignment.length > 1) {
    const wantNo = TaskSelection.cleanNo(cfg.selectedTaskNo) || TaskSelection.cleanNo(cfg.assignment[0] && cfg.assignment[0].no);
    const only = cfg.assignment.find(a => TaskSelection.cleanNo(a && a.no) === wantNo) || cfg.assignment[0];
    assignment = [{ no: TaskSelection.cleanNo(only.no), title: only.title || '', fullScore: only.fullScore == null ? null : only.fullScore }];
    cfg.assignment = JSON.parse(JSON.stringify(assignment));
    if (only.fullScore != null) cfg.maxScore = Number(only.fullScore);
  }
  cfg.totalPapers = lastTaskListAuthoritativeTotal;
  cfg.totalPinned = false;
  if ($('totalPapers')) $('totalPapers').value = cfg.totalPapers;
  if ($('wsTotal')) $('wsTotal').value = cfg.totalPapers;
  await window.api.writeConfig(cfg);
  // 到第 4 步说明信息已经核对过了。若 siteAwaitTeacherStart 还悬着（跳步/恢复向导等），
  // 这里清掉，免得启动后网站自动恢复时又弹一次「接管前请确认」把 CDP/主循环堵死。
  siteAwaitTeacherStart = false;
  siteRecovering = false;
  // 老师点第4步 = 继续接管网站，不是「老师要对照网站」；这里必须硬静默，
  // 否则 WorkBuddy 回复开始后 ensureSiteOpen 自动登录/点任务时会把网站窗口露出来。
  siteHardSilent = true;
  try { await window.api.siteSetSilent(true); } catch (e) {}
  try { await window.api.siteHideWindow(); } catch (e) {}

  // F306（老师 12-10 明确完整流程）：第4步 = **过卷期**，不是复制指令期。
  // 时期分开：①这里启用收集模式(只过卷取卷+本地占位，不派活不判分、不需要WB) → 跳工作台显示「收集中」；
  // ②过卷到留尾点后主按钮变「收集完成·待派8路」(nextAction 的 collected)；
  // ③老师再点它 → collected 分支派8路+复制指令 → 老师去WB回复「开始」判分。
  // 复用现成收集模式(F283~F288 已200份实测)，不新造过卷逻辑。
  if (!currentSession) {
    const r = await window.api.sessionNew({ config: cfg, rubric: cfg.rubric });
    if (!r.ok) { toast(r.error, true); return; }
    currentSession = r.session;
    currentView = r.view;
  }
  // 开收集模式：config 开关 + 会话 offlinePhase=collect（权威源在会话）
  cfg.offline = cfg.offline || {};
  cfg.offline.collectFirst = true;
  await window.api.writeConfig(cfg);
  try { await window.api.collectSetPhase('collect'); } catch (e) {}
  const rr = await window.api.sessionSummary();
  if (rr && rr.ok) { currentSession = rr.session; currentView = rr.view; }
  switchView('dashboard');
  renderSession();
  await refreshStats(true);
  toast('第4步：正在过卷取卷（只下载不判分）；过完卷后点主按钮「收集完成·分8路」复制指令唤醒 WorkBuddy 判分', false, 12000);
  // 收集期不派活、不需要评分会话心跳——runGradingLoop 内部 collectFirstOn() 会跳过WB闸直接过卷。
  if (!running) runGradingLoop();
}

async function workspaceStartWeekly(weekly) {
  if (!weekly || !weekly.ok) { toast((weekly && weekly.error) || '周测配置不完整', true); return; }
  if (!(wsLoggedIn || wsLoginReachedTaskList)) { toast('请先登录阅卷网站', true); return; }
  if (!wsInfoConfirmed) { toast('请先确认信息', true); return; }
  if (cfg.aiMode !== 'wbproxy') { toast('周测当前使用 WorkBuddy 代理模式，请先切换评分方式', true); return; }
  if (!window.api.sessionNew || !window.api.sessionOpen) { toast('当前安装版不支持周测执行器，请更新安装版', true); return; }
  // 硬闸：周测运行时尚未验收前，后端 weekly-plan 固定 ready:false；渲染器必须拿到明确的 ready:true
  // 才允许写配置、建父/子会话、落卷。预检失败只能给明确诊断，不能带着半成品继续跑。
  let weeklyGate = null;
  try { weeklyGate = await window.api.weeklyPlan({ weekly: weekly.norm }); } catch (e) { weeklyGate = { ok: false, error: (e && e.message) || String(e) }; }
  if (!weeklyGate || weeklyGate.ok !== true || weeklyGate.ready !== true) {
    const why = weeklyGate && (weeklyGate.error || weeklyGate.reason);
    toast('周测运行时尚未就绪，本次没有创建任何任务' + (why ? '（' + why + '）' : ''), true, 12000);
    return;
  }
  cfg = collectConfig();
  cfg.weekly = weekly.norm;
  cfg.totalPapers = weekly.norm.questions.reduce((n, q) => n + Number(q.totalPapers), 0);
  cfg.offline = cfg.offline || {};
  cfg.offline.enabled = true;
  cfg.offline.collectFirst = true;
  await window.api.writeConfig(cfg);
  siteAwaitTeacherStart = false; siteRecovering = false; siteHardSilent = true;
  try { await window.api.siteSetSilent(true); } catch (e) {}
  try { await window.api.siteHideWindow(); } catch (e) {}
  let parentId = '';
  try {
    const parent = await window.api.sessionNew({ config: cfg, rubric: cfg.rubric || '' });
    if (!parent || !parent.ok) { toast((parent && parent.error) || '创建周测父任务失败', true); return; }
    parentId = parent.session.id;
    // 主窗口停在周测父任务总览：逐题过卷交给隐藏后台窗口按题顺序一题一题跑。
    // 后台窗口的读写由主进程限定在自己的子会话作用域内，不会把本页切成子题或污染父会话。
    currentSession = parent.session; currentView = parent.view;
    // 周测已真正创建父任务：立即离开四步向导，回到工作台显示后台采集进度。
    // 非周测分支在 sessionNew 后同样会 switchView('dashboard')；这里漏切会让老师误以为没开始。
    switchView('dashboard');
    cfg = (parent.session && parent.session.config) || cfg;
    if (typeof window.api.weeklyBgStart !== 'function') {
      toast('当前安装版不支持周测后台采集，请更新安装版', true, 12000);
      return;
    }
    let started = null;
    try { started = await window.api.weeklyBgStart({ parentId }); } catch (e) { started = { ok: false, error: (e && e.message) || String(e) }; }
    if (!started || !started.ok) {
      toast('周测后台采集没有启动：' + ((started && started.error) || '未知错误'), true, 12000);
    } else {
      weeklyBgStatus = { parentId, running: true, text: '周测后台采集已开始：按题顺序逐题过卷', no: 0, at: Date.now(), error: '', collected: 0, target: 0, total: 0, keepTail: 0, event: 'start' };
      toast('周测后台采集已开始：按题顺序逐题过卷，本页看各题进度；进度逐份落盘，关掉软件后可点主按钮继续', false, 10000);
    }
    try { await refreshSession(); } catch (e) {}
    try { await refreshWeeklyParentPlan(); } catch (e) {}
    try { updateStartButton(); } catch (e) {}
  } catch (e) {
    toast('周测过卷失败：' + ((e && e.message) || e), true, 10000);
  }
}

function setupAnnotationDrawing() {
  const layer = $('annotationLayer');
  const img = $('reviewImg');
  const toggle = $('annotateMode');
  if (!layer || !img || !toggle || layer.dataset.bound === '1') return;
  layer.dataset.bound = '1';
  let start = null;
  let draftEl = null;
  let box = null;
  const pct = (e, rect) => ({
    x: Math.max(0, Math.min(100, (e.clientX - rect.left) / rect.width * 100)),
    y: Math.max(0, Math.min(100, (e.clientY - rect.top) / rect.height * 100))
  });
  layer.addEventListener('pointerdown', e => {
    if (reviewReadOnly || !toggle.checked) return;
    const rect = img.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    e.preventDefault();
    const p = pct(e, rect);
    start = p;
    box = { x: p.x, y: p.y, w: 0, h: 0, point: '得分点', label: `得分点·${($('annotationScore') && $('annotationScore').value) || 1}分` };
    draftEl = document.createElement('div');
    draftEl.className = 'annotation-draft';
    layer.appendChild(draftEl);
    layer.setPointerCapture(e.pointerId);
  });
  layer.addEventListener('pointermove', e => {
    if (!start || !draftEl) return;
    const rect = img.getBoundingClientRect();
    const p = pct(e, rect);
    box.x = Math.min(start.x, p.x); box.y = Math.min(start.y, p.y);
    box.w = Math.abs(p.x - start.x); box.h = Math.abs(p.y - start.y);
    draftEl.style.left = box.x + '%'; draftEl.style.top = box.y + '%';
    draftEl.style.width = box.w + '%'; draftEl.style.height = box.h + '%';
  });
  const finish = e => {
    if (!start) return;
    try { layer.releasePointerCapture(e.pointerId); } catch (err) {}
    if (draftEl && draftEl.parentNode) draftEl.parentNode.removeChild(draftEl);
    if (box && box.w >= 1 && box.h >= 1) draftAnnotations.push({ ...box });
    start = null; draftEl = null; box = null;
    renderAnnotations(draftAnnotations);
  };
  layer.addEventListener('pointerup', finish);
  layer.addEventListener('pointercancel', finish);
  toggle.addEventListener('change', () => layer.classList.toggle('drawing', !!toggle.checked));
}

function bindAll() {
  document.querySelectorAll('.nav-item').forEach(b => b.onclick = () => switchView(b.dataset.view));

  if ($('btnWsOpenSite')) $('btnWsOpenSite').onclick = () => workspaceOpenSite('new');
  if ($('btnWsConfirmInfo')) $('btnWsConfirmInfo').onclick = confirmWorkspaceInfo;
  if ($('btnWsAddAssign')) $('btnWsAddAssign').onclick = addWsAssignment;
  if ($('btnWsBack2')) $('btnWsBack2').onclick = () => showWorkspaceStep(2);
  if ($('btnWsBack3')) $('btnWsBack3').onclick = () => showWorkspaceStep(3);
  if ($('btnWsFilesNext')) $('btnWsFilesNext').onclick = () => {
    const hq = ((materials.original?.files || []).length > 0 || !!(materials.original?.text || '').trim()) || ((materials.answer?.files || []).length > 0);
    const hr = (materials.rubric?.files || []).length > 0 || !!(materials.rubric?.text || '').trim();
    if (!hq) { toast('请先在左边上传题目', true); return; }
    if (!hr) { toast('请先在右边上传评分标准', true); return; }
    showWorkspaceStep(4);
  };
  document.querySelectorAll('#wsAuditLevel .ws-audit-opt').forEach(b => {
    b.onclick = () => { if (b.dataset.level !== 'custom') applyAuditLevel(b.dataset.level); };
  });
  if ($('btnAuditNow')) $('btnAuditNow').onclick = auditNow;
  if ($('btnWsAdvanced')) $('btnWsAdvanced').onclick = async () => {
    cfg = collectConfig();
    await window.api.writeConfig(cfg);
    switchView('setup');
    setWizardStep(2);
  };
  if ($('btnWizardBackWs')) $('btnWizardBackWs').onclick = async () => {
    cfg = collectConfig();
    await window.api.writeConfig(cfg);
    fillWorkspaceForm();
    renderWorkspace();
    switchView('workspace');
  };
  if ($('btnWsReread')) $('btnWsReread').onclick = workspaceRereadWithSite;
  if ($('btnWsStart')) $('btnWsStart').onclick = workspaceStart;
  if ($('btnWeeklySave')) $('btnWeeklySave').onclick = saveWeeklyEditor;
  if ($('wsWeeklyOn')) $('wsWeeklyOn').onchange = saveWeeklyEditor;
  if ($('wsWeeklyKeepTail')) {
    $('wsWeeklyKeepTail').oninput = () => scheduleWeeklyTailSave();
    $('wsWeeklyKeepTail').onchange = () => { clearTimeout(weeklyTailTimer); saveWeeklyEditor(); };
  }
  // v405/F132：第4步「使用 API 接入」入口——展开面板、回填/输入 key、保存走 writeConfig
  function wsApiRefreshBase() {
    const port = Number((cfg && cfg.apiPort) || ($('wsApiPort') && $('wsApiPort').value) || 8901);
    if ($('wsApiBase')) $('wsApiBase').textContent = 'http://127.0.0.1:' + port;
  }
  function wsApiToggleOwnFields() {
    const mode = ($('wsAiMode') && $('wsAiMode').value) || 'wbproxy';
    const own = isKeyedMode(mode);   // F135：own 和 deepseek 都显示密钥字段
    if ($('wsOwnKeyFields')) $('wsOwnKeyFields').hidden = !own;
    // F135：选 DeepSeek 自动预填端点/模型（只填一次、不覆盖老师已改的值）
    if (mode === 'deepseek') {
      if ($('wsAiEndpoint') && !$('wsAiEndpoint').value.trim()) $('wsAiEndpoint').value = DEEPSEEK_ENDPOINT;
      if ($('wsAiModel') && !$('wsAiModel').value.trim()) $('wsAiModel').value = DEEPSEEK_MODEL;
    }
  }
  function wsApiFillForm() {
    if ($('wsApiPort')) $('wsApiPort').value = Number((cfg && cfg.apiPort) || 8901);
    if ($('wsApiToken')) $('wsApiToken').value = String((cfg && cfg.apiToken) || '');
    if ($('wsAiMode')) $('wsAiMode').value = (cfg && cfg.aiMode) || 'wbproxy';
    // F135：DeepSeek 模式优先用预设（端点/模型），避免回填成残留的旧值
    const dsmode = ($('wsAiMode') && $('wsAiMode').value) === 'deepseek';
    if ($('wsAiEndpoint')) $('wsAiEndpoint').value = dsmode ? DEEPSEEK_ENDPOINT : String((cfg && cfg.endpoint) || '');
    if ($('wsAiKey')) $('wsAiKey').value = String((cfg && cfg.apiKey) || '');
    if ($('wsAiModel')) $('wsAiModel').value = dsmode ? DEEPSEEK_MODEL : String((cfg && cfg.model) || '');
    wsApiToggleOwnFields();
    wsApiRefreshBase();
    if ($('wsApiSaveHint')) $('wsApiSaveHint').textContent = '';
  }
  if ($('btnWsApi')) $('btnWsApi').onclick = () => {
    const panel = $('wsApiPanel');
    if (!panel) return;
    panel.hidden = !panel.hidden;
    if (!panel.hidden) wsApiFillForm();
  };
  if ($('wsApiPort')) $('wsApiPort').oninput = wsApiRefreshBase;
  if ($('wsAiMode')) $('wsAiMode').onchange = wsApiToggleOwnFields;
  // F136（2026-12-07 23:57，老师要「密钥可见+自动保存+回来能找到」）：
  // 输入即自动写盘（防抖 600ms + 失焦立即存），不强制校验、不弹 toast；手动「保存配置」仍做强校验。
  let wsApiSaveTimer = null;
  async function wsApiAutoSave() {
    const mode = ($('wsAiMode') && $('wsAiMode').value) || 'wbproxy';
    cfg.aiMode = mode;
    if ($('wsApiPort')) {
      const port = Number($('wsApiPort').value);
      if (Number.isInteger(port) && port >= 1 && port <= 65535) cfg.apiPort = port;
    }
    if ($('wsApiToken')) cfg.apiToken = $('wsApiToken').value.trim();
    if (isKeyedMode(mode)) {   // 填一个存一个，不强校验
      if ($('wsAiEndpoint')) cfg.endpoint = $('wsAiEndpoint').value.trim();
      if ($('wsAiKey')) cfg.apiKey = $('wsAiKey').value.trim();
      if ($('wsAiModel')) cfg.model = $('wsAiModel').value.trim();
    }
    try {
      await window.api.writeConfig(cfg);
      // 同步设置页，回来在任一处都能看到同一份
      if ($('aiMode')) $('aiMode').value = mode;
      if ($('aiEndpoint')) $('aiEndpoint').value = String(cfg.endpoint || '');
      if ($('aiKey')) $('aiKey').value = String(cfg.apiKey || '');
      if ($('aiModel')) $('aiModel').value = String(cfg.model || '');
      if ($('wsApiSaveHint')) $('wsApiSaveHint').textContent = '已自动保存 ✓';
    } catch (e) {
      if ($('wsApiSaveHint')) $('wsApiSaveHint').textContent = '自动保存失败，请点「保存配置」重试';
    }
  }
  const wsApiScheduleSave = () => {
    if (wsApiSaveTimer) clearTimeout(wsApiSaveTimer);
    wsApiSaveTimer = setTimeout(() => { wsApiSaveTimer = null; wsApiAutoSave(); }, 600);
  };
  for (const id of ['wsApiPort', 'wsApiToken', 'wsAiKey', 'wsAiEndpoint', 'wsAiModel']) {
    const el = $(id);
    if (!el) continue;
    el.addEventListener('input', wsApiScheduleSave);
    el.addEventListener('change', () => { if (wsApiSaveTimer) { clearTimeout(wsApiSaveTimer); wsApiSaveTimer = null; } wsApiAutoSave(); });
  }
  if ($('wsAiMode')) $('wsAiMode').addEventListener('change', () => { wsApiToggleOwnFields(); wsApiAutoSave(); });
  if ($('btnWsApiSave')) $('btnWsApiSave').onclick = async () => {
    const port = Number(($('wsApiPort') && $('wsApiPort').value) || 8901);
    if (!Number.isInteger(port) || port < 1 || port > 65535) { toast('API 端口需在 1~65535 之间', true); return; }
    const mode = ($('wsAiMode') && $('wsAiMode').value) || 'wbproxy';
    // 只改这几个字段，不动份数/材料/评分
    cfg.apiPort = port;
    cfg.apiToken = ($('wsApiToken') && $('wsApiToken').value.trim()) || '';
    cfg.aiMode = mode;
    if (isKeyedMode(mode)) {   // F135：own / deepseek 都要保存端点+密钥+模型
      const ep = ($('wsAiEndpoint') && $('wsAiEndpoint').value.trim()) || '';
      const key = ($('wsAiKey') && $('wsAiKey').value.trim()) || '';
      const model = ($('wsAiModel') && $('wsAiModel').value.trim()) || '';
      if (!ep || !key || !model) { toast('自带密钥模式需填接口地址、API 密钥和模型名', true); return; }
      cfg.endpoint = ep; cfg.apiKey = key; cfg.model = model;
    }
    try {
      await window.api.writeConfig(cfg);
      // 同步设置页输入框，避免两处显示不一致
      if ($('aiMode')) $('aiMode').value = mode;
      if ($('aiEndpoint')) $('aiEndpoint').value = String(cfg.endpoint || '');
      if ($('aiKey')) $('aiKey').value = String(cfg.apiKey || '');
      if ($('aiModel')) $('aiModel').value = String(cfg.model || '');
      try { renderWorkspace(); } catch (e) {}
      wsApiRefreshBase();
      if ($('wsApiSaveHint')) $('wsApiSaveHint').textContent = '已保存 ✓';
      toast('API 配置已保存' + (port !== 8901 ? '；端口改动需重启软件生效' : ''));
    } catch (e) {
      toast('保存失败：' + (e && e.message ? e.message : '未知错误'), true);
    }
  };
  // F133（2026-12-07 23:47，老师要「保存后能测 API 有没有接入成功」）：
  // 真发一次最小请求（不传图、只让 AI 回 OK），成功/失败原因都明确显示，不是只测配置写没写盘。
  if ($('btnWsApiTest')) $('btnWsApiTest').onclick = async () => {
    const hint = $('wsApiTestResult');
    const setHint = (text, bad) => {
      if (!hint) return;
      hint.textContent = text;
      hint.classList.toggle('api-test-bad', !!bad);
      hint.classList.toggle('api-test-ok', !bad);
    };
    const mode = ($('wsAiMode') && $('wsAiMode').value) || 'wbproxy';
    if (mode === 'wbproxy') { setHint('当前是 WorkBuddy 代理模式（免密钥），无需测试自带密钥；要测请先切到「自带密钥」。', true); return; }
    // 读面板当前填的值（未保存也能测）；workbuddy 模式复用设置页已配置模型。
    let ai;
    if (mode === 'workbuddy') {
      ai = getAiParams();
      if (!ai.endpoint || !ai.apiKey || !ai.model) { setHint('未读取到 WorkBuddy 模型，请先在设置里添加或改用自带密钥。', true); return; }
    } else {
      ai = {
        endpoint: ($('wsAiEndpoint') && $('wsAiEndpoint').value.trim()) || String(cfg.endpoint || ''),
        apiKey: ($('wsAiKey') && $('wsAiKey').value.trim()) || String(cfg.apiKey || ''),
        model: ($('wsAiModel') && $('wsAiModel').value.trim()) || String(cfg.model || '')
      };
      if (!ai.endpoint || !ai.apiKey || !ai.model) { setHint('请先填接口地址、API 密钥和模型名（自带密钥模式三项必填）。', true); return; }
    }
    setHint('正在测试连接（真发一次请求，仅回 OK）…', false);
    try {
      const r = await window.api.aiScore({ images: [], prompt: '连接测试，请只回复 OK。', ai });
      if (r && r.ok) {
        const answer = String(r.answer || '').slice(0, 60);
        setHint(`连接成功 ✓　端点：${ai.endpoint}　模型：${ai.model}　AI 回复：${answer || '（空回复）'}`, false);
        toast('API 连接成功');
      } else {
        const err = String((r && r.error) || '未知错误');
        setHint(`连接失败：${err}（常见原因：网络不通/密钥错/模型名不对/该模型不支持纯文本）`, true);
        toast('API 连接失败：' + err, true);
      }
    } catch (e) {
      const err = (e && e.message) || String(e);
      setHint(`连接失败：${err}`, true);
      toast('API 连接失败：' + err, true);
    }
  };
  if ($('btnWsApiClose')) $('btnWsApiClose').onclick = () => { if ($('wsApiPanel')) $('wsApiPanel').hidden = true; };
  if ($('btnWsApiCopy')) $('btnWsApiCopy').onclick = async () => {
    const port = Number((cfg && cfg.apiPort) || 8901);
    const text = [
      'AI阅卷工作台 通用 API 入口',
      '地址: http://127.0.0.1:' + port,
      '（apiPort 可配；apiToken 可选，配了在 header 带 x-api-token）',
      'GET /api/status  软件当前状态(task-state+进度)',
      'GET /api/batch   分批状态',
      'GET /api/queue/:lane  某路待判队列',
      'POST /api/resume  触发握手(写带seq的wake-main.flag)',
      'POST /api/config/batch  body {"batchSize":400}（0=不分批）',
      '说明: 内部只调现成逻辑，判分/录入/优化策略原样保留'
    ].join('\n');
    try { const r = await window.api.copyText(text); toast(r && r.ok ? 'API 说明已复制' : '复制失败', !(r && r.ok)); } catch (e) { toast('复制失败', true); }
  };

  // ===== F132 API 内置判分 worker（v408 集成）=====
  // 只替换「判分岗位」：内置 8 路并发 AI 顶替 WorkBuddy 子代理；引擎/闸门一行不改。
  // 复用当前主线已有的 getAiParams / recordImage / parseAiAnswer / buildReferenceMaterials /
  // buildPrompt / window.api.aiScore / offlinePoll——这些函数在两版都在，无需重写。
  let apiJudgeTimer = null;
  let apiJudgeBusy = false;
  const apiJudgeInFlight = new Set();
  let apiJudgeJudged = 0;
  let apiJudgeFailStreak = 0;
  let apiJudgeLastError = '';
  async function apiJudgeTick() {
    if (!apiAutoMode || apiAutoStop) return;
    // 心跳常刷：让引擎认为 8 路在线，否则 offlineLanesDead() 判「全掉线」→
    // offlineStep 走 deadLong 兜底把卷交回老师，全自动就断。暂停时也刷。
    try { await window.api.apiJudgeHeartbeat({ judged: apiJudgeJudged }); } catch (e) {}
    if (apiAutoPaused || apiJudgeBusy) return;
    apiJudgeBusy = true;
    try {
      let pend = null;
      try { pend = await window.api.apiJudgePending(); } catch (e) { return; }
      if (!pend || !pend.ok || !pend.items || !pend.items.length) return;
      const lanes = Math.max(1, Number(pend.lanes) || offlineLanesN());
      // 8 路并行：每路同时取一份在判，正在判的卷号跳过防重复。
      const pick = [];
      const laneUsed = new Set();
      for (const t of pend.items) {
        const no = String(t.no);
        if (apiJudgeInFlight.has(no) || laneUsed.has(t.lane)) continue;
        laneUsed.add(t.lane);
        apiJudgeInFlight.add(no);
        pick.push(t);
        if (pick.length >= lanes) break;
      }
      if (!pick.length) return;
      const refs = buildReferenceMaterials();
      const ai = getAiParams();
      const results = await Promise.all(pick.map(async (t) => {
        const no = String(t.no);
        try {
          const img = await recordImage({ no }, pend.sid);
          if (!img) return { t, ok: false };
          const ans = await window.api.aiScore({
            images: [img, ...refs.images],
            prompt: buildPrompt({ title: t.paperTitle || '', fullScore: Number(t.maxScore) || cfg.maxScore }, refs.text),
            ai
          });
          if (!ans || !ans.ok) return { t, ok: false, err: (ans && ans.error) || 'AI 请求失败' };
          const p = parseAiAnswer(ans.answer);
          return { t, ok: true, item: {
            lane: t.lane, no,
            score: p.hard ? null : p.score,
            decidable: !p.hard,
            why: p.reason || '',
            points: p.points || [],
            annotations: p.annotations || []
          } };
        } catch (e) {
          return { t, ok: false, err: (e && e.message) || String(e) };
        }
      }));
      const items = [];
      let failed = 0, lastErr = '';
      for (const r of results) {
        if (r.ok) items.push(r.item);
        else { failed++; lastErr = r.err || lastErr; }
        apiJudgeInFlight.delete(String(r.t.no));
      }
      if (items.length) {
        // 写各路 result.jsonl；引擎 offline-poll 幂等落库。判不了写 undecided→难卷卡，
        // 老师定分（难卷退避+人工确认原样保留）。
        try { await window.api.apiJudgeSubmit({ items }); } catch (e) {}
        apiJudgeJudged += items.length;
        try { await window.api.offlinePoll(); } catch (e) {}   // 立刻落库，腾出 8 路缓冲
        apiJudgeFailStreak = 0;
        apiJudgeLastError = '';
      }
      if (failed) {
        // 网络/密钥错误不写成「判不了」，下轮自动重试，避免把接口故障伪装成难卷。
        apiJudgeFailStreak++;
        apiJudgeLastError = lastErr || '部分卷判分失败';
        await sleep(Math.min(6000, 600 * apiJudgeFailStreak));
      }
    } finally {
      apiJudgeBusy = false;
    }
  }
  function apiJudgeStart() {
    if (apiJudgeTimer) return;
    apiJudgeInFlight.clear();
    apiJudgeJudged = 0; apiJudgeFailStreak = 0; apiJudgeLastError = '';
    apiJudgeTimer = setInterval(() => { apiJudgeTick().catch(() => {}); }, 500);
    apiJudgeTick().catch(() => {});
  }
  function apiJudgeStop() {
    if (apiJudgeTimer) { clearInterval(apiJudgeTimer); apiJudgeTimer = null; }
    apiJudgeInFlight.clear();
  }

  // API 独立入口：自带密钥 + 8 路引擎全策略；和 WB 主按钮并行、互不干扰。
  async function apiStartGrading() {
    if (!$('wsApiStartHint')) return;
    $('wsApiStartHint').textContent = '';
    // F136：先把待触发的自动保存 flush 掉——老师刚输完密钥就点开始，防抖还没写盘，
    // 这里清掉定时器并立即存一次，确保 worker 起来时 cfg 里是最新密钥。
    if (wsApiSaveTimer) { clearTimeout(wsApiSaveTimer); wsApiSaveTimer = null; }
    await wsApiAutoSave();
    const mode = (cfg && cfg.aiMode) || 'wbproxy';
    if (mode === 'wbproxy') {
      if ($('wsApiStartHint')) $('wsApiStartHint').textContent = '当前是 WorkBuddy 代理模式，请先把「AI 模式」切到「自带密钥」或「DeepSeek」并保存，再用 API 开始。';
      toast('自带密钥/DeepSeek 模式才能不依赖 WorkBuddy 全自动批改，请先切换 AI 模式', true);
      return;
    }
    // 8 路引擎是全策略载体，API 必须开着：startGrading 会 collectConfig() 重读，先同步。
    if (!cfg.offline) cfg.offline = {};
    cfg.offline.enabled = true;
    if ($('offlineOn')) $('offlineOn').checked = true;
    if ($('wsAiMode') && isKeyedMode($('wsAiMode').value)) {   // F135：own / deepseek 都收面板值
      cfg.aiMode = ($('wsAiMode').value === 'deepseek') ? 'deepseek' : 'own';
      if ($('wsAiEndpoint')) cfg.endpoint = $('wsAiEndpoint').value.trim();
      if ($('wsAiKey')) cfg.apiKey = $('wsAiKey').value.trim();
      if ($('wsAiModel')) cfg.model = $('wsAiModel').value.trim();
    }
    if ($('aiMode')) $('aiMode').value = String(cfg.aiMode || 'wbproxy');
    if ($('aiEndpoint')) $('aiEndpoint').value = String(cfg.endpoint || '');
    if ($('aiKey')) $('aiKey').value = String(cfg.apiKey || '');
    if ($('aiModel')) $('aiModel').value = String(cfg.model || '');
    try { await window.api.writeConfig(cfg); } catch (e) {}
    // 归档/已完成会话不能直接续跑，自动新建一份。
    if (!currentSession || (currentView && (currentView.archived || currentView.phase === 'done'))) {
      const r = await window.api.sessionNew({ config: cfg, rubric: cfg.rubric });
      if (!r.ok) { toast(r.error || '新建任务失败', true); return; }
      currentSession = r.session;
      currentView = r.view;
    }
    siteAwaitTeacherStart = false;
    siteRecovering = false;
    siteHardSilent = true;
    try { await window.api.siteSetSilent(true); } catch (e) {}
    try { await window.api.siteHideWindow(); } catch (e) {}
    switchView('dashboard');
    renderSession();
    apiAutoMode = true;
    apiAutoPaused = false;
    apiAutoStop = false;
    // F153：API 模式点「用 API 开始批改」= 授权全程（含尾卷）——写 batch3-start.flag，
    // 否则 offlineStep 到尾卷点会被 F119 的 WB 第三批闸门挡住（老师不点核对就进不了尾卷）。
    // API 没有 WB 主控要唤醒，这个 flag 只是软件侧放行闸门。
    try { await window.api.batch3MarkStart(); } catch (e) {}
    // F144：持久化运行状态——软件重启后据此自动续跑（带 sessionId 防旧 flag 误配新会话）
    try { await window.api.apiRunMark({ sessionId: currentSession && currentSession.id ? String(currentSession.id) : '', aiMode: String(cfg.aiMode || '') }); } catch (e) {}
    if ($('wsApiRunPanel')) $('wsApiRunPanel').hidden = false;
    apiJudgeStart();                       // 内置 8 路并发判分执行体
    if (!apiStatusTimer) apiStatusTimer = setInterval(apiRefreshStatus, 1500);
    apiSyncControlButtons();
    await apiRefreshStatus();
    await startGrading();                  // 主循环：过卷/派活/回评/闸门/尾卷全策略
    if ($('wsApiStartHint')) $('wsApiStartHint').textContent = '已启动：8 路并发 AI 判分已接管；抽检/难卷/尾卷仍由你确认。';
  }
  let apiStatusTimer = null;
  let apiOfflineSnapshot = null;
  // running 只表示循环还在守候，不等于子代理还在判分。机器队列清空后，剩下的
  // 老师定分、尾卷确认是人工环节；界面必须分开说，不能叫“子代理判分中”。
  function offlineAwaitingTeacher() {
    if (!offlineOn() || !running || !currentSession || currentSession.archived || !currentView) return false;
    const cv = canonicalView(currentView);
    return !cv.collecting && Number(cv.queued) === 0 && Number(cv.awaitingRescore) === 0
      && Number(cv.todo) > 0 && (Number(cv.awaitingTeacher) > 0 || Number(cv.tailPending) > 0);
  }
  function machineActivityText(cv, onlineActiveN) {
    const queued = Math.max(0, Number(cv && cv.queued) || 0);
    const rescoring = Math.max(0, Number(cv && cv.awaitingRescore) || 0);
    if (queued > 0) {
      const online = Math.max(0, Number(onlineActiveN) || 0);
      return (online > 0 ? `AI 判分中 · ${online} 路在线` : '等待子代理判分')
        + (rescoring > 0 ? ` · 另有 ${rescoring} 份待回写` : '');
    }
    return rescoring > 0 ? `AI 已判完 · 正在回写真分 · 待回写 ${rescoring} 份` : '';
  }
  function apiSyncControlButtons() {
    const pause = $('btnWsApiPause');
    const stop = $('btnWsApiStop');
    const cv = canonicalView(currentView || {});
    const laneInfo = apiOfflineSnapshot || {};
    const activeLanesN = Number(laneInfo.activeLanes) || 0;
    const onlineActiveN = Number(laneInfo.onlineActive) || 0;
    const offlineMachineLeft = !!offlineOn() && (Number(cv.queued) > 0 || Number(cv.awaitingRescore) > 0);
    // F156：暂停/结束两种模式共用——批改中（running）就可用，不限 API 模式
    const active = !!running;
    // F313：收集期只过卷下载、没派子代理判分——暂停/结束"批改"按钮无意义，隐藏掉
    const feeding = collectFirstOn() && currentView && !currentView.archived && currentView.phase !== 'done';
    const teacherTurn = offlineAwaitingTeacher() && !apiAutoPaused;
    let headText = 'API 批改运行中';
    if (feeding) headText = '过卷收集运行中';
    else if (apiAutoPaused) headText = '批改已暂停';
    else if (teacherTurn) headText = '机器批改已结束 · 等你核对下一步';
    else if (cv.todo === 0) headText = '本轮批改已完成';
    else if (offlineMachineLeft) headText = machineActivityText(cv, onlineActiveN);
    else if (apiAutoMode && cv.todo > 0) headText = 'API 批改运行中';
    else if (offlineOn() && cv.todo > 0) headText = '机器批改已结束 · 待人工处理';
    const head = $('apiRunHead'); if (head) head.textContent = headText;
    const dPause = $('btnDashApiPause'), dStop = $('btnDashApiStop');
    if (dPause) dPause.hidden = !!feeding || teacherTurn;
    if (dStop) dStop.hidden = !!feeding;
    if (pause) pause.hidden = !!feeding || teacherTurn;   // 第4步面板那个也藏
    if (stop) stop.hidden = !!feeding;
    if (pause) {
      pause.textContent = apiAutoPaused ? '继续批改' : '暂停批改';
      pause.disabled = !active;
      pause.classList.toggle('paused', !!apiAutoPaused);
    }
    if (stop) stop.disabled = !active;
    // F142/F156：工作台常驻控制条——WB/API 两种模式批改时都可见
    const bar = $('apiControlBar');
    if (bar) {
      bar.hidden = !running;
      bar.classList.toggle('paused', !!apiAutoPaused || teacherTurn);
      const dp = $('btnDashApiPause');
      if (dp) { dp.textContent = apiAutoPaused ? '继续批改' : '暂停批改'; dp.disabled = !active; }
      const ds = $('btnDashApiStop'); if (ds) ds.disabled = !active;
      const dot = $('apiRunDot');
      if (dot) dot.style.background = (apiAutoPaused || teacherTurn) ? '#f59e0b' : '#22c55e';
      const st = $('apiRunStatus');
      if (st) st.textContent = !active ? '已停止'
        : (feeding ? '收集过卷中 · 只下载原卷不判分 · 还没派子代理'
          : (apiAutoPaused ? '已暂停（不再判新卷、不再过卷）'
            : (teacherTurn ? `机器批改已结束 · 待老师定分 ${Number(cv.awaitingTeacher) || 0} 份、待确认尾卷 ${Number(cv.tailPending) || 0} 份`
              : (cv.todo === 0 ? `本轮批改已完成 · AI 写回真分 ${cv.speedDone}/${cv.total} 份`
                : (offlineMachineLeft ? machineActivityText(cv, onlineActiveN)
                  : (apiAutoMode ? `API 批改中 · 内置 AI 已判 ${apiJudgeJudged} 份`
                    : (offlineOn() ? `机器批改已结束 · 待人工处理 ${cv.todo} 份` : 'WB 批改中 · WorkBuddy 子代理判分中')))))));
    }
  }
  async function apiRefreshStatus() {
    const box = $('wsApiStatusText');
    // F142：即使第4步状态框不存在（老师已在工作台）也要刷新控制条
    apiSyncControlButtons();
    let laneLine = '';
    try {
      const st = await window.api.offlineStatus();
      const ls = (st && st.laneState) || [];
      apiOfflineSnapshot = (st && st.ok) ? st : null;
      apiSyncControlButtons();
      const cv = canonicalView(currentView || {});
      const active = st && st.ok ? Number(st.activeLanes) || 0 : 0;
      const online = st && st.ok ? Number(st.onlineActive) || 0 : 0;
      if (st && st.aiRubric && st.aiRubric.pending) {
        laneLine = 'AI 主控正在核对原始答案，整理本题标准答案与评分要点；收到后自动重建8路清单';
      } else if (Number(cv.queued) > 0) {
        laneLine = active > 0
          ? `离线 ${active} 路有AI活 · ${online}/${active} 路在线 · 待AI判 ${cv.queued} 份`
          : `离线 ${Number(st && st.lanes) || 8} 路 · 当前无子代理在线 · 待AI判 ${cv.queued} 份`;
      } else if (Number(cv.awaitingRescore) > 0) {
        laneLine = `AI 已判完 · 待回写 ${cv.awaitingRescore} 份`;
      } else {
        laneLine = `离线 ${Number(st && st.lanes) || 8} 路 · AI 队列空`;
      }
      if (apiAutoMode && apiJudgeJudged > 0) laneLine += ` · 内置 AI 已判 ${apiJudgeJudged} 份`;
    } catch (e) {}
    try {
      const port = Number((cfg && cfg.apiPort) || 8901);
      const token = String((cfg && cfg.apiToken) || '');
      const headers = token ? { 'x-api-token': token } : {};
      const r = await fetch('http://127.0.0.1:' + port + '/api/status', { headers });
      const j = await r.json();
      const p = (j && j.progress) || {};
      const t = (j && j.taskState) || {};
      const cv = t.canonical || canonicalView(currentView || {});
      const laneNow = apiOfflineSnapshot || {};
      const onlineNow = Number(laneNow.onlineActive) || 0;
      const pendingAiNow = !!(laneNow.aiRubric && laneNow.aiRubric.pending);
      const machineNow = !!offlineOn() && (Number(cv.queued) > 0 || Number(cv.awaitingRescore) > 0);
      let statusNow = 'API 批改运行中';
      if (pendingAiNow && !apiAutoPaused) statusNow = 'AI 主控正在整理标准答案与评分要点';
      else if (!running) statusNow = '已停止';
      else if (apiAutoPaused) statusNow = '已暂停';
      else if (offlineAwaitingTeacher()) statusNow = '机器批改已结束 · 待人工核对';
      else if (cv.todo === 0) statusNow = '本轮批改已完成';
      else if (machineNow) statusNow = machineActivityText(cv, onlineNow);
      else if (offlineOn() && cv.todo > 0) statusNow = '机器批改已结束 · 待人工处理';
      const head = [
        '状态：' + statusNow,
        `进度：已批改 ${cv.finalDone || 0}/${cv.total || 0} 份 · 待批改 ${cv.todo || 0} 份 · 阶段：${cv.statusLabel || p.phase || '-'}`,
        `机器队列：待AI判 ${cv.queued || 0} 份 · 待回写 ${cv.awaitingRescore || 0} 份 · AI 已写回真分 ${cv.speedDone || 0} 份`,
        `人工待办：待老师定分 ${cv.awaitingTeacher || 0} 份 · 待确认尾卷 ${cv.tailPending || 0} 份`,
        `过卷参考：网站已阅 ${cv.passed || 0}/${cv.total || 0} 份（不等于最终已批改分数）`,
        laneLine,
        apiJudgeLastError ? `判分异常：${apiJudgeLastError}（网络/密钥问题，恢复后自动重试）` : ''
      ].filter(Boolean).join('\n');
      if (box) box.textContent = head + '\n\n' + JSON.stringify(j, null, 2);
      // F142/F156：工作台状态条也更新进度（WB 模式没有内置 AI 判分计数，只显示已交）
      const dashSt = $('apiRunStatus');
      if (dashSt && !apiAutoPaused && running) {
        // 与 offlineStatus 共用同一份 canonical 文案；旧 p.done/p.todo 仅留在下方原始 JSON。
        apiSyncControlButtons();
      }
    } catch (e) {
      if (box) box.textContent = '读取状态失败：' + (e && e.message ? e.message : String(e));
    }
  }
  // F156：控制条显隐不依赖 API 启动路径——WB 模式点开始时也要出现暂停/结束。
  // 每 1.5 秒轻量同步一次（函数只在 bindAll 作用域内、DOM 更新开销极小）。
  setInterval(() => { apiSyncControlButtons(); }, 1500);
  // F330：静态判分期独立录入定时器——子代理写 result.jsonl 后，软件每5秒自动录入，
  // 不依赖 running/start.flag/主控派活（静态判分期这些旧派活机制全部作废）。
  // offlinePoll 本身幂等（按卷号去重），多录无害，所以只判"有会话、非归档、非done"。
  let _staticBatchChecked = false;
  registerStageJob({
    name: 'offlineBackground',
    intervalMs: 5000,
    // 收集/判分照常运行。二评待收（recheckTodo>0）时 pipelineStageName 会先返回
    // 'recheck'，但老师已经定分并排队的真分仍必须走回写看门狗；否则“复核 1 份”
    // 会把待回写队列无限挡住。run 内已有 !running / 暂停 / 尾卷独占站点等安全闸门。
    when: () => {
      const stage = pipelineStageName();
      if (stage === 'collect' || stage === 'grade') return true;
      if (stage !== 'recheck') return false;
      const off = (currentView && currentView.offline) || {};
      return !!currentSession && !running && !apiAutoPaused
        && !tailStageOwnsSite() && offlineOn() && Number(off.graded || 0) > 0;
    },
    run: async () => {
    try {
      const v = currentView || {};
      if (!currentSession || v.archived || v.phase === 'done') return;
      // 收集满但仍未进静态判分期（例如旧会话/中途重启）→ 进入 dispatched/ready 后再自动补建一次；
      // 收集期先不建，此时 collectPrepareDispatch 还没生成 pool/index.jsonl，建只会报"索引空"。
      const staticStage = collectDispatched() || collectReady() || v.phase === 'done';
      if (!_staticBatchChecked && staticStage && (Number(v.passed) || 0) > 0) {
        _staticBatchChecked = true;
        try { await window.api.gradeBuildStaticBatches(); } catch (e) {}
      }
      // F351：先把"假成功"卷(有真分但没回评时间戳)退回 graded，让下面的回评看门狗重新写网站。
      // 只捞 rescored 且无 offlineRescoredAt 的，退回后变 graded 就不会再被捞——天然幂等。
      try {
        if (window.api.offlineRescueFake) {
          const rescue = await window.api.offlineRescueFake();
          if (rescue && (rescue.fixed || rescue.recovered)) {
            try { window.api.tailDiagWrite('rescue-fake-submitted', { fixed: rescue.fixed, recovered: rescue.recovered, skipped: rescue.skipped }); } catch (e) {}
            if (rescue.fixed) toast(`发现 ${rescue.fixed} 份"假成功"卷（分没写进网站），正在重新回评补写`, false, 5000);
            if (rescue.recovered) {
              toast(`已恢复 ${rescue.recovered} 份尾卷的“已提交”状态（有当时提交回读证据），无需重交`, false, 5000);
              try { await refreshSession(); } catch (e) {}
            }
          }
        }
      } catch (e) {}
      await window.api.offlinePoll();
      // F338（照搬二评 watchRecheckResults）：回评写网站也由独立看门狗驱动，不依赖 running/
      // start.flag/心跳。静态模式 running=false 时主循环不跑回评 → graded 堆积但 rescored 卡住。
      // 回评写网站由独立看门狗驱动；只在主循环没在跑（静态判分/整轮停等）时兜底。
      // 主循环 running 时由它独占录分：否则看门狗先拿到锁，主循环下一轮会拿到 busy，
      // 旧代码把 busy 当“中断”并 restoreMarkingView()，等于每 5 秒把老师从回评记录踢回阅卷页。
      if (!running && !apiAutoPaused && !tailStageOwnsSite() && !writebackQuarantineOf(currentView)) {
        let plan = null;
        try { plan = await window.api.offlineRescorePlan(); } catch (e) {}
        if (plan && plan.ok && !(plan.quarantineCount > 0) && Array.isArray(plan.items) && plan.items.length) {
          await offlineRescoreBatch(Math.min(16, plan.items.length));
        }
      }
    } catch (e) {}
    }
  });
  // F142：暂停/结束抽成共用函数，第4步面板和工作台控制条两个入口同一套逻辑
  function apiTogglePause() {
    // F156：WB/API 两种模式都能暂停（原来限 apiAutoMode，WB 模式点了没反应）
    if (!running) { toast('当前没有正在运行的批改'); return; }
    apiAutoPaused = !apiAutoPaused;
    apiSyncControlButtons();
    toast(apiAutoPaused ? '已暂停：不再判新卷、不再过卷；抽检/难卷/尾卷确认后可继续' : '已继续批改', false, 6000);
    apiRefreshStatus();
  }
  function apiStop() {
    // F156：WB/API 两种模式都能结束批改
    if (!running) { toast('当前没有正在运行的批改'); return; }
    apiAutoStop = true;
    apiAutoPaused = false;
    apiJudgeStop();
    apiAutoMode = false;   // 复位，避免残留 stop 标志影响后续 WB 主路径
    try { window.api.apiRunClear(); } catch (e) {}   // F144：老师主动结束，不再自动续跑
    apiSyncControlButtons();
    toast('正在结束：这一份交完后干净停止，进度已保留', false, 6000);
    apiRefreshStatus();
  }
  if ($('btnWsApiStart')) $('btnWsApiStart').onclick = apiStartGrading;
  if ($('btnWsApiStatus')) $('btnWsApiStatus').onclick = apiRefreshStatus;
  if ($('btnWsApiPause')) $('btnWsApiPause').onclick = apiTogglePause;
  if ($('btnWsApiStop')) $('btnWsApiStop').onclick = apiStop;
  if ($('btnDashApiPause')) $('btnDashApiPause').onclick = apiTogglePause;
  if ($('btnDashApiStop')) $('btnDashApiStop').onclick = apiStop;
  if ($('btnDashApiStatus')) $('btnDashApiStatus').onclick = apiRefreshStatus;
  if ($('btnWsApiRunClose')) $('btnWsApiRunClose').onclick = () => { if ($('wsApiRunPanel')) $('wsApiRunPanel').hidden = true; };
  // F144：给 init() 用的恢复回调——这些 worker/控制条函数都在 bindAll 作用域内，
  // init 外部无法直接调用，挂到 window 上由 init 触发。
  // F146：API 模式批改中定期把已判卷的 annotations 回填到红框路文件——
  // 内置 worker 没有红框子代理，不补的话核对页永远没框。backfill 幂等去重，开销很小。
  // F156/F155b：回填定时器两种模式都跑——WB 模式也需要补理由
  setInterval(async () => {
    if (!running || document.hidden) return;
    try { await window.api.apiAnnotateBackfill(); } catch (e) {}
    // F155b：补「有分但理由空/占位」的历史卷（修复落库前写的），幂等
    try { await window.api.apiReasonBackfill(); } catch (e) {}
  }, 5000);
  // F149：API 模式内置 AI 分类 worker——岗位保留（同类卷照常产出），WB 分类子代理去掉。
  // 每 8 秒一批（20 份），看图按得分点/写法分组，写 classify/result.jsonl（消费链原样）。
  // 图片绑定失败（错配邻卷）的结果已被主进程拒绝，不入账、不重派主控。
  // 用同一名 AI 分类 worker 临时承担“同类卷复核”：只看被拒的原卷与标准，
  // 独立重判后交回主进程按原评分契约、原图哈希校验并正常入账。
  async function recoverBindingRecheck(b) {
    const ai = getAiParams();
    if (!b || !b.image || !(ai.mode === 'wbproxy' || (ai.endpoint && ai.apiKey && ai.model))) return;
    const refs = buildReferenceMaterials();
    const prompt = [
      '你是同类卷复核助手。有一份评分结论被图片绑定校验拒绝：它引用了相邻学生的理由，不能作为这份卷的分数。',
      '请只依据下面这一张原卷图和评分标准，独立逐点重新判分；不要猜测旧结论，也不要把其他卷的答案或分数带进来。',
      '必须逐空对位：每个得分点只认写在对应空位中的答案，别处出现相同词句不得挪分；每点写学生实际写了什么及得分/不得分依据。',
      '看不清或无法唯一确定时 hard=true、score=null，不要猜；合法时 points 每项须给 id、max、got、why，got合计必须等于score。',
      'annotations按老师标准绘制非零得分点红框，给point和label；无把握可空数组。',
      buildPrompt({ title: '错配结果被拒，同类卷复核重新独立判分' }, refs.text),
      '只返回 buildPrompt 要求的严格 JSON 对象，不要 Markdown。'
    ].join('\n');
    let parsed = null;
    try {
      const ans = await window.api.aiScore({ images: [b.image, ...refs.images], prompt, ai });
      if (ans && ans.ok) parsed = parseAiAnswer(ans.answer);
    } catch (e) {}
    const r = await window.api.bindingRecheckSubmit({
      id: b.id, no: b.no, score: parsed && !parsed.hard ? parsed.score : null, reason: parsed ? parsed.reason : '',
      points: parsed ? parsed.points : [], annotations: parsed ? parsed.annotations : [], hard: !!(parsed && parsed.hard)
    });
    if (r && r.ok && r.accepted) {
      await refreshStats(true);
      // 后台刷新后更新界面结论；不是教师操作，不给老师弹新任务。
    } else if (r && Number(r.attempts) >= 3) {
      await refreshStats(true);
    }
  }
  let classifyBusy = false;
  setInterval(async () => {
    if (classifyBusy) return;
    // WorkBuddy 代理模式不需要软件自己跑常规分类，但被拒的错配卷必须也能
    // 自动重新判：只轮询错配复核队列，不启动普通分类/判分，也不碰其他任务。
    if (!apiAutoMode && !(cfg && cfg.aiMode === 'wbproxy')) return;
    classifyBusy = true;
    try {
      if (!apiAutoMode) {
        const rb = await window.api.bindingRecheckTask();
        if (rb && rb.ok && rb.binding) await recoverBindingRecheck(rb.binding);
        return;
      }
      const task = await window.api.classifyAiTask({ cap: 20 });
      if (task && task.ok && task.binding) {
        try { await recoverBindingRecheck(task.binding); } catch (e) {}
      }
      // 错配复核不依赖主批改还在运行、也不依赖窗口可见：即使最后一批才被拒、
      // 主批已完成或窗口最小化，也让同一个 worker 把错卷重判完再停。
      // 普通分类/判分仍必须等老师开始并保持运行；暂停时也不接新分类活。
      if (!running || document.hidden || apiAutoPaused) return;
      if (!task || !task.ok || !task.items || !task.items.length) {
        // 没有待分卷也要刷心跳（节点判据要用到）
        if (task && task.ok) await window.api.classifyAiHeartbeat();
        return;
      }
      const ai = getAiParams();
      if (!ai.endpoint || !ai.apiKey || !ai.model) return;
      const caseText = (task.cases || []).map(c => `判例点${c.pointId || '?'}：${c.match}（${c.why}）`).join('\n').slice(0, 2500);
      const prompt = [
        // F152：口径和 WB 分类子代理 instruction 逐条对齐——尤其「coarse 是软件粗分建议、
        // 归属可能不准，必须逐张看原卷图确认或修正」，不能盲信粗分（老师 12-03 22:47 定）。
        '你是我的【同类卷分类子代理】。你不登录、不操作阅卷网站，也不改任何分数。',
        '判「同类」的标准是**同一个根因 / 同一个得分点上的同类失误**，不是分数相同、不是措辞相似。一份卷可以在多组里出现；不要把不同根因硬塞进同一组。',
        '【关于 coarse 软件粗分】coarse 是软件本地粗分的**预处理建议**（得分点 section / 写法 groupKey / 该点得分 / 样例文字），归属可能不准。你要做的是：**逐张看本批原卷图，确认或修正它**——归属对了沿用、错了按你看到的真实得分点和写法重分组。每一卷都必须给出分组结果，不许漏卷。粗分做预处理更快，你看图把关保证准确（老师 12-03 22:47 定）。',
        '【难卷】hardPaper=true 的是难卷（涂改/字迹看不清），**单独成组**，绝不和普通卷归到一组；难卷分只在本组内当判例，不套到普通卷（老师 12-03 22:10 定）。',
        '【空白/看不清】空白卷、图像打不开的卷、没有结构化得分点的卷不要分组。',
        '【矛盾】同组 nos 在同一得分点上出现不同 score（同写法 0 分和 1 分混在一起）就是矛盾：这组单独列出、在 why 里说明「同写法不同分待复核」，软件会转看图复核。',
        '【老师判例与口径（最优先）】\n' + (caseText || '（无）'),
        '@@PAPERS@@',
        '严格只输出 JSON 数组，不要 markdown、不要解释：[{"seedNo":"卷号","nos":["卷号1","卷号2"],"pointIds":["得分点1"],"why":"同一根因，60字内","rule":{"pointId":"得分点1","max":2,"got":0,"match":"同写法标签20字内","why":"按评分标准这样判，AI暂定"},"conflict":{"items":[{"no":"卷号","state":"same|changed|undecided","score":0或1或null,"why":"40字内"}]}}]',
        'nos 至少 2 个；pointIds 没有明确得分点写空数组；why 不要复述学生原话；无法归组的卷不要写进任何组。',
        'rule：每组同写法同分、且组里没有老师意见/教师定分时写一张 AI 暂定口径卡（pointId/max/got/match/why），供评分路复用；同组不同分或组里有老师意见就不要写 rule。',
        'conflict：只有当同组 nos 在同一得分点上出现不同分（矛盾）时才写，逐份给 state/score/why；没有矛盾就不要写 conflict 字段。'
      ].join('\n');
      // 一次只带少量图（20 份全带图 token 大）：分批 5 份一组调 AI
      for (let i = 0; i < task.items.length; i += 5) {
        const slice = task.items.slice(i, i + 5);
        const idxs = slice.map((_, j) => i + j);
        const subPrompt = prompt.replace('@@PAPERS@@',
          '【本批答卷（本次只看这几份，必须逐张看原卷图确认/修正粗分）】\n' + slice.map((it, j) => {
            const coarse = it.coarse ? `软件粗分建议：${it.coarse.sectionName}/${it.coarse.groupKey} 该点${it.coarse.pointScore}分 例：${it.coarse.sampleText || ''}` : '';
            return `#${j + 1} 卷号=${it.no} 得分=${it.score} 得分点=[${(it.points || []).map(p => `${p.id}:${p.got}/${p.max}`).join(' ')}] 理由=${it.reason}${it.opinion ? ' 老师意见=' + it.opinion : ''}${it.hardPaper ? ' [难卷单独成组]' : ''} ${coarse}`;
          }).join('\n'));
        const imgs = slice.map(x => x.image).filter(Boolean).slice(0, 5);
        const ans = await window.api.aiScore({ images: imgs, prompt: subPrompt, ai });
        if (!ans || !ans.ok) continue;
        const m = String(ans.answer || '').match(/\[[\s\S]*\]/);
        if (!m) continue;
        let groups = [];
        try { groups = JSON.parse(m[0]); } catch (e) { continue; }
        // 卷号白名单：AI 只能分本批的卷，不许编卷号
        const allow = new Set(slice.map(x => String(x.no)));
        groups = groups.filter(g => g && allow.has(String(g.seedNo)) && Array.isArray(g.nos) && g.nos.length >= 2 && g.nos.every(n => allow.has(String(n))));
        if (groups.length) {
          await window.api.classifyAiResult({ groups, at: task.at });
          // F152：和 WB 一致——AI 暂定口径卡（评分路复用）+ 矛盾组看图复核结论
          const rules = [], conflicts = [];
          for (const g of groups) {
            if (g.rule && g.rule.pointId && g.rule.match) {
              rules.push({ ...g.rule, nos: g.nos });
            }
            if (g.conflict && Array.isArray(g.conflict.items) && g.conflict.items.length) {
              conflicts.push({ seedNo: g.seedNo, nos: g.nos, pointIds: g.pointIds || [], why: g.why, items: g.conflict.items });
            }
          }
          if (rules.length) { try { await window.api.classifyAiRules({ rules, at: task.at }); } catch (e) {} }
          if (conflicts.length) { try { await window.api.classifyAiRecheck({ rows: conflicts, at: task.at }); } catch (e) {} }
        }
      }
      await window.api.classifyAiHeartbeat();
      await refreshStats(true);
    } catch (e) {
    } finally { classifyBusy = false; }
  }, 8000);
  window.__apiResumeFn = async () => {
    apiAutoMode = true; apiAutoPaused = false; apiAutoStop = false;
    // F153：重启续跑同样放行尾卷闸门（API 模式授权全程）
    try { await window.api.batch3MarkStart(); } catch (e) {}
    if ($('wsApiRunPanel')) $('wsApiRunPanel').hidden = false;
    apiSyncControlButtons();
    apiJudgeStart();
    if (!apiStatusTimer) apiStatusTimer = setInterval(apiRefreshStatus, 1500);
    await apiRefreshStatus();
    // 网站/受控窗口可能随软件重启关掉：startGrading 内部会 ensureSiteOpen 自动恢复
    await startGrading();
  };
  // ===== /F132 API 内置判分 worker =====

  // WorkBuddy 收到老师「开始」写 start.flag 后，主进程通知这里直接启动评分循环
  try {
    if (window.api.onWbStartRequested) window.api.onWbStartRequested(async () => {
      if (siteHardSilent) {
        try { await window.api.siteSetSilent(true); } catch (e) {}
        try { await window.api.siteHideWindow(); } catch (e) {}
      }
      // start.flag 可能比第一轮 hello.json 先落盘。先等会话心跳就绪再开循环，
      // 否则 runGradingLoop 的会话闸会把这次启动直接挡掉，老师还得再点一次。
      const ready = await waitForGradeAgent(cfg.aiMode);
      if (!ready.ready) {
        toast(ready.reason + '；已收到开始信号但还没批改，会话就绪后会自动接住', true);
        return;
      }
      await prepareGradingUI();
      toast('已收到 WorkBuddy 开始信号，评分会话已就绪，正在启动批改');
      await runGradingLoop();
    });
  } catch (e) {}
  // 超时后迟到的评分结果：主进程已写进指纹缓存，这里只提醒老师可以接着跑
  try {
    if (window.api.onWbProxyLateResult) window.api.onWbProxyLateResult(() => {
      toast('上一份的结果迟到了，已自动接住；点「继续批改」即可接着跑，不会重评');
    });
  } catch (e) {}
  // 主进程盯到老师点进阅卷页时通知接管，不依赖前端轮询状态
  try {
    if (window.api.onSiteReady) window.api.onSiteReady(async () => {
      try { window.api.tailDiagWrite('F299-onSiteReady', { siteAwaitTeacherStart, newTaskWizard, siteAutoTakeoverDone, wsLoggedIn, siteHardSilent, collecting: collectFirstOn() }); } catch (e) {}
      // F321（老师「是不是跑到回评去了·还是不动」）：收集期过卷每交一份0分→网站换卷→触发onSiteReady。
      // 原来的回调会把 wsLoggedIn=false + finishWorkspaceLogin 重新接管 + 跑进回评(ensureReviewPanel/
      // reconcile)检查，把过卷循环打断、卡在143。收集期换卷是**正常过卷**，不是"新一轮接管"——
      // 这里直接短路：只保持静默隐藏窗口，绝不接管/不碰回评/不改wsLoggedIn。
      if (collectFirstOn() && currentView && !currentView.archived && currentView.phase !== 'done') {
        if (siteHardSilent) { try { await window.api.siteSetSilent(true); } catch (e) {} try { await window.api.siteHideWindow(); } catch (e) {} }
        return;
      }
      // F304 重整：删掉 F300/F303 的"向导期间 return 不接管"闸——老师点开始阅卷进阅卷页
      // 就是要接管、弹确认框；旧页残留由 doNewTask 一进来回任务列表挡掉，这里不设多余闸。
      // 继续任务：进入阅卷页的瞬间就压回后台，连闪一下都不允许
      if (siteHardSilent) {
        try { await window.api.siteSetSilent(true); } catch (e) {}
        try { await window.api.siteHideWindow(); } catch (e) {}
      }
      // watchSiteLogin 可能已经先接管过；第二次进入绝不能再走旧路径弹确认框。
      if (siteAutoTakeoverDone) return;
      // 页面刚跳转可能还没渲染完，重试几次读答题卡
      let r = null;
      for (let i = 0; i < 12; i++) {
        r = await window.api.siteReadPaper();
        if (r && r.ok && (r.no || r.url)) break;
        await new Promise(res => setTimeout(res, 500));
      }
      wsLoggedIn = false; // 新一轮进入阅卷页，允许重新接管弹确认
      if (r && r.ok && (r.no || r.url)) {
        await finishWorkspaceLogin(r, true);
      } else {
        // 导航事件已确认到了阅卷页，即使暂时没读到答题卡也强制接管
        await finishWorkspaceLogin({ ok: true }, true);
      }
    });
  } catch (e) {}
  if ($('btnSiteFloat')) $('btnSiteFloat').onclick = () => openSiteForTeacherView();
  if ($('siteEmbedHide')) $('siteEmbedHide').onclick = () => siteEmbedHideByTeacher();
  // 换网址：清空上一个网址的密码和账号名，只加载新网址的历史账号名与“是否已保存凭据”。
  // 不能只等 blur 的 change：新建任务会清空下拉，重新输入/粘贴网址或由浏览器填值时
  // 也要按当前网址重新载入历史账号，否则账号框看起来还是空的、无法下拉选择。
  let wsUrlHistoryTimer = null;
  if ($('wsSiteUrl')) {
    $('wsSiteUrl').addEventListener('input', () => {
      clearTimeout(wsUrlHistoryTimer);
      wsUrlHistoryTimer = setTimeout(() => { wsOnSiteUrlChanged(); }, 250);
    });
    $('wsSiteUrl').addEventListener('change', () => {
      clearTimeout(wsUrlHistoryTimer);
      wsOnSiteUrlChanged();
    });
  }
  if ($('wsAccount')) {
    $('wsAccount').addEventListener('change', () => { wsUseHistoryAccount(); });
    // 浏览器 datalist 会按输入框已有文字过滤候选：已填入的当前账号会把下拉过滤成只剩它一条。
    // 聚焦时先清空这个“过滤词”并记住，选完或离开时仍为空就恢复，这样点下拉能看到全部历史账号。
    // 同时兜底：网址是程序或浏览器自动填入、没有触发 input/change 时，点账号框也补载历史下拉。
    $('wsAccount').addEventListener('focus', () => {
      const el = $('wsAccount');
      const cur = String(el.value || '').trim();
      if (cur && wsAccountRows.includes(cur)) {
        el.dataset.historyValue = cur;
        el.value = '';
      }
      const u = wsSiteInputValue();
      if (!u || wsAccountRows.length) return;
      wsLoadCredentialAccounts(u).then(rows => {
        if (!wsAccountRows.length) return;
        wsSetCredHint('该网址有历史账号：请在下拉中选择。首次使用新账号或修改密码时，请填写密码');
      }).catch(() => {});
    });
    $('wsAccount').addEventListener('blur', () => {
      const el = $('wsAccount');
      const remembered = el.dataset.historyValue || '';
      if (!String(el.value || '').trim() && remembered) el.value = remembered;
      delete el.dataset.historyValue;
    });
  }
  // 两个上传框：题目(original) / 评分标准(rubric)
  [['wsDropQuestion', 'wsFileInputQuestion', 'original'], ['wsDropRubric', 'wsFileInputRubric', 'rubric']].forEach(([dropId, inputId, kind]) => {
    const drop = $(dropId);
    const input = $(inputId);
    if (drop) {
      drop.onclick = () => { if (input) input.click(); };
      drop.ondragover = e => { e.preventDefault(); drop.classList.add('over'); };
      drop.ondragleave = () => drop.classList.remove('over');
      drop.ondrop = onWorkspaceDrop;
    }
    if (input) input.onchange = async e => {
      await addWorkspacePaths(Array.from(e.target.files || []).map(f => window.api.getFilePath(f)).filter(Boolean), kind);
      e.target.value = '';
    };
  });
  if ($('wsPasteBox')) $('wsPasteBox').onpaste = onWorkspacePaste;
  document.querySelectorAll('.stepper .step').forEach(s => s.onclick = () => setWizardStep(Number(s.dataset.step)));

  $('btnWizardPrev').onclick = () => setWizardStep(wizardStep - 1);
  $('btnWizardNext').onclick = nextWizardStep;
  $('btnFinishWizard').onclick = finishWizard;
  if ($('btnContinueTask')) $('btnContinueTask').onclick = chooseContinueTask;
  if ($('btnFreshTask')) $('btnFreshTask').onclick = chooseFreshTask;
  if ($('btnCloseStartPicker')) $('btnCloseStartPicker').onclick = chooseCloseStartPicker;
  if ($('btnArchiveTask')) $('btnArchiveTask').onclick = doArchiveTask;
  if ($('btnArchiveHeader')) $('btnArchiveHeader').onclick = doArchiveTask;
  if ($('btnSecondAgain')) $('btnSecondAgain').onclick = async () => {
    if (!currentView || !currentView.secondRecheck || currentView.archived || !window.__secondComplete) return;
    if (gatePipelineBusy || window.__secondRestarting) return;
    window.__secondRestarting = true;
    try { await restartSecondReview(currentSession && currentSession.id); }
    finally { window.__secondRestarting = false; }
  };
  if ($('archiveConfirmYes')) $('archiveConfirmYes').onclick = () => closeArchiveConfirm(true);
  if ($('archiveConfirmCancel')) $('archiveConfirmCancel').onclick = () => closeArchiveConfirm(false);
  if ($('archiveConfirmClose')) $('archiveConfirmClose').onclick = () => closeArchiveConfirm(false);
  // F291 续批确认面板
  if ($('resumeConfirmYes')) $('resumeConfirmYes').onclick = () => closeResumeConfirm(true);
  if ($('resumeConfirmCancel')) $('resumeConfirmCancel').onclick = () => closeResumeConfirm(false);
  if ($('resumeConfirmClose')) $('resumeConfirmClose').onclick = () => closeResumeConfirm(false);
  if ($('secondLocalConfirmYes')) $('secondLocalConfirmYes').onclick = () => closeSecondLocalConfirm(true);
  if ($('secondLocalConfirmCancel')) $('secondLocalConfirmCancel').onclick = () => closeSecondLocalConfirm(false);
  if ($('secondLocalConfirmClose')) $('secondLocalConfirmClose').onclick = () => closeSecondLocalConfirm(false);
  if ($('archiveConfirmView')) $('archiveConfirmView').addEventListener('click', e => {
    if (e.target === $('archiveConfirmView')) closeArchiveConfirm(false);
  });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeArchiveConfirm(false); });
  if ($('btnArchiveNew')) $('btnArchiveNew').onclick = () => { if ($('btnNewTask')) $('btnNewTask').click(); };
  // 归档后仍能逐份查看核对页：整批记录进只读模式，不带任何提交入口
  if ($('btnArchiveView')) $('btnArchiveView').onclick = () => openReview(null, true, null, false, null, true);
  if ($('btnArchiveSimilar')) $('btnArchiveSimilar').onclick = () => openSimilar('');
  const goHistory = () => {
    resetHistorySelection();
    switchView('records');
    // 历史页按需刷新：后台不再为不可见的清单扫描全部旧会话。
    renderSessionList().catch(e => toast('读取历史记录失败：' + ((e && e.message) || e), true));
  };
  if ($('btnHistory')) $('btnHistory').onclick = goHistory;
  if ($('btnHistoryHere')) $('btnHistoryHere').onclick = goHistory;
  if ($('btnHistoryBack')) $('btnHistoryBack').onclick = () => switchView('dashboard');
  if ($('btnHistorySimilar')) $('btnHistorySimilar').onclick = () => openSimilar('');
  if ($('btnImportRecord')) $('btnImportRecord').onclick = () => importRecordPackage();
  const doNewTask = async () => {
    try { window.api.tailDiagWrite('F299-doNewTask-enter', { siteAwaitTeacherStart, siteAutoTakeoverDone, newTaskWizard, wsLoggedIn }); } catch (e) {}
    // F258（老师 23:15「是不是等久了自动进阅卷页」——是的）：新建任务时受控窗口还停在
    // 旧任务最后那道题（如24题）的阅卷页，onSiteReady 就自动弹"接管前请确认"、显示旧题/826，
    // 读题目也读到旧题。先把窗口送回任务列表 /mark/，清掉旧阅卷页残留，让老师重新选题。
    // F304 重整（老师完整流程）：新建任务进来，①停掉旧的 watchSiteLogin 轮询；
    // ②无条件把网站送回任务列表 /mark/（清掉旧任务残留答题卡）；
    // ③绝不设 siteAutoTakeoverDone——那会连老师后面点「开始阅卷」进阅卷页的接管也一起挡掉。
    // 老师点某题开始阅卷 → onSiteReady → 弹确认框 → 确认 → 到第二步，全靠这个标志为 false。
    // 新建任务首先是一次真实的“换号”：作废所有旧登录/填表循环，清界面密码，
    // 让主进程销毁旧页面并清空整块登录存储（Cookie/localStorage/IndexedDB/缓存）。
    wsOpenAttempt++;
    wsLoginWatcher++;                 // 停旧轮询与密码捕获（不用 siteAutoTakeoverDone 一标志两用）
    siteEmbedDismissed = false;        // 新建任务：新一轮允许内嵌提示（登录/验证/选任务）
    wsAuthEpoch = null;
    if ($('wsAccount')) $('wsAccount').value = '';
    if ($('wsPassword')) $('wsPassword').value = '';
    wsRenderAccountOptions([]);
    wsSetCredHint('新建任务正在清除旧账号的登录状态…');
    if (examResumeTimer) { try { clearInterval(examResumeTimer); } catch (e) {} examResumeTimer = null; }
    siteAwaitTeacherStart = true;     // 老师点开始阅卷后走确认框分支的判据
    try {
      // F316：不要顶层直跳 /mark/（白屏）；重开入口页退出旧答题卡即可。
      const oldUrl = String((cfg.siteUrl || '')).trim();
      if (oldUrl) {
        const reset = await window.api.openGradingSite(oldUrl, { freshLogin: true, reason: 'new-task' });
        if (!reset || !reset.ok) {
          wsSetCredHint('未能清除旧登录状态，请重试或返回检查阅卷网站');
          toast('清除旧账号登录状态失败：' + ((reset && reset.error) || '未知原因'), true);
          return;
        }
        wsAuthEpoch = reset.epoch != null ? reset.epoch : null;
        // 新建任务先留在第 1 步填网站/账号/密码；网站只在后台清旧登录态，不自动弹到表单上。
        // 老师随后点「开始改卷」时，需要登录/验证/选任务会按流程用主界面内嵌页面提示。
        try { await window.api.siteHideWindow(); } catch (e) {}
      }
    } catch (e) {
      wsSetCredHint('未能清除旧登录状态，请重试');
      toast('清除旧账号登录状态失败：' + ((e && e.message) || e), true);
      return;
    }
    wsLoggedIn = false;
    wsInfoConfirmed = false;
    siteRecovering = false;
    siteAutoConnect = false;
    siteAutoStart = false;
    siteHardSilent = false;
    siteAutoTakeoverDone = false;
    siteConfirmCanceled = false;
    // F255：标记进入新建任务向导——期间读网站题目不采纳网站累计已阅量
    newTaskWizard = true;
    // 每次改卷任务都不同：清空上次的科目/网址/份数/题目/材料，只留长期设置
    const fresh = await window.api.configNewTask();
    cfg = fresh.config;
    materials = normalizeMaterials(cfg.materials);
    assignment = [];
    // 再次写回空配置，确保磁盘上的旧材料不会残留（双保险）
    try { await window.api.writeConfig(cfg); } catch (e) {}
    if ($('wsSubject')) $('wsSubject').value = '';
    if ($('wsTeacher')) $('wsTeacher').value = '';
    if ($('wsTotal')) $('wsTotal').value = 0;
    if ($('wsSiteUrl')) $('wsSiteUrl').value = '';
    if ($('wsAccount')) $('wsAccount').value = '';
    if ($('wsPassword')) $('wsPassword').value = '';
    wsRenderAccountOptions([]);
    wsSetCredHint('已清除旧登录态。本轮换新账号时请输入并保存账号密码；密码不会回显');
    if ($('assignmentConfirm')) $('assignmentConfirm').checked = false;
    wsLoggedIn = false;
    wsLoginReachedTaskList = false;
    wsInfoConfirmed = false;
    siteTotalHint = 0;
    siteReadCountHint = -1;
    siteSubjectHint = '';
    siteTeacherHint = '';
    wsLoginWatcher++;
    fillWorkspaceForm();
    renderWorkspace();
    const r = await window.api.sessionNew({ config: cfg, rubric: '' });
    // F255d：newTaskWizard 不能在 session-new 后就清——向导第2步「读题目」、第3步「信息确认」
    // 都还会读/写 siteReadCount，这期间必须保持"新任务"标记，否则网站的826又写回来。
    // 标志改到第3步信息确认处（wsInfoConfirmed=true）再清。
    if (!r.ok) { newTaskWizard = false; toast(r.error, true); return; }
    // F255c（老师 22:56 仍显示826）：session-new 把 config.json/新session 的 siteReadCount 清零了，
    // 但**前端全局 cfg 内存还是旧的826**——开跑时 collectConfig() 从 cfg.siteReadCount 读回826、
    // writeConfig 会话同步又覆盖回新 session → 假完成复发。用后端返回的清零 config 刷新全局并落盘。
    cfg = r.session.config;
    // 真实新建任务先清空配置再 session-new；后端若接回了明确交接的旧任务上下文，
    // 这里必须把接回的科/题/份数/网址写回向导，不能还停在已清空的旧内存显示。
    try {
      if (r.session.autoMergedRecords) {
        materials = normalizeMaterials(cfg.materials);
        assignment = Array.isArray(cfg.assignment) ? cfg.assignment.map(a => ({ no: a.no || '', title: a.title || '', fullScore: a.fullScore == null ? null : a.fullScore })) : [];
        if ($('assignmentConfirm')) $('assignmentConfirm').checked = !!cfg.assignmentConfirmed;
        if (typeof wsRenderAssignment === 'function') wsRenderAssignment();
      }
      fillWorkspaceForm();
      renderWorkspace();
    } catch (e) {}
    try { await window.api.writeConfig(cfg); } catch (e) {}
    currentSession = r.session;
    currentView = r.view;
    // F295：二评进度全局变量在 __secondComplete=true 时定时器被 clear、不会自己重置；
    // 新建一评任务必须显式清零，否则按钮卡"正在二评826/826"、显示旧任务的完成态。
    resetSecondProgressState();
    if (typeof resumeExtraPapers !== 'undefined') resumeExtraPapers = 0;
    showWorkspaceStep(1);
    switchView('workspace');
    await refreshSession();
    toast('已新建任务，上次的题目和材料已清空，请从第一步开始');
  };
  if ($('btnNewTask')) $('btnNewTask').onclick = doNewTask;
  if ($('btnNewTaskHere')) $('btnNewTaskHere').onclick = doNewTask;

  $('btnReadSite').onclick = readSiteAssignment;
  $('btnRereadAssignment').onclick = readSiteAssignment;
  $('btnAddAssignment').onclick = () => { assignment.push({ no: '', title: '', fullScore: null }); renderAssignment(); };

  document.querySelectorAll('[data-pick]').forEach(b => b.onclick = () => pickMaterials(b.dataset.pick));

  $('aiMode').onchange = async () => {
    switchAiMode();
    if ($('aiMode').value === 'workbuddy' && wbModels.length) await applyWorkbuddySelection(false);
    cfg = collectConfig();
    await window.api.writeConfig(cfg);
  };
  $('wbModels').onchange = () => applyWorkbuddySelection();
  $('btnReloadWb').onclick = () => loadWorkbuddyModels(false);
  $('btnTestAi').onclick = testAi;

  $('btnLoadRubric').onclick = loadRubric;
  $('btnSaveRubric').onclick = saveRubric;
  $('btnOpenSite').onclick = openSite;
  // 不是每种入口都渲染悬浮调用按钮；缺少它不能阻断后面的主按钮绑定。
  if ($('btnWakeWb')) $('btnWakeWb').onclick = wakeWb;
  // 主按钮：一个按钮走完全流程（核对 / 判 / 复核 / 同步 / 继续批改），文案由 updateStartButton 决定
  $('btnStart').onclick = mainAction;
  if ($('btnSwitchQuestion')) $('btnSwitchQuestion').onclick = chooseQuestionToSwitch;
  // F199：尾卷判卷只走主按钮 mainAction（内部调 tailDirectFetchAndShow 连续判），工具栏按钮已删。
  // F188：一键导出诊断包到桌面（卡住/报错时点它，把文件发给 AI 定位）
  if ($('btnExportDiag')) $('btnExportDiag').onclick = async () => {
    toast('正在生成诊断包…');
    try {
      const r = await window.api.exportDiagnostics();
      if (r && r.ok) toast('诊断包已保存到桌面：' + (r.file || '').split(/[\\/]/).pop() + '（已打开所在文件夹，直接发给 AI 即可）');
      else toast((r && r.error) || '导出失败', true);
    } catch (e) { toast('导出失败：' + (e && e.message || e), true); }
  };
  // 改抽检强度：就地弹面板。以前是切到「开始改卷」第 2 步，正在跑的回评同步会被打断（页面一换网站就掉线）
  if ($('btnAuditLevel')) $('btnAuditLevel').onclick = openAuditLevel;
  // F173：⋯ → 查看网站异常记录
  if ($('btnSiteExceptions')) $('btnSiteExceptions').onclick = openSiteExceptions;
  if ($('siteExceptionClose')) $('siteExceptionClose').onclick = () => { if ($('siteExceptionView')) $('siteExceptionView').hidden = true; };
  if ($('gradeReconcileClose')) $('gradeReconcileClose').onclick = closeGradeReconcile;
  if ($('gradeReconcileRefresh')) $('gradeReconcileRefresh').onclick = () => refreshGradeReconcile();
  if ($('gradeReconcileOpenSite')) $('gradeReconcileOpenSite').onclick = async () => { await openSiteForTeacherView(); };
  if ($('gradeReconcileSite')) $('gradeReconcileSite').addEventListener('click', e => {
    const b = e.target.closest('[data-grade-site-index]');
    if (!b || b.disabled) return;
    openGradeManualReviewForSite(Number(b.getAttribute('data-grade-site-index')));
  });
  if ($('gradeManualBack')) $('gradeManualBack').onclick = backFromGradeManualReview;
  if ($('gradeManualCancel')) $('gradeManualCancel').onclick = backFromGradeManualReview;
  if ($('gradeManualSave')) $('gradeManualSave').onclick = saveGradeManualReview;
  if ($('gradeManualScore')) $('gradeManualScore').addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); saveGradeManualReview(); }
  });
  if ($('gradeReconcileView')) $('gradeReconcileView').addEventListener('click', e => {
    if (e.target === $('gradeReconcileView')) closeGradeReconcile();
  });
  if ($('auditLevelOpts')) $('auditLevelOpts').addEventListener('click', async e => {
    const b = e.target.closest('[data-level]');
    if (!b) return;
    if (b.dataset.level === 'custom') { toast('自定义参数在第 4 步高级设置里改', true); return; }
    await applyAuditLevel(b.dataset.level);
    closeAuditLevel();
  });
  if ($('auditLevelClose')) $('auditLevelClose').onclick = closeAuditLevel;
  if ($('auditLevelView')) $('auditLevelView').addEventListener('click', e => {
    if (e.target === $('auditLevelView')) closeAuditLevel();
  });
  // F173：异常面板点遮罩/Esc 关闭
  if ($('siteExceptionView')) $('siteExceptionView').addEventListener('click', e => {
    if (e.target === $('siteExceptionView')) $('siteExceptionView').hidden = true;
  });
  // F171：评分标准折叠开关——默认收起，把屏幕还给原卷图；点标题展开/收起
  if ($('reviewRubricToggle')) $('reviewRubricToggle').onclick = () => {
    const box = $('reviewRubric');
    if (!box) return;
    const collapsed = box.classList.toggle('collapsed');
    const hint = $('rubricToggleHint');
    if (hint) hint.textContent = collapsed ? '▸ 展开' : '▾ 收起';
  };
  if ($('btnReviewAll')) $('btnReviewAll').onclick = () => weeklyParentNow() ? openWeeklyReviewAll() : openReview(null, true);
  if ($('btnReviewAllHeader')) $('btnReviewAllHeader').onclick = () => weeklyParentNow() ? openWeeklyReviewAll() : openReview(null, true);
  if ($('reviewWeeklyQuestion')) $('reviewWeeklyQuestion').onchange = e => {
    const q = String((e.target && e.target.value) || '').trim();
    if (q) applyWeeklyAllQuestion(q);
  };
  // 离线并行批改：开关 + 参数。改完立刻生效（存进配置，主进程按它拆通道/定批大小）
  if ($('offlineOn')) $('offlineOn').onchange = async () => {
    syncOfflineUI();
    const on = $('offlineOn').checked;
    if (writebackQuarantineOf(currentView)) {
      syncOfflineUI();
      toast('自动回写已锁定：请先在智学网核对相关学生成绩，当前不会继续回写或退回记录', true, 15000);
      return;
    }
    cfg.offline = { ...(cfg.offline || {}), enabled: on };
    try { await window.api.writeConfig(collectConfig()); } catch (e) {}
    if (on) {
      toast(`离线并行批改已开：过卷时先暂交 0 分，${cfg.offline.lanes || 8} 路子代理并行判，判好一批就立刻录入写回真分（边判边录）`);
      return;
    }
    // 关掉时队列里还有没结的卷：那些在网站上还是 0 分，不能就这么不管。
    // 全部退回「交回老师」（进「判 N 份」），让老师一份份定分写回去，不会有卷停在 0 分上没人管。
    const o = (currentView && currentView.offline) || {};
    const back = (Number(o.wait) || 0) + (Number(o.sent) || 0) + (Number(o.graded) || 0);
    if (back > 0) {
      // 先把子代理已经判好的写回网站（别浪费它的活），剩下的再退回老师
      let done = 0;
      try { const st = await offlineRescoreBatch(999); done = st.done || 0; } catch (e) {}
      try { await window.api.offlineReset(); } catch (e) {}
      await refreshSession();
      toast(`离线并行批改已关：先把已判好的 ${done} 份回评写回了网站，剩下 ${Math.max(0, back - done)} 份退回「判 N 份」，定完分就写回网站`, true);
    } else {
      toast('离线并行批改已关，恢复「判一份交一份」');
    }
  };
  ['offlineLanes', 'offlineBatch', 'recheckLanes'].forEach(id => {
    if (!$(id)) return;
    $(id).onchange = async () => {
      try { await window.api.writeConfig(collectConfig()); } catch (e) {}
      toast('已保存，下一批生效');
    };
  });
  // 留尾份数直接影响正在跑的收集上限，需同步更新内存 cfg 并保存进当前会话；
  // 不能只写磁盘等人手动刷新：采集循环每轮都读 offlineKeepTail()。
  if ($('offlineKeepTail')) $('offlineKeepTail').onchange = async () => {
    const el = $('offlineKeepTail');
    const weekly = weeklyKeepTailScope();
    const prev = weekly ? weeklyKeepTail() : offlineKeepTail();
    const prevWeekly = cfg.weekly ? JSON.parse(JSON.stringify(cfg.weekly)) : cfg.weekly;
    const next = Math.max(0, Math.min(40, Math.floor(num(el.value, prev))));
    el.value = next;
    if (weekly) {
      // 只改周测共享值并镜像到各题配置；offline.keepTail 是普通模式的设置，保持原样。
      cfg = { ...cfg, weekly: { ...(cfg.weekly || {}), enabled: true, keepTail: next,
        questions: (Array.isArray(cfg.weekly && cfg.weekly.questions) ? cfg.weekly.questions : []).map(q => ({ ...q, keepTail: next })) } };
    } else {
      cfg = { ...cfg, offline: { ...(cfg.offline || {}), keepTail: next } };
    }
    let saved = false;
    try {
      const r = await window.api.writeConfig(collectConfig());
      saved = !!(r && r.ok !== false);
    } catch (e) {}
    if (!saved) {
      el.value = prev;
      if (weekly) cfg = { ...cfg, weekly: prevWeekly };
      else cfg = { ...cfg, offline: { ...(cfg.offline || {}), keepTail: prev } };
      toast(`${weekly ? '周测留尾份数' : '留尾份数'}未保存，仍为 ${prev} 份`, true);
      return;
    }
    toast(weekly
      ? `周测各题统一留尾已保存为 ${next} 份（只影响周测）；已收的卷不会撤回，已完成的任务不追溯`
      : `留尾份数已保存为 ${next} 份；已收的卷不会撤回，后续取卷按新值执行`);
    try { await refreshStats(); } catch (e) {}
  };
  if ($('btnOfflineAgents')) $('btnOfflineAgents').onclick = startOfflineAgents;
  if ($('offlineAgentsClose')) $('offlineAgentsClose').onclick = closeOfflineAgents;
  if ($('offlineAgentsView')) $('offlineAgentsView').addEventListener('click', e => {
    if (e.target === $('offlineAgentsView')) closeOfflineAgents();
  });
  if ($('offlineLaneList')) $('offlineLaneList').addEventListener('click', async e => {
    const b = e.target.closest('[data-copy-lane]');
    if (!b) return;
    const lane = Number(b.dataset.copyLane) || 1;
    const kind = (e.currentTarget.dataset.kind) || lanePanelKind;
    const w = kind === 'recheck'
      ? await window.api.recheckInstruction({ lane })
      : await window.api.offlineInstruction({ lane });
    const label = kind === 'recheck' ? '复核' : '批改';
    if (w && w.copied) {
      if (kind === 'recheck') {
        // 复核只有一条总控指令：会话内并行派生各路，不再一路一个对话
        toast(w.launched
          ? '复核总控指令已复制，WorkBuddy 已打开：粘到当前会话发送，不用开新对话'
          : '复核总控指令已在剪贴板：粘到当前会话发送，不用开新对话');
      } else {
        toast(w.launched
          ? `第 ${lane} 路${label}指令已复制，WorkBuddy 已打开：新建一个会话粘上发送`
          : `第 ${lane} 路${label}指令已在剪贴板：打开 WorkBuddy 新建会话粘上发送`);
      }
    } else {
      toast((w && w.error) || '复制指令失败', true);
    }
    await refreshOfflineLanes();
  });
  // 待办一屏：点数字直接跳去处理
  if ($('todoBar')) $('todoBar').addEventListener('click', e => {
    const pill = e.target.closest('[data-todo]');
    if (!pill) return;
    const kind = pill.dataset.todo;
    if (kind === 'review') {
      if (typeof weeklyParentNow === 'function' && weeklyParentNow()) openWeeklyReviewUnified();
      else openAuditOnly();
    }
    else if (kind === 'classify') openClassifyView();
    else if (kind === 'judge') {
      if (typeof weeklyParentNow === 'function' && weeklyParentNow()) openWeeklyReviewUnified();
      else openUndecidedReview();
    }
    else if (kind === 'tail') {
      const ledgerIssue = ledgerIssueOf(currentView);
      if (ledgerIssue) toast(ledgerIssue.message, true, 15000);
      else openTailOnly();
    }
    // 老师 2026-12-03 21:00：changed（看改分）/sync（同步）入口已删，忽略
    else if (kind === 'recheck') mainAction();
  });
  // AI 改分清单：点卡片放大看，点背景/再点一次收回
  if ($('classifyGrid')) $('classifyGrid').addEventListener('click', async e => {
    const b = e.target.closest('.classify-pick');
    if (!b) return;
    const sec = ((classifyData && classifyData.sections) || []).find(x => String(x.k) === String(b.dataset.sk));
    const g = sec && (sec.groups || [])[Number(b.dataset.g)];
    if (!g) return;
    closeClassifyView();
    // 周测父任务的分类按题汇总，代表卷实际保存在对应题目的子会话里；先只切本地会话再打开这份卷。
    if (g.childId && currentSession && String(currentSession.id || '') !== String(g.childId)
        && typeof window.api.sessionOpen === 'function') {
      let opened = null;
      try { opened = await window.api.sessionOpen(String(g.childId)); } catch (err) { opened = { ok: false, error: (err && err.message) || String(err) }; }
      if (!opened || !opened.ok) { toast('打开分类代表卷失败：' + ((opened && opened.error) || '未知错误'), true, 8000); return; }
      cfg = await window.api.readConfig();
      currentSession = opened.session;
      currentView = opened.view;
      resetSecondProgressState();
      await refreshSession();
      switchView('dashboard');
    }
    // 抽这一组的代表卷看：改分 + 写意见后，同类的卷按这句话复核（不同类的不参与）
    openReview(g.sampleNo, false, (g.nos && g.nos.length ? g.nos : [g.sampleNo]), true,
      g.bucket ? null : { k: sec.pointKey || sec.k, name: sec.name, label: sec.hint || '' });
  });
  if ($('classifyClose')) $('classifyClose').onclick = closeClassifyView;
  if ($('changedGrid')) $('changedGrid').addEventListener('click', async e => {
    const un = e.target.closest('.changed-undo');
    if (un) {
      e.stopPropagation();
      await undoRejectedScore(un.dataset.undo, un);
      return;
    }
    const rej = e.target.closest('.changed-reject');
    if (rej) {
      e.stopPropagation();
      await rejectChangedScore(rej.dataset.reject, rej);
      return;
    }
    const card = e.target.closest('.changed-card');
    if (card) zoomChangedCard(card);
  });
  // 「待看改分 / 已退回（可撤回）」两个页签
  if ($('changedTabs')) $('changedTabs').addEventListener('click', e => {
    const b = e.target.closest('[data-mode]');
    if (!b) return;
    changedMode = b.dataset.mode === 'rejected' ? 'rejected' : 'changed';
    unzoomChangedCard();
    renderChangedList();
  });
  if ($('changedClose')) $('changedClose').onclick = closeChangedView;
  if ($('changedDone')) $('changedDone').onclick = closeChangedView;
  if ($('changedView')) $('changedView').addEventListener('click', e => {
    if (e.target === $('changedView')) closeChangedView();
  });
  // 「⋯」菜单：点里面的任何一项、点外部、按 Esc 都收起（避免挡住下面的内容）
  if ($('moreMenu')) {
    const mm = $('moreMenu');
    mm.querySelectorAll('.more-list .btn').forEach(b => b.addEventListener('click', () => { mm.open = false; }));
    document.addEventListener('click', e => {
      if (mm.open && !mm.contains(e.target)) mm.open = false;
    });
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && mm.open) mm.open = false; });
  }
  if ($('clearAnnotations')) $('clearAnnotations').onclick = () => {
    if (reviewReadOnly) { toast('本任务已归档，不能改标注', true); return; }
    draftAnnotations = []; renderAnnotations(draftAnnotations); toast('已清除当前原卷标注');
  };
  setupAnnotationDrawing();
  $('reviewPrev').onclick = () => reviewGo(-1);
  $('reviewNext').onclick = () => reviewGo(1);
  if ($('reviewJumpBtn')) $('reviewJumpBtn').onclick = reviewJump;
  if ($('reviewJumpInput')) $('reviewJumpInput').onkeydown = e => {
    if (e.key === 'Enter') { e.preventDefault(); reviewJump(); }
  };
  if ($('reviewCaseListItems')) $('reviewCaseListItems').addEventListener('click', e => {
    const chip = e.target.closest('[data-case-no]');
    if (!chip) return;
    const idx = reviewItems.findIndex(it => weeklyReviewModeNow() && chip.dataset.caseKey
      ? reviewItemKey(it) === String(chip.dataset.caseKey)
      : String(it.no) === String(chip.dataset.caseNo));
    if (idx < 0) return;
    reviewIndex = idx;
    renderReviewItem();
    focusWeeklyRubricForCurrent();
  });
  if ($('btnGenHardOpinion')) $('btnGenHardOpinion').onclick = () => {
    const it = reviewCurrent();
    if (it) generateHardOpinion(it.no);
  };
  $('reviewExit').onclick = closeReview;
  // 核对页三个按钮都是「点下去要等一会儿」的：改分走网站回评（定位记录 + 提交约 3~5 秒），
  // 找同类卷要跑一遍相似度。以前点完没有任何变化，老师以为没点上就一直点，
  // 现在统一给「提交中…」的忙态，跑完再恢复。
  bindBusy('reviewOk', () => reviewDecide('confirm'), '提交中…');
  bindBusy('reviewScoreOk', () => reviewDecide('correct'), '提交中…');
  bindBusy('btnFindSimilar', () => openSimilar(reviewCurrent() && reviewCurrent().no), '查找中…');
  if ($('reviewCommentLog')) {
    $('reviewCommentLog').onclick = e => {
      if (reviewReadOnly) { toast('本任务已归档，不能撤销或修改意见', true); return; }
      if (weeklyReviewModeNow()) { toast('周测统一页暂不支持修改意见或撤销；请到对应题目子会话的“历史记录”处理'); return; }
      const b = e.target && e.target.closest ? e.target.closest('[data-undo]') : null;
      if (b) { undoReviewDecision(b.dataset.undo, b); return; }
      const fb = e.target && e.target.closest ? e.target.closest('[data-fbundo]') : null;
      if (fb) { undoFeedbackOpinion(fb.dataset.fbundo, fb); return; }
      const ed = e.target && e.target.closest ? e.target.closest('[data-fbedit]') : null;
      if (ed) {
        const no = ed.dataset.fbedit;
        const row = ed.closest('.rl-item');
        const host = row && row.querySelector('.rl-text');
        const rec = ((currentSession && currentSession.records) || []).find(r => String(r.no) === String(no));
        const cur = (rec && (rec.feedbackComment || rec.teacherComment)) || (host ? host.textContent : '');
        openOpinionEditor(host, no, cur, async () => {
          await refreshSession();
          // 以会话里的记录为准重绘（闸门 item 是发闸门那刻的快照，可能没有新意见）
          const rec2 = ((currentSession && currentSession.records) || []).find(r => String(r.no) === String(no));
          const it = rec2 || reviewItems.find(i => String(i.no) === String(no)) || reviewCurrent();
          renderCommentLog(it, reviewCurrent());
          renderReviewItem();
        });
      }
    };
  }
  $('batchClose').onclick = closeBatchView;
  $('batchDone').onclick = markAllViewed;
  $('batchView').onclick = e => { if (e.target === $('batchView')) closeBatchView(); };
  $('btnExport').onclick = exportCsv;
  if ($('btnStuckReport')) $('btnStuckReport').onclick = () => {
    if (lastStuckReport) window.api.revealPath(lastStuckReport);
    else toast('还没有生成过排查报告', true);
  };

  // 卡住卡片上的三个动作：跳过去 / 复制「修复」/ 看报告
  if ($('stuckJump')) $('stuckJump').onclick = async () => {
    const r = await window.api.openWorkbuddy();
    if (!r || !r.ok) { toast((r && r.error) || '没找到 WorkBuddy，手动打开后粘贴也行', true); return; }
    toast('已切到 WorkBuddy：点那个改卷会话，回一句「修复」');
  };
  if ($('stuckFix')) $('stuckFix').onclick = async () => {
    const r = await window.api.copyText('修复');
    if (r && r.ok) toast('已复制「修复」，粘到那个会话里回车就行');
    else toast('复制失败，直接打「修复」两个字也一样', true);
  };
  if ($('stuckReport')) $('stuckReport').onclick = () => {
    if (lastStuckReport) window.api.revealPath(lastStuckReport);
    else toast('还没有生成过排查报告', true);
  };

  $('profSubject').oninput = updateProfileInfo;
  $('profTeacher').oninput = updateProfileInfo;

  $('assignmentConfirm').onchange = async () => {
    cfg = collectConfig();
    await window.api.writeConfig(cfg);
  };

  $('checkBody').addEventListener('click', async e => {
    const el = e.target.closest('[data-act]');
    if (!el) return;
    const no = el.dataset.no;
    const act = el.dataset.act;
    if (act === 'view') {
      openLightbox({ no, image: el.src, paperTitle: el.dataset.title || '' });
      if (!viewedItems.has(no)) {
        viewedItems.add(no);
        const row = el.closest('tr');
        if (row) {
          const td = row.children[1];
          if (td && !td.querySelector('.paper-seen')) {
            const seen = document.createElement('div');
            seen.className = 'paper-seen';
            seen.textContent = '已看原卷';
            td.appendChild(seen);
          }
        }
      }
      return;
    }
    if (act === 'review') {
      // F129（2026-12-07 23:17）：尾卷期 auditPool 里的卷点「核对这份」必须走 onlyNos 模式——
      // 直接用 openReview(no) 会命中 tail 闸门的 openTailReviewInPlace（2296），把抽检卷当尾卷放行。
      // onlyNos 模式（reviewOnlyMode）按卷号从 records 重建、只落本地+批改意见，确认后 allReviewed 自动销卷。
      const pool = ((currentView && currentView.auditPool) || []).map(String);
      if (pool.includes(String(no))) {
        // 传整个 pool：老师在核对页内连续看 35 份、内部自动下一份；确认后 allReviewed 自动从 auditPool 销卷
        const startIdx = pool.indexOf(String(no));
        const ordered = pool.slice(startIdx).concat(pool.slice(0, startIdx));
        openReview(null, false, ordered);
      } else openReview(no);
    }
  });

  // 历史答卷表的原卷也用同一个大图查看器；这里只读，不加「已看原卷」状态。
  if ($('recordBody')) $('recordBody').addEventListener('click', e => {
    const el = e.target.closest('img[data-act="view"]');
    if (!el || !el.closest('#recordTable')) return;
    openLightbox({ no: el.dataset.no || '', image: el.src, paperTitle: el.dataset.title || '' });
  });

  // 答卷列表一页十份：翻页只重画当前页，不重新读整份会话。
  const flipRecordPage = delta => {
    const pages = Math.max(1, Math.ceil(recordRowsSource.length / RECORD_PAGE_SIZE));
    const next = Math.min(pages, Math.max(1, recordPage + delta));
    if (next === recordPage) return;
    renderRecordRows(recordRowsSource, next);
    // 上一页停在列表底部时，翻页后要回到表头，不然看不到新的一页从哪份开始。
    // 不用 requestAnimationFrame：窗口隐藏时 rAF 不触发，服务端控制窗口里会失效。
    try { $('recordTable')?.scrollIntoView({ block: 'start', behavior: 'auto' }); } catch (e) {}
  };
  if ($('recordPrev')) $('recordPrev').onclick = () => flipRecordPage(-1);
  if ($('recordNext')) $('recordNext').onclick = () => flipRecordPage(1);

  if ($('reviewPendingBody')) $('reviewPendingBody').addEventListener('click', async e => {
    const el = e.target.closest('[data-act]');
    if (!el) return;
    const no = el.dataset.no;
    const act = el.dataset.act;
    if (act === 'review-view') {
      const rec = ((currentSession && currentSession.records) || []).find(r => r.no === no) || {};
      openLightbox({ no, image: rec.image || '', paperTitle: rec.paperTitle || '' });
      return;
    }
    if (act === 'review-submit') await submitReviewScore(no);
    if (act === 'hard-opinion') await generateHardOpinion(no);
  });

  // 同类卷：整页视图，和核对页同一套布局（左原卷 / 右候选与批量操作）
  if ($('simExit')) $('simExit').onclick = closeSimilar;
  // 改种子卷这条意见：改完按新说法重算同类卷，判例也跟着换
  if ($('simEditOpinion')) $('simEditOpinion').onclick = () => {
    const seed = (similarData && similarData.seed) || {};
    if (!seed.no) { toast('还没有种子卷', true); return; }
    const host = $('simSeedText');
    const box = $('simSeedEdit');
    if (!host || !box) return;
    if (box.dataset.editing === '1') return;
    box.dataset.editing = '1';
    box.hidden = false;
    box.innerHTML = '';
    const done = () => { delete box.dataset.editing; box.hidden = true; box.innerHTML = ''; };
    // 同一条意见通常已经写在好几份卷上：允许一次改到这一批，省得逐份改
    const others = (similarData && similarData.sameOpNos) || [];
    box.appendChild(buildOpinionEditor(seed.no, seed.opinion || '', async () => {
      done();
      await refreshSession();
      await openSimilar(seed.no);
    }, done, others.length ? { label: `连同同类 ${others.length} 份一起改`, nos: others } : null));
  };
  if ($('simUseChecked')) $('simUseChecked').onclick = () => {
    const first = Array.from(similarSelected)[0];
    if (!first) { toast('先勾选一份卷，再用它当种子', true); return; }
    openSimilar(first);
  };
  if ($('simList')) {
    $('simList').addEventListener('click', e => {
      const cb = e.target && e.target.closest ? e.target.closest('.sim-pick') : null;
      if (cb) {
        if (cb.checked) similarSelected.add(cb.dataset.no); else similarSelected.delete(cb.dataset.no);
        updateSimilarCount();
        return;
      }
      const row = e.target && e.target.closest ? e.target.closest('[data-view-no]') : null;
      if (row) renderSimPreview(row.dataset.viewNo);   // 点行只看原卷，不勾选、不改分
    });
  }
  if ($('simAll')) $('simAll').onchange = () => {
    const on = !!$('simAll').checked;
    // 全选只作用于当前档位里看得到的卷，避免误选到没显示的
    simVisibleNos.forEach(no => { if (on) similarSelected.add(no); else similarSelected.delete(no); });
    Array.from(document.querySelectorAll('#simList .sim-pick')).forEach(cb => { cb.checked = on; });
    updateSimilarCount();
  };
  if ($('simChips')) $('simChips').onclick = e => {
    const rc = e.target && e.target.closest ? e.target.closest('[data-rc]') : null;
    if (rc) {
      const key = rc.dataset.rc || '';
      simRecheckFilter = simRecheckFilter === key ? '' : key;   // 再点一下取消筛选
      simExpanded = false;
      renderSimilar();
      return;
    }
    const chip = e.target && e.target.closest ? e.target.closest('[data-band]') : null;
    if (!chip) return;
    simBand = chip.dataset.band || 'all';
    simExpanded = false;
    renderSimilar();
  };
  if ($('simAiRecheck')) $('simAiRecheck').onclick = runAiRecheck;
  if ($('simAiStop')) $('simAiStop').onclick = stopAiRecheck;
  if ($('simPrev')) $('simPrev').onclick = () => simStep(-1);
  if ($('simNext')) $('simNext').onclick = () => simStep(1);
  if ($('simRelearn')) $('simRelearn').onclick = runRelearnRecheck;
  // 同步前先逐份看：一键筛出「AI 改过分」的，并且直接把第一份原卷摆出来
  if ($('simViewChanged')) $('simViewChanged').onclick = () => {
    if (simRecheckFilter !== 'changed') {
      simRecheckFilter = 'changed';
      simExpanded = false;
      renderSimilar();
      if (!(simVisibleNos || []).length) {     // 被档位挡住了就放宽到全部档
        simBand = 'all';
        renderSimilar();
      }
    }
    const first = (simVisibleNos || [])[0];
    if (first) renderSimPreview(first);
    const listEl = $('simList');
    if (listEl && listEl.scrollIntoView) listEl.scrollIntoView({ block: 'nearest' });
  };
  if ($('simSyncSite')) $('simSyncSite').onclick = syncRecheckToSite;
  if ($('simSpawnAgent')) $('simSpawnAgent').onclick = async () => {
    const btn = $('simSpawnAgent');
    if (btn) btn.disabled = true;
    try {
      const r = await window.api.recheckInstruction();
      if (!r || !r.copied) { toast((r && r.error) || '复制复核指令失败', true); return; }
      toast(r.launched
        ? '复核总控指令已复制，WorkBuddy 已打开；粘到当前会话发送，它会一条消息并行起各路复核子代理'
        : ((r.error || '') + '（指令已在剪贴板）'), !r.launched);
    } finally {
      if (btn) btn.disabled = false;
    }
  };
  if ($('simMore')) $('simMore').onclick = () => { simExpanded = !simExpanded; renderSimilar(); };
  if ($('simGroups')) $('simGroups').onclick = e => {
    const g = e.target && e.target.closest ? e.target.closest('[data-g]') : null;
    if (!g) return;
    const grp = ((similarData && similarData.groups) || [])[Number(g.dataset.g)];
    if (!grp || !grp.ownNos || !grp.ownNos.length) return;
    // 用这一类里第一条卷当种子重新找，右侧就是这一类的候选清单
    openSimilar(grp.ownNos[0]);
  };
  if ($('simMark')) $('simMark').onclick = markSimilarFeedbacks;
  if ($('simApply')) $('simApply').onclick = applySimilarScore;
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && document.querySelector('#view-similar.active')) closeSimilar();
  });

  $('lightboxClose').onclick = closeLightbox;
  $('lightbox').onclick = e => { if (e.target === $('lightbox')) closeLightbox(); };
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    if ($('gradeReconcileView') && !$('gradeReconcileView').hidden) {
      if ($('gradeManualReview') && !$('gradeManualReview').hidden) backFromGradeManualReview();
      else closeGradeReconcile();
      return;
    }
    if ($('siteExceptionView') && !$('siteExceptionView').hidden) { $('siteExceptionView').hidden = true; return; }
    if ($('auditLevelView') && !$('auditLevelView').hidden) { closeAuditLevel(); return; }
    if ($('classifyView') && !$('classifyView').hidden) { closeClassifyView(); return; }
    // 放大态先收回，再关清单一层，别一下把整个清单关掉
    if (changedZoomNo) { unzoomChangedCard(); return; }
    if ($('changedView') && !$('changedView').hidden) { closeChangedView(); return; }
    if ($('view-review').classList.contains('active')) closeReview();
    else if (!$('batchView').hidden) closeBatchView();
    else if (!$('lightbox').hidden) closeLightbox();
  });
}

async function init() {
  if (!window.api) { toast('运行环境异常：预加载接口不可用', true); return; }
  // 阅卷网站显示状态：页面重载/打开后先听主进程推送，再取一次当前状态恢复提示栏。
  // 网页本体在主进程的受控视图里；渲染进程只根据 site-embed-state 显示/隐藏提示层。
  try {
    if (window.api.onSiteEmbedState) {
      window.api.onSiteEmbedState(p => { try { applySiteEmbedState(p || {}); } catch (e) {} });
    }
    try {
      const sw = await window.api.siteWindowStatus();
      if (sw && sw.ok && sw.mode) {
        if (sw.mode === 'embed' && sw.embed) applySiteEmbedState(Object.assign({}, sw.embed, { visible: true, mode: 'embed' }));
        else applySiteEmbedState({ visible: false, mode: sw.mode });
      }
    } catch (e) {}
  } catch (e) {}
  cfg = await window.api.readConfig();
  fillConfigForm();
  fillWorkspaceForm();
  try {
    if (String((cfg && cfg.siteUrl) || '').trim()) await wsRefreshCredentialAccounts(cfg.siteUrl);
    else {
      wsRenderAccountOptions([]);
      wsSetCredHint('输入阅卷网址后，可选择该网址保存过的历史账号；密码不会回显');
    }
    if ($('wsCredBox')) $('wsCredBox').open = false;
  } catch (e) {}
  switchAiMode();
  if (window.api.onFeedbackRecheckReady) {
    window.api.onFeedbackRecheckReady(async (p) => {
      await refreshSession();
      toast(`收到教师新批改意见，已标出 ${(p && p.count) || 0} 份待按新意见复核`);
    });
  }
  // 周测后台采集窗口的进度与结束通知：只更新主窗口展示与下一步入口。
  if (window.api.onWeeklyBgProgress) {
    window.api.onWeeklyBgProgress(p => { try { applyWeeklyBgProgress(p); } catch (e) {} });
  }
  if (window.api.onWeeklyBgDone) {
    window.api.onWeeklyBgDone(p => { try { applyWeeklyBgDone(p); } catch (e) {} });
  }
  // 主进程每 30 秒自检一次，卡单时直接给出结论，不用再人工排查
  if (window.api.onStuckReport) {
    window.api.onStuckReport(p => {
      // 离线 8 路模式不走单路通道，这条判据在这里没有意义：
      // 只要此刻是离线批改，就直接把卡收掉（老师截图里那张关不掉的提醒就是它）。
      if (offlineOn()) { hideStuckCard(); return; }
      // 结果已经本地落盘、只是没接住：不弹卡也不弹 toast，主按钮会接上。
      if (p && p.action === 'continue') { hideStuckCard(); return; }
      const verdict = (p && p.verdict) || '卡住了';
      const name = String((p && p.file) || '').split(/[\\/]/).pop();
      lastStuckReport = (p && p.file) || '';
      if ($('btnStuckReport') && lastStuckReport) $('btnStuckReport').hidden = false;
      renderStuckCard(p || {}, true);
      // 不自动弹资源管理器（会抢焦点），只把结论摆出来
      toast(`卡住了：${verdict}`, true);
    });
  }
  if (window.api.onStuckHint) {
    window.api.onStuckHint(p => { if (offlineOn()) { hideStuckCard(); return; } renderStuckCard(p || {}, false); });
  }
  if (window.api.onStuckRecovered) {
    window.api.onStuckRecovered(() => hideStuckCard());
  }
  // 页面重载/切视图后要把「还卡着」的状态找回来，不能只靠一次推送
  try {
    const st = await window.api.stuckState();
    if (!offlineOn() && st && st.ok && st.active) renderStuckCard(st, Number(st.taskAgeSec || 0) >= 300);
  } catch (e) {}
  // 版本号：老师报故障时先看这个（对外只报 1.x.y）
  try {
    const v = await window.api.appVersion();
    if (v && $('verChip')) {
      $('verChip').textContent = 'v' + (v.version || '?');
      $('verChip').onclick = async () => {
        const r = await window.api.copyText(`AI阅卷工作台 v${v.version || '?'}（build ${v.build || '-'}）`);
        toast(r && r.ok ? '版本号已复制' : '复制失败', !(r && r.ok));
      };
    }
  } catch (e) {}
  bindAll();
  setWizardStep(1);
  showWorkspaceStep(1);
  await loadWorkbuddyModels(true);
  await loadSiteHistory();
  await loadProfiles();
  await refreshSession();
  // F144：软件重启后自动恢复 API 批改——flag 在、会话匹配、任务未完成就续跑。
  // 不重复判卷：内置 worker 的 api-judge-pending 只取仍为 SENT 的卷，已 rescored 的不会被再取。
  try {
    const run = await window.api.apiRunState();
    if (run && run.ok && run.active && run.match
        && cfg.aiMode && cfg.aiMode !== 'wbproxy' && run.aiMode === cfg.aiMode
        && currentSession && currentView && !currentView.archived && currentView.phase !== 'done') {
      // 恢复函数定义在 bindAll 内部（能访问 worker/控制条），通过挂载的回调调用，
      // 避免在这里直接引用局部函数触发 ReferenceError（12-06 踩过的被 catch 吞坑）。
      if (typeof window.__apiResumeFn === 'function') {
        // F146：先把已判卷的 annotations 回填到红框路文件（API 模式没有红框子代理），
        // 否则之前判的卷在核对页一直没框。
        try { const bf = await window.api.apiAnnotateBackfill(); if (bf && bf.added) console.log('红框回填', bf.added, '份'); } catch (e) {}
        await window.__apiResumeFn();
        toast('检测到上次未完成的 API 批改，已自动恢复（接着判，不重复判已完成的卷）', false, 8000);
      }
    } else if (run && run.ok && run.active && !run.match) {
      await window.api.apiRunClear();   // 旧 flag 配了新会话，清掉避免下次误恢复
    }
  } catch (e) {}
  // 重启不自动打开阅卷页，也不自动续过卷：先让老师选择继续/新建并确认待办，
  // 日志只记录状态，实际收集循环必须由工作台主按钮启动。
  try {
    if (currentSession && currentView && collectFirstOn() && !currentView.archived && currentView.phase !== 'done') {
      window.api.tailDiagWrite('startup-collect-wait-button', { total: currentView.total, passed: currentView.passed });
    }
  } catch (e) {}
  renderWorkspace();
  updateAiState();
  // 测试版不弹「继续上次 / 新建任务」选择层：测试时会被误点，直接把当前会话放回工作台。
  appIsTest = false;
  try { const lp = await window.api.getLiveProgress(); appIsTest = !!(lp && lp.isTest); } catch (e) {}
  if (appIsTest) {
    if ($('startPicker')) $('startPicker').hidden = true;
    if (currentSession && currentView && !currentView.archived && currentView.phase !== 'done') switchView('dashboard');
    else switchView('workspace');
  } else {
    await maybeAskStartTask();
  }
  // 测试版启动后每 1.5 秒只读刷新一次正式版进度；正式版不启动轮询
  if (await refreshLiveSync()) setInterval(refreshLiveSync, 1500);
  // 批改/复核真的在跑时每 20 秒报一次「还在跑」。主进程靠这个判断卡单：
  // 只是切页/刷数字不算在批，否则盘上残留的旧 task.json 会被误报成「卡住了」。
  setInterval(() => {
    if (running || recheckRunning) reportLiveProgress();
  }, 20000);
  // 预计完成时间每 3 秒跟着跑一次：判分速度/在线路数一变，剩余时间立刻跟着变，
  // 不用等下一次 session 刷新（那个由软件动作驱动，子代理纯判分时可能好一会儿不动）。
  setInterval(() => {
    if (!document.hidden && (offlineOn() || running)) refreshEta();
  }, 3000);
  // 掉线保护必须独立于主循环：主循环一旦 deadLong break，refreshStats 就不再跑，
  // 1000 份演练里就出现过「评分会话停 10 分钟、8 路全停、按钮还写继续批改」。
  setInterval(async () => {
    if (document.hidden || !offlineOn() || running) return;
    try { await checkGradeSessionDown(true); updateStartButton(); } catch (e) {}
  }, 10000);
  // F250：删掉 F238 启动巡检的"判完自动建二评批次"——已被 F247 表单口径取代：
  // 二评批次必须由「表单满（三要素齐）」后建，表单就是二评内容。巡检绕过表单自动建批次
  // 会建出不含补全卷的残缺批次、破坏语义。老师点主按钮建表单时才建批次。
  // 判完后的入口由 nextAction 的 doneAll→reconcile 保证（按钮一直显示，不依赖巡检）。
}

// 启动时先让老师选：继续上次 / 新建任务
// 没有会话但有残留配置时也要弹，否则老师没入口新建、只能看到旧数据
async function maybeAskStartTask() {
  const s = currentSession;
  const v = currentView;
  // 没有「进行中的任务」（没会话 / 已归档 / 已完成）就直接落到新建页；
  // 归档任务仍可从「历史记录」进去只读查看，不再当它是当前任务。
  if (!s || !v || v.archived || v.phase === 'done') {
    if ($('startPicker')) $('startPicker').hidden = true;
    switchView('workspace');
    setWizardStep(1);
    showWorkspaceStep(1);
    return;
  }
  // 周测父任务不是旧单题：直接落到工作台看各题进度，不弹「继续上次/新建改卷任务」选择层，
  // 也不触发旧单题的自动登录/接管；新建周测仍从工作台入口进入。
  if (weeklyParentNow()) {
    if ($('startPicker')) $('startPicker').hidden = true;
    switchView('dashboard');
    return;
  }
  // 有未完成任务就先落到工作台；选择层只是确认，关掉后也在工作台，不再停在第 1 步
  if (s && v) switchView('dashboard');
  if (!s || !v) {
    // 无会话：直接弹选择层，隐藏「继续上次」按钮，只留「新建」
    const cont = $('btnContinueTask');
    if (cont) cont.hidden = true;
    if ($('startTaskInfo')) $('startTaskInfo').textContent = '还没有进行中的任务，请新建改卷任务';
    if ($('startPicker')) $('startPicker').hidden = false;
    return;
  }
  const cont = $('btnContinueTask');
  if (cont) cont.hidden = false;
  const info = $('startTaskInfo');
  if (info) {
    info.textContent = [sessionTaskLabel(s), v.phaseLabel || v.phase, sessionCountText(v)]
      .filter(Boolean).join(' · ');
  }
  if ($('startPicker')) $('startPicker').hidden = false;
}

async function chooseContinueTask() {
  if ($('startPicker')) $('startPicker').hidden = true;
  if (currentView && (currentView.archived || currentView.phase === 'done')) {
    switchView('workspace');
    toast('这条任务已结束，请新建任务；旧记录可在「历史记录」里看', true);
    return;
  }
  // 周测父任务没有旧单题的「继续上次」自动登录/自动接管；只回到工作台刷新逐题进度。
  if (weeklyParentNow()) {
    switchView('dashboard');
    await refreshSession();
    return;
  }
  switchView('dashboard');
  await refreshSession();
  // 每次改卷单独存：继续上次时载入该任务自己的配置和材料，不串到全局残留数据
  if (currentSession && currentSession.config) {
    // 继续上次任务时载入该会话自己的配置；normalizeCfg 是旧代码遗留的未定义函数
    cfg = { ...cfg, ...(currentSession.config || {}) };
    materials = normalizeMaterials(cfg.materials);
    assignment = Array.isArray(cfg.assignment) ? cfg.assignment : [];
    wsLoggedIn = true;
    wsInfoConfirmed = true;
    fillWorkspaceForm();
    renderWorkspace();
  }
  toast('已继续上次任务，正在后台自动登录并读取');
  // 继续任务：自动登录、自动读取、不弹确认框，接管后由 finishWorkspaceLogin 直接启动 WorkBuddy 循环
  if (!currentView || currentView.phase !== 'done') await workspaceOpenSite('continue');
}

async function chooseFreshTask() {
  if ($('startPicker')) $('startPicker').hidden = true;
  if ($('btnNewTask')) await $('btnNewTask').onclick();
}

// 老师只想进工作台核卷/看看，不想立刻触发「继续上次任务」的自动登录与接管：点右上角 × 走这里。
async function chooseCloseStartPicker() {
  if ($('startPicker')) $('startPicker').hidden = true;
  if (currentSession && currentView && !currentView.archived && currentView.phase !== 'done') {
    switchView('dashboard');
    await refreshSession();
  } else {
    switchView('workspace');
  }
}

// ---------- 复核结果看门狗 ----------
// 批次建好、子代理还在判的时候，软件必须一直等着收结果。
// 只靠 recheckRecords 里那个循环不够：软件重启、或循环提前收摊，判完的结果就没人收，
// 老师看到的就是「它明明在判，软件却不动了」。这里做一层兜底：只要批次还在、结果没齐，就接着收。
let recheckWatchTimer = null;
const recheckApplied = new Set();

function recheckApplyKey(batchAt, no) {
  if (window.RecheckState && typeof window.RecheckState.applyKey === 'function') {
    return window.RecheckState.applyKey(batchAt, no);
  }
  return `${String(batchAt || '')}|${String(no || '')}`;
}

// 重启/刷新后：已落盘且带本批 batchAt 的记录视为已应用，
// 防止 recheckApplied 内存 Set 清空后把整批复核结果重放一遍（重复改分/卡二评进度）。
function seedRecheckApplied(items, batchAt) {
  const recs = (currentSession && currentSession.records) || [];
  for (const it of (items || [])) {
    if (!it || !it.no) continue;
    const rec = recs.find(r => r && String(r.no) === String(it.no));
    if (rec && rec.recheckState && String(rec.recheckBatchAt || '') === String(batchAt || '')) {
      recheckApplied.add(recheckApplyKey(batchAt, it.no));
    }
  }
}

async function applyOneRecheckItem(it, batchAt) {
  if (!it || !it.no) return false;
  const watchKey = recheckApplyKey(batchAt, it.no);
  if (recheckApplied.has(watchKey)) return false;
  const recSeen = ((currentSession && currentSession.records) || []).find(r => r && String(r.no) === String(it.no));
  if (recSeen && recSeen.recheckState && String(recSeen.recheckBatchAt || '') === String(batchAt || '')) {
    recheckApplied.add(watchKey);
    return false;
  }
  const out = it.decidable === false
    ? { state: 'undecided', doubt: it.doubt || it.why || 'AI 判断不了', why: it.why }
    : (it.score == null
      ? { state: 'undecided', doubt: 'AI 说能判但没给分', why: it.why }
      : { state: 'changed', score: Number(it.score), why: it.why, doubt: '' });
  const wr = await window.api.sessionRecheckApply({
    no: it.no, ...out, point: it.point || null, points: Array.isArray(it.points) ? it.points : null,
    annotations: it.annotations || null,
    // 批次里带 fixedScore 的 = 分数老师已定，只重画红框，绝不动分
    boxOnly: it.fixedScore != null,
    // 二评批次的结果必须带 second，否则 changed/undecided 会直接改分、绕过三评。
    // 兜底监听和 recheckRecords 里的主循环走同一套判定。
    second: !!it.second,
    // 二评批次允许应用；同一批次同一份后端也会用 batchAt 去重，重放不会覆盖三评/老师定分。
    force: !!it.second,
    batchAt: String(batchAt || '')
  });
  if (wr && wr.ok) { recheckApplied.add(watchKey); return true; }
  return false;
}

function watchRecheckResults(label) {
  if (recheckWatchTimer) return;
  // 老师 2026-12-02 12:49：poll 偶发失败（!ok）不能永久停 timer——
  // 之前一次临时错误就 clearInterval，结果子代理判完了没人收、要老师重新点。改成连续失败才放弃。
  let failStreak = 0;
  recheckWatchTimer = setInterval(async () => {
    try {
      const r = await window.api.recheckBatchPoll();
      if (!r || !r.ok) {
        failStreak++;
        if (failStreak >= 10) { clearInterval(recheckWatchTimer); recheckWatchTimer = null; }
        return;
      }
      failStreak = 0;
      const items = r.items || [];
      const batchAt = String(r.createdAt || '');
      seedRecheckApplied(items, batchAt);
      let n = 0;
      for (const it of items) { if (await applyOneRecheckItem(it, batchAt)) n++; }
      if (n) { await refreshSession(); await refreshStats(true); }
      const appliedAll = !!r.total && items.length >= r.total
        && items.every(it => it && recheckApplied.has(recheckApplyKey(batchAt, it.no)));
      if (appliedAll) {
        clearInterval(recheckWatchTimer); recheckWatchTimer = null;
        await refreshSession();
        // 二评全维持原判没有三评路径收尾；全部应用后主动让后端按同一套 pending 口径收工。
        if (currentView && currentView.secondRecheck && !currentView.archived && currentView.phase !== 'done') {
          try { await window.api.sessionFinish({}); window.__secondComplete = true; } catch (e) {}
          await refreshSession(); await refreshStats(true);
        }
        setSimRecheckTip(`这一批 ${r.total} 份已判完，结果都收进来了`);
      }
    } catch (e) {}
  }, 3000);
  setSimRecheckTip(label || '批次已建好，等复核子代理判完，结果会自动收进来（不用再点）');
}

// 启动 / 刷新时：有没判完的批次就自动接着收，不用老师再点一次
async function resumeRecheckIfPending() {
  // 老师 12:49：去掉 recheckRunning 拦截——它只表示"老师在复核流程里"，
  // 但 watch timer 可能已被清，结果没人收。有批次就该接上收结果。
  if (recheckWatchTimer) return;
  if (window.__secondComplete) return;
  if (currentView && currentView.phase === 'done') return;
  try {
    const r = await window.api.recheckBatchPoll();
    if (!r || !r.ok || !r.total) return;
    const done = (r.items || []).length;
    if (done < r.total) {
      // 半小时前还没判完的批次当废弃，不去接它；已经判完（结果文件齐全）的批次任何时候都要接，
      // 否则重启后结果会躺着不进记录/不收工。
      const age = Date.now() - Number(r.createdAt || 0);
      // 已经有人判出结果（或过程文件已有票）说明不是无人认领的废弃批次：
      // 即使批次建好超过半小时，也必须继续收完。否则软件重启后会把正在跑的长批次
      // 当成旧任务丢下——界面还有进度，但自动入账的 watchdog 不会启动。
      const pr = typeof window.api.recheckBatchProgress === 'function'
        ? await window.api.recheckBatchProgress().catch(() => null)
        : null;
      const hasWork = done > 0 || !!(pr && pr.ok && Number(pr.done) > 0);
      if ((!Number.isFinite(age) || age > 30 * 60 * 1000) && !hasWork) return;
    }
    // 独立 AI 的二评批次没有 WorkBuddy 子代理来写结果，必须由软件自己接手请求模型。
    if (apiModeNow()) {
      if (currentView && currentView.secondRecheck && !recheckRunning && cfg && cfg.apiKey) {
        setTimeout(() => { launchSecondRecheck().catch(() => {}); }, 0);
      }
      return;
    }
    watchRecheckResults(`这批 ${r.total} 份还在判（已出 ${done} 条），软件会一直等并自动收结果`);
  } catch (e) {}
}

// 按需补图：session.json 已不再带 base64，列表里标 lazy-image 的缩略图进视口时再取。
function setupLazyImages() {
  const imgs = Array.from(document.querySelectorAll('img.lazy-image[data-no]'));
  if (!imgs.length) return;
  const io = new IntersectionObserver(entries => {
    for (const en of entries) {
      if (!en.isIntersecting) continue;
      const im = en.target;
      io.unobserve(im);
      const rec = (currentSession && currentSession.records || []).find(r => String(r.no) === im.dataset.no);
      if (rec) fillThumbElement(im, rec);
    }
  }, { root: null, rootMargin: '120px' });
  imgs.forEach(im => io.observe(im));
}

const origRenderPendingReviews = renderPendingReviews;
renderPendingReviews = function () {
  origRenderPendingReviews.apply(this, arguments);
  setTimeout(setupLazyImages, 0);
};

// ===== 周测后台采集子窗口（隐藏窗口，query weeklyWorker=1）=====
// 主窗口只显示周测父任务总览；这里按题顺序逐题过卷。每次 IPC 由主进程限定在
// 当前绑定的子会话作用域内（配置、离线路径、网站操作全部跟随子题），不触碰主窗口状态。
// 不调用 init()/bindAll()，因此不会启动主窗口的定时器、轮询、事件绑定与界面渲染。
let weeklyBgWorkerBusy = false;
async function weeklyWorkerMain() {
  window.__weeklyWorkerRun = async function (payload) {
    if (weeklyBgWorkerBusy) return { ok: false, error: '周测后台采集已在运行' };
    weeklyBgWorkerBusy = true;
    try {
      const parentId = String((payload && payload.parentId) || '').trim();
      if (!parentId) return { ok: false, error: '缺少周测父任务' };
      const report = async (obj) => { try { await window.api.weeklyBgProgress(Object.assign({ parentId }, obj || {})); } catch (e) {} };
      const bind = async (sid, label) => {
        const b = await window.api.weeklyBgBind(sid);
        if (!b || !b.ok) return { ok: false, error: (b && b.error) || (label || '绑定周测会话失败') };
        return { ok: true };
      };
      const bp = await bind(parentId, '绑定周测父任务失败');
      if (!bp.ok) return { ok: false, error: bp.error };
      // 用作用域内的只读汇总读取父会话；不调用 sessionOpen，避免它改写全局 CURRENT_FILE/CONFIG_FILE。
      const po = await window.api.sessionSummary();
      if (!po || !po.ok || !po.session) return { ok: false, error: (po && po.error) || '打开周测父任务失败' };
      try { if (window.api.siteSetSilent) await window.api.siteSetSilent(true); } catch (e) {}
      try { siteAwaitTeacherStart = false; siteRecovering = false; siteHardSilent = true; } catch (e) {}
      const parentCfg = JSON.parse(JSON.stringify(po.session.config || {}));
      cfg = parentCfg; currentSession = po.session; currentView = po.view || null; running = false;
      // 父会话下已有子会话（上次中断/重启）：读计划拿每题未归档子会话，交给执行器跳过已收满、续跑未收满的题。
      const existingByKey = {};
      try {
        const gp = await window.api.weeklyPlan({ parentId });
        if (gp && gp.ok && gp.enabled && Array.isArray(gp.lanes)) {
          for (const lane of gp.lanes) {
            if (lane && lane.key != null) existingByKey[lane.key] = Array.isArray(lane.children) ? lane.children.slice() : [];
          }
        }
      } catch (e) {}
      await report({ event: 'started', text: '周测后台采集已开始：按题顺序逐题过卷' });
      const out = await WeeklyMode.collectQuestionsInOrder({
        raw: parentCfg.weekly, parentId, parentConfig: parentCfg,
        existingChildren: existingByKey,
        openChild: async (childId, q) => {
          const b = await bind(childId, `绑定第${q.no}题子会话失败`);
          if (!b.ok) return { ok: false, error: b.error };
          const rr = await window.api.sessionSummary();
          if (!rr || !rr.session) return { ok: false, error: `打开第${q.no}题已有子会话失败` };
          currentSession = rr.session; currentView = rr.view || null; cfg = (rr.session && rr.session.config) || cfg; running = false;
          await report({ event: 'open-child', no: q.no, childId, text: `周测：继续第${q.no}题已收过的子会话（不重新创建）` });
          let link = null;
          try { link = WeeklyMode.weeklyParentOf(rr.session) || null; } catch (e) {}
          return { ok: true, childId, link: link || undefined };
        },
        createChild: async (childCfg, q) => {
          const r = await window.api.sessionNew({ config: childCfg, rubric: childCfg.rubric || '' });
          if (!r || !r.ok || !r.session || !r.session.id) return { ok: false, error: (r && r.error) || `创建第${q.no}题子会话失败` };
          const childId = r.session.id;
          const b = await bind(childId, `绑定第${q.no}题子会话失败`);
          if (!b.ok) return { ok: false, error: b.error };
          const rr = await window.api.sessionSummary();
          currentSession = (rr && rr.session) || r.session;
          currentView = (rr && rr.view) || r.view || null;
          cfg = (r.session && r.session.config) || childCfg; running = false;
          const target = Math.max(0, Number(childCfg.totalPapers) - Number((childCfg.offline && childCfg.offline.keepTail) || 0));
          await report({ event: 'create-child', no: q.no, childId, text: `周测：开始第${q.no}题过卷（目标 ${target} 份，留尾 ${(childCfg.offline && childCfg.offline.keepTail) || 0} 份）` });
          return { ok: true, childId };
        },
        runChild: async (created, q) => {
          const qInfo = q && typeof q === 'object' ? q : {};
          const no = qInfo.no || '';
          // 软件重启后受控网站窗口可能已关闭/登录态失效。必须先恢复网站，
          // 否则 siteEnsureTaskQuestion 会在进入 runGradingLoop() 前直接报“受控窗口未打开”，
          // 老师点主按钮只看到一句失败，已经采到的卷也永远续不上。
          let siteReady = null;
          try { siteReady = await ensureSiteOpen(); }
          catch (e) { siteReady = { ok: false, error: (e && e.message) || String(e) }; }
          if (!siteReady || siteReady.ok === false) {
            const why = (siteReady && siteReady.needLogin)
              ? `阅卷网站需要老师登录${siteReady.error ? '：' + siteReady.error : ''}`
              : `阅卷网站恢复失败${siteReady && siteReady.error ? '：' + siteReady.error : ''}`;
            toast(why + '。登录成功后点主按钮继续过卷', true, 15000);
            return { ok: false, error: why };
          }
          // 开跑前强制把受控阅卷窗口切到本题题号；不能再依赖两分钟节流的后台任务表同步。
          if (window.api.siteEnsureTaskQuestion) {
            let eq = null;
            try { eq = await window.api.siteEnsureTaskQuestion(); }
            catch (e) { eq = { ok: false, error: (e && e.message) || String(e) }; }
            if (!eq || eq.ok === false) {
              const why = (eq && (eq.error || eq.code)) || `未能切换到第${no}题`;
              return { ok: false, error: `第${no}题未开始过卷：${why}` };
            }
          }
          // 过卷期间每秒把当前题已收份数报给主窗口，工作台按普通采集口径逐份刷新。
          let progressBusy = false;
          let lastSig = '';
          const sendProgress = async () => {
            if (progressBusy) return;
            progressBusy = true;
            try {
              let all = [];
              if (typeof window.api.sessionCollectProgress === 'function') {
                const pr = await window.api.sessionCollectProgress();
                all = Array.isArray(pr && pr.records) ? pr.records : [];
              } else {
                const sm = await window.api.sessionSummary();
                const sess = sm && sm.session ? sm.session : null;
                all = Array.isArray(sess && sess.records) ? sess.records : [];
              }
              const key = WeeklyMode.questionKey(qInfo.key);
              const own = WeeklyMode.collectionState(qInfo, all.filter(r => {
                if (!r) return false;
                const tagged = WeeklyMode.questionKey(r.paperKey || '');
                return !tagged || tagged === key;
              }).map(r => Object.assign({}, r, { paperKey: qInfo.key })));
              const sig = `${own.collected}/${own.target}/${own.total}/${own.keepTail}`;
              if (sig === lastSig && lastSig) return;
              lastSig = sig;
              await report({ event: 'progress', no, collected: own.collected, target: own.target, total: own.total, keepTail: own.keepTail,
                text: `周测第${no}题：已收 ${own.collected}/${own.target} 份（留尾 ${own.keepTail}）` });
            } catch (e) {} finally { progressBusy = false; }
          };
          await sendProgress();
          const progressTimer = setInterval(() => { try { sendProgress(); } catch (e) {} }, 1000);
          const runStartedAt = Date.now();
          try {
            await runGradingLoop();
            // runGradingLoop 遇到未登录、需人工核对、闸门等会 toast 后 break。
            // 以前这里一律返回 ok:true，父任务只能显示“尚未收满”，老师点主按钮便无提示地原地打转。
            const bad = lastBadToast && lastBadToast.at >= runStartedAt ? lastBadToast.msg : '';
            return bad ? { ok: false, error: bad } : { ok: true };
          }
          catch (e) { return { ok: false, error: (e && e.message) || String(e) }; }
          finally { clearInterval(progressTimer); try { await sendProgress(); } catch (e) {} }
        },
        readChild: async () => {
          try { const sm = await window.api.sessionSummary(); return (sm && sm.records) || (sm && sm.session && sm.session.records) || []; } catch (e) { return []; }
        },
        onLane: async (lane) => {
          if (!lane) return;
          const text = lane.ready
            ? `周测第${lane.no}题已收满 ${lane.collected}/${lane.target} 份（留尾 ${lane.keepTail}）`
            : `周测第${lane.no}题：已收 ${lane.collected}/${lane.target} 份，还没到留尾点${lane.error ? '（' + lane.error + '）' : ''}`;
          await report({ event: 'lane', no: lane.no, childId: lane.childId || '', ready: lane.ready === true, lane, text });
        }
      });
      await report({ event: 'done', result: out || null, text: (out && out.ok) ? '周测逐题过卷已全部完成' : ((out && out.error) || '周测过卷未全部完成，已完成部分保留在各自子会话') });
      return out || { ok: false, error: '周测收集执行器没有返回结果' };
    } catch (e) {
      return { ok: false, error: '周测后台采集异常：' + ((e && e.message) || e) };
    } finally {
      weeklyBgWorkerBusy = false;
      running = false;
    }
  };
}

// 这些状态被 updateStartButton 等顶层函数引用，必须留在顶层作用域（不能随主窗口流程一起放进 else 块）。
let advisorWarned = false;
let advisorStallWarnedAt = 0;
let laneStandby = null;
let lastStandbyUpdateAt = 0;
let startFlagWarned = false;

if (window.__WEEKLY_WORKER__) {
  // 隐藏后台采集窗口：只等主窗口通过 executeJavaScript 调用 __weeklyWorkerRun。
  weeklyWorkerMain();
} else {
init();
setTimeout(() => { resumeRecheckIfPending(); }, 2500);
// 老师 2026-12-02 12:49：定时兜底——有复核批次在判、但没有任何收结果 timer 时自动接上。
// 防止 watch timer 被清/流程提前结束后，子代理判完了结果没人收。
// recheckRunning 时也要收：那个标志只是"老师在复核流程里"，不代表有人在收结果。
setInterval(() => { if (!recheckWatchTimer) resumeRecheckIfPending(); }, 30000);

// 老师 2026-12-03 23:57：advisor 没被派的问题——主控结束回合后，wake 文件叫不醒它。
// 开跑后每 30 秒检测：批改已开始但 offline/advisor/ 不存在 → 说明主控漏派了 advisor，
// 写醒目的 flag + toast 提醒老师（让老师发一条消息给主控让它补派）。只提醒一次，不刷屏。
setInterval(async () => {
  if (advisorWarned || !running || !currentSession) return;
  // F147：API 模式全程不需要 WB 主控/哨兵（内置 worker 自己 tick、不会静默停跳）——
  // 不弹「派 advisor」的 WB 话术，也不算漏派。
  if (apiModeNow()) { advisorWarned = true; return; }
  try {
    const st = await window.api.advisorState().catch(() => null);
    if (st && st.exists) { advisorWarned = true; return; }   // 已派，停提醒
    const started = gradingRunStartedAt && (Date.now() - gradingRunStartedAt > 120000);
    if (!started) return;   // 开跑 2 分钟内不急
    advisorWarned = true;
    toast('兜底观察代理（advisor）还没被派——请在 WorkBuddy 会话发一句「派 advisor 读 _兜底观察代理.md 开始观察」，主控才会补派（文件叫不醒已结束回合的主控）', true, 12000);
  } catch (e) {}
}, 30000);
// v378 硬闸提醒：会话已建、running 还没起来、主控没写 start.flag → 显性提示老师发一句。
// 关掉了软件自救慢补（隐性空转），必须让老师/主控知道"卡在等flag"。
// v389（2026-12-05）：哨兵断链检测——advisor 派过但报告 >6 分钟没更新（正常每5分钟一份）。
// 会话断了没人续 wait_phase.sh、relay 堆积没人派→死锁。软件够不着 WB 会话，只能显性提醒老师发一句。
// v399：停跳待命态——主进程 all-lanes-down 写了 pause-state，子代理还没恢复心跳时，
// 主按钮显示「等待子代理接管（已收分保住进度）」，不是误导性的「批改中…」。
setInterval(async () => {
  if (!running || !currentSession || (currentView && currentView.archived)) return;
  if (Date.now() - advisorStallWarnedAt < 10 * 60000) return;
  try {
    const st = await window.api.advisorState().catch(() => null);
    if (!st || !st.ok || !st.exists || !st.lastReportAt) return;
    const ageMin = (Date.now() - st.lastReportAt) / 60000;
    if (ageMin > 6) {
      advisorStallWarnedAt = Date.now();
      toast('兜底哨兵（advisor）报告已 ' + Math.round(ageMin) + ' 分钟没更新——哨兵会话可能断了，没人盯着补派。请在 WorkBuddy 会话发一句「新派一个 advisor 读 _兜底观察代理.md 继续哨兵，并按 relay-need 派活」', true, 20000);
    }
  } catch (e) {}
}, 30000);
// v399：停跳待命态检测（独立短定时器，每10秒）——读主进程写的 pause-state，
// 子代理心跳恢复(任一 result.jsonl 在动/心跳新)就自动清掉待命、恢复普通文案。
setInterval(async () => {
  if (!running || !currentSession || (currentView && currentView.archived)) return;
  try {
    const st = await window.api.advisorState().catch(() => null);
    const ps = st && st.pauseState;
    let lanesAlive = 0;
    try {
      const ls = await window.api.offlineStatus();
      // laneState 的字段是 online / lastSeenSec；旧代码读不存在的 ageSec，lanesAlive 恒为 0。
      if (ls && ls.laneState) lanesAlive = ls.laneState.filter(x => x
        && (x.online === true || (x.lastSeenSec != null && Number(x.lastSeenSec) <= 90))).length;
    } catch (e) {}
    // 同一场切到下一题会新建 session；旧题的 all-lanes-down 暂停态是全局文件，
    // 若不清它会覆盖新题收集期的主按钮（“等待子代理接管”），让人误以为过卷停了。
    const collectingNewQuestion = !!(currentSession && currentSession.offlinePhase === 'collect');
    const offNow = (currentView && currentView.offline) || {};
    // 只有还没有评分结论的卷才需要等子代理。graded 等软件回评，undecided 等老师定分，
    // rescored 已全部收齐；把后三类算进来会让已判完的批次永远显示「等待子代理接管」。
    const offPending = Number(offNow.wait || 0) + Number(offNow.sent || 0);
    // pause-state 是主进程写的历史快照：8路结果已经全录完后它不会自己清。
    // 只有在本地确实还有待判/待回写时才待命，否则会把主按钮永远盖成“等待子代理接管”。
    const shouldStandby = !collectingNewQuestion && offPending > 0
      && !!(ps && ps.reason === 'all-lanes-down' && lanesAlive < 2);
    const changed = shouldStandby !== !!laneStandby;
    const hadStandby = !!laneStandby;
    if (changed) {
      laneStandby = shouldStandby ? ps : null;
      try { updateStartButton(); } catch (e) {}
      if (shouldStandby) toast('子代理已全停，已判的分和进度都保住了；软件进入待命，等子代理接管后自动继续', true, 12000);
      else if (offPending <= 0) toast('本轮评分结果已收齐，等你核对下一步', false, 6000);
      else if (lanesAlive >= 2) toast('评分子代理已恢复，接着批改', false, 6000);
      else if (hadStandby) toast('评分队列状态已更新，请按主按钮提示继续', false, 6000);
    }
    lastStandbyUpdateAt = Date.now();
  } catch (e) {}
}, 10000);

// F190：自动对齐网站进度——换电脑/新会话/重开软件后，进度不再停在 0。
// 原 syncSiteTaskList 只在批改循环里调（7561行），工作台不跑批改循环就永远不读网站。
// 这里启动后强制读一次、之后每 2 分钟对齐（复用内部节流，失败静默退回本地）。
setTimeout(() => { try { syncSiteTaskList(true); } catch (e) {} }, 5000);
setInterval(() => {
  try {
    if (!currentSession || (currentView && currentView.archived)) return;
    syncSiteTaskList();
  } catch (e) {}
}, 2 * 60 * 1000);

// 8路判分阶段只更新「等待 WB 开始 / 8路判分中 / 中断」标签，不做任何闸门判断。
// 中断判定：start.flag 已写 + 回评速度(speedDone)连续 COLLECT_STALL_MS 没增长。
setInterval(async () => {
  if (!currentSession || !collectDispatched()) {
    if (collectStartFlagOn || collectInterrupted) {
      collectStartFlagOn = false;
      collectInterrupted = false;
      updateStartButton();
    }
    collectLastSpeedDone = -1;
    collectNoSpeedSince = 0;
    return;
  }
  try {
    const st = await window.api.startFlagState().catch(() => null);
    const on = !!(st && st.exists);
    let dirty = false;
    if (on !== collectStartFlagOn) {
      collectStartFlagOn = on;
      dirty = true;
    }
    if (!on) {
      if (collectInterrupted) { collectInterrupted = false; dirty = true; }
      collectLastSpeedDone = -1;
      collectNoSpeedSince = 0;
    } else {
      const stats = await window.api.sessionStats().catch(() => null);
      const speed = stats && stats.ok ? Number(stats.speedDone) || 0 : 0;
      const now = Date.now();
      if (collectLastSpeedDone < 0 || speed > collectLastSpeedDone) {
        collectLastSpeedDone = speed;
        collectNoSpeedSince = now;
        if (collectInterrupted) { collectInterrupted = false; dirty = true; }
      } else if (!collectInterrupted && now - collectNoSpeedSince >= COLLECT_STALL_MS) {
        // 老师口径：回评速度连续一段时间不涨就按「中断」处理，不另设派活/换班确认；
        // 速度恢复后下一轮自动清掉中断标记。
        collectInterrupted = true;
        dirty = true;
      }
    }
    if (dirty) updateStartButton();
  } catch (e) {}
}, 5000);
setInterval(async () => {
  // F119：第三批 AI 接管状态持续刷新（和 start.flag 提醒共用同一定时器）
  try { const q = await window.api.startFlagState().catch(() => null); window.__batch3AiOn = !!(q && q.exists); } catch (e) {}
  // F139：API 模式没有 WB 主控、不写 start.flag——不弹「去 WorkBuddy 写 flag」误导老师。
  if (cfg && cfg.aiMode && cfg.aiMode !== 'wbproxy') return;
  if (startFlagWarned || !currentSession || running) return;
  try {
    const st = await window.api.startFlagState().catch(() => null);
    if (st && st.exists) { startFlagWarned = true; return; }
    toast('主控还没写 start.flag，软件停在「等待开始」不空转——请在 WorkBuddy 会话发一句「写 wbproxy/start.flag 开始批改」', true, 15000);
    startFlagWarned = true;   // 只提醒一次，不刷屏
  } catch (e) {}
}, 30000);

// 分类面板打开期间自动刷新（5秒，跟判分/回评轮询同频）：只在面板可见时读，
// 数据没变不重绘（避免打断点击/滚动）；重绘时保留原滚动位置。
setInterval(async () => {
  const box = $('classifyView');
  if (!box || box.hidden || classifyPollBusy) return;
  classifyPollBusy = true;
  try {
    const r = await window.api.sessionClassify({}).catch(() => null);
    if (!r || !r.ok) return;
    let sig = '';
    try { sig = JSON.stringify(r); } catch (e) { sig = ''; }
    if (sig && sig === classifyLastJson) {
      if ($('classifyCount')) $('classifyCount').textContent = String(canonicalView(currentView || {}).finalDone || 0);
      return;
    }
    if (sig) classifyLastJson = sig;
    const grid = $('classifyGrid');
    const top = grid ? grid.scrollTop : 0;
    classifyData = r;
    renderClassifyView();
    if (grid) grid.scrollTop = top;
  } catch (e) {
  } finally {
    classifyPollBusy = false;
  }
}, 5000);

// 阶段主控统一 tick：只有 tail 阶段才调用尾卷看守；收集/判分期只走离线后台模块。
registerStageJob({
  name: 'tailWatch',
  intervalMs: 2500,
  when: () => pipelineStageName() === 'tail',
  run: async () => { await tailDirectWatchTick(); }
});
// 周测父任务：定时把 WB 子代理写好的结果行入账到各子会话并刷新工作台汇总（只入账，不写网站）。
registerStageJob({
  name: 'weeklyParentPoolPoll',
  intervalMs: 5000,
  when: () => weeklyParentJobsNeeded() && !document.hidden,
  run: async () => { await weeklyPoolPollTick(); }
});
// 周测父任务：AI 分收齐且受控阅卷网站已登录时，自动把 graded 结果对账/写回/回读确认，
// 并把网站已确认的结果同步回子任务记录。未登录只做静默只读探测，不会自动弹登录窗或乱点网站。
registerStageJob({
  name: 'weeklyParentSiteWriteback',
  intervalMs: 1800,
  when: () => weeklyParentJobsNeeded() && !document.hidden,
  run: async () => { await weeklySiteAutoTick(); }
});
setInterval(() => { stageDispatcherTick().catch(() => {}); }, 500);
// 批改/回写在跑时，卡片与副标题跟随主进程的轻量快照（约 1 秒）；切回前台立即补一次。
setInterval(() => {
  if (running || offlineOn() || recheckRunning) syncLiveStats();
}, 1000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && (running || offlineOn() || recheckRunning)) syncLiveStats();
});
// 调试探针：只读查看当前阶段和注册模块，不参与业务流程。
window.__stageDebug = () => ({
  stage: pipelineStageName(),
  jobs: __stageJobs.map(j => ({ name: j.name, intervalMs: j.intervalMs, busy: j.busy, nextInMs: Math.max(0, j.nextAt - Date.now()) }))
});
// AI 主控提交/更新标准答案后，主进程会通知；已打开的核对页无需退出重进即可看到结果。
if (window.api.onRubricAiUpdated) {
  window.api.onRubricAiUpdated(async (p) => {
    try {
      if (p && p.weekly === true) {
        // 周测父任务：某题子会话的 rubric.ai.json 已由软件自动验收并建好该题判分清单。
        // 刷新周测计划与主按钮；不改当前会话、不自动派评分子代理（要老师点主按钮复制口令唤 WB）。
        let res = null;
        try { res = await refreshWeeklyParentPlan(); } catch (e) {}
        try { updateStartButton(); } catch (e) {}
        toast(`周测：已后台接收第 ${(p.nos || []).join('、')} 题的标准答案并同步到判分清单；软件只负责接收，不审批、不阻塞，WB 收到老师确认后可直接派子代理。`, false, 7000);
        return;
      }
      await loadFocusedRubric();
      renderReviewRubric();
      if ($('simRubricText')) renderReviewRubric('simRubricText', 'simRubricMeta');
      toast('AI 已核对原答案，本题标准答案与评分要点已自动更新；只有答案自身涉及画图时才附原图裁片。', false, 5000);
    } catch (e) {}
  });
}
}
