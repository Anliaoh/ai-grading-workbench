#!/usr/bin/env node
/**
 * 模块1-B：子代理输出结果（读指令配套，从 AI阅卷工作台 抽取）
 *
 * 关键口径（老师定，别改）：
 *   ① 判完一份立刻 append 一行分数，**别攒、别整体重写**（软件看到分数行就马上回评）
 *   ② 理由后补一行 kind:'reason'（不带score），不覆盖分数行
 *   ③ 同一卷改口才写第二条分数行（最后一条为准）
 *
 * 用法：
 *   node append-result.mjs <result.jsonl路径> score '<JSON>'      # 分数行
 *   node append-result.mjs <result.jsonl路径> reason '<JSON>'     # 理由行
 *   node append-result.mjs <result.jsonl路径> batch               # 批量：从stdin逐行读JSON
 *
 * 分数行字段：{"no":"卷号","score":2,"decidable":true,"why":"...","points":[{"id","max","got"}],"annotations":[...]}
 *   判不了：score:null, decidable:false, doubt:"原因"
 * 理由行字段：{"no":"卷号","kind":"reason","why":"...","points":[...]}
 */
import fs from 'fs';
import path from 'path';

const args = process.argv.slice(2);
const resultFile = args[0];
const mode = args[1]; // score | reason | batch
if (!resultFile || !['score', 'reason', 'batch'].includes(mode)) {
  console.error('用法: node append-result.mjs <result.jsonl> <score|reason|batch> [JSON或stdin]');
  process.exit(1);
}
fs.mkdirSync(path.dirname(resultFile), { recursive: true });

function norm(x) {
  if (!x || !x.no) throw new Error('缺 no 卷号');
  const row = { at: new Date().toISOString(), no: String(x.no) };
  if (mode === 'score') {
    // 老师定的标准格式（和软件现有一模一样）：分数行只写 no/decidable/score/judgeMs，
    // why/points 一律走 reason 行后补。合并写虽不影响软件读分，但格式不符标准。
    row.decidable = x.decidable !== false;
    row.score = (row.decidable && x.score != null && Number.isFinite(Number(x.score))) ? Number(x.score) : null;
    if (!row.decidable) { row.doubt = String(x.doubt || x.why || 'AI判不了'); row.score = null; }
    if (x.judgeMs != null) row.judgeMs = Number(x.judgeMs) || 0;
  } else if (mode === 'reason') {
    row.kind = 'reason';
    row.why = String(x.why || '');
    if (Array.isArray(x.points)) row.points = x.points;
    if (Array.isArray(x.annotations)) row.annotations = x.annotations;
  }
  return row;
}

function append(row) { fs.appendFileSync(resultFile, JSON.stringify(row) + '\n', 'utf8'); console.log('OK ' + JSON.stringify(row)); }

try {
  if (mode === 'batch') {
    const text = fs.readFileSync(0, 'utf8');
    let n = 0;
    for (const l of text.split('\n')) {
      if (!l.trim()) continue;
      const x = JSON.parse(l);
      // batch 模式每行自带 _mode(score/reason)，默认 score
      const realMode = x._mode || 'score';
      const tmp = mode; // 复用 norm 需临时切 mode
      append(normWithMode(x, realMode));
      n++;
    }
    console.log(`批量写入 ${n} 行`);
  } else {
    append(norm(JSON.parse(args[2])));
  }
} catch (e) { console.error('写入失败: ' + (e.message || e)); process.exit(1); }

function normWithMode(x, m) {
  if (!x || !x.no) throw new Error('缺 no 卷号');
  const row = { at: new Date().toISOString(), no: String(x.no) };
  if (m === 'reason') { row.kind = 'reason'; row.why = String(x.why || ''); if (Array.isArray(x.points)) row.points = x.points; if (Array.isArray(x.annotations)) row.annotations = x.annotations; }
  else {
    row.decidable = x.decidable !== false;
    row.score = (row.decidable && x.score != null && Number.isFinite(Number(x.score))) ? Number(x.score) : null;
    if (!row.decidable) { row.doubt = String(x.doubt || x.why || 'AI判不了'); row.score = null; }
    if (x.judgeMs != null) row.judgeMs = Number(x.judgeMs) || 0;
  }
  return row;
}
