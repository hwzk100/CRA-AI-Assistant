import * as fs from 'fs';
import * as path from 'path';
import Database from 'better-sqlite3';
import { abs } from '../util/paths';
import { sdkQuery, getAiConfig } from '../ai/sdk';
import { Job, log, setProgress } from '../jobs/jobManager';
import { AppError, classifyError } from '../util/appError';
import { nowStamp } from '../util/misc';
import { getDocType, DocType, DEFAULT_SOURCE_RANK } from './docTypes';
import { parseBoxes, persistBoxes } from './boxRecognizer';
import { backfillBoxStatus, backfillEmptyBoxFlags } from './irtBackfill';

/**
 * 文档识别管线（02-技术设计文档 §7，全自动、doc_type 驱动）：
 *  用户只上传文件，不选类型。每页两遍：
 *   Pass 1 分类：prompts/_classify.md + 500px 缩略图 → 判为 registry 中的哪一类；
 *               unknown 再用原图判一次；仍 unknown → 页标 unreadable，不进提取
 *   Pass 2 提取：prompts/<doc_type>.md + 原图 → 严格 JSON → 按类别落表
 *  - prompt 外置，每页识别前 readFileSync（改完不用重启）
 *  - 页级类型落 scan_pages.doc_type（schema v6），重跑提取不重复分类；
 *    NULL 时回落 scan_documents.doc_type（老数据整份 = empty_box）
 *  - kind='box'（空药盒）走 scan_boxes 旧契约；kind='record' 按 registry 列落对应记录表
 */

const CLASSIFY_PROMPT = '_classify'; // 下划线开头：不是类型，registry 不认

export interface PageToRecognize {
  id: number;
  master_path: string;
  thumb_path: string | null;
  width: number | null;
  document_id: number;
  page_no: number;
  page_doc_type: string | null;
  doc_type: string;
}

/** 原图宽度超过此值时不拿缩略图分类：HIS 全屏截图（3800px 宽密表小字）缩到 500px 后文字不可读，
 *  模型只凭版式猜，2026-12-30 实测 7/7 张化验截图被误判为医嘱/病历；用原图分类 7/7 正确。 */
const CLASSIFY_MASTER_MIN_WIDTH = 1600;

export interface RecognizeSummary {
  /** 成功提取的页数 */
  pages: number;
  /** 按类别标签统计的页数 */
  byType: Record<string, number>;
  /** 无法识别类型的页数 */
  unknown: number;
}

/** prompts/ 目录：相对本文件定位（src/recognize → 项目根；dist/recognize 同深度），不依赖 cwd */
const PROMPTS_DIR = path.join(__dirname, '..', '..', 'prompts');

/** 读 prompts/<name>.md；调用方必须已过 registry 校验（docType 进路径前防 ../） */
export function loadPrompt(name: string): string {
  const file = path.join(PROMPTS_DIR, `${name}.md`);
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    throw new AppError('PROMPT_NOT_FOUND', `prompts/${name}.md`);
  }
  if (!text.trim()) throw new AppError('PROMPT_NOT_FOUND', `prompts/${name}.md 内容为空`);
  return text;
}

/** 从模型文本中抠 JSON：优先 ```json 代码块，退回首个 { 到末个 } */
export function extractJson(text: string): any | null {
  const candidates: string[] = [];
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) candidates.push(fence[1]);
  const m = text.match(/\{[\s\S]*\}/);
  if (m) candidates.push(m[0]);
  for (const c of candidates) {
    try {
      return JSON.parse(c);
    } catch {
      /* 试下一个候选 */
    }
  }
  return null;
}

/** 把 SDK 返回的消息数组拼成纯文本 */
function collectText(result: unknown): string {
  let text = '';
  if (Array.isArray(result)) {
    for (const msg of result as any[]) {
      if (msg?.type === 'text' && msg.text) text += msg.text;
      if (msg?.type === 'assistant' && Array.isArray(msg.message?.content)) {
        text += msg.message.content.filter((c: any) => c.type === 'text').map((c: any) => c.text).join('');
      }
    }
  }
  return text;
}

async function askImage(prompt: string, imgRelPath: string): Promise<string> {
  // vision=true：Read 看图 + 智谱端点自动挂视觉 MCP 兜底；多给轮次，模型可能先调视觉工具/多读一次再作答
  // （2026-12-31 实测：心电图页提取在 4 轮内没答完 → max turns；放宽到 6）
  const result = await sdkQuery(`${prompt}\n\n图片路径：${abs(imgRelPath)}`, {
    maxTurns: 6,
    vision: true,
  });
  return collectText(result);
}

/** AI 调用抽象（prompt + 库内相对图路径 → 模型文本）。测试可注入假实现，生产用默认 askImage */
export type ImageAsker = (prompt: string, imgRelPath: string) => Promise<string>;

/** Pass 1：单页分类。code=null 表示不在 registry（unknown / 模型乱答） */
export async function classifyPage(imgRelPath: string, ask: ImageAsker = askImage): Promise<{ code: string | null; reason: string; raw: string }> {
  const raw = await ask(loadPrompt(CLASSIFY_PROMPT), imgRelPath);
  const parsed = extractJson(raw);
  const code = typeof parsed?.doc_type === 'string' ? parsed.doc_type.trim().toLowerCase() : null;
  const reason = typeof parsed?.reason === 'string' && parsed.reason.trim() ? parsed.reason.trim() : raw.slice(0, 100);
  return { code: code && getDocType(code) ? code : null, reason, raw };
}

/** Pass 2：单页提取。返回解析后的 JSON（null=解析失败）+ AI 原文（落 scan_pages.ai_raw 留痕） */
export async function recognizePage(masterRelPath: string, docType: string, ask: ImageAsker = askImage): Promise<{ parsed: any | null; raw: string }> {
  const raw = await ask(loadPrompt(docType), masterRelPath);
  return { parsed: extractJson(raw), raw };
}

/**
 * 批量处理所有 pending 页（逐页 commit，断点续传）：分类 → 按类别提取。
 * 日志每页只打一行类别（"第 N 份 第 M 页 → 医嘱"），不打印提取内容。
 */
export async function recognizeAllPages(db: Database.Database, job?: Job, ask: ImageAsker = askImage): Promise<RecognizeSummary> {
  const pages = db
    .prepare(
      `SELECT p.id, p.master_path, p.thumb_path, p.width, p.document_id, p.page_no, p.doc_type AS page_doc_type, d.doc_type AS doc_type
       FROM scan_pages p JOIN scan_documents d ON d.id = p.document_id
       WHERE p.recog_status = 'pending'
       ORDER BY p.id`
    )
    .all() as PageToRecognize[];
  if (ask === askImage && !getAiConfig().apiKey) throw new AppError('AI_NOT_CONFIGURED'); // 注入了假 ask（测试）时不查配置

  const setRaw = db.prepare('UPDATE scan_pages SET ai_raw = ? WHERE id = ?');
  const setPageType = db.prepare('UPDATE scan_pages SET doc_type = ? WHERE id = ?');
  const summary: RecognizeSummary = { pages: 0, byType: {}, unknown: 0 };
  let done = 0;

  for (const p of pages) {
    try {
      // ---- Pass 1：确定本页类型（已判过 / 老数据整份同一类 / 自动分类）----
      let def = p.page_doc_type ? getDocType(p.page_doc_type) : undefined;
      if (!def) {
        const docLevel = getDocType(p.doc_type);
        if (docLevel) {
          def = docLevel; // 老数据：用户当时手选的整份类型
        } else {
          // 窄图（打印件/拍照单页）先用缩略图省 token，判不出再回退原图；宽图直接用原图（见 CLASSIFY_MASTER_MIN_WIDTH）
          const useMaster = !p.thumb_path || (p.width ?? 0) > CLASSIFY_MASTER_MIN_WIDTH;
          let c = await classifyPage(useMaster ? p.master_path : p.thumb_path!, ask);
          if (!c.code && !useMaster) c = await classifyPage(p.master_path, ask); // 缩略图看不准 → 原图再判一次
          if (!c.code) {
            db.prepare("UPDATE scan_pages SET recog_status = 'unreadable', ai_raw = ? WHERE id = ?").run(c.raw, p.id);
            summary.unknown++;
            if (job) {
              log(job, `第 ${p.document_id} 份 第 ${p.page_no} 页：无法识别图片类型（AI 判断：${c.reason}）`);
              setProgress(job, done + summary.unknown, pages.length, `第 ${p.document_id} 份 第 ${p.page_no} 页`);
            }
            continue;
          }
          setPageType.run(c.code, p.id);
          def = getDocType(c.code)!;
          if (job) log(job, `第 ${p.document_id} 份 第 ${p.page_no} 页 → ${def.label}`);
        }
      }

      // ---- Pass 2：按类型提取 ----
      const { parsed, raw } = await recognizePage(p.master_path, def.code, ask);
      if (!parsed) {
        setRaw.run(raw, p.id); // 原文先留痕再抛：解析失败也要能查到模型到底说了什么
        throw new AppError('AI_BAD_OUTPUT', `识别结果 JSON 解析失败：${raw.slice(0, 200)}`);
      }
      const tx = db.transaction(() => {
        if (def!.kind === 'box') {
          const boxes = parseBoxes(raw);
          if (!boxes) throw new AppError('AI_BAD_OUTPUT', `空盒识别结果缺 boxes 数组：${raw.slice(0, 200)}`);
          persistBoxes(db, p.id, boxes);
        } else {
          persistRecords(db, p.id, p.document_id, def!, parsed);
        }
        db.prepare("UPDATE scan_pages SET recog_status = 'ok' WHERE id = ?").run(p.id);
        setRaw.run(raw, p.id);
      });
      tx();
      done++;
      summary.pages++;
      summary.byType[def.label] = (summary.byType[def.label] ?? 0) + 1;
      if (job) setProgress(job, done + summary.unknown, pages.length, `识别 ${def.label} 第 ${p.document_id} 份 第 ${p.page_no} 页`);
    } catch (e: any) {
      // 配置/连接级失败（AI 不可用、prompt 缺失）会页页失败——立即中断整个任务
      const c = classifyError(e);
      if (c.code === 'AI_CONNECT_FAILED' || c.code === 'AI_NOT_CONFIGURED' || c.code === 'PROMPT_NOT_FOUND') {
        throw e;
      }
      // 单页失败不阻塞整份（可重跑续传）
      db.prepare("UPDATE scan_pages SET recog_status = 'unreadable' WHERE id = ?").run(p.id);
      if (job) log(job, `第 ${p.document_id} 份 第 ${p.page_no} 页识别失败：${e?.message ?? e}`);
    }
  }
  return summary;
}

/** 值归一：null/undefined/空串 → NULL；对象/数组 → JSON 文本；其余 String */
function colValue(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'object') return JSON.stringify(v);
  const s = String(v).trim();
  return s === '' ? null : s;
}

/**
 * 记录表落库：按 registry 列取值（多余键忽略、缺键 NULL），动态 INSERT；
 * 先 DELETE WHERE page_id 保证重跑幂等。records 允许为空数组（空白页 → ok/0 行）。
 */
export function persistRecords(db: Database.Database, pageId: number, documentId: number, def: DocType, parsed: any): number {
  if (!Array.isArray(parsed.records)) {
    throw new AppError('AI_BAD_OUTPUT', `识别结果缺 records 数组：${JSON.stringify(parsed).slice(0, 200)}`);
  }
  db.prepare(`DELETE FROM ${def.table} WHERE page_id = ?`).run(pageId);
  const colNames = def.columns.map((c) => c.name);
  // 源数据等级随行落库（04-源数据等级表）；类型没配 rank 时兜底 90 并警告（一次）
  const sourceRank = def.sourceRank ?? DEFAULT_SOURCE_RANK;
  if (def.sourceRank == null && !warnedTypes.has(def.code)) {
    warnedTypes.add(def.code);
    console.warn(`[source_rank] 文档类型 "${def.code}" 未配置 sourceRank，按 ${DEFAULT_SOURCE_RANK}（最低可信）落库——请在 docTypes.ts 补上`);
  }
  const ins = db.prepare(
    `INSERT INTO ${def.table} (document_id, page_id, record_no, ${colNames.join(', ')}, confidence, source_rank, raw_text, status, notes, created_at)
     VALUES (?, ?, ?, ${colNames.map(() => '?').join(', ')}, ?, ?, ?, 'P', NULL, ?)`
  );
  let n = 0;
  // 记录级筛选号为空时回落文档级（文件名约定指定）；页面识别出的值优先
  const docSubject = colNames.includes('subject_screen_no')
    ? ((db.prepare('SELECT subject_screen_no FROM scan_documents WHERE id = ?').get(documentId) as any)?.subject_screen_no ?? null)
    : null;
  parsed.records.forEach((r: any, i: number) => {
    if (r === null || typeof r !== 'object') return;
    const derived = def.derive ? def.derive(r) : {}; // 程序补算列（如码表归一）
    if (docSubject && !colValue(r.subject_screen_no)) derived.subject_screen_no = docSubject;
    const vals = colNames.map((c) => colValue(r[c] ?? derived[c]));
    ins.run(documentId, pageId, Number(r.record_no ?? i + 1), ...vals, colValue(r.confidence) ?? '直读', sourceRank, colValue(r.raw_text), nowStamp());
    n++;
  });
  return n;
}

const warnedTypes = new Set<string>();

/** 识别后的类型级钩子：目前只有空药盒需要 IRT 反查；其他类型 status 停在 P */
export const BACKFILLERS: Partial<Record<string, (db: Database.Database, job?: Job) => Promise<string>>> = {
  empty_box: async (db, job) => {
    const stats = await backfillBoxStatus(db, job);
    const flagged = backfillEmptyBoxFlags(db);
    return `A ${stats.A} · B ${stats.B} · C ${stats.C} · D ${stats.D} · E ${stats.E}；发放记录回填空盒标记 ${flagged} 行`;
  },
};

/** 汇总文案：按类别页数 + 无法识别页数 */
export function summarizeRecognition(s: RecognizeSummary): string {
  const parts = Object.entries(s.byType).map(([label, n]) => `${label} ${n} 页`);
  if (s.unknown > 0) parts.push(`无法识别类型 ${s.unknown} 页`);
  return parts.length ? parts.join(' · ') : '无待识别页';
}
