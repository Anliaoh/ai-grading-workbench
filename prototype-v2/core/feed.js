/**
 * 环节3/4/6 的网站动作：回评下载试卷、零分过卷下载、同路径提交分数。
 * 全部复用"改架构前抓图路径"——点 row_密号/答题卡 → 认密号 → 直接干事，不做多余校验。
 * 这些函数接收一个 CDP 实例，供软件主流程调用。
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');

// Node侧直连下载原图（带Referer、跟重定向，绕开浏览器CORS）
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

class Feed {
  constructor(cdp, imgDir) { this.c = cdp; this.imgDir = imgDir; fs.mkdirSync(imgDir, { recursive: true }); }

  // 进答题卡页（环节3/5/8前置：回评入口在答题卡页，任务列表页找不到）
  // force=true：强制回任务列表重进指定题（当前页可能是别的题/状态不对）
  async enterPaper(taskNo, force) {
    const path = await this.c.eval('location.pathname');
    if (force) await this.c.navigate('https://www.sipd.cn/mark/');
    else if (path && path.includes('/view/')) return { ok: true, already: true };
    const clicked = await this.c.eval(`(() => {
      const norm=s=>String(s||'').replace(/\\s/g,'').replace(/[（(]/g,'(').replace(/[）)]/g,')');
      const target=norm(${JSON.stringify(taskNo||'')});
      const ss=Array.from(document.querySelectorAll('a,button,input[type=button],span,div')).filter(n=>norm(n.innerText||n.value||'')==='开始阅卷'&&n.offsetParent!==null);
      if(!ss.length)return{ok:false,err:'无开始阅卷按钮'}; let b=ss[0];
      if(target){for(const s of ss){let el=s,d=0;while(el&&d++<6){if(el.tagName==='TR')break;el=el.parentElement;}if(el&&norm(el.innerText||'').includes(target)){b=s;break;}}}
      b.click();return{ok:true};
    })()`);
    if (!clicked || !clicked.ok) return { ok: false, err: clicked && clicked.err || '进任务失败' };
    await this.c.sleep(3000);
    return { ok: true, already: false };
  }

  // 打开回评表（点顶部"回 评"按钮 + DataTable全展开）
  async ensureReviewTable(taskNo) {
    let n = await this.c.eval(`document.querySelectorAll('#reviewTab tbody tr').length`);
    if (n > 1) return n;   // 1行是DataTable空表占位，不算真数据（踩过F347的坑）
    // 不在答题卡页先点任务进去（回评入口只在答题卡页有）
    await this.enterPaper(taskNo, true);
    await this.c.sleep(1000);
    // 表空时（dtRows=0）强制重开：Mark.closeReview → 点"回评"按钮 → DataTable全展开。
    // 面板开着但表空（display:block/dtRows:0）是本站点常见中间态，直接展开没用，必须重开。
    await this.c.eval(`(() => { try{ if(typeof Mark!=='undefined'&&Mark.closeReview)Mark.closeReview(); }catch(e){} })()`);
    await this.c.sleep(500);
    await this.c.eval(`(() => { const all=Array.from(document.querySelectorAll('a,button,span,div,li')); const b=all.find(x=>x.offsetParent!==null&&/回\\s*评/.test(x.innerText||'')&&(x.innerText||'').trim().length<=12); if(b)b.click(); })()`);
    await this.c.sleep(2200);
    await this.c.eval(`(() => { try{if(window.jQuery&&jQuery('#reviewTab').DataTable){const dt=jQuery('#reviewTab').DataTable();dt.page.len(-1).draw(false);}}catch(e){} })()`);
    await this.c.sleep(1200);
    return await this.c.eval(`document.querySelectorAll('#reviewTab tbody tr').length`);
  }

  // 环节3：回评下载——按密号列表逐份点行、抓原图、读网站分值，返回 {secret,score,image} 三项
  async downloadBySecrets(secrets, taskNo, onProgress) {
    await this.ensureReviewTable(taskNo);
    const out = [];
    for (const sec of secrets) {
      try {
        const clicked = await this.c.eval(`(() => { const tr=document.getElementById('row_${sec}'); if(!tr)return{ok:false}; tr.scrollIntoView({block:'center'}); tr.click(); return{ok:true,cells:Array.from(tr.cells).map(c=>(c.innerText||'').trim())}; })()`);
        if (!clicked || !clicked.ok) { out.push({ secret: sec, ok: false, err: '找不到行' }); continue; }
        await this.c.sleep(900);
        const cur = await this.c.eval(`(() => { const m=(document.body.innerText||'').match(/密号[：:]\\s*([A-Za-z0-9]+)/); return m?m[1]:''; })()`);
        if (String(cur) !== String(sec)) { out.push({ secret: sec, ok: false, err: '密号不符:' + cur }); continue; }
        // 网站分值 = 回评表该行第2列
        const siteScore = Number(clicked.cells[1]);
        // 抓原图
        const img = await this.c.eval(`(async () => {
          const box=document.querySelector('#imageFullScreen')||document.querySelector('img[data-stu]');
          const el=box&&box.tagName==='IMG'?box:((box&&box.querySelector('img'))||document.querySelector('#imageFullScreen img'));
          if(!el)return{ok:false,err:'无img'};
          let src=el.currentSrc||el.src||''; try{src=new URL(src,location.href).href;}catch(e){}
          if(!/markpic|\\/scan\\//i.test(src))return{ok:false,err:'src非原图'};
          if(!(el.naturalWidth>0)||!el.complete)await new Promise(res=>{let d=false;const f=()=>{if(!d){d=true;res();}};el.addEventListener('load',f,{once:true});el.addEventListener('error',f,{once:true});const p=setInterval(()=>{if(el.naturalWidth>0&&el.complete){clearInterval(p);f();}},200);setTimeout(()=>{clearInterval(p);f();},5000);});
          if(!(el.naturalWidth>0)||el.naturalWidth<500||el.naturalHeight<150)return{ok:false,err:'非原图'};
          return{ok:true,src,w:el.naturalWidth,h:el.naturalHeight};
        })()`);
        let image = '';
        if (img && img.ok) {
          try { const buf = await fetchImageBuffer(img.src); if (buf.length >= 3000) { image = path.join(this.imgDir, sec + '.jpg'); fs.writeFileSync(image, buf); } } catch (e) {}
        }
        out.push({ secret: String(sec), score: Number.isFinite(siteScore) ? siteScore : null, image, ok: !!image, err: image ? '' : (img && img.err || '图下载失败') });
        if (onProgress) onProgress(out[out.length - 1]);
      } catch (e) { out.push({ secret: String(sec), ok: false, err: String(e.message || e).slice(0, 80) }); }
    }
    return out;
  }

  // 环节6/5/8：提交分数（回评表定位→填分→提交→验证）
  async submitScore(secret, score, taskNo, onProgress) {
    await this.ensureReviewTable(taskNo);
    const clicked = await this.c.eval(`(() => { const tr=document.getElementById('row_${secret}'); if(!tr)return{ok:false}; tr.scrollIntoView({block:'center'}); tr.click(); return{ok:true}; })()`);
    if (!clicked || !clicked.ok) return { ok: false, err: '找不到行' };
    await this.c.sleep(900);
    const cur = await this.c.eval(`(() => { const m=(document.body.innerText||'').match(/密号[：:]\\s*([A-Za-z0-9]+)/); return m?m[1]:''; })()`);
    if (String(cur) !== String(secret)) return { ok: false, err: '密号不符:' + cur };
    // 填分+提交（0分先取消勾选）
    const ok = await this.c.eval(`(() => {
      if(Number(${JSON.stringify(score)})===0){const cb=document.getElementById('lbl0OK')||document.querySelector('input.zeroCheck'); if(cb&&cb.checked)cb.click();}
      const inp=document.querySelector('input.ipt_score'); if(!inp)return false;
      inp.value=${JSON.stringify(String(score))}; inp.dispatchEvent(new Event('input',{bubbles:true})); inp.dispatchEvent(new Event('change',{bubbles:true}));
      const b=document.getElementById('submitMark'); if(!b)return false; b.click(); return true;
    })()`);
    if (!ok) return { ok: false, err: '填分/提交失败' };
    await this.c.sleep(1800);
    const now = await this.c.eval(`(() => { const tr=document.getElementById('row_${secret}'); return tr&&tr.cells[1]?(tr.cells[1].innerText||'').trim():null; })()`);
    const res = Number(now) === Number(score) ? { ok: true, secret, score } : { ok: false, secret, err: '提交后分值=' + now + ' 期望' + score };
    if (onProgress) onProgress(res);
    return res;
  }

  // 环节4：过卷——抓当前卷图+密号、提交占位分（老师2026-12-10定=1分）、等换卷，循环n份
  async feedZero(count, taskNo, onProgress, placeholderScore) {
    const PLACEHOLDER = placeholderScore != null ? Number(placeholderScore) : 1;
    const out = [];
    for (let i = 0; i < count; i++) {
      try {
        // 进任务（如已在答题卡页跳过）
        let path = await this.c.eval('location.pathname');
        if (!path.includes('/view/')) {
          const clicked = await this.c.eval(`(() => {
            const norm=s=>String(s||'').replace(/\\s/g,'').replace(/[（(]/g,'(').replace(/[）)]/g,')');
            const target=norm(${JSON.stringify(taskNo||'')});
            const ss=Array.from(document.querySelectorAll('a,button,input[type=button],span,div')).filter(n=>norm(n.innerText||n.value||'')==='开始阅卷'&&n.offsetParent!==null);
            if(!ss.length)return{ok:false}; let b=ss[0];
            if(target){for(const s of ss){let el=s,d=0;while(el&&d++<6){if(el.tagName==='TR')break;el=el.parentElement;}if(el&&norm(el.innerText||'').includes(target)){b=s;break;}}}
            b.click();return{ok:true};
          })()`);
          if (!clicked || !clicked.ok) { out.push({ ok: false, err: '进任务失败' }); break; }
          await this.c.sleep(3000);
        }
        // 抓图+密号
        const grab = await this.c.eval(`(async () => {
          const el=document.querySelector('#imageFullScreen')||document.querySelector('img[data-stu]');
          if(!el)return{ok:false,err:'无答题卡'};
          let src=el.currentSrc||el.src||'';try{src=new URL(src,location.href).href;}catch(e){}
          if(!/markpic|\\/scan\\//i.test(src))return{ok:false,err:'src非原图'};
          const m=(document.body.innerText||'').match(/密号[：:]\\s*([A-Za-z0-9]+)/);
          return{ok:true,src,secret:m?m[1]:''};
        })()`);
        if (!grab || !grab.ok) { out.push({ ok: false, err: grab && grab.err || '抓图失败' }); continue; }
        let image = '';
        try { const buf = await fetchImageBuffer(grab.src); if (buf.length >= 3000) { image = path.join(this.imgDir, (grab.secret || ('feed' + i)) + '.jpg'); fs.writeFileSync(image, buf); } } catch (e) {}
        // 提交占位分换卷
        const oldSec = grab.secret;
        await this.submitCurrentScore(PLACEHOLDER);
        let next = '';
        for (let w = 0; w < 8; w++) { await this.c.sleep(1000); next = await this.c.eval(`(() => { const m=(document.body.innerText||'').match(/密号[：:]\\s*([A-Za-z0-9]+)/); return m?m[1]:''; })()`) || ''; if (next && next !== oldSec) break; }
        const r = { ok: !!image, secret: oldSec, image, next, source: '零分过卷' };
        out.push(r); if (onProgress) onProgress(r);
      } catch (e) { out.push({ ok: false, err: String(e.message || e).slice(0, 80) }); break; }
    }
    return out;
  }

  async submitCurrentScore(score) {
    return await this.c.eval(`(() => {
      if(Number(${JSON.stringify(score)})===0){const cb=document.getElementById('lbl0OK')||document.querySelector('input.zeroCheck'); if(cb&&cb.checked)cb.click();}
      const inp=document.querySelector('input.ipt_score'); if(!inp)return false;
      inp.value=${JSON.stringify(String(score))}; inp.dispatchEvent(new Event('input',{bubbles:true})); inp.dispatchEvent(new Event('change',{bubbles:true}));
      const b=document.getElementById('submitMark'); if(!b)return false; b.click(); return true;
    })()`);
  }
}

module.exports = { Feed, fetchImageBuffer };
