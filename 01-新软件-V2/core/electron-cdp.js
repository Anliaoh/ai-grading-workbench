/**
 * Electron 内置窗口的 CDP 适配器
 * 把 webContents.debugger 包装成和外部 CDP 一样的接口（eval/send/navigate/sleep），
 * 让 core 的 site/feed/engine 不用改就能操作软件自带的浏览器窗口。
 */
class ElectronCDP {
  constructor(webContents) {
    this.wc = webContents;
    this.attached = false;
  }

  async connect() {
    if (!this.wc || this.wc.isDestroyed()) throw new Error('浏览器窗口已关闭');
    try {
      if (!this.wc.debugger.isAttached()) { this.wc.debugger.attach('1.3'); this.attached = true; }
    } catch (e) {
      // 已attach（比如DevTools开着）也算可用
      if (!/already attached/i.test(String(e.message || e))) throw e;
    }
    // 等页面有 document
    for (let i = 0; i < 20; i++) {
      try { const r = await this.eval('location.href'); if (r) return { ok: true, url: r }; } catch (e) {}
      await this.sleep(500);
    }
    return { ok: true, url: this.wc.getURL() };
  }

  async send(method, params = {}, timeout = 8000) {
    if (!this.wc || this.wc.isDestroyed()) return { error: '窗口已关闭' };
    try {
      const r = await Promise.race([
        this.wc.debugger.sendCommand(method, params),
        new Promise((_, rej) => setTimeout(() => rej(new Error('CDP超时')), timeout))
      ]);
      // debugger.sendCommand 直接返回 result，包装成和外部CDP一致
      return { result: r };
    } catch (e) { return { error: String(e.message || e) }; }
  }

  async eval(expr, timeout = 8000) {
    const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, timeout);
    if (r.error) throw new Error(r.error);
    const rr = r.result || {};
    if (rr.exceptionDetails) throw new Error(rr.exceptionDetails.text || '页面脚本异常');
    return rr.result && rr.result.value;
  }

  async navigate(url) {
    await this.wc.loadURL(url);
    await this.sleep(3000);
  }

  async sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

  close() {
    try { if (this.attached && this.wc && !this.wc.isDestroyed() && this.wc.debugger.isAttached()) this.wc.debugger.detach(); } catch (e) {}
  }
}

module.exports = { ElectronCDP };
