# 模块3：零分过卷下载 + 同路径提交分数（真站验证 2026-12-10）

从 AI阅卷工作台 抽取的过卷脚本。一套CDP动作、两种用途，走同一条网站路径：进答题卡 → 看卷抓图 → 填分提交 → 换卷。

## 前置

带调试端口的Edge登录真站（同模块2）：
```
msedge.exe --remote-debugging-port=9222 --user-data-dir="D:\edge-mark-debug" https://www.sipd.cn/
```

## 用法

```
# 过卷下载：抓当前卷原图 → 提交0分占位 → 等换卷，循环N份
node feed-paper.mjs download <输出目录> [--count N] [--task "25（1-2）"]

# 同路径提交：抓图留档 → 提交指定分 → 等换卷
node feed-paper.mjs submit <分数> <输出目录> [--count N]

# 只抓图验证（不改网站状态）
node feed-paper.mjs download <输出目录> --dry
```

- `--task` 指定题号进对应任务（不传则点第一个"开始阅卷"；**传了就必须匹配，绝不静默点第一道**，防录错分）
- 0分提交自动取消 `lbl0OK` 勾选（真站实测取消勾选不弹确认框）
- 抓图用 SITE_IMAGE_CODE 判据：`#imageFullScreen` img、src含 markpic/scan、尺寸≥500×150（挡banner）
- Node侧 `https.get`+Referer 直连下载原图（绕开浏览器CORS）
- 结果写 `feed-log.jsonl`

## 真站验证

- `--dry` 抓当前卷：密号420332650、1137×349、11273字节 ✓
- 提交路径：同模块2（submitMark 提交成功、网站换卷、分值验证）✓
