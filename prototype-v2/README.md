# 新软件 V2 — Electron 桌面版

11 环节流水线的第二版实现。核心：`core/engine.js` 是主控，`src/` 是界面，`main.js` 只做 IPC 桥接。

## 运行

```bash
npm install electron@45 mammoth pdfjs-dist xlsx
electron .
```

> 本机环境里 Electron 二进制来自另一个项目的 `node_modules`，用启动器指向即可（路径已脱敏为占位符）。

## 环节一览

| 环节 | 作用 | 对应代码 |
|---|---|---|
| 1 记录 | 填网站/账号；软件用自带窗口自动登录 | `core/site.js` `core/autologin.js` |
| 2 读取 | 读任务列表的题号、分发阅卷量、已阅量 | `core/site.js` |
| 3 建表 | 回评下载补已阅卷的原卷+密号+成绩 | `core/engine.js` `core/feed.js` |
| 4 发布 | 过卷下载：抓图+密号、提交1分占位换卷 | `core/feed.js` |
| 5 上传+选任务 | 拖入评分标准/题目材料、选本题建表 | `core/upload.js` `core/score-table.js` |
| 6 一评 | 拆8路评分+红框+分类，生成模块1指令 | `core/lanes.js` `core/instruction.js` |
| 7 尾卷 | 老师逐份看图定分，走同路径提交 | `core/feed.js` |
| 8 比对 | 回评表逐份核对网站分值 | `core/engine.js` |
| 9 二评 | 拆4路评分，回填 | `core/lanes.js` |
| 10 再选任务 | 切下一题重复 3~9 | — |
| 11 收工 | 核对三项齐 | `core/engine.js` |

## 目录

```
core/
  engine.js       引擎主控：所有 step + 成绩表读写 + 诊断
  site.js         网站交互：登录、读任务列表、读进度
  autologin.js    自动登录脚本（照搬验证过的两步逻辑）
  cdp.js          外部浏览器 CDP 客户端
  electron-cdp.js 软件自带窗口的 debugger 适配器
  feed.js         取卷/提交原子动作（回评下载、过卷、提交分数）
  lanes.js        8路/4路拆分 + 红框/分类批次
  instruction.js  模块1子代理指令生成
  score-table.js  成绩表数据结构与统计
  upload.js       评分标准(PDF/Word/文本) + 原卷图片 上传
main.js           Electron 主进程：窗口、IPC、剪贴板、文件对话框
preload.js        安全桥接（webUtils.getPathForFile 等）
src/index.html    界面骨架
src/app.js        11步界面逻辑
```

## 关键约定

- **所有浏览器操作走软件自带窗口**（`engine._connect()` 强制用 `ElectronCDP`），不连外部浏览器、不切账号。
- 尾卷默认 12、可改；过卷量 = 发布数 − 尾卷 − 本地记录数。
- 生成批次后，主控指令自动复制到剪贴板；结果文件框自动填批次目录（回填时自动读全部路 result）。
- 上传区支持拖拽和点选；评分标准支持 PDF/Word/txt/md。

## 数据

账号密码、成绩表、卷图都存在**本机用户数据目录**，不进仓库（已加入忽略规则）。
