/**
 * 环节1+2：记录网站信息 + 自动登录 + 读取任务列表
 * 老师 2026-12-10 定：**软件用它自带的浏览器窗口自动登录**（用记录的账号密码），
 *   老师可以随时打开这个窗口看。自动登录只发生在软件自己的窗口里，不碰老师外部浏览器。
 */
const { CDP } = require('./cdp');
const { autofillStep } = require('./autologin');

class Site {
  constructor(port) { this.cdp = new CDP(port); }
  async connect() { return await this.cdp.connect(); }

  // 环节1：在软件自带窗口里自动登录（用记录账号密码），登录到任务列表页
  async loginToTaskList(cfg) {
    const c = this.cdp;
    // 确保在网站（用配置地址或默认）
    let url = await c.eval('location.href') || '';
    if (!url.includes('sipd.cn')) { await c.navigate((cfg && cfg.siteUrl) || 'https://www.sipd.cn/'); url = await c.eval('location.href') || ''; }
    await c.sleep(1200);
    // 判断是否已登录：登录失效/登录页/首页(有"网上阅卷"按钮) → 需要走自动登录
    const body = await c.eval('(document.body.innerText||"").slice(0,300)') || '';
    const hasPwd = await c.eval(`!!document.querySelector('input[type=password]')`);
    const hasOnlineBtn = await c.eval(`Array.from(document.querySelectorAll('button,a,div,span')).some(n=>n.offsetParent!==null&&/网上阅卷/.test(n.innerText||''))`);
    const needLogin = /登录失效|请重新登录|未登录/.test(body) || /\/login/i.test(url) || hasPwd || hasOnlineBtn;
    if (needLogin) {
      if (!cfg || !cfg.account || !cfg.password) return { ok: false, needLogin: true, error: '需要登录但没有记录账号密码，请在界面填账号密码' };
      // 照搬旧软件验证过的分阶段自动登录：连续调用，直到 filled(已提交) 或已在任务列表
      let last = null;
      for (let i = 0; i < 6; i++) {
        try { last = await autofillStep(c, cfg.account, cfg.password); } catch (e) { return { ok: false, error: '自动登录脚本异常:' + String(e.message || e).slice(0, 80) }; }
        if (!last || !last.ok) return { ok: false, error: '自动登录失败:' + JSON.stringify(last && (last.phase || last.buttons || last.diag) || last).slice(0, 150) };
        if (last.phase === 'filled') break;            // 已填并提交
        if (last.phase === 'navigating' || last.phase === 'entry-clicked') {
          await c.sleep(2500);                       // 等导航/登录框出现，下次调用就是阶段2
          continue;
        }
      }
      await c.sleep(3000);  // 等登录跳转完成
    }
    // 导航到任务列表页
    if (!(await c.eval('location.pathname') || '').includes('/mark/')) {
      await c.eval('location.href="https://www.sipd.cn/mark/"', 3000).catch(() => {});
      await c.sleep(3500);
    }
    const after = await c.eval('location.pathname');
    // 登录后二次确认没掉回登录页
    const body2 = await c.eval('(document.body.innerText||"").slice(0,200)') || '';
    if (/登录失效|请重新登录|未登录/.test(body2)) return { ok: false, needLogin: true, error: '自动登录未成功，请检查账号密码' };
    return { ok: true, path: after, note: needLogin ? '已用记录账号密码自动登录软件窗口' : '软件窗口已处于登录态' };
  }

  // 在软件自带窗口里自动登录（老师截图：两步——首页点"网上阅卷"→弹登录框→填账号密码→登录）
  async _fillLogin(cfg) {
    const c = this.cdp;
    // 第一步：若当前没有密码框（首页），先点"网上阅卷"按钮弹出登录框
    let hasPwd = await c.eval(`!!document.querySelector('input[type=password]')`);
    if (!hasPwd) {
      const clicked = await c.eval(`(() => {
        const els = Array.from(document.querySelectorAll('button,a,div,span,input[type=button]'));
        const btn = els.find(n => n.offsetParent !== null && /网上阅卷/.test(n.innerText || n.value || '') && (n.innerText || n.value || '').trim().length <= 10);
        if (!btn) return { ok:false, err:'首页找不到「网上阅卷」按钮' };
        btn.click(); return { ok:true };
      })()`);
      if (!clicked || !clicked.ok) return { ok: false, error: clicked && clicked.err || '点网上阅卷失败' };
      // 等登录框弹出（最多5秒）
      for (let i = 0; i < 10; i++) {
        await c.sleep(500);
        hasPwd = await c.eval(`!!document.querySelector('input[type=password]')`);
        if (hasPwd) break;
      }
      if (!hasPwd) return { ok: false, error: '点了「网上阅卷」但登录框没弹出' };
    }
    // 第二步：填账号密码 + 点登录
    const filled = await c.eval(`(() => {
      const inputs = Array.from(document.querySelectorAll('input'));
      const user = inputs.find(i => i.type === 'text' && /账号|用户|user|account|tel|phone/i.test((i.id||'')+(i.name||'')+(i.placeholder||'')))
        || inputs.find(i => i.type === 'text');
      const pwd = inputs.find(i => i.type === 'password');
      const btn = Array.from(document.querySelectorAll('button,input[type=submit],a')).find(b => b.offsetParent !== null && /^登\\s*录$/.test((b.innerText || b.value || '').trim()));
      if (!user || !pwd || !btn) return { ok:false, err:'登录框找不到账号/密码/登录按钮' };
      const setVal = (el,v) => { el.value=v; el.dispatchEvent(new Event('input',{bubbles:true})); el.dispatchEvent(new Event('change',{bubbles:true})); };
      setVal(user, ${JSON.stringify(cfg.account)});
      setVal(pwd, ${JSON.stringify(cfg.password)});
      btn.click(); return { ok:true, userPlaceholder:user.placeholder||'' };
    })()`);
    if (!filled || !filled.ok) return { ok: false, error: filled && filled.err || '自动填登录表失败' };
    // 等登录跳转（最多6秒）
    for (let i = 0; i < 12; i++) {
      await c.sleep(500);
      const p = await c.eval('location.pathname') || '';
      const stillPwd = await c.eval(`!!document.querySelector('input[type=password]')`);
      if (p.includes('/mark') && !stillPwd) break;
    }
    return { ok: true, note: '已点网上阅卷→填账号密码→登录' };
  }

  // 环节2：读任务列表——题号 + 分发阅卷量（老师截图的那一列，带"分发结束"）+ 计划量
  // 按表头文字定位"分发阅卷量"列，不靠位置猜（列会增减/隐藏）
  async readTaskList() {
    const c = this.cdp;
    if (!(await c.eval('location.pathname') || '').includes('/mark/')) {
      await c.eval('location.href="https://www.sipd.cn/mark/"', 3000).catch(() => {});
      await c.sleep(3500);
    }
    return await c.eval(`(() => {
      const norm = s => String(s||'').replace(/\\s+/g,'');
      const rows = Array.from(document.querySelectorAll('tr')).filter(tr => /开始阅卷/.test(tr.innerText||''));
      const tasks = rows.map(tr => {
        const tds = Array.from(tr.querySelectorAll('td'));
        const cells = tds.map(td => norm(td.innerText));
        // 题号：按格式"数字（数字…"找（如 25（1-2）、24（3-4）），学科列合并会让固定下标漂移
        const title = cells.find(x => /^\\d+[（(]\\d/.test(x)) || cells[1] || '';
        // 分发阅卷量：内容为"数字（分发结束）"的单元格（老师第一张截图：894/894/63）
        // 已阅量：它的下一个单元格（老师第二张截图：501/0/63）——不要计划量！
        let distributed = 0, siteRead = 0;
        for (let i = 0; i < cells.length; i++) {
          const x = cells[i];
          const m = x.match(/^(\\d+)[（(]分发结束[）)]/);
          if (m) {
            distributed = Number(m[1]);
            const next = cells[i + 1] || '';
            const nm = next.match(/^(\\d+)$/);
            siteRead = nm ? Number(nm[1]) : 0;
            break;
          }
        }
        return { title, distributed, siteRead, cells };
      });
      return { ok:true, path:location.pathname, taskCount: tasks.length, tasks };
    })()`);
  }

  // 当前任务进度（答题卡页顶部）：已阅/计划量/均分/密号
  async readProgress() {
    return await this.cdp.eval(`(() => {
      const t = document.body.innerText||'';
      const read = t.match(/已阅\\s*[:：]?\\s*(\\d+)/);
      const plan = t.match(/计划量\\s*[:：]?\\s*(\\d+)/);
      const avg = t.match(/平均分\\s*[:：]?\\s*([\\d.]+)/);
      const secret = (t.match(/密号[：:]\\s*([A-Za-z0-9]+)/)||[])[1] || '';
      return { ok:true, readCount: read?Number(read[1]):0, plan: plan?Number(plan[1]):0, avgScore: avg?Number(avg[1]):0, secret };
    })()`);
  }
}

module.exports = { Site };
