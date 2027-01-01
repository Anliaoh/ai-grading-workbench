(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WeeklyMode = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function cleanText(value) { return String(value == null ? '' : value).trim(); }
  function questionKey(value) { return cleanText(value).replace(/^第/, '').replace(/题$/, '').replace(/\s+/g, ''); }
  // 子会话归属：childConfigForQuestion 把它写在 config.weeklyParent（session-new 只落 config），
  // 老数据/测试夹具可能放在会话顶层，两处都认，避免真实子会话在聚合与恢复时被漏掉。
  function weeklyParentOf(session) {
    const pick = v => (v && typeof v === 'object' && cleanText(v.parentId)) ? v : null;
    return pick(session && session.weeklyParent) || pick(session && session.config && session.config.weeklyParent);
  }
  // 已取得、还没直判提交的尾卷走老师逐份定分通道，不占“难卷(undecided)”名额。
  // 已交的直判尾卷会留 tailDirect/tailConfirm 供审计，但不再是待办。
  function isPendingTailRecord(r) {
    if (!r || r.allReviewed === true || !r.no) return false;
    if (r.siteSubmitted === true || r.siteSubmitState === 'submitted' || r.offlineState === 'rescored') return false;
    return !!(r.tailPred || r.tailDirect || r.tailConfirm);
  }

  // 周测不是把同一场的多题压进一套标准，而是同场多道彼此独立的题。
  // 这里只保存调度必需的结构；材料原文仍由调用方按题保存，不能共用一份评分标准。
  // 周测的「通用设置」只有一份末尾留尾数，所有题必须按同一个值收集。
  // 新配置存 raw.keepTail；老配置没有该字段时，各题值相同的可无损迁移，
  // 各题值不同的仍保留旧口径，等老师在界面保存一次后统一。
  function normalizeWeeklyConfig(raw, commonKeepTail) {
    raw = raw && typeof raw === 'object' ? raw : {};
    const tailInput = commonKeepTail !== undefined ? commonKeepTail : raw.keepTail;
    const hasSharedTail = tailInput !== undefined && tailInput !== null && tailInput !== ''
      && Number.isFinite(Number(tailInput));
    const explicitTail = hasSharedTail ? Math.max(0, Math.floor(Number(tailInput))) : null;
    if (!raw.enabled) return { ok: true, enabled: false, questions: [], keepTail: explicitTail };
    const source = Array.isArray(raw.questions) ? raw.questions : [];
    let sharedTail = explicitTail;
    if (sharedTail == null && source.length) {
      const tails = source.map(q => Math.max(0, Math.floor(Number(q && q.keepTail) || 0)));
      if (tails.every(n => n === tails[0])) sharedTail = tails[0];
    }
    const questions = [];
    const seen = new Set();
    for (let i = 0; i < source.length; i++) {
      const q = source[i] || {};
      const no = questionKey(q.no != null ? q.no : q.selectedTaskNo);
      const key = questionKey(q.key || no);
      if (!no || !key) return { ok: false, error: `周测第${i + 1}项缺少题号` };
      if (seen.has(key)) return { ok: false, error: `周测题号重复：${no}` };
      seen.add(key);
      const total = Math.max(0, Math.floor(Number(q.totalPapers) || 0));
      const keepTail = sharedTail == null ? Math.max(0, Math.floor(Number(q.keepTail) || 0)) : sharedTail;
      // 已人工确认并从本地移除的重影/重复收集记录。它们不在网站唯一学生名单里，
      // 不能继续拉低已收进度或让父任务永远停在“待收集 1”；仅减本题有效目标，不改原始任务量。
      const dedupeDrops = Math.max(0, Math.floor(Number(q.dedupeDrops) || 0));
      questions.push({
        key, no,
        title: cleanText(q.title) || `第${no}题`,
        totalPapers: total,
        keepTail,
        ...(dedupeDrops > 0 ? { dedupeDrops } : {}),
        fullScore: q.fullScore == null || q.fullScore === '' ? null : Number(q.fullScore),
        rubric: cleanText(q.rubric),
        answer: cleanText(q.answer),
        original: cleanText(q.original),
        originalFiles: Array.isArray(q.originalFiles) ? q.originalFiles.slice() : [],
        answerFiles: Array.isArray(q.answerFiles) ? q.answerFiles.slice() : [],
        rubricFiles: Array.isArray(q.rubricFiles) ? q.rubricFiles.slice() : [],
        materials: cleanMaterials(q.materials),
        // 材料/标准版本号：可选的空串表示“未登记版本”，老配置和旧数据不受影响。
        materialsVersion: cleanText(q.materialsVersion),
        standardVersion: cleanText(q.standardVersion)
      });
    }
    if (questions.length < 2) return { ok: false, error: '周测至少需要两道题' };
    if (questions.length > 8) return { ok: false, error: '周测最多支持8道题' };
    return { ok: true, enabled: true, questions, keepTail: sharedTail };
  }

  function paperQuestionKey(record, questions) {
    const title = cleanText(record && record.paperTitle);
    for (const q of questions) if (title === q.title || questionKey(title) === questionKey(q.no)) return q.key;
    return '';
  }

  function textValue(value) { return typeof value === 'string' ? value : ''; }
  function fileList(value) {
    return Array.isArray(value) ? value.map(f => (typeof f === 'string' ? { name: f, path: f } : (f && typeof f === 'object' ? { ...f } : null))).filter(Boolean) : [];
  }
  // 每道题的题目、参考答案、评分细则分别复制到单题会话自己的 materials。
  // 不能把周测总材料或上一题的 rubric 带进下一题；文件对象也按值复制，避免原对象被后续解析污染。
  function materialSection(text, files) {
    return { text: textValue(text), files: fileList(files) };
  }
  function cleanMaterials(value) {
    const raw = value && typeof value === 'object' ? value : {};
    return {
      original: materialSection(raw.original && raw.original.text, raw.original && raw.original.files),
      answer: materialSection(raw.answer && raw.answer.text, raw.answer && raw.answer.files),
      rubric: materialSection(raw.rubric && raw.rubric.text, raw.rubric && raw.rubric.files)
    };
  }
  // 周测每道题的满分可以不同（例如生物周测第18题11分、第20题13分），
  // 子会话必须继承本题 fullScore，不能沿用父配置当前选中题的 maxScore。
  function childQuestionMaxScore(parent, q) {
    const own = q && q.fullScore != null && q.fullScore !== '' ? Number(q.fullScore) : NaN;
    if (Number.isFinite(own) && own > 0) return own;
    const fallback = parent && parent.maxScore != null && parent.maxScore !== '' ? Number(parent.maxScore) : NaN;
    return Number.isFinite(fallback) && fallback > 0 ? fallback : null;
  }
  function childConfigForQuestion(parentCfg, rawQuestion, parentId) {
    const parent = parentCfg && typeof parentCfg === 'object' ? parentCfg : {};
    const raw = rawQuestion && typeof rawQuestion === 'object' ? rawQuestion : {};
    // 只校验这一题，允许配置里先保存一道题；运行完整周测仍由 normalizeWeeklyConfig 要求 >=2 题。
    const probe = normalizeWeeklyConfig({ enabled: true, questions: [{ ...raw }, { no: '__weekly_probe__' }] });
    if (!probe.ok) return probe;
    const q = probe.questions[0];
    const supplied = raw.materials && typeof raw.materials === 'object' ? raw.materials : {};
    const original = materialSection(q.original || supplied.original && supplied.original.text, q.originalFiles.length ? q.originalFiles : supplied.original && supplied.original.files);
    const answer = materialSection(q.answer || supplied.answer && supplied.answer.text, q.answerFiles.length ? q.answerFiles : supplied.answer && supplied.answer.files);
    const rubric = materialSection(q.rubric || supplied.rubric && supplied.rubric.text, q.rubricFiles.length ? q.rubricFiles : supplied.rubric && supplied.rubric.files);
    const allFiles = [...original.files, ...answer.files, ...rubric.files];
    // 份数缺失不能继承主任务的合计份数（那会把五题合计当成这一题的份数）。
    const total = q.totalPapers;
    if (!(total > 0)) return { ok: false, error: `周测第${q.no}题缺少全卷份数` };
    // 新周测把通用留尾数保存在父配置 weekly.keepTail；子会话沿用父的统一值。
    // 兼容旧测试/旧配置：父没有 shared keepTail 时仍按本题值。
    const parentTail = parent.weekly && typeof parent.weekly === 'object'
      && parent.weekly.keepTail !== undefined && parent.weekly.keepTail !== null
      && parent.weekly.keepTail !== '' && Number.isFinite(Number(parent.weekly.keepTail))
      ? Number(parent.weekly.keepTail) : null;
    const keepTail = Math.min(total, Math.max(0, parentTail == null ? (Number(q.keepTail) || 0) : parentTail));
    const maxScore = childQuestionMaxScore(parent, q);
    return {
      ok: true,
      config: {
        ...parent,
        selectedTaskNo: q.no,
        maxScore: maxScore == null ? parent.maxScore : maxScore,
        assignment: [{ no: q.no, title: q.title, fullScore: maxScore == null ? (q.fullScore == null ? 0 : q.fullScore) : maxScore }],
        assignmentConfirmed: true,
        totalPapers: total,
        totalPinned: total > 0,
        materials: {
          all: { text: '', files: allFiles },
          original, answer, rubric
        },
        rubric: rubric.text,
        offline: { ...(parent.offline && typeof parent.offline === 'object' ? parent.offline : {}), enabled: true, collectFirst: true, keepTail },
        weekly: { enabled: false, questions: [] },
        weeklyParent: childWeeklyParent(q, parentId)
      }
    };
  }
  // 已存在的旧周测子会话可能继承了父任务当前选中题的满分（历史缺陷：全部写成12）。
  // 按父任务当前题目配置纠正子会话自己的 maxScore 与 assignment 满分；只改分值，不动答卷/账本。
  function applyChildQuestionScale(parentCfg, child) {
    if (!child || typeof child !== 'object') return { ok: false, code: 'child-missing' };
    const link = weeklyParentOf(child);
    if (!link) return { ok: false, code: 'not-weekly-child' };
    const norm = normalizeWeeklyConfig(parentCfg && parentCfg.weekly);
    if (!norm.ok || !norm.enabled) return { ok: false, code: 'parent-weekly-invalid' };
    const wantKey = questionKey(link.questionKey || link.questionNo || '');
    const q = norm.questions.find(item => questionKey(item.key) === wantKey || questionKey(item.no) === wantKey);
    if (!q) return { ok: false, code: 'question-not-found' };
    const want = q.fullScore != null && q.fullScore !== '' ? Number(q.fullScore) : NaN;
    if (!(Number.isFinite(want) && want > 0)) return { ok: false, code: 'question-full-score-missing' };
    const cfg = child.config;
    if (!cfg || typeof cfg !== 'object') return { ok: false, code: 'child-config-missing' };
    const oldAssign = Array.isArray(cfg.assignment) ? cfg.assignment : [];
    const oldFirst = oldAssign[0] && typeof oldAssign[0] === 'object' ? oldAssign[0] : {};
    const nextAssign = [{ ...oldFirst, no: q.no, title: oldFirst.title || q.title || `第${q.no}题`, fullScore: want }];
    const changed = Number(cfg.maxScore) !== want || JSON.stringify(oldAssign) !== JSON.stringify(nextAssign);
    if (changed) {
      child.config = { ...cfg, maxScore: want, assignment: nextAssign, assignmentConfirmed: true };
    }
    return { ok: true, changed, maxScore: want, previousMaxScore: Number(cfg.maxScore) || null, no: q.no };
  }

  // 子会话出生时把本题的材料/标准版本快照写进归属链接；没登记版本的题不写这两个键，
  // 保持旧子会话 weeklyParent 三项形状不变（既有导出包/测试的 JSON 口径）。
  function childWeeklyParent(question, parentId) {
    const link = { parentId: cleanText(parentId), questionKey: question.key, questionNo: question.no };
    if (cleanText(question.materialsVersion)) link.materialsVersion = cleanText(question.materialsVersion);
    if (cleanText(question.standardVersion)) link.standardVersion = cleanText(question.standardVersion);
    return link;
  }

  // 改版门槛：子会话出生时记下的材料/标准版本必须与父任务当前配置完全一致。
  // 任一侧有版本而另一侧没有（旧子会话未登记版本/父任务清掉版本）也视为不一致；
  // 两侧都未登记版本时保持旧行为，老数据不受影响。返回 null 表示可复用，否则返回差异列表。
  function weeklyVersionConflict(question, link) {
    const q = question && typeof question === 'object' ? question : {};
    const l = link && typeof link === 'object' ? link : {};
    const pairs = [
      ['materialsVersion', cleanText(q.materialsVersion), cleanText(l.materialsVersion)],
      ['standardVersion', cleanText(q.standardVersion), cleanText(l.standardVersion)]
    ];
    const conflicts = [];
    for (const [field, configured, recorded] of pairs) {
      if (configured !== recorded) conflicts.push({ field, configured, recorded });
    }
    return conflicts.length ? conflicts : null;
  }

  // 过卷接到一份新原卷时先落在所属题；没有可识别题目标题的卷不能塞进任意一路。
  function admitPaper(question, record) {
    if (!question || !record) return { ok: false, code: 'missing' };
    const ownKey = questionKey(question.key);
    const already = questionKey(record.paperKey || '');
    if (already) {
      if (already !== ownKey) return { ok: false, code: 'question-mismatch' };
      return { ok: true, record: { ...record, paperKey: question.key } };
    }
    if (!paperQuestionKey(record, [question])) return { ok: false, code: 'paper-title-missing-or-unknown' };
    return { ok: true, record: { ...record, paperKey: question.key } };
  }

  // 给写回层的最后一道纯校验：带着别题 key 的结果必须被拒绝，不能只靠队列分路。
  function toWriteback(question, record, result) {
    const routed = routeResult(question, record, result);
    if (!routed.ok) return routed;
    return { ok: true, questionKey: routed.questionKey, questionNo: question.no, payload: { no: routed.no, score: routed.score } };
  }

  // 每道题必须有自己的已收总数和留尾线。不能拿五题合计套用单一 keepTail。
  function collectionState(question, records) {
    const list = (Array.isArray(records) ? records : []).filter(r => r && questionKey(r.paperKey || '') === questionKey(question.key));
    const collected = new Set();
    let read = 0;
    for (const r of list) {
      // 已过卷是历史事实，不能拿网站当前提交状态反推：老师定分后记录会从 submitted 变成
      // unknown/graded，等待自动写回。若此时不算已收，父任务会倒退回“过卷中”，甚至卡住。
      // 实站过卷留下 collectCount 对象（preparedAt/readCount/confirmedAt）；老记录可能是数字 collectCount。
      const progress = r.collectCount && typeof r.collectCount === 'object' ? r.collectCount : null;
      const collectNo = Number(progress ? progress.readCount : r.collectCount);
      const confirmed = !!(progress && progress.confirmedAt);
      if (r.siteSubmitState === 'submitted' || r.siteSubmitted === true || confirmed || (Number.isFinite(collectNo) && collectNo > 0)) collected.add(String(r.no || ''));
      if (Number.isFinite(collectNo)) read = Math.max(read, collectNo);
    }
    const total = Math.max(0, Number(question.totalPapers) || 0);
    const keepTail = Math.min(total, Math.max(0, Number(question.keepTail) || 0));
    const dedupeDrops = Math.min(Math.max(0, total - keepTail), Math.max(0, Math.floor(Number(question.dedupeDrops) || 0)));
    // 留尾是“尚未提交的最后 keepTail 份”；实际已提交数不能越过 total-keepTail。
    const target = Math.max(0, total - keepTail - dedupeDrops);
    return { collected: collected.size, read, total, keepTail, ...(dedupeDrops > 0 ? { dedupeDrops } : {}), target, ready: collected.size >= target && target > 0 };
  }

  // 一条结果只能由其题目的标准解释。题号缺失/不符、卷号不属于该题都会拒绝，
  // 而不是退回旧的一题路径或把分数写到同场另一道题。
  function routeResult(question, record, result) {
    if (!question || !record || !result) return { ok: false, code: 'missing' };
    if (!questionKey(question.key) || questionKey(record.paperKey || '') !== questionKey(question.key)) return { ok: false, code: 'question-mismatch' };
    if (!record.no || cleanText(result.no) !== cleanText(record.no)) return { ok: false, code: 'paper-mismatch' };
    const score = Number(result.score);
    const fullScore = question.fullScore == null ? null : Number(question.fullScore);
    if (!Number.isFinite(score) || score < 0 || (fullScore != null && score > fullScore)) return { ok: false, code: 'score-out-of-range' };
    return { ok: true, questionKey: question.key, no: String(record.no), score };
  }

  // 周测按题分路：一题一路，第 i 题固定映射 i+1；每路独立总数与留尾。
  function buildWeeklyPlan(raw, records) {
    const cfg = normalizeWeeklyConfig(raw);
    if (!cfg.ok) return cfg;
    if (!cfg.enabled) return cfg;
    return { ok: true, enabled: true, lanes: cfg.questions.map((q, i) => ({ lane: i + 1, question: q, ...collectionState(q, records) })) };
  }

  // 周测看板：进度只认带所属题 key 的记录；一题的评分/写回绝不能计入另一题。
  function summarizeWeekly(raw, records) {
    const plan = buildWeeklyPlan(raw, records);
    if (!plan.ok || !plan.enabled) return plan;
    const list = Array.isArray(records) ? records : [];
    let scoreSum = 0;
    let writtenScoreSum = 0;
    let writtenScoreCount = 0;
    let enteredScoreSum = 0;
    let enteredScoreCount = 0;
    let undecided = 0;
    // 周测父页的均分按“一名学生五道题的总分”统计，不能把五道题的得分混在一起
    // 当一个均分（那只是单题均分）。跨题只认网站绑定的学生身份；缺题、身份缺失
    // 或同题出现多条矛盾绑定的学生不参与总分均分，绝不靠卷号/顺序猜人。
    const questionRecords = new Map();
    const lanes = plan.lanes.map(({ lane, question, ...state }) => {
      const own = list.filter(r => r && questionKey(r.paperKey || '') === questionKey(question.key));
      questionRecords.set(questionKey(question.key), own);
      const siteConfirmed = r => !!(r.offlineProof && (r.offlineProof.kind === 'writeback' || r.offlineProof.kind === 'tail-direct'));
      const written = own.filter(r => r.offlineState === 'rescored' && siteConfirmed(r)).length;
      const scored = own.filter(r => (r.offlineState === 'graded' || r.offlineState === 'rescored') && Number.isFinite(Number(r.offlineScore))).length;
      const pending = own.filter(r => r.offlineState === 'graded').length;
      const tailReserved = own.filter(r => r.siteSubmitState !== 'submitted').length;
      // 父任务沿用原版工作台的「批改均分 / 难卷」，但不改 lane 原有字段形状：
      // 均分只取已判出分数（graded/rescored）的有效 offlineScore；undecided 才是等老师定分的难卷。
      for (const r of own) {
        if (r.offlineState === 'undecided' && !isPendingTailRecord(r)) undecided += 1;
        if ((r.offlineState === 'graded' || r.offlineState === 'rescored') && Number.isFinite(Number(r.offlineScore))) scoreSum += Number(r.offlineScore);
        // 老师口径：父页「已批改」只算真正录入网站（有 writeback 回执）的卷，均分也只取这些卷。
        // 全量 AI 已判均分仍保留 avgScore，供判分侧/tooltip 使用，不混成录入口径。
        if (r.offlineState === 'rescored' && siteConfirmed(r) && Number.isFinite(Number(r.offlineScore))) {
          writtenScoreSum += Number(r.offlineScore);
          writtenScoreCount += 1;
        }
        // 已录入口径含采集时网站已确认的零分卷（collect-zero）；它们已经落网站，不需要再写回，
        // 与 still-pending 的 graded 卷分开，避免父页把已完成卷算成“待录入”。
        if (r.offlineState === 'rescored' && Number.isFinite(Number(r.offlineScore))) {
          enteredScoreSum += Number(r.offlineScore);
          enteredScoreCount += 1;
        }
      }
      const laneOut = { lane, key: question.key, no: question.no, title: question.title, fullScore: question.fullScore, ...state, tailReserved, scored, pending, written };
      // 材料/标准版本号只在登记过时透出；老配置的 lane 形状保持原样。
      if (question.materialsVersion) laneOut.materialsVersion = question.materialsVersion;
      if (question.standardVersion) laneOut.standardVersion = question.standardVersion;
      return laneOut;
    });
    const overall = lanes.reduce((a, x) => ({
      target: a.target + x.target, collected: a.collected + x.collected, scored: a.scored + x.scored,
      pending: a.pending + x.pending, written: a.written + x.written, tailReserved: a.tailReserved + x.tailReserved
    }), { target: 0, collected: 0, scored: 0, pending: 0, written: 0, tailReserved: 0 });
    overall.undecided = undecided;
    overall.avgScore = overall.scored > 0 ? Math.round(scoreSum / overall.scored * 10) / 10 : null;
    overall.writtenAvgScore = writtenScoreCount > 0 ? Math.round(writtenScoreSum / writtenScoreCount * 10) / 10 : null;
    overall.entered = enteredScoreCount;
    overall.enteredAvgScore = enteredScoreCount > 0 ? Math.round(enteredScoreSum / enteredScoreCount * 10) / 10 : null;
    const studentKeyOf = r => {
      const ident = r && r.siteIdentity && typeof r.siteIdentity === 'object' ? r.siteIdentity : {};
      return cleanText(ident.userCode || ident.id || '');
    };
    const studentIds = new Set();
    for (const own of questionRecords.values()) {
      for (const r of own) {
        const key = studentKeyOf(r);
        if (key) studentIds.add(key);
      }
    }
    let totalSum = 0;
    let totalCount = 0;
    let writtenTotalSum = 0;
    let writtenTotalCount = 0;
    let enteredTotalSum = 0;
    let enteredTotalCount = 0;
    for (const student of studentIds) {
      let scoredTotal = 0;
      let scoredComplete = true;
      let writtenTotal = 0;
      let writtenComplete = true;
      let enteredTotal = 0;
      let enteredComplete = true;
      for (const [key, own] of questionRecords) {
        // questionRecords 按配置逐题登记；每名学生在每题最多只能有一条绑定记录。
        const rows = own.filter(r => studentKeyOf(r) === student);
        if (rows.length !== 1) {
          scoredComplete = false;
          writtenComplete = false;
          enteredComplete = false;
          break;
        }
        const r = rows[0];
        const score = Number(r.offlineScore);
        const numeric = Number.isFinite(score);
        const scoredRow = numeric && (r.offlineState === 'graded' || r.offlineState === 'rescored');
        if (!scoredRow) scoredComplete = false;
        else scoredTotal += score;
        const enteredRow = numeric && r.offlineState === 'rescored';
        if (!enteredRow) enteredComplete = false;
        else enteredTotal += score;
        const writtenRow = enteredRow && !!(r.offlineProof && (r.offlineProof.kind === 'writeback' || r.offlineProof.kind === 'tail-direct'));
        if (!writtenRow) writtenComplete = false;
        else writtenTotal += score;
      }
      if (scoredComplete) {
        totalSum += scoredTotal;
        totalCount += 1;
      }
      if (writtenComplete) {
        writtenTotalSum += writtenTotal;
        writtenTotalCount += 1;
      }
      if (enteredComplete) {
        enteredTotalSum += enteredTotal;
        enteredTotalCount += 1;
      }
    }
    const roundedMean = (sum, count) => count > 0 ? Math.round(sum / count * 10) / 10 : null;
    overall.totalAvgScore = roundedMean(totalSum, totalCount);
    overall.writtenTotalAvgScore = roundedMean(writtenTotalSum, writtenTotalCount);
    overall.enteredTotalAvgScore = roundedMean(enteredTotalSum, enteredTotalCount);
    overall.totalAvgStudents = totalCount;
    overall.writtenTotalAvgStudents = writtenTotalCount;
    overall.enteredTotalAvgStudents = enteredTotalCount;
    return { ok: true, enabled: true, lanes, overall, allCollected: lanes.every(x => x.ready) };
  }

  // 周测由一题一个子会话持久化：汇总时只认明确登记到本父任务、且题号匹配的子会话。
  // 不能把旧单题会话或其他周测任务的卷混进当前题；子会话里的卷也不复制进父会话。
  function aggregateWeeklyProgress(raw, parentId, sessions) {
    const cfg = normalizeWeeklyConfig(raw);
    if (!cfg.ok) return cfg;
    if (!cfg.enabled) return cfg;
    const owner = cleanText(parentId);
    if (!owner) return { ok: false, error: '周测缺少父任务标识' };
    const allSessions = Array.isArray(sessions) ? sessions : [];
    const records = [];
    const questionByKey = new Map(cfg.questions.map(q => [q.key, q]));
    const children = new Map(cfg.questions.map(q => [q.key, []]));
    const staleByKey = new Map(cfg.questions.map(q => [q.key, []]));
    for (const s of allSessions) {
      if (!s || s.archived === true || !Array.isArray(s.records)) continue;
      const link = weeklyParentOf(s);
      if (!link || cleanText(link.parentId) !== owner) continue;
      const key = questionKey(link.questionKey || link.questionNo || '');
      if (!children.has(key)) continue;
      // 改版门槛：材料/标准版本与当前题目不一致的旧子会话不计数、不进 children 列表，
      // 恢复时就不会把它当成可续跑的子会话；只作为 staleChildren 提示人工查看。
      const versionConflicts = weeklyVersionConflict(questionByKey.get(key), link);
      if (versionConflicts) {
        staleByKey.get(key).push({ childId: String(s.id || ''), conflicts: versionConflicts });
        continue;
      }
      children.get(key).push(String(s.id || ''));
      for (const r of s.records) {
        if (!r) continue;
        // 即使子会话记录里没写 paperKey，也只按它登记的题号归档；若写了不同题号则拒绝混入。
        const tagged = questionKey(r.paperKey || '');
        if (tagged && tagged !== key) continue;
        records.push({ ...r, paperKey: key });
      }
    }
    const summary = summarizeWeekly(raw, records);
    if (!summary.ok) return summary;
    const lanes = summary.lanes.map(x => {
      const lk = questionKey(x.key);
      const laneOut = { ...x, children: (children.get(lk) || []).slice() };
      const stale = staleByKey.get(lk) || [];
      if (stale.length) laneOut.staleChildren = stale.slice();
      return laneOut;
    });
    return { ...summary, lanes, children: Object.fromEntries(children) };
  }

  // 只把归属本题（或尚未写归属、由本子会话登记的题号兜底）的记录算进本题；
  // 带着别题 paperKey 的记录一律不计，和 aggregateWeeklyProgress 的过滤口径保持一致。
  function weeklyLaneRecords(question, records) {
    const key = questionKey(question.key);
    const list = [];
    for (const r of (Array.isArray(records) ? records : [])) {
      if (!r) continue;
      const tagged = questionKey(r.paperKey || '');
      if (tagged && tagged !== key) continue;
      list.push({ ...r, paperKey: question.key });
    }
    return list;
  }

  // 逐题启动独立子会话。依赖由渲染层注入；只有上一题确实收满自己的 target 才开下一题，
  // 断线/暂停/重启后再次进入时，先认已经登记到本父任务的子会话：
  //   - 已收满的题直接跳过（不重新创建、不重新过卷）；
  //   - 未收满的题打开原子会话继续过卷（不创建第二个子会话）；
  //   - 同一题存在多个未归档子会话时绝不猜，直接报 duplicate-children 交人工处理。
  // 这样跨重启不会重复建子会话，也不会把同一批卷在两个子会话里各记一遍。
  function existingWeeklyChildren(raw, parentId, sessions) {
    const cfg = normalizeWeeklyConfig(raw);
    if (!cfg.ok) return cfg;
    if (!cfg.enabled) return cfg;
    const owner = cleanText(parentId);
    if (!owner) return { ok: false, error: '周测缺少父任务标识' };
    const allSessions = Array.isArray(sessions) ? sessions : [];
    const buckets = new Map(cfg.questions.map((q, i) => [q.key, { lane: i + 1, question: q, children: [] }]));
    for (const s of allSessions) {
      if (!s || s.archived === true) continue;
      const link = weeklyParentOf(s);
      if (!link || cleanText(link.parentId) !== owner) continue;
      const key = questionKey(link.questionKey || link.questionNo || '');
      const own = buckets.get(key);
      if (!own) continue;
      own.children.push({ id: String(s.id || ''), records: Array.isArray(s.records) ? s.records : [], link });
    }
    const lanes = [...buckets.values()].map(({ lane, question, children }) => {
      // 改版门槛：版本快照对不上的旧子会话不再列为可复用子会话，也不参与已收进度。
      const stale = [];
      const usable = [];
      for (const c of children) {
        const conflicts = weeklyVersionConflict(question, c.link);
        if (conflicts) stale.push({ childId: c.id, conflicts });
        else usable.push(c);
      }
      const records = usable.flatMap(c => weeklyLaneRecords(question, c.records));
      const state = collectionState(question, records);
      const laneOut = {
        lane, key: question.key, no: question.no,
        childIds: usable.map(c => c.id).filter(Boolean),
        ...state
      };
      if (stale.length) laneOut.staleChildren = stale;
      return laneOut;
    });
    return { ok: true, enabled: true, lanes };
  }

  async function collectQuestionsInOrder(opts) {
    const o = opts && typeof opts === 'object' ? opts : {};
    const cfg = normalizeWeeklyConfig(o.raw);
    if (!cfg.ok) return cfg;
    if (!cfg.enabled) return cfg;
    if (typeof o.createChild !== 'function' || typeof o.runChild !== 'function' || typeof o.readChild !== 'function') {
      return { ok: false, error: '周测收集执行器缺少运行时接口' };
    }
    const existing = o.existingChildren && typeof o.existingChildren === 'object' ? o.existingChildren : {};
    const lanes = [];
    for (const q of cfg.questions) {
      const built = childConfigForQuestion(o.parentConfig || {}, q, o.parentId);
      if (!built.ok) return { ok: false, error: built.error, lanes };
      const prior = Array.isArray(existing[q.key]) ? existing[q.key].map(x => cleanText(x)).filter(Boolean) : [];
      if (prior.length > 1) {
        const state = collectionState(q, []);
        const lane = { lane: lanes.length + 1, key: q.key, no: q.no, childId: '', childIds: prior, collected: state.collected, target: state.target, total: state.total, keepTail: state.keepTail, read: state.read, ready: false, runOk: false, error: `第${q.no}题有 ${prior.length} 个未归档子会话，无法判断以哪个为准` };
        lanes.push(lane);
        if (typeof o.onLane === 'function') { try { await o.onLane(lane); } catch (e) {} }
        return { ok: false, reason: 'duplicate-children', error: lane.error, lanes };
      }
      let childId = '';
      let created = null;
      let resumed = false;
      let priorLane = null;
      if (prior.length === 1) {
        childId = prior[0];
        resumed = true;
        if (typeof o.openChild === 'function') {
          let opened;
          try { opened = await o.openChild(childId, q); } catch (e) { opened = { ok: false, error: String(e && e.message || e) }; }
          if (!opened || opened.ok === false) {
            return { ok: false, reason: 'open-child-failed', error: (opened && opened.error) || `打开第${q.no}题已有子会话失败`, lanes };
          }
          // 改版门槛（运行时兜底）：调用方即使把一个版本不符的旧子会话传进来，也绝不续跑它。
          if (opened.link && typeof opened.link === 'object') {
            const versionConflicts = weeklyVersionConflict(q, opened.link);
            if (versionConflicts) {
              const state = collectionState(q, []);
              const lane = { lane: lanes.length + 1, key: q.key, no: q.no, childId, childIds: [childId], collected: state.collected, target: state.target, total: state.total, keepTail: state.keepTail, read: state.read, ready: false, runOk: false, resumed: true, error: `第${q.no}题的材料/标准版本已变更，旧子会话不再复用，请新建本题子会话`, versionConflicts };
              lanes.push(lane);
              if (typeof o.onLane === 'function') { try { await o.onLane(lane); } catch (e) {} }
              return { ok: false, reason: 'question-version-changed', error: lane.error, lanes };
            }
          }
        }
        // 已收满的题直接跳过，绝不重新过卷/重新创建。
        let priorRecords = [];
        try { priorRecords = await o.readChild({ childId, resumed: true }, q); } catch (e) { priorRecords = []; }
        const before = collectionState(q, weeklyLaneRecords(q, priorRecords));
        if (before.ready) {
          priorLane = { lane: lanes.length + 1, key: q.key, no: q.no, childId, collected: before.collected, target: before.target, total: before.total, keepTail: before.keepTail, read: before.read, ready: true, runOk: true, resumed: true, skipped: true, error: '' };
        } else {
          created = { ok: true, childId, resumed: true };
        }
      } else {
        let c;
        try { c = await o.createChild(built.config, q); } catch (e) { c = { ok: false, error: String(e && e.message || e) }; }
        if (!c || !c.ok) return { ok: false, reason: 'create-child-failed', error: (c && c.error) || '创建周测子会话失败', lanes };
        created = c;
        childId = c.childId || (c.session && c.session.id) || '';
      }
      if (priorLane) {
        lanes.push(priorLane);
        if (typeof o.onLane === 'function') { try { await o.onLane(priorLane); } catch (e) {} }
        continue;
      }
      let ran;
      try { ran = await o.runChild(created, q); } catch (e) { ran = { ok: false, error: String(e && e.message || e) }; }
      let records = [];
      try { records = await o.readChild(created, q); } catch (e) { records = []; }
      const own = collectionState(q, weeklyLaneRecords(q, records));
      const lane = { lane: lanes.length + 1, key: q.key, no: q.no, childId, collected: own.collected, target: own.target, total: own.total, keepTail: own.keepTail, read: own.read, ready: own.ready, runOk: !ran || ran.ok !== false, resumed, error: (ran && ran.error) || '' };
      lanes.push(lane);
      if (typeof o.onLane === 'function') { try { await o.onLane(lane); } catch (e) {} }
      if (!own.ready) return { ok: false, reason: own.collected > 0 ? 'collection-interrupted' : 'not-collected', error: lane.error || `第${q.no}题尚未收满`, lanes };
    }
    return { ok: true, allCollected: true, lanes };
  }

  // 进程内单写者路由器：界面/过卷循环只投递事实，它只把事实放进所属题的格子。
  // 不直接碰 Electron、文件或网站；持久化和真站写回由后续适配层负责。
  function createWeeklyRouter(raw) {
    const cfg = normalizeWeeklyConfig(raw);
    if (!cfg.ok) return cfg;
    if (!cfg.enabled) return { ok: true, enabled: false, lanes: [] };
    const boxes = new Map(cfg.questions.map(q => [questionKey(q.key), { question: q, papers: new Map(), results: new Map() }]));
    function box(key) { return boxes.get(questionKey(key || '')) || null; }
    return {
      ok: true, enabled: true,
      questions: cfg.questions.map(q => ({ ...q })),
      register(key, record) {
        const own = box(key);
        if (!own) return { ok: false, code: 'unknown-question' };
        const admitted = admitPaper(own.question, record);
        if (!admitted.ok) return admitted;
        if (!admitted.record.no) return { ok: false, code: 'missing-paper-no' };
        if (own.papers.has(admitted.record.no)) return { ok: false, code: 'duplicate-paper' };
        own.papers.set(admitted.record.no, admitted.record);
        return { ok: true, questionKey: own.question.key, no: admitted.record.no };
      },
      applyResult(key, no, result) {
        const own = box(key);
        if (!own) return { ok: false, code: 'unknown-question' };
        const record = own.papers.get(String(no || ''));
        if (!record) return { ok: false, code: 'paper-not-in-question' };
        const routed = toWriteback(own.question, record, result);
        if (!routed.ok) return routed;
        if (own.results.has(record.no)) return { ok: false, code: 'duplicate-result' };
        own.results.set(record.no, { ...routed.payload });
        return { ok: true, questionKey: routed.questionKey, questionNo: routed.questionNo, payload: { ...routed.payload } };
      },
      removePaper(key, no, opts) {
        const own = box(key);
        if (!own) return { ok: false, code: 'unknown-question' };
        const id = String(no == null ? '' : no);
        if (own.results.has(id) && !(opts && opts.dropResult === true)) return { ok: false, code: 'result-exists' };
        const removedResult = own.results.delete(id);
        const changed = own.papers.delete(id);
        return { ok: true, questionKey: own.question.key, no: id, changed: changed || removedResult };
      },
      pendingWriteback(key) {
        const own = box(key);
        if (!own) return { ok: false, code: 'unknown-question' };
        const list = [...own.results.entries()].filter(([no]) => own.papers.get(no) && own.papers.get(no).offlineState !== 'rescored').map(([no, r]) => ({ no, ...r }));
        return { ok: true, questionKey: own.question.key, list };
      },
      snapshot() {
        return { ok: true, enabled: true, lanes: [...boxes.values()].map((own, i) => ({
          lane: i + 1, key: own.question.key, no: own.question.no, registered: own.papers.size, results: own.results.size
        })) };
      }
    };
  }

  // 老师在周测唯一勾选框只需选“是/否”和通用留尾数。其余配置从第二步的题目表、
  // 第三步的材料和当前总份数生成；不要求老师拼 JSON。已经有的逐题周测配置优先保留，
  // 避免老任务只改留尾数时把逐题题面/评分标准重建丢失。
  function buildWeeklyFromWorkspace(input) {
    const src = input && typeof input === 'object' ? input : {};
    const tailNum = Number(src.keepTail);
    const keepTail = Math.max(0, Math.min(40, Number.isFinite(tailNum) ? Math.floor(tailNum) : 12));
    const existing = (Array.isArray(src.questions) ? src.questions : []).filter(q => q && questionKey(q.no) && Number(q.totalPapers) > 0);
    const assignment = (Array.isArray(src.assignment) ? src.assignment : []).filter(a => a && String(a.no == null ? '' : a.no).trim());
    let questions;
    if (existing.length >= 2 && assignment.length < 2) {
      questions = existing.map(q => ({ ...q, keepTail }));
    } else {
      if (assignment.length < 2) {
        return { ok: false, error: '周测至少需要先在第二步识别到两道题；单题任务请不要勾选周测模式' };
      }
      if (assignment.length > 8) return { ok: false, error: '周测最多支持8道题，请检查第二步是否多了非试题行' };
      const seen = new Set();
      const baseMaterials = src.materials && typeof src.materials === 'object' ? src.materials : {};
      const baseTotal = Math.max(0, Math.floor(Number(src.totalPapers) || 0));
      const copyFiles = v => (Array.isArray(v) ? v.map(f => (f && typeof f === 'object' ? JSON.parse(JSON.stringify(f)) : f)) : []);
      const section = kind => {
        const m = baseMaterials[kind] && typeof baseMaterials[kind] === 'object' ? baseMaterials[kind] : {};
        return { text: String(m.text || ''), files: copyFiles(m.files) };
      };
      const original = section('original');
      const answer = section('answer');
      const rubric = section('rubric');
      const has = m => !!(m && ((String(m.text || '').trim()) || (Array.isArray(m.files) && m.files.length)));
      if (!has(rubric)) return { ok: false, error: '周测模式需要先在第三步上传整卷的评分标准/答案' };
      if (!has(original) && !has(answer)) return { ok: false, error: '周测模式需要先在第三步上传原题或答案材料' };
      questions = [];
      for (const a of assignment) {
        const no = questionKey(a.no);
        const key = no;
        if (!no) return { ok: false, error: '周测题目题号有空项，请回第二步补全' };
        if (seen.has(key)) return { ok: false, error: `周测题号重复：${no}` };
        seen.add(key);
        const total = Math.max(0, Math.floor(Number(a.totalPapers != null ? a.totalPapers : baseTotal) || 0));
        if (!(total > 0)) return { ok: false, error: `第${no}题缺少总份数，请核对第二步显示的总份数` };
        const old = existing.find(q => questionKey(q.no) === key) || {};
        const fsNum = Number(a.fullScore != null && a.fullScore !== '' ? a.fullScore : old.fullScore);
        questions.push({
          key, no,
          title: cleanText(a.title) || cleanText(old.title) || `第${no}题`,
          totalPapers: total,
          keepTail,
          fullScore: Number.isFinite(fsNum) && fsNum > 0 ? fsNum : null,
          original: original.text,
          answer: answer.text,
          rubric: rubric.text,
          originalFiles: copyFiles(original.files),
          answerFiles: copyFiles(answer.files),
          rubricFiles: copyFiles(rubric.files),
          materials: {
            original: { text: original.text, files: copyFiles(original.files) },
            answer: { text: answer.text, files: copyFiles(answer.files) },
            rubric: { text: rubric.text, files: copyFiles(rubric.files) }
          }
        });
      }
    }
    const normalized = normalizeWeeklyConfig({ enabled: true, questions }, keepTail);
    if (!normalized.ok) return normalized;
    const has = m => !!(m && ((String(m.text || '').trim()) || (Array.isArray(m.files) && m.files.length)));
    const bad = normalized.questions.find(q => !has(q.materials && q.materials.rubric) || (!has(q.materials && q.materials.original) && !has(q.materials && q.materials.answer)));
    if (bad) return { ok: false, error: `第${bad.no}题还缺原题/答案或评分标准` };
    return normalized;
  }

  return { normalizeWeeklyConfig, buildWeeklyFromWorkspace, questionKey, paperQuestionKey, weeklyParentOf, isPendingTailRecord, weeklyVersionConflict, admitPaper, childConfigForQuestion, applyChildQuestionScale, collectionState, routeResult, toWriteback, buildWeeklyPlan, summarizeWeekly, aggregateWeeklyProgress, existingWeeklyChildren, collectQuestionsInOrder, createWeeklyRouter };
});
