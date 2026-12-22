/**
 * 03-模块拆分公用 CDP 连接层。
 *
 * 原来每个浏览器脚本都各写一遍 /json/list → WebSocket → Runtime.evaluate，
 * 这里统一一次；只做 CDP 传输，不含任何阅卷业务。
 *
 * 用法：
 *   const cdp = await connectSite({ port, match: 'sipd.cn' });
 *   const v = await cdp.ev('document.title');
 *   ...
 *   cdp.close();
 */
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function connectSite({
  port = process.env.CDP_PORT || '9222',
  match = 'sipd.cn',
  fallbackAnyPage = false,
  connectTimeoutMs = 3000,
  evalTimeoutMs = 6000
} = {}) {
  const list = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());
  const matches = (t) => t && t.url && (match instanceof RegExp ? match.test(t.url) : t.url.includes(match));
  const site = (Array.isArray(list) ? list.find(matches) : null)
    || (fallbackAnyPage ? (Array.isArray(list) ? list.find((t) => t.type === 'page') : null) : null);
  if (!site) {
    const pages = (Array.isArray(list) ? list : [])
      .map((t) => t && t.url).filter(Boolean).slice(0, 5);
    throw new Error(
      `未找到 sipd.cn 页面（端口${port}），确认浏览器已登录真站`
      + (pages.length ? `；当前页面：${pages.join(', ')}` : '')
    );
  }

  const ws = new WebSocket(site.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try { ws.close(); } catch (e) {}
      reject(new Error('ws连接超时'));
    }, connectTimeoutMs);
    ws.onopen = () => { clearTimeout(timer); resolve(); };
    ws.onerror = () => { clearTimeout(timer); reject(new Error('ws连接失败')); };
  });

  let id = 0;
  const pending = new Map();
  ws.onmessage = (e) => {
    let m;
    try { m = JSON.parse(e.data); } catch (err) { return; }
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    }
  };
  const send = (method, params = {}) => new Promise((resolve) => {
    const i = ++id;
    pending.set(i, resolve);
    ws.send(JSON.stringify({ id: i, method, params }));
    setTimeout(() => {
      if (pending.has(i)) {
        pending.delete(i);
        resolve({ timeout: true });
      }
    }, evalTimeoutMs);
  });
  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.timeout) throw new Error('eval超时');
    if (r.result && r.result.exceptionDetails) {
      throw new Error(r.result.exceptionDetails.text || 'eval异常');
    }
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  const close = () => { try { ws.close(); } catch (e) {} };
  return { ws, send, ev, close };
}
