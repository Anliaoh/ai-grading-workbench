/**
 * 子代理指令生成（一评/二评）——点击"生成批次"时复制这条指令到剪贴板，老师粘到 WorkBuddy 会话。
 * 指令按模块1（01-子代理判分）的流程写：子代理只做「读batch → 看原卷判分 → 写result」，不碰网站。
 */

const MODULE_DIR = '<REPO>/publish/03-模块拆分/01-子代理判分';

function buildInstruction({ kind, batchFile, resultFile, taskNo, count, rubric, lane, lanes }) {
  const round = kind === 'second' ? '二评' : '一评';
  const laneInfo = lane ? `\n**你是第 ${lane}/${lanes || '?'} 路（lane-${lane}）。只读自己这一路的 batch、只写自己这一路的 result，别碰别的路。**\n` : '';
  const readScript = `${MODULE_DIR}/read-batch.mjs`;
  const writeScript = `${MODULE_DIR}/append-result.mjs`;
  const rubricSection = rubric ? `\n\n## 评分标准（rubric）\n${String(rubric).slice(0, 4000)}\n` : '\n\n（评分标准在 batch.json 的 rubric 字段里，第一步读batch时会显示，严格按它判）';
  return `你是阅卷子代理，执行【${round}】判分任务。**只读写本地文件，不碰网站、不登录、不提交分数。**
${laneInfo}
## 任务
本任务共 ${count} 份卷，按不同题号分工判分。

## 严格流程（照模块1）
1. 读指令（含评分标准、口径卡、本路卷清单）：
   \`node "${readScript}" "${batchFile}"\`
2. 对清单里每一份卷：用看图工具打开它的 image 路径（绝对路径），按 rubric + rules 逐得分点对位判分。
3. 判完一份**立刻**写分数行（别攒、别整体重写）：
   \`node "${writeScript}" "${resultFile}" score '{"no":"卷号","score":分数,"judgeMs":30000}'\`
   - 判不了：\`score '{"no":"卷号","decidable":false,"doubt":"原因"}'\`
4. 理由整理好后补一行（不带score，不覆盖分数）：
   \`node "${writeScript}" "${resultFile}" reason '{"no":"卷号","why":"逐得分点理由","points":[{"id":"得分点1","max":1,"got":1}]}'\`
5. 全部判完，确认 result.jsonl 里每份都有分数行。

## 口径（老师定，别改）
- 分数先行、理由后补，分两行写；分数行只写 no/decidable/score/judgeMs
- 同一卷改口才写第二条分数行（最后一条为准）
- 难卷(判不了) score=null、decidable=false，不算0分
${rubricSection}

## 文件
- 批次清单：\`${batchFile}\`
- 结果写到：\`${resultFile}\`（append-only，支持断点续跑）

## 完成后汇报
判了几份、分数分布、result.jsonl 路径。不要读与其它任务相关的文件。`;
}

module.exports = { buildInstruction };
