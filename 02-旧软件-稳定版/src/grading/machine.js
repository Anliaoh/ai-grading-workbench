/* 离线成绩状态机（纯模块）。
 *
 * 所有 offlineState 的写入、撤销、补分、导入、兼容修复都必须经 apply(rec, event)。
 * 主进程 require 使用（UMD，渲染器也可加载但只读判定用 state.js）。
 *
 * 状态：wait（待派）/ sent（已派）/ graded（AI或教师已定分，待真实回写）
 *       / undecided（待教师定分）/ hard-review（一评判不了，等难卷复评）/ rescored（真分已写回网站）
 *
 * 不变量：
 *   1. 只有具备有效证明才能进入或保留 rescored：
 *        - writeback：本次分数经网站回读校验成功（offline-rescore 结账）
 *        - teacher-site-reviewed：教师在网站回评并回传已审阅
 *        - teacher-direct：教师直接定分并已落网站（session-correct 等）
 *        - tail-direct：尾卷直交由网站独立回读证明 tailSubmitProofAt
 *        - site-import：外部卷分数直接读自网站（二评补全）
 *      旧的 siteSubmitState='submitted' 或旧 offlineRescoredAt 都不能单独恢复 rescored。
 *   2. 进入 graded / undecided / hard-review / wait / sent 等非 rescored 状态时清掉 proof。
 *   3. 每次产生新待回写尝试（定分、改分、重排、回写失败退回、重置、教师直判覆盖）
 *      都递增 offlineGeneration（代号）；回写成功必须携带当前代号，迟到结果不生效。
 *   4. rescored 不能被迟到的判分/重置/重排倒退；只能被教师动作或复核改分重新排队。
 *   5. 撤销一次教师改分若原来已写回，必须清 proof 并按 generation 重新排队。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./state.js'));
  else root.GradingMachine = factory(root.GradingState);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (State) {
  'use strict';

  const STATES = Object.freeze({
    WAIT: 'wait',
    SENT: 'sent',
    GRADED: 'graded',
    UNDECIDED: 'undecided',
    HARD_REVIEW: 'hard-review',
    RESCORED: 'rescored'
  });
  const ALL_STATES = Object.freeze(Object.keys(STATES).map(function (k) { return STATES[k]; }));
  const PROOF_KINDS = Object.freeze({
    WRITEBACK: 'writeback',
    TEACHER_SITE_REVIEWED: 'teacher-site-reviewed',
    TEACHER_DIRECT: 'teacher-direct',
    TAIL_DIRECT: 'tail-direct',
    SITE_IMPORT: 'site-import',
    ZERO_PLACEHOLDER: 'collect-zero'
  });
  const PROOF_KIND_LIST = Object.freeze(Object.keys(PROOF_KINDS).map(function (k) { return PROOF_KINDS[k]; }));

  function validAt(v) { return typeof v === 'string' && v !== '' && Number.isFinite(Date.parse(v)); }
  function finiteScore(v) { return v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)); }

  /** 当前代号；旧记录没有该字段时为 0。 */
  function generation(rec) {
    const n = Number(rec && rec.offlineGeneration);
    return Number.isInteger(n) && n > 0 ? n : 0;
  }

  function bump(rec) {
    const g = generation(rec) + 1;
    rec.offlineGeneration = g;
    return g;
  }

  function clearProof(rec) {
    let changed = false;
    if (Object.prototype.hasOwnProperty.call(rec, 'offlineRescoredAt')) { delete rec.offlineRescoredAt; changed = true; }
    if (Object.prototype.hasOwnProperty.call(rec, 'offlineProof')) { delete rec.offlineProof; changed = true; }
    return changed;
  }

  function setProof(rec, kind, at, extra) {
    rec.offlineRescoredAt = at;
    const proof = { kind: kind, at: at, generation: generation(rec) };
    if (extra && typeof extra === 'object') {
      for (const k of Object.keys(extra)) if (extra[k] !== undefined) proof[k] = extra[k];
    }
    rec.offlineProof = proof;
    // 进入 rescored 即意味着网站侧已有本次真分；兼容旧字段。
    rec.siteSubmitted = true;
    rec.siteSubmitState = 'submitted';
  }

  /** 返回 null 表示这是一个具备合法证明的已写回终态。 */
  function proofViolation(rec) {
    if (!State || typeof State.isFinalScoreWritten !== 'function') return 'state-module-missing';
    if (!validAt(rec.offlineRescoredAt)) return 'rescored-without-valid-timestamp';
    if (!State.isFinalScoreWritten(rec)) return 'rescored-not-a-written-final-score';
    const p = rec.offlineProof;
    if (p !== undefined && p !== null) {
      if (typeof p !== 'object') return 'invalid-proof';
      if (PROOF_KIND_LIST.indexOf(p.kind) < 0) return 'invalid-proof-kind';
      if (!validAt(p.at) || Date.parse(p.at) !== Date.parse(rec.offlineRescoredAt)) return 'proof-time-mismatch';
      if (p.generation !== undefined && p.generation !== null && Number(p.generation) !== generation(rec)) return 'stale-proof-generation';
      if (p.kind === PROOF_KINDS.ZERO_PLACEHOLDER) {
        const c = rec.collectCount;
        if (!c || !Number.isInteger(p.collectBaseline) || !Number.isInteger(p.collectReadCount)
          || p.collectReadCount !== p.collectBaseline + 1) return 'invalid-zero-placeholder-receipt';
        if (Number(c.baseline) !== p.collectBaseline || Number(c.readCount) !== p.collectReadCount
          || !validAt(p.collectConfirmedAt) || Date.parse(c.confirmedAt || '') !== Date.parse(p.collectConfirmedAt)
          || Date.parse(rec.submittedAt || '') !== Date.parse(p.collectConfirmedAt)) return 'zero-placeholder-receipt-mismatch';
        if (!finiteScore(rec.score) || Number(rec.score) !== 0) return 'zero-placeholder-score-mismatch';
      }
    }
    return null;
  }

  function validProof(rec) { return !!rec && rec.offlineState === STATES.RESCORED && proofViolation(rec) === null; }

  /** 检查状态字段是否违反不变量；返回违规描述数组（空数组=合法）。 */
  function violations(rec) {
    const out = [];
    if (!rec || typeof rec !== 'object') return ['record-required'];
    const st = rec.offlineState;
    if (st !== undefined && st !== null && st !== '' && ALL_STATES.indexOf(st) < 0) out.push('unknown-state:' + String(st));
    if (rec.offlineGeneration !== undefined && (!Number.isInteger(rec.offlineGeneration) || rec.offlineGeneration < 0)) out.push('invalid-generation');
    if (st === STATES.RESCORED) {
      const pv = proofViolation(rec);
      if (pv) out.push(pv);
    } else {
      if (rec.offlineRescoredAt !== undefined && rec.offlineRescoredAt !== null && rec.offlineRescoredAt !== '') out.push('stale-rescored-timestamp');
      if (rec.offlineProof !== undefined && rec.offlineProof !== null) out.push('stale-proof');
    }
    return out;
  }

  function isValid(rec) { return violations(rec).length === 0; }

  /**
   * 唯一状态转换入口。
   * @returns {{ok:boolean, changed:boolean, from:?string, to:?string, reason?:string, ignored?:boolean}}
   *   非法/迟到/重放事件返回 { ok:false, ignored:true } 且不修改记录；
   *   合法但幂等的重复事件返回 { ok:true, changed:false }。
   */
  function apply(rec, event, options) {
    if (!rec || typeof rec !== 'object') return { ok: false, changed: false, ignored: true, reason: 'invalid-record', from: null, to: null };
    if (!event || typeof event !== 'object' || !event.type) return { ok: false, changed: false, ignored: true, reason: 'invalid-event', from: null, to: null };
    const type = String(event.type);
    const nowAt = validAt(event.at) ? event.at : (options && validAt(options.at) ? options.at : new Date().toISOString());
    const from = (rec.offlineState === undefined || rec.offlineState === null || rec.offlineState === '') ? null : String(rec.offlineState);
    let changed = false;

    const done = function (extra) {
      if (rec.offlineState === '') delete rec.offlineState;
      const res = { ok: true, changed: changed, from: from, to: (rec.offlineState === undefined || rec.offlineState === null) ? null : rec.offlineState };
      if (extra && typeof extra === 'object') for (const k of Object.keys(extra)) res[k] = extra[k];
      return res;
    };
    const ignored = function (reason) {
      return { ok: false, changed: false, ignored: true, reason: reason, from: from, to: from };
    };
    const hasState = function (list) { return list.indexOf(from) >= 0; };

    switch (type) {
      case 'init': {
        if (from) return ignored('already-initialized');
        const st = event.state;
        if (st === undefined || st === null || st === '') {
          changed = clearProof(rec) || changed;
          return done();
        }
        if ([STATES.WAIT, STATES.UNDECIDED, STATES.HARD_REVIEW, STATES.GRADED].indexOf(st) < 0) return ignored('invalid-initial-state');
        rec.offlineState = st;
        rec.offlineGeneration = 1;
        clearProof(rec);
        changed = true;
        return done();
      }

      case 'import-scored': {
        if (from) return ignored('already-initialized');
        if (!finiteScore(rec.score)) return ignored('score-required');
        rec.score = Number(rec.score);
        rec.offlineScore = rec.score;
        bump(rec);
        rec.offlineState = STATES.RESCORED;
        setProof(rec, PROOF_KINDS.SITE_IMPORT, nowAt);
        changed = true;
        return done();
      }

      case 'dispatch': {
        if (from === STATES.SENT) return done();
        if (from !== STATES.WAIT) return ignored('dispatch-requires-wait');
        rec.offlineState = STATES.SENT;
        changed = true;
        return done();
      }

      case 'requeue': {
        if (from === STATES.WAIT) return done();
        if (from !== STATES.SENT) return ignored('requeue-requires-sent');
        bump(rec);
        clearProof(rec);
        rec.offlineState = STATES.WAIT;
        changed = true;
        return done();
      }

      case 'ai-undecidable': {
        const target = event.state === STATES.HARD_REVIEW ? STATES.HARD_REVIEW
          : (event.state === STATES.UNDECIDED ? STATES.UNDECIDED : null);
        if (!target) return ignored('invalid-target');
        if (!hasState([STATES.WAIT, STATES.SENT, STATES.HARD_REVIEW, STATES.UNDECIDED])) {
          return ignored('late-or-invalid-undecidable');
        }
        if (from === target) return done({ duplicate: true });
        bump(rec);
        clearProof(rec);
        rec.offlineState = target;
        changed = true;
        return done();
      }

      case 'ai-scored': {
        if (!finiteScore(event.score)) return ignored('score-required');
        const score = Number(event.score);
        if (!hasState([STATES.WAIT, STATES.SENT, STATES.HARD_REVIEW, STATES.UNDECIDED, STATES.GRADED])) {
          return ignored('late-result-cannot-overwrite');
        }
        if (from === STATES.GRADED && Number(rec.offlineScore) === score) {
          return done({ duplicate: true });
        }
        bump(rec);
        rec.offlineScore = score;
        rec.offlineState = STATES.GRADED;
        clearProof(rec);
        changed = true;
        return done({ duplicate: false });
      }

      // AI 复核改分 / 三评改分 / 教师定分待回写 / 同路改分：分数已变，必须重新回写。
      case 'require-writeback': {
        const hasScore = event.score !== undefined && event.score !== null;
        if (hasScore && !finiteScore(event.score)) return ignored('invalid-score');
        if (hasScore) rec.offlineScore = Number(event.score);
        if (!finiteScore(rec.offlineScore)) return ignored('score-required');
        bump(rec);
        clearProof(rec);
        // 新的一次评分或重判是新的回写任务：旧分数的重试次数、待老师标记和在途标记不能沿用。
        delete rec.writebackRetry;
        delete rec.writebackManualReview;
        delete rec.writebackPending;
        rec.offlineState = STATES.GRADED;
        changed = true;
        return done();
      }

      // 教师直判 / 教师在网站回评 / 尾卷直交已有独立回读证明。
      case 'teacher-direct': {
        const kind = event.kind && PROOF_KIND_LIST.indexOf(event.kind) >= 0 ? event.kind : PROOF_KINDS.TEACHER_DIRECT;
        if (event.score !== undefined && event.score !== null) {
          if (!finiteScore(event.score)) return ignored('invalid-score');
          rec.score = Number(event.score);
        }
        if (!finiteScore(rec.score)) return ignored('score-required');
        rec.score = Number(rec.score);
        // 终分与离线分保持同一份值：统计/回评计划以后不必再猜哪个才是“这次的分数”。
        rec.offlineScore = rec.score;
        bump(rec);
        rec.offlineState = STATES.RESCORED;
        setProof(rec, kind, nowAt, event.by ? { by: String(event.by) } : null);
        delete rec.writebackRetry;
        delete rec.writebackManualReview;
        delete rec.writebackPending;
        changed = true;
        return done();
      }

      case 'writeback-success': {
        if (event.score !== undefined && event.score !== null && !finiteScore(event.score)) return ignored('invalid-score');
        if (from === STATES.RESCORED) {
          if (event.score !== undefined && event.score !== null && Math.abs(Number(rec.score) - Number(event.score)) > 1e-9) {
            return ignored('score-mismatch');
          }
          return done({ duplicate: true });
        }
        if (from !== STATES.GRADED) return ignored('success-without-pending-writeback');
        if (event.generation !== undefined && event.generation !== null && Number(event.generation) !== generation(rec)) {
          return ignored('stale-generation');
        }
        if (event.score !== undefined && event.score !== null && Math.abs(Number(rec.offlineScore) - Number(event.score)) > 1e-9) {
          return ignored('score-mismatch');
        }
        if (!finiteScore(rec.offlineScore) && !finiteScore(rec.score) && !(event.score !== undefined && event.score !== null)) {
          return ignored('score-required');
        }
        const kind = event.kind && PROOF_KIND_LIST.indexOf(event.kind) >= 0 ? event.kind : PROOF_KINDS.WRITEBACK;
        const finalScore = event.score !== undefined && event.score !== null
          ? Number(event.score)
          : (finiteScore(rec.offlineScore) ? Number(rec.offlineScore) : Number(rec.score));
        rec.score = finalScore;
        rec.offlineState = STATES.RESCORED;
        setProof(rec, kind, nowAt);
        delete rec.writebackRetry;
        delete rec.writebackManualReview;
        delete rec.writebackPending;
        changed = true;
        return done();
      }

      case 'zero-placeholder': {
        // 网站采集时已逐份回读确认的 0 分占位，在 AI 合法判零后直接结清。
        // 这不是新写回，不产生流量、不重开回评、不冒充 writeback 证据。
        if (from === STATES.RESCORED) {
          if (rec.offlineProof && rec.offlineProof.kind === PROOF_KINDS.ZERO_PLACEHOLDER
            && finiteScore(rec.score) && Number(rec.score) === 0) return done({ duplicate: true });
          return ignored('already-rescored');
        }
        if (from !== STATES.GRADED) return ignored('zero-placeholder-without-graded-score');
        if (!finiteScore(rec.offlineScore) || Number(rec.offlineScore) !== 0) return ignored('not-zero');
        if (event.generation !== undefined && event.generation !== null && Number(event.generation) !== generation(rec)) return ignored('stale-generation');
        if (rec.offlineProof || rec.offlineRescoredAt || rec.zeroPlaceholderFinalizedAt) return ignored('prior-finalization');
        const receipt = event.receipt;
        if (!receipt || !Number.isInteger(receipt.baseline) || receipt.baseline < 0 || receipt.readCount !== receipt.baseline + 1
          || !validAt(receipt.confirmedAt)) return ignored('confirmed-receipt-required');
        const c = rec.collectCount;
        if (!c || Number(c.baseline) !== receipt.baseline || Number(c.readCount) !== receipt.readCount
          || Date.parse(c.confirmedAt || '') !== Date.parse(receipt.confirmedAt)
          || Date.parse(rec.submittedAt || '') !== Date.parse(receipt.confirmedAt)) return ignored('receipt-mismatch');
        rec.score = 0;
        rec.offlineState = STATES.RESCORED;
        setProof(rec, PROOF_KINDS.ZERO_PLACEHOLDER, nowAt, {
          collectBaseline: receipt.baseline,
          collectReadCount: receipt.readCount,
          collectConfirmedAt: receipt.confirmedAt
        });
        rec.zeroPlaceholderFinalizedAt = nowAt;
        rec.offlineResolvedBy = '零分直通（网站原占位0分）';
        rec.source = 'AI判零（网站零分占位）';
        delete rec.writebackRetry;
        delete rec.writebackManualReview;
        delete rec.writebackPending;
        changed = true;
        return done();
      }

      case 'writeback-failed': {
        // 只有“待回写”的 graded 才受理失败。rescored 已经有成功证明，迟到的失败回执
        // （例如成功响应丢失后渲染层补发的 failNote）不能把已写回的终态倒退。
        if (from !== STATES.GRADED) return ignored('not-pending-writeback');
        if (event.generation !== undefined && event.generation !== null && Number(event.generation) !== generation(rec)) {
          return ignored('stale-generation');
        }
        bump(rec);
        clearProof(rec);
        rec.offlineState = STATES.GRADED;
        changed = true;
        return done();
      }

      case 'reset': {
        if (!hasState([STATES.WAIT, STATES.SENT, STATES.GRADED, STATES.HARD_REVIEW, STATES.UNDECIDED])) {
          return ignored('reset-cannot-overwrite-written');
        }
        bump(rec);
        clearProof(rec);
        rec.offlineState = STATES.UNDECIDED;
        changed = true;
        return done();
      }

      // 兼容修复：graded 却没有 offlineScore（历史脏数据）→ 回到 sent 链路。
      case 'repair-no-score-sent': {
        if (from !== STATES.GRADED) return ignored('requires-graded');
        bump(rec);
        clearProof(rec);
        rec.offlineState = STATES.SENT;
        changed = true;
        return done();
      }

      // 启动/读取时的兼容归一化：只处理证明失效/残留字段，不伪造成功。
      case 'compat': {
        if (from && ALL_STATES.indexOf(from) < 0) return ignored('unknown-state');
        if (from === STATES.RESCORED) {
          if (proofViolation(rec) === null) return done();
          const sc = finiteScore(rec.offlineScore) ? Number(rec.offlineScore) : (finiteScore(rec.score) ? Number(rec.score) : NaN);
          clearProof(rec);
          rec.siteSubmitted = false;
          rec.siteSubmitState = 'unknown';
          delete rec.submittedAt;
          rec.offlineState = '';
          bump(rec);
          changed = true;
          if (Number.isFinite(sc)) {
            rec.offlineState = STATES.GRADED;
            rec.offlineScore = sc;
            rec.score = null;
          } else {
            rec.offlineState = STATES.UNDECIDED;
            rec.score = null;
          }
          return done();
        }
        changed = clearProof(rec) || changed;
        if (rec.offlineGeneration !== undefined && (!Number.isInteger(rec.offlineGeneration) || rec.offlineGeneration < 0)) {
          rec.offlineGeneration = 0;
          changed = true;
        }
        return done();
      }

      default:
        return ignored('unknown-event');
    }
  }

  return {
    version: 2,
    STATES: STATES,
    ALL_STATES: ALL_STATES,
    PROOF_KINDS: PROOF_KINDS,
    PROOF_KIND_LIST: PROOF_KIND_LIST,
    generation: generation,
    apply: apply,
    transition: apply,
    violations: violations,
    isValid: isValid,
    validProof: validProof,
    proofViolation: proofViolation
  };
});
