# 旧软件网站控制模块

`review.js` 是旧软件里唯一一份“回评表核对 + 回评填分/回读”的页面脚本来源。

## 谁在用

- 渲染进程：`src/index.html` 在 `app.js` 之前加载 `site-control/review.js`，通过 `window.SiteControlReview.scripts.*` 使用。
- 主进程：`main.js` 顶部 `require('./src/site-control/review.js')`，`fillCode()` 委托给 `scripts.fillScore()`。
- 回评表核对（`readAllRows`）和回评提交/回读（`fillScore`、`readRowScore`、`prepareReviewTable`、`clickRow`、`closeReview`）共用这里的选择器与等待逻辑，不再在各函数里各写一份内联页面脚本。

## 改站点时

- 只改 `pageReviewOperation` 里的页面逻辑/选择器；改完运行 `node --check src/site-control/review.js`，并确认 `scripts` 生成的字符串仍能被网站页面解析。
- `pageReviewOperation` 会被 `Function.prototype.toString()` 整体送进网站页面，必须自包含：不能引用文件外层变量，只能用页面里的 `window/document/jQuery/Mark`。
- 渲染进程有 `contextIsolation:true`，不能 `require` Node 模块；新增浏览器侧辅助脚本请放在 `src/` 下并在 `index.html` 里用普通 `<script>` 按顺序加载。
- `package.json` 的 build.include 已包含 `src/**/*`，新子目录会自动打进包。

## 与 03-模块拆分 的关系

`03-模块拆分/_shared/` 是独立 CLI 脚本（Node/CDP）的同类公共层；两套运行环境不同（独立 BrowserWindow `site-eval` vs CDP），保持各自实现，但站点选择器变化要一起改。
