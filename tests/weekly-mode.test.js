const test = require('node:test');
const assert = require('node:assert/strict');
const W = require('../02-旧软件-稳定版/src/grading/weekly-mode.js');

const questions = [
  { no: '17', totalPapers: 79, keepTail: 2, rubric: '17题标准', fullScore: 12 },
  { no: '18', totalPapers: 80, keepTail: 3, rubric: '18题标准', fullScore: 10 }
];

test('周测按题独立保存标准、总数与留尾，不共用单一尾点', () => {
  const cfg = W.normalizeWeeklyConfig({ enabled: true, questions });
  assert.equal(cfg.ok, true);
  const plan = W.buildWeeklyPlan({ enabled: true, questions }, []);
  assert.equal(plan.lanes.length, 2);
  assert.deepEqual(plan.lanes.map(x => [x.lane, x.question.no, x.target, x.keepTail]), [[1, '17', 77, 2], [2, '18', 77, 3]]);
  assert.notEqual(plan.lanes[0].question.rubric, plan.lanes[1].question.rubric);
});

test('一题的已提交数只推进自己进度，不借用别题记录', () => {
  const q17 = { key: '17', no: '17', totalPapers: 79, keepTail: 2 };
  const recs = [
    { no: 'a', paperKey: '17', siteSubmitState: 'submitted', collectCount: 76 },
    { no: 'b', paperKey: '18', siteSubmitState: 'submitted', collectCount: 30 }
  ];
  assert.deepEqual(W.collectionState(q17, recs), { collected: 1, read: 76, total: 79, keepTail: 2, target: 77, ready: false });
});

test('已人工确认移除的重影记录只减本题有效目标，不把原始任务量改掉', () => {
  const cfg = W.normalizeWeeklyConfig({ enabled: true, questions: [{ no: '19', totalPapers: 87, keepTail: 1, dedupeDrops: 1 }, { no: '20', totalPapers: 87, keepTail: 1 }] });
  assert.equal(cfg.ok, true);
  assert.equal(cfg.questions[0].dedupeDrops, 1);
  assert.equal(cfg.questions[0].totalPapers, 87);
  assert.equal(cfg.questions[0].keepTail, 1);
  const recs = Array.from({ length: 85 }, (_, i) => ({ no: `q19-${i}`, paperKey: '19', siteSubmitState: 'submitted' }));
  const state = W.collectionState(cfg.questions[0], recs);
  assert.equal(state.collected, 85);
  assert.equal(state.target, 85);
  assert.equal(state.dedupeDrops, 1);
  assert.equal(state.ready, true);
  const capped = W.collectionState({ ...cfg.questions[0], dedupeDrops: 999 }, recs);
  assert.equal(capped.target, 0);
  assert.equal(capped.ready, false);
});

test('周测：老师已定分待写回仍算已收，不因站点状态变成 unknown 退回“过卷中”', () => {
  const q20 = { key: '20', no: '20', totalPapers: 3, keepTail: 1 };
  const recs = [
    { no: 'keep', paperKey: '20', siteSubmitState: 'submitted', siteSubmitted: true, collectCount: 1 },
    { no: 'hard1', paperKey: '20', siteSubmitState: 'unknown', siteSubmitted: false, collectCount: { readCount: 2, confirmedAt: '2026-12-29T12:34:57.070Z' }, offlineState: 'graded', offlineScore: 3 },
    { no: 'hard2', paperKey: '20', siteSubmitState: 'unknown', siteSubmitted: false, collectCount: { readCount: 3, confirmedAt: '2026-12-29T12:34:57.070Z' }, offlineState: 'graded', offlineScore: 5 }
  ];
  assert.deepEqual(W.collectionState(q20, recs), { collected: 3, read: 3, total: 3, keepTail: 1, target: 2, ready: true });
});

test('结果按题路由：题号错、卷号错、超满分都拒绝', () => {
  const q = W.normalizeWeeklyConfig({ enabled: true, questions }).questions[0];
  const own = { no: 'A1', paperKey: '17', paperTitle: '第17题' };
  assert.deepEqual(W.routeResult(q, own, { no: 'A1', score: 5 }), { ok: true, questionKey: '17', no: 'A1', score: 5 });
  assert.equal(W.routeResult(q, own, { no: 'A2', score: 5 }).code, 'paper-mismatch');
  assert.equal(W.routeResult(q, { ...own, paperKey: '18' }, { no: 'A1', score: 5 }).code, 'question-mismatch');
  assert.equal(W.routeResult(q, own, { no: 'A1', score: 13 }).code, 'score-out-of-range');
});

test('周测题号/标准缺失或重复不会静默回退到一题模式', () => {
  assert.equal(W.normalizeWeeklyConfig({ enabled: true, questions: [{ no: '17', rubric: '标准' }] }).ok, false);
  assert.equal(W.normalizeWeeklyConfig({ enabled: true, questions: [{ no: '17' }, { no: '17' }] }).ok, false);
  const q = W.normalizeWeeklyConfig({ enabled: true, questions: [{ no: '第17题' }, { no: '18' }] }).questions[0];
  assert.equal(W.routeResult(q, { no: 'A1', paperKey: '17' }, { no: 'A1', score: 0 }).ok, true);
});

test('过卷按卷面题目标题归属，拒绝未知题或别题标签', () => {
  const q = W.normalizeWeeklyConfig({ enabled: true, questions }).questions[0];
  const ok = W.admitPaper(q, { no: 'A1', paperTitle: '第17题' });
  assert.equal(ok.ok, true);
  assert.equal(ok.record.paperKey, '17');
  assert.equal(W.admitPaper(q, { no: 'A1', paperTitle: '第19题' }).code, 'paper-title-missing-or-unknown');
  assert.equal(W.admitPaper(q, { no: 'A1', paperTitle: '第18题', paperKey: '18' }).code, 'question-mismatch');
});

test('写回载荷只携带所属题号、卷号和分数，不携带别题数据', () => {
  const q = W.normalizeWeeklyConfig({ enabled: true, questions }).questions[1];
  const rec = { no: 'B7', paperTitle: '第18题', paperKey: '18' };
  const routed = W.toWriteback(q, rec, { no: 'B7', score: 10, questionKey: '17' });
  assert.deepEqual(routed, { ok: true, questionKey: '18', questionNo: '18', payload: { no: 'B7', score: 10 } });
  assert.equal(W.toWriteback(q, rec, { no: 'B7', score: 10, questionKey: '17' }).questionKey, '18');
  assert.equal(W.toWriteback(q, { ...rec, paperKey: '17' }, { no: 'B7', score: 10 }).code, 'question-mismatch');
});

test('周测看板按题独立统计已收、已判、待写回、已写回和留尾保留', () => {
  const raw = { enabled: true, questions: [{ no: '17', totalPapers: 3, keepTail: 1 }, { no: '18', totalPapers: 2, keepTail: 1 }] };
  const recs = [
    { no: 'A1', paperKey: '17', siteSubmitState: 'submitted', offlineState: 'rescored', offlineScore: 2, offlineProof: { kind: 'writeback' } },
    { no: 'A2', paperKey: '17', siteSubmitState: 'submitted', offlineState: 'graded', offlineScore: 3 },
    { no: 'A3', paperKey: '17', siteSubmitState: 'collecting' },
    { no: 'B1', paperKey: '18', siteSubmitState: 'submitted', offlineState: 'graded', offlineScore: 1 }
  ];
  const out = W.summarizeWeekly(raw, recs);
  assert.equal(out.ok, true);
  assert.deepEqual(out.lanes[0], { lane: 1, key: '17', no: '17', title: '第17题', fullScore: null, collected: 2, read: 0, total: 3, keepTail: 1, target: 2, ready: true, tailReserved: 1, scored: 2, pending: 1, written: 1 });
  assert.equal(out.lanes[1].collected, 1);
  assert.equal(out.lanes[1].scored, 1);
  assert.equal(out.lanes[1].written, 0);
  assert.equal(out.overall.target, 3);
  assert.equal(out.overall.collected, 3);
  // 原版工作台六格所需：批改均分只算已判出 offlineScore 的卷，未定分难卷单列 undecided（不改动 lane 既有字段）。
  assert.equal(out.overall.avgScore, 2);
  assert.equal(out.overall.writtenAvgScore, 2);
  assert.equal(out.overall.entered, 1);
  assert.equal(out.overall.enteredAvgScore, 2);
  assert.equal(out.overall.undecided, 0);
  assert.equal(out.allCollected, true);
});

test('周测看板：批改均分只取 graded/rescored 的有效 offlineScore，undecided 单独计难卷且不拉低均分', () => {
  const raw = { enabled: true, questions: [{ no: '17', totalPapers: 4, keepTail: 1 }, { no: '18', totalPapers: 3, keepTail: 1 }] };
  const recs = [
    { no: 'A1', paperKey: '17', offlineState: 'graded', offlineScore: 4 },
    { no: 'A2', paperKey: '17', offlineState: 'graded', offlineScore: 6 },
    { no: 'A3', paperKey: '17', offlineState: 'rescored', offlineScore: 0, offlineProof: { kind: 'collect-zero' } },
    { no: 'A4', paperKey: '17', offlineState: 'undecided', offlineScore: 12, hard: true },
    { no: 'B1', paperKey: '18', offlineState: 'undecided', hard: true },
    { no: 'B2', paperKey: '18', offlineState: 'pending' }
  ];
  const out = W.summarizeWeekly(raw, recs);
  assert.equal(out.overall.scored, 3);
  assert.equal(out.overall.undecided, 2);
  assert.equal(out.overall.avgScore, 3.3);
  // 录入均分只认真正写回成功（proof.kind=writeback）的卷；collect-zero 的 rescored 不算录入。
  assert.equal(out.overall.written, 0);
  assert.equal(out.overall.writtenAvgScore, null);
  // 已批改按网站已确认录入：collect-zero 的零分卷已在网站，计入已录入，不能算待录入。
  assert.equal(out.overall.entered, 1);
  assert.equal(out.overall.enteredAvgScore, 0);
  assert.equal(out.overall.pending, 2);
  assert.equal(out.lanes[0].scored, 3);
  assert.equal(out.lanes[0].pending, 2);
  assert.equal('undecided' in out.lanes[0], false);
});

test('周测看板：父页录入均分只取写回成功回执的卷，不拿未录入的 AI 分充数', () => {
  const raw = { enabled: true, questions: [{ no: '19', totalPapers: 5, keepTail: 1 }, { no: '20', totalPapers: 5, keepTail: 1 }] };
  const recs = [
    { no: 'A1', paperKey: '19', offlineState: 'rescored', offlineScore: 8, offlineProof: { kind: 'writeback' } },
    { no: 'A2', paperKey: '19', offlineState: 'rescored', offlineScore: 10, offlineProof: { kind: 'writeback' } },
    { no: 'A3', paperKey: '19', offlineState: 'graded', offlineScore: 12 },
    { no: 'B1', paperKey: '20', offlineState: 'rescored', offlineScore: 0, offlineProof: { kind: 'collect-zero' } },
    { no: 'B2', paperKey: '20', offlineState: 'undecided', hard: true, offlineScore: 99 }
  ];
  const out = W.summarizeWeekly(raw, recs);
  assert.equal(out.overall.scored, 4);
  assert.equal(out.overall.written, 2);
  assert.equal(out.overall.pending, 1);
  assert.equal(out.overall.undecided, 1);
  assert.equal(out.overall.avgScore, 7.5); // AI 已判口径：8+10+12+0 / 4
  assert.equal(out.overall.writtenAvgScore, 9);
  assert.equal(out.overall.entered, 3); // 两次真实写回 + 网站已确认的零分卷
  assert.equal(out.overall.enteredAvgScore, 6); // (8+10+0)/3
});

test('周测看板拒绝无题目标识的记录，不把未知卷算到任何题', () => {
  const raw = { enabled: true, questions: [{ no: '17', totalPapers: 2, keepTail: 1 }, { no: '18', totalPapers: 2, keepTail: 1 }] };
  const out = W.summarizeWeekly(raw, [{ no: 'A1', siteSubmitState: 'submitted', offlineState: 'graded', offlineScore: 2 }]);
  assert.equal(out.overall.collected, 0);
  assert.equal(out.allCollected, false);
});

test('周测看板均分按五题总分统计，不混成单题均分，也不猜未绑定的学生', () => {
  const raw = { enabled: true, questions: [17, 18, 19, 20, 21].map(no => ({ no: String(no), key: String(no), totalPapers: 4, keepTail: 1 })) };
  const scores = { 17: [8, 10], 18: [6, 7], 19: [11, 9], 20: [12, 13], 21: [10, 12] };
  const recs = [];
  for (const [qi, no] of [17, 18, 19, 20, 21].entries()) {
    scores[no].forEach((score, i) => recs.push({
      no: `q${no}-${i}`, paperKey: String(no), siteIdentity: { userCode: `S${i + 1}` },
      offlineState: 'rescored', offlineScore: score, offlineProof: { kind: 'writeback' }
    }));
  }
  // 只有单题分数的学生不能算成五题总分；缺身份的同题卷也不能靠顺序猜人。
  recs.push({ no: '17-only', paperKey: '17', siteIdentity: { userCode: 'ONLY17' }, offlineState: 'rescored', offlineScore: 12, offlineProof: { kind: 'writeback' } });
  recs.push({ no: '18-unbound-a', paperKey: '18', offlineState: 'rescored', offlineScore: 1 });
  recs.push({ no: '18-unbound-b', paperKey: '18', offlineState: 'rescored', offlineScore: 2 });
  const out = W.summarizeWeekly(raw, recs);
  // S1=8+6+11+12+10=47，S2=10+7+9+13+12=51；总分均分=(47+51)/2=49。
  assert.equal(out.overall.totalAvgScore, 49);
  assert.equal(out.overall.writtenTotalAvgScore, 49);
  assert.equal(out.overall.enteredTotalAvgScore, 49);
  assert.equal(out.overall.totalAvgStudents, 2);
  assert.equal(out.overall.enteredTotalAvgStudents, 2);
  // 旧单题口径字段保留给内部兼容，不能再被父页拿来显示成总分均分。
  assert.notEqual(out.overall.enteredAvgScore, out.overall.enteredTotalAvgScore);
});

test('周测总分均分：未录入的一题不按 0 分压低五题总分；最终录入后才计入并四舍五入到一位', () => {
  const raw = { enabled: true, questions: [17, 18, 19, 20, 21].map(no => ({ no: String(no), key: String(no), totalPapers: 2, keepTail: 1 })) };
  const recs = [];
  for (const no of [17, 18, 19, 20, 21]) {
    recs.push({ no: `${no}-1`, paperKey: String(no), siteIdentity: { userCode: 'S1' }, offlineState: 'rescored', offlineScore: 2, offlineProof: { kind: 'writeback' } });
  }
  recs.push({ no: '17-2', paperKey: '17', siteIdentity: { userCode: 'S2' }, offlineState: 'rescored', offlineScore: 10, offlineProof: { kind: 'writeback' } });
  for (const no of [18, 19, 20, 21]) recs.push({ no: `${no}-2`, paperKey: String(no), siteIdentity: { userCode: 'S2' }, offlineState: 'graded', offlineScore: 7 });
  const out = W.summarizeWeekly(raw, recs);
  // S1 五题已录入总分 10；S2 尚有一题待写回，不把该生按缺考 0 分计入录入均分。
  assert.equal(out.overall.enteredTotalAvgScore, 10);
  assert.equal(out.overall.enteredTotalAvgStudents, 1);
  assert.equal(out.overall.totalAvgScore, 24); // 全部已判口径 S1=10, S2=38 -> 24
});

test('周测内存单写者只接受所属题卷号的结果，重复或错题不覆盖', () => {
  const router = W.createWeeklyRouter({ enabled: true, questions });
  assert.equal(router.ok, true);
  assert.deepEqual(router.register('17', { no: 'A1', paperTitle: '第17题' }), { ok: true, questionKey: '17', no: 'A1' });
  assert.equal(router.register('17', { no: 'A1', paperTitle: '第17题' }).code, 'duplicate-paper');
  assert.equal(router.register('17', { no: 'B1', paperTitle: '第18题' }).code, 'paper-title-missing-or-unknown');
  assert.equal(router.register('18', { no: 'B1', paperTitle: '第18题' }).ok, true);
  assert.equal(router.applyResult('17', 'B1', { no: 'B1', score: 2 }).code, 'paper-not-in-question');
  const applied = router.applyResult('18', 'B1', { no: 'B1', score: 4 });
  assert.equal(applied.questionKey, '18');
  assert.equal(router.applyResult('18', 'B1', { no: 'B1', score: 5 }).code, 'duplicate-result');
  assert.deepEqual(router.pendingWriteback('17').list, []);
  assert.deepEqual(router.pendingWriteback('18').list, [{ no: 'B1', score: 4 }]);
  assert.deepEqual(router.snapshot().lanes.map(x => [x.key, x.registered, x.results]), [['17', 1, 0], ['18', 1, 1]]);
});

test('周测每道题生成独立的单题配置，题目/答案/标准、份数和留尾不串题', () => {
  const parent = {
    teacher: '教师D', totalPapers: 400, keepTail: 99,
    materials: { original: { text: '旧题目' }, answer: { text: '旧答案' }, rubric: { text: '旧标准' } },
    offline: { enabled: true, lanes: 8, batchSize: 30, keepTail: 99, collectFirst: false }
  };
  const q17 = { no: '17', title: '17题', totalPapers: 79, keepTail: 2, fullScore: 6, rubric: '17细则', materials: { original: { text: '17原题', files: [{ name: '17题.png', path: 'D:/17.png', text: 'OCR17' }] }, answer: { text: '17答案' } } };
  const q18 = { no: '18', title: '18题', totalPapers: 80, keepTail: 3, fullScore: 12, rubric: '18细则', materials: { original: { text: '18原题' }, answer: { text: '18答案' }, rubric: { files: [{ name: '18标准.pdf', path: 'D:/18.pdf', text: 'OCR18' }] } } };
  for (const raw of [q17, q18]) assert.equal(W.normalizeWeeklyConfig({ enabled: true, questions: [q17, q18] }).ok, true);
  const a = W.childConfigForQuestion(parent, q17, 'weekly-1');
  const b = W.childConfigForQuestion(parent, q18, 'weekly-1');
  assert.equal(a.ok, true); assert.equal(b.ok, true);
  assert.equal(a.config.selectedTaskNo, '17'); assert.equal(b.config.selectedTaskNo, '18');
  assert.equal(a.config.totalPapers, 79); assert.equal(b.config.totalPapers, 80);
  assert.equal(a.config.maxScore, 6); assert.equal(b.config.maxScore, 12);
  assert.equal(a.config.assignment[0].fullScore, 6); assert.equal(b.config.assignment[0].fullScore, 12);
  assert.equal(a.config.offline.keepTail, 2); assert.equal(b.config.offline.keepTail, 3);
  assert.equal(a.config.offline.collectFirst, true);
  assert.equal(a.config.offline.lanes, 8); assert.equal(a.config.teacher, '教师D');
  assert.equal(a.config.weekly.enabled, false);
  assert.deepEqual(a.config.materials.original, { text: '17原题', files: [{ name: '17题.png', path: 'D:/17.png', text: 'OCR17' }] });
  assert.equal(a.config.materials.rubric.text, '17细则'); assert.equal(b.config.materials.rubric.text, '18细则');
  assert.equal(b.config.materials.rubric.files[0].text, 'OCR18');
  assert.equal(a.config.rubric, '17细则'); assert.equal(b.config.rubric, '18细则');
  assert.deepEqual(a.config.weeklyParent, { parentId: 'weekly-1', questionKey: '17', questionNo: '17' });
  assert.equal(a.config.materials.original.files[0] !== q17.materials.original.files[0], true);
  assert.notDeepEqual(a.config.materials, b.config.materials);
  // 不能用上一题或父配置的标准补齐空题。
  assert.equal(W.childConfigForQuestion({ ...parent, totalPapers: 79 }, { no: '19', rubric: '19细则' }).ok, false);
});

test('父任务只汇总自己名下且题号匹配的子会话，不混入旧单题、归档或不符卷', () => {
  const raw = { enabled: true, questions: [
    { no: '17', title: '17题', totalPapers: 3, keepTail: 1 },
    { no: '18', title: '18题', totalPapers: 2, keepTail: 1 }
  ] };
  const mk = (id, parentId, key, records, extra = {}) => ({
    id, records, ...extra,
    config: { weeklyParent: parentId ? { parentId, questionKey: key, questionNo: key } : undefined }
  });
  const sessions = [
    mk('child-17', 'P1', '17', [
      { no: 'A1', siteSubmitState: 'submitted', offlineState: 'graded', offlineScore: 2 },
      { no: 'A2', siteSubmitState: 'submitted', offlineState: 'rescored', offlineScore: 1, offlineProof: { kind: 'writeback' } },
      { no: 'B1', siteSubmitState: 'submitted', paperKey: '18', offlineState: 'graded', offlineScore: 3 }
    ]),
    mk('child-18', 'P1', '18', [{ no: 'B1', siteSubmitState: 'submitted', offlineState: 'graded', offlineScore: 1 }]),
    mk('old-single', '', '', [{ no: 'Z1', siteSubmitState: 'submitted', offlineState: 'graded', offlineScore: 6 }]),
    mk('other-parent', 'P2', '17', [{ no: 'X1', siteSubmitState: 'submitted', offlineState: 'graded', offlineScore: 6 }]),
    mk('archived-child', 'P1', '17', [{ no: 'Y1', siteSubmitState: 'submitted', offlineState: 'graded', offlineScore: 6 }], { archived: true })
  ];
  const out = W.aggregateWeeklyProgress(raw, 'P1', sessions);
  assert.equal(out.ok, true);
  assert.equal(out.lanes[0].collected, 2);
  assert.equal(out.lanes[0].scored, 2);
  assert.equal(out.lanes[0].written, 1);
  assert.deepEqual(out.lanes[0].children, ['child-17']);
  assert.equal(out.lanes[1].collected, 1);
  assert.deepEqual(out.lanes[1].children, ['child-18']);
  assert.equal(out.overall.collected, 3);
  assert.equal(out.overall.written, 1);
  assert.equal(out.allCollected, true);
  assert.equal(W.aggregateWeeklyProgress(raw, '', sessions).ok, false);
});

test('周测收集按题依次建立独立子会话，前题收满才开下一题，汇总各自留尾', async () => {
  const raw = { enabled: true, questions: [
    { no: '17', title: '17题', totalPapers: 4, keepTail: 1, rubric: '17标准' },
    { no: '18', title: '18题', totalPapers: 3, keepTail: 1, rubric: '18标准' }
  ] };
  const parent = { teacher: '教师D', totalPapers: 99, offline: { keepTail: 9, lanes: 8 } };
  const created = [];
  const out = await W.collectQuestionsInOrder({
    raw, parentId: 'P1', parentConfig: parent,
    async createChild(config) {
      const id = 'child-' + config.selectedTaskNo;
      created.push({ id, config, records: [] });
      return { ok: true, childId: id };
    },
    async runChild(child) {
      const row = created.find(x => x.id === child.childId);
      const n = row.config.totalPapers - row.config.offline.keepTail;
      for (let i = 0; i < n; i++) row.records.push({ no: row.config.selectedTaskNo + '-' + i, siteSubmitState: 'submitted', collectCount: i + 1 });
      return { ok: true };
    },
    async readChild(child) { return created.find(x => x.id === child.childId).records; }
  });
  assert.equal(out.ok, true);
  assert.deepEqual(out.lanes.map(x => [x.key, x.childId, x.collected, x.target]), [['17', 'child-17', 3, 3], ['18', 'child-18', 2, 2]]);
  assert.deepEqual(created.map(x => [x.config.selectedTaskNo, x.config.offline.keepTail, x.config.rubric]), [['17', 1, '17标准'], ['18', 1, '18标准']]);
});

test('周测收集遇断线未收满即停，不启动后面的题，也不报全部成功', async () => {
  const raw = { enabled: true, questions: [
    { no: '17', totalPapers: 4, keepTail: 1, rubric: '17标准' },
    { no: '18', totalPapers: 3, keepTail: 1, rubric: '18标准' }
  ] };
  const calls = [];
  const out = await W.collectQuestionsInOrder({
    raw, parentId: 'P1', parentConfig: {},
    async createChild(config) { calls.push(config.selectedTaskNo); return { ok: true, childId: 'c' + config.selectedTaskNo }; },
    async runChild() { return { ok: false, error: '请重新连接阅卷网站' }; },
    async readChild() { return [{ no: 'a', siteSubmitState: 'submitted' }]; }
  });
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'collection-interrupted');
  assert.deepEqual(calls, ['17']);
  assert.equal(out.lanes.length, 1);
  assert.equal(out.lanes[0].ready, false);
});

test('周测通用留尾数写一份就统一所有题，忽略各题旧的独立值', () => {
  const raw = { enabled: true, keepTail: 5, questions: [
    { no: '19', totalPapers: 79, keepTail: 3, fullScore: 12 },
    { no: '20', totalPapers: 79, keepTail: 7, fullScore: 13 },
    { no: '21', totalPapers: 79, keepTail: 0, fullScore: 12 }
  ] };
  const cfg = W.normalizeWeeklyConfig(raw);
  assert.equal(cfg.ok, true);
  assert.equal(cfg.keepTail, 5);
  assert.deepEqual(cfg.questions.map(q => q.keepTail), [5, 5, 5]);
  const plan = W.buildWeeklyPlan(raw, []);
  assert.deepEqual(plan.lanes.map(x => x.target), [74, 74, 74]);
  // 保存表单时的通用输入覆盖旧 JSON 的 per-question 值。
  const saved = W.normalizeWeeklyConfig({ enabled: true, questions: raw.questions }, 4);
  assert.equal(saved.keepTail, 4);
  assert.deepEqual(saved.questions.map(q => q.keepTail), [4, 4, 4]);
});

test('已经建立的周测子会话跟随父的统一留尾数，普通模式 offline.keepTail 不改', () => {
  const parent = {
    teacher: '教师D', totalPapers: 400,
    offline: { enabled: true, lanes: 8, batchSize: 30, keepTail: 12, collectFirst: true },
    weekly: { enabled: true, keepTail: 6 }
  };
  const rawQuestion = { no: '19', totalPapers: 79, keepTail: 3, fullScore: 12, rubric: '19标准' };
  const child = W.childConfigForQuestion(parent, rawQuestion, 'P1');
  assert.equal(child.ok, true);
  assert.equal(child.config.offline.keepTail, 6);
  // 非周测配置不走 weekly.keepTail；普通任务继续使用自己的 offline.keepTail。
  const ordinary = W.childConfigForQuestion({ ...parent, weekly: { enabled: false } }, rawQuestion, 'P1');
  assert.equal(ordinary.config.offline.keepTail, 3);
});

test('旧周测配置保存后保留共享值；没有显式共享值的老数据仍可读取', () => {
  const legacyUniform = { enabled: true, questions: [
    { no: '19', totalPapers: 79, keepTail: 3 }, { no: '20', totalPapers: 79, keepTail: 3 }
  ] };
  const a = W.normalizeWeeklyConfig(legacyUniform);
  assert.equal(a.keepTail, 3);
  assert.deepEqual(a.questions.map(q => q.keepTail), [3, 3]);
  const disabled = W.normalizeWeeklyConfig({ enabled: false, questions: [] }, 5);
  assert.equal(disabled.ok, true);
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.keepTail, 5);
});

test('已存在的周测子会话按父任务本题 fullScore 纠正满分，不沿用父配置默认12分', () => {
  const parent = { maxScore: 12, scoreStep: 0.5, weekly: { enabled: true, questions: [
    { no: '17', totalPapers: 79, fullScore: 12 }, { no: '18', totalPapers: 85, fullScore: 11 }, { no: '20', totalPapers: 80, fullScore: 13 }
  ] } };
  const oldQ18 = { id: 'c18', config: { maxScore: 12, scoreStep: 0.5, selectedTaskNo: '18', assignment: [{ no: '18', title: '第18题', fullScore: 12 }], weeklyParent: { parentId: 'P1', questionKey: '18', questionNo: '18' } }, records: [] };
  const fixed = W.applyChildQuestionScale(parent, oldQ18);
  assert.equal(fixed.ok, true); assert.equal(fixed.changed, true);
  assert.equal(oldQ18.config.maxScore, 11);
  assert.equal(oldQ18.config.assignment[0].fullScore, 11);
  assert.equal(oldQ18.records.length, 0);
  assert.equal(W.applyChildQuestionScale(parent, oldQ18).changed, false);
  const oldQ20 = { config: { maxScore: 12, assignment: [{ no: '20', fullScore: 12 }], weeklyParent: { parentId: 'P1', questionKey: '20', questionNo: '20' } } };
  assert.equal(W.applyChildQuestionScale(parent, oldQ20).changed, true);
  assert.equal(oldQ20.config.maxScore, 13);
  assert.equal(oldQ20.config.assignment[0].fullScore, 13);
});
