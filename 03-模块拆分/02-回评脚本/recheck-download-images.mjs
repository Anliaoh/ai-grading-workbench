#!/usr/bin/env node
/**
 * 模块2-B：回评下载试卷（独立脚本，路径来自 AI阅卷工作台 SITE_IMAGE_CODE）
 *
 * 路径：在回评表逐行点开 row_<密号> → 页面显示该卷答题卡 <img id=imageFullScreen>
 *   → src 是 markpic/scan 原图 → 直接 fetch 图片字节存本地（跨域污染时不走 canvas）
 *   → 校验是答题卡原图（尺寸/naturalWidth），不抓 banner/logo。
 *
 * 前置：老师用带调试端口的 Edge 登录真站（同 submit-score）：
 *   msedge.exe --remote-debugging-port=9222 --user-data-dir=<独立目录> https://www.sipd.cn/
 *
 * 用法：
 *   node recheck-download-images.mjs <密号列表json> <输出目录> [--limit N]
 *   密号列表json: ["420332650","420332662",...] 或 [{"s":"420332650","no":"卷号"},...]
 *
 * 结果：每份存 <输出目录>/<密号或卷号>.jpg，逐行写 download-log.jsonl（断点续跑）。
 */
import fs from 'fs';
import path from 'path';
import { connectSite, sleep } from '../_shared/cdp.mjs';
import { fetchImageBuffer, grabCurrentImage } from '../_shared/image.mjs';
import { ensureReviewTable, clickReviewRow, readDisplayedSecret } from '../_shared/review.mjs';

const PORT = process.env.CDP_PORT || '9222';
const args = process.argv.slice(2);
const inputFile = args[0];
const OUT_DIR = args[1];
const limitIdx = args.indexOf('--limit');
const LIMIT = limitIdx >= 0 ? Number(args[limitIdx + 1]) : Infinity;

if (!inputFile || !fs.existsSync(inputFile) || !OUT_DIR) {
  console.error('用法: node recheck-download-images.mjs <密号列表json> <输出目录> [--limit N]');
  process.exit(1);
}
fs.mkdirSync(OUT_DIR, { recursive: true });
const LOG = path.join(OUT_DIR, 'download-log.jsonl');

let raw = JSON.parse(fs.readFileSync(inputFile, 'utf8'));
let tasks = raw.map(x => (typeof x === 'string' ? { s: x } : { s: x.s, no: x.no })).filter(x => x.s);
const done = new Set();
if (fs.existsSync(LOG)) {
  for (const l of fs.readFileSync(LOG, 'utf8').split('\n')) {
    try { const d = JSON.parse(l); if (d.ok) done.add(String(d.s)); } catch (e) {}
  }
}
tasks = tasks.filter(t => !done.has(String(t.s))).slice(0, LIMIT);
console.log(`本轮下载 ${tasks.length} 份`);

// ---- CDP + 回评链路统一走 _shared ----
const cdp = await connectSite({ port: PORT }).catch((e) => { console.error(e.message); process.exit(1); });
const log = o => { fs.appendFileSync(LOG, JSON.stringify(o) + '\n'); console.log(JSON.stringify(o)); };

await ensureReviewTable(cdp);

for (const t of tasks) {
  const SEC = String(t.s).trim();
  try {
    // 1. 点行
    const clicked = await clickReviewRow(cdp, SEC);
    if (!clicked || !clicked.ok) { log({ s: SEC, ok: false, err: '找不到行' }); continue; }
    await sleep(1200);
    // 2. 确认密号
    const cur = await readDisplayedSecret(cdp);
    if (String(cur) !== SEC) { log({ s: SEC, ok: false, err: '密号不符:' + cur }); continue; }
    // 3. 等原图加载，取 img src + 尺寸（SITE_IMAGE_CODE 核心判据）
    const img = await grabCurrentImage(cdp);
    if (!img || !img.ok) { log({ s: SEC, ok: false, err: img && img.err || '取图失败' }); continue; }
    // 4. Node 侧直连下载原图（带 Referer、跟重定向，绕开浏览器CORS）
    const buf = await fetchImageBuffer(img.src);
    if (!buf || buf.length < 3000) { log({ s: SEC, ok: false, err: '图片太小/为空:' + (buf ? buf.length : 0) }); continue; }
    const fname = (t.no || SEC) + '.jpg';
    fs.writeFileSync(path.join(OUT_DIR, fname), buf);
    log({ s: SEC, ok: true, file: fname, bytes: buf.length, w: img.w, h: img.h, at: new Date().toISOString() });
  } catch (e) {
    log({ s: SEC, ok: false, err: String(e && e.message || e).slice(0, 100) });
  }
}
cdp.close();
console.log('完成');
