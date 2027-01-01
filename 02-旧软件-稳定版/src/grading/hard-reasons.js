'use strict';

// 难卷结果的两份理由必须分开保存：
// 1. judge：按评分标准逐点说明看到了什么、为什么得/不得分（能判的部分也要给依据）；
// 2. hard：具体说明哪一问/哪一空看不清、截断、涂改或标准有歧义，为什么不能唯一判分。
// 旧结果可能只有 why/doubt 中的一项；这里只负责识别，不把一项复制成另一项。

const PLACEHOLDERS = new Set([
  '见why', '见doubt', '见判分理由', '见难卷理由', '同上', '同判分理由',
  '同难卷理由', '略', '无', '见上', '如上', 'why', 'doubt', '理由', '卡点'
]);

function textOf(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
}

function normalize(value) {
  return textOf(value).replace(/[\s，。；：、,.!:;()（）【】\[\]"'“”‘’]/g, '').toLowerCase();
}

function isPlaceholder(value) {
  const normalized = normalize(value);
  return !normalized || PLACEHOLDERS.has(normalized);
}

function parse(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const judge = textOf(source.why || source.judgeReason || source.judgeWhy || source.scoreReason);
  const hard = textOf(source.doubt || source.hardReason || source.hardWhy);
  if (!judge || isPlaceholder(judge)) {
    return {
      ok: false,
      code: 'missing-hard-judge-reason',
      error: '难卷结果必须另给判分理由 why：逐点说明看得清的部分如何给/扣分，不能只写难卷卡点',
      judge, hard, judgeWhy: '', hardWhy: ''
    };
  }
  if (!hard || isPlaceholder(hard)) {
    return {
      ok: false,
      code: 'missing-hard-reason',
      error: '难卷结果必须另给难卷理由 doubt：具体写明哪一问/哪一空看不清、截断、涂改或标准有歧义',
      judge, hard, judgeWhy: '', hardWhy: ''
    };
  }
  if (normalize(judge) === normalize(hard)) {
    return {
      ok: false,
      code: 'duplicate-hard-reasons',
      error: '判分理由 why 与难卷理由 doubt 不能相同或互相复制，两份理由必须各自写清',
      judge, hard, judgeWhy: '', hardWhy: ''
    };
  }
  return {
    ok: true,
    code: '',
    error: '',
    judge: judge.slice(0, 300),
    hard: hard.slice(0, 200),
    judgeWhy: judge.slice(0, 300),
    hardWhy: hard.slice(0, 200)
  };
}

function view(rec) {
  const r = rec && typeof rec === 'object' ? rec : {};
  let judge = textOf(r.offlineJudgeWhy || r.judgeWhy || r.offlineWhy);
  let hard = textOf(r.offlineHardWhy || r.hardWhy || r.recheckHardWhy);
  const legacyDoubt = textOf(r.offlineDoubt || r.recheckDoubt);
  if (!hard && legacyDoubt && normalize(legacyDoubt) !== normalize(judge)) hard = legacyDoubt;
  // 旧记录有时把 AI 的判分理由放在 offlineDoubt；没有显式判分理由时才兼容读取。
  if (!judge && legacyDoubt && normalize(legacyDoubt) !== normalize(hard)) judge = legacyDoubt;
  if (isPlaceholder(judge) || judge === '难卷复评 3 次仍判不了，等老师定分') judge = '';
  if (isPlaceholder(hard)) hard = '';
  return { judgeWhy: judge, hardWhy: hard };
}

module.exports = { parse, view, normalize, isPlaceholder, PLACEHOLDERS };
