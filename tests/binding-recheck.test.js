'use strict';
// 错配结果被拒绝后的“原地同类卷复核”闭环：不重派主控，不接受旧错结论，
// 合法新结论仍走原路契约/图片哈希/入账回写资格，有限失败交老师。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..', '02-旧软件-稳定版');
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
const app = fs.readFileSync(path.join(root, 'src', 'app.js'), 'utf8');
const preload = fs.readFileSync(path.join(root, 'preload.js'), 'utf8');

function harness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grading-binding-recheck-'));
  const offline = path.join(dir, 'offline');
  const p3 = path.join(offline, 'p3');
  fs.mkdirSync(p3, { recursive: true });
  fs.writeFileSync(path.join(p3, 'test.jpg'), Buffer.from([1, 2, 3, 4]));
  const rec = { no: 'paper-a', offlineState: 'sent', offlineLane: 3, offlineRawPoints: [{ id: 'id-a', max: 2, got: 0 }, { id: 'id-b', max: 2, got: 0 }] };
  const handlers = new Map();
  const classify = path.join(offline, 'classify');
  const ctx = {
    fs, path, console, Buffer, JSON, Date, Number, String, Array, Object, Map, Set, Math,
    BINDING_RECHECK_FILE: path.join(classify, 'binding-recheck-requests.json'), BINDING_RECHECK_RESULTS_FILE: path.join(classify, 'binding-recheck-results.jsonl'),
    offlinePaths: () => ({ bindingRecheckFile: path.join(classify, 'binding-recheck-requests.json'), bindingRecheckResultsFile: path.join(classify, 'binding-recheck-results.jsonl'), classifyDir: classify, root: offline }),
    OFFLINE_CLASSIFY_DIR: classify, OFFLINE_WAIT: 'wait', OFFLINE_SENT: 'sent', OFFLINE_GRADED: 'graded', OFFLINE_UNDECIDED: 'undecided',
    session: { records: [rec], config: { rubric: '按点给分', maxScore: 4, scoreStep: 0.5 } }, saves: 0, bindingError: '', trace: [],
    readJson: (file, d) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return d; } },
    writeJson: (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)); },
    readJsonl: file => { try { return fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(JSON.parse); } catch (e) { return []; } },
    offlinePartDir: lane => path.join(offline, 'p' + lane),
    currentSession: () => ctx.session,
    saveSession: () => { ctx.saves++; },
    normPoints: ps => Array.isArray(ps) ? ps.map(p => ({ ...p, max: Number(p.max), got: Number(p.got) })) : [],
    sanitizeBoxes: bs => Array.isArray(bs) ? bs.filter(x => x && Number.isFinite(Number(x.x)) && Number.isFinite(Number(x.y)) && Number.isFinite(Number(x.w)) && Number.isFinite(Number(x.h))) : [],
    resultImageBindingError: () => ctx.bindingError,
    GradingMachine: { apply: (r, ev) => { if (ev.state) r.offlineState = ev.state; } },
    applyOfflineResult: (s, byNo, x) => { const r = byNo.get(String(x.no)); if (!r || ctx.bindingError) return 0; r.offlineState = 'graded'; r.offlineScore = x.score; r.offlineRawPoints = x.points; r.annotations = x.annotations || []; return 1; },
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) }
  };
  vm.createContext(ctx);
  const begin = main.indexOf('function readBindingRecheckQueue() {');
  const end = main.indexOf('let _offlineBindingByNo = null;', begin);
  assert.ok(begin > 0 && end > begin);
  vm.runInContext(main.slice(begin, end).replace("} catch (e) { return false; }", "} catch (e) { trace.push(String(e && e.stack || e)); return false; }").replace("if (q.done.some(x => String(x && x.id) === id) || q.pending.some(x => String(x && x.id) === id)) return false;", "trace.push({ q: JSON.parse(JSON.stringify(q)), id }); if (q.done.some(x => String(x && x.id) === id) || q.pending.some(x => String(x && x.id) === id)) { trace.push('dup'); return false; }"), ctx);
  return { ctx, rec, handlers, offline, p3, inVm: code => vm.runInContext(code, ctx) };
}

test('当前分类 worker 同时消费错配复核，不另起主控派单；备份/有限失败仍保留', () => {
  assert.match(app, /async function recoverBindingRecheck\(b\)[\s\S]{0,1500}window\.api\.aiScore\(\{ images: \[b\.image, \.\.\.refs\.images\]/);
  assert.match(app, /ai\.mode === 'wbproxy' \|\| \(ai\.endpoint && ai\.apiKey && ai\.model\)/);
  assert.match(app, /if \(task && task\.ok && task\.binding\)[\s\S]{0,100}await recoverBindingRecheck\(task\.binding\)/);
  assert.match(app, /if \(classifyBusy\) return;[\s\S]{0,500}if \(!apiAutoMode && !\(cfg && cfg\.aiMode === 'wbproxy'\)\) return;[\s\S]{0,520}const rb = await window\.api\.bindingRecheckTask\(\);[\s\S]{0,120}await recoverBindingRecheck\(rb\.binding\)/);
  assert.match(app, /if \(task && task\.ok && task\.binding\)[\s\S]{0,100}await recoverBindingRecheck\(task\.binding\)/);
  assert.match(app, /if \(!running \|\| document\.hidden \|\| apiAutoPaused\) return;/);
  assert.match(app, /window\.api\.bindingRecheckSubmit\(\{[\s\S]{0,160}annotations: parsed \? parsed\.annotations : \[\]/);
  assert.match(preload, /bindingRecheckTask: \(\) => ipcRenderer\.invoke\('binding-recheck-task'\)/);
  assert.match(preload, /bindingRecheckSubmit: \(p\) => ipcRenderer\.invoke\('binding-recheck-submit', p\)/);
  assert.match(main, /'binding-recheck-task', 'binding-recheck-submit'/);
  const inst = main.slice(main.indexOf('const ARCHIVE_BLOCKED_CHANNELS = new Set(['), main.indexOf(']);', main.indexOf('const ARCHIVE_BLOCKED_CHANNELS')) + 3);
  assert.match(inst, /'binding-recheck-task', 'binding-recheck-submit'/);
  assert.match(main, /binding-recheck-requests\.json[\s\S]{0,1700}binding-recheck-results\.jsonl[\s\S]{0,1800}不要照抄旧结论/);
});

test('图片绑定不匹配只入原地复核队列，记录锁定不被常规派单/救援抢走', () => {
  assert.match(main, /if \(\(!x\.kind \|\| x\.kind === 'score'\)[\s\S]{0,260}enqueueBindingRecheck\(lane, String\(x\.no\), String\(item\.image\), expectedDigest\)/);
  assert.match(main, /const allWaiting = offlineRecs\(s\)\.filter\(r => r\.offlineState === OFFLINE_WAIT && !r\.bindingRecheckHeld\)/);
  assert.match(main, /!r\.bindingRecheckHeld && r\.offlineState === OFFLINE_SENT/); // API judge pending
  assert.match(main, /!r\.bindingRecheckHeld && r\.offlineState === OFFLINE_SENT/); // sentForLane / resolve
  assert.match(main, /offlineState !== OFFLINE_SENT \|\| r\.bindingRecheckHeld/); // worker队列与救援
  assert.match(main, /offlineState === OFFLINE_WAIT && !r\.bindingRecheckHeld/); // API judge / allWaiting
  assert.match(main, /!r\.bindingRecheckHeld && \(r\.offlineState === OFFLINE_WAIT \|\| r\.offlineState === OFFLINE_SENT\)/); // unresolvedNos
  assert.match(main, /function consumeBindingRecheckResults\(s\)[\s\S]{0,400}readJsonl\(offlinePaths\(\)\.bindingRecheckResultsFile\)/);
  assert.ok(main.indexOf('consumeBindingRecheckResults(s)') < main.indexOf('const byNo = new Map();', main.indexOf('function runOfflinePoll()')));
});

test('被拒绝的错配卷进入同类卷复核队列，任务带原卷/标准/哈希，记录被持有防重派', () => {
  const { ctx, rec, inVm } = harness();
  assert.equal(ctx.enqueueBindingRecheck(3, 'paper-a', 'test.jpg', 'digest-a'), true);
  assert.equal(ctx.enqueueBindingRecheck(3, 'paper-a', 'test.jpg', 'digest-a'), false);
  const q = ctx.readJson(ctx.BINDING_RECHECK_FILE);
  assert.equal(q.pending.length, 1);
  assert.equal(q.pending[0].imagePath, path.join(ctx.offlinePartDir(3), 'test.jpg'));
  assert.equal(q.pending[0].rubric, '按点给分');
  assert.equal(q.pending[0].maxScore, 4);
  assert.equal(q.pending[0].points.length, 2);
  assert.equal(rec.bindingRecheckHeld, true);
  assert.ok(Number(inVm('saves')) >= 1);
  const t = ctx.bindingRecheckTaskFor(ctx.session);
  assert.equal(t.id, q.pending[0].id);
  assert.equal(t.image, 'data:image/jpeg;base64,AQIDBA==');
  assert.equal(t.imageSha256, 'digest-a');
  assert.equal(t.scoreStep, 0.5);
});

test('同类卷复核有效结论只入账一次，清持有并保留恢复审计', () => {
  const { ctx, rec, handlers } = harness();
  ctx.enqueueBindingRecheck(3, 'paper-a', 'test.jpg', 'digest-a');
  const id = ctx.readJson(ctx.BINDING_RECHECK_FILE).pending[0].id;
  const submit = handlers.get('binding-recheck-submit');
  const r = submit(null, { id, no: 'paper-a', score: 2, reason: '独立复核', points: [{ id: 'id-b', max: 2, got: 2 }, { id: 'id-a', max: 2, got: 0 }], annotations: [{ x: 10, y: 30, w: 20, h: 8, score: 2, point: '得分点2', label: '得分点2·2分' }] });
  assert.equal(r.ok, true);
  assert.equal(r.accepted, true);
  assert.equal(r.score, 2);
  assert.equal(rec.offlineState, 'graded');
  assert.equal(rec.offlineScore, 2);
  assert.equal(rec.bindingRecheckHeld, undefined);
  assert.equal(rec.bindingRecheckRecovered.score, 2);
  assert.equal(rec.bindingRecheckRecovered.no, 'paper-a');
  assert.equal(rec.annotations.length, 1);
  const q = ctx.readJson(ctx.BINDING_RECHECK_FILE);
  assert.equal(q.pending.length, 0); assert.equal(q.done.length, 1);
  const again = submit(null, { id, score: 2, points: [{ max: 2, got: 2 }] });
  assert.equal(again.ok, false);
  assert.equal(rec.offlineScore, 2);
});

test('同类卷复核合计不等于总分不入账，三次后解除持有并交老师', () => {
  const { ctx, rec, handlers } = harness();
  ctx.enqueueBindingRecheck(3, 'paper-a', 'test.jpg', 'digest-a');
  const id = ctx.readJson(ctx.BINDING_RECHECK_FILE).pending[0].id;
  const submit = handlers.get('binding-recheck-submit');
  const bad = { id, no: 'paper-a', score: 3, reason: '错', points: [{ id: 'id-b', max: 2, got: 2 }] };
  assert.equal(submit(null, bad).attempts, 1);
  assert.equal(rec.offlineState, 'sent');
  assert.equal(rec.bindingRecheckHeld, true);
  assert.equal(submit(null, bad).attempts, 2);
  const third = submit(null, bad);
  assert.equal(third.attempts, 3);
  assert.equal(rec.offlineState, 'undecided');
  assert.equal(rec.hard, true);
  assert.equal(rec.recheckState, 'undecided');
  assert.equal(rec.pendingReview, true);
  assert.equal(rec.offlinePlaceholder, true);
  assert.equal(rec.needsRecheck, false);
  assert.equal(rec.score, null);
  assert.equal(rec.offlineScore, null);
  assert.equal(rec.bindingRecheckHeld, undefined);
  const q = ctx.readJson(ctx.BINDING_RECHECK_FILE);
  assert.equal(q.pending.length, 0);
  assert.match(q.done[0].stoppedAt, /^\d{4}-/);
});

test('磁盘复核结果需精确 requestId，验真入账后解除持有；重复行不再补分', () => {
  const { ctx, rec, inVm } = harness();
  ctx.enqueueBindingRecheck(3, 'paper-a', 'test.jpg', 'digest-a');
  const id = ctx.readJson(ctx.BINDING_RECHECK_FILE).pending[0].id;
  fs.mkdirSync(path.dirname(ctx.BINDING_RECHECK_RESULTS_FILE), { recursive: true });
  fs.appendFileSync(ctx.BINDING_RECHECK_RESULTS_FILE, JSON.stringify({ requestId: 'wrong', no: 'paper-a', score: 1, points: [{ max: 2, got: 1 }] }) + '\n');
  assert.equal(ctx.consumeBindingRecheckResults(ctx.session), 0);
  assert.equal(rec.bindingRecheckHeld, true);
  fs.appendFileSync(ctx.BINDING_RECHECK_RESULTS_FILE, JSON.stringify({ requestId: id, no: 'paper-a', score: 2, points: [{ id: 'id-b', max: 2, got: 2 }], annotations: [] }) + '\n');
  assert.equal(ctx.consumeBindingRecheckResults(ctx.session), 1);
  assert.equal(rec.offlineState, 'graded'); assert.equal(rec.offlineScore, 2);
  assert.equal(rec.bindingRecheckHeld, undefined);
  assert.equal(rec.bindingRecheckRecovered.by, '同类卷复核');
  assert.equal(ctx.consumeBindingRecheckResults(ctx.session), 0);
  assert.equal(ctx.readJson(ctx.BINDING_RECHECK_FILE).pending.length, 0);
});
