#!/usr/bin/env node
/**
 * 模块6：自动登录（逐字照搬旧软件 AI阅卷工作台 验证过的登录逻辑）
 *
 * 真站登录是两步 + 一堆坑，旧软件踩过并修好，这里原样搬来：
 *  ① 分阶段：点「网上阅卷」会跳页，脚本必须立即返回；下次调用页面已是登录页再填账号密码。
 *  ② 必须先找「网上阅卷」：首页「用户登录」是报告查询入口，点它会回首页死循环。
 *  ③ 登录框可能在同源 iframe 里。
 *  ④ hndSystem=2 才是「网上阅卷」，不写登录后仍停首页。
 *  ⑤ 用原生 value setter 填值（兼容 Vue/jQuery 响应式）。
 *  ⑥ 提交优先 #btnSubmit。
 *
 * 前置：带调试端口的浏览器（软件自带窗口或老师开的）：
 *   msedge.exe --remote-debugging-port=9222 --user-data-dir=<目录> https://www.sipd.cn/
 *
 * 用法：
 *   node auto-login.mjs <账号> <密码> [--port 9222] [--url https://www.sipd.cn/]
 *   node auto-login.mjs --cfg <config.json路径>   （从 {siteUrl,account,password} 读）
 * 输出：每阶段诊断 + 最终是否进入任务列表。写 login-log.jsonl。
 */
import fs from 'fs';

const PORT_ARG = process.argv.indexOf('--port');
const PORT = PORT_ARG >= 0 ? process.argv[PORT_ARG + 1] : '9222';
const URL_ARG = process.argv.indexOf('--url');
const SITE_URL = URL_ARG >= 0 ? process.argv[URL_ARG + 1] : 'https://www.sipd.cn/';
const CFG_ARG = process.argv.indexOf('--cfg');

let ACCOUNT, PASSWORD, siteUrl = SITE_URL;
if (CFG_ARG >= 0) {
  const cfg = JSON.parse(fs.readFileSync(process.argv[CFG_ARG + 1], 'utf8'));
  ACCOUNT = cfg.account; PASSWORD = cfg.password; siteUrl = cfg.siteUrl || SITE_URL;
} else {
  ACCOUNT = process.argv[2]; PASSWORD = process.argv[3];
}
if (!ACCOUNT || !PASSWORD) {
  console.error('用法: node auto-login.mjs <账号> <密码> [--port 9222] [--url ...]  或  --cfg config.json');
  process.exit(1);
}

const LOG = 'login-log.jsonl';
const log = o => { fs.appendFileSync(LOG, JSON.stringify(o) + '\n', 'utf8'); console.log(JSON.stringify(o)); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

// CDP 连接
const list = await fetch(`http://127.0.0.1:${PORT}/json/list`).then(r => r.json());
const target = list.find(t => t.url && t.url.includes('sipd.cn')) || list.find(t => t.type === 'page');
if (!target) { console.error(`端口${PORT}没有可用页面`); process.exit(1); }
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; setTimeout(() => rej(new Error('ws超时')), 4000); });
let id = 0; const pending = new Map();
ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
const send = (method, params = {}) => new Promise(res => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); setTimeout(() => { if (pending.has(i)) { pending.delete(i); res({ timeout: true }); } }, 10000); });
const ev = async expr => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (r.timeout) throw new Error('eval超时'); return r.result?.result?.value; };

// 自动登录一步的脚本（照搬旧软件 AUTOFILL_LOGIN_CODE）
const CODE = `(async () => {
  const ACCOUNT = ${JSON.stringify(ACCOUNT)};
  const PASSWORD = ${JSON.stringify(PASSWORD)};
  const diag = { url: location.href, title: document.title, iframes: document.querySelectorAll('iframe').length };
  const visible = el => !!(el && el.offsetParent !== null);
  const nodesOf = d => Array.from(d.querySelectorAll('a,button,input[type=button],input[type=submit],div,span,li'));
  const findByText = (d, texts) => nodesOf(d).find(n => {
    const t = (n.innerText || n.value || '').replace(/\\s/g, '');
    return texts.includes(t) && visible(n);
  });
  let pass = document.querySelector('input[type=password]');
  let d = document;
  if (!visible(pass)) {
    pass = null;
    for (const f of Array.from(document.querySelectorAll('iframe'))) {
      try { const fd = f.contentDocument; if (!fd) continue; const p = fd.querySelector('input[type=password]'); if (visible(p)) { pass = p; d = fd; break; } } catch (e) {}
    }
  }
  // 阶段1：没有密码框 → 只点入口并立即返回
  if (!pass) {
    let entry = null;
    for (const label of ['网上阅卷','用户登录','登录入口','阅卷登录']) {
      entry = nodesOf(document).find(n => { const t = (n.innerText || n.value || '').replace(/\\s/g, ''); return t === label && visible(n); });
      if (entry) break;
    }
    if (entry) {
      const info = { tag:entry.tagName, href:entry.getAttribute && entry.getAttribute('href') };
      const real = (entry.tagName === 'A') ? entry : (entry.querySelector && entry.querySelector('a')) || document.querySelector('#btnRight') || document.querySelector('a');
      const fire = el => { if(!el)return false; try{el.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,cancelable:true,view:window}));}catch(e){} try{el.dispatchEvent(new MouseEvent('mouseup',{bubbles:true,cancelable:true,view:window}));}catch(e){} try{el.click();}catch(e){} return true; };
      const anchor = real && real.tagName === 'A' ? real : null;
      if (anchor && anchor.href && !/^javascript:/i.test(anchor.href)) {
        const u = anchor.href;
        if (anchor.getAttribute('target')) anchor.removeAttribute('target');
        location.href = u;
        return { ok:true, phase:'navigating', diag, info, href:u };
      }
      const clicked = fire(real) || fire(entry);
      return { ok:true, phase:'entry-clicked', diag, info, clicked:!!clicked };
    }
    const btns = nodesOf(document).filter(visible).map(n => (n.innerText||n.value||'').replace(/\\s/g,'')).filter(t => t && t.length < 20).slice(0, 40);
    return { ok:false, phase:'no-entry', diag, buttons:btns };
  }
  // 阶段2：有密码框 → 填账号密码
  const hnd = d.getElementById && d.getElementById('hndSystem') ? d.getElementById('hndSystem') : document.getElementById('hndSystem');
  if (hnd) hnd.value = '2';
  const setter = Object.getOwnPropertyDescriptor((d.defaultView||window).HTMLInputElement.prototype, 'value').set;
  const inputs = Array.from(d.querySelectorAll('input'));
  const account = inputs.find(x => x !== pass && /user|account|name|tel|login/i.test((x.name||'')+' '+(x.id||'')+' '+(x.placeholder||''))) || inputs.find(x => x !== pass && (x.type === 'text' || x.type === 'tel'));
  if (account) { setter.call(account, ACCOUNT); account.dispatchEvent(new Event('input',{bubbles:true})); account.dispatchEvent(new Event('change',{bubbles:true})); }
  setter.call(pass, PASSWORD); pass.dispatchEvent(new Event('input',{bubbles:true})); pass.dispatchEvent(new Event('change',{bubbles:true}));
  const btn = (d.querySelector && d.querySelector('#btnSubmit')) || (document.getElementById && document.getElementById('btnSubmit')) || findByText(d, ['登录','立即登录','登 录','确定']) || findByText(document, ['登录','立即登录','登 录','确定']);
  let submitted = false;
  if (btn) { btn.click(); submitted = true; }
  else { const form = pass.form || d.querySelector('form'); if (form && form.requestSubmit) { try { form.requestSubmit(); submitted = true; } catch(e){} } }
  return { ok:true, phase:'filled', filledAccount:!!account, submitted, diag };
})()`;

// 确保在网站
let url = await ev('location.href');
if (!url || !url.includes('sipd.cn')) {
  await ev(`location.href=${JSON.stringify(siteUrl)}`);
  await sleep(3500);
}

// 分阶段调用（最多8次）：entry-clicked/navigating 后再调一次填账号密码
let success = false;
for (let i = 0; i < 8; i++) {
  const r = await ev(CODE);
  log({ step: i, ...r });
  if (!r || !r.ok) { if (r && r.phase === 'no-entry') { log({ error: '找不到登录入口', buttons: r.buttons }); break; } await sleep(1000); continue; }
  if (r.phase === 'filled') { await sleep(3000); break; }
  await sleep(2000); // entry-clicked / navigating：等导航完成
}
// 验证结果
await sleep(1500);
const finalUrl = await ev('location.href');
const finalBody = await ev('(document.body.innerText||"").slice(0,200)');
success = /\/mark/.test(finalUrl || '') && !/登录失效|请重新登录|未登录/.test(finalBody || '');
log({ ok: success, finalUrl, note: success ? '自动登录成功，已进入任务列表' : '未进入任务列表，检查login-log.jsonl诊断' });
ws.close();
process.exit(success ? 0 : 1);
