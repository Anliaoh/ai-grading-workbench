/* 界面逻辑：11环节流水线，围绕成绩表。调用 preload 暴露的 api。 */
const STEPS = [
  { n: 1, title: '记录', desc: '网站/账号/密码 → 登录任务列表' },
  { n: 2, title: '读取', desc: '题号/分发数/已阅量' },
  { n: 3, title: '建成绩表', desc: '回评下载补已阅卷三项' },
  { n: 4, title: '发布任务', desc: '过卷下载补原卷+密号' },
  { n: 5, title: '上传+选任务', desc: '上传试卷/答案、选本题建成绩表' },
  { n: 6, title: '一评', desc: '子代理判分+回评提交' },
  { n: 7, title: '尾卷', desc: '同路径提交老师分数' },
  { n: 8, title: '比对', desc: '成绩表逐份核对' },
  { n: 9, title: '二评', desc: '子代理判分+回评提交' },
  { n: 10, title: '再选任务', desc: '上传+切下一题' },
  { n: 11, title: '收工', desc: '核对三项齐' },
];

let currentStep = 1;
let tasks = [];           // 环节2读到的题号
let selectedTask = null;  // 选中的任务key
let cfgLocal = {};

const $ = id => document.getElementById(id);
const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function renderSteps() {
  $('steps').innerHTML = STEPS.map(s => `
    <div class="step ${s.n === currentStep ? 'active' : ''}" onclick="goStep(${s.n})">
      <span class="n">${s.n}</span><span>${s.title}</span>
    </div>`).join('');
}

function goStep(n) { currentStep = n; $('stepTitle').textContent = `环节${n} · ${STEPS[n-1].desc}`; renderSteps(); renderPanel(); }

function msg(text, ok = true) { const p = $('panel'); const d = document.createElement('div'); d.className = 'msg ' + (ok ? 'ok' : 'err'); d.textContent = text; p.insertBefore(d, p.firstChild); }
function logLine(text) { let l = $('logbox'); if (!l) { l = document.createElement('div'); l.id = 'logbox'; l.className = 'log'; $('panel').appendChild(l); } l.textContent += text + '\n'; l.scrollTop = l.scrollHeight; }

async function refreshBadge() {
  const st = await window.api.currentStats();
  $('taskBadge').textContent = selectedTask ? `${selectedTask} · ${st ? st.localRecords : 0}份` : '未选任务';
}

// ===== 各步骤面板 =====
async function renderPanel() {
  const fn = `panel${currentStep}`;
  if (typeof window[fn] === 'function') await window[fn]();
  await refreshBadge();
}

async function panel1() {
  cfgLocal = await window.api.config();
  $('panel').innerHTML = `<h3>环节1 · 记录网站信息</h3>
    <div class="hint">软件用记录的账号密码<b>自动登录自带的网站窗口</b>（不碰老师外部浏览器）。填好账号密码点①自动登录；老师随时可点②打开窗口查看软件在做什么。</div>
    <div class="row"><label>网站地址</label><input id="siteUrl" type="text" value="${esc(cfgLocal.siteUrl || 'https://www.sipd.cn/')}"></div>
    <div class="row"><label>账号</label><input id="account" type="text" value="${esc(cfgLocal.account || '')}"></div>
    <div class="row"><label>密码</label><input id="password" type="password" value="${esc(cfgLocal.password || '')}"></div>
    <div class="row"><button onclick="doStep1()">① 自动登录并进入任务列表</button><button class="ghost" onclick="doShowSite()">② 打开窗口看</button></div>`;
}
async function doShowSite() {
  const r = await window.api.showSiteWindow();
  msg(r.note || (r.ok ? '已打开网站窗口' : '打开失败'), r.ok);
}
async function doStep1() {
  const cfg = { siteUrl: $('siteUrl').value.trim(), account: $('account').value.trim(), password: $('password').value };
  const r = await window.api.step1(cfg);
  r.ok ? msg('已用当前浏览器登录态进入任务列表：' + (r.path || '')) : msg(r.error || '请先在浏览器手动登录', false);
}

async function panel2() {
  $('panel').innerHTML = `<h3>环节2 · 读取任务列表</h3>
    <div class="hint">读取网站任务列表页的所有题号、以及每题的「分发阅卷量」（老师截图的那一列，带"分发结束"）和「已阅量」（分发阅卷量的下一列）。实时更新。</div>
    <div class="row"><button onclick="doStep2()">读取任务列表</button></div>
    <div id="taskList"></div>`;
  const p = await window.api.progress();
  if (p.tasks && p.tasks.length) { tasks = p.tasks; showTaskList(p.tasks); }
}
async function doStep2() {
  const r = await window.api.step2();
  if (!r.ok) return msg('读取失败', false);
  tasks = r.tasks; showTaskList(tasks); msg(`读到 ${tasks.length} 道题`);
}
function showTaskList(ts) {
  $('taskList').innerHTML = `<div class="stats">${ts.map(t => `<div class="stat"><b>${esc(t.title)}</b><span>分发阅卷量 ${t.distributed} · 已阅量 ${t.siteRead}</span></div>`).join('')}</div>`;
}

async function panel3() {
  const st = await window.api.currentStats();
  $('panel').innerHTML = `<h3>环节3 · 建立成绩表（补齐已阅卷三项）</h3>
    <div class="hint">用回评下载脚本，把网站已阅的卷逐份补齐「原卷+密号+成绩」三项，得到本地记录数。已阅=0时回评表为空，本步自动跳过，直接走环节4过卷。</div>
    ${st ? `<div class="stats">${statHtml(st)}</div>` : '<div class="msg err">请先在环节5选任务</div>'}
    <div class="row"><button ${st ? '' : 'disabled'} onclick="doStep3()">补齐已阅卷</button></div>`;
}
async function doStep3() {
  msg('正在进入本题答题卡、读回评表、下载已阅卷…（每份约3秒，请稍候）');
  const r = await window.api.step3();
  if (r.skipped) {
    msg('⚠ 回评下载跳过：' + r.reason + '（本题回评表读到0条密号。若是已阅>0却读不到，点"打开窗口看"检查软件窗口当前在哪个页面）', false);
    return;  // 跳过时不自动跳走，让老师看清原因
  }
  msg(`✓ 补齐 ${r.added} 份、失败 ${r.failed} 份，本地记录 ${r.localRecords} 份。可继续环节4过卷。`);
}

async function panel4() {
  const st = await window.api.currentStats();
  const feedCount = st ? st.feedCount : 0;
  $('panel').innerHTML = `<h3>环节4 · 发布任务（零分过卷下载）</h3>
    <div class="hint">过卷量 = 发布数 − 尾卷数 − 本地记录数。逐份下载原卷+密号、提交1分占位，补进成绩表。按题号形成对应任务。</div>
    ${st ? `<div class="row"><label>尾卷数</label><input id="keepTail" type="number" value="${st.keepTail != null ? st.keepTail : 12}" min="0" onchange="window.api.setKeepTail(this.value);location.reload()"><span class="hint" style="margin:0;padding:4px 8px">默认12，可改（改完自动重算过卷量）</span></div>
    <div class="stats">${statHtml(st)}</div>
    <div class="row"><label>过卷量</label><b style="font-size:20px;color:#2563eb">${feedCount}</b><span>（发布${st.total} − 尾卷${st.keepTail||0} − 本地${st.localRecords}）</span></div>
    <div class="row"><button onclick="doStep4()">开始过卷下载 ${feedCount} 份</button></div>` : '<div class="msg err">请先选任务</div>'}`;
}
async function doStep4() {
  msg('正在过卷下载、提交1分占位…（每份约3秒）');
  const r = await window.api.step4();
  msg(r.ok ? `过卷完成：请求 ${r.requested} 份、成功补入 ${r.added} 份` : '过卷失败：' + JSON.stringify(r), r.ok);
  goStep(5);
}

async function panel5() {
  const list = await window.api.listTasks();
  const p = await window.api.progress();
  const cfg = await window.api.config();
  $('panel').innerHTML = `<h3>环节5 · 提交试卷/答案 + 选任务</h3>
    <div class="hint">上传本题的<b>评分标准（答案）</b>和<b>原卷</b>，再从网站任务里选一题建成绩表。评分标准会带进一评/二评的子代理指令。</div>
    <div class="ws-upload-grid">
      <div class="ws-upload-col">
        <div class="ws-upload-title"><b>① 题目 / 原卷</b><span>原题 + 参考答案</span></div>
        <div class="ws-drop" id="wsDropQuestion">
          <div class="ws-drop-main">拖入题目文件，或点这里选择</div>
          <div class="ws-drop-sub">原题、试卷、参考答案（PDF / Word / 图片 / 文本）</div>
          <input type="file" id="wsFileInputQuestion" multiple hidden>
        </div>
        <div class="ws-chips" id="wsChipsQuestion"></div>
      </div>
      <div class="ws-upload-col">
        <div class="ws-upload-title"><b>② 评分标准</b><span>给分点 / 评分细则</span></div>
        <div class="ws-drop" id="wsDropRubric">
          <div class="ws-drop-main">拖入评分标准，或点这里选择</div>
          <div class="ws-drop-sub">评分细则、给分点（PDF / Word / 文本）</div>
          <input type="file" id="wsFileInputRubric" multiple hidden>
        </div>
        <div class="ws-chips" id="wsChipsRubric"></div>
      </div>
    </div>
    <div class="ws-paste" id="wsPasteBox" contenteditable="true" data-placeholder="也可以在这里直接粘贴评分标准文字（会作为评分标准保存）">${esc(cfg.rubric || '')}</div>
    <div class="row"><span id="rubricStat" style="font-size:12px;color:#6b7280">${cfg.rubric ? '✓ 已有评分标准 ' + cfg.rubric.length + ' 字' : '尚未上传评分标准'}</span></div>
    <h4 style="margin-top:16px">③ 选任务</h4>
    ${(p.tasks && p.tasks.length ? p.tasks : tasks).map(t => `<div class="task-card ${selectedTask === t.key ? 'sel' : ''}" onclick="selectTask('${esc(JSON.stringify(t))}')"><b>${esc(t.title)}</b>　分发阅卷量 ${t.distributed} · 已阅量 ${t.siteRead}</div>`).join('') || '<div class="hint">先在环节2读取任务列表</div>'}
    <h4 style="margin-top:16px">已建成绩表</h4>
    ${list.length ? list.map(t => `<div class="task-card ${selectedTask === t.key ? 'sel' : ''}" onclick="selectTask('${esc(JSON.stringify({key:t.key,title:t.title}))}')"><b>${esc(t.title)}</b>　${t.records}份</div>`).join('') : '<div class="hint">还没有成绩表</div>'}`;
  bindUploadEvents();
}

// 绑定拖入/点击选择/粘贴（照旧软件上传区）
function bindUploadEvents() {
  const setup = (dropId, inputId, chipsId, kind) => {
    const drop = $(dropId), input = $(inputId), chips = $(chipsId);
    if (!drop) return;
    drop.onclick = () => input.click();
    input.onchange = () => { handleFiles(Array.from(input.files || []), kind, chips); input.value = ''; };
    drop.ondragover = e => { e.preventDefault(); drop.classList.add('over'); };
    drop.ondragleave = () => drop.classList.remove('over');
    drop.ondrop = e => {
      e.preventDefault(); drop.classList.remove('over');
      handleFiles(Array.from(e.dataTransfer.files || []), kind, chips);
    };
  };
  setup('wsDropQuestion', 'wsFileInputQuestion', 'wsChipsQuestion', 'question');
  setup('wsDropRubric', 'wsFileInputRubric', 'wsChipsRubric', 'rubric');
  // 粘贴框失焦时保存为评分标准
  const paste = $('wsPasteBox');
  if (paste) paste.onblur = async () => {
    const text = paste.innerText.trim();
    if (!text) return;
    const cfg = await window.api.config();
    if (text === (cfg.rubric || '')) return;
    cfg.rubric = text; cfg.rubricFile = '(粘贴)';
    await window.api.saveConfig(cfg);
    if ($('rubricStat')) $('rubricStat').textContent = `✓ 已保存粘贴的评分标准 ${text.length} 字`;
  };
}
async function handleFiles(files, kind, chipsEl) {
  if (!files.length) return;
  for (const f of files) {
    // Electron 45 移除了 File.path，必须用 webUtils.getPathForFile（preload 暴露）
    const fp = (window.api.getPathForFile && window.api.getPathForFile(f)) || f.path || '';
    if (!fp) { msg('拿不到文件路径：' + f.name + '（请用"点这里选择"，不要用拖拽）', false); continue; }
    if (kind === 'rubric') {
      const u = await window.api.uploadRubric(fp);
      if (u.ok) { msg(`✓ 评分标准已传：${u.chars}字`); if ($('rubricStat')) $('rubricStat').textContent = `✓ 已上传 ${u.chars} 字`; }
      else msg('评分标准上传失败：' + u.error, false);
    } else {
      const u = await window.api.uploadQuestion(fp);
      if (u.ok) msg(u.type === 'text' ? `✓ 题目材料已传：${f.name}（提取${u.chars}字）` : `✓ 原卷已传：${f.name}`);
      else msg('题目上传失败：' + u.error, false);
    }
    if (chipsEl) chipsEl.insertAdjacentHTML('beforeend', `<span class="ws-chip">${esc(f.name)}</span>`);
  }
}
async function doUploadRubric() {
  const r = await window.api.pickFile({ rubric: true });
  if (!r.ok || !r.files.length) return;
  const u = await window.api.uploadRubric(r.files[0]);
  if (u.ok) { msg(`✓ 评分标准已上传：${u.chars} 字（${u.type}）。预览：${u.preview.slice(0,80)}…`); $('rubricStat').textContent = `✓ 已上传 ${u.chars} 字`; }
  else msg('上传失败：' + u.error, false);
}
async function doUploadImage() {
  const r = await window.api.pickFile({ multi: true });
  if (!r.ok || !r.files.length) return;
  let ok = 0, fail = 0;
  for (const f of r.files) { const u = await window.api.uploadImage({ file: f }); u.ok ? ok++ : fail++; }
  msg(`原卷上传：成功 ${ok} 份、失败 ${fail} 份（存到数据 images 目录）`);
  $('imgStat').textContent = `✓ 已上传 ${ok} 张原卷`;
}
async function selectTask(jsonStr) {
  const t = JSON.parse(jsonStr);
  const info = { title: t.title, distributed: t.distributed || 0, siteRead: t.siteRead || 0 };
  const r = await window.api.selectTask({ key: t.key, info });
  selectedTask = t.key;
  msg(`已选任务：${t.title}`); goStep(3);
}

async function panel6() {
  const st = await window.api.currentStats();
  const recs = await window.api.currentRecords();
  $('panel').innerHTML = `<h3>环节6 · 一评（子代理判分 + 回评提交）</h3>
    <div class="hint">把成绩表里 downloaded 状态的原卷生成子代理批次 → 子代理判分写 result.jsonl → 回填成绩表 → 回评脚本提交分数。成绩三项+理由在下方显示。</div>
    <div class="row"><button onclick="doStep6Prepare()">生成一评批次</button><button class="ghost" onclick="doStep6Apply(false)">回填结果(不提交)</button><button onclick="doStep6Apply(true)">回填并回评提交</button></div>
    <div class="row"><label>结果文件</label><input id="resultFile6" type="text" placeholder="填批次目录(自动读全部路result)或单个result.jsonl" style="min-width:360px"></div>
    ${st ? `<div class="stats">${statHtml(st)}</div>` : ''}
    ${recs && recs.length ? `<h4>成绩表</h4>${tableHtml(recs)}` : ''}`;
}
let laneState = {};  // 缓存各路指令 {kind: {batches,annotate,classify}}
async function doStep6Prepare() {
  const r = await window.api.step6Prepare();
  if (!r.ok) return msg('生成失败：' + (r.error || ''), false);
  laneState.first = r;
  // 自动填结果文件框=批次目录（回填时自动读该目录全部路的result）
  if (r.batchDir && $('resultFile6')) $('resultFile6').value = r.batchDir;
  msg(`✓ 一评已拆 ${r.lanes} 路评分 + 红框 + 分类，共 ${r.count} 份。★主控指令已复制到剪贴板——粘到一个WB会话，主控会并行派全部路（每路用模块1读写文件判分）。结果文件框已自动填好批次目录。`);
  renderLaneList('first', r);
}
function renderLaneList(kind, r) {
  let box = $('laneBox');
  if (!box) { box = document.createElement('div'); box.id = 'laneBox'; $('panel').appendChild(box); }
  const rows = [
    ...r.batches.map(b => ({ label: `评分第${b.lane}路`, count: b.count, instruction: b.instruction, result: b.resultFile })),
    ...(r.annotate ? [{ label: '红框路', count: '', instruction: r.annotate.instruction, result: r.annotate.resultFile }] : []),
    ...(r.classify ? [{ label: '分类路', count: '', instruction: r.classify.instruction, result: r.classify.resultFile }] : [])
  ];
  box.innerHTML = `<h4 style="margin-top:14px">各路指令（每路粘到一个会话跑模块1）</h4>` + rows.map((x, i) => `
    <div class="row" style="justify-content:space-between;border-bottom:1px solid #eee;padding:6px 0">
      <span><b>${x.label}</b> ${x.count !== '' ? '· ' + x.count + '份' : ''}<br><span style="font-size:11px;color:#888">结果写到 ${esc(x.result)}</span></span>
      <button onclick="copyLane('${kind}',${i})">复制该路指令</button>
    </div>`).join('');
  box._rows = rows;
}
async function copyLane(kind, i) {
  const box = $('laneBox');
  const x = box._rows[i];
  const r = await window.api.copyText(x.instruction);
  logLine(`已复制【${x.label}】指令 ${r.chars} 字 → 粘到一个会话即可`);
  msg(`✓ 已复制【${x.label}】指令，粘到 WorkBuddy 一个会话运行（read-batch读→看图判→append-result写）`);
}
async function doStep6Apply(submit) {
  const file = $('resultFile6') && $('resultFile6').value.trim();
  if (!file) return msg('先填结果文件路径', false);
  const r = await window.api.step6Apply({ file, submit });
  msg(r.ok ? `回填 ${r.applied} 份、提交 ${r.submitted} 份` : '失败', r.ok);
  goStep(7);
}

async function panel7() {
  $('panel').innerHTML = `<h3>环节7 · 尾卷（同路径提交老师输入分数）</h3>
    <div class="hint">尾卷由老师逐份看图定分。输入密号和分数，走零分过卷的同路径提交。</div>
    <div class="row"><label>密号</label><input id="tailSec" type="text" placeholder="密号"><label>分数</label><input id="tailScore" type="number" style="min-width:80px"><button onclick="doStep7()">提交这一份</button></div>
    <div class="hint">多份可用逗号分隔：密号1:分数1,密号2:分数2</div>`;
}
async function doStep7() {
  const s = $('tailSec').value.trim(), v = $('tailScore').value.trim();
  let items = [];
  if (s.includes(':')) items = s.split(',').map(x => { const [a,b] = x.split(':'); return { secret: a.trim(), score: Number(b) }; });
  else items = [{ secret: s, score: Number(v) }];
  const r = await window.api.step7(items);
  msg(r.ok ? `提交 ${r.results.length} 份、成功 ${r.results.filter(x=>x.ok).length} 份` : '失败', r.ok);
  r.results.forEach(x => logLine(JSON.stringify(x)));
}

async function panel8() {
  $('panel').innerHTML = `<h3>环节8 · 成绩表比对（回评脚本逐份核对）</h3>
    <div class="hint">用回评脚本读网站每份的分值，和成绩表逐份比对，找出不一致的。</div>
    <div class="row"><button onclick="doStep8()">开始比对</button></div><div id="cmpResult"></div>`;
}
async function doStep8() {
  msg('正在逐份比对…');
  const r = await window.api.step8();
  $('cmpResult').innerHTML = r.ok ? `<div class="msg ok">一致 ${r.match} 份、不一致 ${r.mismatch} 份</div>${r.details && r.details.length ? `<table><tr><th>密号</th><th>成绩表</th><th>网站</th></tr>${r.details.map(d=>`<tr><td>${d.secret}</td><td>${d.tableScore}</td><td>${d.siteScore}</td></tr>`).join('')}</table>` : ''}` : `<div class="msg err">失败</div>`;
}

async function panel9() {
  const recs = await window.api.currentRecords();
  $('panel').innerHTML = `<h3>环节9 · 二评（成绩表判分 + 回评提交）</h3>
    <div class="hint">成绩表所有卷生成二评批次 → 子代理判分 → 回填 → 回评提交。</div>
    <div class="row"><button onclick="doStep9Prepare()">生成二评批次</button><button class="ghost" onclick="doStep9Apply(false)">回填结果</button><button onclick="doStep9Apply(true)">回填并回评提交</button></div>
    <div class="row"><label>结果文件</label><input id="resultFile9" type="text" placeholder="填二评批次目录或单个result.jsonl" style="min-width:360px"></div>
    ${recs && recs.length ? `<h4>成绩表</h4>${tableHtml(recs)}` : ''}`;
}
async function doStep9Prepare() {
  const r = await window.api.step9Prepare();
  if (!r.ok) return msg('生成失败：' + (r.error || ''), false);
  laneState.second = r;
  if (r.batchDir && $('resultFile9')) $('resultFile9').value = r.batchDir;
  msg(`✓ 二评已拆 ${r.lanes} 路，共 ${r.count} 份。★主控指令已复制——粘到一个WB会话并行派全部路。结果文件框已自动填好。`);
  renderLaneList('second', r);
}
async function doStep9Apply(submit) {
  const file = $('resultFile9') && $('resultFile9').value.trim();
  if (!file) return msg('先填结果文件路径', false);
  const r = await window.api.step9Apply({ file, submit });
  msg(r.ok ? `回填 ${r.applied} 份、提交 ${r.submitted} 份` : '失败', r.ok);
  goStep(10);
}

async function panel10() {
  await panel5();
  $('panel').insertAdjacentHTML('afterbegin', '<h3>环节10 · 再选任务</h3><div class="hint">切到下一题，重复环节3~9。选完自动回到建成绩表。</div>');
}

async function panel11() {
  const r = await window.api.step11();
  $('panel').innerHTML = `<h3>环节11 · 收工</h3>
    <div class="hint">核对成绩表三项齐（原卷+密号+成绩）。</div>
    <div class="msg ${r.ready ? 'ok' : 'err'}">${r.ready ? '可以收工' : '还没完成'}：三项齐 ${r.complete} 份</div>
    ${r.stats ? `<div class="stats">${statHtml(r.stats)}</div>` : ''}`;
}

// ===== 公共 =====
function statHtml(st) {
  return [['发布数',st.total],['本地记录',st.localRecords],['待过卷',st.feedCount],['有原卷',st.withImage],['有密号',st.withSecret],['有成绩',st.withScore],['三项齐',st.complete],['均分',st.avg],['尾卷',st.keepTail]]
    .map(([k,v]) => `<div class="stat"><b>${v}</b><span>${k}</span></div>`).join('');
}
function tableHtml(recs) {
  const head = '<tr><th>密号</th><th>原卷</th><th>成绩</th><th>状态</th><th>理由</th></tr>';
  const rows = recs.slice(0, 100).map(r => `<tr><td>${esc(r.secret)}</td><td>${r.image ? '✓' : '—'}</td><td>${r.score != null ? r.score : '—'}</td><td>${esc(r.state)}</td><td>${esc((r.why||'').slice(0,40))}</td></tr>`).join('');
  return `<table>${head}${rows}</table>${recs.length > 100 ? `<div class="hint">只显示前100份，共${recs.length}份</div>` : ''}`;
}

goStep(1);
