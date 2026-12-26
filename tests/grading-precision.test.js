'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..', '02-旧软件-稳定版');
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');

test('一评入账不再照收模型自报总分，改为逐点合计并留审计', () => {
  const at = main.indexOf("if (!r || r.offlineState === OFFLINE_RESCORED) return 0;", main.indexOf('function applyOfflineResult('));
  const block = main.slice(at, at + 15000);
  assert.ok(at > 0);
  assert.match(block, /GradeScoreContract\.reconcileScoringResult\(x, \{ maxScore: max, scoreStep:/);
  assert.match(block, /if \(!contract\.ok\) return rejectNonContractScore\(r, x, contract, max\)/);
  assert.match(block, /score-arithmetic-reconciled\.jsonl/);
  assert.match(block, /rule: 'derive-score-from-valid-points'/);
  assert.ok(block.indexOf('reconcileScoringResult') < block.indexOf("type: 'ai-scored', score"));
});

test('一评与复核指令都要求逐条核对学生答案证据，禁止扫关键词或替学生补答', () => {
  const rulesStart = main.indexOf('const GRADE_PRECISION_RULES_LINES = [');
  const rulesEnd = main.indexOf('function buildRecheckInstruction', rulesStart);
  assert.ok(rulesStart > 0 && rulesEnd > rulesStart);
  const rules = main.slice(rulesStart, rulesEnd);
  for (const phrase of [
    '不同小问、不同空位的文字不能挪来给分',
    '禁止先凭整体印象定一个宽松总分',
    '不得用常识替学生补全没写出的过程',
    '每点独立',
    '否定词、限定词、箭头和因果方向',
    '标准原文只是评分依据，不是学生的答案',
    '任一项拿不准就 decidable=false',
  ]) assert.ok(rules.includes(phrase), '缺少评分证据规则：' + phrase);

  const recheckStart = main.indexOf('function buildRecheckInstruction');
  const recheckEnd = main.indexOf('function buildRecheckWakeInstruction', recheckStart);
  const staticStart = main.indexOf('function buildStaticGradeInstruction');
  const staticEnd = main.indexOf('function buildOfflineInstruction', staticStart);
  assert.match(main.slice(recheckStart, recheckEnd), /\.\.\.GRADE_PRECISION_RULES_LINES/);
  assert.match(main.slice(staticStart, staticEnd), /\.\.\.GRADE_PRECISION_RULES_LINES/);
  // 旧的“同义表达写出正确意思即可”过于宽松；现应明确同义表达也须保留原意和完整程度。
  assert.doesNotMatch(main, /同义表达写出该点要求的正确意思即可/);
  assert.match(main, /仅出现相同名词、方向或残缺短语不算/);
});
