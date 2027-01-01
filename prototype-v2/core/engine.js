/**
 * 新软件主控引擎——11个环节串成流程，围绕"当前任务的成绩表"走。
 * 每个环节一个方法，界面调用；状态写 progress.json，界面轮询刷新。
 *
 * 流程：
 *  1记录(网站/账号/密码→登录任务列表) → 2读取(题号/分发数/已阅量)
 *  → 3建成绩表(回评下载补已阅卷三项) → 4发布任务(算过卷量、零分过卷下载)
 *  → 5选任务(提交试卷答案) → 6一评(子代理判分+回评提交)
 *  → 7尾卷(同路径提交老师分数) → 8成绩表比对 → 9二评(子代理判分+回评提交)
 *  → 10再选任务 → 11收工
 */
const fs = require('fs');
const path = require('path');
const { CDP } = require('./cdp');
const { ElectronCDP } = require('./electron-cdp');
const { Site } = require('./site');
const { Feed } = require('./feed');
const { TaskTable, listTasks } = require('./score-table');
const { buildInstruction } = require('./instruction');
const { prepareLanes, DEFAULT_LANES } = require('./lanes');

class Engine {
  constructor(dataDir, port) {
    this.dataDir = dataDir;
    this.port = port || 9222;
    this.imgDir = path.join(dataDir, 'images');
    this.configFile = path.join(dataDir, 'config.json');
    this.progressFile = path.join(dataDir, 'progress.json');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(this.imgDir, { recursive: true });
    this.cdp = null; this.site = null; this.feed = null;
    this.table = null;
    this.currentTask = null;
    this._loadCurrent();
  }

  _loadCurrent() {
    try { this.currentTask = JSON.parse(fs.readFileSync(path.join(this.dataDir, 'current-task.json'), 'utf8')).key; } catch (e) {}
    if (this.currentTask) this.table = new TaskTable(path.join(this.dataDir, 'tables'), this.currentTask);
  }

  _progress(patch) {
    let p = {};
    try { p = JSON.parse(fs.readFileSync(this.progressFile, 'utf8')); } catch (e) {}
    Object.assign(p, patch, { at: new Date().toISOString() });
    fs.writeFileSync(this.progressFile, JSON.stringify(p, null, 2), 'utf8');
    return p;
  }
  progress() { try { return JSON.parse(fs.readFileSync(this.progressFile, 'utf8')); } catch (e) { return {}; } }

  // 绑定软件自带的浏览器窗口（老师在这个窗口登录，软件操作它）
  bindWindow(webContents) {
    this.windowWC = webContents;
    this.cdp = null; // 强制下次用新窗口重连
    this.site = null; this.feed = null;
    return { ok: true };
  }

  async _connect() {
    if (!this.cdp) {
      // 老师2026-12-10定：所有模块的浏览器操作都走软件自带的浏览器窗口，不连外部浏览器。
      if (!this.windowWC || this.windowWC.isDestroyed()) {
        throw new Error('软件自带的浏览器窗口未打开——请在环节1点「打开窗口」或重启软件');
      }
      this.cdp = new ElectronCDP(this.windowWC);
      await this.cdp.connect();
      this.site = new Site(this.port);
      this.site.cdp = this.cdp;
      this.feed = new Feed(this.cdp, this.imgDir);
    }
    return this.cdp;
  }

  config() { try { return JSON.parse(fs.readFileSync(this.configFile, 'utf8')); } catch (e) { return {}; } }
  saveConfig(cfg) { fs.writeFileSync(this.configFile, JSON.stringify(cfg, null, 2), 'utf8'); return { ok: true }; }

  // 环节1：记录网站/账号/密码 → 登录到任务列表页
  async step1_login(cfg) {
    if (cfg) this.saveConfig(cfg);
    const c = this.config();
    await this._connect();
    const r = await this.site.loginToTaskList(c);
    this._progress({ step: 1, login: r });
    return r;
  }

  // 环节2：读取任务列表（题号/分发数/已阅量）——解析成任务清单
  async step2_readTasks() {
    await this._connect();
    const r = await this.site.readTaskList();
    // 分发阅卷量（发布数，老师截图1） + 已阅量（老师截图2）——不要计划量
    const tasks = (r.tasks || []).map(t => ({
      key: t.title, title: t.title,
      distributed: Number(t.distributed) || 0,
      siteRead: Number(t.siteRead) || 0
    }));
    this._progress({ step: 2, tasks });
    return { ok: true, tasks };
  }

  // 环节5/10：选任务（建立/切换该任务的成绩表）
  selectTask(key, info) {
    this.currentTask = String(key || '').replace(/[\\/:*?"<>|]/g, '_');
    fs.writeFileSync(path.join(this.dataDir, 'current-task.json'), JSON.stringify({ key: this.currentTask }), 'utf8');
    this.table = new TaskTable(path.join(this.dataDir, 'tables'), this.currentTask);
    if (info) this.table.setMeta({ taskNo: info.title || key, title: info.title || key, total: Number(info.distributed) || 0, distributed: Number(info.distributed) || 0, siteRead: Number(info.siteRead) || 0, siteUrl: this.config().siteUrl || '' });
    this._progress({ step: 5, selectedTask: this.currentTask, table: this.table.stats() });
    return { ok: true, task: this.currentTask, table: this.table.stats() };
  }

  listTasks() { return listTasks(path.join(this.dataDir, 'tables')); }
  currentStats() { return this.table ? this.table.stats() : null; }
  currentRecords() { return this.table ? this.table.all() : []; }

  // 环节3：建立成绩表——回评下载补齐现有已阅卷三项（原卷+密号+成绩），得本地记录数
  // 策略：按密号列表下载（密号来自回评表；若给secrets就用给的，否则读回评表全部行的密号）
  async step3_buildTable(secrets, onProgress) {
    if (!this.table) return { ok: false, error: '先选任务(环节5)' };
    await this._connect();
    const taskNo = this.table.data.meta.taskNo;
    // 环节3不靠"当前页已阅量"判断（窗口可能停在任务列表/别的题，读到0就误判跳过——老师21:02踩过）。
    // 直接进选中任务的答题卡页、读回评表：读出几条密号就补几条，空表(已阅=0)自然跳过。
    if (!secrets || !secrets.length) {
      await this.feed.ensureReviewTable(taskNo);   // 内部会 enterPaper 进选中题、重开回评表、全展开
      secrets = await this.cdp.eval(`Array.from(document.querySelectorAll('#reviewTab tbody tr')).map(tr=>(tr.id||'').replace(/^row_/,'')).filter(Boolean)`) || [];
    }
    if (!secrets.length) {
      const r = { ok: true, skipped: true, reason: '回评表读到0条密号（本题可能还没阅过），跳过环节3走环节4过卷下载', added: 0, localRecords: this.table.all().length, stats: this.table.stats() };
      this._progress({ step: 3, build: r });
      return r;
    }
    let added = 0, failed = 0;
    for (const sec of secrets) {
      // 读该行分值 + 抓图
      const r = await this.feed.downloadBySecrets([sec], taskNo, onProgress);
      const one = r[0];
      if (one && one.ok && one.image) {
        this.table.upsert({ no: sec, secret: sec, image: one.image, score: one.score, state: 'submitted', source: '回评下载' });
        added++;
      } else failed++;
    }
    this._progress({ step: 3, build: { added, failed, localRecords: this.table.all().length } });
    return { ok: true, added, failed, localRecords: this.table.all().length, stats: this.table.stats() };
  }

  // 环节4：发布任务——过卷量=发布数-尾卷-本地记录数，零分过卷下载补进成绩表
  async step4_feed(count, onProgress) {
    if (!this.table) return { ok: false, error: '先选任务(环节5)' };
    await this._connect();
    const n = count != null ? Number(count) : this.table.feedCount();
    const taskNo = this.table.data.meta.taskNo;
    const placeholder = Number(this.config().placeholderScore != null ? this.config().placeholderScore : 1); // 老师定=1分占位
    const items = await this.feed.feedZero(n, taskNo, onProgress, placeholder);
    let added = 0;
    for (const it of items) {
      if (it.ok && it.secret) {
        this.table.upsert({ no: it.secret, secret: it.secret, image: it.image, state: 'downloaded', source: '零分过卷' });
        added++;
      }
    }
    this._progress({ step: 4, feed: { requested: n, added, stats: this.table.stats() } });
    return { ok: true, requested: n, added, stats: this.table.stats() };
  }

  // 环节6：一评——把成绩表中 downloaded 的原卷组成子代理批次，判分结果回填+回评提交
  // 这里生成子代理指令所需的文件（batch.json），子代理判分走模块1；results回填由 step6_applyResults 完成
  async step6_prepareFirst() {
    if (!this.table) return { ok: false, error: '先选任务' };
    const items = this.table.all().filter(r => r.state === 'downloaded' && r.image);
    const rubric = (this.config().rubric) || '';
    const n = Number(this.config().firstLanes) || DEFAULT_LANES.first;
    const plan = prepareLanes({ kind: 'first', taskKey: this.currentTask, taskNo: this.currentTask, items, rubric, baseDir: this.dataDir, laneCount: n });
    // 老师2026-12-10定：**还是WB会话主控来派活**——老师把这一整段粘到一个WB会话，
    // 主控用 Agent 工具在同一条消息并行派 N路评分+红框+分类。
    // 关键变化：每个子代理的 prompt 用【模块1】的读写文件逻辑（read-batch读→看图判→append-result写），
    // 替换掉旧软件那一大坨 complex 判分子代理指令。
    const lanePrompts = plan.batches.map(b => `\n### 第${b.lane}路（name="lane-${b.lane}"）的 prompt 全文：\n\`\`\`text\n${b.instruction}\n\`\`\``).join('\n');
    const master = `你是阅卷主控。本任务【${this.currentTask}】共 ${items.length} 份，已拆 ${n}路评分 + 1红框 + 1分类。

【立刻做】用 Agent 工具在**同一条消息里并行发起 ${n + 2} 个调用**（不要等第一个返回，不要只派一路）：
${plan.batches.map(b => `  - name="lane-${b.lane}"`).join('\n')}
  - name="annotate"（红框）
  - name="classify"（分类）
每个调用：subagent_type="general-purpose", run_in_background=true，prompt 用下面对应那一路的全文（一字不改）。

派完回一句"${n}路评分+红框+分类已启动"，结束回合。主会话不判卷、不写result、不轮询。

—— 以下是各路 prompt 全文（原样交给对应子代理）——
${lanePrompts}

### 红框路（name="annotate"）的 prompt 全文：
\`\`\`text
${plan.annotate.instruction}
\`\`\`

### 分类路（name="classify"）的 prompt 全文：
\`\`\`text
${plan.classify.instruction}
\`\`\``;
    this._progress({ step: 6, firstLanes: n, firstBatches: plan.batches.map(b => b.batchFile), firstPending: items.length });
    return { ok: true, lanes: n, batchDir: plan.batchDir, count: items.length, batches: plan.batches, annotate: plan.annotate, classify: plan.classify, instruction: master, hint: `主控指令已复制：粘到一个WB会话，主控会并行派${n}路评分+红框+分类（每路用模块1读写文件）` };
  }

  // 一评结果回填（读子代理 result.jsonl，按卷号回填成绩表）+ 回评提交分数
  // 回填：resultPath 可以是单个 jsonl、数组、或目录（自动读该任务所有 *-result.jsonl）
  async step6_applyResults(resultPath, submit) {
    if (!this.table) return { ok: false, error: '先选任务' };
    let files = [];
    if (Array.isArray(resultPath)) files = resultPath.filter(p => p && fs.existsSync(p));
    else if (resultPath && fs.existsSync(resultPath)) {
      const st = fs.statSync(resultPath);
      if (st.isDirectory()) files = fs.readdirSync(resultPath).filter(f => f.endsWith('-result.jsonl')).map(f => path.join(resultPath, f));
      else files = [resultPath];
    }
    if (!files.length) return { ok: false, error: '找不到结果文件（传jsonl路径、路径数组、或批次目录）' };

    const scores = {}, reasons = {}, annots = {};
    const classify = [];
    for (const f of files) {
      let lines = [];
      try { lines = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean); } catch (e) { continue; }
      const isAnnot = /红框/.test(path.basename(f));
      const isClassify = /分类/.test(path.basename(f));
      for (const l of lines) {
        let x; try { x = JSON.parse(l); } catch (e) { continue; }
        if (isClassify) { classify.push(x); continue; }
        if (!x || !x.no) continue;
        // 红框路：annotations
        if (isAnnot || (Array.isArray(x.annotations) && x.score == null && x.kind !== 'reason')) { annots[x.no] = x.annotations || []; continue; }
        if (x.kind === 'reason') { reasons[x.no] = x; continue; }
        if (x.score != null) scores[x.no] = x;  // 同卷多路结果：后者覆盖（最后一条为准）
      }
    }
    // 回填红框
    for (const [no, annotations] of Object.entries(annots)) this.table.upsert({ no, annotations });
    // 回填理由
    for (const [no, x] of Object.entries(reasons)) this.table.upsert({ no, why: x.why, points: x.points });
    // 回填分数 + 回评提交
    let applied = 0, submitted = 0;
    for (const [no, x] of Object.entries(scores)) {
      if (!this.table.getByNo(no)) continue;
      this.table.upsert({ no, score: x.score, state: submit ? 'submitted' : 'graded', round: 1, source: '一评' });
      applied++;
      if (submit) {
        await this._connect();
        const r = this.table.getByNo(no);
        const res = await this.feed.submitScore(r.secret, x.score, this.table.data.meta.taskNo);
        if (res.ok) submitted++;
      }
    }
    // 分类口径卡存到数据目录，供后续评分路复用
    if (classify.length) {
      fs.writeFileSync(path.join(this.dataDir, `${this.currentTask}-口径卡.json`), JSON.stringify(classify, null, 2), 'utf8');
    }
    this._progress({ step: 6, applied: { applied, submitted, annotations: Object.keys(annots).length, classify: classify.length } });
    return { ok: true, applied, submitted, annotations: Object.keys(annots).length, classify: classify.length, stats: this.table.stats() };
  }

  // 环节7：尾卷——同路径提交老师输入的分数
  async step7_tailSubmit(items) {
    // items: [{secret, score}]  老师逐份输入
    await this._connect();
    const results = [];
    for (const it of items) {
      const res = await this.feed.submitScore(it.secret, it.score, this.table ? this.table.data.meta.taskNo : '');
      if (res.ok && this.table) this.table.upsert({ no: it.secret, secret: it.secret, score: it.score, state: 'submitted', source: '尾卷老师定分' });
      results.push(res);
    }
    this._progress({ step: 7, tail: { total: items.length, ok: results.filter(r => r.ok).length } });
    return { ok: true, results };
  }

  // 环节8：成绩表比对——回评脚本逐份核对网站分值是否=成绩表成绩
  async step8_compare(onProgress) {
    if (!this.table) return { ok: false, error: '先选任务' };
    await this._connect();
    const taskNo = this.table.data.meta.taskNo;
    await this.feed.ensureReviewTable(taskNo);
    const recs = this.table.all().filter(r => r.secret && r.score != null);
    let match = 0, mismatch = [];
    for (const r of recs) {
      const siteScore = await this.cdp.eval(`(() => { const tr=document.getElementById('row_${r.secret}'); return tr&&tr.cells[1]?(tr.cells[1].innerText||'').trim():null; })()`);
      const ok = Number(siteScore) === Number(r.score);
      if (ok) { match++; this.table.upsert({ no: r.no, state: 'compared' }); }
      else mismatch.push({ secret: r.secret, tableScore: r.score, siteScore });
      if (onProgress) onProgress({ secret: r.secret, ok });
    }
    this._progress({ step: 8, compare: { match, mismatch: mismatch.length, details: mismatch.slice(0, 20) } });
    return { ok: true, match, mismatch: mismatch.length, details: mismatch };
  }

  // 环节9：二评——成绩表判分+回评提交（同一评定逻辑，round=2）
  async step9_prepareSecond() {
    if (!this.table) return { ok: false, error: '先选任务' };
    const items = this.table.all().filter(r => r.image);
    const rubric = (this.config().rubric) || '';
    const n = Number(this.config().secondLanes) || DEFAULT_LANES.second;
    const plan = prepareLanes({ kind: 'second', taskKey: this.currentTask, taskNo: this.currentTask, items, rubric, baseDir: this.dataDir, laneCount: n });
    // WB会话主控派活：每路 prompt 用模块1读写文件逻辑
    const lanePrompts = plan.batches.map(b => `\n### 第${b.lane}路（name="lane-${b.lane}"）的 prompt 全文：\n\`\`\`text\n${b.instruction}\n\`\`\``).join('\n');
    const master = `你是阅卷主控。本任务【${this.currentTask}】二评共 ${items.length} 份，已拆 ${n} 路。

【立刻做】用 Agent 工具在同一条消息里并行发起 ${n} 个调用：
${plan.batches.map(b => `  - name="lane-${b.lane}"`).join('\n')}
每个：subagent_type="general-purpose", run_in_background=true，prompt 用下面对应路全文（一字不改）。派完回一句"${n}路二评已启动"结束回合。主会话不判卷、不写result。

—— 各路 prompt 全文 ——
${lanePrompts}`;
    this._progress({ step: 9, secondLanes: n, secondBatches: plan.batches.map(b => b.batchFile), secondPending: items.length });
    return { ok: true, lanes: n, batchDir: plan.batchDir, count: items.length, batches: plan.batches, instruction: master, hint: `二评主控指令已复制：粘到一个WB会话并行派${n}路（每路模块1）` };
  }

  async step9_applyResults(resultFile, submit) {
    return await this.step6_applyResults(resultFile, submit); // 同一回填逻辑，round会在upsert里取max
  }

  // 环节11：收工——核对三项齐、网站分值一致
  step11_finish() {
    const stats = this.currentStats();
    const all = this.currentRecords();
    const complete = all.filter(r => this.table.complete(r)).length;
    const ready = stats && stats.total > 0 && complete >= stats.total - (stats.keepTail || 0);
    this._progress({ step: 11, finish: { ready, complete, stats } });
    return { ok: true, ready, complete, stats };
  }
}

module.exports = { Engine };
