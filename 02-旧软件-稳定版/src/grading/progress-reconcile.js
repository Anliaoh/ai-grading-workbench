(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.GradingProgress = api;
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict';

  function count(value) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  }

  // 两本账：localFinalDone 是本机有证据的已回写份数，siteDone 是网站阅卷记录数。
  // canonical 的尾卷待办只在本地账内推导；网站多出无主记录时必须单列，不能继续当成尾卷催录。
  function reconcile(input) {
    const source = input || {};
    const total = count(source.total);
    const localFinalDone = Math.min(total, count(source.localFinalDone));
    const localAccounted = Math.min(total, Math.max(localFinalDone, count(source.localAccounted)));
    const siteDone = Math.min(total, count(source.siteDone));
    const externalRead = Math.min(total, count(source.externalRead));
    const keepTail = Math.min(total, count(source.keepTail));
    const expectedTailPending = Math.min(total, count(source.tailPending));
    const pendingLocal = count(source.pendingLocal);
    const firstPassTarget = Math.max(0, total - keepTail);
    const siteAhead = Math.max(0, siteDone - localFinalDone);
    const unattributedSite = Math.max(0, siteDone - Math.min(total, localAccounted + externalRead));
    const overTail = Math.max(0, siteDone - firstPassTarget);
    const siteRemaining = Math.max(0, total - siteDone);
    // 老师已在“看原卷给分”里逐份核准、并如实写回网站的外部记录，属于已完成的工作。
    // 只抵扣 canonical 的尾卷待办，不并入本机 AI 均分/速度，也不算成软件自己写回。
    // 抵扣上限是当前尾卷桶：有明确本地归属的待判/待回写不能被外部记录冒名冲掉。
    const creditedExternalRead = source.enabled
      ? Math.min(externalRead, expectedTailPending, Math.max(0, total - localFinalDone))
      : 0;
    const effectiveFinalDone = Math.min(total, localFinalDone + creditedExternalRead);
    const effectiveTodo = Math.max(0, total - effectiveFinalDone);
    const effectiveTailPending = Math.max(0, expectedTailPending - creditedExternalRead);
    // 只在本地流水线静止时报警：正在交卷/回写的短暂中间态里，网站计数可能先于本地记录落盘。
    const anomalous = !!(source.enabled && !source.archived && total > 0 && unattributedSite > 0 && pendingLocal === 0);
    const displayTailPending = anomalous ? Math.min(effectiveTailPending, siteRemaining) : effectiveTailPending;
    const message = anomalous
      ? '记录不一致：网站已阅 ' + siteDone + '/' + total + '，本机已核对处理 ' + localAccounted + '/' + total
        + '，多出 ' + unattributedSite + ' 条网站记录没有本机归属。'
        + (overTail > 0 ? '本机首轮目标为 ' + firstPassTarget + ' 份，网站已多出 ' + overTail + ' 条。' : '')
        + '网站实际还剩 ' + siteRemaining + ' 份未阅，本机账上的尾卷待办为 ' + expectedTailPending
        + ' 份。两者不一致，已暂停按尾卷流程继续录入；请先核对多出的 ' + unattributedSite + ' 条成绩。'
      : '';
    return {
      checked: total > 0,
      anomalous,
      code: anomalous ? 'site-ahead' : 'ok',
      total,
      localFinalDone,
      localAccounted,
      siteDone,
      externalRead,
      keepTail,
      firstPassTarget,
      siteAhead,
      unattributedSite,
      overTail,
      siteRemaining,
      expectedTailPending,
      displayTailPending,
      creditedExternalRead,
      effectiveFinalDone,
      effectiveTodo,
      effectiveTailPending,
      pendingLocal,
      message
    };
  }

  return { reconcile };
});
