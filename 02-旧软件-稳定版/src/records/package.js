/* 批阅记录分享包纯规则：格式版本、记录清洗、旧包校验。
 * 不读写文件/网络；主进程负责文件对话框与落盘，渲染器只负责调用 IPC。
 * 以后增加包字段时只改这里，导出/导入校验共用同一版本门槛。 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RecordPackage = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const FORMAT = 'ai-grading-workbench-record';
  const VERSION = 1;

  function exportRecord(raw) {
    const r = JSON.parse(JSON.stringify(raw || {}));
    if (r.image && !/^data:image\//i.test(String(r.image))) delete r.image;
    return r;
  }

  function importRecord(raw) {
    if (!raw || typeof raw !== 'object' || raw.no == null || String(raw.no) === '') return null;
    const r = JSON.parse(JSON.stringify(raw));
    if (r.image && !/^data:image\//i.test(String(r.image))) delete r.image;
    if (!r.image) { delete r.imageFile; delete r.imageStamp; }
    // 导入即归档只读：和归档一样清掉所有会再次派活或回写网站的待办标记。
    if (r.recheckState === 'undecided') {
      r.recheckStateBeforeArchive = 'undecided';
      r.recheckState = 'archived';
    }
    r.needsRecheck = false;
    r.recheckStale = false;
    r.siteSyncPending = false;
    r.boxesNeedRedraw = false;
    r.tailConfirm = false;
    r.allReviewed = true;
    return r;
  }

  function validatePackage(pack) {
    if (!pack || pack.format !== FORMAT) return { ok: false, error: '这不是本软件导出的批阅记录分享包' };
    if (Number(pack.version) !== VERSION) return { ok: false, error: `不支持的分享包版本：${pack.version}` };
    const src = pack.session;
    if (!src || !Array.isArray(src.records)) return { ok: false, error: '分享包缺少批阅记录' };
    return { ok: true };
  }

  return { FORMAT, VERSION, exportRecord, importRecord, validatePackage };
});
