# 旧软件稳定版（v1.9.514）

> **当前最新版（2026-12-22）｜已适配智学网（www.zhixue.com）。** 本轮已修复阶段卡住、尾卷状态回同步、最后一卷提交确认与回评并发冲突；验证范围与已知边界见仓库根目录 README。

这是经过大量实战验证的主力版本——跑过 1000 份全时序（一评→尾卷→二评→三评→归档），包含完整的业务分支和容错逻辑。新软件 V2 的很多设计来自对这一版踩坑的总结。

## 运行

```bash
npm install
npm start
```

依赖在 `package.json` 里列全：`electron@45`、`mammoth`、`pdfjs-dist`、`xlsx`。`npm install` 即可恢复全部功能——**源码 + package.json = 完整可运行系统**。

## 源码构成

| 文件 | 说明 |
|---|---|
| `main.js` | 主进程，全部业务逻辑（巨型文件）：开跑机制、8路派活、接力/wake/relay、回评提交、尾卷、二评三评、API 模式、各种诊断 |
| `preload.js` | 安全桥接 |
| `src/app.js` | 渲染进程（界面逻辑） |
| `src/site-control/review.js` | 浏览器控制公共模块（回评表核对/回评填分/回读，详见 `src/site-control/README.md`） |
| `src/recheck/state.js` | 二评批次归属/应用去重/二评待定统计规则（app.js 与 main.js 共用，UMD） |
| `src/records/package.js` | 批阅记录分享包格式/记录清洗规则（main.js 使用，UMD） |
| `src/index.html` / `styles.css` | 界面与样式 |
| `assets/` | 图标 |
| `package.json` | 依赖 + 打包配置（electron-builder） |

## 两种判分模式

1. **WorkBuddy 子代理模式**：主控会话用 Agent 工具并行派 N 路子代理判分（默认 8 路复核 4 路）。
2. **API 模式**（F132）：软件内置 N 路并发直接调大模型判分，不依赖 WorkBuddy 会话。

## 为什么源码不含运行数据

以下都不在仓库里（属于运行时数据，非源码）：
- `node_modules/`（靠 npm install 恢复）
- 用户数据目录（账号、成绩表、session、卷图）
- 诊断包、测试监控记录、历史备份 zip

它们不是运行必需；本仓库的 `DESIGN.md` / `TROUBLESHOOTING.md` 已把关键经验和问题提炼成文档。
