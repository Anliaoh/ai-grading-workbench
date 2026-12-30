# 02 · 旧软件稳定版（当前发布主线）

> 软件版本 **v1.9.514**。这是有完整界面与业务流程的 Electron 主程序，**已适配智学网与上进网两套真实阅卷流程**；其中上进网已完成完整适配并通过一次 937 份真实任务跑通自动登录、0 分过卷、一评、逐点复核、教师处理与自动回写，智学网继续使用既有稳定适配。`main.js` + `preload.js` + `src/app.js` 负责编排，可单测的公共规则放 `src/` 下独立模块，网站差异只放 `src/site-adapters/`。
>
> **已发布稳定单题基线：`d71365d`（2026-12-26，工作分支 `fix/stage-sync-20261222`）。** 其后智学历史恢复/考试绑定修复到 `5b4962c`；部署记录、验证证据、本轮保留成绩的口径与尚未验收项见 [2026-12-26 交接](../docs/交接-20261226.md)。
>
> **注意：仓库 HEAD（`38ad11b`）含未发布的周测开发骨架。** 它已有隔离内核、源码接线、顺序收集骨架、评分池按会话隔离、卷级题目身份持久化、逐题过卷重启恢复起步、逐题结果落盘账本、子会话已判结果入账（含保存时自动入账）、账本 IPC、注入式逐题写回/回读对账驱动器、把账本写回接到智学网既有单题回评通道的桥与 IPC、把账本 `unknown` 经智学网只读阅卷记录表回读对账的桥与 IPC、把只读对账与逐题写回串成单轮并加进程内单飞互斥的维护周期 IPC、父任务一次驱动名下未归档子会话执行隔离离线轮询的评分池轮询 IPC，以及真实子会话仅以 `config.weeklyParent` 登记归属时的路径隔离/身份识别修复、批阅记录分享包导出/导入保留周测配置与卷级 `paperKey` 身份、可由主进程显式启动的维护节拍器 IPC（`weekly-ledger-ticker-start/stop/status`，按间隔经单飞锁驱动对账→写回周期，默认不自动运行）、可由主进程显式启动的评分池轮询节拍器 IPC（`weekly-pool-ticker-start/stop/status`，按间隔经同一把单飞锁驱动既有串行评分池轮询，默认不自动运行）、每题材料/标准版本号随配置/子会话归属/卷面记录/分享包留痕（`c911fb0`），以及改版门槛的强制执行（`4e03ba8`：材料/标准版本快照与父任务当前配置不一致的旧子会话不计数、不续跑、不入账、不写回/回读对账/轮询，只在 `staleChildren` 提示）、以及按需生成的 WB proxy 外部主控只读目录清单（`f2c546a`：把每题可用子会话的独占 `wbproxy` 目录投影到 `sessions/<parentId>/weekly/wbproxy-manifest.json`，旧版本子会话只进 `staleChildren`，不自动触发轮询/写回），以及标准答案先行分发与子会话 rubric 自动验收（`38ad11b`：`weekly-dispatch` 对缺 rubric 的题先出 `buildWeeklyRubricPrompt` 核对指令交总控，前台周测父任务每秒 `weeklyRubricSync` 硬验收子会话 `offline/rubric.ai.json`，通过后生成 `p1/batch.json`/`p1/instruction.md`，界面收到 `rubric-ai-updated {weekly:true}` 刷新并提示）；多题同时过卷、逐题评分分发、写回/回读对账周期的界面与主循环自动调用接线、正式界面和安装版验收仍未完成。不要将 HEAD 整体覆盖安装版，也不要打开真实任务的 `weekly.enabled`。详见 [周测未完成交接（2026-12-29）](../docs/交接-20261229-周测未完成.md)。

> **周测最新进展（2026-12-30 傍晚，`b3785ef`）**：上面“尚未接线”的较早描述已被覆盖。受控智学接管、只读对账、逐题写回、回读确认与幂等回填已在隔离 dev 对真实站点完成验收。AI 评分成绩197份写回后，老师手工定分的第19题2份也由账本自动补写并回读确认：**最终199/199份成绩 `written` 且逐份回读确认**（第19题75、第20题69、第21题55）。父页当前口径：总237 / 已批改222（199份写回 + 23份采集时已确认零分）/ 待批改15（6份难卷均第20题待老师定分 + 9份留尾）/ 均分4.0。`743648d` 修会话作用域和账本 owner；`1925f65` 修写回实时回填、自动进入阅卷列表、数值口径与题号守卫；`27252b7` 修身份补齐后的待写回重排、盘点后重新定位选中行及无效果失败的在途标记清理；`b3785ef` 修老师手工定分后记录已 `rescored`、账本仍有待写回时自动调度停止的问题。全套 **71文件424项通过**。仍仅隔离 dev 真站实测，未安装版验收、未升版本、未发布；详见[最新交接](../docs/交接-20261229-周测未完成.md)。

## 运行

```powershell
npm install
npm start
```

依赖：`electron@45`、`mammoth`、`pdfjs-dist`、`xlsx`。源码不含账号密码、会话、卷图、成绩等运行时数据。仓库根执行 `node --test tests/*.test.js` 跑行为/静态回归测试；当前保留 71 个测试文件、424 项通过（含周测纯逻辑、VM 隔离夹具、真实作用域源码回归和静态接线检查，不等于周测端到端验收）。

## 架构地图

```text
受控网站页面（Electron WebContentsView / 悬浮查看窗）
  ▲ 页面识别、点击、DOM/接口回读只由站点适配器实现
  │
main.js ──▶ site-adapters/index.js ──▶ zhixue.js（智学） | sipd.js（上进）
  │
  ├─▶ grading/、grade-score-contract.js、recheck-point-repair.js 等纯模块（main + renderer 共用）
  ├─▶ offline/p*/result.jsonl、annotate.jsonl、grade-contract.jsonl（判分、标注、拒绝/审计）
  ├─▶ offline/task-state.json、review-inventory.json（WorkBuddy 主控协同）
  ├─▶ offline/wbproxy/（主控唤醒、评分/核对指令、start.flag、日志）
  └─▶ sessions/*.json / config.json（成绩、队列、回执、证明、进度）
     │ 显式 IPC（preload.js）
     ▼
src/app.js + index.html + styles.css（工作台、教师核对、复核/收尾/诊断）

浏览器守护 watchdog（站点回退/健康恢复）+ 离线结果轮询 + 单一网站操作队列
```

## 入口与站点适配

| 文件 | 职责 |
|---|---|
| `main.js` | Electron 主进程与业务编排：懒加载受控站点、登录与恢复、任务采集/判分/回写、原子保存会话、从离线结果计算逐点票、拒收绑定错误、写回与全表核验、IPC、浏览器看门狗。仍有大型历史编排段，不能误以为一切规则都已拆出 |
| `preload.js` | 暴露给渲染界面的有限显式 API；新增主进程能力必须经白名单 |
| `src/app.js`、`src/index.html`、`src/styles.css` | 工作台、抽检/难卷/待核对、教师定分、复核按钮与实时进度、导入导出和诊断 |
| `src/site-adapters/zhixue.js` | **智学专属**：页面识别、切题、过卷、回评/尾卷差异；不得混入上进逻辑 |
| `src/site-adapters/sipd.js` | **上进专属**：登录页、任务列表、过卷0分占位、回评记录、尾卷、切题与进度读取；自动确认前核查0分点选/勾选状态 |
| `src/site-adapters/index.js` | 适配器注册与按URL/host选择 |
| `src/site-control/review.js` | 回评页面公共脚本原语；站点差异仍归各自adapter |

### 通用纯业务模块（L1）

这些模块无 Electron/DOM/网站依赖，可独立 require/UMD 加载、主进程与界面共用：

| 目录/文件 | 职责 |
|---|---|
| `src/grade-score-contract.js` | 原始分制/满分/步长/逐点合法性；`reconcileScoringResult` 只在点分向量合法时用逐点合计纠正错误自报总分；`readBallot`/回评仍严格 |
| `src/grading/point-vote.js` | 逐得分点多路投票与理由格式：规范点号、字数、均分；等价作答理由同权；分歧/弃权明确回报；`formatPointReason` 输出“得分点一：学生答案证据，得X分或不得分” |
| `src/grading/state.js`、`machine.js` | 最终分是否已有真实证明、合法状态/证明转换 |
| `src/grading/collect-count.js`、`collect-receipt.js`、`progress-reconcile.js`、`teacher-review-queue.js` | 已阅量含义与采集规划、回执、总账对账、待教师定分队列 |
| `src/recheck-point-repair.js`、`src/recheck/state.js` | 仅按结构化点证据修复总分错配；复核批次归属、去重和应用 |
| `src/writeback-retry-policy.js`、`src/site-operation-queue.js`、`src/tail-lease.js`、`src/site-stage.js` | 回写有限重试/何时人工；单一站点写队列；尾卷/直判/回评独占租约；页面阶段 |
| `src/site-review-identity.js`、`site-manual-review.js`、`grade-reconcile-view.js` | 不猜身份；绑定/验证；无主记录由教师定分；成绩核对视图 |
| `src/view-snapshot.js`、`src/records/package.js` | 防旧异步快照覆盖新界面；记录分享包校验 |
| `src/grading/weekly-mode.js` | **未发布周测骨架**：逐题配置/留尾、父子进度聚合、顺序收集、内存路由；不负责文件、Electron 或网站操作，未接入评分/写回队列 |

公共层不能包含站点专用条件；站点给参数/证据、规则留L1。上进 `reviewUiOnly: true` 等能力边界要把“UI能力”和“某条自动化已验收”分开写。

## 判分与回写路径

> 周测模式仍处于开发冻结状态。`main.js` 的 `weekly-plan` 固定返回 `ready:false`，渲染器源码中的开发入口不等同于可用功能；上线前必须按交接文档完成按题评分池、独立写回和正式启动闸。现有判分/回写说明均指已验证的单题主线。

### 两种判分接入

- **WorkBuddy 主控 + 子代理**：主控给多路子代理生成指令、清单和输出目录；子代理只读原卷并写结构化 `result.jsonl/annotate.jsonl`，绝不能直接操作网站。本软件核对绑定、逐点票、应用与回写。当前本机活跃配置是该模式。
- **独立 AI/API**：软件内置并发请求同一套结果/复核契约与写账入口；默认独立模式已接线，但本机无真实密钥，因此整批计费实跑未验收。

### 结构化结果与防错绑定

- 评分子代理输出必须回显该卷 `image` 与 `imageSha256`（或同规范绑定）；`resultImageBindingError` 会拒绝只有题号/密号错误或跨行错抄的结论，写 `result-binding-rejected.jsonl`，不得入账。
- 已判集合只认有效绑定结果；被拒/缺失项保持未完成以重新派发。不得把旧结果的“错误理由”当学生真实答案。
- 一评普通路径用 `reconcileScoringResult`：非法点分仍交老师；仅当逐点向量合法但模型自报总分错误/越界/非步长时，以逐点合计入账并写 `offline/score-arithmetic-reconciled.jsonl`。任何修复不改 `got/max`。
- 逐得分点投票：不同路对同一点独立投票，理由等价由只读复核判定；票型/分歧写回评结果。总分由胜出逐点相加，不让整体印象分凌驾证据。
- 所有最终写站必须经统一回写入口：核身份/题号→提交→回读目标与总分→写账。超时或未确认保持锁存/待核对，不能盲目重试；对账证明为网站旧值的待回写项可安全重排，不重提交已到账项。
- 上进全表核验失败会锁定自动回写，必须人工核对网站学生成绩后按安全恢复流程处理；不要手改会话或盲点“重试”。看门狗只负责恢复网页/覆盖显示，不放宽提交与到账证据。

### 评分严格性（d71365d）

`GRADE_PRECISION_RULES_LINES` 同时注入静态一评与复核指令：按题号/小问/空位对位；先引学生卷面词句证据，再决定 `got`；必须满足该点全部必要成分；同义改写须保持对象、条件、因果方向、强弱与完整度；每点独立，不把并列选项拼成命中；否定/限定/涂改只认最终可辨认作答；不给学生补写没写的步骤；理由与 got 必须一致，拿不准确时 `decidable:false` 交老师。提示词降低语义误判概率，但不能保证模型永不出错；质量评价需看新任务真实结果。

## 网站支持口径

- **智学网**：成熟主流程，历史真站验证最深；具体已修复/暂缓以交接与当前代码为准。
- **上进网**：已完成真实937份任务的完整操作链，含自动登录、任务列表、0分过卷、逐点判分/回写与教师处理。已暴露过自动登录竞态、页面白屏、回评进度/按钮、批处理丢字段与模型评分质量问题，相关工程修复已落地或留有边界；**不能宣称评分100%准确或二评批次全部已核对到账**。
- 当前批次保留宽松分是用户明确决定；历史分不因评分算法修改而自动改写。

## 发布与数据

- 当前 `package.json` 的 `build` 是 electron-builder Windows NSIS 配置；产物默认进 `dist-release/`，安装包未进仓库。本机在用安装目录为 `%LOCALAPPDATA%\Programs\AI阅卷工作台\resources\app`，更新时复制变动的真实源码/预加载/模块并正常重启，不更新工作区副本代替安装。
- 默认数据目录 `~/.ai-grading-workbench`，可设 `JY_DATA_DIR` 指向独立测试数据。修改数据根前停进程、备份会话，不拿测试目录冒充正式成绩。
- 最新交接见 [docs/交接-20261229-周测未完成.md](../docs/交接-20261229-周测未完成.md)，状态清单见 [docs/周测模式实现状态.md](../docs/周测模式实现状态.md)；稳定单题历史细节见 [docs/交接-20261226.md](../docs/交接-20261226.md)。完整历史流水保存在本机工作区 `HANDOFF-ai-grading-workbench.md`，不推送进仓库。
