const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('api', {
  onSiteReady: (cb) => { ipcRenderer.on('site-ready-for-takeover', () => cb()); },
  // 内嵌网站视图挂载/卸载：用来显示/隐藏顶部的「返回工作台」工具栏
  onSiteViewVisibility: (cb) => { ipcRenderer.on('site-view-visibility', (e, p) => cb(p)); },
  onWbStartRequested: (cb) => { ipcRenderer.on('wb-start-requested', () => cb()); },
  startFlagState: () => ipcRenderer.invoke('start-flag-state'),
  onFeedbackRecheckReady: (cb) => { ipcRenderer.on('feedback-recheck-ready', (e, p) => cb(p)); },
  onWbProxyLateResult: (cb) => { ipcRenderer.on('wb-proxy-late-result', (e, p) => cb(p)); },
  onStuckReport: (cb) => { ipcRenderer.on('stuck-report', (e, p) => cb(p)); },
  onStuckHint: (cb) => { ipcRenderer.on('stuck-hint', (e, p) => cb(p)); },
  onStuckRecovered: (cb) => { ipcRenderer.on('stuck-recovered', (e, p) => cb(p)); },
  stuckState: () => ipcRenderer.invoke('stuck-state'),
  openWorkbuddy: () => ipcRenderer.invoke('open-workbuddy'),
  copyText: (text) => ipcRenderer.invoke('copy-text', { text }),
  sessionStats: () => ipcRenderer.invoke('session-stats'),
  appVersion: () => ipcRenderer.invoke('app-version'),
  revealPath: (file) => ipcRenderer.invoke('reveal-path', { file }),
  readTaskInfo: () => ipcRenderer.invoke('read-task-info'),
  getPaths: () => ipcRenderer.invoke('get-paths'),
  reportLiveProgress: (p) => ipcRenderer.invoke('report-live-progress', p),
  getLiveProgress: () => ipcRenderer.invoke('get-live-progress'),
  readConfig: () => ipcRenderer.invoke('read-config'),
  writeConfig: (cfg) => ipcRenderer.invoke('write-config', cfg),
  wakeWorkbuddy: () => ipcRenderer.invoke('wake-workbuddy'),
  gradeAgentState: () => ipcRenderer.invoke('grade-agent-state'),
  minimizeWorkbuddy: () => ipcRenderer.invoke('minimize-workbuddy'),
  focusMainWindow: () => ipcRenderer.invoke('focus-main-window'),
  readWorkbuddyModels: () => ipcRenderer.invoke('read-workbuddy-models'),

  listProfiles: () => ipcRenderer.invoke('list-profiles'),
  saveProfile: (p) => ipcRenderer.invoke('save-profile', p),
  saveRubric: (name, text) => ipcRenderer.invoke('save-rubric', name, text),
  getRubric: (name) => ipcRenderer.invoke('get-rubric', name),
  offlineRubricRead: () => ipcRenderer.invoke('offline-rubric-read'), // F172：优先读已按题号裁剪的评分细则

  pickImage: () => ipcRenderer.invoke('pick-image'),
  pickMaterials: () => ipcRenderer.invoke('pick-materials'),
  parseFiles: (paths) => ipcRenderer.invoke('parse-files', paths),
  getFilePath: (file) => { try { return webUtils.getPathForFile(file); } catch { return ''; } },
  aiScore: (payload) => ipcRenderer.invoke('ai-score', payload),
  // 复核走独立批次：软件写本地 batch.json，复核子代理读它判，软件读 result.json
  recheckBatchStart: (payload) => ipcRenderer.invoke('recheck-batch-start', payload),
  recheckBatchPoll: () => ipcRenderer.invoke('recheck-batch-poll'),
  recheckBatchCancel: () => ipcRenderer.invoke('recheck-batch-cancel'),
  // F139：API 模式内置 AI 复核（读批次给前端判、写结果走现有落库链）
  recheckAiBatch: () => ipcRenderer.invoke('recheck-ai-batch'),
  recheckAiImage: (p) => ipcRenderer.invoke('recheck-ai-image', p),
  recheckAiResult: (p) => ipcRenderer.invoke('recheck-ai-result', p),
  // F119：第三批唤醒闸门
  batch3StartState: () => ipcRenderer.invoke('batch3-start-state'),
  batch3MarkStart: () => ipcRenderer.invoke('batch3-mark-start'),
  batch3ClearStart: () => ipcRenderer.invoke('batch3-clear-start'),
  recheckInstruction: (payload) => ipcRenderer.invoke('recheck-instruction', payload),
  // 离线并行批改：先过卷占位、几路子代理并行判、凑够一批再回评补真分
  offlineDispatch: (p) => ipcRenderer.invoke('offline-dispatch', p),
  offlinePoll: () => ipcRenderer.invoke('offline-poll'),
  gradeBuildStaticBatches: () => ipcRenderer.invoke('grade-build-static-batches'),
  // F132 API 判分模块（独立入口，和 WB 主按钮并行；只替换判分岗位）
  apiJudgePending: () => ipcRenderer.invoke('api-judge-pending'),
  apiJudgeSubmit: (p) => ipcRenderer.invoke('api-judge-submit', p),
  apiJudgeHeartbeat: (p) => ipcRenderer.invoke('api-judge-heartbeat', p),
  // F144：API 批改运行状态持久化（软件重启后自动续跑）
  apiRunState: () => ipcRenderer.invoke('api-run-state'),
  apiRunMark: (p) => ipcRenderer.invoke('api-run-mark', p),
  apiRunClear: () => ipcRenderer.invoke('api-run-clear'),
  apiAnnotateBackfill: () => ipcRenderer.invoke('api-annotate-backfill'),   // F146：补历史卷红框
  apiReasonBackfill: () => ipcRenderer.invoke('api-reason-backfill'),       // F155b：补历史卷判断理由
  // F149：API 模式内置 AI 分类 worker（岗位保留、WB 分类子代理去掉）
  classifyAiTask: (p) => ipcRenderer.invoke('classify-ai-task', p),
  classifyAiResult: (p) => ipcRenderer.invoke('classify-ai-result', p),
  classifyAiHeartbeat: () => ipcRenderer.invoke('classify-ai-heartbeat'),
  // F152：和 WB 口径一致——写口径卡 + 矛盾复核
  classifyAiRules: (p) => ipcRenderer.invoke('classify-ai-rules', p),
  classifyAiRecheck: (p) => ipcRenderer.invoke('classify-ai-recheck', p),
  offlineSelfResult: (p) => ipcRenderer.invoke('offline-self-result', p),
  offlineRescorePlan: () => ipcRenderer.invoke('offline-rescore-plan'),
  offlineRescueFake: () => ipcRenderer.invoke('offline-rescue-fake-submitted'),
  offlineStatus: () => ipcRenderer.invoke('offline-status'),
  // 老师 2026-12-03 23:57：兜底观察代理是否已被派（目录/报告存在性）
  advisorState: () => ipcRenderer.invoke('advisor-state'),
  batchInfo: () => ipcRenderer.invoke('batch-info'),
  batchMarkDone: () => ipcRenderer.invoke('batch-mark-done'),
  offlineInstruction: (payload) => ipcRenderer.invoke('offline-instruction', payload),
  offlineReset: () => ipcRenderer.invoke('offline-reset'),
  // 收工信号：本轮批完给 8 路子代理统一发 stop.txt；要继续批就撤掉
  offlineFinishLanes: (p) => ipcRenderer.invoke('offline-finish-lanes', p),
  offlinePauseState: (why) => ipcRenderer.invoke('offline-pause-state', why),
  offlineClearStops: () => ipcRenderer.invoke('offline-clear-stops'),
  gradeResumeMark: () => ipcRenderer.invoke('grade-resume-mark'),

  sessionNew: (payload) => ipcRenderer.invoke('session-new', payload),
  configNewTask: () => ipcRenderer.invoke('config-new-task'),
  sessionCurrent: () => ipcRenderer.invoke('session-current'),
  sessionSummary: () => ipcRenderer.invoke('session-summary'),
  sessionImage: (p) => ipcRenderer.invoke('session-image', p),
  sessionList: () => ipcRenderer.invoke('session-list'),
  sessionOpen: (id) => ipcRenderer.invoke('session-open', id),
  sessionHistoryRecords: (id) => ipcRenderer.invoke('session-history-records', id),
  sessionDelete: (id) => ipcRenderer.invoke('session-delete', id),
  sessionRecord: (p) => ipcRenderer.invoke('session-record', p),
  collectMarkComplete: () => ipcRenderer.invoke('collect-mark-complete'),
  collectPrepareDispatch: () => ipcRenderer.invoke('collect-prepare-dispatch'),
  collectSetPhase: (phase) => ipcRenderer.invoke('collect-set-phase', phase),
  sessionDraw: () => ipcRenderer.invoke('session-draw'),
  sessionConfirm: (p) => ipcRenderer.invoke('session-confirm', p),
  sessionCorrect: (p) => ipcRenderer.invoke('session-correct', p),
  sessionReviewScore: (p) => ipcRenderer.invoke('session-review-score', p),
  sessionOfflineScore: (p) => ipcRenderer.invoke('session-offline-score', p),
  sessionHardOpinion: (p) => ipcRenderer.invoke('session-hard-opinion', p),
  sessionDropRecord: (p) => ipcRenderer.invoke('session-drop-record', p),
  sessionReviewUndo: (p) => ipcRenderer.invoke('session-review-undo', p),
  sessionSimilar: (p) => ipcRenderer.invoke('session-similar', p),
  // 未给分的卷按答案归类（全局，不按批次）
  sessionClassify: (p) => ipcRenderer.invoke('session-classify', p),
  sessionFeedbackMark: (p) => ipcRenderer.invoke('session-feedback-mark', p),
  sessionFeedbackUndo: (p) => ipcRenderer.invoke('session-feedback-undo', p),
  sessionFeedbackEdit: (p) => ipcRenderer.invoke('session-feedback-edit', p),
  sessionFeedbackPreview: (p) => ipcRenderer.invoke('session-feedback-preview', p),
  sessionRecheckApply: (p) => ipcRenderer.invoke('session-recheck-apply', p),
  rulesRollbackPreview: () => ipcRenderer.invoke('rules-rollback-preview'),
  classifyRecheckPoll: () => ipcRenderer.invoke('classify-recheck-poll'),
  classifyRecheckDone: (p) => ipcRenderer.invoke('classify-recheck-done', p),
  thirdReviewPlan: () => ipcRenderer.invoke('third-review-plan'),
  thirdReviewApply: (p) => ipcRenderer.invoke('third-review-apply', p),
  sessionRejectChange: (p) => ipcRenderer.invoke('session-reject-change', p),
  sessionRejectUndo: (p) => ipcRenderer.invoke('session-reject-undo', p),
  sessionAuditLevel: (p) => ipcRenderer.invoke('session-audit-level', p),
  sessionMarkSubmitted: (p) => ipcRenderer.invoke('session-mark-submitted', p),
  tailCleanUnscored: () => ipcRenderer.invoke('tail-clean-unscored'),
  sessionApprove: () => ipcRenderer.invoke('session-approve'),
  sessionFinish: () => ipcRenderer.invoke('session-finish'),
  // 归档：冻结会话、断开网站、清空剩余待办（成绩与原卷原样保留）
  sessionArchive: () => ipcRenderer.invoke('session-archive'),

  openGradingSite: (url) => ipcRenderer.invoke('open-grading-site', url),
  loadCredential: (site) => ipcRenderer.invoke('cred-load', site),
  saveCredential: (account, password, site, opts) => ipcRenderer.invoke('cred-save', account, password, site, opts),
  clearCredential: (site) => ipcRenderer.invoke('cred-clear', site),
  siteAutofillLogin: () => ipcRenderer.invoke('site-autofill-login'),
  siteCaptureCredentials: () => ipcRenderer.invoke('site-capture-credentials'),
  siteHideWindow: () => ipcRenderer.invoke('site-hide-window'),
  siteShowWindow: () => ipcRenderer.invoke('site-show-window'),
  // 短暂露一下受控窗口（不抢焦点、几秒自动收回），换卷卡顿时用，不会破坏静默
  sitePeek: (p) => ipcRenderer.invoke('site-peek', p),
  confirmGradingInfo: (payload) => ipcRenderer.invoke('confirm-grading-info', payload),
  listSites: () => ipcRenderer.invoke('sites-list'),
  rememberSite: (url, subject) => ipcRenderer.invoke('sites-remember', url, subject),
  siteReadPaper: () => ipcRenderer.invoke('site-read-paper'),
  siteProfile: () => ipcRenderer.invoke('site-profile'),
  siteReadStatus: () => ipcRenderer.invoke('site-read-status'),
  // F259：点开始阅卷时带老师选中的题号，按题号进对应题
  siteClickTask: (targetNo) => ipcRenderer.invoke('site-click-task', { targetNo }),
  siteGotoPaper: (no) => ipcRenderer.invoke('site-goto-paper', no),
  siteReadAssignment: () => ipcRenderer.invoke('site-read-assignment'),
  // F259：读任务列表所有题目（让老师选题，不只读当前打开的那道）
  siteListTasks: () => ipcRenderer.invoke('site-list-tasks'),
  siteImage: () => ipcRenderer.invoke('site-image'),
  secondBuildForm: (rows) => ipcRenderer.invoke('second-build-form', { rows }), // F247：按任务总数建满二评表单(三要素齐全)
  // 后台只读一次任务列表（隐藏窗口，不打断批改）：拿网站真实的「已阅量 / 平均分」
  siteSyncTaskList: () => ipcRenderer.invoke('site-sync-tasklist'),
  siteNoteDistributed: (total) => ipcRenderer.invoke('site-note-distributed', { total }), // F169：分发量变化检测
  siteExceptionList: () => ipcRenderer.invoke('site-exception-list'), // F173：网站异常记录
  tailDirectFetch: () => ipcRenderer.invoke('tail-direct-fetch'),       // F178：尾卷老师直判-抓当前卷
  tailDirectSubmit: (p) => ipcRenderer.invoke('tail-direct-submit', p), // F178：尾卷老师直判-交分
  siteWindowStatus: () => ipcRenderer.invoke('site-window-status'),
  siteSetSilent: (on) => ipcRenderer.invoke('site-set-silent', on),
  siteRememberLogged: () => ipcRenderer.invoke('site-remember-logged'),
  siteEval: (code) => ipcRenderer.invoke('site-eval', code),
  siteCapture: () => ipcRenderer.invoke('site-capture'),
  siteFillScore: (score) => ipcRenderer.invoke('site-fill-score', score),
  siteSubmitScore: (score, opts) => ipcRenderer.invoke('site-submit-score', (opts && opts.review) ? { score, review: true } : score),
  siteWaitNext: (no, timeout) => ipcRenderer.invoke('site-wait-next', no, timeout),
  paperRefetchImages: (p) => ipcRenderer.invoke('paper-refetch-images', p),

  exportCsv: (rows) => ipcRenderer.invoke('export-csv', rows),
  exportDiagnostics: () => ipcRenderer.invoke('export-diagnostics'),  // F188：一键导出诊断包到桌面
  tailDiagWrite: (step, detail) => ipcRenderer.invoke('tail-diag-write', step, detail)  // F189：连续判等待诊断
});
