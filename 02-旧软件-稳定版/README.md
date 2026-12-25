# 02 · 旧软件稳定版（当前发布主线）

> 软件版本 **v1.9.514**。这是有完整界面与业务流程的 Electron 主程序：`main.js` + `preload.js` + `src/app.js` 负责编排，公共纯模块放 `src/` 下独立目录，网站差异只放 `src/site-adapters/`。
>
> 2026-12-25 基线：`5973ab9`（工作分支 `fix/stage-sync-20261222`）。该日期之前的稳定范围与发布说明仍有效；此后修复是否已形成安装包、是否推到远端 main，见工作区交接文档 L4/L5，不在本 README 猜测。

## 运行

```powershell
npm install
npm start
```

依赖：`electron@45`、`mammoth`、`pdfjs-dist`、`xlsx`。源码不含账号密码、会话、卷图、成绩等运行时数据。

## 架构地图（按职责而不是按文件大小阅读）

```text
受控网站 WebContentsView
  ▲ 页面识别/点击/回读，只由适配器实现
  │
main.js ──▶ site-adapters/index.js ──▶ zhixue.js | sipd.js
  │
  ├─▶ grading/、recheck-point-repair.js 等纯模块（同规则供 main + renderer）
  ├─▶ offline/p*/result.jsonl（判分、复核输入）
  └─▶ session JSON / config.json（成绩、队列、证明、进度）
  │ 显式 IPC（preload.js）
  ▼
src/app.js + index.html + styles.css（工作台、教师核对、收尾）
```

### 入口文件

| 文件 | 职责 |
|---|---|
| `main.js` | Electron 主进程与业务编排：受控网站、任务/采集/判分/回写流程、会话与成绩文件、IPC。仍有大型历史编排段，所以不是“所有规则都在这里”才叫正确。 |
| `preload.js` | 渲染进程可用 API 的有限白名单桥；新增主进程能力需显式暴露。 |
| `src/app.js` / `src/index.html` / `src/styles.css` | 渲染界面、教师核对/给分/回评/尾卷视图与交互；只通过 preload API 读写业务。 |
| `src/site-adapters/zhixue.js` | **L2 智学专属**：页面识别、题号/回评/尾卷操作与差异。 |
| `src/site-adapters/sipd.js` | **L3 上进专属**：任务列表、0 分过卷、回评表、尾卷页面操作与差异。 |
| `src/site-adapters/index.js` | 适配器注册与按 URL/host 选择。 |
| `src/site-control/review.js` | 回评页面公共脚本原语（旧接口保留；站点差异仍由对应 adapter 实现）。 |

### 通用纯业务模块（L1）

这些是「一个名字=一条业务规则」，可独立 require/UMD 加载，主进程与界面共用，不能塞回网站适配器：

| 目录/文件 | 职责 |
|---|---|
| `src/grading/state.js`、`machine.js` | 判定最终分是否得到证明、进度比例、站点阶段；合法状态转换/证明校验 |
| `src/grading/collect-count.js`、`collect-receipt.js`、`progress-reconcile.js`、`teacher-review-queue.js` | 已阅量分类与采集规划、采集回执、总账对账、谁待老师定分 |
| `src/grade-score-contract.js` | 检查原始分制、总分、各得分点合计的一致性 |
| `src/recheck-point-repair.js` | 只依据结构化得分点修复复核总分错配；拒绝裸数字乱改总分 |
| `src/writeback-retry-policy.js` | 自动重试次数/延迟、何时必须老师核对 |
| `src/site-review-identity.js`、`site-manual-review.js`、`grade-reconcile-view.js` | 不回表猜身份；绑定/验证；外部无主记录的教师原卷给分；成绩核对视图 |
| `src/site-operation-queue.js`、`tail-lease.js`、`site-stage.js` | 单一站点写队列；尾卷/直判/自动回评共享独占租约；页面阶段 |
| `src/view-snapshot.js` | 主进程版本化快照判定，防旧异步结果覆盖新界面 |
| `src/recheck/state.js`、`records/package.js` | 二评批次归属/应用去重、记录包导入导出 |

## 两种判分接入

- **WorkBuddy 主控+子代理**：主控把批次指令派给多路本地子代理；子代理只读清单、写结构化结果，不碰网站。结果由主软件接收、校验并经唯一回写入口提交。
- **API 模式**：软件内置并发调用，同样产出/消费既有结果与证明，不另开一套写账逻辑。

## 网站支持口径

- **L2 智学网**：成熟主流程，历史验证最深；具体已修复/暂缓见交接 L2、L5。
- **L3 上进网**：基础适配已接入并做过真站小范围测试（登录显示、任务总量、0分采集、结果文件驱动自动回评、尾卷直判）。不可把它宣传为与智学等量齐观的全面稳定；尤其 `reviewUiOnly` 能力边界见交接。

## 发布与数据

- 当前 `package.json` 的 `build` 是 electron-builder Windows NSIS 配置；产物默认进 `dist-release/`，安装包未进仓库。
- 默认数据目录 `~/.ai-grading-workbench`，可设 `JY_DATA_DIR` 使用独立测试数据。不要把测试目录、临时备份或开发入口当正式数据。
- 版本快照、升级注意、当前未验收项统一看工作区 `HANDOFF-ai-grading-workbench.md` 的 L4/L5；不要以本文件推断某次提交已经打包或上线。
