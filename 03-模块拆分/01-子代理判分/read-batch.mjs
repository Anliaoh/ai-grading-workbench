#!/usr/bin/env node
/**
 * 模块1-A：子代理读指令（一评/二评通用，从 AI阅卷工作台 抽取）
 *
 * 子代理只需两步：①用本脚本读本路任务清单+评分标准 ②看图判分、用 append-result.mjs 写结果。
 * 不碰网站、不登录、不提交分数——纯本地文件。
 *
 * 一评清单：offline/pK/batch.json（channel=grade-static，items含 no/image/points/maxScore）
 * 二评清单：wbproxy-recheck/lane-K/batch.json（second=true，items含 no/no图路径由items给）
 *
 * 用法：
 *   node read-batch.mjs <batch.json路径> [--pending] [--json]
 *   --pending  只列还没判的（读同目录 result.jsonl，跳过已出分数的卷）
 *   --json     输出机器可读 JSON（默认人类可读清单）
 *
 * 输出每卷：{no, image(绝对路径), points(得分点), maxScore}
 * 附：rubric 评分标准全文、rules 口径卡（老师在软件里确认过的判例）。
 */
import fs from 'fs';
import path from 'path';

const args = process.argv.slice(2);
const batchFile = args[0];
const pendingOnly = args.includes('--pending');
const asJson = args.includes('--json');
if (!batchFile || !fs.existsSync(batchFile)) {
  console.error('用法: node read-batch.mjs <batch.json路径> [--pending] [--json]');
  process.exit(1);
}
const dir = path.dirname(batchFile);
const batch = JSON.parse(fs.readFileSync(batchFile, 'utf8').replace(/^\uFEFF/, ''));
const isSecond = !!batch.second || batch.channel === 'recheck' || /recheck/.test(dir.replace(/\\/g, '/'));

// 已判卷集合（读同目录 result.jsonl，只认有 score 的分数行；kind:reason 不算）
const judged = new Set();
const resultFile = path.join(dir, 'result.jsonl');
if (fs.existsSync(resultFile)) {
  const seen = new Map();
  for (const l of fs.readFileSync(resultFile, 'utf8').split('\n')) {
    if (!l.trim()) continue;
    try {
      const x = JSON.parse(l);
      if (x && x.no && x.kind !== 'reason' && x.score != null) seen.set(String(x.no), x); // 同卷最后一条为准
    } catch (e) {}
  }
  for (const no of seen.keys()) judged.add(no);
}

const batchNos = new Set((Array.isArray(batch.items) ? batch.items : []).map(x => String(x.no || '')));
// 已判数只算本批次卷号集合里的（result.jsonl 可能混着别的会话/旧卷，不能全算）
const judgedInBatch = new Set([...judged].filter(no => batchNos.has(no)));
const items = (Array.isArray(batch.items) ? batch.items : []).map(x => {
  const img = String(x.image || '');
  return {
    no: String(x.no || ''),
    image: img && !path.isAbsolute(img) ? path.resolve(dir, img) : img,
    points: Array.isArray(x.points) ? x.points : [],
    maxScore: x.maxScore == null ? null : Number(x.maxScore),
    fixedScore: x.fixedScore != null ? Number(x.fixedScore) : null
  };
}).filter(x => x.no && (!pendingOnly || !judged.has(x.no)));

const out = {
  mode: isSecond ? '二评' : '一评',
  lane: batch.lane || null,
  channel: batch.channel || '',
  total: Number(batch.total) || items.length,
  pending: items.length,
  judgedCount: judgedInBatch.size,
  rubric: String(batch.rubric || ''),
  rules: batch.rules || null,
  items
};
if (asJson) console.log(JSON.stringify(out, null, 2));
else {
  console.log(`【${out.mode}·第${out.lane}路】清单 ${items.length} 份（已判 ${out.judgedCount}/${out.total}）`);
  console.log('--- 评分标准(rubric) ---');
  console.log(out.rubric.slice(0, 1500) || '(无)');
  if (out.rules && Array.isArray(out.rules.cards) && out.rules.cards.length) {
    console.log(`--- 口径卡 ${out.rules.cards.length} 条（老师确认过的判例）---`);
    for (const c of out.rules.cards.slice(0, 8)) console.log('  · ' + String(c.key || c.nos || '').slice(0, 80));
  }
  console.log('--- 本路卷清单 ---');
  for (const x of items) console.log(`  ${x.no}  ${x.image ? path.basename(x.image) : '(无图)'}  得分点${x.points.length}个 max=${x.maxScore}`);
}
