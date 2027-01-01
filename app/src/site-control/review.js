/*
 * 共用回评页操作模块（回评表核对 / 回评填分回读 共用）。
 *
 * 这里只放“发送到网站页面里执行”的回评页动作，不碰业务判断。
 * 页面动作全部写在 pageReviewOperation 这一只函数里；生成脚本时用
 * Function.prototype.toString 把它的源码送进网站页面，所以它必须：
 *   1. 自包含：不能引用本文件闭包里的任何变量；
 *   2. 只用网站页面里的 DOM / window / jQuery / Mark。
 *
 * 浏览器端（src/app.js 里 siteEvalSafe）和 Electron 主进程（main.js 下
 * fillCode）都 require/读取本文件，两端共用同一份选择器与回评链路。
 * 修改回评相关选择器或流程时，只改这一个文件即可。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SiteControlReview = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // 这个函数的源码会被整体送进网站页面执行，必须自包含；不要引用函数外变量。
  function pageReviewOperation(op, arg) {
    const dtOf = () => {
      try {
        const jq = window.jQuery;
        if (jq && jq('#reviewTab').DataTable) return jq('#reviewTab').DataTable();
      } catch (e) {}
      return null;
    };
    const expandAll = () => {
      try {
        const dt = dtOf();
        if (dt && dt.page && dt.page.len) dt.page.len(-1).draw(false);
      } catch (e) {}
    };
    const scoreOfRow = (tr) => {
      if (!tr || !tr.cells || tr.cells.length < 2) return { ok: false, found: false };
      const raw = String((tr.cells[1].innerText || tr.cells[1].textContent || '')).trim();
      const n = Number(raw);
      return { ok: true, found: true, raw, score: Number.isFinite(n) ? n : null };
    };

    // 供 locateReviewRow 之前展开表格，返回有效行数
    if (op === 'prepareReviewTable') {
      expandAll();
      return {
        ok: true,
        count: Array.from(document.querySelectorAll('#reviewTab tbody tr'))
          .filter(tr => tr.querySelector('td')).length
      };
    }

    // 回评表整表核对：一次取全部行（含 DataTables 翻页累积、去重、行结构诊断）
    if (op === 'readAllRows') {
      const gather = () => {
        const rows = Array.from(document.querySelectorAll('#reviewTab tbody tr'));
        const out = [];
        for (const tr of rows) {
          const tds = tr.querySelectorAll('td');
          if (tds.length < 2) continue;
          let no = (tr.getAttribute('data-no') || '').trim();
          if (!no) { const m = String(tr.id || '').match(/^row_(.+)$/); if (m) no = m[1].trim(); }
          const score = Number((tds[1].textContent || '').trim());
          out.push({ no, score: Number.isFinite(score) ? score : null });
        }
        return out;
      };
      let rowSample = null;
      const row0 = document.querySelector('#reviewTab tbody tr');
      if (row0) rowSample = {
        html: row0.outerHTML.slice(0, 700), id: row0.id,
        dataAttrs: Array.from(row0.attributes).filter(a => a.name.indexOf('data') === 0)
          .map(a => a.name + '=' + a.value).join(';'),
        tdCount: row0.querySelectorAll('td').length,
        tds: Array.from(row0.querySelectorAll('td')).slice(0, 5)
          .map(td => (td.textContent || '').trim().slice(0, 30))
      };
      const dt = dtOf();
      if (!dt) return { ok: true, rows: gather(), rowSample };
      expandAll();
      const first = gather();
      let total = 0;
      try { total = Number(dt.page.info().recordsDisplay) || 0; } catch (e) {}
      if (total === 0 && first.length === 0) {
        return { ok: false, rows: [], error: '回评表数据还没加载出来', pending: true, rowSample };
      }
      const map = new Map();
      first.forEach(x => { if (x.no) map.set(x.no, x); });
      try {
        const pages = Math.max(1, Number(dt.page.info().pages) || 1);
        for (let i = 0; i < pages; i++) {
          dt.page(i).draw(false);
          gather().forEach(x => { if (x.no) map.set(x.no, x); });
        }
      } catch (e) {}
      return { ok: true, rows: Array.from(map.values()), by: 'paged', rowSample };
    }

    // 回评提交后的单行回读
    if (op === 'readRowScore') {
      const id = String(arg || '');
      let tr = document.getElementById(id);
      if (!tr) {
        expandAll();
        tr = document.getElementById(id);
      }
      return scoreOfRow(tr);
    }

    // 一次只读往返：回读当前行分数，顺手记下下一份目标行是否已在 DOM。
    // 只查已经展开的行，绝不在这里翻页/重绘；下一份实际点选仍要等当前行确认到账后。
    if (op === 'readRowAndNeighbors') {
      const a = arg || {};
      const id = String(a.rowId || '');
      let tr = document.getElementById(id);
      if (!tr) {
        expandAll();
        tr = document.getElementById(id);
      }
      const current = tr ? scoreOfRow(tr) : { ok: false, found: false };
      const nextRows = {};
      for (const raw of (Array.isArray(a.nextSecrets) ? a.nextSecrets : [])) {
        const secret = String(raw || '').trim();
        if (!secret) continue;
        const rowId = 'row_' + secret;
        const nr = document.getElementById(rowId);
        if (!nr || !nr.cells || nr.cells.length < 2) continue;
        nextRows[secret] = { ok: true, rowId,
          cells: Array.from(nr.cells).map(c => (c.innerText || c.textContent || '').trim()) };
      }
      return Object.assign({ nextRows }, current);
    }

    // 当前行已确认到账后，直接重新取 DOM 并点开只读缓存定位到的下一行。
    // 找不到就返回失败，由调用方回退完整定位；绝不按位置猜行。
    if (op === 'activateReviewRow') {
      const id = String(arg || '');
      const tr = /^row_.+/.test(id) ? document.getElementById(id) : null;
      if (!tr || !tr.cells || tr.cells.length < 2) return { ok: false, error: '预定位行已不在当前回评表' };
      try { tr.scrollIntoView({ block: 'center' }); } catch (e) {}
      try {
        for (const t of ['mousedown', 'mouseup', 'click']) {
          tr.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window }));
        }
      } catch (e) {}
      return { ok: true, by: 'read-ahead', rowId: tr.id,
        cells: Array.from(tr.cells).map(c => (c.innerText || c.textContent || '').trim()) };
    }

    // 在回评表点开某一行（第二批评审表单补抓图片时用）
    if (op === 'clickRow') {
      const secret = String(arg || '');
      const tr = document.getElementById('row_' + secret)
        || Array.from(document.querySelectorAll('#reviewTab tbody tr'))
          .find(x => (x.getAttribute('data-no') || '').trim() === secret);
      if (!tr) return { ok: false };
      tr.click();
      return { ok: true };
    }

    // 回评分数输入（原生 setter + input/change/blur，兼容 Vue/jQuery）
    if (op === 'fillScore') {
      const s = String(arg == null ? '' : arg);
      const el = document.querySelector('.panel-item-input input.ipt_score')
        || document.querySelector('input.ipt_score')
        || document.querySelector('input[name="score"]');
      if (!el) return { ok: false, error: '未找到分数输入框' };
      const proto = Object.getPrototypeOf(el);
      const desc = Object.getOwnPropertyDescriptor(proto, 'value')
        || Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
      desc.set.call(el, s);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.blur();
      return { ok: true, value: el.value };
    }

    // 收起回评面板
    if (op === 'closeReview') {
      if (typeof Mark !== 'undefined' && Mark.closeReview) Mark.closeReview();
      return { ok: true };
    }

    return { ok: false, error: '未知回评脚本操作：' + op };
  }

  function callPage(op, arg) {
    const hasArg = arguments.length > 1;
    return '(' + pageReviewOperation.toString() + ')(' + JSON.stringify(op)
      + (hasArg ? ', ' + JSON.stringify(arg) : '') + ')';
  }

  return {
    version: 1,
    scripts: {
      prepareReviewTable: () => callPage('prepareReviewTable'),
      readAllRows: () => callPage('readAllRows'),
      readRowScore: (rowId) => callPage('readRowScore', String(rowId == null ? '' : rowId)),
      readRowAndNeighbors: (rowId, nextSecrets) => callPage('readRowAndNeighbors', {
        rowId: String(rowId == null ? '' : rowId),
        nextSecrets: Array.isArray(nextSecrets) ? nextSecrets.map(x => String(x || '')) : []
      }),
      activateReviewRow: (rowId) => callPage('activateReviewRow', String(rowId == null ? '' : rowId)),
      clickRow: (secret) => callPage('clickRow', String(secret == null ? '' : secret)),
      fillScore: (score) => callPage('fillScore', String(score == null ? '' : score)),
      closeReview: () => callPage('closeReview')
    }
  };
});
