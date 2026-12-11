/**
 * CDP 客户端（所有环节的网站操作都通过它）
 * 连接老师用 --remote-debugging-port=9222 开的浏览器（登录态在老师浏览器里）。
 */
class CDP {
  constructor(port = 9222) {
    this.port = port;
    this.ws = null;
    this.id = 0;
    this.pending = new Map();
  }

  async connect() {
    const list = await fetch(`http://127.0.0.1:${this.port}/json/list`).then(r => r.json());
    // 优先真站页面，其次任意页面
    const target = list.find(t => t.url && t.url.includes('sipd.cn')) || list.find(t => t.type === 'page' && t.url && !t.url.startsWith('devtools'));
    if (!target) throw new Error(`端口${this.port}没有可用页面，确认浏览器已用 --remote-debugging-port=${this.port} 打开`);
    this.ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => { this.ws.onopen = res; this.ws.onerror = rej; setTimeout(() => rej(new Error('CDP连接超时')), 4000); });
    this.ws.onmessage = e => {
      const m = JSON.parse(e.data);
      if (m.id && this.pending.has(m.id)) { this.pending.get(m.id)(m); this.pending.delete(m.id); }
    };
    this.target = target;
    return { ok: true, url: target.url };
  }

  send(method, params = {}, timeout = 8000) {
    return new Promise(res => {
      const i = ++this.id;
      this.pending.set(i, res);
      this.ws.send(JSON.stringify({ id: i, method, params }));
      setTimeout(() => { if (this.pending.has(i)) { this.pending.delete(i); res({ timeout: true }); } }, timeout);
    });
  }

  async eval(expr, timeout = 8000) {
    const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, timeout);
    if (r.timeout) throw new Error('eval超时');
    if (r.result && r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.text || '页面脚本异常');
    return r.result?.result?.value;
  }

  async navigate(url) {
    await this.eval(`location.href=${JSON.stringify(url)}`);
    await this.sleep(3000);
  }

  async sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

  close() { if (this.ws) { try { this.ws.close(); } catch (e) {} } }
}

module.exports = { CDP };
