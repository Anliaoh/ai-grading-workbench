#!/usr/bin/env node
/**
 * 模块5：数据显示和页面展示（从 AI阅卷工作台 buildView 抽取，真站数据验证）
 *
 * 关键统计口径（老师反复定过，逐字照搬、别自作主张改）：
 *  已批改 done = 网站已阅(siteDone) − 本会话仍挂0分占位的份数(unrescored)；下限=本地真分localDone
 *  0分占位 = 所有非rescored(含难卷)——难卷用0分占位但算"待批改"
 *  假记录(空壳尾卷/已有二评真分)不扣
 *  难卷 hard = hard-review / undecided / (hard且无分)；待办=其中还没老师定分的
 *  红框进度 boxed / 判分进度 scored 两口径独立（老师12-07定，别混）
 *
 * 用法：
 *   node build-view.mjs <数据目录> [--html <输出.html>] [--json]
 *     <数据目录> 例：<DATA_DIR>/.data/.ai-grading-workbench
 *   --html 额外生成一个自包含HTML展示页（不依赖外部资源）
 *   --json 输出机器可读JSON（默认人类可读摘要）
 */
import fs from 'fs';
import path from 'path';

const args = process.argv.slice(2);
const dataDir = args[0];
const asJson = args.includes('--json');
const htmlIdx = args.indexOf('--html');
const htmlFile = htmlIdx >= 0 ? args[htmlIdx + 1] : null;
if (!dataDir || !fs.existsSync(dataDir)) { console.error('用法: node build-view.mjs <数据目录> [--html 输出.html] [--json]'); process.exit(1); }

function readJson(f, fb) { try { return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { return fb; } }
function glob(dir, suffix) { try { return fs.readdirSync(dir).filter(f => f.endsWith(suffix)).map(f => path.join(dir, f)); } catch (e) { return []; } }

// 找当前会话
const cur = readJson(path.join(dataDir, 'current-session.json'), null);
let sessFile = cur && cur.id ? path.join(dataDir, 'sessions', cur.id + '.json') : '';
if (!sessFile || !fs.existsSync(sessFile)) {
  const all = glob(path.join(dataDir, 'sessions'), '.json').sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  sessFile = all[0];
}
if (!sessFile) { console.error('找不到会话json'); process.exit(1); }
const s = readJson(sessFile, null);
if (!s) { console.error('会话json读取失败'); process.exit(1); }

const RECORED = 'rescored';
const isDoneRec = r => (r.offlineState ? r.offlineState === RECORED : r.score != null);
const offlineAny = (s.records || []).some(r => !!r.offlineState);
const localDone = (s.records || []).filter(isDoneRec).length;
const total = Number(s.config && s.config.totalPapers) > 0 ? Number(s.config.totalPapers) : (s.records || []).length;

// siteDone：config.siteReadCount 与 site-diagnostic.readCount 只上取（防抖动暴跌）
let siteDone = Math.max(0, Number(s.config && s.config.siteReadCount) || 0);
if (offlineAny) {
  const sd = readJson(path.join(dataDir, 'site-diagnostic.json'), null);
  const rc = Number(sd && sd.readCount);
  if (Number.isFinite(rc) && rc > siteDone) siteDone = rc;
}
// 0分占位（unrescored）：非rescored，排除假记录(空壳尾卷/已有二评真分)
const unrescored = (s.records || []).filter(r => {
  if (!r || !r.offlineState || r.offlineState === RECORED) return false;
  const isFakeTail = (r.score == null && r.siteSubmitState !== 'submitted' && !r.siteSubmitted)
    && (r.tailDirect || /^尾卷-[A-Z0-9]+$/.test(String(r.no || '')));
  if (isFakeTail) return false;
  const recheckScored = r.score != null && !!r.siteSubmitted && r.recheckScore != null;
  if (recheckScored) return false;
  return true;
}).length;
const siteAdjusted = Math.max(0, siteDone - unrescored);
const done = siteDone > 0 ? Math.min(total || siteAdjusted, Math.max(localDone, siteAdjusted)) : localDone;
const passed = offlineAny ? (s.records || []).filter(r => !!r.offlineState).length : (s.records || []).length;
const todo = Math.max(0, total - done);

// 难卷口径
const hardNos = (s.records || []).filter(r => r && (r.offlineState === 'hard-review'
  || r.offlineState === 'undecided' || (r.hard && r.score == null)));
const isTeacherScored = r => /^教师/.test(String(r.source || '')) || !!r.teacherComment;
const hard = hardNos.length;
const hardTodo = hardNos.filter(r => !isTeacherScored(r)).length;

// 判分进度 scored（老师口径：判分=AI已判断过的，和已批改一样；难卷算已判）
const scored = (s.records || []).filter(r => r.offlineState === RECORED
  || (r.score != null && r.offlineState === 'rescored')).length;
// 红框进度 boxed（老师口径：有分的卷要画框、画了才算；难卷因为按0分算所以算进度）
const boxed = (s.records || []).filter(r => r.offlineState === 'hard-review' || r.offlineState === 'undecided' || r.wasHard
  || (Array.isArray(r.annotations) && r.annotations.length) || (Array.isArray(r.offlineAnnotations) && r.offlineAnnotations.length)).length;

// 均分：本地有真分的卷（老师复核对齐后的score）
const scoredRecs = (s.records || []).filter(r => r.score != null && Number.isFinite(Number(r.score)));
const avg = scoredRecs.length ? scoredRecs.reduce((a, r) => a + Number(r.score), 0) / scoredRecs.length : 0;
const siteAvg = Number(readJson(path.join(dataDir, 'site-diagnostic.json'), null)?.avgScore) || 0;

const view = {
  session: s.id || '', subject: (s.config && s.config.subject) || s.subject || '',
  phase: s.phase || '', total, done, todo, passed,
  siteDone, siteAvg, unrescored, localDone,
  hard, hardTodo, scored, boxed,
  scoredCount: scoredRecs.length, localAvg: Number(avg.toFixed(2)),
  byState: (s.records || []).reduce((m, r) => { const k = String(r.offlineState || 'none'); m[k] = (m[k] || 0) + 1; return m; }, {}),
  pct: { done: total ? Math.round(done / total * 100) : 0, scored: total ? Math.round(scored / total * 100) : 0, boxed: total ? Math.round(boxed / total * 100) : 0 }
};

if (asJson) console.log(JSON.stringify(view, null, 2));
else {
  console.log(`会话: ${view.session}  学科: ${view.subject}  阶段: ${view.phase}`);
  console.log(`总份数 ${view.total}  |  已批改 ${view.done} (${view.pct.done}%)  |  待批改 ${view.todo}`);
  console.log(`网站已阅 ${view.siteDone}  网站均分 ${view.siteAvg}  本地均分 ${view.localAvg} (${view.scoredCount}份有分)`);
  console.log(`0分占位 ${view.unrescored}  本地真分 ${view.localDone}`);
  console.log(`难卷 ${view.hard} (待老师定分 ${view.hardTodo})`);
  console.log(`判分进度 ${view.scored} (${view.pct.scored}%)  红框进度 ${view.boxed} (${view.pct.boxed}%)  [两口径独立]`);
  console.log('状态分布', JSON.stringify(view.byState));
}

if (htmlFile) {
  const rows = Object.entries(view.byState).map(([k, v]) => `<tr><td>${k}</td><td>${v}</td></tr>`).join('');
  const html = `<!DOCTYPE html><html lang="zh"><head><meta charset="utf-8"><title>阅卷数据展示</title>
<style>body{font-family:system-ui;margin:24px;color:#222;background:#fafafa}h1{font-size:20px}.cards{display:flex;gap:12px;flex-wrap:wrap;margin:16px 0}.card{background:#fff;border:1px solid #ddd;border-radius:8px;padding:14px 18px;min-width:120px}.card b{font-size:24px;display:block;color:#1677ff}.card span{font-size:12px;color:#888}table{border-collapse:collapse;background:#fff}td,th{border:1px solid #ddd;padding:6px 12px;text-align:left}.bar{height:8px;background:#eee;border-radius:4px;overflow:hidden;width:100%}.bar>i{display:block;height:100%;background:#1677ff}</style></head><body>
<h1>阅卷数据展示 · ${view.session}</h1>
<p>学科 ${view.subject} · 阶段 ${view.phase} · 总份数 ${view.total}</p>
<div class="cards">
<div class="card"><b>${view.done}</b><span>已批改 ${view.pct.done}%</span></div>
<div class="card"><b>${view.todo}</b><span>待批改</span></div>
<div class="card"><b>${view.hard}</b><span>难卷(待定${view.hardTodo})</span></div>
<div class="card"><b>${view.siteAvg}</b><span>网站均分</span></div>
<div class="card"><b>${view.localAvg}</b><span>本地均分</span></div>
</div>
<p>判分进度 ${view.scored}/${view.total} (${view.pct.scored}%)<div class="bar"><i style="width:${view.pct.scored}%"></i></div></p>
<p>红框进度 ${view.boxed}/${view.total} (${view.pct.boxed}%)<div class="bar"><i style="width:${view.pct.boxed}%"></i></div></p>
<h3>状态分布</h3><table><tr><th>状态</th><th>份数</th></tr>${rows}</table>
</body></html>`;
  fs.writeFileSync(htmlFile, html, 'utf8');
  console.log('HTML已生成:', htmlFile);
}
