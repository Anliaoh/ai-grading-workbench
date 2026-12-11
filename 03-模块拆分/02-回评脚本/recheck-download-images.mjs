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
import http from 'http';
import https from 'https';

// Node 侧直连下载原图（照搬软件 fetchImageDataURL：带 Referer，跟着重定向，绕开浏览器CORS）
function fetchImageBuffer(src, depth = 0) {
  return new Promise((resolve, reject) => {
    if (depth > 4) return reject(new Error('图片重定向过多'));
    try {
      const u = new URL(String(src || ''));
      if (!/^https?:$/i.test(u.protocol)) return reject(new Error('图片协议不支持:' + u.protocol));
      const mod = u.protocol === 'http:' ? http : https;
      const req = mod.get(u.href, { headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://www.sipd.cn/' } }, res => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          return fetchImageBuffer(new URL(res.headers.location, u.href).href, depth + 1).then(resolve, reject);
        }
        if (res.statusCode !== 200) { res.resume(); return reject(new Error('图片 HTTP ' + res.statusCode)); }
        const chunks = [];
        res.on('data', c => chunks.push(Buffer.from(c)));
        res.on('end', () => { const buf = Buffer.concat(chunks); buf.length ? resolve(buf) : reject(new Error('图片内容为空')); });
      });
      req.on('error', reject);
      req.setTimeout(15000, () => req.destroy(new Error('图片下载超时')));
    } catch (e) { reject(e); }
  });
}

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

const list = await fetch(`http://127.0.0.1:${PORT}/json/list`).then(r => r.json());
const site = list.find(t => t.url && t.url.includes('sipd.cn'));
if (!site) { console.error(`未找到 sipd.cn 页面（端口${PORT}）`); process.exit(1); }
const ws = new WebSocket(site.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; setTimeout(() => rej(new Error('ws超时')), 3000); });
let id = 0;
const pending = new Map();
ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
const send = (method, params = {}) => new Promise(res => {
  const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params }));
  setTimeout(() => { if (pending.has(i)) { pending.delete(i); res({ timeout: true }); } }, 6000);
});
const ev = async expr => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.timeout) throw new Error('eval超时');
  return r.result?.result?.value;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = o => { fs.appendFileSync(LOG, JSON.stringify(o) + '\n'); console.log(JSON.stringify(o)); };

// 确保回评表展开
async function ensureTable() {
  let n = await ev(`document.querySelectorAll('#reviewTab tbody tr').length`);
  if (n > 0) return;
  await ev(`(() => { const all=Array.from(document.querySelectorAll('a,button,span,div,li')); const btn=all.find(n=>n.offsetParent!==null&&/回\\s*评/.test(n.innerText||'')&&(n.innerText||'').trim().length<=12); if(btn)btn.click(); })()`);
  await sleep(2000);
  await ev(`(() => { try { if(window.jQuery&&jQuery('#reviewTab').DataTable){const dt=jQuery('#reviewTab').DataTable();dt.page.len(-1).draw(false);} }catch(e){} })()`);
  await sleep(1200);
}
await ensureTable();

for (const t of tasks) {
  const SEC = String(t.s).trim();
  try {
    // 1. 点行
    const clicked = await ev(`(() => { const tr=document.getElementById('row_${SEC}'); if(!tr)return{ok:false}; tr.scrollIntoView({block:'center'}); tr.click(); return{ok:true}; })()`);
    if (!clicked || !clicked.ok) { log({ s: SEC, ok: false, err: '找不到行' }); continue; }
    await sleep(1200);
    // 2. 确认密号
    const cur = await ev(`(() => { const m=(document.body.innerText||'').match(/密号[：:]\\s*([A-Za-z0-9]+)/); return m?m[1]:null; })()`);
    if (String(cur) !== SEC) { log({ s: SEC, ok: false, err: '密号不符:' + cur }); continue; }
    // 3. 等原图加载，取 img src + 尺寸（SITE_IMAGE_CODE 核心判据）
    const img = await ev(`(async () => {
      const box=document.querySelector('#imageFullScreen')||document.querySelector('img[data-stu]');
      const el=box&&box.tagName==='IMG'?box:((box&&box.querySelector('img'))||document.querySelector('#imageFullScreen img'));
      if(!el)return{ok:false,err:'无答题卡img'};
      let src=el.currentSrc||el.src||'';
      try{src=new URL(src,location.href).href;}catch(e){}
      if(!/markpic|\\/scan\\//i.test(src))return{ok:false,err:'src不是markpic/scan'};
      if(!(el.naturalWidth>0)||!el.complete){
        await new Promise(res=>{let d=false;const f=()=>{if(!d){d=true;res();}};el.addEventListener('load',f,{once:true});el.addEventListener('error',f,{once:true});const p=setInterval(()=>{if(el.naturalWidth>0&&el.complete){clearInterval(p);f();}},200);setTimeout(()=>{clearInterval(p);f();},5000);});
      }
      if(!(el.naturalWidth>0))return{ok:false,err:'图片未解码'};
      if(el.naturalWidth<500||el.naturalHeight<150)return{ok:false,err:'不是答题卡原图 '+el.naturalWidth+'x'+el.naturalHeight};
      return{ok:true,src,w:el.naturalWidth,h:el.naturalHeight};
    })()`);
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
ws.close();
console.log('完成');
