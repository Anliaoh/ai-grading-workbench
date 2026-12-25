/* 成绩与进度状态规则（纯函数）。
 *
 * 主进程 require、渲染器 <script> 共用同一份规则，避免再出现：
 *   - 主进程说“收齐 75/75”，轻量刷新却按写回分显示 0% 的来回跳；
 *   - 本地已有分数/旧提交标记，就被当成“真分已经写回网站”。
 *
 * 这里只做无副作用的判定，不读写文件、不操作 DOM，也不启动任何任务。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.GradingState = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function fraction(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return 0;
    return Math.max(0, Math.min(1, n));
  }

  /**
   * 一份有终分的卷是否已经真实写回网站。
   *
   * 旧记录（没有 offlineState）沿用历史口径；离线卷必须同时满足：
   *   1. 有合法数字终分；
   *   2. 状态是 rescored，而不是 graded / undecided 等排队或待定状态；
   *   3. 有可解析的“本次新分实际写入时间” offlineRescoredAt；
   *   4. 同类卷自动改分若明确标记尚未同步，不算完成。
   *
   * 这样旧提交标记 siteSubmitState='submitted'、旧 offlineRescoredAt 或本地占位分
   * 都不能单独冒充新分已回写。
   */
  function isFinalScoreWritten(record) {
    const r = record;
    if (!r || r.score == null || r.score === '' || !Number.isFinite(Number(r.score))) return false;
    if (!r.offlineState) return true;
    if (r.offlineState !== 'rescored') return false;
    if (r.classifyRecheckAuto && r.classifyRecheckSynced === false) return false;
    if (!Number.isFinite(Date.parse(r.offlineRescoredAt || ''))) return false;
    // 新记录由状态机写入 offlineProof；证明的代号必须和当前 offlineGeneration 一致，
    // 旧代号写回的“迟到成功”不能把新排队的记录重新标成已写回。旧记录没有 proof 时沿用时间戳口径。
    if (r.offlineProof != null) {
      const p = r.offlineProof;
      if (typeof p !== 'object') return false;
      if (['writeback', 'teacher-site-reviewed', 'teacher-direct', 'tail-direct', 'site-import', 'collect-zero'].indexOf(p.kind) < 0) return false;
      if (!Number.isFinite(Date.parse(p.at || '')) || Date.parse(p.at) !== Date.parse(r.offlineRescoredAt)) return false;
      // 零分直通不是回写成功：它只结清已由逐份回执证明存在的网站零分占位。
      // 必须留下同一份回执的基线/回读/确认时间，只有证明没有证据仍不算完成。
      if (p.kind === 'collect-zero') {
        const c = r.collectCount;
        if (!c || !Number.isInteger(Number(p.collectBaseline)) || !Number.isInteger(Number(p.collectReadCount))) return false;
        if (Number(p.collectReadCount) !== Number(p.collectBaseline) + 1) return false;
        if (Number(c.baseline) !== Number(p.collectBaseline) || Number(c.readCount) !== Number(p.collectReadCount)) return false;
        if (!Number.isFinite(Date.parse(p.collectConfirmedAt || ''))) return false;
        if (Date.parse(p.collectConfirmedAt) !== Date.parse(c.confirmedAt || '') || Date.parse(c.confirmedAt) !== Date.parse(r.submittedAt || '')) return false;
        if (r.offlineScore !== undefined && r.offlineScore !== null && Number(r.offlineScore) !== 0) return false;
        if (!Number.isFinite(Number(r.score)) || Number(r.score) !== 0) return false;
      }
      if (p.generation != null) {
        const cur = Number.isInteger(Number(r.offlineGeneration)) ? Number(r.offlineGeneration) : 0;
        if (Number(p.generation) !== cur) return false;
      }
    }
    return true;
  }

  /**
   * 进度条的唯一比例公式。
   * 收卷阶段的分母是 collectTarget（passed/collectTarget）；
   * 收齐后直到判分真正启动归 UI 的阶段状态管理；进入判分/回写阶段才使用
   * canonical.progress（真分已写回数 / 总份数）。
   */
  function progressFraction(canonical, phase) {
    if (!canonical || typeof canonical !== 'object') return 0;
    const collecting = !!canonical.collecting && String(phase || '') !== 'done';
    if (collecting) {
      const target = Number(canonical.collectTarget) || 0;
      return target > 0 ? fraction((Number(canonical.passed) || 0) / target) : 0;
    }
    return fraction(canonical.progress);
  }

  /**
   * 主进程只递增自己的 revision；渲染器只比较同一会话的 revision。
   * session-summary（整包）和 session-stats（轻量）因此不再是谁先到谁覆盖。
   */
  function snapshotIsNewer(incoming, current) {
    if (!incoming || typeof incoming !== 'object') return false;
    if (!current) return true;
    if (String(incoming.sessionId || '') !== String(current.sessionId || '')) return true;
    const a = Number(incoming.revision);
    const b = Number(current.revision);
    if (!Number.isFinite(a)) return false;
    return !Number.isFinite(b) || a > b;
  }

  // 站点状态只分类一次。旧的布尔字段仍保留作兼容，但业务流程不再自行拼 ok/ready/taskList。
  function classifySiteStatus(st) {
    if (!st || !st.ok) return 'unavailable';
    if (st.loginPage) return 'login';
    if (st.reviewOpen) return 'review-overlay';
    if (st.taskList && !st.ready) return 'task-list';
    if (st.allDone) return 'all-done';
    if (st.ready && st.hasPaper) return 'marking';
    return 'loading';
  }

  return { version: 1, fraction, isFinalScoreWritten, progressFraction, snapshotIsNewer, classifySiteStatus };
});
