/**
 * 上传环节：读取评分标准（txt/md/docx） + 复制原卷图片到图片目录。
 * docx 借用旧软件的 mammoth（新软件无独立 node_modules，复用 AI阅卷工作台 的依赖）。
 */
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const OLD_DEPS = 'node_modules';

// PDF 文本提取（照搬旧软件 extractPdfText：pdfjs-dist，最多20页/40000字）
async function extractPdfText(file) {
  const pdfjsPath = path.join(OLD_DEPS, 'pdfjs-dist', 'legacy', 'build', 'pdf.mjs');
  const pdfjs = await import(pathToFileURL(pdfjsPath).href);
  const data = new Uint8Array(fs.readFileSync(file));
  const doc = await pdfjs.getDocument({ data, disableWorker: true, useSystemFonts: true }).promise;
  const parts = [];
  const max = Math.min(doc.numPages, 20);
  for (let i = 1; i <= max; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    parts.push(`--- 第 ${i} 页 ---\n` + content.items.map(x => x.str || '').join('\n'));
    if (parts.join('\n').length > 40000) break;
  }
  return parts.join('\n').slice(0, 40000);
}

// 读文本类文件（评分标准/答案）
async function readRubricFile(file) {
  const ext = path.extname(file).toLowerCase();
  if (!fs.existsSync(file)) return { ok: false, error: '文件不存在:' + file };
  if (['.txt', '.md', '.json', '.csv'].includes(ext)) {
    let t = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    return { ok: true, text: t.slice(0, 60000), type: 'text' };
  }
  if (ext === '.docx') {
    try {
      const mammoth = require(path.join(OLD_DEPS, 'mammoth'));
      const r = await mammoth.extractRawText({ path: file });
      return { ok: true, text: String(r.value || '').slice(0, 60000), type: 'docx' };
    } catch (e) { return { ok: false, error: 'docx解析失败:' + String(e.message || e).slice(0, 100) }; }
  }
  if (ext === '.pdf') {
    try {
      const text = await extractPdfText(file);
      return { ok: true, text, type: 'pdf' };
    } catch (e) { return { ok: false, error: 'pdf解析失败:' + String(e.message || e).slice(0, 100) }; }
  }
  return { ok: false, error: '暂不支持 ' + ext + '，请把评分标准存成 txt/md/docx/pdf' };
}

// 复制原卷图片到图片目录（老师手动上传的原卷，按密号/卷号命名）
function copyImage(file, imgDir, name) {
  const ext = path.extname(file).toLowerCase();
  if (!['.jpg', '.jpeg', '.png', '.webp', '.bmp'].includes(ext)) return { ok: false, error: '不是图片:' + ext };
  if (!fs.existsSync(file)) return { ok: false, error: '文件不存在' };
  fs.mkdirSync(imgDir, { recursive: true });
  const base = String(name || path.basename(file, ext)).replace(/[\\/:*?"<>|]/g, '_');
  const dest = path.join(imgDir, base + ext);
  fs.copyFileSync(file, dest);
  return { ok: true, dest, bytes: fs.statSync(dest).size };
}

// 题目/原卷区：图片→复制成原卷；PDF/Word/文本→提取成材料文字
async function readQuestionFile(file, imgDir) {
  const ext = path.extname(file).toLowerCase();
  if (['.jpg', '.jpeg', '.png', '.webp', '.bmp'].includes(ext)) {
    const r = copyImage(file, imgDir, path.basename(file, ext));
    return r.ok ? { ok: true, type: 'image', dest: r.dest } : r;
  }
  const t = await readRubricFile(file);
  if (!t.ok) return { ok: false, error: '题目文件不支持 ' + ext + '（支持图片/PDF/Word/txt/md）' };
  return { ok: true, type: 'text', text: t.text, ext };
}

module.exports = { readRubricFile, copyImage, readQuestionFile };
