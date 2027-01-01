# AI阅卷工作台 · 正式版

> **软件版本：v1.9.566**。这是仓库的唯一发布主线，默认分支为 `main`。Electron 桌面程序，适配智学网与上进网；单题模式和周测多题模式均已进入正式流程。

## 功能概览

- **网站接管**：登录、任务选择、原卷采集、题目切换、评分提交、回读确认；智学与上进各自独立适配。
- **离线判分协作**：WorkBuddy 主控与子代理读取原卷、按评分标准逐点判分并标注；软件负责身份绑定、结果校验、逐点投票、教师定分与安全入账。
- **周测多题模式**：五题由父任务统一编排；逐题采集、留尾、评分、写回和回读。支持自动恢复、待办核对、难卷理由、尾卷直批、辅助批阅按题切换和按需懒加载。
- **防错写回**：删除的重复记录自动清理待办；未绑定学生身份、回读不一致、难卷均不自动写回；同一时刻只允许一个站点写操作。
- **成绩分析预览**：班级、学生画像、逐题得分点、同类卷与错因统计；示例页使用明确标注的演示数据。

## 已验证状态

- 周测真实任务的 434 份原卷全部完成本地批改，412 份需写回成绩全部写回并回读确认。
- 自动化测试 497 项通过；稳定版安装验收完成。上进网自动回写采用条件读取与延后复查，不再靠固定等待串行阻塞。
- 历史成绩按当时口径保留，不因规则更新自动重判。模型判分不保证对所有手写卷零误差，难卷与涂改卷应由老师核对后定分。

## 运行

```powershell
cd app
npm install
npm start
```

依赖：`electron@45`、`mammoth`、`pdfjs-dist`、`xlsx`。回归测试在仓库根执行 `node --test tests/*.test.js`。源码不包含账号密码、会话、原卷图片、成绩等运行时数据；真实数据只保存在用户本机数据目录。

## 目录地图

| 路径 | 职责 |
|---|---|
| `main.js` | Electron 主进程、业务编排、网站操控、会话与账本读写、IPC |
| `preload.js` | 渲染层显式 API 白名单 |
| `src/app.js`、`src/index.html`、`src/styles.css` | 工作台、核对页、同类卷、辅助批阅、成绩分析界面 |
| `src/site-adapters/zhixue.js`、`sipd.js` | 两个网站各自的页面识别与操作；站点差异不混写 |
| `src/grading/weekly-mode.js` | 周测配置、逐题状态、目标份数与留尾规则 |
| `src/grading/weekly-ledger.js` | 逐题结果账本、待写回、成功/失败状态与删除待办 |
| `src/grading/weekly-writeback.js` | 绑定身份、提交、回读确认、幂等写回队列 |
| `src/grading/collect-receipt.js`、`collect-count.js` | 采集回执、网站行数与本地绑定预检、重复身份防错 |
| `src/grading/hard-reasons.js`、`weekly-review-queue.js` | 难卷/尾卷队列、困难原因与教师意见整理 |
| `src/grading/weekly-site-bridge.js`、`weekly-site-flow.js`、`weekly-site-cycle.js` | 网站接管桥、流程选择、单轮/续跑与互斥 |
| `src/site-review-identity.js`、`site-manual-review.js` | 学生身份绑定校验、教师直接定分与回写衔接 |
| `src/grade-score-contract.js`、`recheck-point-repair.js` | 分数契约、逐点合计校验与复核修复 |
| `src/grading/weekly-result-sync.js` | 子会话判分完成后的结果同步与入账 |

## 数据与发布

- 默认数据目录：`%USERPROFILE%\.ai-grading-workbench`；可用 `JY_DATA_DIR` 隔离测试。
- 构建配置为 electron-builder Windows NSIS，产物进入 `dist-release/`，安装包与运行数据不提交仓库。
- 发布检查：更新版本号、运行全套测试、安装版启动验证、按真实页面核对关键流程；不要用工作区副本替代已安装程序。
