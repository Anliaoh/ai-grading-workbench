/**
 * 03-模块拆分公用图片链路：浏览器里抓当前卷答题卡 + Node 侧带 Referer 下载。
 *
 * 页面抓图判据（#imageFullScreen / img[data-stu]、markpic|/scan/、
 * naturalWidth>=500/naturalHeight>=150）原在回评下载与零分过卷两个脚本各写一份，
 * 现在统一在这里；下载逻辑也共用一份。
 */
import http from 'http';
import https from 'https';

// Node 侧直连下载原图（带 Referer、跟重定向、绕开浏览器 CORS）
export function fetchImageBuffer(src, depth = 0, { referer = 'https://www.sipd.cn/' } = {}) {
  return new Promise((resolve, reject) => {
    if (depth > 4) return reject(new Error('图片重定向过多'));
    try {
      const u = new URL(String(src || ''));
      if (!/^https?:$/i.test(u.protocol)) return reject(new Error('图片协议不支持:' + u.protocol));
      const mod = u.protocol === 'http:' ? http : https;
      const req = mod.get(
        u.href,
        { headers: { 'User-Agent': 'Mozilla/5.0', Referer: referer } },
        (res) => {
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            res.resume();
            return fetchImageBuffer(new URL(res.headers.location, u.href).href, depth + 1, { referer })
              .then(resolve, reject);
          }
          if (res.statusCode !== 200) {
            res.resume();
            return reject(new Error('图片 HTTP ' + res.statusCode));
          }
          const chunks = [];
          res.on('data', (c) => chunks.push(Buffer.from(c)));
          res.on('end', () => {
            const buf = Buffer.concat(chunks);
            return buf.length ? resolve(buf) : reject(new Error('图片内容为空'));
          });
        }
      );
      req.on('error', reject);
      req.setTimeout(15000, () => req.destroy(new Error('图片下载超时')));
    } catch (e) { reject(e); }
  });
}

/**
 * 在网站页面里取当前卷答题卡图。ev 是 cdp.mjs 的 Runtime.evaluate 包装。
 * 返回 {ok,src,w,h} 或 {ok:false,err}。
 */
export async function grabCurrentImage({ ev }) {
  return await ev(`(async () => {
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
}
