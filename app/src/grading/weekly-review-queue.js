/* 周测父任务的统一核对队列（纯模块，主进程与渲染层均可加载）。
 * 三题的待老师给分、二评待确认、抽检、尾卷只在父任务出一张清单；
 * 记录仍归各子会话所有，每条附带 ownerId 供主进程按作用域读写，绝不改题目的账本/记录。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./weekly-mode.js'));
  else root.WeeklyReviewQueue = factory(root.WeeklyMode);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (WeeklyMode) {
  'use strict';
  const LABELS = { hard: '待给分', recheck: '二评待确认', audit: '待抽检', tail: '待核尾卷' };
  function txt(v) { return String(v == null ? '' : v).trim(); }
  function isTeacherScored(r) {
    const source = String((r && r.source) || '');
    return /^教师/.test(source) || source === '老师直接判尾卷';
  }
  // 与主进程 buildView 的 pendingJudgementRecs 完全同口径；不动尾卷/抽检占位。
  function isPendingHard(r) {
    return !!(r && !isPendingTail(r) && !isTeacherScored(r)
      && (r.offlineState === 'undecided' || r.offlineState === 'hard-review'
        || (r.offlineState === 'graded' && r.hard && r.score == null)));
  }
  // 二评待确认：与普通模式 openBlockerReview / openUndecidedReview 同口径。
  // 未确认的 reviewed/教师回评也要进二评，不能因为来源是教师就漏掉；已确认(allReviewed)移出。
  // 纯离线判不了（isPendingHard）由 hard 接管，避免同一卷在两张清单重复出现。
  function isPendingRecheck(r) {
    if (!r || isPendingTail(r) || isPendingHard(r) || r.allReviewed) return false;
    return r.needsRecheck === true || r.recheckState === 'undecided'
      || r.recheckState === 'third-pending' || r.recheckState === 'teacher-confirm';
  }
  function isPendingAudit(r) {
    // 与主进程 buildView.auditPool 同口径：看卷/确认后都会写 allReviewed 或 reviewedAt。
    return !!(r && r.auditSampled && !r.allReviewed && !r.reviewedAt && r.no);
  }
  function isPendingTail(r) {
    // 与看板「难卷」共用同一判据：待核尾卷只归尾卷，不能同时进难卷/二评清单。
    return WeeklyMode.isPendingTailRecord(r);
  }
  function childQuestionNo(child, link) {
    const q = txt((link && link.questionNo) || child && child.weeklyQuestionNo);
    if (q) return q.replace(/^第|题$/g, '');
    const cfg = (child && child.config) || {};
    return txt(cfg.questionNo || cfg.taskLabel).replace(/^第|题$/g, '');
  }
  /**
   * @param {{parentId?:string, children?:Array, now?:string, allRecords?:boolean, questionNo?:string}} input
   * @returns {{ok:boolean,parentId:string,records:Array,counts:Object,queues:Object,byQuestion:Array}}
   */
  function buildSnapshot(input) {
    const o = input && typeof input === 'object' ? input : {};
    const parentId = txt(o.parentId);
    const seen = new Set();
    const records = [];
    const queues = { hard: [], recheck: [], audit: [], tail: [] };
    const byQuestionSeen = new Map();
    const allRecords = o.allRecords === true;
    const wantedQuestion = txt(o.questionNo);
    const children = (Array.isArray(o.children) ? o.children : []).filter(Boolean);
    for (const child of children) {
      let link = null;
      try { link = WeeklyMode && typeof WeeklyMode.weeklyParentOf === 'function' ? WeeklyMode.weeklyParentOf(child) : null; } catch (e) {}
      if (!link || txt(link.parentId) !== parentId) continue;
      const questionNo = childQuestionNo(child, link);
      const questionKey = txt(link.questionKey || (WeeklyMode && WeeklyMode.questionKey ? WeeklyMode.questionKey(link.questionNo || questionNo) : '') || questionNo);
      if (allRecords && wantedQuestion && txt(questionNo) !== wantedQuestion) continue;
      const cfg = child.config || {};
      const off = cfg.offline || {};
      const fullScore = Number(off.maxScore || cfg.maxScore || cfg.fullScore || 0);
      const scoreStep = Number(off.scoreStep || cfg.scoreStep || 1) || 1;
      if (questionNo || questionKey) {
        if (!byQuestionSeen.has(questionKey)) {
          byQuestionSeen.set(questionKey, { ownerId: txt(child.id), questionNo, questionKey, fullScore, scoreStep, title: txt((cfg.taskLabel || cfg.title || '')) });
        }
      }
      const list = Array.isArray(child.records) ? child.records : [];
      for (let i = 0; i < list.length; i++) {
        const r = list[i];
        if (!r || !r.no) continue;
        const no = txt(r.no);
        const tags = [];
        if (isPendingTail(r)) tags.push('tail');
        else {
          if (isPendingHard(r)) tags.push('hard');
          if (isPendingRecheck(r)) tags.push('recheck');
          if (isPendingAudit(r)) tags.push('audit');
        }
        // 题号只在单题内唯一；周测不同题可能都出现 no=1，不能按裸题号去重。
        const key = txt(child.id) + '\n' + no;
        // 辅助批阅（全部记录）不依赖审核队列标签；已写回/已核对/零分卷也必须能被老师回看。
        if ((!tags.length && !allRecords) || seen.has(key)) continue;
        seen.add(key);
        // 只给队列中确实要老师处理的记录；去掉内嵌大图字段，图片由 session-image(ownerId) 按需读磁盘。
        const copy = Object.assign({}, r, {
          no, weeklyOwnerId: txt(child.id), weeklyOwnerQuestionNo: questionNo, weeklyOwnerQuestionKey: questionKey,
          weeklyFullScore: fullScore, weeklyScoreStep: scoreStep, reviewQueues: tags.slice(),
          weeklyRecordMode: allRecords ? 'all' : 'pending'
        });
        delete copy.image; delete copy.imageStamp;
        records.push(copy);
        for (const tag of tags) queues[tag].push(no);
      }
    }
    records.sort((a, b) => {
      const qa = Number(a.weeklyOwnerQuestionNo) || 0, qb = Number(b.weeklyOwnerQuestionNo) || 0;
      if (qa !== qb) return qa - qb;
      return Number(a.createdAt || a.offlineAt || 0) - Number(b.createdAt || b.offlineAt || 0);
    });
    const counts = { total: allRecords ? records.length : records.filter(r => r.weeklyRecordMode !== 'all').length };
    for (const k of Object.keys(queues)) counts[k] = queues[k].length;
    return { ok: true, parentId, generatedAt: txt(o.now) || new Date().toISOString(), labels: LABELS, counts, queues, records, byQuestion: Array.from(byQuestionSeen.values()) };
  }
  return { LABELS, isTeacherScored, isPendingHard, isPendingRecheck, isPendingAudit, isPendingTail, buildSnapshot };
});
