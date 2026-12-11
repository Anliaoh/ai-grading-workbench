/**
 * 自动登录——逐字照搬旧软件 AI阅卷工作台 main.js 的 AUTOFILL_LOGIN_CODE（验证过的版本）。
 * 关键坑（旧软件踩过）：
 *  ① 分阶段：点「网上阅卷」会跳页，必须立即返回让导航完成；下次调用页面已是登录页再填。
 *  ② 必须先找「网上阅卷」：首页「用户登录」是报告查询入口，点它会回首页死循环。
 *  ③ 登录框可能在同源 iframe 里。
 *  ④ hndSystem=2 才是「网上阅卷」，不写登录后仍停首页。
 *  ⑤ 用原生 value setter 填值（兼容 Vue/jQuery 的响应式）。
 *  ⑥ 提交优先 #btnSubmit。
 */
const CODE = `(async () => {
  const ACCOUNT = __ACCOUNT__;
  const PASSWORD = __PASSWORD__;
  const diag = { url: location.href, title: document.title, iframes: document.querySelectorAll('iframe').length };
  const visible = el => !!(el && el.offsetParent !== null);
  const nodesOf = d => Array.from(d.querySelectorAll('a,button,input[type=button],input[type=submit],div,span,li'));
  const findByText = (d, texts) => nodesOf(d).find(n => {
    const t = (n.innerText || n.value || '').replace(/\\s/g, '');
    return texts.includes(t) && visible(n);
  });

  // 找密码框：主文档 + 同源 iframe
  let pass = document.querySelector('input[type=password]');
  let d = document;
  if (!visible(pass)) {
    pass = null;
    for (const f of Array.from(document.querySelectorAll('iframe'))) {
      try {
        const fd = f.contentDocument;
        if (!fd) continue;
        const p = fd.querySelector('input[type=password]');
        if (visible(p)) { pass = p; d = fd; break; }
      } catch (e) {}
    }
  }

  // 阶段1：没有密码框 → 只点入口并立即返回（避免脚本被导航中断）
  if (!pass) {
    let entry = null;
    for (const label of ['网上阅卷','用户登录','登录入口','阅卷登录']) {
      entry = nodesOf(document).find(n => {
        const t = (n.innerText || n.value || '').replace(/\\s/g, '');
        return t === label && visible(n);
      });
      if (entry) break;
    }
    if (entry) {
      const info = { tag:entry.tagName, href:entry.getAttribute && entry.getAttribute('href') };
      // 入口常是 <a href="javascript:void(0)"> 靠JS事件；必须点真正的a，不是外层div
      const real = (entry.tagName === 'A') ? entry : (entry.querySelector && entry.querySelector('a')) || document.querySelector('#btnRight') || document.querySelector('a');
      const fire = el => {
        if (!el) return false;
        try { el.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,cancelable:true,view:window})); } catch (e) {}
        try { el.dispatchEvent(new MouseEvent('mouseup',{bubbles:true,cancelable:true,view:window})); } catch (e) {}
        try { el.click(); } catch (e) {}
        return true;
      };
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
  const account = inputs.find(x => x !== pass && /user|account|name|tel|login/i.test((x.name||'') + ' ' + (x.id||'') + ' ' + (x.placeholder||'')))
    || inputs.find(x => x !== pass && (x.type === 'text' || x.type === 'tel'));
  if (account) { setter.call(account, ACCOUNT); account.dispatchEvent(new Event('input',{bubbles:true})); account.dispatchEvent(new Event('change',{bubbles:true})); }
  setter.call(pass, PASSWORD); pass.dispatchEvent(new Event('input',{bubbles:true})); pass.dispatchEvent(new Event('change',{bubbles:true}));

  const btn = (d.querySelector && d.querySelector('#btnSubmit'))
    || (document.getElementById && document.getElementById('btnSubmit'))
    || findByText(d, ['登录','立即登录','登 录','确定'])
    || findByText(document, ['登录','立即登录','登 录','确定']);
  let submitted = false;
  if (btn) { btn.click(); submitted = true; }
  else {
    const form = pass.form || d.querySelector('form');
    if (form && form.requestSubmit) { try { form.requestSubmit(); submitted = true; } catch (e) {} }
  }
  return { ok:true, phase:'filled', filledAccount:!!account, submitted, diag };
})()`;

// 执行一步自动登录。返回 {ok, phase}；phase='navigating'/'entry-clicked'=还需再调一次填账号密码
async function autofillStep(cdp, account, password) {
  const code = CODE.replace('__ACCOUNT__', JSON.stringify(account)).replace('__PASSWORD__', JSON.stringify(password));
  return await cdp.eval(code, 10000);
}

module.exports = { autofillStep };
