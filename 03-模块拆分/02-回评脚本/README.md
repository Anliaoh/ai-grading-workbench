# 模块2：回评脚本（提交分数 + 下载试卷）

从 AI阅卷工作台 抽取的两个独立 CDP 脚本，**真站验证通过 2026-12-10**。核心路径来自"改架构前抓图"那条稳定逻辑：点 `row_<密号>` 行 → 页面认密号 → 直接干事（填分提交 / 抓原图），不做多余校验、不重登、不跟弹窗纠缠。

## 前置（两个脚本通用）

老师用带调试端口的 Edge 登录真站（独立配置目录，不影响日常 Edge）：

```
"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" --remote-debugging-port=9222 --user-data-dir="D:\edge-mark-debug" https://www.sipd.cn/
```

登录好、能看到任务页即可。可用 `CDP_PORT` 环境变量改端口。

## A. recheck-submit-score.mjs —— 回评提交分数

```
node recheck-submit-score.mjs <任务json> [--limit N] [--check]
```

任务json：`[{"s":"密号","v":"目标分","no":"卷号(可选)"}, ...]`
- `--check` 只核对网站当前分值、不提交（干跑）
- `--limit N` 最多处理N份
- 逐行写 `submit-log.jsonl`，**断点续跑**（重跑自动跳过已成功）

流程：展开回评表(895行) → 点行 → 确认页面密号 → 填 `input.ipt_score` → 点 `#submitMark` → 验证该行分值变了才记 ok。

**真站验证**：419份批量提交全部成功、0失败，网站均分 0.5→1.9，逐份核对分值正确。

## B. recheck-download-images.mjs —— 回评下载试卷

```
node recheck-download-images.mjs <密号列表json> <输出目录> [--limit N]
```

密号列表json：`["420332650", ...]` 或 `[{"s":"密号","no":"卷号"}, ...]`
- 存 `<输出目录>/<卷号或密号>.jpg`，写 `download-log.jsonl`（断点续跑）
- Node 侧 `https.get` 带 Referer 直连下载原图（绕开浏览器跨域CORS）、跟重定向、校验尺寸≥500×150（挡banner）

**真站验证**：密号420332650 下载 11273字节、1137×349 原图 ✓
