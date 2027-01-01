/**
 * 成绩表（新软件中枢，多任务版）——原卷 + 密号 + 成绩 + 理由 + 卷号 + 状态
 * 每个题号(任务)一张独立成绩表。所有环节围绕当前选中任务的成绩表走。
 * 原子操作 + JSON持久化（临时文件+改名，避免写一半损坏）。
 */
const fs = require('fs');
const path = require('path');

class TaskTable {
  constructor(dir, taskKey) {
    this.dir = dir;
    this.taskKey = String(taskKey || '').replace(/[\\/:*?"<>|]/g, '_');
    this.file = path.join(dir, `成绩表-${this.taskKey}.json`);
    fs.mkdirSync(dir, { recursive: true });
    this.data = this._load();
  }

  _load() {
    try {
      const d = JSON.parse(fs.readFileSync(this.file, 'utf8').replace(/^\uFEFF/, ''));
      if (!d || !Array.isArray(d.records)) throw new Error('格式错');
      return d;
    } catch (e) {
      return {
        // 尾卷默认12（老师2026-12-10定），老师可在环节4改
        meta: { taskKey: this.taskKey, taskNo: '', title: '', siteUrl: '', total: 0, keepTail: 12, distributed: 0, siteRead: 0, createdAt: new Date().toISOString(), updatedAt: '' },
        records: []
      };
    }
  }

  save() {
    this.data.meta.updatedAt = new Date().toISOString();
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tmp, this.file);
  }

  setMeta(patch) { Object.assign(this.data.meta, patch); this.save(); }

  // 记录: {no, secret, image, score, why, points, round, state, source, updatedAt}
  // state: downloaded | graded | submitted | tail | compared | hard | second-graded | ...
  upsert(rec) {
    const no = String(rec.no || '').trim();
    if (!no) return { ok: false, error: '缺卷号' };
    let r = this.data.records.find(x => String(x.no) === no);
    if (!r) {
      r = { no, secret: '', image: '', score: null, why: '', points: [], annotations: [], round: 0, state: 'downloaded', source: '', updatedAt: '' };
      this.data.records.push(r);
    }
    for (const k of ['secret', 'image', 'why', 'source', 'state']) {
      if (rec[k] !== undefined && rec[k] !== null && rec[k] !== '') r[k] = rec[k];
    }
    if (rec.score !== undefined && rec.score !== null) r.score = rec.score;
    if (Array.isArray(rec.points) && rec.points.length) r.points = rec.points;
    if (Array.isArray(rec.annotations) && rec.annotations.length) r.annotations = rec.annotations;
    if (rec.round !== undefined) r.round = Math.max(Number(r.round) || 0, Number(rec.round) || 0);
    r.updatedAt = new Date().toISOString();
    this.save();
    return { ok: true, rec: r };
  }

  upsertBySecret(secret, patch) {
    const sec = String(secret || '').trim();
    if (!sec) return { ok: false, error: '缺密号' };
    const r = this.data.records.find(x => String(x.secret) === sec);
    if (!r) return this.upsert({ ...patch, secret: sec });
    return this.upsert({ ...patch, no: r.no, secret: sec });
  }

  getByNo(no) { return this.data.records.find(x => String(x.no) === String(no)) || null; }
  getBySecret(sec) { return this.data.records.find(x => String(x.secret) === String(sec)) || null; }
  complete(rec) { return !!(rec && rec.image && rec.secret && rec.score != null); }

  // 环节4：过卷任务量 = 发布数 − 尾卷数 − 本地记录数
  feedCount() {
    const { total, keepTail } = this.data.meta;
    return Math.max(0, (Number(total) || 0) - (Number(keepTail) || 0) - this.data.records.length);
  }

  stats() {
    const rs = this.data.records;
    const byState = rs.reduce((m, r) => { m[r.state] = (m[r.state] || 0) + 1; return m; }, {});
    const scored = rs.filter(r => r.score != null);
    return {
      taskKey: this.taskKey,
      title: this.data.meta.title, total: this.data.meta.total || rs.length,
      distributed: this.data.meta.distributed, siteRead: this.data.meta.siteRead,
      localRecords: rs.length, feedCount: this.feedCount(), keepTail: this.data.meta.keepTail,
      byState,
      withImage: rs.filter(r => r.image).length,
      withSecret: rs.filter(r => r.secret).length,
      withScore: scored.length,
      complete: rs.filter(r => this.complete(r)).length,
      avg: scored.length ? Number((scored.reduce((a, r) => a + Number(r.score), 0) / scored.length).toFixed(2)) : 0
    };
  }

  all() { return this.data.records; }
}

// 多任务总控：列出 data 目录下所有成绩表
function listTasks(dir) {
  try {
    return fs.readdirSync(dir).filter(f => f.startsWith('成绩表-') && f.endsWith('.json'))
      .map(f => {
        const d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8').replace(/^\uFEFF/, ''));
        return { key: d.meta.taskKey, title: d.meta.title || d.meta.taskNo, total: d.meta.total, records: (d.records || []).length, updatedAt: d.meta.updatedAt };
      });
  } catch (e) { return []; }
}

module.exports = { TaskTable, listTasks };
