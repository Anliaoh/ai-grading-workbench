# 模块6：自动登录（照搬旧软件验证过的实现）

真站登录是两步 + 一堆坑。这套逻辑从 AI阅卷工作台 main.js 的 `AUTOFILL_LOGIN_CODE` 逐字搬来——那是软件最开始就能自动登录的版本，老师明确要求照它做。

## 关键坑（旧软件踩过，别改）

1. **分阶段**：点「网上阅卷」会跳页，脚本必须**立即返回**，下次调用页面已是登录页再填账号密码。不能点完就在同一个脚本里等/填（会被导航中断）。
2. **先找「网上阅卷」**：首页「用户登录」是**报告查询**入口，点它会回首页死循环。必须先找「网上阅卷」。
3. **同源 iframe**：登录框可能在 iframe 里，要遍历 iframe 找密码框。
4. **hndSystem=2**：首页表单共用，`hndSystem=2` 才是「网上阅卷」，不写登录后仍停首页。
5. **原生 value setter**：用 `HTMLInputElement.prototype.value` 的 setter 填值，兼容 Vue/jQuery 响应式。
6. **提交优先 `#btnSubmit`**，再按文字找登录按钮。

## 用法

前置：带调试端口的浏览器已打开真站：
```
msedge.exe --remote-debugging-port=9222 --user-data-dir="D:\edge-mark-debug" https://www.sipd.cn/
```

```
node auto-login.mjs <账号> <密码> [--port 9222] [--url https://www.sipd.cn/]
node auto-login.mjs --cfg config.json    # 从 {siteUrl,account,password} 读
```

- 逐阶段写 `login-log.jsonl`（含 diag：url/title/iframe数、点入口详情、填入情况）
- 成功判据：最终 URL 含 `/mark/` 且没有"登录失效/未登录"
- `autologin-core.js` 是给软件内嵌窗口调用的 CommonJS 版（同一套逻辑）

## 在新软件里的接法

新软件用 Electron 自带窗口（webContents），`autologin-core.js` 的 `autofillStep(cdp, account, password)` 接收一个 CDP 适配器（eval 方法），分阶段循环调用即可——见 `grading-v2/core/site.js` 的 loginToTaskList。

## 所有模块统一走软件自带浏览器（老师2026-12-10定）

新软件里**所有环节的浏览器操作都接到软件自带的那一个浏览器窗口**（不连老师外部浏览器、不切换账号）：
- `grading-v2/main.js` 启动时建 `siteWin`（BrowserWindow，默认隐藏），`bindWindow(webContents)` 绑定到引擎
- `grading-v2/core/engine.js` 的 `_connect()` 强制用 `ElectronCDP(windowWC)`，去掉了外部9222回退
- 环节1(登录)/2(读任务)/3(回评下载)/4(过卷)/6(一评提交)/7(尾卷)/8(比对) 全部经 `_connect()` → 同一个窗口
- 老师点界面"打开窗口看"可随时查看这个窗口当前在做什么
- 老师账号密码只用于软件自己窗口的自动登录，不碰外部浏览器
