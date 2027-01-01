'use strict';
/* 「难卷待判 / 待回评」只收还没有真分的待办。
 * 已结账的卷可能保留历史 recheckState / hard 标记，不能因此重新出现在可提交的教师回评表里。
 * 与主进程 pendingJudgement 同口径：离线卷只认 undecided / hard-review，且排除教师已定分。
 */
(function (root) {
  function isTeacherScored(r) {
    const source = String((r && r.source) || '');
    return /^教师/.test(source) || source === '老师直接判尾卷';
  }

  function needsTeacher(r) {
    if (!r || !String(r.no || '').trim()) return false;
    if (r.tailPred || r.tailConfirm || r.tailDirect) return false;
    if (isTeacherScored(r)) return false;
    if (r.offlineState) {
      if (r.offlineState === 'rescored') return false;
      if (r.offlineProof && r.offlineProof.kind === 'writeback') return false;
      return r.offlineState === 'undecided' || r.offlineState === 'hard-review';
    }
    // 没有离线状态机的旧数据沿用原难卷口径。
    if (r.recheckState === 'teacher') return false;
    const isHard = !!(r.hard || r.offlineDoubt || r.recheckState === 'undecided');
    const needTeacher = !!(r.pendingReview || r.recheckState === 'undecided' || r.score == null);
    return isHard && needTeacher;
  }

  const api = { isTeacherScored, needsTeacher };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.TeacherReviewQueue = api;
})(typeof window !== 'undefined' ? window : globalThis);
