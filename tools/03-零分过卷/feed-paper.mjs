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
import { connectSite, sleep } from '../_shared/cdp.mjs';
import { fetchImageBuffer, grabCurrentImage } from '../_shared/image.mjs';
import { readDisplayedSecret, clearZeroConfirm, fillScoreAndSubmit } from '../_shared/review.mjs';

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

// CDP 连接统一走 _shared/cdp.mjs
const cdp = await connectSite({ port: PORT }).catch((e) => { console.error(e.message); process.exit(1); });
const ev = cdp.ev;

// 抓当前卷原图 + 密号（页面链路统一走 _shared/image.mjs / _shared/review.mjs）
async function grabCurrent() {
  const img = await grabCurrentImage(cdp);
  if (!img || !img.ok) return img;
  const secret = (await readDisplayedSecret(cdp)) || '';
  return { ...img, secret };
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

// 提交当前分数（取消0分确认 + 填分提交统一走 _shared/review.mjs）
async function submitCurrent(v) {
  await clearZeroConfirm(cdp);
  await fillScoreAndSubmit(cdp, v);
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
cdp.close();
console.log('完成');
