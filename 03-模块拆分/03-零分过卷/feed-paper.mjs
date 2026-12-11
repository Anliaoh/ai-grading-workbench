#!/usr/bin/env node
/**
 * 模块3：零分过卷下载 + 同路径提交分数（从 AI阅卷工作台 抽取，真站验证）
 *
 * 一套 CDP 动作，两种用途：
 *   过卷下载(collect)：点开当前卷 → 抓原图下载 → 提交0分占位 → 等网站换下一份 → 循环
 *   同路径提交(submit)：对当前卷 → 抓原图(留档) → 提交指定分数
 * 两者走的是同一条网站路径（进答题卡 → 看卷 → 填分 → 提交 → 换卷），只是填0还是填真分。
 *
 * 前置：带调试端口的Edge登录真站（同模块2）：
 *   msedge.exe --remote-debugging-port=9222 --user-data-dir="D:\edge-mark-debug" https://www.sipd.cn/
 *
 * 用法：
 *   node feed-paper.mjs download <输出目录> [--count N] [--task "25（1-2）"]
 *   node feed-paper.mjs submit <分数> <输出目录> [--count N]
 *   download: 每份抓图存<目录>/<卷号或密号>.jpg、提交0分、等换卷，循环N份(默认1)
 *   submit:   当前卷抓图留档、提交指定分、等换卷，循环N份
 *
 * 结果写 feed-log.jsonl。0分提交会碰"0分确认"——脚本自动取消勾选(landlord真站实测取消勾选不弹窗)。
 */
import fs from 'fs';
import path from 'path';
import http from 'http';
import https from 'https';

const PORT = process.env.CDP_PORT || '9222';
const args = process.argv.slice(2);
const mode = args[0];                       // download | submit
// outDir = 第一个不以 -- 开头的参数（跳过 mode、submit的分数）
const outDir = args.slice(1).find(a => !a.startsWith('--') && !(mode === 'submit' && a === args[1]));
const score = mode === 'submit' ? args[1] : '0';
const countIdx = args.indexOf('--count');
const COUNT = countIdx >= 0 ? Number(args[countIdx + 1]) : 1;
const taskIdx = args.indexOf('--task');
const TASK_NO = taskIdx >= 0 ? args[taskIdx + 1] : '';
const DRY = args.includes('--dry');   // 只抓图留档、不提交（验证用，不改网站状态）

if (!['download', 'submit'].includes(mode) || !outDir) {
  console.error('用法: node feed-paper.mjs <download|submit> [分数] <输出目录> [--count N] [--task "题号"]');
  process.exit(1);
}
fs.mkdirSync(outDir, { recursive: true });
const LOG = path.join(outDir, 'feed-log.jsonl');
const log = o => { fs.appendFileSync(LOG, JSON.stringify(o) + '\n'); console.log(JSON.stringify(o)); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Node侧下载原图（带Referer、跟重定向，绕开浏览器CORS）
function fetchImageBuffer(src, depth = 0) {
  return new Promise((resolve, reject) => {
    if (depth > 4) return reject(new Error('重定向过多'));
    try {
      const u = new URL(String(src || ''));
      if (!/^https?:$/i.test(u.protocol)) return reject(new Error('协议不支持'));
      const mod = u.protocol === 'http:' ? http : https;
      const req = mod.get(u.href, { headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://www.sipd.cn/' } }, res => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) { res.resume(); return fetchImageBuffer(new URL(res.headers.location, u.href).href, depth + 1).then(resolve, reject); }
        if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
        const chunks = []; res.on('data', c => chunks.push(Buffer.from(c)));
        res.on('end', () => { const b = Buffer.concat(chunks); b.length ? resolve(b) : reject(new Error('图片为空')); });
      });
      req.on('error', reject); req.setTimeout(15000, () => req.destroy(new Error('下载超时')));
    } catch (e) { reject(e); }
  });
}

const list = await fetch(`http://127.0.0.1:${PORT}/json/list`).then(r => r.json());
const site = list.find(t => t.url && t.url.includes('sipd.cn'));
if (!site) { console.error(`未找到sipd.cn页面，确认浏览器已登录（端口${PORT}）`); process.exit(1); }
const ws = new WebSocket(site.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; setTimeout(() => rej(new Error('ws超时')), 3000); });
let id = 0; const pending = new Map();
ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
const send = (method, params = {}) => new Promise(res => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); setTimeout(() => { if (pending.has(i)) { pending.delete(i); res({ timeout: true }); } }, 8000); });
const ev = async expr => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (r.timeout) throw new Error('eval超时'); return r.result?.result?.value; };

// 0分确认：取消勾选就不会弹确认框（真站实测）
async function disableZeroConfirm() {
  await ev(`(() => { const cb=document.getElementById('lbl0OK')||document.querySelector('input.zeroCheck'); if(cb&&cb.checked)cb.click(); return 1; })()`);
}

// 抓当前卷原图（SITE_IMAGE_CODE核心判据）
async function grabCurrent() {
  return await ev(`(async () => {
    const box=document.querySelector('#imageFullScreen')||document.querySelector('img[data-stu]');
    const el=box&&box.tagName==='IMG'?box:((box&&box.querySelector('img'))||document.querySelector('#imageFullScreen img'));
    if(!el)return{ok:false,err:'无答题卡img'};
    let src=el.currentSrc||el.src||''; try{src=new URL(src,location.href).href;}catch(e){}
    if(!/markpic|\\/scan\\//i.test(src))return{ok:false,err:'src非markpic/scan'};
    if(!(el.naturalWidth>0)||!el.complete)await new Promise(res=>{let d=false;const f=()=>{if(!d){d=true;res();}};el.addEventListener('load',f,{once:true});el.addEventListener('error',f,{once:true});const p=setInterval(()=>{if(el.naturalWidth>0&&el.complete){clearInterval(p);f();}},200);setTimeout(()=>{clearInterval(p);f();},5000);});
    if(!(el.naturalWidth>0))return{ok:false,err:'图片未解码'};
    if(el.naturalWidth<500||el.naturalHeight<150)return{ok:false,err:'非原图 '+el.naturalWidth+'x'+el.naturalHeight};
    const m=(document.body.innerText||'').match(/密号[：:]\\s*([A-Za-z0-9]+)/);
    return{ok:true,src,w:el.naturalWidth,h:el.naturalHeight,secret:m?m[1]:''};
  })()`);
}

// 进任务：如果不在答题卡页、在 /mark/ 任务列表，就点"开始阅卷"
async function enterTaskIfNeeded() {
  const p = await ev('location.pathname');
  if (p && p.indexOf('/view/') >= 0) return { ok: true, already: true };
  const clicked = await ev(`(() => {
    const norm=s=>String(s||'').replace(/\\s/g,'').replace(/[（(]/g,'(').replace(/[）)]/g,')');
    const target=norm(${JSON.stringify(TASK_NO)});
    const nodes=Array.from(document.querySelectorAll('a,button,input[type=button],span,div'));
    const starts=nodes.filter(n=>norm(n.innerText||n.value||'')==='开始阅卷'&&n.offsetParent!==null);
    if(!starts.length)return{ok:false,err:'无开始阅卷按钮'};
    let btn=starts[0];
    if(target){for(const s of starts){let el=s,d=0;while(el&&d++<6){if(el.tagName==='TR')break;el=el.parentElement;}const row=el?norm(el.innerText||''):'';if(row.includes(target)){btn=s;break;}}}
    btn.click();return{ok:true};
  })()`);
  if (!clicked || !clicked.ok) return clicked;
  await sleep(3000);
  return { ok: true, already: false };
}

// 提交当前分数
async function submitCurrent(v) {
  if (Number(v) === 0) await disableZeroConfirm();
  else { // 非0分：确保0分确认勾选不影响（取消掉更保险）
    await ev(`(() => { const cb=document.getElementById('lbl0OK')||document.querySelector('input.zeroCheck'); if(cb&&cb.checked)cb.click(); return 1; })()`);
  }
  await ev(`(() => { const inp=document.querySelector('input.ipt_score'); if(!inp)return 0; inp.value=${JSON.stringify(String(v))}; inp.dispatchEvent(new Event('input',{bubbles:true})); inp.dispatchEvent(new Event('change',{bubbles:true})); const b=document.getElementById('submitMark'); if(b)b.click(); return 1; })()`);
  await sleep(2000);
}

for (let i = 0; i < COUNT; i++) {
  try {
    const ent = await enterTaskIfNeeded();
    if (!ent.ok) { log({ i, ok: false, err: ent.err || '进任务失败' }); break; }
    const before = await grabCurrent();
    if (!before.ok) { log({ i, ok: false, err: before.err }); break; }
    // 抓图留档
    let file = '';
    try { const buf = await fetchImageBuffer(before.src); if (buf.length >= 3000) { file = (before.secret || ('paper' + i)) + '.jpg'; fs.writeFileSync(path.join(outDir, file), buf); } } catch (e) {}
    if (DRY) { log({ i, ok: true, mode: 'dry抓图', secret: before.secret, file, w: before.w, h: before.h, at: new Date().toISOString() }); continue; }
    // 提交分数（download模式填0、submit模式填指定分）
    const v = mode === 'download' ? '0' : score;
    const oldSecret = before.secret;
    await submitCurrent(v);
    // 等换卷（看密号变化）
    let newSecret = '';
    for (let w = 0; w < 8; w++) {
      await sleep(1000);
      newSecret = await ev(`(() => { const m=(document.body.innerText||'').match(/密号[：:]\\s*([A-Za-z0-9]+)/); return m?m[1]:''; })()`) || '';
      if (newSecret && newSecret !== oldSecret) break;
    }
    log({ i, ok: true, mode, secret: oldSecret, next: newSecret, score: v, file, at: new Date().toISOString() });
  } catch (e) { log({ i, ok: false, err: String(e && e.message || e).slice(0, 100) }); break; }
}
ws.close();
console.log('完成');
