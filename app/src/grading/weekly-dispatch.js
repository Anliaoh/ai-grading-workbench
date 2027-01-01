(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WeeklyDispatch = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // 周测分发指令（Node-only，纯函数，不碰文件系统）。
  // 边界：WorkBuddy 在会话里等老师确认标准答案；确认后它自己立即派评分子代理。
  // 软件只后台接收老师确认的 rubric.ai.json 与子代理评分结果，不验收、不放行、不阻塞。
  // 每题的 p1 清单和评分子代理指令由软件在过卷阶段预生成。

  function cleanText(value) { return String(value == null ? '' : value).trim(); }
  function agentNameOf(no) {
    return 'weekly-q' + cleanText(no).replace(/[^0-9A-Za-z_-]+/g, '-');
  }
  function noListText(list) {
    return list.map(l => `第${l.no}题${l.title ? '（' + l.title + '）' : ''}`).join('、');
  }

  // 给周测总控本人用的单题「标准答案核对指令」。
  // opts: { no, title, childId, fullScore, scoreStep, root }
  // 返回 { ok, text } 或 { ok:false, error }。
  function buildWeeklyRubricPrompt(opts) {
    const o = opts && typeof opts === 'object' ? opts : {};
    const no = cleanText(o.no);
    if (!no) return { ok: false, error: '标准答案核对指令缺少题号' };
    const title = cleanText(o.title);
    const childId = cleanText(o.childId);
    if (!childId) return { ok: false, error: `第${no}题缺少子会话 ID` };
    const rootDir = cleanText(o.root).replace(/\\/g, '/').replace(/\/+$/, '');
    if (!rootDir) return { ok: false, error: `第${no}题缺少题目录` };
    const fullScore = Number(o.fullScore);
    if (!Number.isFinite(fullScore) || fullScore <= 0) return { ok: false, error: `第${no}题缺少有效满分` };
    const scoreStep = Number(o.scoreStep);
    if (!Number.isFinite(scoreStep) || scoreStep <= 0) return { ok: false, error: `第${no}题缺少有效给分步长` };
    const agent = agentNameOf(no);
    const lines = [
      `【周测·第${no}题 标准答案核对指令】${title ? '（' + title + '）' : ''}（由周测总控你本人执行；老师确认前不要派评分子代理）`,
      '',
      `本题在本次派发前必须先请老师确认评分标准。软件之前是否已收到 rubric 只代表文件收到，不代表老师确认；你只负责第${no}题，只碰下面这个独占目录：`,
      `  题目录：${rootDir}`,
      `  本题参考答案来源：${rootDir}/rubric-source.json`,
      '',
      '一、先核对（这一步绝不写文件）',
      `1. 读 ${rootDir}/rubric-source.json：优先看它的 text 字段（软件带入的参考答案原文；若带入的是整份卷子、含多道题，只取【第${no}题】这一题的答案原文，不要引用别的题）；text 为空时，再按 materials 里 exists=true 的原始答案文件看原版。原文可能含【详解】【解析】【小问N详解】等内容，这些只是背景资料，一律跳过，不得转述或摘录。`,
      '2. 本次周测所有待确认题要由总控在一条 WB 消息里一次性完整展示：每题只列出简洁的「标准答案要点」和拟定的「逐得分点＋每点分值」，不省略、不折叠、不逐题分开追问。分值必须用原答案的原始分制，不得自行折算量纲。不要展示详解、解析、解题思路、推导过程、原因说明或原文中的大段解释；标准答案必须保留，不加详解是为了让评分标准简洁。',
      '3. 老师明确回复一次「确认/对/可以」之前，绝对不要写任何一题的 rubric.ai.json，也不要派评分子代理；老师有修改就按老师修改后的内容重新展示并请老师确认。老师一次确认即对本次已展示的全部题目生效；之后立即为全部待确认题分别写 rubric.ai.json 并派子代理，不再逐题请老师确认。',
      '',
      '二、老师确认后，为本题写下面的文件（只写这一个 JSON）',
      `只写 ${rootDir}/rubric.ai.json（UTF-8，不要 BOM）；不要另建 weekly-q${no} 目录，不要把文件写到题目录之外。下面字段一个都不能少、不能写错：`,
      `  {"sessionId":"${childId}","questionNo":"${no}","maxScore":${fullScore},"originalMaxScore":${fullScore},"scoreStep":${scoreStep},"text":"……给评分子代理看的本题完整标准答案与评分细则……","images":[]}`,
      `- sessionId 必须逐字等于 "${childId}"；questionNo 必须是 "${no}"；maxScore 和 originalMaxScore 都必须是 ${fullScore}；scoreStep 必须是 ${scoreStep}。软件会后台接收并校验字段用于自动收结果，但这不构成派发条件，不要等它回执。`,
      `- text：只针对第${no}题的简洁评分标准——列出标准答案要点、每个得分点的给分条件、该点分值、可接受/不可接受的表述；不要详解、解析、解题思路、推导过程或原因说明，评分子代理只依据它判分。`,
      '- images：没有图形答案就写 []。',
      '',
      '三、收到老师确认并写好本题 rubric.ai.json 后立即派本题子代理（软件只负责后台接收，不审批、不阻塞）',
      '1. 写好本题 rubric.ai.json 就立即派下面的评分子代理；不要等软件生成、确认或任何回执，不要反复轮询 rubric-accepted.json，也不要等其它题。本题的 p1/batch.json 与 p1/instruction.md 已在过卷时预生成，评分子代理直接读取 rubric.ai.json 开判。',
      `2. 若稍后出现 ${rootDir}/rubric-error.json：读 error，只修正本题文件格式/字段后重写；不要改变老师已经确认的评分标准含义，也不要因此撤回或停止已派子代理。`,
      '3. 软件只后台接收 rubric 和评分结果，不派发、不许可；不要为了等软件的任何状态而推迟派发，更不要亲自判卷。',
      '',
      `四、老师确认并写完本题 rubric.ai.json 后立即派：只派 1 个评分子代理（子代理名 ${agent}，run_in_background=true）`,
      `- 给它的 prompt = 本题的【评分标准写好后立即派的评分子代理指令】全文（在周测总控你读的分发清单里；与过卷时预生成的 ${rootDir}/p1/instruction.md 相同），一个字都不要改。`,
      '- 该子代理只判这一题，结果写它自己的 p1/result.jsonl；软件会自动收分。你不亲自判卷、不碰阅卷网站。'
    ];
    return { ok: true, text: lines.join('\n') };
  }

  // opts: { parentId, file, lanes: [{ no, title, childId, prompt }] }
  // 需要老师确认的题在 lane 上标 { rubricFirst:true, prompt:核对指令, gradePrompt:老师确认后立即派的评分子代理指令 }。
  // 返回 { ok, laneCount, names, rubricFirst, text（写文件的全文）, clipboard（复制给老师粘到 WB 的短句） }。
  function buildWeeklyDispatchInstruction(opts) {
    const o = opts && typeof opts === 'object' ? opts : {};
    const parentId = cleanText(o.parentId);
    const list = Array.isArray(o.lanes) ? o.lanes : [];
    if (list.length < 2) return { ok: false, error: '周测分发至少需要两道题' };
    const lanes = [];
    const seen = new Set();
    for (let i = 0; i < list.length; i++) {
      const l = list[i] && typeof list[i] === 'object' ? list[i] : {};
      const no = cleanText(l.no);
      if (!no) return { ok: false, error: `第 ${i + 1} 个分发项缺少题号` };
      if (seen.has(no)) return { ok: false, error: `周测分发里第${no}题重复出现` };
      seen.add(no);
      const rubricFirst = l.rubricFirst === true;
      const prompt = String(l.prompt == null ? '' : l.prompt).trim();
      if (!prompt) return { ok: false, error: `第${no}题缺少子代理指令` };
      const gradePrompt = String(l.gradePrompt == null ? '' : l.gradePrompt).trim();
      if (rubricFirst && !gradePrompt) return { ok: false, error: `第${no}题缺少老师确认后派的评分子代理指令` };
      lanes.push({ lane: i + 1, no, title: cleanText(l.title), childId: cleanText(l.childId), agentName: agentNameOf(no), rubricFirst, prompt, gradePrompt });
    }
    const file = cleanText(o.file);
    const names = lanes.map(l => l.agentName);
    const count = lanes.length;
    const firstLanes = lanes.filter(l => l.rubricFirst);
    const readyLanes = lanes.filter(l => !l.rubricFirst);

    let head;
    let clipboard;
    const parts = [];
    if (!firstLanes.length) {
      head = [
        `你是我的【AI 阅卷·周测总控主控】。这是新会话。本周测共 ${count} 道题，你只负责把题分给 ${count} 个子代理并盯结果，不要亲自判卷。`,
        file ? `第一步：先读分发清单文件 ${file}。文件里每道题都有一段【子代理指令】全文（题目目录、batch.json、result.jsonl、输出格式都写死了，不要改）。`
          : '第一步：读下面每道题的【子代理指令】全文（目录、batch.json、result.jsonl、输出格式都写死了，不要改）。',
        '',
        `第二步：在同一条消息里并行发起 ${count} 个 Agent 调用（不要等一个判完再派下一个）：`,
        '- subagent_type 用 general-purpose，run_in_background: true，prompt 必须原样复制该题的【子代理指令】全文',
        ...lanes.map(l => `- 第${l.no}题${l.title ? '（' + l.title + '）' : ''} → 子代理名 ${l.agentName}（子会话 ${l.childId || '—'}，第 ${l.lane} 路）`),
        '',
        '【规则】',
        '- 每个子代理只读写自己那道题的独占目录，绝不跨题、不碰别的题的目录，也不登录/操作阅卷网站、不自己回写分数。',
        '- 判分标准、看图和输出格式全部以该题【子代理指令】及老师确认的 rubric.ai.json 为准；每判完一份立刻写该题目录的 result.jsonl，不要攒批。',
        '- 软件只负责后台自动接收 result.jsonl、录入分数、汇入父任务账本；你只需等子代理跑完，回报每题判了多少份、有没有异常。',
        '- 全部子代理收工后回报一次即可；不要重复派第二遍。'
      ];
      parts.push(head.join('\n'));
      for (const l of lanes) {
        parts.push(''); parts.push('================================================================');
        parts.push(`【子代理指令·第${l.no}题】 子代理名=${l.agentName}  subagent_type=general-purpose  run_in_background=true`);
        parts.push('（prompt 原文从这里到下一道题分隔线之前全部复制，不要增删）');
        parts.push('================================================================'); parts.push(l.prompt);
      }
      clipboard = [
        `周测总控：把本周测 ${count} 道题分给 ${count} 个子代理并行判卷。`,
        file ? `先读分发清单文件：${file}` : '',
        `再在同一条消息里并行派 ${count} 个子代理（prompt 用文件里对应题的【子代理指令】原文）：`,
        ...lanes.map(l => `第${l.no}题 → ${l.agentName}`),
        '每个子代理只判自己那道题，软件会自动收分。'
      ].filter(Boolean).join('\n');
    } else {
      head = [
        `你是我的【AI 阅卷·周测总控主控】。这是新会话。本周测共 ${count} 道题，其中 ${firstLanes.length} 道题还需要老师确认标准答案（${noListText(firstLanes)}），其余 ${readyLanes.length} 道可直接开判。你负责：①把待确认题的标准答案交给老师核对；②收到老师确认并写完对应 rubric.ai.json 后立即派该题评分子代理；③软件只后台接收 rubric 和结果，不审批、不派发、不阻塞。你不亲自判卷。`,
        file ? `第一步：先读分发清单文件 ${file}。文件里有每道题的【标准答案核对指令】和/或【子代理指令】全文（题目目录、rubric.ai.json、batch.json、result.jsonl、输出格式都写死了，不要改）。`
          : '第一步：读下面每道题对应的指令全文（目录、rubric.ai.json、batch.json、result.jsonl、输出格式都写死了，不要改）。',
        '',
        `第二步（只对需要老师确认的 ${firstLanes.length} 道题：${noListText(firstLanes)}）：由你本人按文件里各题的【标准答案核对指令】一次性批量核对：`,
        '- 先把全部待确认题在一条 WB 消息里完整展示给老师：每题列出题号/标题、简洁的标准答案要点（保留原意和原始分制，不加详解）、你拟定的逐得分点与每点分值；不要展示详解、解析、解题思路、推导过程或大段原因说明。全部展示不省略，不逐题分开追问。老师确认前绝不写任何 rubric.ai.json，也不派这些题的评分子代理。',
        '- 老师一次回复「确认/对/可以」后，视为对本次已展示的全部题目确认；再一次性为全部待确认题分别写各自题目录的 rubric.ai.json（sessionId/questionNo/maxScore/originalMaxScore/scoreStep 一项都不能错），不再逐题请老师确认。老师有修改时就修改后的题重新展示并确认。',
        '- 收到老师确认后，在 WB 会话内直接为已确认题派评分子代理；不等软件验收、rubric-accepted.json 或任何回执，不以软件状态为派发条件。',
        '- 不要把确认拆成一题一题；必须全部待确认题一起展示、一次确认、批量落盘。',
        '',
        `第三步：老师确认且对应 rubric.ai.json 已写好，就在同一条消息里立即并行发起评分子代理调用（不用等其它题确认，更不用等软件）：`,
        '- subagent_type 用 general-purpose，run_in_background: true，subagent 名照每题标题里写的子代理名。',
        readyLanes.length ? `- 可直接开判的题（${noListText(readyLanes)}）：prompt 原样复制文件里该题的【子代理指令】全文。` : '',
        `- 老师确认后立即派的题（${noListText(firstLanes)}）：prompt 原样复制文件里该题的【老师确认后立即派的评分子代理指令】全文（与过卷时预生成的 p1/instruction.md 相同）。`,
        ...lanes.map(l => `- 第${l.no}题${l.title ? '（' + l.title + '）' : ''} → 子代理名 ${l.agentName}（子会话 ${l.childId || '—'}，第 ${l.lane} 路${l.rubricFirst ? '；先请老师确认，确认后直接派' : ''}）`),
        '',
        '【规则】',
        '- 每个评分子代理只读写自己那道题的独占目录，绝不跨题、不碰别的题的目录，也不登录/操作阅卷网站、不自己回写分数。',
        '- 评分标准、看图和输出格式以该题评分指令、老师确认的 rubric.ai.json 为准（batch.json 里的 rubric 只是软件后台同步的副本）；每判完一份立刻写该题目录的 result.jsonl，不要攒批。',
        '- 软件只负责后台自动接收 rubric.ai.json 与 result.jsonl、录入分数、汇入父任务账本；你只需等子代理跑完，回报每题判了多少份、有没有异常。',
        '- 全部子代理收工后回报一次即可；不要重复派第二遍。'
      ].filter(x => x !== '');
      parts.push(head.join('\n'));
      for (const l of lanes) {
        parts.push('');
        if (l.rubricFirst) {
          parts.push('================================================================');
          parts.push(`【标准答案核对指令·第${l.no}题】 由总控你本人执行（先请老师确认，确认后写 rubric.ai.json 并立即派子代理；软件只接收）`);
          parts.push('（核对指令原文从这里到下一个标题之前全部照做，不要增删）');
          parts.push('================================================================'); parts.push(l.prompt); parts.push('');
          parts.push('================================================================');
          parts.push(`【老师确认后立即派的评分子代理指令·第${l.no}题】 子代理名=${l.agentName}  subagent_type=general-purpose  run_in_background=true`);
          parts.push('（老师确认并写完该题 rubric.ai.json 后立即把下面原文派给评分子代理；不要等软件验收或任何回执。prompt 原文从这里到下一道题分隔线之前全部复制，不要增删）');
          parts.push('================================================================'); parts.push(l.gradePrompt);
        } else {
          parts.push('================================================================');
          parts.push(`【子代理指令·第${l.no}题】 子代理名=${l.agentName}  subagent_type=general-purpose  run_in_background=true`);
          parts.push('（prompt 原文从这里到下一道题分隔线之前全部复制，不要增删）');
          parts.push('================================================================'); parts.push(l.prompt);
        }
      }
      clipboard = [
        `周测总控：本周测共 ${count} 道题，其中 ${firstLanes.length} 道题（${noListText(firstLanes)}）还需要老师确认标准答案。软件只后台接收 rubric 和结果，不审批、不阻塞。`,
        file ? `先读分发清单文件：${file}` : '',
        `1) 你先按文件里的【标准答案核对指令】，把全部待确认题的简洁标准答案要点和拟定逐得分点一次性在同一条消息里完整展示（不要输出详解、解析、解题思路或推导过程）。老师一次确认后，立即为全部待确认题分别写 rubric.ai.json；写完直接派，不等软件验收或回执。`,
        `2) 老师确认后，在同一条消息里并行派 ${count} 个评分子代理：可直接开判的题立即派；待确认题收到老师确认后立即派（prompt 用文件里对应题的指令原文）：`,
        ...lanes.map(l => `第${l.no}题 → ${l.agentName}${l.rubricFirst ? '（老师确认后立即派）' : '（可直接派）'}`),
        '每个评分子代理只判自己那道题，软件会自动收分。'
      ].filter(Boolean).join('\n');
    }
    const text = parts.join('\n') + '\n';
    return {
      ok: true, laneCount: count, names, parentId, file, text, clipboard,
      rubricFirst: firstLanes.map(l => l.no),
      lanes: lanes.map(l => ({ lane: l.lane, no: l.no, agentName: l.agentName, childId: l.childId, rubricFirst: l.rubricFirst }))
    };
  }

  return { buildWeeklyDispatchInstruction, buildWeeklyRubricPrompt };
});
