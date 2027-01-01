/*
 * 智学网站点适配器。
 *
 * 所有“只在智学网成立”的事情都放这里：登录状态、任务列表、题号切换、答题卡、
 * 得分框、提交/换卷。主流程只调用统一接口，不再把智学网的 selector 和路径判断散落到
 * main.js / app.js。pageOp 会被 Function#toString 原样送进受控窗口执行，必须保持自包含。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SiteAdaptersZhixue = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  async function pageOp(op, arg) {
    const clean = s => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const getFrame = () => {
      try {
        const fs = Array.from(document.querySelectorAll('iframe'));
        for (const f of fs) {
          try {
            const d = f.contentDocument;
            if (d && d.body) return f;
          } catch (e) {}
        }
      } catch (e) {}
      return null;
    };
    let frame = getFrame();
    let D = frame && frame.contentDocument ? frame.contentDocument : document;
    let W = (D.defaultView) || window;
    const refresh = () => {
      frame = getFrame();
      D = frame && frame.contentDocument ? frame.contentDocument : document;
      W = (D.defaultView) || window;
    };
    const q = s => { try { return D.querySelector(s); } catch (e) { return null; } };
    const qa = s => { try { return Array.from(D.querySelectorAll(s)); } catch (e) { return []; } };
    const txt = el => (el ? clean(el.innerText || el.textContent || '') : '');
    const visible = el => {
      if (!el) return false;
      try {
        const r = el.getBoundingClientRect();
        const s = W.getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
      } catch (e) { return false; }
    };
    const currentQuestionNo = () => {
      const t = (q('#currentTopicIndex') && q('#currentTopicIndex').textContent) || '';
      let m = String(t).match(/(\d+)/);
      if (m) return m[1];
      const inp = qa('input[id^="txt_marking_"]').find(visible) || q('input[id^="txt_marking_"]');
      m = inp && String(inp.id || '').match(/txt_marking_(\d+)/);
      return m ? m[1] : '';
    };
    // 跨任务最大的风险是软件任务第20题、网站却还停在17题：行号和分数看似正常，
    // 实际读/写的却是另一个学生的另一道题。所有回评读写入口都必须先核对当前题号。
    const questionGuard = expected => {
      const want = String(expected == null ? '' : expected).trim();
      if (!want) return { ok: false, code: 'question-unreadable', error: '缺少任务题号，拒绝在智学网读写回评分数', expectedQuestionNo: want };
      refresh();
      const got = currentQuestionNo();
      if (!got) return { ok: false, code: 'question-unreadable', error: '读不到智学网当前题号，拒绝读写回评记录', expectedQuestionNo: want };
      if (got !== want) return { ok: false, code: 'question-mismatch', error: '智学网当前是第' + got + '题，任务要求第' + want + '题；题号不符，未读写任何回评分数', questionNo: got, expectedQuestionNo: want };
      return null;
    };
    const questionInput = () => {
      const no = currentQuestionNo();
      const own = (no && q('#txt_marking_' + no)) || qa('input.scores[type="text"]').find(el => visible(el) && new RegExp('^txt_marking_' + no + '$').test(String(el.id || '')));
      if (own) return own;
      // 批完一题后页面还会留着“满分/零分/总分”等 scores 输入框（如 txt_marking_all）。
      // 它们不是本题给分框，绝不能兜底成 txt_marking_all，否则会把总分当满分。
      return qa('input[id^="txt_marking_"]').find(el => visible(el) && /^txt_marking_\d+$/.test(String(el.id || ''))) || null;
    };
    // 智学网“已全部阅完”的页面不再渲染分题给分框，但阅卷框架仍保留当前题的题库元数据。
    // paperTopics[].standardScore 是真站本题满分；只作为 DOM 读不到时的只读兜底，并严格按题号匹配。
    const paperTopicFullScore = no => {
      try {
        const pm = (W && W.PersonalMarkingSingleton) || (window && window.PersonalMarkingSingleton);
        const list = pm && Array.isArray(pm.paperTopics) ? pm.paperTopics : [];
        const row = list.find(x => x && (clean(x.topicSort) === String(no) || clean(x.dispTopic) === String(no) || clean(x.topicNum) === String(no)));
        const v = Number(row && row.standardScore);
        return Number.isFinite(v) && v > 0 ? v : null;
      } catch (e) { return null; }
    };
    const markingPaperId = () => {
      const u = String((W && W.location && W.location.href) || location.href || '');
      const m = u.match(/[?&#]markingPaperId=([^&#]+)/i);
      return m ? decodeURIComponent(m[1]) : '';
    };
    const paperImageKey = () => {
      const img = q('img.marking-answer-image');
      if (!img) return '';
      const src = String(img.currentSrc || img.getAttribute('src') || '').trim();
      if (!src) return '';
      // 智学网很多答题卡是 data:image/png;base64,… 或 blob:；这些不是 URL 卷号。
      // 以前直接取 URL pathname 最后一个 / 后的 base64 尾巴，短图/空图会撞出
      // 同一个“20-AAAAAElFTkSuQmCC”，导致把不同学生当成同一份、重复过卷和孤儿等判。
      // 也不能拿 markingPaperId：它是阅卷页标识，不是每份学生卷的身份。
      // 对 data:/blob: 用整串图片源的稳定指纹，保证区分每一张、重启后仍可复算。
      let name = '';
      try {
        const u = new URL(src, location.href);
        if (u.protocol === 'http:' || u.protocol === 'https:') {
          name = decodeURIComponent(u.pathname.split('/').pop() || '');
        } else if (u.protocol === 'data:' || u.protocol === 'blob:') {
          let h = 2166136261;
          for (let i = 0; i < src.length; i++) { h ^= src.charCodeAt(i); h = Math.imul(h, 16777619); }
          name = 'img-' + src.length.toString(36) + '-' + (h >>> 0).toString(36);
        } else return '';
      } catch (e) { return ''; }
      name = name.replace(/\.[^.]+$/, '');
      const qno = currentQuestionNo();
      return name ? ((qno ? qno + '-' : '') + name) : '';
    };
    const paperKey = () => paperImageKey() || markingPaperId();
    const isMarking = () => !!(q('img.marking-answer-image') || q('input[id^="txt_marking_"]'));
    const isTaskList = () => !!(q('.item.masonry-item') && qa('button,a,.el-button').some(e => txt(e) === '阅卷' && visible(e)));
    const isLogin = () => /\/login(?:\.html|[/?#]|$)/i.test(String(location.href || '')) || (/passport|signin/i.test(String(location.href || '')));
    const readCard = () => {
      const card = q('.item.masonry-item') || D;
      const titleEl = card.querySelector ? card.querySelector('.titleText') : null;
      const prog = card.querySelector ? card.querySelector('.progress') : null;
      const ptxt = txt(prog) || txt(D.body).slice(0, 1800);
      const pm = ptxt.match(/初评已阅(?:量)?(?:\s*\/\s*任务量)?\s*[:：]?\s*([0-9]+)\s*\/\s*([0-9]+)/);
      const spans = card.querySelectorAll ? Array.from(card.querySelectorAll('.info > span')) : [];
      const subject = spans.map(txt).find(t => /^(语文|数学|英语|物理|化学|生物|生物学|政治|历史|地理|科学|信息技术)/.test(t)) || '';
      const infoText = spans.map(txt).join(' ');
      const timeMatch = infoText.match(/考试时间\s*[:：]\s*([0-9-]+)/);
      return {
        title: txt(titleEl),
        total: pm ? Number(pm[2]) : 0,
        readCount: pm ? Number(pm[1]) : 0,
        subjectText: subject,
        teacherText: txt(q('#userName')),
        examTime: timeMatch ? timeMatch[1] : ''
      };
    };
    const questionTasks = () => {
      const out = [], seen = new Set();
      for (const a of qa('#topicList a')) {
        const no = clean(a.textContent || a.innerText || a.getAttribute('data-no') || '');
        if (!/^\d+$/.test(no) || seen.has(no)) continue;
        seen.add(no);
        out.push({ no, fullScore: null, total: 0, distributed: 0, readCount: 0, rowIdx: out.length, title: '' });
      }
      return out;
    };
    const assignment = () => {
      if (isMarking()) {
        const no = currentQuestionNo();
        const inp = questionInput();
        const ph = inp ? String(inp.getAttribute('placeholder') || '') : '';
        const phm = ph.match(/(\d+(?:\.\d+)?)/);
        const rawScore = inp ? inp.getAttribute('score') : null;
        const sc = rawScore != null && String(rawScore).trim() !== '' ? Number(rawScore) : NaN;
        const domScore = phm ? Number(phm[1]) : (Number.isFinite(sc) ? sc : null);
        const fullScore = domScore != null && Number.isFinite(domScore) && domScore > 0 ? domScore : paperTopicFullScore(no);
        const card = readCard();
        return {
          ok: true,
          items: no ? [{ no, title: '', fullScore }] : [],
          questionTitle: no,
          fullScore,
          totalPapers: card.total,
          readCount: card.readCount,
          avgScore: 0,
          taskList: false,
          pageTitle: D.title || document.title,
          subjectText: card.subjectText,
          teacherText: card.teacherText,
          examTitle: card.title || '',
          questions: questionTasks()
        };
      }
      if (isTaskList()) {
        const c = readCard();
        return { ok: true, items: [], questionTitle: '', fullScore: null, totalPapers: c.total, readCount: c.readCount, avgScore: 0, taskList: true, pageTitle: D.title || document.title, subjectText: c.subjectText, teacherText: c.teacherText, examTitle: c.title };
      }
      return { ok: false, items: [], totalPapers: 0, readCount: 0, taskList: false, pageTitle: D.title || document.title, error: '智学网当前不在任务列表或阅卷页' };
    };
    const waitMarking = async (ms) => {
      const end = Date.now() + (ms || 5000);
      while (Date.now() < end) {
        refresh();
        if (isMarking()) return true;
        await sleep(300);
      }
      return false;
    };
    const selectQuestion = async (no) => {
      const want = String(no || '').replace(/^第/, '').replace(/题$/, '').trim();
      if (!want) return { ok: false, code: 'question-unreadable', error: '缺少目标题号，无法切换智学网题号' };
      refresh();
      const beforeQuestionNo = currentQuestionNo();
      if (beforeQuestionNo === want) return { ok: true, already: true, questionNo: want, beforeQuestionNo };
      // 切题前必须离开阅卷记录浮层；它和普通阅卷共用页面，浮层还在时点题号会被 Vue 的
      // 异步刷新覆盖，表现就是“明明点了20，过一会儿又回到17”。
      if (reviewRows().length) {
        const back = q('#RemarkBack');
        if (back) {
          try { back.click(); } catch (e) {}
          for (let i = 0; i < 50 && reviewRows().length; i++) { await sleep(60); refresh(); }
        }
        if (reviewRows().length) return { ok: false, code: 'question-switch-blocked', error: '阅卷记录面板尚未关闭，无法切换智学网题号', questionNo: currentQuestionNo(), want };
      }
      const findTopic = () => qa('#topicList a').find(el => {
        const text = clean(el.textContent || el.innerText || '');
        return text === want || text.split(/\s+/)[0] === want;
      });
      const revealTopics = async () => {
        const list = q('#topicList');
        if (list && visible(list)) return;
        const toggle = q('#currentTopic') || (q('#currentTopicIndex') && q('#currentTopicIndex').closest('div,button,a'));
        if (!toggle) return;
        try { toggle.click(); } catch (e) {}
        for (let i = 0; i < 12; i++) {
          await sleep(80);
          refresh();
          const currentList = q('#topicList');
          if (currentList && visible(currentList)) return;
        }
      };
      await revealTopics();
      refresh();
      const links = qa('#topicList a');
      const a = findTopic();
      if (!a) return { ok: false, code: 'question-topic-missing', error: '智学网题目列表中没有题号 ' + want, topics: links.map(el => clean(el.textContent || '').slice(0, 20)) };
      try { a.click(); } catch (e) { return { ok: false, code: 'question-switch-failed', error: '点击智学网题号失败：' + ((e && e.message) || e) }; }
      // 题号标题可能先变化、题目和阅卷记录稍后才加载完成。只接受连续稳定在目标题号；
      // 慢时多等一会儿，但绝不把“点了但没切过去”当作成功。
      let stable = 0;
      for (let i = 0; i < 160; i++) {
        await sleep(100);
        refresh();
        if (isMarking() && currentQuestionNo() === want) stable++; else stable = 0;
        if (stable >= 5) {
          // 再确认没有刚触发的异步回跳（智学网常见旧题号晚一步覆盖新题号）。
          await sleep(500);
          refresh();
          if (isMarking() && currentQuestionNo() === want) return { ok: true, switched: true, beforeQuestionNo, questionNo: want };
          stable = 0;
        }
      }
      return { ok: false, code: 'question-switch-timeout', error: '已点击智学网第' + want + '题，但题号没有稳定切过去（当前第' + (currentQuestionNo() || '未知') + '题）', questionNo: currentQuestionNo(), want };
    };
    // 回评写回不能只会拒绝错题：每次只读盘点、打开回评表、定位学生前，都必须先把
    // 网站真正且稳定地切到任务题号。只此处的 selector 属于智学网，主流程通过
    // 统一适配器 op 调用，不向其它站点泄漏本题号切换实现。
    const ensureQuestion = async (expected) => {
      const want = String(expected == null ? '' : expected).replace(/^第/, '').replace(/题$/, '').trim();
      if (!want) return { ok: false, code: 'question-unreadable', error: '缺少任务题号，无法把智学网切到任务题目', expectedQuestionNo: want };
      let last = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        refresh();
        if (!isMarking() && !(await waitMarking(5000))) {
          last = { ok: false, code: 'question-switch-not-marking', error: '智学网当前不在阅卷页，无法切到第' + want + '题', expectedQuestionNo: want };
          continue;
        }
        refresh();
        if (currentQuestionNo() === want) {
          let stable = 0;
          for (let i = 0; i < 4; i++) {
            await sleep(90);
            refresh();
            if (isMarking() && currentQuestionNo() === want) stable++; else stable = 0;
          }
          if (stable >= 4) return { ok: true, already: true, questionNo: want };
          last = { ok: false, code: 'question-switch-unstable', error: '智学网题号仍在变化，没有稳定停在第' + want + '题', questionNo: currentQuestionNo(), expectedQuestionNo: want };
        } else {
          const sr = await selectQuestion(want);
          if (sr && sr.ok) return sr;
          last = sr;
        }
        await sleep(250);
      }
      return Object.assign({ ok: false, code: 'question-switch-failed', error: ((last && last.error) || '无法切换到智学网第' + want + '题') + '；已停止回写，未读写任何回评分数', expectedQuestionNo: want }, last || {});
    };

    // 智学网“回评”是独立的阅卷记录面板，和阅卷页共用同一个受控窗口。
    // 这里全部只按可见文字、题号输入框和列表编号定位，不依赖旧站的 #reviewList/#reviewRows。
    const reviewRows = () => qa('li[name="reMarkTopic"]').filter(visible);
    const reviewRowNo = li => {
      if (!li) return '';
      const d = li.querySelector('div');
      return clean((d || li).innerText || (d || li).textContent || '');
    };
    const reviewRowScore = li => {
      if (!li) return null;
      const m = String(li.innerText || li.textContent || '').match(/(\d+(?:\.\d+)?)\s*分/);
      return m ? Number(m[1]) : null;
    };
    // 回评分数可能被重试，行号也会因新收录/他人阅卷而移动。Vue 行里的 id 与
    // userCode 才属于某个学生；DOM 文字只有行号和分数，不能拿来做写回目标身份。
    const reviewIdentityWant = raw => {
      const v = raw && typeof raw === 'object' ? raw : {};
      const id = String(v.id || '').trim();
      const userCode = String(v.userCode || '').trim();
      return id && userCode ? { id, userCode } : null;
    };
    const reviewPageRows = () => {
      refresh();
      const box = D.getElementById('remarking_box');
      const vm = box && box.__vue__;
      if (!vm || !Array.isArray(vm.pageList)) return { ok: false, error: '阅卷记录缺少可核对的稳定行身份（Vue pageList）' };
      const domRows = reviewRows();
      const info = vm.pageInfo || {};
      const totalCount = Number(info.totalCount);
      const totalPages = Number(info.totalPage);
      const page = Number(info.currentPage) || reviewPageNo();
      if (!Number.isFinite(totalCount) || totalCount < 0 || !Number.isFinite(totalPages) || totalPages < 0 || (totalCount > 0 && page < 1)) {
        return { ok: false, error: '阅卷记录分页信息不完整，无法确认已盘点全部行' };
      }
      if (totalCount === 0) {
        if (vm.pageList.length || domRows.length) return { ok: false, error: '阅卷记录计数为0但仍显示行，拒绝把不一致的数据当作空基线' };
        return { ok: true, page: page || 1, totalCount: 0, totalPages: 0, rows: [] };
      }
      // Vue 行与可见 DOM 行必须一一对应；每个编号和分数只取当前屏幕实际显示的行，
      // 不再按 page*10 猜行号。分页换页尚未绘完、顺序错位或数字解析失败一律拒绝。
      if (!vm.pageList.length || vm.pageList.length !== domRows.length) {
        return { ok: false, error: '阅卷记录数据行与可见行数量不一致，页面可能仍在加载' };
      }
      const rows = vm.pageList.map((r, i) => {
        const rawNo = reviewRowNo(domRows[i]);
        const domNo = /^\d+$/.test(rawNo) ? Number(rawNo) : NaN;
        return {
          id: String((r && r.id) || '').trim(),
          userCode: String((r && r.userCode) || '').trim(),
          totalScore: Number(r && r.totalScore),
          rowNo: domNo
        };
      });
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        const shownScore = reviewRowScore(domRows[i]);
        if (!r.id || !r.userCode || !Number.isFinite(r.totalScore) || !Number.isFinite(r.rowNo) || r.rowNo < 1 || shownScore == null || Math.abs(shownScore - r.totalScore) >= 0.001) {
          return { ok: false, error: '阅卷记录行身份、编号或分数不一致，不能用于回评定位' };
        }
      }
      if (new Set(rows.map(r => r.rowNo)).size !== rows.length) return { ok: false, error: '阅卷记录当前页出现重复行号' };
      if (totalPages < 1) return { ok: false, error: '阅卷记录缺少总页数，无法确认盘点完整' };
      return { ok: true, page, totalCount, totalPages, rows };
    };
    const reviewPageHasIdentity = (identity) => {
      const want = reviewIdentityWant(identity);
      if (!want) return { ok: false, code: 'identity-unbound', error: '没有绑定的学生行身份，拒绝按行号猜目标' };
      const page = reviewPageRows();
      if (!page.ok) return page;
      const hits = page.rows.filter(r => r.id === want.id && r.userCode === want.userCode);
      if (hits.length !== 1) return { ok: false, code: 'identity-mismatch', error: hits.length ? '当前页出现重复的已绑定身份，拒绝猜测目标' : '当前阅卷记录中没有已绑定的学生行（身份或题号不符）' };
      const hit = hits[0];
      return { ok: true, rowNo: hit.rowNo, row: hit, page: page.page };
    };
    const reviewPageNo = () => {
      const el = q('#currentPageIndex');
      const m = clean(txt(el) || (el && el.value) || '').match(/\d+/);
      if (m) return Number(m[0]);
      return reviewRows().length ? 1 : 0;
    };
    // 提交回评后，智学网偶尔弹出“本次批改成绩已提交，是否继续重阅”的确认框。
    // 这个按钮文字是“继续重阅”，点它才能回到列表继续下一份。
    const continueRecheck = () => {
      const b = qa('button,.el-button,.el-message-box__btns a,.el-message-box__btns button').find(el =>
        clean(txt(el)) === '继续重阅' && visible(el)
      );
      if (b) { try { b.click(); return true; } catch (e) {} }
      return false;
    };
    const openReviewPanel = async () => {
      refresh();
      if (reviewRows().length) return true;
      const link = q('.nvatool_li4 a') ||
        qa('a,button,li,span').filter(el => visible(el) && clean(txt(el)) === '阅卷记录').map(el => el.closest('a,button,li') || el)[0] ||
        q('a[href*="review"], a[href*="record"]');
      if (!link) return false;
      try { link.click(); } catch (e) { return false; }
      for (let i = 0; i < 90; i++) {
        await sleep(60);
        refresh();
        if (reviewRows().length) return true;
      }
      return false;
    };
    const waitReviewRow = async (rowNo, ms) => {
      const end = Date.now() + (ms || 6000);
      while (Date.now() < end) {
        refresh();
        const li = reviewRows().find(el => reviewRowNo(el) === String(rowNo));
        if (li) return li;
        await sleep(60);
      }
      return null;
    };

    if (op === 'status') {
      const card = readCard();
      const marking = isMarking();
      const reviewOpen = reviewRows().length > 0;
      const taskList = !marking && isTaskList();
      const loginPage = !marking && !taskList && isLogin();
      const full = message => clean(message);
      const subjectText = marking ? (card.subjectText || '') : (card.subjectText || '');
      return {
        ok: true,
        hasPaper: marking,
        hasEditor: marking,
        hasAssignment: marking,
        loginPage,
        taskList,
        allDone: false,
        // “阅卷记录”浮层开着时底层答题卡仍在 DOM 里，旧判断只测元素存在会把回评页当成正常阅卷页。
        // ready 只表示可以直接抓下一份答卷；reviewOpen 供回评结束后的恢复逻辑判断是否真的需要换页。
        ready: marking && !reviewOpen,
        reviewOpen,
        adapter: 'zhixue',
        questions: questionTasks(),
        currentQuestionNo: currentQuestionNo(),
        examTitle: card.title || '',
        pathname: String(location.pathname || ''),
        url: String(location.href || ''),
        title: document.title || '',
        frameTitle: D.title || '',
        questionTitle: currentQuestionNo() ? '第' + currentQuestionNo() + '题' : '',
        maxScoreText: '',
        totalPapers: card.total,
        readCount: card.readCount,
        avgScore: 0,
        subjectText,
        teacherText: card.teacherText,
        dataKeys: [],
        bodyText: clean(D.body ? D.body.innerText : '').slice(0, 2000)
      };
    }
    if (op === 'assignment') return assignment();
    // 多题任务：智学网一次只在页面里渲染当前题的满分框。仅「读取题目」时逐个打开
    // 题号列表里的题，读出每道题的真实满分，读完回到老师原来所在的那道题。
    // 注意不能用 assignment 直接扫描：后台自动读状态也会调用它，不能为了读数抢老师的题。
    if (op === 'allQuestionAssignments') {
      refresh();
      if (!isMarking()) return assignment();
      const originalQuestionNo = currentQuestionNo();
      const topics = questionTasks();
      if (topics.length <= 1) return assignment();
      const items = [];
      let failed = null;
      for (const topic of topics) {
        if (currentQuestionNo() !== topic.no) {
          const switched = await selectQuestion(topic.no);
          if (!switched.ok) { failed = switched; break; }
        }
        refresh();
        const one = assignment();
        const row = (one.items || []).find(it => clean(it.no) === topic.no);
        if (!one.ok || !row || row.fullScore == null || !Number.isFinite(Number(row.fullScore)) || Number(row.fullScore) <= 0) {
          failed = { ok: false, code: 'question-score-unreadable', error: '智学网第' + topic.no + '题未读到满分', questionNo: topic.no };
          break;
        }
        items.push({
          no: topic.no,
          title: '',
          fullScore: Number(row.fullScore),
          total: Number(one.totalPapers) || 0,
          readCount: Number(one.readCount) || 0
        });
      }
      let restored = true;
      if (originalQuestionNo && currentQuestionNo() !== originalQuestionNo) {
        const back = await selectQuestion(originalQuestionNo);
        restored = !!back.ok;
        if (!restored) failed = failed || { ok: false, code: 'question-restore-failed', error: '智学网读题后未能回到第' + originalQuestionNo + '题：' + (back.error || '') };
      }
      if (failed) return { ok: false, code: failed.code || 'question-scan-failed', error: failed.error || '智学网逐题读取未完成', items, originalQuestionNo, restored };
      if (items.length !== topics.length) return { ok: false, code: 'question-scan-incomplete', error: '智学网逐题读取不完整', items, originalQuestionNo, restored };
      const base = assignment();
      return { ...base, ok: true, items, questions: items.map((it, i) => ({ ...it, fullScore: it.fullScore, distributed: 0, rowIdx: i })), originalQuestionNo, restored };
    }
    if (op === 'ensureQuestion') {
      return await ensureQuestion(arg && typeof arg === 'object' ? arg.expectedQuestionNo : arg);
    }
    if (op === 'tasks') {
      refresh();
      if (isMarking()) {
        const c = readCard();
        const tasks = questionTasks();
        return { ok: tasks.length > 0, tasks, pathname: String(location.pathname || ''), count: tasks.length, subjectText: c.subjectText, teacherText: c.teacherText, examTitle: c.title, totalPapers: c.total, readCount: c.readCount };
      }
      // 任务列表只有一场考试，题号必须点阅卷后从阅卷页的题号列表读取。
      const c = readCard();
      return { ok: false, tasks: [], pathname: String(location.pathname || ''), count: 0, needMarking: true, totalPapers: c.total, readCount: c.readCount, subjectText: c.subjectText, teacherText: c.teacherText, examTitle: c.title };
    }
    if (op === 'clickTask') {
      refresh();
      const target = String(arg && typeof arg === 'object' ? (arg.targetNo || '') : (arg || ''));
      if (isMarking()) {
        if (target) { const sr = await selectQuestion(target); if (!sr.ok) return sr; }
        return { ok: true, alreadyMarking: true, questionNo: currentQuestionNo(), paperId: markingPaperId() };
      }
      if (isTaskList()) {
        const btn = qa('button,a,.el-button').find(e => txt(e) === '阅卷' && visible(e));
        if (!btn) return { ok: false, error: '智学网任务列表没有可见的「阅卷」按钮' };
        try { btn.click(); } catch (e) { return { ok: false, error: '点击阅卷失败：' + (e && e.message) }; }
        // 大周测换卷时整卷（含图片）加载可能超过 6 秒；6 秒就判失败会把已成功打开的阅卷页误报失败。
        const entered = await waitMarking(20000);
        if (!entered) return { ok: false, error: '点击阅卷后未进入阅卷页' };
        if (target) { const sr = await selectQuestion(target); if (!sr.ok) return sr; }
        return { ok: true, clicked: true, questionNo: currentQuestionNo(), paperId: markingPaperId() };
      }
      return { ok: false, error: '智学网当前既不是任务列表也不是阅卷页' };
    }
    if (op === 'paper') {
      refresh();
      const img = q('img.marking-answer-image');
      if (!img) return { ok: false, error: '智学网当前不是答题卡阅卷页' };
      const inp = questionInput();
      const ph = inp ? String(inp.getAttribute('placeholder') || '') : '';
      const phm = ph.match(/(\d+(?:\.\d+)?)/);
      const sc = inp ? Number(inp.getAttribute('score')) : NaN;
      const fullScore = phm ? Number(phm[1]) : (Number.isFinite(sc) ? sc : null);
      const src = String(img.currentSrc || img.src || '');
      const id = markingPaperId();
      const key = paperKey();
      const card = readCard();
      if (!id && !key) return { ok: false, error: '智学网答题卡还没给出稳定卷号，请稍候再抓卷' };
      return {
        ok: true,
        no: key || id,
        paperId: id,
        url: src,
        secret: '',
        title: currentQuestionNo() ? '第' + currentQuestionNo() + '题' : '',
        fullScore,
        pageTitle: D.title || document.title,
        pathname: String(location.pathname || ''),
        questionNo: currentQuestionNo(),
        ready: isMarking() && reviewRows().length === 0,
        readCount: card.readCount,
        totalPapers: card.total
      };
    }
    if (op === 'image') {
      refresh();
      const img = q('img.marking-answer-image');
      if (!img) return { ok: false, error: '智学网当前不是答题卡阅卷页' };
      const inp = questionInput();
      const ph = inp ? String(inp.getAttribute('placeholder') || '') : '';
      const phm = ph.match(/(\d+(?:\.\d+)?)/);
      const sc = inp ? Number(inp.getAttribute('score')) : NaN;
      const fullScore = phm ? Number(phm[1]) : (Number.isFinite(sc) ? sc : null);
      const src = String(img.currentSrc || img.src || '');
      const r = img.getBoundingClientRect();
      const fr = (frame && frame.getBoundingClientRect) ? frame.getBoundingClientRect() : { left: 0, top: 0 };
      const card = readCard();
      return {
        ok: false, needCapture: true, src, url: src,
        no: paperKey() || markingPaperId(), paperId: markingPaperId(), secret: '',
        title: currentQuestionNo() ? '第' + currentQuestionNo() + '题' : '',
        fullScore, rect: { x: Math.max(0, Math.round(fr.left + r.left)), y: Math.max(0, Math.round(fr.top + r.top)), width: Math.max(1, Math.round(r.width)), height: Math.max(1, Math.round(r.height)) },
        questionNo: currentQuestionNo(),
        // 与这张原卷同一次页面读取得到的已阅量。只供收集期省掉一次重复读取；
        // 必须同时带 ready/卷号/任务量，renderer 才可采用，提交后仍单独确认增长。
        ready: isMarking() && reviewRows().length === 0,
        readCount: card.readCount,
        totalPapers: card.total
      };
    }
    if (op === 'fillScore') {
      refresh();
      const inp = questionInput();
      if (!inp) return { ok: false, error: '未找到智学网得分输入框', effect: 'none' };
      const v = String(arg == null ? '' : arg);
      try { inp.focus(); } catch (e) {}
      try {
        const setter = Object.getOwnPropertyDescriptor(W.HTMLInputElement.prototype, 'value').set;
        setter.call(inp, v);
      } catch (e) { inp.value = v; }
      try { inp.dispatchEvent(new W.Event('input', { bubbles: true })); } catch (e) {}
      try { inp.dispatchEvent(new W.Event('change', { bubbles: true })); } catch (e) {}
      try { inp.dispatchEvent(new W.Event('blur', { bubbles: true })); } catch (e) {}
      return { ok: true, value: inp.value, questionNo: currentQuestionNo() };
    }
    if (op === 'submitScore') {
      refresh();
      const expectedQuestionNo = String((arg && arg.expectedQuestionNo) || '').trim();
      const qBad0 = questionGuard(expectedQuestionNo);
      if (qBad0) return qBad0;
      const inp = questionInput();
      if (!inp) return { ok: false, error: '未找到智学网得分输入框', effect: 'none' };
      const val = arg && typeof arg === 'object' ? arg.score : arg;
      const v = String(val == null ? '' : val);
      const isReview = !!(arg && typeof arg === 'object' && arg.review === true);
      // 老师手动路径带 identity：写入前在页面内再次确认选中行仍是这名学生，避免读图/保存期间页面换行。
      let guardedIdentity = null;
      if (isReview && arg && typeof arg === 'object' && arg.identity) {
        guardedIdentity = reviewIdentityWant(arg.identity);
        if (!guardedIdentity) return { ok: false, code: 'identity-unbound', error: '提交缺少绑定身份，拒绝写入', effect: 'none' };
        const cur = qa('li[name="reMarkTopic"]').find(el => el.classList && el.classList.contains('cur'));
        const hit = reviewPageHasIdentity(guardedIdentity);
        if (!cur || !hit.ok || hit.rowNo !== Number(reviewRowNo(cur))) return { ok: false, code: 'review-selection-changed', error: '提交前网站选中行已不是老师核对的考生，已停止写入',
          guard: 'before-fill', effect: 'none', submitted: false,
          observed: { selectedRow: cur ? reviewRowNo(cur) : '', boundRow: hit.ok ? hit.rowNo : null, identityCheck: hit.ok ? 'ok' : (hit.code || hit.error || 'failed') } };
      }
      try {
        const setter = Object.getOwnPropertyDescriptor(W.HTMLInputElement.prototype, 'value').set;
        setter.call(inp, v);
      } catch (e) { inp.value = v; }
      for (const ev of ['input', 'change', 'blur']) { try { inp.dispatchEvent(new W.Event(ev, { bubbles: true })); } catch (e) {} }
      // 让站点的金额/分数校验先同步到输入值，再点提交；否则偶发读到旧空值并清空输入框。
      await sleep(90);
      refresh();
      let inpNow = questionInput();
      if (!inpNow || String(inpNow.value) !== String(v)) {
        try {
          const setter = Object.getOwnPropertyDescriptor(W.HTMLInputElement.prototype, 'value').set;
          setter.call(inpNow || inp, v);
        } catch (e) { if (inpNow) inpNow.value = v; }
        for (const ev of ['input', 'change', 'blur']) { try { (inpNow || inp).dispatchEvent(new W.Event(ev, { bubbles: true })); } catch (e) {} }
        await sleep(90);
        refresh();
        inpNow = questionInput();
      }
      if (!inpNow || String(inpNow.value) !== String(v)) {
        return { ok: false, error: '智学网得分输入框没有接受本次分数，未提交', effect: 'none' };
      }
      if (guardedIdentity) {
        refresh();
        const curNow = qa('li[name="reMarkTopic"]').find(el => el.classList && el.classList.contains('cur'));
        const hitNow = reviewPageHasIdentity(guardedIdentity);
        if (!curNow || !hitNow.ok || hitNow.rowNo !== Number(reviewRowNo(curNow))) {
          return { ok: false, code: 'review-selection-changed', error: '提交前网站选中行或分数输入发生变化，已停止写入',
            guard: 'after-fill', effect: 'none', submitted: false,
            observed: { selectedRow: curNow ? reviewRowNo(curNow) : '', boundRow: hitNow.ok ? hitNow.rowNo : null,
              identityCheck: hitNow.ok ? 'ok' : (hitNow.code || hitNow.error || 'failed'), inputId: inpNow ? String(inpNow.id || '') : '', inputValue: inpNow ? String(inpNow.value) : null, expectedValue: v } };
        }
      }
      const btn = q('#bnt_save') || qa('button').find(b => txt(b).replace(/\s+/g, '') === '提交分数');
      if (!btn) return { ok: false, error: '未找到智学网「提交分数」按钮', effect: 'none' };
      const qBadBeforeClick = questionGuard(expectedQuestionNo);
      if (qBadBeforeClick) return qBadBeforeClick;
      const beforeSubmitKey = paperKey();
      try { btn.click(); } catch (e) { return { ok: false, error: '点击提交分数失败：' + (e && e.message), effect: 'none' }; }
      // 回评只更新“阅卷记录”这一行的分数，不会像普通阅卷那样自动换到下一张卷。
      // 原逻辑在回评时也套用换卷轮询，点提交后白等 180+700ms；随后 reviewConfirm
      // 本来就会等待异步回读并点“继续重阅”。这里回评只让出很短的一次 DOM 更新，
      // 把后续等待/确认统一交给 reviewConfirm，避免每份多花近 0.9 秒。
      if (isReview) {
        // 不在提交后串行等待固定时间：紧接着的 reviewConfirm 会在同一个连续循环里
        // 同时看确认框、题号、加载状态、学生身份和目标分，连续多次回读一致就结账。
        refresh();
        return { ok: true, done: true, review: true, questionNo: currentQuestionNo(), paperId: markingPaperId(),
          message: qa('.el-message, .el-message-box, .el-notification').map(txt).filter(Boolean).join(' | ') };
      }
      // 提交接口通常在几百毫秒内换卷。旧代码固定等 700ms，再固定复看 250ms，
      // 每份都白等近 1 秒；改为短轮询：换新卷就立刻返回，只有最后一份的任务完成弹窗
      // 需要多等一会并点「继续多阅」。
      await sleep(180);
      refresh();
      // 最后一份交完，智学网会弹「您该题任务量已完成，请选择继续多阅或切换到下一题?」。
      // 这个弹窗会挡住已阅数的异步回写（85/86 停在 85），外层 waitTailSubmitAccepted 等不到
      // readCount 增加（allDone 恒为 false），就会把已经收分的这份判成 unverified，本地卡在未提交。
      // 点「继续多阅」而不是「切换下一题」，留在本页让站点完成收分并刷出 86/86。
      let continuedTaskDone = false;
      // 性能修复：普通一份卷提交后不会弹「任务量已完成」，旧代码却固定轮询8次×200ms，
      // 每份白等1.6秒。提交点击后已让出180ms；只有真出现弹窗才继续尝试点它。
      // 若已看到新卷就立刻返回，不再为不可能出现的弹窗固定等待。
      for (let i = 0; i < 10 && !continuedTaskDone; i++) {
        if (!/任务量已完成|继续多阅|切换到下一题/.test(txt(D.body))) {
          // 网站已经把新卷画出来，就不可能再需要点「继续多阅」，不用再等固定尾延时。
          if (i > 0 && paperKey() && paperKey() !== beforeSubmitKey) break;
          await sleep(70);
          continue;
        }
        const cont = qa('button, a, span, div').filter(n => visible(n) && txt(n) === '继续多阅')
          .sort((a, b) => a.querySelectorAll('*').length - b.querySelectorAll('*').length)[0];
        if (cont) {
          try { cont.click(); continuedTaskDone = true; } catch (e) {}
          await sleep(350);
          refresh();
          break;
        }
        await sleep(70);
      }
      const err = qa('.el-message, .el-message-box, .el-notification').map(txt).filter(Boolean).join(' | ');
      return { ok: true, done: true, questionNo: currentQuestionNo(), paperId: markingPaperId(), message: err, continuedTaskDone };
    }
    if (op === 'waitNext') {
      const paid = arg && typeof arg === 'object' ? arg : {};
      const old = String(paid.oldNo || arg || '');
      const limit = Number(paid.timeout) > 0 ? Number(paid.timeout) : 15000;
      const t0 = Date.now();
      while (Date.now() - t0 < limit) {
        // DOM 已经在页面里了，先查再短暂让出事件循环。旧代码先固定睡 400ms，
        // 所以网站其实 100ms 内换好了也要假装“换卷要 0.5 秒”。
        refresh();
        const id = markingPaperId();
        const key = paperKey();
        if (isMarking() && key && key !== old) return { ok: true, no: key, paperId: id, questionNo: currentQuestionNo() };
        if (!isMarking() && isTaskList()) return { ok: true, allDone: false, no: '', page: 'task-list' };
        await sleep(60);
      }
      return { ok: false, error: '等待智学网换卷超时', current: markingPaperId() };
    }
    if (op === 'goTaskList') {
      refresh();
      if (isTaskList()) {
        const c = readCard();
        return { ok: true, taskList: true, already: true, totalPapers: c.total, readCount: c.readCount, subjectText: c.subjectText, teacherText: c.teacherText };
      }
      if (isMarking()) return { ok: true, taskList: false, already: true, marking: true };
      if (isLogin()) return { ok: false, error: '智学网尚未登录', loginPage: true };
      const topItems = Array.from(document.querySelectorAll('.sub-menu-item, .sub-menu-label, a, button'));
      const target = topItems.find(el => {
        if (clean(el.innerText || el.textContent || '') !== '考试阅卷') return false;
        try { return el.getBoundingClientRect().width > 0 && window.getComputedStyle(el).display !== 'none'; } catch (e) { return false; }
      });
      if (!target) return { ok: false, error: '未找到智学网考试阅卷入口' };
      const clickEl = target.closest('.sub-menu-item') || target;
      try { clickEl.click(); } catch (e) { return { ok: false, error: '点击考试阅卷失败：' + (e && e.message) }; }
      return { ok: true, clicked: true, taskList: false };
    }
    if (op === 'gotoPaper') return { ok: false, error: '智学网按卷号跳转暂未适配' };
    if (op === 'reviewNewestRows') {
      // 智学网新交的答卷固定排在阅卷记录第1页。尾卷只需核对/认领最新行，
      // 不能为了找它把全部页翻一遍；这里仍只读，核验题号与页面稳定后返回首页。
      refresh();
      if (!isMarking()) return { ok: false, error: '智学网当前不在阅卷页，无法读取最新回评记录' };
      const wanted = String((arg && arg.expectedQuestionNo) || '').trim();
      for (let guard = 0; guard < 3; guard++) {
        const ensured = await ensureQuestion(wanted);
        if (!ensured.ok) return ensured;
        if (continueRecheck()) await sleep(250);
        refresh();
      }
      const badQuestion = questionGuard(wanted);
      if (badQuestion) return badQuestion;
      if (!reviewRows().length) {
        const link = q('.nvatool_li4 a') || qa('a,button,li,span').filter(el => visible(el) && clean(txt(el)) === '阅卷记录').map(el => el.closest('a,button,li') || el)[0];
        if (!link) return { ok: false, error: '打不开回评记录：未找到“阅卷记录”按钮' };
        try { link.click(); } catch (e) { return { ok: false, error: '打不开回评记录：' + ((e && e.message) || e) }; }
        for (let i = 0; i < 90 && !reviewRows().length; i++) await sleep(60);
      }
      refresh();
      const box = q('#remarking_box');
      if (!reviewRows().length && !visible(box)) return { ok: false, error: '打不开回评记录：列表未显示' };
      const loading = () => qa('.change_content').some(el => visible(el) && /数据获取中/.test(String(el.textContent || '')));
      const idle = async () => {
        for (let i = 0; i < 250 && loading(); i++) { await sleep(70); refresh(); }
        return !loading();
      };
      if (!(await idle())) return { ok: false, error: '回评记录加载超时，无法核对最新行身份' };
      let snapshot = reviewPageRows();
      if (!snapshot.ok) return snapshot;
      const count = snapshot.totalCount;
      for (let guard = 0; snapshot.page > 1 && guard < 40; guard++) {
        const back = q('#RemarkPrv');
        if (!back) return { ok: false, error: '读取最新回评记录失败：缺少上一页按钮' };
        const from = snapshot.page;
        try { back.click(); } catch (e) { return { ok: false, error: '读取最新回评记录失败：翻页按钮不可用' }; }
        let moved = false;
        for (let i = 0; i < 300; i++) {
          await sleep(60); refresh();
          if (reviewPageNo() !== from) { moved = true; break; }
        }
        if (!moved) return { ok: false, error: '读取最新回评记录失败：仍停在第' + from + '页' };
        if (!(await idle())) return { ok: false, error: '最新回评记录翻页后加载超时' };
        const bad = questionGuard(wanted);
        if (bad) return bad;
        snapshot = reviewPageRows();
        if (!snapshot.ok) return snapshot;
        if (snapshot.totalCount !== count) return { ok: false, error: '读取期间阅卷记录发生变化，请重试' };
      }
      if (snapshot.page !== 1) return { ok: false, error: '未能回到最新回评记录第1页' };
      const rows = (snapshot.rows || []).slice();
      const seen = {};
      for (const r of rows) {
        const key = r.id + '\0' + r.userCode;
        if (!r.id || !r.userCode || !Number.isFinite(Number(r.totalScore))) return { ok: false, error: '最新回评记录含缺少稳定身份的条目' };
        if (seen[key]) return { ok: false, error: '最新回评记录出现重复身份' };
        seen[key] = true;
      }
      const leave = q('#RemarkBack');
      if (leave) {
        try { leave.click(); } catch (e) {}
        for (let i = 0; i < 50 && reviewRows().length; i++) { await sleep(60); refresh(); }
      }
      const after = questionGuard(wanted);
      if (after) return after;
      return { ok: true, totalCount: count, pageRows: rows, questionNo: wanted || currentQuestionNo(), capturedAt: new Date().toISOString() };
    }
    if (op === 'reviewInventory') {
      // 只读盘点所有页。阅卷记录会记住老师上次停留的页码，且1是末尾新增行所在页；
      // 必须先走到最后一页，再逐页回到1页收齐。只从当前页往前翻会漏掉1/2页。
      refresh();
      if (!isMarking()) return { ok: false, error: '智学网当前不在阅卷页，无法盘点回评记录' };
      const expectedQuestionNo = String((arg && arg.expectedQuestionNo) || '').trim();
      // 已经在目标题时不再单独做四轮题号等待；盘点过程中每一页都会继续核对题号，
      // 与下面的加载/翻页观察并行完成，不把题号稳定性再串行付一次时间。
      const ensured0 = (expectedQuestionNo && currentQuestionNo() === expectedQuestionNo)
        ? { ok: true, already: true, questionNo: expectedQuestionNo }
        : await ensureQuestion(expectedQuestionNo);
      if (!ensured0.ok) return ensured0;
      if (continueRecheck()) {
        await sleep(250);
        refresh();
        const ensured1 = await ensureQuestion(expectedQuestionNo);
        if (!ensured1.ok) return ensured1;
      }
      const qBad1 = questionGuard(expectedQuestionNo);
      if (qBad1) return qBad1;
      // 首次交卷前记录数可能为0；盘点必须把“空记录面板已打开”当成合法基线，
      // 不能套用回评定位里“必须看见至少一行”的等待条件。
      if (!reviewRows().length) {
        const link = q('.nvatool_li4 a') ||
          qa('a,button,li,span').filter(el => visible(el) && clean(txt(el)) === '阅卷记录').map(el => el.closest('a,button,li') || el)[0];
        if (!link) return { ok: false, error: '打不开回评记录：未找到“阅卷记录”按钮' };
        try { link.click(); } catch (e) { return { ok: false, error: '打不开回评记录：' + ((e && e.message) || e) }; }
        for (let i = 0; i < 90 && !reviewRows().length; i++) await sleep(60);
      }
      refresh();
      const box = q('#remarking_box');
      if (!reviewRows().length && !visible(box)) return { ok: false, error: '打不开回评记录：列表未显示' };
      const waitIdle = () => {
        refresh();
        return !qa('.change_content').some(el => visible(el) && /数据获取中/.test(String(el.textContent || '')));
      };
      const waitPageIdle = async () => {
        for (let i = 0; i < 250 && !waitIdle(); i++) await sleep(70);
        return waitIdle();
      };
      if (!(await waitPageIdle())) return { ok: false, error: '回评记录加载超时，无法核对身份' };
      const movePage = async (selector, fromPage, label) => {
        const btn = q(selector);
        if (!btn) return { ok: false, error: '盘点回评记录失败：缺少' + label + '按钮' };
        try { btn.click(); } catch (e) { return { ok: false, error: '盘点翻页失败：' + ((e && e.message) || e) }; }
        let moved = false;
        for (let i = 0; i < 300; i++) {
          await sleep(60);
          refresh();
          if (reviewPageNo() !== fromPage) { moved = true; break; }
        }
        if (!moved) return { ok: false, error: '盘点翻页超时：仍停在第' + fromPage + '页' };
        if (!(await waitPageIdle())) return { ok: false, error: '盘点翻页后数据加载超时' };
        const qBad = questionGuard(expectedQuestionNo);
        if (qBad) return qBad;
        return { ok: true };
      };
      const first = reviewPageRows();
      if (!first.ok) return first;
      const pageCount = first.totalPages;
      const count = first.totalCount;
      let pageRows = [];
      // 批量写回可以在盘点后直接在同一页开始倒序处理：此时只向上走到末页一次，
      // 保留回评面板和末页位置；不再像默认只读盘点那样再逐页退回并重开。
      // 默认（未传 keepPanelOpen）仍完整走完并返回第1页/关闭面板，供其它调用方无感复用。
      const keepPanelOpen = !!(arg && arg.keepPanelOpen === true);
      const finishAtLastPage = keepPanelOpen && String((arg && arg.endPage) || '') === 'last';
      if (count > 0) {
        let cur = first;
        if (finishAtLastPage) {
          // 从当前页先往回读到第1页，再一路读到末页；每页只收录一次。
          // 正常批量入口盘点前在第1页，所以只需单程向前翻，不再为了回到首页来回两趟。
          const collectedPages = new Set();
          const collectRows = () => {
            if (cur.totalPages !== pageCount || cur.totalCount !== count) return { ok: false, error: '盘点期间阅卷记录发生变化，请重试' };
            if (!collectedPages.has(cur.page)) {
              collectedPages.add(cur.page);
              for (const r of cur.rows) pageRows.push(r);
            }
            return { ok: true };
          };
          for (let guard = 0; guard < 40 && cur.page > 1; guard++) {
            const got = collectRows();
            if (!got.ok) return got;
            const mv = await movePage('#RemarkPrv', cur.page, '上一页');
            if (!mv.ok) return mv;
            cur = reviewPageRows();
            if (!cur.ok) return cur;
          }
          for (let guard = 0; guard < 40; guard++) {
            const got = collectRows();
            if (!got.ok) return got;
            if (cur.page >= pageCount) break;
            const mv = await movePage('#RemarkNext', cur.page, '下一页');
            if (!mv.ok) return mv;
            cur = reviewPageRows();
            if (!cur.ok) return cur;
          }
          if (cur.page !== pageCount) return { ok: false, error: '盘点未能到达最后一页，结果不完整' };
        } else {
          // 先走到末页；若翻页过程中总页数/总行数被改变，拒绝混用不同快照。
          for (let guard = 0; cur.page < pageCount && guard < 40; guard++) {
            const mv = await movePage('#RemarkNext', cur.page, '下一页');
            if (!mv.ok) return mv;
            cur = reviewPageRows();
            if (!cur.ok) return cur;
            if (cur.totalPages !== pageCount || cur.totalCount !== count) return { ok: false, error: '盘点期间阅卷记录发生变化，请重试' };
          }
          if (cur.page !== pageCount) return { ok: false, error: '盘点未能到达最后一页，结果不完整' };
          for (let guard = 0; guard < 40; guard++) {
            if (cur.totalPages !== pageCount || cur.totalCount !== count) return { ok: false, error: '盘点期间阅卷记录发生变化，请重试' };
            for (const r of cur.rows) pageRows.push(r);
            if (cur.page <= 1) break;
            const mv = await movePage('#RemarkPrv', cur.page, '上一页');
            if (!mv.ok) return mv;
            cur = reviewPageRows();
            if (!cur.ok) return cur;
          }
          if (cur.page !== 1) return { ok: false, error: '盘点回评记录未到达第1页，结果不完整' };
        }
        if (pageRows.length !== count) return { ok: false, error: '回评记录只盘点到 ' + pageRows.length + '/' + count + ' 条，结果不完整' };
      }
      // 智学网偶尔会在分页边界把同一个阅卷行（id、学生、分数都相同）返回两次。
      // 这是同一份答卷的列表重影，不是两份答卷：按较小的行号保留一行，
      // 避免把它误当成“两个写回目标”；若同身份却分数不同，仍必须拒绝。
      const seen = {};
      const uniqueRows = [];
      for (const r of pageRows) {
        const key = r.id + '\0' + r.userCode;
        const prior = seen[key];
        if (prior) {
          if (Math.abs(Number(prior.totalScore) - Number(r.totalScore)) >= 0.001) {
            return { ok: false, error: '回评记录出现重复行身份且分数不一致，无法确定写回目标' };
          }
          // 保留重影行号供采集期把本地每份已阅数对应的流水号唯一落位：
          // 只把“映射到被折叠重影行”的那一份标成重复，不能按去重后的列表顺序整体错位。
          const shadows = (prior.shadowRowNos || []).concat([Number(r.rowNo)]);
          if (Number(r.rowNo) < Number(prior.rowNo)) {
            r.shadowRowNos = shadows.filter(n => n !== Number(r.rowNo)).concat(Number(prior.rowNo));
            const keptAt = uniqueRows.indexOf(prior);
            if (keptAt >= 0) uniqueRows[keptAt] = r;
            seen[key] = r;
          } else {
            prior.shadowRowNos = shadows;
          }
          continue;
        }
        seen[key] = r;
        uniqueRows.push(r);
      }
      pageRows = uniqueRows;
      pageRows.sort((a, b) => a.rowNo - b.rowNo);
      // 盘点不能把老师留在回评/阅卷记录页；正常交卷后的下一份仍在普通阅卷页进行。
      if (!keepPanelOpen) {
        const back = q('#RemarkBack');
        if (back) {
          try { back.click(); } catch (e) {}
          for (let i = 0; i < 50; i++) {
            await sleep(60);
            refresh();
            if (!reviewRows().length) break;
          }
        }
      }
      const qBad2 = questionGuard(expectedQuestionNo);
      if (qBad2) return qBad2;
      return { ok: true, totalCount: pageRows.length, rawTotalCount: count, totalPages: pageCount, rows: pageRows, panelLeftOpen: keepPanelOpen, panelPage: reviewPageNo(),
        questionNo: expectedQuestionNo || currentQuestionNo(), capturedAt: new Date().toISOString() };
    }
    if (op === 'reviewSelect') {
      // arg: { row: 编号, identity?: { id, userCode } }；绑定身份后，行号只用于定位，必须核对身份。
      const rowNo = Number(arg && arg.row);
      if (!Number.isFinite(rowNo) || rowNo < 1) return { ok: false, error: '智学网回评行号无效' };
      const wantIdentity = arg && arg.identity ? reviewIdentityWant(arg.identity) : null;
      if (arg && arg.identity && !wantIdentity) return { ok: false, code: 'identity-unbound', error: '绑定身份不完整，拒绝回评' };
      // 智学网记录表翻页是异步的：页码先变，表格仍可能停在旧数据并显示
      // “数据获取中，请稍后”。必须等加载提示真正消失，否则会点到旧行/旧分数。
      const reviewLoading = () => qa('.change_content').some(el => visible(el) && /数据获取中/.test(String(el.textContent || '')));
      const waitReviewIdle = async (timeoutMs) => {
        const started = Date.now();
        for (;;) {
          refresh();
          if (!reviewLoading()) return true;
          if (Date.now() - started >= timeoutMs) return false;
          await sleep(60);
        }
      };
      refresh();
      if (!isMarking()) return { ok: false, error: '智学网当前不在阅卷页，无法打开回评记录' };
      const expectedQuestionNo = String((arg && arg.expectedQuestionNo) || '').trim();
      // 当前已经是目标题时，题号与下面“选中行/身份/分值/加载完成”的联合观察一起核对；
      // 只有当前确实不在目标题时才走主动切题和切换稳定等待，避免重复串行等待。
      const ensured0 = (expectedQuestionNo && currentQuestionNo() === expectedQuestionNo)
        ? { ok: true, already: true, questionNo: expectedQuestionNo }
        : await ensureQuestion(expectedQuestionNo);
      if (!ensured0.ok) return ensured0;
      // 上一次提交可能停在确认框上。先清掉，再打开/定位记录。
      // 只有真的点掉了「继续重阅」确认框，才需要让出一帧等列表恢复；
      // 常态下每份都白睡100ms没有意义。
      if (continueRecheck()) {
        await sleep(250);
        refresh();
        // 确认框关闭后列表可能异步重绘，只有这一条路径需要再次确认题号稳定。
        const ensured1 = await ensureQuestion(expectedQuestionNo);
        if (!ensured1.ok) return ensured1;
      }
      const qBad1 = questionGuard(expectedQuestionNo);
      if (qBad1) return qBad1;
      if (!(await openReviewPanel())) return { ok: false, error: '打不开回评记录：未找到“阅卷记录”按钮或列表未加载' };
      if (!(await waitReviewIdle(15000))) return { ok: false, error: '回评记录加载超时：仍在“数据获取中”' };
      const targetPage = Math.ceil(rowNo / 10);
      let page = reviewPageNo();
      for (let tries = 0; page !== targetPage && tries < 40; tries++) {
        refresh();
        page = reviewPageNo();
        if (!page) return { ok: false, error: '定位回评记录失败：读不到回评页码' };
        // 翻页后在循环体内重新读取了页码；若刚好到达目标页，必须立即退出循环，
        // 否则下一句会把目标页当成“超过目标页”再点一次上一页，形成来回振荡。
        if (page === targetPage) break;
        const next = page < targetPage;
        const btn = q(next ? '#RemarkNext' : '#RemarkPrv');
        if (!btn) return { ok: false, error: '定位回评记录失败：缺少翻页按钮' };
        try { btn.click(); } catch (e) { return { ok: false, error: '翻页失败：' + (e && e.message) }; }
        let moved = false;
        for (let i = 0; i < 300; i++) {
          await sleep(60);
          refresh();
          if (reviewPageNo() !== page) { moved = true; break; }
        }
        if (!moved) return { ok: false, error: '翻页失败：目标第' + targetPage + '页，仍停在第' + reviewPageNo() + '页' };
        if (!(await waitReviewIdle(20000))) return { ok: false, error: '翻页后数据加载超时：目标第' + targetPage + '页仍在“数据获取中”' };
      }
      if (reviewPageNo() !== targetPage) return { ok: false, error: '翻页失败：没有到达第' + targetPage + '页' };
      if (!(await waitReviewIdle(15000))) return { ok: false, error: '回评记录加载超时：目标第' + targetPage + '页仍在“数据获取中”' };
      const li = await waitReviewRow(rowNo, 10000);
      if (!li) return { ok: false, error: '回评记录第' + targetPage + '页没有编号' + rowNo };
      if (wantIdentity) {
        const checked = reviewPageHasIdentity(wantIdentity);
        if (!checked.ok) return { ok: false, code: checked.code, error: '已绑定的学生在第' + targetPage + '页第' + rowNo + '行不存在：' + checked.error };
        if (checked.rowNo !== rowNo) return { ok: false, code: 'identity-mismatch', error: '回评行号与绑定身份不一致（行号已移动），拒绝提交' };
      }
      const beforeScore = reviewRowScore(li);
      const requireImage = !!(arg && arg.requireImage === true);
      const previousSelected = qa('li[name="reMarkTopic"]').find(el => el.classList && el.classList.contains('cur'));
      const previousImage = q('img.marking-answer-image');
      const alreadyOnTarget = !!(previousSelected && reviewRowNo(previousSelected) === String(rowNo));
      const previousSrc = previousImage ? String(previousImage.currentSrc || previousImage.getAttribute('src') || previousImage.src || '').trim() : '';
      const qBad2 = questionGuard(expectedQuestionNo);
      if (qBad2) return qBad2;
      try { li.click(); } catch (e) { return { ok: false, error: '点击回评记录失败：' + (e && e.message) }; }
      // 点行后，Vue 异步把输入框、当前卷和提交用的行索引一起切换。输入框串值一次
      // 绝不能算就绪：旧版用 `i >= 7` 兜底，约半秒就带着未稳定的选中状态去提交，
      // 真实考试出现过写到邻行、没有落库却先读到旧值。现在只接受连续稳定观察到
      // “选中行=目标行，输入值=该行原分”，绝不降级放行。
      // 普通定位沿用约0.7秒的界面稳定门槛；回写后的最终回读由主进程显式要求≥2.1秒，
      // 不能用提交确认框的短暂乐观值给最终结账背书。
      const requestedStableMs = Number(arg && arg.stableMs);
      const stableTargetMs = Number.isFinite(requestedStableMs) && requestedStableMs >= 700
        ? Math.min(10000, requestedStableMs) : 700;
      // 联合观察：题号、选中行、绑定身份、输入值、回评列表加载状态在同一次循环里同时核对。
      // 从第一次全部满足的时刻计时，连续保持满窗口才提交；任何一项抖动都清零重来。
      let readySince = 0;
      for (let i = 0; i < 250; i++) {
        await sleep(70);
        refresh();
        if (expectedQuestionNo && currentQuestionNo() !== expectedQuestionNo) {
          return questionGuard(expectedQuestionNo) || { ok: false, code: 'question-mismatch', error: '选中过程中题号发生变化，未提交' };
        }
        const current = qa('li[name="reMarkTopic"]').find(el => el.classList && el.classList.contains('cur'));
        const input = qa('input[id^="txt_marking_"]').find(visible) || q('input[id^="txt_marking_"]');
        const selected = !!(current && reviewRowNo(current) === String(rowNo) && input);
        const rowScore = selected ? reviewRowScore(current) : null;
        const inputScore = selected ? Number(String(input.value == null ? '' : input.value).trim()) : NaN;
        const valueMatches = selected && rowScore != null && Number.isFinite(inputScore) && Math.abs(inputScore - Number(rowScore)) < 0.001;
        const identityMatches = !wantIdentity || (selected && reviewPageHasIdentity(wantIdentity).rowNo === rowNo);
        const answerImage = q('img.marking-answer-image');
        const answerSrc = answerImage ? String(answerImage.currentSrc || answerImage.getAttribute('src') || answerImage.src || '').trim() : '';
        // 手动看原卷必须确认图片已经加载，且切换到另一行后地址确实换成该行图片，绝不沿用旧图作身份证据。
        const imageReady = !requireImage || !!(selected && answerImage && answerImage.complete && Number(answerImage.naturalWidth) > 0
          && answerSrc && (alreadyOnTarget || answerSrc !== previousSrc));
        const readyForFinal = valueMatches && identityMatches && !reviewLoading() && imageReady;
        if (readyForFinal) {
          if (!readySince) readySince = Date.now();
        } else readySince = 0;
        const stableMs = readySince ? Date.now() - readySince : 0;
        if (readyForFinal && stableMs >= stableTargetMs) {
          return { ok: true, row: rowNo, page: targetPage, questionNo: currentQuestionNo(),
            beforeScore: beforeScore, currentScore: reviewRowScore(current),
            inputId: String(input.id || ''), scoreStable: true, stableMs,
            imageUrl: answerSrc || undefined,
            boundIdentity: wantIdentity || undefined };
        }
      }
      return { ok: false, error: '定位回评记录失败：点击第' + rowNo + '行后选中状态/分数输入未稳定，未提交' };
    }
    if (op === 'reviewImage') {
      // 老师核对原卷专用：只读取当前已按稳定身份选中那一行的原卷地址，不提交分数。
      // 调用方必须先成功执行 reviewSelect(row, identity)，这里再次核对选中行仍是同一身份。
      const wantIdentity = reviewIdentityWant(arg && arg.identity);
      if (!wantIdentity) return { ok: false, code: 'identity-unbound', error: '查看原卷缺少绑定身份' };
      for (let i = 0; i < 160; i++) {
        refresh();
        const current = qa('li[name="reMarkTopic"]').find(el => el.classList && el.classList.contains('cur'));
        const input = qa('input[id^="txt_marking_"]').find(visible) || q('input[id^="txt_marking_"]');
        const rowNow = current ? reviewRowNo(current) : '';
        const checked = rowNow ? reviewPageHasIdentity(wantIdentity) : { ok: false };
        const img = q('img.marking-answer-image');
        const src = img ? String(img.currentSrc || img.getAttribute('src') || img.src || '').trim() : '';
        if (checked.ok && checked.rowNo === Number(rowNow) && input && src && img.complete && Number(img.naturalWidth) > 0) {
          return { ok: true, imageUrl: src, row: checked.rowNo, page: checked.page, score: reviewRowScore(current),
            naturalWidth: Number(img.naturalWidth) || 0, naturalHeight: Number(img.naturalHeight) || 0,
            identity: wantIdentity };
        }
        await sleep(60);
      }
      return { ok: false, code: 'review-image-unavailable', error: '已定位到考生，但原卷图片尚未显示或选中行发生变化' };
    }
    if (op === 'reviewConfirm') {
      // arg: { row: 编号, score: 期望在列表回读到的分数, identity: { id, userCode } }
      const rowNo = Number(arg && arg.row);
      const want = Number(arg && arg.score);
      if (!Number.isFinite(rowNo) || !Number.isFinite(want)) return { ok: false, error: '智学网回评确认参数无效' };
      const wantIdentity = reviewIdentityWant(arg && arg.identity);
      if (!wantIdentity) return { ok: false, code: 'identity-unbound', error: '回评确认缺少绑定身份，拒绝据旧行号判成功' };
      const expectedQuestionNo = String((arg && arg.expectedQuestionNo) || '').trim();
      const qBad0 = questionGuard(expectedQuestionNo);
      if (qBad0) return qBad0;
      // 提交后网站有时先弹确认框；一旦出现就点“继续重阅”，然后再读回列表分数。
      // 网站会先乐观改写列表再等待服务端结果，旧版第一次读到目标值就结账，真实出现过
      // “本地记为成功、网站后来回到 0/旧分”。不固定等 2 秒：加载已结束、绑定身份定位到的
      // 当前行仍显示目标分，并且连续两次轮询（约 140ms）都一致才确认；任何抖动立即重来。
      const holdMs = 140;
      const requestedTimeoutMs = Number(arg && arg.timeoutMs);
      const confirmTimeoutMs = Number.isFinite(requestedTimeoutMs)
        ? Math.max(6000, Math.min(30000, requestedTimeoutMs))
        : 25200;
      const confirmStartedAt = Date.now();
      let matchedAt = 0;
      let lastGot = null;
      while (Date.now() - confirmStartedAt < confirmTimeoutMs) {
        refresh();
        continueRecheck();
        if (expectedQuestionNo && currentQuestionNo() !== expectedQuestionNo) {
          return questionGuard(expectedQuestionNo) || { ok: false, code: 'question-mismatch', error: '确认回读时题号发生变化，不能记为成功' };
        }
        const loading = qa('.change_content').some(el => visible(el) && /数据获取中/.test(String(el.textContent || '')));
        const identityHere = reviewPageHasIdentity(wantIdentity);
        if (!identityHere.ok) { matchedAt = 0; lastGot = null; await sleep(70); continue; }
        // 提交后列表可能因新收录/排序变化而把同一学生移到本页另一个行号。
        // 以稳定身份找到当前行，不能用提交前的旧 rowNo 否定目标已落分；
        // 若学生被挤到其他页，这里暂不确认，主进程随后会全量盘点并重新打开回读。
        const liveRowNo = identityHere.rowNo;
        const li = reviewRows().find(el => reviewRowNo(el) === String(liveRowNo));
        const got = reviewRowScore(li);
        lastGot = got == null ? null : got;
        if (!loading && got != null && Math.abs(got - want) < 0.001) {
          if (!matchedAt) matchedAt = Date.now();
          if (Date.now() - matchedAt >= holdMs) {
            refresh();
            if (expectedQuestionNo && currentQuestionNo() !== expectedQuestionNo) {
              return questionGuard(expectedQuestionNo) || { ok: false, code: 'question-mismatch', error: '分数字样稳定时题号发生变化，不能记为成功' };
            }
            return { ok: true, row: liveRowNo, requestedRow: rowNo, score: got, stableMs: Date.now() - matchedAt, questionNo: currentQuestionNo() };
          }
        } else matchedAt = 0;
        await sleep(70);
      }
      refresh();
      const lastHere = reviewPageHasIdentity(wantIdentity);
      const lastRowNo = lastHere.ok ? lastHere.rowNo : rowNo;
      const li = reviewRows().find(el => reviewRowNo(el) === String(lastRowNo));
      const got = reviewRowScore(li) ?? lastGot;
      return { ok: false, error: '回评后在 ' + Math.round(confirmTimeoutMs / 100) / 10 + ' 秒内未能回读到连续一致的目标分数 ' + want + '，当前 ' + (got == null ? '未知' : got) + '（未记为成功）', row: lastRowNo, currentScore: got, timeoutMs: confirmTimeoutMs };
    }
    if (op === 'reviewClose') {
      refresh();
      const back = q('#RemarkBack');
      if (!back || (!reviewRows().length && !visible(back))) return { ok: true, already: true };
      try { back.click(); } catch (e) { return { ok: false, error: '退出回评记录失败：' + (e && e.message) }; }
      for (let i = 0; i < 30; i++) {
        await sleep(60);
        refresh();
        if (!reviewRows().length) return { ok: true, closed: true };
      }
      return { ok: false, error: '退出回评记录超时：仍停在阅卷记录面板' };
    }
    return { ok: false, error: '未知智学网页面操作：' + op };
  }

  function code(op, arg) {
    return '(' + pageOp.toString() + ')(' + JSON.stringify(String(op)) + ', ' + JSON.stringify(arg === undefined ? null : arg) + ')';
  }

  return {
    id: 'zhixue',
    name: '智学网',
    match(url) {
      try { return /(^|\.)zhixue\.com$/i.test(new URL(String(url || '')).hostname); } catch (e) { return false; }
    },
    login: {
      needsTeacherVerify: true,
      userSelector: '#txtUserName',
      passSelector: '#txtPassword',
      submitSelector: '#signup_button'
    },
    code,
    pageOp
  };
});
