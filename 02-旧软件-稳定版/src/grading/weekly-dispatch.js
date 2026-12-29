(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WeeklyDispatch = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // 周测分发指令（Node-only，纯函数，不碰文件系统）：
  // 老师点周测父任务的主按钮后，软件把「总控主控该干什么」和「每题子代理的完整指令」拼成一份文件，
  // 再把一段短句复制到剪贴板。老师在 WorkBuddy 新会话粘贴发送，主控读文件后按题并行派子代理，
  // 每个子代理只负责自己那道题的独占目录（由主进程用子会话的 offline 目录生成好传给这里）。

  function cleanText(value) { return String(value == null ? '' : value).trim(); }
  function agentNameOf(no) {
    return 'weekly-q' + cleanText(no).replace(/[^0-9A-Za-z_-]+/g, '-');
  }

  // opts: { parentId, file, lanes: [{ no, title, childId, prompt }] }
  // 返回 { ok, laneCount, names, text（写文件的全文）, clipboard（复制给老师粘到 WB 的短句） }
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
      const prompt = String(l.prompt == null ? '' : l.prompt).trim();
      if (!prompt) return { ok: false, error: `第${no}题缺少子代理指令` };
      lanes.push({
        lane: i + 1,
        no,
        title: cleanText(l.title),
        childId: cleanText(l.childId),
        agentName: agentNameOf(no),
        prompt
      });
    }
    const file = cleanText(o.file);
    const names = lanes.map(l => l.agentName);
    const count = lanes.length;

    const head = [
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
    const parts = [head.join('\n')];
    for (const l of lanes) {
      parts.push('');
      parts.push('================================================================');
      parts.push(`【子代理指令·第${l.no}题】 子代理名=${l.agentName}  subagent_type=general-purpose  run_in_background=true`);
      parts.push(`（prompt 原文从这里到下一道题分隔线之前全部复制，不要增删）`);
      parts.push('================================================================');
      parts.push(l.prompt);
    }
    const text = parts.join('\n') + '\n';

    const clipboard = [
      `周测总控：把本周测 ${count} 道题分给 ${count} 个子代理并行判卷。`,
      file ? `先读分发清单文件：${file}` : '',
      `再在同一条消息里并行派 ${count} 个子代理（prompt 用文件里对应题的【子代理指令】原文）：`,
      ...lanes.map(l => `第${l.no}题 → ${l.agentName}`),
      '每个子代理只判自己那道题，软件会自动收分。'
    ].filter(Boolean).join('\n');

    return { ok: true, laneCount: count, names, parentId, file, text, clipboard, lanes: lanes.map(l => ({ lane: l.lane, no: l.no, agentName: l.agentName, childId: l.childId })) };
  }

  return { buildWeeklyDispatchInstruction };
});
