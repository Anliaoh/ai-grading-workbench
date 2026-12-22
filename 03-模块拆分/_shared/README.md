# 浏览器脚本公用模块

`02-回评脚本/`、`03-零分过卷/`、`06-自动登录/` 的 CDP 连接、原图下载、回评页面链路统一放在这里。
以后网站改版时优先改本目录；各模块脚本只保留业务循环和日志。

| 文件 | 内容 | 主要导出 |
|---|---|---|
| `cdp.mjs` | 连接 `CDP_PORT`、按 URL 找页面、发送 CDP 命令、超时、关闭 | `sleep`、`connectSite` |
| `image.mjs` | Node 侧直连下载原图（带 Referer、跟重定向）；页面侧抓当前卷原图 | `fetchImageBuffer`、`grabCurrentImage` |
| `review.mjs` | 回评表展开、点行、读密号/行分、取消 0 分确认、填分提交 | `ensureReviewTable`、`clickReviewRow`、`readDisplayedSecret`、`readRowScore`、`clearZeroConfirm`、`fillScoreAndSubmit` |

## 改动约定

- 选择器与等待时间只写在 `review.mjs` / `image.mjs`，不要在四个调用脚本里复制。
- 旧软件 `02-旧软件-稳定版` 的渲染进程/Main 进程共用链路在同仓 `02-旧软件-稳定版/src/site-control/review.js`；两套不能直接 import（一个走 BrowserView `site-eval`，这里走 CDP Node），但改站点时要一起看。
- 本目录 `.mjs` 为 Node 原生 ESM，不需要安装依赖；顶层用 `await connectSite()`。
- 真站验证前先 `node --check`，零分确认/回评提交都是会改网站状态的路径，测试时先 `--check` 或 `--dry`。
