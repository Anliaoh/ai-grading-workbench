#!/usr/bin/env node
/**
 * 模块2-A：回评提交分数（独立脚本，真站验证通过 2026-12-10）
 *
 * 来源：从 AI阅卷工作台 抽取的回评路径。核心是"改架构前抓图"那条稳定路径：
 *   点 row_<密号> 行 → 确认页面显示的密号一致 → 填 input.ipt_score → 点 #submitMark → 验证该行分值变化
 * 不做密号二次校验(siteReadPaper)、不重登、不碰弹窗——像抓图一样简单直接。
 *
 * 前置：老师用带调试端口的 Edge 登录真站：
 *   msedge.exe --remote-debugging-port=9222 --user-data-dir=<独立目录> https://www.sipd.cn/
 * 确认站点页面已登录、能看到任务。
 *
 * 用法：
 *   node recheck-submit-score.mjs <任务json> [--limit N] [--check]
 *   任务json 格式：[{"s":"密号","v":"目标分","no":"卷号(可选)"}, ...]
 *   --check  只核对当前网站分值、不提交（干跑）
 *   --limit N 最多处理 N 份（默认全量）
 *
 * 结果：逐行写 submit-log.jsonl（ok=true 才算成功，支持断点续跑：重跑自动跳过已成功的）。
 */
import fs from 'fs';
import path from 'path';

const PORT = process.env.CDP_PORT || '9222';
const args = process.argv.slice(2);
const inputFile = args[0];
const limitIdx = args.indexOf('--limit');
const LIMIT = limitIdx >= 0 ? Number(args[limitIdx + 1]) : Infinity;
const CHECK_ONLY = args.includes('--check');
const LOG = path.join(path.dirname(inputFile || 'task.json'), 'submit-log.jsonl');

if (!inputFile || !fs.existsSync(inputFile)) {
  console.error('用法: node recheck-submit-score.mjs <任务json> [--limit N] [--check]');
  console.error('任务json: [{"s":"密号","v":"目标分","no":"卷号(可选)"}, ...]');
  process.exit(1);
}

let tasks = JSON.parse(fs.readFileSync(inputFile, 'utf8'));
if (!Array.isArray(tasks)) { console.error('任务json必须是数组'); process.exit(1); }

// 断点续跑：跳过已成功的
const done = new Set();
if (fs.existsSync(LOG)) {
  for (const l of fs.readFileSync(LOG, 'utf8').split('\n')) {
    try { const d = JSON.parse(l); if (d.ok) done.add(String(d.s)); } catch (e) {}
  }
}
tasks = tasks.filter(t => !done.has(String(t.s))).slice(0, LIMIT);
console.log(`本轮处理 ${tasks.length} 份（--check=${CHECK_ONLY}）`);

// ---- CDP 连接 ----
const list = await fetch(`http://127.0.0.1:${PORT}/json/list`).then(r => r.json());
const site = list.find(t => t.url && t.url.includes('sipd.cn'));
if (!site) { console.error(`未找到 sipd.cn 页面（端口${PORT}），确认浏览器已登录真站`); process.exit(1); }
const ws = new WebSocket(site.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; setTimeout(() => rej(new Error('ws连接超时')), 3000); });
let id = 0;
const pending = new Map();
ws.onmessage = e => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
};
const send = (method, params = {}) => new Promise(res => {
  const i = ++id;
  pending.set(i, res);
  ws.send(JSON.stringify({ id: i, method, params }));
  setTimeout(() => { if (pending.has(i)) { pending.delete(i); res({ timeout: true }); } }, 6000);
});
const ev = async expr => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true });
  if (r.timeout) throw new Error('eval超时');
  if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.text || 'eval异常');
  return r.result?.result?.value;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = o => { fs.appendFileSync(LOG, JSON.stringify(o) + '\n'); console.log(JSON.stringify(o)); };

// 确保回评表已展开、面板已开
async function ensureReviewTable() {
  const st = await ev(`(() => ({
    rows: document.querySelectorAll('#reviewTab tbody tr').length,
    panel: !!(document.getElementById('reviewPanel') && document.getElementById('reviewPanel').offsetParent !== null),
    hasMark: typeof Mark !== 'undefined' && typeof Mark.showReview === 'function'
  }))()`);
  if (st.rows > 0) return;
  // 点顶部"回 评"按钮（文字含空格，正则用 \s*）
  await ev(`(() => {
    const all = Array.from(document.querySelectorAll('a,button,span,div,li'));
    const btn = all.find(n => n.offsetParent !== null && /回\\s*评/.test(n.innerText || '') && (n.innerText || '').trim().length <= 12);
    if (btn) btn.click();
  })()`);
  await sleep(2000);
  // 全展开 DataTable
  await ev(`(() => { try { if (window.jQuery && jQuery('#reviewTab').DataTable) { const dt = jQuery('#reviewTab').DataTable(); dt.page.len(-1).draw(false); } } catch(e) {} })()`);
  await sleep(1200);
  const n = await ev(`document.querySelectorAll('#reviewTab tbody tr').length`);
  console.log(`回评表已展开 ${n} 行`);
}

await ensureReviewTable();

for (const p of tasks) {
  const SEC = String(p.s).trim();
  const TARGET = String(p.v).trim();
  try {
    if (CHECK_ONLY) {
      const siteScore = await ev(`(() => { const tr = document.getElementById('row_${SEC}'); return tr && tr.cells[1] ? (tr.cells[1].innerText||'').trim() : null; })()`);
      log({ s: SEC, check: true, site: siteScore, target: TARGET, match: Number(siteScore) === Number(TARGET) });
      continue;
    }
    // 1. 点行
    const clicked = await ev(`(() => { const tr = document.getElementById('row_${SEC}'); if(!tr) return {ok:false}; tr.scrollIntoView({block:'center'}); tr.click(); return {ok:true}; })()`);
    if (!clicked || !clicked.ok) { log({ s: SEC, ok: false, err: '找不到行' }); continue; }
    await sleep(900);
    // 2. 确认页面密号（页面显示"密号：xxx"，与抓图模式一致——点开就认，不做额外 siteReadPaper 校验）
    const cur = await ev(`(() => { const t=(document.body.innerText||''); const m=t.match(/密号[：:]\\s*([A-Za-z0-9]+)/); return m?m[1]:null; })()`);
    if (String(cur) !== SEC) { log({ s: SEC, ok: false, err: '密号不符:' + cur }); continue; }
    // 3. 填分 + 提交
    const filled = await ev(`(() => {
      const inp = document.querySelector('input.ipt_score');
      if(!inp) return {ok:false};
      inp.value = ${JSON.stringify(TARGET)};
      inp.dispatchEvent(new Event('input',{bubbles:true}));
      inp.dispatchEvent(new Event('change',{bubbles:true}));
      const b = document.getElementById('submitMark');
      if(!b) return {ok:false,err:'无提交按钮'};
      b.click();
      return {ok:true};
    })()`);
    if (!filled || !filled.ok) { log({ s: SEC, ok: false, err: '填分/提交失败:' + (filled && filled.err) }); continue; }
    await sleep(1800);
    // 4. 验证网站该行分值真的变了
    const now = await ev(`(() => { const tr=document.getElementById('row_${SEC}'); return tr&&tr.cells[1]?(tr.cells[1].innerText||'').trim():null; })()`);
    if (Number(now) === Number(TARGET)) log({ s: SEC, ok: true, v: TARGET, at: new Date().toISOString() });
    else log({ s: SEC, ok: false, err: `提交后分值=${now} 期望${TARGET}` });
  } catch (e) {
    log({ s: SEC, ok: false, err: String(e && e.message || e).slice(0, 100) });
  }
}
ws.close();
console.log('完成');
