import * as fs from 'fs';
import * as path from 'path';
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import { sha256File, nowStamp } from '../util/misc';
import { abs, rel } from '../util/paths';
import { Job } from '../jobs/jobManager';
import { finishRun, startRun } from '../db/project';
import { DOC_TYPE_AUTO } from '../db/schema';
import { AppError } from '../util/appError';
import { resolveDocumentSubject } from '../recognize/subjectLink';
import Database from 'better-sqlite3';

/**
 * 文档入库 → 页图物化（02-技术设计文档 §6）：
 * 入口 ingestDoc 按 doc_type 分发：.pdf 走 ingestPdf；.jpg/.png 直接作为单页图。
 * PDF Tier 1（纯 TS）：扫原始 PDF 字节流抽 DCTDecode JPEG（手机扫描件 99% 走这层，零重压缩）
 * PDF Tier 3（兜底）：@napi-rs/canvas + pdfjs 渲染 300dpi PNG（optionalDependencies，装不上红灯提示）
 * 页为工作单元，逐页 commit；checksum + doc_type 幂等去重。
 */

const MIN_JPEG_BYTES = 100 * 1024; // 真实页扫描图 >100KB；排除小图标/缩略图
const THUMB_WIDTH = 500;
const MAX_SIDE = 2500; // 直接图片长边上限：超过则缩图（Read 工具也会自行缩，这里只省 token/磁盘）
const MAX_IMAGE_BYTES = 3.5 * 1024 * 1024;

export interface MaterializeResult {
  documentId: number;
  created: boolean;
  pageCount: number;
  note?: string;
}

const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png']);

/**
 * 统一入库入口：扩展名按 originalname 判断（Windows 常无 mimetype）。
 * 非法扩展名在 hash/复制之前抛 UNSUPPORTED_FILE_TYPE。
 * 用户不选类型：scan_documents.doc_type 写 'auto' 占位，真实类型由 AI 逐页判定后写 scan_pages.doc_type。
 * scan_documents.pdf_path 语义 = 源文件路径（PDF 或 source.jpg/png），列名不改。
 */
export async function ingestDoc(
  db: Database.Database,
  uploadAbsPath: string,
  originalName: string,
  projectCode: string,
  photoDate: string | null,
  job?: Job
): Promise<MaterializeResult> {
  const ext = path.extname(originalName).toLowerCase();
  if (ext === '.pdf') {
    return ingestPdf(db, uploadAbsPath, originalName, projectCode, photoDate, job);
  }
  if (!IMAGE_EXTS.has(ext)) {
    throw new AppError('UNSUPPORTED_FILE_TYPE', `文件 ${originalName}（扩展名 ${ext || '无'}）`);
  }
  const checksum = await sha256File(uploadAbsPath);
  const dup = db.prepare('SELECT id FROM scan_documents WHERE checksum = ?').get(checksum) as any;
  if (dup) {
    return { documentId: dup.id, created: false, pageCount: -1, note: '重复文件，跳过（checksum 幂等）' };
  }

  const runId = startRun(db, 'doc_ingest', null);
  try {
    const jpegBytes = await toMasterJpeg(fs.readFileSync(uploadAbsPath), originalName);

    const docId = allocateDocId(db);
    const docDir = abs(`projects/${projectCode}/files/${docId}`);
    fs.mkdirSync(docDir, { recursive: true });
    const dest = path.join(docDir, `source${ext}`);
    fs.copyFileSync(uploadAbsPath, dest);

    const subject = resolveDocumentSubject(db, originalName); // 文件名约定：10101_xxx.jpg → 受试者 10101
    db.prepare(
      `INSERT INTO scan_documents (id, filename, pdf_path, checksum, page_count, photo_date, doc_type, subject_screen_no, subject_source, created_at)
       VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`
    ).run(docId, originalName, rel(dest), checksum, photoDate, DOC_TYPE_AUTO, subject?.no ?? null, subject?.source ?? null, nowStamp());

    // 直接图片无 A4 假设，dpi 写 NULL（estimateDpi 不适用）
    savePage(db, docId, 1, jpegBytes, null);
    finishRun(db, runId, 'ok', { summary: '单页图片入库（类型待 AI 判定）' });
    return { documentId: docId, created: true, pageCount: 1 };
  } catch (e: any) {
    finishRun(db, runId, 'error', { error: e?.message ?? String(e) });
    throw e;
  }
}

/**
 * 直接图片 → master JPEG 字节：jpg 原样；png 经 pngjs 解码后 jpeg q92 编码。
 * 大图守卫：长边 > MAX_SIDE 或 > MAX_IMAGE_BYTES → 有 @napi-rs/canvas 就缩到长边 MAX_SIDE；没有就原样送。
 */
async function toMasterJpeg(bytes: Buffer, name: string): Promise<Buffer> {
  const ext = path.extname(name).toLowerCase();
  let master: Buffer = bytes;
  if (ext === '.png') {
    const png = PNG.sync.read(bytes);
    master = jpeg.encode({ data: png.data, width: png.width, height: png.height }, 92).data;
  }
  let w: number;
  let h: number;
  try {
    const d = jpeg.decode(master, { maxMemoryUsageInMB: 1024, useTArray: true, tolerantDecoding: true });
    w = d.width;
    h = d.height;
  } catch (e: any) {
    throw new AppError('UNSUPPORTED_FILE_TYPE', `图片无法解码（${name}）：${e?.message ?? e}`);
  }
  if (Math.max(w, h) <= MAX_SIDE && master.length <= MAX_IMAGE_BYTES) return master;
  try {
    const canvasModule: any = await import('@napi-rs/canvas');
    const img = await canvasModule.loadImage(master);
    const scale = MAX_SIDE / Math.max(img.width, img.height);
    const canvas = canvasModule.createCanvas(Math.round(img.width * scale), Math.round(img.height * scale));
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toBuffer('image/jpeg', 92);
  } catch {
    console.warn(`[ingestDoc] 图片 ${name} 过大（${w}x${h}, ${(master.length / 1024 / 1024).toFixed(1)}MB）且无 @napi-rs/canvas，原样送识别`);
    return master;
  }
}

/** PDF 入库（checksum 查重幂等；doc_type='auto'，类型由 AI 逐页判定） */
export async function ingestPdf(
  db: Database.Database,
  uploadAbsPath: string,
  originalName: string,
  projectCode: string,
  photoDate: string | null,
  job?: Job
): Promise<MaterializeResult> {
  const checksum = await sha256File(uploadAbsPath);
  const existing = db.prepare('SELECT id FROM scan_documents WHERE checksum = ?').get(checksum) as any;
  if (existing) {
    return { documentId: existing.id, created: false, pageCount: -1, note: '重复文件，跳过（checksum 幂等）' };
  }

  const runId = startRun(db, 'doc_ingest', null);
  try {
    const pageCount = await countPages(uploadAbsPath);

    // source.pdf 冷存档
    const docId = allocateDocId(db);
    const docDir = abs(`projects/${projectCode}/files/${docId}`);
    fs.mkdirSync(docDir, { recursive: true });
    const destPdf = path.join(docDir, 'source.pdf');
    fs.copyFileSync(uploadAbsPath, destPdf);

    const subject = resolveDocumentSubject(db, originalName); // 文件名约定：10101_xxx.pdf → 整份归属 10101
    db.prepare(
      `INSERT INTO scan_documents (id, filename, pdf_path, checksum, page_count, photo_date, doc_type, subject_screen_no, subject_source, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(docId, originalName, rel(destPdf), checksum, pageCount, photoDate, DOC_TYPE_AUTO, subject?.no ?? null, subject?.source ?? null, nowStamp());

    // 页图物化
    const mat = await materializePages(destPdf, docDir, docId, db, job);
    finishRun(db, runId, 'ok', { summary: `${pageCount} 页，Tier${mat.tier} 提取 ${mat.count} 图` });
    return { documentId: docId, created: true, pageCount };
  } catch (e: any) {
    finishRun(db, runId, 'error', { error: e?.message ?? String(e) });
    throw e;
  }
}

function allocateDocId(db: Database.Database): number {
  const row = db.prepare('SELECT COALESCE(MAX(id), 0) + 1 AS n FROM scan_documents').get() as any;
  return row.n;
}

async function countPages(pdfPath: string): Promise<number> {
  const pdfjs: any = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const data = new Uint8Array(fs.readFileSync(pdfPath));
  const doc = await pdfjs.getDocument({ data, useSystemFonts: true }).promise;
  const n = doc.numPages;
  await doc.destroy();
  return n;
}

/** Tier1 字节流抽 JPEG；失败降 Tier3 渲染 */
async function materializePages(
  pdfPath: string,
  docDir: string,
  docId: number,
  db: Database.Database,
  job?: Job
): Promise<{ tier: 1 | 3; count: number }> {
  const jpegs = extractEmbeddedJpegs(pdfPath);
  if (jpegs.length > 0) {
    // 页数与图数一致（或图数≥页数取前 N）→ Tier 1 成立
    const want = db.prepare('SELECT page_count FROM scan_documents WHERE id = ?').get(docId) as any;
    const n = Math.min(jpegs.length, want?.page_count ?? jpegs.length);
    if (jpegs.length >= (want?.page_count ?? 0)) {
      const tx = db.transaction(() => {
        for (let i = 0; i < n; i++) savePage(db, docId, i + 1, jpegs[i]);
      });
      tx();
      return { tier: 1, count: n };
    }
  }
  // Tier 3 兜底：canvas 渲染 300dpi
  return render300(pdfPath, docDir, docId, db, job);
}

/** Tier 1：在原始 PDF 字节流中找 SOI..EOI 的 JPEG 段（DCTDecode 流即原始 JPEG 字节） */
export function extractEmbeddedJpegs(pdfPath: string): Buffer[] {
  const buf = fs.readFileSync(pdfPath);
  const out: Buffer[] = [];
  let i = 0;
  while (i < buf.length - 1) {
    if (buf[i] === 0xff && buf[i + 1] === 0xd8 && buf[i + 2] === 0xff) {
      // 找配对 EOI
      let j = i + 3;
      let lastEoi = -1;
      while (j < buf.length - 1) {
        if (buf[j] === 0xff && buf[j + 1] === 0xd9) {
          lastEoi = j + 2;
          break; // 取第一个 EOI：单 JPEG 不嵌套
        }
        j++;
      }
      if (lastEoi > 0 && lastEoi - i >= MIN_JPEG_BYTES) {
        out.push(buf.subarray(i, lastEoi));
        i = lastEoi;
        continue;
      }
    }
    i++;
  }
  // 校验每段确实可解（jpeg-js 能解出宽高）
  return out.filter((seg) => {
    try {
      const d = jpeg.decode(seg, { maxMemoryUsageInMB: 1024, useTArray: true });
      // 手机扫描页：宽高都 > 1000px
      return d.width > 1000 && d.height > 1000;
    } catch {
      return false;
    }
  });
}

/** dpi 传 undefined=按 A4 宽估算（PDF 页）；传 null=写 NULL（直接图片） */
export function savePage(db: Database.Database, docId: number, pageNo: number, jpegBytes: Buffer, dpi?: number | null): void {
  const docDir = path.dirname(abs(relPathOf(db, docId)));
  const master = path.join(docDir, `p${String(pageNo).padStart(4, '0')}_master.jpg`);
  const thumb = path.join(docDir, `p${String(pageNo).padStart(4, '0')}_thumb.jpg`);
  const decoded = jpeg.decode(jpegBytes, { maxMemoryUsageInMB: 1024, useTArray: true, tolerantDecoding: true });
  fs.writeFileSync(master, jpegBytes); // 原始字节，零重压缩
  fs.writeFileSync(thumb, makeThumb(decoded));
  db.prepare(
    `INSERT INTO scan_pages (document_id, page_no, master_path, thumb_path, dpi, width, height, recog_status)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')
     ON CONFLICT(document_id, page_no) DO UPDATE SET
       master_path = excluded.master_path, thumb_path = excluded.thumb_path,
       dpi = excluded.dpi, width = excluded.width, height = excluded.height,
       recog_status = 'pending'`
  ).run(docId, pageNo, rel(master), rel(thumb), dpi === undefined ? estimateDpi(decoded.width) : dpi, decoded.width, decoded.height);
}

function relPathOf(db: Database.Database, docId: number): string {
  const row = db.prepare('SELECT pdf_path FROM scan_documents WHERE id = ?').get(docId) as any;
  return row?.pdf_path ?? '';
}

function makeThumb(decoded: { width: number; height: number; data: Uint8Array }): Buffer {
  const scale = THUMB_WIDTH / decoded.width;
  const w = THUMB_WIDTH;
  const h = Math.round(decoded.height * scale);
  const out = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    const sy = Math.min(decoded.height - 1, Math.round(y / scale));
    for (let x = 0; x < w; x++) {
      const sx = Math.min(decoded.width - 1, Math.round(x / scale));
      const si = (sy * decoded.width + sx) * 4;
      const di = (y * w + x) * 4;
      out[di] = decoded.data[si];
      out[di + 1] = decoded.data[si + 1];
      out[di + 2] = decoded.data[si + 2];
      out[di + 3] = 255;
    }
  }
  return jpeg.encode({ data: out, width: w, height: h }, 80).data;
}

function estimateDpi(px: number): number {
  return Math.round(px / 8.27); // A4 宽 8.27 英寸
}

/** Tier 3：pdfjs 渲染 300dpi（需 @napi-rs/canvas，optional） */
async function render300(
  pdfPath: string,
  docDir: string,
  docId: number,
  db: Database.Database,
  job?: Job
): Promise<{ tier: 1 | 3; count: number }> {
  let canvasModule: any;
  try {
    canvasModule = await import('@napi-rs/canvas');
  } catch {
    throw new Error(
      '该 PDF 无内嵌整页图（非手机扫描件格式），需渲染组件 @napi-rs/canvas：请运行 npm install @napi-rs/canvas 后重试'
    );
  }
  const pdfjs: any = await import('pdfjs-dist/legacy/build/pdf.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = ''; // Node 下禁 worker
  const data = new Uint8Array(fs.readFileSync(pdfPath));
  const doc = await pdfjs.getDocument({ data, useSystemFonts: true }).promise;
  const pageCount = doc.numPages;
  const pages: { page_no: number; master_path: string; thumb_path: string; w: number; h: number }[] = [];
  for (let p = 1; p <= pageCount; p++) {
    const page = await doc.getPage(p);
    const viewport = page.getViewport({ scale: 300 / 72 });
    const canvas = canvasModule.createCanvas(Math.round(viewport.width), Math.round(viewport.height));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport, canvas }).promise;
    const master = path.join(docDir, `p${String(p).padStart(4, '0')}_master.jpg`);
    fs.writeFileSync(master, canvas.toBuffer('image/jpeg', 90));
    // 缩略图
    const tCanvas = canvasModule.createCanvas(THUMB_WIDTH, Math.round(canvas.height * THUMB_WIDTH / canvas.width));
    const tCtx = tCanvas.getContext('2d');
    tCtx.drawImage(canvas, 0, 0, tCanvas.width, tCanvas.height);
    const thumb = path.join(docDir, `p${String(p).padStart(4, '0')}_thumb.jpg`);
    fs.writeFileSync(thumb, tCanvas.toBuffer('image/jpeg', 80));
    pages.push({ page_no: p, master_path: rel(master), thumb_path: rel(thumb), w: canvas.width, h: canvas.height });
    if (job) job.progress = { done: p, total: pageCount, label: `渲染页 ${p}/${pageCount}` };
  }
  await doc.destroy();
  const tx = db.transaction(() => {
    for (const pg of pages) {
      db.prepare(
        `INSERT INTO scan_pages (document_id, page_no, master_path, thumb_path, dpi, width, height, recog_status)
         VALUES (?, ?, ?, ?, 300, ?, ?, 'pending')
         ON CONFLICT(document_id, page_no) DO UPDATE SET
           master_path = excluded.master_path, thumb_path = excluded.thumb_path,
           width = excluded.width, height = excluded.height, recog_status = 'pending'`
      ).run(docId, pg.page_no, pg.master_path, pg.thumb_path, pg.w, pg.h);
    }
  });
  tx();
  return { tier: 3, count: pages.length };
}
