'use strict';

// 二评/三评子代理的 result.json 有三种实际写法：标准 JSON、{items,createdAt}
// 包装对象、以及逐行 JSON（部分路逐行带 createdAt，部分路沿用旧格式不带）。
// 读取时既要支持这些格式，也必须把结果绑定到当前批次，避免把上一批同号卷
// 的旧结论重新入账。没有逐行 createdAt 的旧格式，只接受本批开始后写出的文件。

function parseResultRows(text) {
  const clean = String(text == null ? '' : text).replace(/^\uFEFF/, '').trim();
  if (!clean) return { rows: [], partial: false, wrapperAt: null };
  try {
    const parsed = JSON.parse(clean);
    if (Array.isArray(parsed)) return { rows: parsed, partial: false, wrapperAt: null };
    if (parsed && typeof parsed === 'object') {
      const wrapperAt = parsed.createdAt != null ? parsed.createdAt : null;
      if (Array.isArray(parsed.items)) return { rows: parsed.items, partial: false, wrapperAt };
      if (parsed.no) return { rows: [parsed], partial: false, wrapperAt };
    }
    return { rows: [], partial: true, wrapperAt: null };
  } catch (e) {
    // JSONL 正在追加时末尾可能只有半行：保留已经完整的对象，跳过残行。
  }
  const rows = [];
  let partial = false;
  for (const line of clean.split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    try {
      const x = JSON.parse(s);
      if (x && typeof x === 'object' && !Array.isArray(x)) rows.push(x);
      else partial = true;
    } catch (e) {
      partial = true;
    }
  }
  return { rows, partial, wrapperAt: null };
}

function readBatchResults(text, batch, options = {}) {
  const createdAt = batch && batch.createdAt != null ? String(batch.createdAt) : '';
  if (!createdAt) return { rows: [], matched: false, stale: true, partial: false };

  const parsed = parseResultRows(text);
  if (parsed.wrapperAt != null && String(parsed.wrapperAt) !== createdAt) {
    return { rows: [], matched: false, stale: true, partial: parsed.partial };
  }
  const wrappedForThisBatch = parsed.wrapperAt != null && String(parsed.wrapperAt) === createdAt;
  const createdMs = Number(createdAt);
  const mtimeMs = Number(options.mtimeMs) || 0;
  // 文件系统时间戳通常晚于批次创建时间；留 2 秒容差处理毫秒/取整差异。
  const legacyFresh = Number.isFinite(createdMs) && createdMs > 0 && mtimeMs >= createdMs - 2000;
  const batchNos = new Set(((batch && batch.items) || []).map(it => String((it && it.no) || '')).filter(Boolean));
  const byNo = new Map();
  let hadExplicitRows = false;

  for (const x of parsed.rows) {
    if (!x || typeof x !== 'object' || !x.no) continue;
    const no = String(x.no);
    if (batchNos.size && !batchNos.has(no)) continue;
    if (x.createdAt != null) {
      hadExplicitRows = true;
      if (String(x.createdAt) !== createdAt) continue;
    } else {
      if (!wrappedForThisBatch && !legacyFresh) continue;
    }
    // 追加/重试可能给同一份卷写多行：只认最后一行，并且每份卷只计一次。
    byNo.set(no, x);
  }
  const rows = Array.from(byNo.values());
  const stale = rows.length === 0 && parsed.rows.length > 0 &&
    (hadExplicitRows || !legacyFresh);
  return { rows, matched: rows.length > 0, stale, partial: parsed.partial };
}

module.exports = { parseResultRows, readBatchResults };
