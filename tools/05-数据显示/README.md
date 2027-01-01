# 模块5：数据显示和页面展示（真站验证通过 2026-12-10）

从 AI阅卷工作台 buildView 抽取。只读 session + site-diagnostic，输出界面显示用的 view（进度/均分/阶段/状态）+ 自包含HTML页面。

## 用法

```
node build-view.mjs <数据目录> [--html 输出.html] [--json]
```
数据目录例：`<DATA_DIR>/.data/.ai-grading-workbench`
- `--html` 生成自包含HTML展示页（进度条、卡片、状态分布表）
- `--json` 机器可读JSON

## 统计口径（老师反复定过，逐字照搬，别改）

- **已批改 done** = 网站已阅(siteDone) − 本会话仍挂0分占位的份数；下限=本地真分localDone
- **0分占位** = 所有非rescored(含难卷)——难卷用0分占位但算"待批改"
- **假记录不扣**：空壳尾卷、已有二评真分(score+siteSubmitted+recheckScore齐全)的卷
- **难卷** = hard-review/undecided/(hard且无分)；待办 = 其中没老师定分的
- **判分进度 scored** 和 **红框进度 boxed** 两口径独立（老师12-07定，别混）
- siteDone 取 config.siteReadCount 与 site-diagnostic.readCount 只上取（防抖动暴跌）

## 真站验证结果

```
会话 20261210-133357  学科 生物  阶段 running
总895 / 已批改230 / 待665 / 网站已阅895
网站均分0.6  本地均分2.01(864份有分)
难卷23(待定23)  判分进度222(25%)  红框进度722(81%)  状态分布 ...
HTML自包含页面生成 ✓
```
