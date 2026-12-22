/**
 * 03-模块拆分公用回评页面链路。
 *
 * 回评核对（读表/读分）与回评录入（点行/填分/提交）原先在两个脚本里各写一份，
 * 且都依赖 row_<密号>、#reviewTab、input.ipt_score、#submitMark 这些硬编码选择器。
 * 这里统一为页面操作函数；任何选择器/等待调整只改这一处。
 *
 * 使用方式：
 *   const cdp = await connectSite({ port });
 *   await ensureReviewTable(cdp);
 *   await clickReviewRow(cdp, secret);
 *   ...
 * cdp 只需提供 ev(expression)（见 cdp.mjs）。
 */

export async function ensureReviewTable(cdp) {
  const ev = cdp.ev;
  const rowsBefore = await ev(`document.querySelectorAll('#reviewTab tbody tr').length`);
  if (rowsBefore > 0) return rowsBefore;
  // 点顶部「回 评」入口（真实站点文字可能带空格）
  await ev(`(() => {
    const all = Array.from(document.querySelectorAll('a,button,span,div,li'));
    const btn = all.find(n => n.offsetParent !== null && /回\\s*评/.test(n.innerText || '') && (n.innerText || '').trim().length <= 12);
    if (btn) btn.click();
  })()`);
  await new Promise((r) => setTimeout(r, 2000));
  // DataTable 一次全展开
  await ev(`(() => {
    try {
      if (window.jQuery && jQuery('#reviewTab').DataTable) {
        const dt = jQuery('#reviewTab').DataTable();
        dt.page.len(-1).draw(false);
      }
    } catch (e) {}
  })()`);
  await new Promise((r) => setTimeout(r, 1200));
  return await ev(`document.querySelectorAll('#reviewTab tbody tr').length`);
}

export async function clickReviewRow(cdp, secret) {
  return await cdp.ev(`(() => {
    const sec = ${JSON.stringify(String(secret))};
    const tr = document.getElementById('row_' + sec)
      || Array.from(document.querySelectorAll('#reviewTab tbody tr'))
           .find(x => (x.getAttribute('data-no') || '').trim() === sec);
    if (!tr) return { ok: false };
    tr.scrollIntoView({ block: 'center' });
    tr.click();
    return { ok: true };
  })()`);
}

export async function readDisplayedSecret(cdp) {
  return await cdp.ev(`(() => {
    const m = (document.body.innerText || '').match(/密号[：:]\\s*([A-Za-z0-9]+)/);
    return m ? m[1] : null;
  })()`);
}

export async function readRowScore(cdp, secret) {
  return await cdp.ev(`(() => {
    const sec = ${JSON.stringify(String(secret))};
    const tr = document.getElementById('row_' + sec)
      || Array.from(document.querySelectorAll('#reviewTab tbody tr'))
           .find(x => (x.getAttribute('data-no') || '').trim() === sec);
    if (!tr || !tr.cells || tr.cells.length < 2) return null;
    return ((tr.cells[1].innerText || tr.cells[1].textContent || '') + '').trim();
  })()`);
}

/** 0 分确认/勾选项：取消勾选，避免提交时弹确认框（真站实测） */
export async function clearZeroConfirm(cdp) {
  return await cdp.ev(`(() => {
    const cb = document.getElementById('lbl0OK') || document.querySelector('input.zeroCheck');
    if (cb && cb.checked) cb.click();
    return 1;
  })()`);
}

/** 填分并点击提交；返回 {ok,err?}。调用方负责等待并回读校验。 */
export async function fillScoreAndSubmit(cdp, score) {
  return await cdp.ev(`(() => {
    const inp = document.querySelector('input.ipt_score');
    if (!inp) return { ok: false, err: '未找到分数输入框' };
    inp.value = ${JSON.stringify(String(score))};
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    inp.dispatchEvent(new Event('change', { bubbles: true }));
    const b = document.getElementById('submitMark');
    if (!b) return { ok: false, err: '无提交按钮' };
    b.click();
    return { ok: true };
  })()`);
}
