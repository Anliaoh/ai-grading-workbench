/**
 * 分路机制（照旧软件移植到新软件）：
 *   一评 = 8路评分 + 1红框路 + 1分类路
 *   二评 = 4路评分（复核）
 * 静态分区：每路一个 batch.json，子代理判完写 result.jsonl 收工（无派活/wake/relay）。
 * 红框/分类是常驻路，和评分路并行，不阻断判分主线（老师硬规则）。
 */
const fs = require('fs');
const path = require('path');
const { buildInstruction } = require('./instruction');

const DEFAULT_LANES = { first: 8, second: 4, annotate: 1, classify: 1 };

// 把卷平均分配到 N 路（round-robin，保证每路数量差≤1）
function splitToLanes(items, n) {
  const groups = Array.from({ length: n }, () => []);
  items.forEach((it, i) => groups[i % n].push(it));
  return groups;
}

// 生成一路的批次文件
function writeBatch(dir, file, meta, items) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ...meta, total: items.length, items }, null, 2), 'utf8');
}

/**
 * 生成一评/二评的 N 路批次 + 各路指令。
 * 返回 { batches:[{lane,batchFile,resultFile,instruction}], annotate:{...}, classify:{...} }
 */
function prepareLanes({ kind, taskKey, taskNo, items, rubric, baseDir, laneCount }) {
  const n = Math.max(1, Number(laneCount) || (kind === 'second' ? DEFAULT_LANES.second : DEFAULT_LANES.first));
  const round = kind === 'second' ? '二评' : '一评';
  const dir = path.join(baseDir, `tasks-${round}`);
  fs.mkdirSync(dir, { recursive: true });

  const groups = splitToLanes(items, n);
  const batches = [];
  for (let k = 1; k <= n; k++) {
    const batchFile = path.join(dir, `${taskKey}-${round}-p${k}-batch.json`);
    const resultFile = path.join(dir, `${taskKey}-${round}-p${k}-result.jsonl`);
    writeBatch(dir, batchFile, { channel: kind, round, taskNo, rubric, lane: k, lanes: n, second: kind === 'second' }, groups[k - 1]);
    const instruction = buildInstruction({
      kind, batchFile, resultFile, taskNo, count: groups[k - 1].length, rubric,
      lane: k, lanes: n
    });
    batches.push({ lane: k, batchFile, resultFile, count: groups[k - 1].length, instruction });
  }

  // 红框路 / 分类路（一评才派；二评通常只评分+改分）
  const extra = {};
  if (kind !== 'second') {
    const ab = path.join(dir, `${taskKey}-红框-batch.json`);
    const ar = path.join(dir, `${taskKey}-红框-result.jsonl`);
    writeBatch(dir, ab, { channel: 'annotate', taskNo, rubric, lane: 'annotate' }, items.map(r => ({ no: r.no, image: r.image, score: r.score, points: r.points, annotations: r.annotations || [] })));
    extra.annotate = { batchFile: ab, resultFile: ar, instruction: buildAnnotateInstruction(ab, ar, taskNo) };

    const cb = path.join(dir, `${taskKey}-分类-batch.json`);
    const cr = path.join(dir, `${taskKey}-分类-result.jsonl`);
    writeBatch(dir, cb, { channel: 'classify', taskNo, rubric, lane: 'classify' }, items.map(r => ({ no: r.no, image: r.image, score: r.score, why: r.why, points: r.points })));
    extra.classify = { batchFile: cb, resultFile: cr, instruction: buildClassifyInstruction(cb, cr, taskNo) };
  }
  return { ok: true, round, lanes: n, batchDir: dir, batches, ...extra };
}

function buildAnnotateInstruction(batchFile, resultFile, taskNo) {
  const MODULE = '<REPO>/publish/03-模块拆分/01-子代理判分';
  return `你是红框标注子代理（${taskNo}）。**常驻路**：跟评分结果边判边画框，不打分、不提交网站、不阻断评分主线。

## 读任务
node "${MODULE}/read-batch.mjs" "${batchFile}"

## 做什么
对清单里每份卷：看图，在有分数的得分点答案实际所在的那一行/那一段手写文字上画红框（坐标百分比）。
- 0分卷：如果明确空白/未作答，不画框；有内容但判0，在错处画框标"0分"
- 难卷(字迹不清/涂改)：画框标出存疑处

## 写结果（append 到 ${resultFile}，每份一行）
{"no":"卷号","annotations":[{"x":10.5,"y":20.3,"w":30,"h":8,"point":"得分点1","label":"得分点1·1分"}]}
坐标 x/y/w/h 都是图片宽高的百分比。理由想清楚后补 kind:'reason' 行（不带annotations）。

## 口径（老师定）
- 红框是附加功能，绝不能因此卡住判分/录入/阶段推进
- 每个得分点的框必须落在该得分点答案实际所在行，不猜段
- 分数先行的评分路会立刻回评，你画框跟上即可

完成后汇报画了几份。`;
}

function buildClassifyInstruction(batchFile, resultFile, taskNo) {
  const MODULE = '<REPO>/publish/03-模块拆分/01-子代理判分';
  return `你是同类卷分类子代理（${taskNo}）。**常驻路**：看原卷+评分结果，把同一根因的卷归成类、给出口径卡，不打分、不提交网站、不阻断主线。

## 读任务
node "${MODULE}/read-batch.mjs" "${batchFile}"

## 做什么
1. 看每份卷的图 + score/why/points，判断"判错/存疑"的根因是不是同一个
2. 同一根因的卷归为一类，给该类起 key（得分点id + 命中写法）+ 口径说明 + AI暂定给分
3. 空白卷(0分且未作答)、纯难卷(字迹不清)不参与分类

## 写结果（append 到 ${resultFile}，每类一行）
{"key":"得分点1|写法命中","pointId":"得分点1","match":"学生写法特征","why":"这一类为什么错/对","got":1,"max":2,"nos":["卷号1","卷号2"]}
另有改判建议：{"no":"卷号","suggestScore":新分,"why":"按口径卡应改"}

## 口径（老师定）
- 口径卡优先级：老师确认 > AI暂定 > 本地粗分卡
- 分类是附加功能，绝不因此卡住判分/录入
- 老师后面抽检改口径时，按新版快速更正

完成后汇报分了几类、每类几份。`;
}

module.exports = { prepareLanes, DEFAULT_LANES, splitToLanes };
