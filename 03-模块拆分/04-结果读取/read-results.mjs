#!/usr/bin/env node
/**
 * 模块4：阅卷和二评结果读取（独立脚本，从 AI阅卷工作台 抽取）
 *
 * 两种结果格式：
 *  一评：offline/pK/result.jsonl —— append-only JSONL。按行数游标只读新增；
 *        同卷多条以最后一条为准；kind:'reason' 是理由后补行(不带分)，不覆盖分数行。
 *  二评：wbproxy-recheck/lane-K/result.json —— 整批JSON(items[])。
 *        createdAt 必须与 lane-K/batch.json 的 createdAt 完全一致，否则是上一批旧结果，一条不读。
 *
 * 用法：
 *   node read-results.mjs first <数据目录> [--lane K] [--since N] [--json]
 *   node read-results.mjs second <数据目录> [--json]
 *     <数据目录> 例：<DATA_DIR>/.data/.ai-grading-workbench
 *   --lane K   只读写第K路(一评，默认全部 p1~p8)
 *   --since N  只输出游标N之后的新行(默认全部)
 *   --json     输出机器可读 JSON（默认人类可读摘要）
 *
 * 输出：每条 {no, score, decidable, why, doubt, points, annotations, lane, kind}
 * 一评分数最终态口径：判不了(hard/undecided)或 score=null 都算"难卷"，score 保留 null。
 */
import fs from 'fs';
import path from 'path';

const args = process.argv.slice(2);
const mode = args[0];                    // first | second
const dataDir = args[1];
const asJson = args.includes('--json');
const laneIdx = args.indexOf('--lane');
const onlyLane = laneIdx >= 0 ? Number(args[laneIdx + 1]) : null;
const sinceIdx = args.indexOf('--since');
const since = sinceIdx >= 0 ? Number(args[sinceIdx + 1]) : 0;

if (!['first', 'second'].includes(mode) || !dataDir || !fs.existsSync(dataDir)) {
  console.error('用法: node read-results.mjs <first|second> <数据目录> [--lane K] [--since N] [--json]');
  process.exit(1);
}

function readJson(f, fb) { try { const t = fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''); return JSON.parse(t); } catch (e) { return fb; } }
function readJsonl(f) {
  try {
    return fs.readFileSync(f, 'utf8').split('\n').map(l => l.trim()).filter(Boolean)
      .map(l => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean);
  } catch (e) { return []; }
}

function readFirst() {
  const offlineDir = path.join(dataDir, 'offline');
  const lanes = onlyLane ? [onlyLane] : [1, 2, 3, 4, 5, 6, 7, 8];
  const out = [];
  for (const k of lanes) {
    const f = path.join(offlineDir, `p${k}`, 'result.jsonl');
    if (!fs.existsSync(f)) continue;
    const rows = readJsonl(f);
    for (let i = since; i < rows.length; i++) {
      const x = rows[i];
      if (!x || !x.no) continue;
      // kind:'reason' 理由后补行：不带分，不覆盖分数行——单独标注，消费方别当分数
      out.push({
        no: String(x.no),
        score: x.kind === 'reason' || x.score == null ? null : Number(x.score),
        decidable: x.decidable !== false && x.kind !== 'reason',
        why: String(x.why || ''),
        doubt: String(x.doubt || ''),
        points: Array.isArray(x.points) ? x.points : [],
        annotations: Array.isArray(x.annotations) ? x.annotations : [],
        lane: k, row: i, kind: String(x.kind || 'score'), at: x.at || ''
      });
    }
  }
  return out;
}

function readSecond() {
  const rbDir = path.join(dataDir, 'wbproxy-recheck');
  const man = readJson(path.join(rbDir, 'manifest.json'), null);
  const lanes = (man && Array.isArray(man.lanes)) ? man.lanes.map(L => Number(L.lane)).filter(Boolean) : [1, 2, 3, 4, 5, 6, 7, 8];
  const out = [];
  let staleLanes = [];
  for (const k of lanes) {
    const batch = readJson(path.join(rbDir, `lane-${k}`, 'batch.json'), null);
    const res = readJson(path.join(rbDir, `lane-${k}`, 'result.json'), null);
    if (!batch || !res) continue;
    // 旧批防重放：createdAt 不一致，整路结论一条不读
    if (res.createdAt != null && String(res.createdAt) !== String(batch.createdAt)) { staleLanes.push(k); continue; }
    const items = Array.isArray(res) ? res : (Array.isArray(res.items) ? res.items : []);
    for (const x of items) {
      if (!x || !x.no) continue;
      const b = (batch.items || []).find(y => String(y.no) === String(x.no));
      out.push({
        no: String(x.no),
        score: x.score == null ? null : Number(x.score),
        decidable: x.decidable !== false,
        why: String(x.why || ''), doubt: String(x.doubt || ''),
        second: !!(b && b.second),
        fixedScore: b && b.fixedScore != null ? Number(b.fixedScore) : null,
        point: x.point || null,
        annotations: Array.isArray(x.annotations) ? x.annotations : [],
        lane: k
      });
    }
  }
  return { items: out, staleLanes };
}

const result = mode === 'first' ? readFirst() : readSecond();
if (asJson) {
  console.log(JSON.stringify(result, null, 2));
} else {
  const items = mode === 'first' ? result : result.items;
  const withScore = items.filter(x => x.score != null).length;
  const hard = items.filter(x => x.score == null).length;
  console.log(`模式=${mode} 数据目录=${dataDir}`);
  console.log(`读取结果 ${items.length} 条：有分 ${withScore}、难卷/无分 ${hard}`);
  if (mode === 'second' && result.staleLanes.length) console.log(`跳过旧批结果路: ${result.staleLanes.join(',')}`);
  const byLane = {};
  for (const x of items) byLane[x.lane] = (byLane[x.lane] || 0) + 1;
  console.log('各路条数', JSON.stringify(byLane));
  const avg = withScore ? (items.reduce((s, x) => s + (x.score || 0), 0) / withScore).toFixed(2) : '-';
  console.log('有分卷均分', avg);
  console.log('样例', JSON.stringify(items.slice(0, 3), null, 1));
}
