(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WeeklyDispatch = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // 周测分发指令（Node-only，纯函数，不碰文件系统）：
  // 老师点周测父任务的主按钮后，软件把「总控主控该干什么」和「每题子代理的完整指令」拼成一份文件，
  // 再把一段短句复制到剪贴板。老师在 WorkBuddy 新会话粘贴发送，主控读文件后按题并行派子代理，
  // 每个子代理只负责自己那道题的独占目录（由主进程用子会话的 offline 目录生成好传给这里）。
  //
  // 有的题还没有被老师验收的标准答案（rubric）时，走「标准答案先行」模板：总控本人先按该题的
  // 【标准答案核对指令】请老师确认并提交 rubric.ai.json；软件自动验收并生成 p1 的 batch/instruction 后，
  // 总控再按【验收后才派的评分子代理指令】派评分子代理。已验收的题不受影响。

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
      `【周测·第${no}题 标准答案核对指令】${title ? '（' + title + '）' : ''}（由周测总控你本人执行；验收通过前不要派评分子代理）`,
      '',
      `本题还没有被软件验收的评分标准（rubric），评分子代理暂时不能开判。你只负责第${no}题，只碰下面这个独占目录：`,
      `  题目录：${rootDir}`,
      `  本题参考答案来源：${rootDir}/rubric-source.json`,
      '',
      '一、先核对（这一步绝不写文件）',
      `1. 读 ${rootDir}/rubric-source.json：优先看它的 text 字段（软件带入的参考答案原文；若带入的是整份卷子、含多道题，只取【第${no}题】这一题的答案原文，不要引用别的题）；text 为空时，再按 materials 里 exists=true 的原始答案文件看原版。`,
      '2. 把本题的「参考答案原文」发到一个 WB 会话请老师确认（原文照列，不要改分值和意思）；同时把你拟定的「逐得分点＋每点分值」列给老师一起确认。分值必须用原答案的原始分制，不得自行折算量纲。',
      '3. 老师明确回复「确认/对/可以」之前，绝对不要写 rubric.ai.json；老师有修改就按老师修改后的内容重新列、再请老师确认。',
      '',
      '二、老师确认后，写下面的文件（只写这一个 JSON）',
      `写 ${rootDir}/rubric.ai.json（UTF-8，不要 BOM），下面字段一个都不能少、不能写错：`,
      `  {"sessionId":"${childId}","questionNo":"${no}","maxScore":${fullScore},"originalMaxScore":${fullScore},"scoreStep":${scoreStep},"text":"……给评分子代理看的本题完整标准答案与评分细则……","images":[]}`,
      `- sessionId 必须逐字等于 "${childId}"；questionNo 必须是 "${no}"；maxScore 和 originalMaxScore 都必须是 ${fullScore}；scoreStep 必须是 ${scoreStep}。软件会逐项硬校验这些值，写错会被拒收。`,
      `- text：只针对第${no}题的完整评分标准——列出每个得分点的给分条件、该点分值、可接受/不可接受的表述；评分子代理只依据它判分。`,
      '- images：没有图形答案就写 []。',
      '',
      '三、写完等软件验收（软件每秒自动读，不是你写完就生效）',
      `1. 反复检查 ${rootDir}/rubric-accepted.json 是否出现（每 2–3 秒看一次，最多等 90 秒；等待时可用一条 sleep 命令，不要空刷很多轮）。`,
      `2. 如果出现 ${rootDir}/rubric-error.json：读里面的 error，按 error 修正 rubric.ai.json 后重写，再回去等验收。`,
      `3. 看到 rubric-accepted.json 并且 ${rootDir}/p1/batch.json、${rootDir}/p1/instruction.md 已生成：第${no}题才算验收通过。验收通过前不要把这道题派给评分子代理。`,
      '',
      `四、验收通过后：只派 1 个评分子代理（子代理名 ${agent}，run_in_background=true）`,
      `- 给它的 prompt = 本题的【验收后才派的评分子代理指令】全文（在周测总控你读的分发清单里；与 ${rootDir}/p1/instruction.md 相同），一个字都不要改。`,
      '- 该子代理只判这一题，结果写它自己的 p1/result.jsonl；软件会自动收分。你不亲自判卷、不碰阅卷网站。'
    ];
    return { ok: true, text: lines.join('\n') };
  }

  // opts: { parentId, file, lanes: [{ no, title, childId, prompt }] }
  // 需要总控先核对标准答案的题在 lane 上标 { rubricFirst:true, prompt:核对指令, gradePrompt:验收后评分子代理指令 }。
  // 返回 { ok, laneCount, names, rubricFirst, text（写文件的全文）, clipboard（复制给老师粘到 WB 的短句） }
  // 或 { ok:false, error }。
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
      if (rubricFirst && !gradePrompt) return { ok: false, error: `第${no}题缺少标准答案验收后的评分子代理指令` };
      lanes.push({
        lane: i + 1,
        no,
        title: cleanText(l.title),
        childId: cleanText(l.childId),
        agentName: agentNameOf(no),
        rubricFirst,
        prompt,
        gradePrompt
      });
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
      // 全部已验收：保持旧模板原文（老测试与老用法逐字兼容）。
      head = [
        `你是我的【AI 阅卷·周测总控主控】。这是新会话。本周测共 ${count} 道题，你只负责把题分给 ${count} 个子代理并盯结果，不要亲自判卷。`,
        file ? `第一步：先读分发清单文件 ${file}。文件里每道题都有一段【子代理指令】全文（题目目录、batch.json、result.jsonl、输出格式都写死了，不要改）。`
          : '第一步：读下面每道题的【子代理指令】全文（目录、batch.json、result.jsonl、输出格式都写死了，不要改）。',
        '',
        `第二步：在同一条消息里并行发起 ${count} 个 Agent 调用（不要等一个判完再派下一个）：`,
        `- subagent_type 用 general-purpose，run_in_background: true，prompt 必须原样复制该题的【子代理指令】全文`,
        ...lanes.map(l => `- 第${l.no}题${l.title ? '（' + l.title + '）' : ''} → 子代理名 ${l.agentName}（子会话 ${l.childId || '—'}，第 ${l.lane} 路）`),
        '',
        '【规则】',
        `- 每个子代理只读写自己那道题的独占目录，绝不跨题、不碰别的题的目录，也不登录/操作阅卷网站、不自己回写分数。`,
        '- 判分标准、看图和输出格式全部以该题【子代理指令】为准；每判完一份立刻写该题目录的 result.jsonl，不要攒批。',
        '- 软件会定时自动读子代理写好的 result.jsonl 录入分数、汇入父任务账本；你只需等子代理跑完，回报每题判了多少份、有没有异常。',
        '- 全部子代理收工后回报一次即可；不要重复派第二遍。'
      ];
      parts.push(head.join('\n'));
      for (const l of lanes) {
        parts.push('');
        parts.push('================================================================');
        parts.push(`【子代理指令·第${l.no}题】 子代理名=${l.agentName}  subagent_type=general-purpose  run_in_background=true`);
        parts.push(`（prompt 原文从这里到下一道题分隔线之前全部复制，不要增删）`);
        parts.push('================================================================');
        parts.push(l.prompt);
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
        `你是我的【AI 阅卷·周测总控主控】。这是新会话。本周测共 ${count} 道题，其中 ${firstLanes.length} 道题还没有验收标准答案（${noListText(firstLanes)}），其余 ${readyLanes.length} 道已验收。你负责：①先亲自把这 ${firstLanes.length} 道题的标准答案跟老师核对、提交给软件验收；②全部验收后，再把 ${count} 道题分给 ${count} 个评分子代理并行判卷。你不亲自判卷。`,
        file ? `第一步：先读分发清单文件 ${file}。文件里有每道题的【标准答案核对指令】和/或【子代理指令】全文（题目目录、rubric.ai.json、batch.json、result.jsonl、输出格式都写死了，不要改）。`
          : '第一步：读下面每道题对应的指令全文（目录、rubric.ai.json、batch.json、result.jsonl、输出格式都写死了，不要改）。',
        '',
        `第二步（只对标准答案待验收的 ${firstLanes.length} 道题：${noListText(firstLanes)}）：由你本人按文件里各题的【标准答案核对指令】逐题执行：`,
        '- 逐题把「参考答案原文＋你拟的逐得分点与分值」发到这个 WB 会话请老师确认；老师确认前绝不写 rubric.ai.json。',
        '- 老师确认一题，才为那一道题按指令写该题目录的 rubric.ai.json（sessionId/questionNo/maxScore/originalMaxScore/scoreStep 一项都不能错）。',
        '- 写完先等软件自动验收：反复检查该题目录的 rubric-accepted.json 是否出现（每 2–3 秒看一次，最多等 90 秒）；出现 rubric-error.json 就按 error 修正后重交。',
        '- 验收成功的标志：该题目录出现 rubric-accepted.json，且 p1/batch.json、p1/instruction.md 已生成。验收通过前绝不把这些题派给评分子代理。',
        '- 老师在 WB 会话里确认时，请一题一题来（不要一次问多题），确认一题就立刻落盘验收一题，验收通过再问下一题。',
        '',
        `第三步：全部 ${firstLanes.length} 道待验收题都验收通过后，在同一条消息里并行发起 ${count} 个评分子代理调用（不要等一个判完再派下一个）：`,
        '- subagent_type 用 general-purpose，run_in_background: true，subagent 名照每题标题里写的子代理名。',
        readyLanes.length ? `- 已验收的题（${noListText(readyLanes)}）：prompt 原样复制文件里该题的【子代理指令】全文。` : '',
        `- 刚验收的题（${noListText(firstLanes)}）：prompt 原样复制文件里该题的【验收后才派的评分子代理指令】全文（与软件生成的 p1/instruction.md 相同）。`,
        ...lanes.map(l => `- 第${l.no}题${l.title ? '（' + l.title + '）' : ''} → 子代理名 ${l.agentName}（子会话 ${l.childId || '—'}，第 ${l.lane} 路${l.rubricFirst ? '；先验收标准答案，验收通过后才派' : ''}）`),
        '',
        '【规则】',
        '- 每个评分子代理只读写自己那道题的独占目录，绝不跨题、不碰别的题的目录，也不登录/操作阅卷网站、不自己回写分数。',
        '- 评分标准、看图和输出格式全部以该题评分指令（及其 batch.json 里的 rubric）为准；每判完一份立刻写该题目录的 result.jsonl，不要攒批。',
        '- 软件会定时自动读子代理写好的 result.jsonl 录入分数、汇入父任务账本；你只需等子代理跑完，回报每题判了多少份、有没有异常。',
        '- 全部子代理收工后回报一次即可；不要重复派第二遍。'
      ].filter(x => x !== '');
      parts.push(head.join('\n'));
      for (const l of lanes) {
        parts.push('');
        if (l.rubricFirst) {
          parts.push('================================================================');
          parts.push(`【标准答案核对指令·第${l.no}题】 由总控你本人执行（先请老师确认，再写 rubric.ai.json，等软件验收）`);
          parts.push('（核对指令原文从这里到下一个标题之前全部照做，不要增删）');
          parts.push('================================================================');
          parts.push(l.prompt);
          parts.push('');
          parts.push('================================================================');
          parts.push(`【验收后才派的评分子代理指令·第${l.no}题】 子代理名=${l.agentName}  subagent_type=general-purpose  run_in_background=true`);
          parts.push('（只有该题 rubric-accepted.json 出现、且 p1/batch.json 与 p1/instruction.md 已生成后，才把下面原文派给评分子代理；prompt 原文从这里到下一道题分隔线之前全部复制，不要增删）');
          parts.push('================================================================');
          parts.push(l.gradePrompt);
        } else {
          parts.push('================================================================');
          parts.push(`【子代理指令·第${l.no}题】 子代理名=${l.agentName}  subagent_type=general-purpose  run_in_background=true`);
          parts.push(`（prompt 原文从这里到下一道题分隔线之前全部复制，不要增删）`);
          parts.push('================================================================');
          parts.push(l.prompt);
        }
      }
      clipboard = [
        `周测总控：本周测共 ${count} 道题，其中 ${firstLanes.length} 道题（${noListText(firstLanes)}）还没有验收标准答案。`,
        file ? `先读分发清单文件：${file}` : '',
        `1) 你先按文件里的【标准答案核对指令】逐题请老师确认标准答案，写 rubric.ai.json，等软件验收（出现 rubric-accepted.json 与 p1/instruction.md）。验收通过前不要派这几题的评分子代理。`,
        `2) 全部验收通过后，再在同一条消息里并行派 ${count} 个评分子代理（prompt 用文件里对应题的【子代理指令】或【验收后才派的评分子代理指令】原文）：`,
        ...lanes.map(l => `第${l.no}题 → ${l.agentName}`),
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
