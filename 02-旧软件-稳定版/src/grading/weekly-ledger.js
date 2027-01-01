(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./weekly-mode.js'));
  else root.WeeklyLedger = factory(root.WeeklyMode);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (WeeklyMode) {
  'use strict';

  // 周测逐题评分结果的落盘账本（主进程/Node 侧，不碰 Electron 或网站）。
  //
  // 一条评分结果在账本里只有一个归属（题 key + 卷号），状态机：
  //   pending  —— 已判分、待写回；只有这个状态允许发起写回
  //   writing  —— 某次写回已发出（带 token）；进程在此时退出/重启，下次加载一律转 unknown
  //   unknown  —— 写回结果未知（超时/没拿到回执/写回中重启）；绝不自动重发
  //   written  —— 已拿到写回确认或回读确认
  // 从 unknown 只能由人工/回读证据 reconcile：当场有分→written；确认没有→才回到 pending 安全重排。
  // 账本文件损坏、属于别的父任务、或与当前题目配置对不上时拒绝加载，也不覆盖原文件。
  function createWeeklyLedger(options) {
    const o = options && typeof options === 'object' ? options : {};
    const file = String(o.file || '').trim();
    if (!file) return { ok: false, code: 'ledger-file-missing', error: '周测结果账本缺少文件路径' };
    const fs = o.fs || require('fs');
    const pathMod = o.path || require('path');
    const cryptoMod = o.crypto || require('crypto');
    const now = typeof o.now === 'function' ? o.now : () => Date.now();
    const stamp = () => new Date(Number(now()) || Date.now()).toISOString();
    const newToken = typeof o.newToken === 'function' ? o.newToken : () => cryptoMod.randomBytes(8).toString('hex');
    // 同一次进程运行里的多个账本读-改-写实例（例如保存子会话时的自动入账，
    // 以及正在逐份写回的驱动器）必须带同一个 owner。重新加载时只有「不是本进程
    // 发起的」writing 才是真的进程中断；本进程其它实例看到 writing 应原样保留。
    // 不传 owner 的调用按旧的保守语义处理：writing 仍视为上次运行遗留。
    const owner = String(o.owner || '').trim();
    const parentId = String(o.parentId || '').trim();

    const router = WeeklyMode.createWeeklyRouter(o.raw);
    if (!router.ok) return router;
    if (!router.enabled) return { ok: true, enabled: false };

    const boxes = new Map(router.questions.map(q => [WeeklyMode.questionKey(q.key), {
      question: q, papers: new Map(), results: new Map()
    }]));
    const recovered = [];

    function box(key) { return boxes.get(WeeklyMode.questionKey(key || '')) || null; }
    function entryOf(key, no) {
      const own = box(key);
      if (!own) return { own: null, entry: null };
      return { own, entry: own.results.get(String(no == null ? '' : no)) || null };
    }

    function serialise() {
      return {
        version: 1,
        parentId: state.parentId,
        updatedAt: state.updatedAt,
        questions: [...boxes.values()].map(own => ({
          key: own.question.key,
          papers: [...own.papers.values()],
          results: [...own.results.values()].map(e => ({
            ...e,
            proof: e.proof && typeof e.proof === 'object' ? { ...e.proof } : null
          }))
        }))
      };
    }
    function save() {
      state.updatedAt = stamp();
      const text = JSON.stringify(serialise(), null, 2);
      fs.mkdirSync(pathMod.dirname(file), { recursive: true });
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, text, 'utf8');
      fs.renameSync(tmp, file);
    }

    const state = { parentId, updatedAt: '' };
    const loaded = load();
    if (!loaded.ok) return loaded;

    function load() {
      if (!fs.existsSync(file)) return { ok: true, loaded: false };
      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (e) {
        return { ok: false, code: 'ledger-corrupt', error: '周测结果账本无法解析：' + ((e && e.message) || e) };
      }
      if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.questions)) {
        return { ok: false, code: 'ledger-corrupt', error: '周测结果账本格式不受支持' };
      }
      const fileParent = String(parsed.parentId || '').trim();
      if (parentId && fileParent !== parentId) {
        return {
          ok: false, code: 'ledger-parent-mismatch',
          error: fileParent ? `周测结果账本属于另一个父任务（${fileParent}），拒绝加载` : '周测结果账本缺少父任务标识，拒绝加载'
        };
      }
      state.parentId = parentId || fileParent;
      state.updatedAt = String(parsed.updatedAt || '');
      let dirty = false;
      for (const qs of parsed.questions) {
        const key = WeeklyMode.questionKey(qs && qs.key);
        const own = boxes.get(key);
        const papers = Array.isArray(qs && qs.papers) ? qs.papers : [];
        const results = Array.isArray(qs && qs.results) ? qs.results : [];
        if (!own) {
          if (papers.length || results.length) {
            return { ok: false, code: 'ledger-inconsistent', error: `周测结果账本含配置里已不存在的题目：${qs && qs.key}` };
          }
          continue;
        }
        for (const paper of papers) {
          const admitted = WeeklyMode.admitPaper(own.question, paper);
          if (!admitted.ok || !admitted.record.no) {
            return { ok: false, code: 'ledger-inconsistent', error: `周测结果账本里的试卷无法归回第${own.question.no}题：${(admitted && admitted.code) || 'invalid'}` };
          }
          const reg = router.register(key, admitted.record);
          if (!reg.ok) {
            return { ok: false, code: 'ledger-inconsistent', error: `周测结果账本里的试卷登记失败：${reg.code || 'invalid'}` };
          }
          own.papers.set(reg.no, admitted.record);
        }
        for (const entry of results) {
          if (!entry || entry.no == null) {
            return { ok: false, code: 'ledger-inconsistent', error: '周测结果账本含无卷号的结果' };
          }
          const no = String(entry.no);
          if (!own.papers.has(no)) {
            return { ok: false, code: 'ledger-inconsistent', error: `周测结果账本含未登记试卷的结果：第${own.question.no}题 ${no}` };
          }
          const applied = router.applyResult(key, no, { no, score: entry.score });
          if (!applied.ok) {
            return { ok: false, code: 'ledger-inconsistent', error: `周测结果账本里的结果无法复验（第${own.question.no}题 ${no}）：${applied.code || 'invalid'}` };
          }
          let status = String(entry.status || '');
          if (!['pending', 'writing', 'unknown', 'written'].includes(status)) {
            return { ok: false, code: 'ledger-inconsistent', error: `周测结果账本含未知状态：${status || '(空)'}` };
          }
          const record = {
            questionKey: own.question.key, no, score: applied.payload.score,
            status, attempt: Math.max(0, Math.floor(Number(entry.attempt) || 0)),
            token: String(entry.token || ''), startedAt: String(entry.startedAt || ''),
            updatedAt: String(entry.updatedAt || ''), reason: String(entry.reason || ''),
            proof: entry.proof && typeof entry.proof === 'object' ? { ...entry.proof } : null
          };
          const entryOwner = String(entry.owner || '').trim();
          if (status === 'writing' && entryOwner) record.owner = entryOwner;
          // 写回发出后进程退出/重启：这次写回到底到没到账不知道，一律转 unknown，绝不自动重发。
          if (status === 'writing') {
            if (owner && entryOwner === owner) {
              // 本进程的另一个账本实例重新读盘：这不是进程重启，保留 writing 与 token，
              // 让原来的写回持有者继续确认/标记，绝不能在写回途中把它改成 unknown。
            } else {
              record.status = 'unknown';
              delete record.owner;
              record.token = '';
              record.reason = 'restart-during-writeback';
              record.updatedAt = stamp();
              recovered.push({ questionKey: own.question.key, no, attempt: record.attempt });
              dirty = true;
            }
          }
          own.results.set(no, record);
        }
      }
      if (dirty) save();
      return { ok: true, loaded: true };
    }

    function register(key, record) {
      const own = box(key);
      if (!own) return { ok: false, code: 'unknown-question' };
      const admitted = WeeklyMode.admitPaper(own.question, record);
      if (!admitted.ok) return admitted;
      if (!admitted.record.no) return { ok: false, code: 'missing-paper-no' };
      const res = router.register(key, admitted.record);
      if (!res.ok) return res;
      own.papers.set(res.no, admitted.record);
      save();
      return { ok: true, questionKey: own.question.key, no: res.no };
    }

    function applyResult(key, no, result) {
      const own = box(key);
      if (!own) return { ok: false, code: 'unknown-question' };
      const res = router.applyResult(key, no, result);
      if (!res.ok) return res;
      const at = stamp();
      own.results.set(res.payload.no, {
        questionKey: own.question.key, no: res.payload.no, score: res.payload.score,
        status: 'pending', attempt: 0, token: '', startedAt: '', updatedAt: at, reason: '', proof: null
      });
      save();
      return res;
    }

    // 老师可以在结果尚未发出时重新定分。子会话记录是老师当前评分的来源，
    // 账本里旧的 pending 结果要跟着它更新；仅限 pending（从未发出、或已确定
    // 没发出），并把之前因此累计的失败次数清掉，才允许下一轮按新分写回。
    // writing/unknown/written 一律不能改：它们可能已经到达网站，必须先回读核对。
    function updatePendingScore(key, no, result) {
      const own = box(key);
      if (!own) return { ok: false, code: 'unknown-question' };
      const paper = own.papers.get(String(no || ''));
      if (!paper) return { ok: false, code: 'paper-not-in-question' };
      const routed = WeeklyMode.toWriteback(own.question, paper, result);
      if (!routed.ok) return routed;
      const entry = own.results.get(routed.payload.no);
      if (!entry) return { ok: false, code: 'result-not-found' };
      if (entry.status !== 'pending') {
        return { ok: false, code: 'not-pending', status: entry.status, error: '只有尚未发出的待写回结果可以随老师改分更新' };
      }
      if (Number(entry.score) === Number(routed.payload.score)) {
        return { ok: true, changed: false, questionKey: own.question.key, no: entry.no, score: entry.score };
      }
      const previousScore = entry.score;
      entry.score = routed.payload.score;
      entry.attempt = 0;
      entry.token = '';
      delete entry.owner;
      entry.updatedAt = stamp();
      entry.reason = 'teacher-score-updated';
      entry.proof = null;
      save();
      return { ok: true, changed: true, questionKey: own.question.key, no: entry.no, score: entry.score, previousScore };
    }

    function beginWriteback(key, no) {
      const { own, entry } = entryOf(key, no);
      if (!own) return { ok: false, code: 'unknown-question' };
      if (!entry) return { ok: false, code: 'result-not-found' };
      if (entry.status !== 'pending') {
        return { ok: false, code: 'not-pending', status: entry.status, error: entry.status === 'writing' ? '这份结果正在写回中，不能重复发出' : (entry.status === 'unknown' ? '上次写回结果未知，未对账前不能自动重发' : '这份结果已经写回确认') };
      }
      entry.status = 'writing';
      entry.attempt += 1;
      entry.token = String(newToken() || '');
      if (owner) entry.owner = owner; else delete entry.owner;
      entry.startedAt = stamp();
      entry.updatedAt = entry.startedAt;
      entry.reason = '';
      entry.proof = null;
      save();
      return { ok: true, questionKey: own.question.key, no: entry.no, score: entry.score, token: entry.token, attempt: entry.attempt };
    }

    function confirmWriteback(key, no, token, proof) {
      const { own, entry } = entryOf(key, no);
      if (!own) return { ok: false, code: 'unknown-question' };
      if (!entry) return { ok: false, code: 'result-not-found' };
      if (entry.status !== 'writing') return { ok: false, code: 'not-writing', status: entry.status };
      if (!entry.token || String(token || '') !== entry.token) return { ok: false, code: 'token-mismatch' };
      entry.status = 'written';
      entry.token = '';
      delete entry.owner;
      entry.updatedAt = stamp();
      entry.reason = '';
      entry.proof = proof && typeof proof === 'object' ? { ...proof } : { kind: 'writeback' };
      save();
      return { ok: true, questionKey: own.question.key, no: entry.no, status: 'written', proof: { ...entry.proof } };
    }

    function markUnknown(key, no, token, reason) {
      const { own, entry } = entryOf(key, no);
      if (!own) return { ok: false, code: 'unknown-question' };
      if (!entry) return { ok: false, code: 'result-not-found' };
      if (entry.status !== 'writing') return { ok: false, code: 'not-writing', status: entry.status };
      if (!entry.token || String(token || '') !== entry.token) return { ok: false, code: 'token-mismatch' };
      entry.status = 'unknown';
      entry.token = '';
      delete entry.owner;
      entry.updatedAt = stamp();
      entry.reason = String(reason || '').trim() || 'writeback-unconfirmed';
      save();
      return { ok: true, questionKey: own.question.key, no: entry.no, status: 'unknown' };
    }

    // 只有调用方能确认「这次写回肯定没发出去」时才允许撤销占锁回到 pending；
    // 拿到 unknown（发没发不知道）不能走这里，必须经回读对账 reconcile。
    function cancelWriteback(key, no, token, reason) {
      const { own, entry } = entryOf(key, no);
      if (!own) return { ok: false, code: 'unknown-question' };
      if (!entry) return { ok: false, code: 'result-not-found' };
      if (entry.status !== 'writing') return { ok: false, code: 'not-writing', status: entry.status };
      if (!entry.token || String(token || '') !== entry.token) return { ok: false, code: 'token-mismatch' };
      entry.status = 'pending';
      entry.token = '';
      delete entry.owner;
      entry.updatedAt = stamp();
      entry.reason = String(reason || '').trim() || 'not-sent';
      entry.proof = null;
      save();
      return { ok: true, questionKey: own.question.key, no: entry.no, status: 'pending', attempt: entry.attempt };
    }

    // 老师核对并修复了提交前的阻塞原因（例如补回缺失的网站身份）后，只允许把仍为 pending 的条目
    // 重新排队，清掉之前因该阻塞累计的尝试次数。unknown/written 不在此列：前者须回读对账，后者不可重置。
    function requeuePending(key, no, reason) {
      const { own, entry } = entryOf(key, no);
      if (!own) return { ok: false, code: 'unknown-question' };
      if (!entry) return { ok: false, code: 'result-not-found' };
      if (entry.status !== 'pending') return { ok: false, code: 'not-pending', status: entry.status };
      const before = Number(entry.attempt) || 0;
      if (before === 0) return { ok: true, changed: false, questionKey: own.question.key, no: entry.no, status: 'pending', attempt: 0 };
      entry.attempt = 0;
      entry.token = '';
      delete entry.owner;
      entry.updatedAt = stamp();
      entry.reason = String(reason || 'manual-requeue').trim() || 'manual-requeue';
      entry.proof = null;
      save();
      return { ok: true, changed: true, questionKey: own.question.key, no: entry.no, status: 'pending', attempt: 0, previousAttempt: before };
    }

    // 账本里残留的待写回结果只有在子会话记录仍是 AI 已判（graded / rescored）时才可发送。
    // 记录后来改为待老师定分（undecided / hard-review）时，旧的 AI 分数不能再自动写回：
    // 只允许撤下尚未发出的 pending 条目；writing/unknown/written 可能已有网站回执，绝不在这里动。
    function withdrawPending(key, no, reason) {
      const { own, entry } = entryOf(key, no);
      if (!own) return { ok: false, code: 'unknown-question' };
      if (!entry) return { ok: true, changed: false, questionKey: own.question.key, no: String(no == null ? '' : no), status: 'missing' };
      if (entry.status !== 'pending') {
        return { ok: false, code: 'not-pending', status: entry.status, error: '只有尚未发出的待写回结果可以撤回' };
      }
      const previousScore = entry.score;
      own.results.delete(String(no == null ? '' : no));
      save();
      return {
        ok: true, changed: true, questionKey: own.question.key, no: String(no == null ? '' : no),
        status: 'withdrawn', previousScore, reason: String(reason || '').trim() || 'record-not-gradable'
      };
    }

    // 老师已确认某条采集记录是重影并把它从本地卷单删除时，同时撤下账本里这条尚未发出的
    // 待写回结果和"已登记"占位。绝不能动 writing/unknown/written——它们可能已有网站回执。
    function dropPendingRecord(key, no, reason) {
      const { own, entry } = entryOf(key, no);
      if (!own) return { ok: false, code: 'unknown-question' };
      const id = String(no == null ? '' : no);
      if (!entry) {
        const removed = own.papers.delete(id);
        const unregistered = removed ? router.removePaper(key, id) : { ok: true, changed: false };
        if (!unregistered.ok) return unregistered;
        if (removed) save();
        return { ok: true, changed: removed, questionKey: own.question.key, no: id, status: removed ? 'dropped' : 'missing' };
      }
      if (entry.status !== 'pending') {
        return { ok: false, code: 'not-pending', status: entry.status, error: '只有尚未发出的待写回结果可以随重影记录移除' };
      }
      const previousScore = entry.score;
      const unregistered = router.removePaper(key, id, { dropResult: true });
      if (!unregistered.ok) return unregistered;
      own.results.delete(id);
      own.papers.delete(id);
      save();
      return {
        ok: true, changed: true, questionKey: own.question.key, no: id, status: 'dropped',
        previousScore, reason: String(reason || '').trim() || 'record-dropped'
      };
    }

    // 只对 unknown 的结果接受回读证据：现场确实有分→written；确认没有→才回到 pending 安全重排。
    function reconcile(key, no, evidence) {
      const { own, entry } = entryOf(key, no);
      if (!own) return { ok: false, code: 'unknown-question' };
      if (!entry) return { ok: false, code: 'result-not-found' };
      if (entry.status !== 'unknown') return { ok: false, code: 'not-unknown', status: entry.status };
      const ev = evidence && typeof evidence === 'object' ? evidence : {};
      // 仅普通 AI 已判、无需老师定分的卷允许在回读分数不一致时重新排队：
      // 网站仍是旧分（如采集时的 0 分占位）时，不能卡在 unknown 等老师处理。
      if (ev.requeue === true && ev.present === true) {
        const expected = ev.expected != null ? Number(ev.expected) : Number(entry.score);
        entry.status = 'pending';
        delete entry.owner;
        entry.updatedAt = stamp();
        entry.reason = String(ev.reason || 'readback-score-mismatch');
        entry.proof = {
          kind: 'readback-score-mismatch', present: true,
          ...(ev.score != null ? { score: Number(ev.score) } : {}),
          ...(Number.isFinite(expected) ? { expected } : {}),
          ...(ev.note ? { note: String(ev.note) } : {})
        };
        save();
        return { ok: true, questionKey: own.question.key, no: entry.no, status: 'pending', code: 'readback-score-mismatch' };
      }
      if (ev.present === true) {
        entry.status = 'written';
        delete entry.owner;
        entry.updatedAt = stamp();
        entry.reason = '';
        entry.proof = { kind: 'readback', present: true, ...(ev.score != null ? { score: ev.score } : {}), ...(ev.note ? { note: String(ev.note) } : {}) };
        save();
        return { ok: true, questionKey: own.question.key, no: entry.no, status: 'written', proof: { ...entry.proof } };
      }
      if (ev.present === false) {
        entry.status = 'pending';
        delete entry.owner;
        entry.updatedAt = stamp();
        entry.reason = 'readback-missing';
        entry.proof = { kind: 'readback-missing', present: false, ...(ev.note ? { note: String(ev.note) } : {}) };
        save();
        return { ok: true, questionKey: own.question.key, no: entry.no, status: 'pending' };
      }
      return { ok: false, code: 'evidence-required' };
    }

    function pending(key) {
      const own = box(key);
      if (!own) return { ok: false, code: 'unknown-question' };
      const list = [...own.results.values()].filter(e => e.status !== 'written')
        .map(e => ({ no: e.no, score: e.score, status: e.status, attempt: e.attempt, reason: e.reason }));
      return { ok: true, questionKey: own.question.key, list };
    }

    function nextPending(key) {
      const own = box(key);
      if (!own) return { ok: false, code: 'unknown-question' };
      const entry = [...own.results.values()].find(e => e.status === 'pending');
      return { ok: true, questionKey: own.question.key, item: entry ? { no: entry.no, score: entry.score } : null };
    }

    function status(key, no) {
      const { own, entry } = entryOf(key, no);
      if (!own) return { ok: false, code: 'unknown-question' };
      if (!entry) return { ok: false, code: 'result-not-found' };
      return { ok: true, questionKey: own.question.key, entry: { ...entry, proof: entry.proof ? { ...entry.proof } : null } };
    }

    function snapshot() {
      const base = router.snapshot();
      const lanes = base.lanes.map(l => {
        const own = box(l.key);
        const list = [...own.results.values()];
        return {
          ...l, pending: list.filter(e => e.status === 'pending').length,
          writing: list.filter(e => e.status === 'writing').length,
          unknown: list.filter(e => e.status === 'unknown').length,
          written: list.filter(e => e.status === 'written').length
        };
      });
      return { ok: true, enabled: true, parentId: state.parentId, lanes, recovered: recovered.map(r => ({ ...r })) };
    }

    return {
      ok: true, enabled: true, file,
      recovered: recovered.map(r => ({ ...r })),
      register, applyResult, updatePendingScore, beginWriteback, confirmWriteback, markUnknown, cancelWriteback, requeuePending, withdrawPending, dropPendingRecord, reconcile,
      pending, nextPending, status, snapshot
    };
  }

  // 把各题子会话里「已判待写回」(offlineState === 'graded' 且有数值 offlineScore) 的结果
  // 幂等地汇入父任务账本：只登记归属明确的本父任务子会话，已写回(rescored)的不再进待写回。
  // 同一卷同一分重复汇入只算 duplicate，不改账。老师改分后：尚未发出的 pending
  // 结果随老师当前评分更新并重新排队；writing/unknown/written 出现不同分仍记冲突，
  // 交人工回读核对，绝不覆盖可能已经写回的结果。
  function syncGradedResults(ledger, options) {
    const o = options && typeof options === 'object' ? options : {};
    if (!ledger || typeof ledger.register !== 'function' || typeof ledger.applyResult !== 'function' || typeof ledger.status !== 'function') {
      return { ok: false, code: 'ledger-required', error: '同步周测结果需要有效的周测结果账本' };
    }
    const cfg = WeeklyMode.normalizeWeeklyConfig(o.raw);
    if (!cfg.ok) return cfg;
    if (!cfg.enabled) return cfg;
    const owner = String(o.parentId || '').trim();
    if (!owner) return { ok: false, code: 'parent-required', error: '同步周测结果需要父任务标识' };
    const byKey = new Map(cfg.questions.map(q => [WeeklyMode.questionKey(q.key), q]));
    const sessions = Array.isArray(o.sessions) ? o.sessions : [];
    const out = { ok: true, registered: 0, applied: 0, updated: 0, duplicates: 0, writtenSkipped: 0, ignored: 0, withdrawn: 0, staleSkipped: 0, conflicts: [], rejected: [], staleChildren: [] };
    for (const s of sessions) {
      if (!s || s.archived === true) continue;
      const link = WeeklyMode.weeklyParentOf(s);
      if (!link || String(link.parentId || '').trim() !== owner) continue;
      const key = WeeklyMode.questionKey(link.questionKey || link.questionNo || '');
      const q = byKey.get(key);
      if (!q) continue;
      // 改版门槛：材料/标准版本与父任务当前配置不一致的旧子会话，不把它里面任何成绩入账。
      const versionConflicts = WeeklyMode.weeklyVersionConflict(q, link);
      if (versionConflicts) {
        out.staleSkipped++;
        out.staleChildren.push({ childId: String(s.id || ''), questionKey: key, conflicts: versionConflicts });
        continue;
      }
      const records = Array.isArray(s.records) ? s.records : [];
      for (const r of records) {
        if (!r || r.no == null || String(r.no) === '') continue;
        const no = String(r.no);
        const state = String(r.offlineState || '');
        // 记录已经变成待老师定分（或其它不可自动写回状态）时，不能把账本里旧的 pending
        // 继续当成可写回结果；必须在同步阶段主动撤下，避免主按钮误计数、旧分再次提交网站。
        if (state !== 'graded') {
          if (ledger.withdrawPending) {
            const withdrawn = ledger.withdrawPending(key, no, 'record-state:' + (state || 'unset'));
            if (withdrawn && withdrawn.ok && withdrawn.changed) out.withdrawn += 1;
          }
          if (state === 'rescored') out.writtenSkipped++; else out.ignored++;
          continue;
        }
        const score = Number(r.offlineScore);
        if (r.offlineScore == null || r.offlineScore === '' || !Number.isFinite(score)) {
          out.rejected.push({ questionKey: key, no: String(r.no), code: 'missing-score' });
          continue;
        }
        const tagged = WeeklyMode.questionKey(r.paperKey || '');
        if (tagged && tagged !== key) {
          out.rejected.push({ questionKey: key, no: String(r.no), code: 'question-mismatch' });
          continue;
        }
        const reg = ledger.register(key, { no, paperKey: q.key });
        if (reg.ok) out.registered++;
        else if (reg.code !== 'duplicate-paper') {
          out.rejected.push({ questionKey: key, no, code: reg.code || 'register-failed' });
          continue;
        }
        const res = ledger.applyResult(key, no, { no, score });
        if (res.ok) { out.applied++; continue; }
        if (res.code === 'duplicate-result') {
          const cur = ledger.status(key, no);
          const existingScore = cur && cur.ok ? Number(cur.entry.score) : NaN;
          if (existingScore === score) { out.duplicates++; continue; }
          const revised = cur && cur.ok && cur.entry.status === 'pending' && typeof ledger.updatePendingScore === 'function'
            ? ledger.updatePendingScore(key, no, { no, score }) : null;
          if (revised && revised.ok && revised.changed) { out.updated++; continue; }
          out.conflicts.push({
            questionKey: key, no, ledgerScore: cur && cur.ok ? cur.entry.score : null, score,
            status: cur && cur.ok ? cur.entry.status : null, code: 'conflicting-score'
          });
          continue;
        }
        out.rejected.push({ questionKey: key, no, code: res.code || 'apply-failed' });
      }
    }
    if (out.rejected.length) { out.ok = false; out.code = 'rejected-results'; }
    if (out.conflicts.length) { out.ok = false; out.code = 'score-conflict'; }
    return out;
  }

  return { createWeeklyLedger, syncGradedResults };
});
