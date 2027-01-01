/*
 * 上进 www.sipd.cn 站点适配器。
 *
 * 选择器来自仓库旧模板（app/main.js 与 tools/_shared），
 * 不把智学网的 Vue/AfterCorrect/初评已阅量逻辑混进来。pageOp 必须自包含，
 * 因为主进程会 Function#toString 后原样送进受控的阅卷窗口执行。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SiteAdaptersSipd = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  async function pageOp(op, arg) {
    const clean = s => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const q = s => document.querySelector(s);
    const qa = s => Array.from(document.querySelectorAll(s));
    const vis = el => {
      if (!el) return false;
      const st = getComputedStyle(el);
      return st.display !== 'none' && st.visibility !== 'hidden' && el.getClientRects().length > 0;
    };
    const txt = el => clean(el && (el.innerText || el.value || el.textContent));
    const d = arg && typeof arg === 'object' ? arg : {};
    const allText = () => {
      const body = document.body ? (document.body.innerText || '') : '';
      return (qa('*').map(el => el.innerText || el.textContent || '').join(' ').replace(/\s+/g, ' ') + ' ' + body).trim();
    };
    const path = () => String(location.pathname || '');
    const questionTitle = () => {
      const head = q('#answerPanel .panel-heading span');
      return head ? clean(head.textContent).replace(/[×xX]$/, '').replace(/试题答案|参考答案/g, '').trim() : '';
    };
    const questionDigits = s => {
      const m = String(s || '').match(/^\s*(\d+)/);
      return m ? m[1] : '';
    };
    const paper = () => {
      const box = q('#imageFullScreen') || q('img[data-stu]');
      const img = box && box.tagName === 'IMG' ? box : (box && box.querySelector('img'));
      const src = img ? String(img.currentSrc || img.src || '') : '';
      const stu = String((box && box.getAttribute('data-stu')) || (img && img.getAttribute('data-stu')) || '').trim();
      const strong = !!(stu || (box && box.id === 'imageFullScreen') || (img && img.id === 'imageFullScreen'));
      const loaded = !!(img && strong && /markpic|\/scan\//i.test(src) && img.naturalWidth >= 500 && img.naturalHeight >= 150);
      const t = allText();
      const sm = t.match(/密号\s*[:：]?\s*([0-9A-Za-z_-]+)/);
      const secret = sm ? sm[1] : '';
      // 阅卷页正文含快捷按钮「满分 0 分」，不能把第一个「满分」后的 0 当成题目满分。
      // 给分输入对应的上限是 font.text-error 里的数字（真实页为 <= 6），题面分值其次兜底。
      let fullScore = null;
      const maxEl = q('font.text-error span') || q('font.text-error');
      const mm = maxEl && clean(maxEl.textContent).match(/(\d+(?:\.\d+)?)/);
      if (mm && Number(mm[1]) > 0) fullScore = Number(mm[1]);
      if (fullScore == null) {
        for (const hit of t.matchAll(/满分\s*[:：]?\s*(\d+(?:\.\d+)?)/g)) {
          if (Number(hit[1]) > 0) { fullScore = Number(hit[1]); break; }
        }
      }
      const h = questionTitle();
      return { box, img, src: img ? String(img.src || src) : '', stu, loaded, secret,
        fullScore, title: h ? (/^\d+/.test(h) ? '第' + h : h) : '',
        questionNo: questionDigits(h) || questionDigits(t.match(/第\s*(\d+)\s*题/)?.[1] || ''),
        pageTitle: document.title || '', pathname: path(), url: String(location.href || '') };
    };
    const identity = p => p.secret || p.stu || p.src || '';
    const editor = () => !!(q('.panel-item-input .ipt_score') || q('#submitMark'));
    const isView = () => path().toLowerCase().indexOf('/view/') >= 0;
    // 真实入口既可能是 /mark/v6/view/...，也可能是无尾斜杠的 /mark 任务列表。
    const isMark = () => /^\/mark(?:\/|$)/i.test(path());
    const errorText = t => {
      const m = t.match(/数据类型\s*tinyint\s*的算术溢出错误[\s\S]{0,40}?值\s*=\s*(\d+)/i) || t.match(/算术溢出错误[\s\S]{0,30}?值\s*=\s*(\d+)/i);
      return m ? 'tinyint算术溢出(值=' + m[1] + ')' : '';
    };
    const state = () => {
      const p = paper();
      const t = allText();
      const login = /login|signin|passport|sso/i.test(location.href || '') || !!q('input[type=password]');
      const hasPaper = p.loaded;
      const hasEditor = editor() && isView();
      const taskList = !hasPaper && !hasEditor && !login && !isView() && isMark() && /计划阅卷量|开始阅卷|分发阅卷量/.test(t);
      const allDone = !hasPaper && /批改完成|阅卷完成|已批改完|没有需要批改|暂无需要批改/.test(t);
      return { p, t, login, hasPaper, hasEditor, taskList, allDone };
    };
    const readCounts = t => {
      const onList = !isView() && isMark();
      let total = 0, read = 0;
      let planned = 0;
      const row = onList ? t.match(/(\d+)\s+(\d+)\s*[（(]分发(?:中|结束)[）)]\s*(\d+)/) : null;
      if (row) { planned = Number(row[1]); total = Number(row[2]); read = Number(row[3]); }
      // 阅卷页只显示“计划量: 990”，不显示分发量。计划量只是额度上界，绝不能冒充
      // 任务份数：totalPapers 只在任务列表读到“分发阅卷量”时返回，阅卷页保持 0。
      if (!planned) {
        const pm = t.match(/计划量\s*[:：]?\s*(\d+)/);
        if (pm) planned = Number(pm[1]);
      }
      if (!total) {
        const m = t.match(/分发阅卷量\s*[:：]?\s*(\d+)/);
        if (m) total = Number(m[1]);
      }
      if (!row) {
        // 真实上进阅卷页显示为「已阅 : 0」，冒号前可能有空白；别的页面写作「已阅量：N」。
        const m = t.match(/已阅\s*量?\s*[:：]\s*(\d+)/);
        if (m) read = Number(m[1]);
      }
      return { totalPapers: total, planned, readCount: read };
    };
    const readInfo = () => {
      const t = allText();
      const c = readCounts(t);
      const am = t.match(/平均分\s*[:：]?\s*([0-9]+(?:\.[0-9]+)?)/) || t.match(/均分\s*[:：]?\s*([0-9]+(?:\.[0-9]+)?)/);
      let subjectText = '';
      const sm = t.match(/已阅量\s*([\u4e00-\u9fa5]{2,8})\s*\d+\s*[（(][0-9.\-—~]{1,10}[）)]/);
      if (sm) subjectText = sm[1];
      if (!subjectText) { const m = t.match(/学科\s*[:：]\s*([\u4e00-\u9fa5]{2,8})/); if (m) subjectText = m[1]; }
      const tm = t.match(/欢迎您[，,]\s*([\u4e00-\u9fa5]{2,8})\s*老师/);
      return { t, totalPapers: c.totalPapers, planned: c.planned, readCount: c.readCount, avgScore: am ? Number(am[1]) : 0, subjectText, teacherText: tm ? tm[1] : '' };
    };
    const items = () => {
      const out = [];
      const seen = new Set();
      const push = (title, fullScore, no) => {
        const t = clean(title), n = clean(no);
        if (!t && !n) return;
        if (n ? seen.has(n) : out.some(x => x.title === t)) return;
        if (n) seen.add(n);
        out.push({ no: n, title: t.slice(0, 300), fullScore: fullScore == null ? null : Number(fullScore) });
      };
      const head = q('#answerPanel .panel-heading span');
      const label = head ? clean(head.textContent).replace(/×/g, '').replace(/试题答案|参考答案/g, '').trim() : '';
      const panels = qa('.panel-item-input');
      panels.forEach((panel, i) => {
        const input = panel.querySelector('.ipt_score');
        if (!input || input.offsetParent === null) return;
        const key = clean(panel.getAttribute('data-key'));
        const span = panel.querySelector('span');
        const spanText = span ? clean(span.textContent) : '';
        const maxEl = panel.querySelector('font.text-error span') || q('font.text-error span');
        const fm = maxEl && maxEl.textContent.match(/(\d+(?:\.\d+)?)/);
        const no = spanText || (panels.length === 1 ? (label || key || '总分') : (key || '第' + (i + 1) + '题'));
        push('', fm ? fm[1] : null, no);
      });
      if (!out.length) {
        const tm = allText().match(/已阅量\s*[\u4e00-\u9fa5]{2,8}\s*(\d+\s*[（(][^）)]+[）)])\s+(\d+(?:\.\d+)?)/);
        if (tm) push('', tm[2], tm[1]);
      }
      return out;
    };
    const dispatchClick = el => {
      for (const type of ['mousedown', 'mouseup', 'click']) {
        try { el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window })); } catch (e) {}
      }
    };
    const waitFor = async (fn, ms) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) { try { if (fn()) return true; } catch (e) {} await sleep(100); }
      return false;
    };
    const input = () => q('.panel-item-input .ipt_score') || q('input.ipt_score');
    const setValue = (el, v) => {
      try { el.focus(); } catch (e) {}
      try {
        const own = el.ownerDocument && el.ownerDocument.defaultView || window;
        const setter = Object.getOwnPropertyDescriptor(own.HTMLInputElement.prototype, 'value').set;
        setter.call(el, String(v));
      } catch (e) { el.value = String(v); }
      const own = el.ownerDocument && el.ownerDocument.defaultView || window;
      for (const ev of ['input', 'change', 'blur']) { try { el.dispatchEvent(new own.Event(ev, { bubbles: true })); } catch (e) {} }
    };
    // 真站的 #btn_0_ok 每点一次都会直接调用 Mark.setMark 提交，没有防重复回执。
    // 上进用 iCheck 包裹隐藏的 checkbox，直接 input.click() 不会改变 checked/界面状态；
    // 过卷/写入前通过它自己的 iCheck('uncheck') 关掉“0分确认”（键盘/步骤两套都处理），
    // 避免每份零分都被确认框卡住。只有取消未生效、确认框真的出现时才兜底点一次。
    const clearZeroCheck = async () => {
      const boxes = qa('input.zeroCheck, #lbl0OK, #lbl0OKStep');
      for (const chk of boxes) {
        if (!chk || !chk.checked) continue;
        try {
          const jq = window.jQuery;
          if (jq && jq.fn && jq.fn.iCheck) jq(chk).iCheck('uncheck');
        } catch (e) {}
        if (chk.checked) {
          try {
            const label = chk.closest('label') || q('label[for="' + chk.id + '"]');
            const helper = label && label.querySelector('ins.iCheck-helper');
            if (helper) helper.click();
          } catch (e) {}
        }
        if (chk.checked) { try { chk.click(); } catch (e) {} }
      }
      const deadline = Date.now() + 700;
      while (Date.now() < deadline) {
        const left = boxes.filter(chk => chk && chk.checked);
        if (!left.length) return true;
        await sleep(40);
      }
      return boxes.every(chk => !chk || !chk.checked);
    };
    const closeZeroModalOnce = async () => {
      let clicked = false;
      const deadline = Date.now() + 3500;
      while (Date.now() < deadline) {
        const btn = q('#btn_0_ok');
        const modal = q('#zeroCheckModal');
        const shown = !!(modal && (modal.classList.contains('in') || getComputedStyle(modal).display !== 'none') && vis(btn));
        if (!shown) return { closed: true, clicked };
        if (!clicked && btn && vis(btn)) { clicked = true; try { btn.click(); } catch (e) {} }
        await sleep(120);
      }
      const modal = q('#zeroCheckModal');
      return { closed: !(modal && modal.classList.contains('in')), clicked };
    };
    const dismissTips = async () => {
      const modal = q('#tipsModal');
      if (!modal) return true;
      const shown = () => modal.classList.contains('in') || (getComputedStyle(modal).display !== 'none' && vis(modal));
      if (!shown()) return true;
      // 用头部 × 关闭；不点「不再提示」，避免擅自修改老师在该网站上的持久偏好。
      const close = modal.querySelector('button.close[data-dismiss="modal"], [data-dismiss="modal"]');
      if (close) { try { close.click(); } catch (e) {} }
      const deadline = Date.now() + 3500;
      while (Date.now() < deadline) { if (!shown()) return true; await sleep(120); }
      return !shown();
    };
    if (op === 'status') {
      let s = state();
      // 「阅卷小提示」可能在进入阅卷页之后才弹出，也可能在自动换到下一份时再次弹出。
      // 只读状态会每 120ms 被收卷确认轮询调用：若当前确实在阅卷页，就只点 × 收掉提示，
      // 再重新取一次状态。绝不点「不再提示」，那是在修改老师在网站上的持久偏好。
      // 这一步只关遮挡层，不设置分数、不点提交、不换卷。
      if (isView() && vis(q('#tipsModal'))) {
        await dismissTips();
        s = state();
      }
      const info = readInfo();
      const qno = s.p.questionNo || questionDigits(questionTitle());
      return { ok: true, hasPaper: s.hasPaper, hasEditor: s.hasEditor, hasAssignment: s.hasEditor,
        // 同一次页面状态读取里带出当前原卷身份和图片就绪情况；提交后用它原子核对「已阅量 +1 且已换新卷」。
        currentPaperId: identity(s.p), currentPaperSecret: String(s.p.secret || ''), paperLoaded: !!(s.hasPaper && s.p.loaded), paperSrc: String(s.p.src || ''),
        loginPage: s.login, taskList: s.taskList, allDone: s.allDone, siteError: errorText(s.t),
        ready: s.hasPaper || s.hasEditor, adapter: 'sipd', questions: items(), currentQuestionNo: qno,
        examTitle: '', pathname: path(), url: String(location.href || ''), title: document.title || '',
        questionTitle: questionTitle(), maxScoreText: q('font.text-error span') ? txt(q('font.text-error span')) : '',
        totalPapers: info.totalPapers, planned: info.planned, readCount: info.readCount, avgScore: info.avgScore,
        subjectText: info.subjectText, teacherText: info.teacherText,
        dataKeys: qa('.panel-item-input').map(el => clean(el.getAttribute('data-key'))).filter(Boolean).slice(0, 10),
        bodyText: s.t.slice(0, 2000) };
    }
    if (op === 'assignment') {
      const info = readInfo(), list = items();
      return { ok: list.length > 0 || info.totalPapers > 0, items: list,
        questionTitle: list[0] ? String(list[0].no || list[0].title || '') : '',
        fullScore: list.find(x => x.fullScore != null)?.fullScore ?? null,
        totalPapers: info.totalPapers, readCount: info.readCount, avgScore: info.avgScore,
        taskList: state().taskList, pageTitle: document.title || '',
        subjectText: info.subjectText, teacherText: info.teacherText };
    }
    if (op === 'tasks') {
      const s = state();
      if (!s.taskList) return { ok: false, tasks: [], pathname: path(), count: 0, reason: 'not-task-list' };
      const out = [];
      const seen = new Set();
      const btns = qa('a,button,input[type=button],span').filter(n => clean(n.innerText || n.value || '') === '开始阅卷' && vis(n));
      btns.forEach((btn, idx) => {
        let row = btn, depth = 0;
        while (row && row.tagName !== 'TR' && depth++ < 6) row = row.parentElement;
        const text = clean(row ? row.innerText : (btn.parentElement && btn.parentElement.innerText) || '');
        const nm = text.match(/(\d+\s*[（(]\s*\d+\s*[-—－]\s*\d+\s*[）)]|\d+\s*[（(]\s*\d+\s*[）)]|\d+\s*[（(][^）)]{1,6}[）)])/);
        const dm = text.match(/(\d+)\s+(\d+)\s*[（(]分发(?:中|结束)[）)]\s*(\d+)/);
        const fm = nm && text.slice(text.indexOf(nm[1]) + nm[1].length).match(/^\s+(\d+(?:\.\d+)?)\s/);
        const no = nm ? nm[1].replace(/\s/g, '') : '';
        if (!no || seen.has(no)) return;
        seen.add(no);
        // 表格四列是「计划阅卷量 / 分发阅卷量 / 已阅量」。total 沿用阅卷任务数含义＝分发量，
        // 计划量另存，不能把分配计划 990 当成本次实际要批的 909 份。
        out.push({ no, fullScore: fm ? Number(fm[1]) : null, total: dm ? Number(dm[2]) : 0,
          planned: dm ? Number(dm[1]) : 0,
          distributed: dm ? Number(dm[2]) : 0, readCount: dm ? Number(dm[3]) : 0, rowIdx: idx });
      });
      const info = readInfo();
      return { ok: out.length > 0, tasks: out, pathname: path(), count: out.length,
        subjectText: info.subjectText, teacherText: info.teacherText, totalPapers: info.totalPapers, readCount: info.readCount };
    }
    if (op === 'ensureQuestion') {
      const want = String(d && typeof d === 'object' ? (d.expectedQuestionNo || d.questionNo || '') : (arg || '')).trim();
      const cur = state().p.questionNo;
      if (!want) return { ok: true, questionNo: cur };
      if (!cur) return { ok: false, code: 'question-mismatch', error: '上进网当前页读不到题号，不能确认是目标题' };
      return questionDigits(want) === String(cur) ? { ok: true, questionNo: cur } :
        { ok: false, code: 'question-mismatch', error: '上进网当前第' + cur + '题，任务要求第' + questionDigits(want) + '题；未操作' };
    }
    if (op === 'clickTask') {
      if (state().hasPaper || (editor() && isView())) {
        const tipsDismissed = await dismissTips();
        if (!tipsDismissed) return { ok: false, code: 'tips-modal-open', error: '已在阅卷页，但「阅卷小提示」未能关闭；未提交分数' };
        return { ok: true, alreadyMarking: true, questionNo: state().p.questionNo };
      }
      const target = questionDigits(d && typeof d === 'object' ? (d.targetNo || d.no || '') : (arg || ''));
      const candidates = qa('a,button,input[type=button],span,div').filter(n => vis(n) && clean(n.innerText || n.value || '') === '开始阅卷');
      let btn = null;
      for (const cand of candidates) {
        if (!target) { btn = cand; break; }
        let row = cand, depth = 0, hit = false;
        while (row && depth++ < 6) {
          const text = clean(row.innerText || row.textContent || '');
          const re = new RegExp('(^|[^0-9])' + target + '\\s*[（(]');
          if (re.test(text)) { hit = true; break; }
          row = row.parentElement;
        }
        if (hit) { btn = cand; break; }
      }
      if (!btn) return { ok: false, error: target ? '上进网任务列表找不到第' + target + '题的「开始阅卷」，未点其他题' : '上进网当前没有可见的「开始阅卷」按钮' };
      try { dispatchClick(btn); } catch (e) { return { ok: false, error: '点击开始阅卷失败：' + (e && e.message) }; }
      const entered = await waitFor(() => state().hasPaper || (editor() && isView()), 20000);
      if (!entered) return { ok: false, error: '点击开始阅卷后未进入阅卷页' };
      await sleep(250);
      const tipsDismissed = await dismissTips();
      if (!tipsDismissed) return { ok: false, code: 'tips-modal-open', error: '已进入阅卷页，但「阅卷小提示」未能关闭；未提交分数' };
      const got = questionDigits(state().p.questionNo || questionTitle());
      if (target && got && got !== target) return { ok: false, code: 'question-mismatch', error: '进入后是第' + got + '题，不是任务第' + target + '题；已停止，未操作' };
      return { ok: true, clicked: true, questionNo: got };
    }
    if (op === 'paper' || op === 'image') {
      const p = paper();
      if (!p.img || !p.loaded) return { ok: false, error: '上进网当前不是已加载的答题卡阅卷页' };
      const info = readInfo();
      const base = { no: identity(p), paperId: p.stu, url: p.src, src: p.src,
        secret: p.secret, title: p.title, fullScore: p.fullScore, pageTitle: p.pageTitle, pathname: p.pathname,
        questionNo: p.questionNo, ready: p.loaded, readCount: info.readCount, totalPapers: info.totalPapers,
        subjectText: info.subjectText, teacherText: info.teacherText };
      if (op === 'paper') return Object.assign({ ok: true }, base);
      if (/^data:image\//i.test(p.src)) return Object.assign({ ok: true, dataURL: p.src }, base);
      const r = p.img.getBoundingClientRect();
      return Object.assign({ ok: false, needCapture: true,
        rect: { x: Math.max(0, Math.round(r.left)), y: Math.max(0, Math.round(r.top)), width: Math.max(1, Math.round(r.width)), height: Math.max(1, Math.round(r.height)) } }, base);
    }
    if (op === 'fillScore') {
      const el = input();
      if (!el) return { ok: false, error: '未找到上进网得分输入框', effect: 'none' };
      setValue(el, arg == null ? '' : arg);
      return { ok: true, value: el.value, questionNo: state().p.questionNo };
    }
    if (op === 'submitScore') {
      // 提示框可能盖住阅卷区并让下一份原卷迟迟不就绪；正式提交前先安全关掉它。
      // 必须在读取页面基线/beforePaper 之前完成，避免关闭动画改变当前卷身份。
      if (!(await dismissTips())) return { ok: false, code: 'tips-modal-open', error: '上进网「阅卷小提示」未能关闭，未提交', effect: 'none' };
      const wantQ = questionDigits(d.expectedQuestionNo);
      const curQ = state().p.questionNo;
      if (wantQ && curQ && wantQ !== String(curQ)) return { ok: false, code: 'question-mismatch', error: '上进网当前第' + curQ + '题，任务要求第' + wantQ + '题；未提交', effect: 'none' };
      const el = input();
      if (!el) return { ok: false, error: '未找到上进网得分输入框', effect: 'none' };
      const rawScore = d && typeof d === 'object' ? d.score : arg;
      const review = !!(d && typeof d === 'object' && d.review === true);
      if (rawScore !== null && rawScore !== undefined && rawScore !== '' && !Number.isFinite(Number(rawScore))) {
        return { ok: false, error: '上进网分数不是有效数字，未提交', effect: 'none' };
      }
      // 旧调用链以空值表示 0 分；真站的回评 submitRecords 对 parseFloat('')=NaN 会静默不提交。
      const v = (rawScore === null || rawScore === undefined || rawScore === '') ? 0 : Number(rawScore);
      const max = Number(state().p.fullScore);
      if (v < 0 || (Number.isFinite(max) && max > 0 && v > max)) {
        return { ok: false, error: '上进网分数超出允许范围，未提交', effect: 'none' };
      }
      const before = identity(state().p);
      const beforePaper = state().p;
      setValue(el, String(v));
      // 回评是“输入并提交”一个连续动作：输入事件已同步更新页面状态，不再插入固定等待。
      // 普通阅卷首评保留原等待，避免改动现场的零分确认/自动换卷节奏。
      if (!review) await sleep(40);
      const btn = q('#submitMark') || qa('button,input[type=button],a').find(b => clean(b.innerText || b.value || '') === '提交分数' && vis(b));
      if (!btn || btn.disabled) return { ok: false, error: '未找到可用的上进网提交分数按钮', effect: 'none' };
      let zeroCheckCleared = false;
      if (!review) zeroCheckCleared = await clearZeroCheck();
      try { btn.click(); } catch (e) { return { ok: false, error: '点击提交分数失败：' + (e && e.message), effect: 'none' }; }
      let zeroConfirm = null;
      if (!review) {
        await sleep(160);
        zeroConfirm = await closeZeroModalOnce();
        if (!zeroConfirm.closed) return { ok: false, effect: 'unknown', retryable: false, error: '上进网零分确认框未关闭，无法确认是否已提交，请人工核对，不自动重复提交', beforeNo: before };
      }
      if (!review) await sleep(220);
      const after = state().p;
      return { ok: true, done: !review, review, accepted: review ? null : 'submitted', beforeNo: before,
        afterNo: identity(after), paperChanged: !!(before && identity(after) && before !== identity(after)),
        zeroCheckCleared, zeroConfirmed: !!(zeroConfirm && zeroConfirm.clicked), questionNo: after.questionNo,
        message: qa('.alert,.toast,.layui-layer-content,.el-message').map(txt).filter(Boolean).slice(0, 3).join(' | ') };
    }
    if (op === 'waitNext') {
      const old = String(d.oldNo || arg || '').trim();
      const limit = Number(d.timeout) > 0 ? Number(d.timeout) : 15000;
      const t0 = Date.now();
      // 不能直接拿 rec.no 与当前页面 identity 比：旧记录编号可能是 data-stu/哈希，而当前页优先密号。
      // 用进入等待时的真实页面快照作基线；仅在图片真正 loaded 后比较稳定身份变化。
      const startState = state();
      const start = { loaded: startState.hasPaper, stu: String(startState.p.stu || ''), secret: String(startState.p.secret || ''), src: String(startState.p.src || '') };
      const oldMatchesStart = !!old && (old === start.stu || old === start.secret || old === start.src);
      // submitScore 会等待 220ms 再取提交后状态；上进在这个窗口内可能已经换好了下一份。
      // 此时 waitNext 才被调用，拿到的 start 已是新卷，不能再等它“相对新卷”变化一次。
      // 上进新建记录的 no 是数字密号（不是哈希/学生号），旧密号与当前已加载密号不同即可确认已换卷。
      // 不匹配旧卷的 src/stu 或非数字旧 no 不做此判断，避免把同一旧卷误当下一份。
      if (start.loaded && /^\d{6,}$/.test(old) && /^\d{6,}$/.test(start.secret) && old !== start.secret) {
        return { ok: true, no: identity(startState.p), stu: start.stu, secret: start.secret, src: start.src, questionNo: startState.p.questionNo, changedBy: 'already-advanced' };
      }
      let listedSince = 0, doneSince = 0;
      while (Date.now() - t0 < limit) {
        if (isView() && vis(q('#tipsModal'))) await dismissTips();
        const s = state(), now = identity(s.p);
        if (s.hasPaper) {
          listedSince = 0; doneSince = 0;
          const p = s.p;
          const stuChanged = !!(start.stu && p.stu && start.stu !== p.stu);
          const noStu = !start.stu || !p.stu;
          const secretChanged = !!(start.secret && p.secret && start.secret !== p.secret);
          const srcChanged = !!(start.src && p.src && start.src !== p.src);
          const firstLoad = !start.loaded;
          if (stuChanged || firstLoad || (noStu && (secretChanged || srcChanged)) || (!oldMatchesStart && start.loaded && (secretChanged || srcChanged))) {
            return { ok: true, no: now, stu: p.stu, secret: p.secret, src: p.src, questionNo: p.questionNo, changedBy: stuChanged ? 'paper-id' : firstLoad ? 'first-loaded-paper' : secretChanged ? 'secret' : 'src' };
          }
        } else {
          // 提交后短暂卸载/刷新也可能出现 task-list：必须连续观察稳定期，避免把过渡态当已完成。
          if (s.allDone) { doneSince = doneSince || Date.now(); if (Date.now() - doneSince >= 450) return { ok: true, allDone: true, no: '', page: 'all-done', stabilizedMs: Date.now() - doneSince }; } else doneSince = 0;
          if (s.taskList) { listedSince = listedSince || Date.now(); if (Date.now() - listedSince >= 900) return { ok: true, allDone: false, no: '', page: 'task-list', stabilizedMs: Date.now() - listedSince }; } else listedSince = 0;
        }
        await sleep(150);
      }
      return { ok: false, error: '等待上进网换卷超时', current: identity(state().p), startedFrom: start };
    }
    if (op === 'goTaskList') {
      if (state().taskList) return { ok: true, already: true };
      const btn = qa('a,button,span,div').find(el => vis(el) && /^(返回任务列表|返回列表)$/.test(clean(el.innerText)));
      if (!btn) return { ok: false, error: '上进网当前未找到「返回列表」' };
      try { dispatchClick(btn); } catch (e) {}
      const ok = await waitFor(() => state().taskList, 10000);
      return ok ? { ok: true } : { ok: false, error: '点击返回任务列表后未到任务列表' };
    }
    if (op === 'gotoPaper') return { ok: false, error: '上进网按卷号跳转暂未适配' };
    // ---- 回评：只复刻旧模板已有依据的页面原语，不把“点击过”当成写入成功 ----
    const reviewTable = () => q('#reviewTab');
    const reviewRows = () => qa('#reviewTab tbody tr').filter(tr => tr.cells && tr.cells.length >= 3
      && !tr.querySelector('td.dataTables_empty') && !/表中数据为空|没有匹配结果/.test(clean(tr.innerText)));
    const rowSecret = tr => {
      const id = String(tr && tr.id || '');
      return id.indexOf('row_') === 0 ? id.slice(4) : clean(tr && tr.getAttribute ? tr.getAttribute('data-no') : '');
    };
    const visibleSecret = () => {
      const m = String(document.body && document.body.innerText || '').match(/密号\s*[:：]\s*([0-9A-Za-z_-]+)/);
      return m ? m[1] : '';
    };
    const scoreColumn = () => {
      const ths = qa('#reviewTab thead th');
      const i = ths.findIndex(th => /分值|分数|得分/.test(txt(th)));
      return i >= 0 ? i : 1;
    };
    const scoreOf = s => {
      const m = String(s == null ? '' : s).replace(/\s+/g, '').match(/-?\d+(?:\.\d+)?/);
      return m ? Number(m[0]) : NaN;
    };
    const reviewPanelOpen = () => { const p = q('#reviewPanel'); return !!(p && vis(p)); };
    const openReview = async () => {
      if (reviewPanelOpen() || reviewRows().length) return true;
      const cands = qa('a,button,input[type=button],span,div,li').filter(el => vis(el) && /回\s*评/.test(txt(el)) && clean(txt(el)).length <= 12);
      cands.sort((a, b) => {
        const sa = /showReview/.test(String(a.getAttribute('onclick') || '')) ? 0 : 1;
        const sb = /showReview/.test(String(b.getAttribute('onclick') || '')) ? 0 : 1;
        return sa - sb || a.querySelectorAll('*').length - b.querySelectorAll('*').length;
      });
      if (!cands.length) return false;
      try { dispatchClick(cands[0]); } catch (e) {}
      await waitFor(() => reviewPanelOpen() || reviewRows().length > 0, 5500);
      try {
        const jq = window.jQuery || window.$;
        if (jq && reviewTable()) {
          const dt = jq('#reviewTab').DataTable && jq('#reviewTab').DataTable();
          if (dt && dt.page) { dt.page.len(-1).draw(false); await sleep(350); }
        }
      } catch (e) {}
      return reviewPanelOpen() || reviewRows().length > 0;
    };
    const selectRow = async secret => {
      try {
        const jq = window.jQuery || window.$;
        if (jq && reviewTable()) {
          const dt = jq('#reviewTab').DataTable && jq('#reviewTab').DataTable();
          if (dt && dt.page) {
            dt.page.len(-1).draw(false);
            let found = reviewRows().some(tr => rowSecret(tr) === secret);
            if (!found) {
              const info = dt.page.info && dt.page.info();
              const pages = info ? info.pages : 0;
              for (let i = 0; i < pages && !found; i++) { dt.page(i).draw(false); await sleep(80); found = reviewRows().some(tr => rowSecret(tr) === secret); }
            }
            if (found) { dt.page.len(-1).draw(false); await sleep(80); }
          }
        }
      } catch (e) {}
      const tr = reviewRows().find(x => rowSecret(x) === secret) || document.getElementById('row_' + secret);
      if (!tr) return null;
      try { tr.scrollIntoView({ block: 'center' }); } catch (e) {}
      dispatchClick(tr);
      const ok = await waitFor(() => visibleSecret() === secret, 4000);
      return ok ? tr : null;
    };
    if (op === 'reviewInventory') {
      try {
        const wantQ = questionDigits(d.expectedQuestionNo);
        const curQ = questionDigits(questionTitle()) || state().p.questionNo;
        if (wantQ && String(curQ || '') !== wantQ) {
          return { ok: false, code: 'question-mismatch', error: '上进网当前第' + (curQ || '未知') + '题，任务要求第' + wantQ + '题；未盘点回评记录', effect: 'none' };
        }
        const opened = await openReview();
        if (!opened) return { ok: false, code: 'review-open-failed', error: '上进网回评记录未打开，未读写分数' };
        // 上进不提供学生编号，回评行的稳定身份就是密号。统一身份层要求 id+userCode，
        // 这里两者都取密号，绝不拿行号/分数猜人；传给旧回评执行层时仍用 secret。
        const rows = reviewRows().map((tr, i) => {
          const secret = rowSecret(tr);
          return { id: secret, userCode: secret, score: scoreOf(txt(tr.cells[scoreColumn()])), rowNo: i + 1, secret };
        }).filter(x => x.secret);
        if (reviewRows().length && !rows.length) return { ok: false, code: 'review-identity-unavailable', error: '上进网回评表有记录但当前行没有可核对的密号，未读写分数' };
        return { ok: true, totalCount: rows.length, rows, questionNo: state().p.questionNo };
      } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
    }
    if (op === 'reviewSelect') {
      const wantQ = questionDigits(d.expectedQuestionNo);
      const curQ = questionDigits(questionTitle()) || state().p.questionNo;
      if (wantQ && String(curQ || '') !== wantQ) return { ok: false, code: 'question-mismatch', error: '上进网当前第' + (curQ || '未知') + '题，任务要求第' + wantQ + '题；未选回评行', effect: 'none' };
      const rowWant = d.row;
      const want = String(rowWant && typeof rowWant === 'object' ? (rowWant.secret || rowWant.id || '') : (rowWant || '')).replace(/^row_/, '');
      if (!want) return { ok: false, code: 'identity-missing', error: '缺少上进网回评行密号' };
      const opened = await openReview();
      if (!opened) return { ok: false, code: 'review-open-failed', error: '上进网回评记录未打开' };
      const tr = await selectRow(want);
      if (!tr) return { ok: false, code: 'row-not-found', error: '上进网回评表中未定位到密号 ' + want };
      const inputEl = input();
      const info = { row: { id: want, secret: want, score: scoreOf(txt(tr.cells[scoreColumn()])), rowNo: reviewRows().findIndex(x => rowSecret(x) === want) + 1 }, secret: want };
      if (d.requireImage) {
        const p = paper();
        if (!p.img || !p.loaded) return { ok: false, code: 'image-not-ready', error: '已定位回评行但对应原卷尚未加载', observed: info };
        info.image = { src: p.src, questionNo: p.questionNo, secret: p.secret };
      }
      return Object.assign({ ok: true, alreadySelected: visibleSecret() === want, hasInput: !!inputEl }, info);
    }
    if (op === 'reviewImage') {
      const p = paper();
      if (!p.img || !p.loaded) return { ok: false, code: 'image-not-ready', error: '上进网回评原卷尚未加载' };
      return { ok: true, src: p.src, url: p.src, secret: visibleSecret() || p.secret, questionNo: p.questionNo, row: { id: visibleSecret() || p.secret, secret: visibleSecret() || p.secret } };
    }
    if (op === 'reviewConfirm') {
      const wantQ = questionDigits(d.expectedQuestionNo);
      const curQ = questionDigits(questionTitle()) || state().p.questionNo;
      if (wantQ && String(curQ || '') !== wantQ) return { ok: false, code: 'question-mismatch', error: '上进网当前第' + (curQ || '未知') + '题，任务要求第' + wantQ + '题；未提交回评分数', effect: 'none' };
      const want = String(d.identity && (d.identity.secret || d.identity.id) || d.row && (d.row.secret || d.row.id) || '').replace(/^row_/, '');
      if (!want) return { ok: false, effect: 'none', error: '缺少上进网回评身份，拒绝写分' };
      if (visibleSecret() !== want) return { ok: false, effect: 'none', error: '上进网当前显示的密号与绑定行不一致，拒绝写分' };
      const result = await pageOp('submitScore', Object.assign({}, d, { review: true }));
      if (!result.ok) return result;
      const target = Number(d.score);
      let checked = false;
      const limit = Math.min(Math.max(Number(d.timeoutMs) || 12000, 800), 30000);
      const t0 = Date.now();
      while (Date.now() - t0 < limit) {
        const tr = reviewRows().find(x => rowSecret(x) === want);
        const shown = tr ? scoreOf(txt(tr.cells[scoreColumn()])) : NaN;
        if (Number.isFinite(shown) && Math.abs(shown - target) < 0.001) { checked = true; break; }
        await sleep(250);
      }
      return checked ? { ok: true, done: true, confirmed: true, score: target, secret: want }
        : { ok: false, effect: 'unknown', retryable: false, error: '上进网回评提交后未回读到目标分数，请人工核对，不自动重复提交', secret: want, target };
    }
    if (op === 'reviewClose') {
      const btn = qa('a,button,span,div').find(el => vis(el) && /^(关闭|退出回评|收起回评)$/.test(clean(txt(el))));
      if (!btn) return { ok: true, closed: !reviewRows().length };
      try { dispatchClick(btn); } catch (e) {}
      const closed = await waitFor(() => !reviewPanelOpen() && !reviewRows().length, 3000);
      return closed ? { ok: true, closed: true } : { ok: false, error: '上进网回评记录未关闭' };
    }
    return { ok: false, error: '未知上进网页面操作：' + op };
  }

  function code(op, arg) {
    return '(' + pageOp.toString() + ')(' + JSON.stringify(String(op)) + ', ' + JSON.stringify(arg === undefined ? null : arg) + ')';
  }

  return {
    id: 'sipd',
    name: '上进',
    host: 'www.sipd.cn',
    match(url) {
      try { return /(^|\.)sipd\.cn$/i.test(new URL(String(url || '')).hostname); } catch (e) { return /(^|\.)sipd\.cn(?::\d+)?(?:\/|$)/i.test(String(url || '')); }
    },
    // 仅表示统一接口中已经由本适配器接管的操作。review 未接入前明确不声明，
    // 主流程不得把旧的“点击即成功”回评模板当作已确认写入。
    capabilities: { collect: true, score: true, waitNext: true, review: true, reviewUiOnly: true },
    code,
    pageOp
  };
});
