#!/usr/bin/env node
/**
 * 模块2-A：回评提交分数（独立脚本，真站验证通过 2026-12-10）
 *
 * 来源：从 AI阅卷工作台 抽取的回评路径。核心是"改架构前抓图"那条稳定路径：
 *   点 row_<密号> 行 → 确认页面显示的密号一致 → 填 input.ipt_score → 点 #submitMark → 验证该行分值变化
 * 不做密号二次校验(siteReadPaper)、不重登、不碰弹窗——像抓图一样简单直接。
 *
 * 前置：老师用带调试端口的 Edge 登录真站：
 *   msedge.exe --remote-debugging-port=9222 --user-data-dir=<独立目录> https://www.sipd.cn/
 * 确认站点页面已登录、能看到任务。
 *
 * 用法：
 *   node recheck-submit-score.mjs <任务json> [--limit N] [--check]
 *   任务json 格式：[{"s":"密号","v":"目标分","no":"卷号(可选)"}, ...]
 *   --check  只核对当前网站分值、不提交（干跑）
 *   --limit N 最多处理 N 份（默认全量）
 *
 * 结果：逐行写 submit-log.jsonl（ok=true 才算成功，支持断点续跑：重跑自动跳过已成功的）。
 */
import fs from 'fs';
import path from 'path';
import { connectSite, sleep } from '../_shared/cdp.mjs';
import { ensureReviewTable, clickReviewRow, readDisplayedSecret, readRowScore, fillScoreAndSubmit } from '../_shared/review.mjs';

const PORT = process.env.CDP_PORT || '9222';
const args = process.argv.slice(2);
const inputFile = args[0];
const limitIdx = args.indexOf('--limit');
const LIMIT = limitIdx >= 0 ? Number(args[limitIdx + 1]) : Infinity;
const CHECK_ONLY = args.includes('--check');
const LOG = path.join(path.dirname(inputFile || 'task.json'), 'submit-log.jsonl');

if (!inputFile || !fs.existsSync(inputFile)) {
  console.error('用法: node recheck-submit-score.mjs <任务json> [--limit N] [--check]');
  console.error('任务json: [{"s":"密号","v":"目标分","no":"卷号(可选)"}, ...]');
  process.exit(1);
}

let tasks = JSON.parse(fs.readFileSync(inputFile, 'utf8'));
if (!Array.isArray(tasks)) { console.error('任务json必须是数组'); process.exit(1); }

// 断点续跑：跳过已成功的
const done = new Set();
if (fs.existsSync(LOG)) {
  for (const l of fs.readFileSync(LOG, 'utf8').split('\n')) {
    try { const d = JSON.parse(l); if (d.ok) done.add(String(d.s)); } catch (e) {}
  }
}
tasks = tasks.filter(t => !done.has(String(t.s))).slice(0, LIMIT);
console.log(`本轮处理 ${tasks.length} 份（--check=${CHECK_ONLY}）`);

// ---- CDP 连接（统一走 03-模块拆分/_shared/cdp.mjs）----
const cdp = await connectSite({ port: PORT }).catch((e) => { console.error(e.message); process.exit(1); });
const log = o => { fs.appendFileSync(LOG, JSON.stringify(o) + '\n'); console.log(JSON.stringify(o)); };

// 回评表展开、点行、读密号/分数、填分提交统一走 _shared/review.mjs
const rowCount = await ensureReviewTable(cdp);
console.log(`回评表已展开 ${rowCount} 行`);

for (const p of tasks) {
  const SEC = String(p.s).trim();
  const TARGET = String(p.v).trim();
  try {
    if (CHECK_ONLY) {
      const siteScore = await readRowScore(cdp, SEC);
      log({ s: SEC, check: true, site: siteScore, target: TARGET, match: Number(siteScore) === Number(TARGET) });
      continue;
    }
    // 1. 点行
    const clicked = await clickReviewRow(cdp, SEC);
    if (!clicked || !clicked.ok) { log({ s: SEC, ok: false, err: '找不到行' }); continue; }
    await sleep(900);
    // 2. 确认页面密号（页面显示"密号：xxx"，与抓图模式一致——点开就认，不做额外 siteReadPaper 校验）
    const cur = await readDisplayedSecret(cdp);
    if (String(cur) !== SEC) { log({ s: SEC, ok: false, err: '密号不符:' + cur }); continue; }
    // 3. 填分 + 提交
    const filled = await fillScoreAndSubmit(cdp, TARGET);
    if (!filled || !filled.ok) { log({ s: SEC, ok: false, err: '填分/提交失败:' + (filled && filled.err) }); continue; }
    await sleep(1800);
    // 4. 验证网站该行分值真的变了
    const now = await readRowScore(cdp, SEC);
    if (Number(now) === Number(TARGET)) log({ s: SEC, ok: true, v: TARGET, at: new Date().toISOString() });
    else log({ s: SEC, ok: false, err: `提交后分值=${now} 期望${TARGET}` });
  } catch (e) {
    log({ s: SEC, ok: false, err: String(e && e.message || e).slice(0, 100) });
  }
}
cdp.close();
console.log('完成');
