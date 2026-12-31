/**
 * 文档识别试跑脚本：从 PDF 抽指定页范围的原始 JPEG（Tier1，零重压缩）→ 作为图片入库到测试项目
 * → 调真实 AI 逐页分类 + 提取 → 打印每页类别与落表条数，并落每条记录到 <项目>/recognize_test.json 供核对。
 *
 * 用法：npx tsx scripts/testDocRecognize.ts <项目编号> <pdf路径> <起页> <止页> [--stub]
 *   --stub  不调 AI，用假回答走通落库链路（检查表结构/迁移用）
 * 前提：框① 已配置 AI Key（--stub 不需要）。先在框①配好再跑；本脚本不登录任何系统。
 * 样例：npx tsx scripts/testDocRecognize.ts Y005-TEST "D:/CRA AI/项目资料/xxx.pdf" 4 9
 */
import * as fs from 'fs';
import * as path from 'path';
import { openProjectDb } from '../src/db/project';
import { extractEmbeddedJpegs, ingestDoc } from '../src/pdf/pdfPipeline';
import { recognizeAllPages, summarizeRecognition, ImageAsker } from '../src/recognize/docRecognizer';
import { getDocType } from '../src/recognize/docTypes';
import { getAiConfig } from '../src/ai/sdk';
import { projectDir } from '../src/util/paths';

const [code, pdfPath, fromS, toS, flag] = process.argv.slice(2);
if (!code || !pdfPath || !fromS || !toS) {
  console.log('用法：npx tsx scripts/testDocRecognize.ts <项目编号> <pdf路径> <起页> <止页> [--stub]');
  process.exit(1);
}
const from = Number(fromS);
const to = Number(toS);
const stub = flag === '--stub';

(async () => {
  if (!stub && !getAiConfig().apiKey) {
    console.log('未配置 AI Key：请先在页面框① 保存 API 配置，或加 --stub 只验证落库链路');
    process.exit(1);
  }
  // 1. 抽原始 JPEG（页序 = 文件流中 JPEG 顺序，一页一图时即页码）
  const jpegs = extractEmbeddedJpegs(pdfPath);
  if (jpegs.length < to) {
    console.log(`PDF 内嵌整页图只有 ${jpegs.length} 张，抽不到第 ${to} 页（非扫描件或一页多图，请走页面上传 PDF 的三层降级管线）`);
    process.exit(1);
  }
  const inbox = path.join(projectDir(code), 'test_inbox');
  fs.mkdirSync(inbox, { recursive: true });

  // 2. 入库（同内容重复会被 checksum 去重跳过——重跑时提示）
  const db = openProjectDb(code);
  console.log(`项目 ${code} · src v${db.pragma('main.user_version', { simple: true})} · calc v${db.pragma('calc.user_version', { simple: true})}`);
  const docIds: number[] = [];
  for (let p = from; p <= to; p++) {
    const file = path.join(inbox, `p${String(p).padStart(3, '0')}.jpg`);
    fs.writeFileSync(file, jpegs[p - 1]);
    const r = await ingestDoc(db, file, `${path.basename(pdfPath, '.pdf')}_p${p}.jpg`, code, null);
    console.log(`  第 ${p} 页 → document ${r.documentId}${r.created ? '' : '（重复，已存在；如需重识别先把该页 recog_status 置回 pending）'}`);
    docIds.push(r.documentId);
  }

  // 3. 识别（真实 AI；--stub 用假回答）
  const job: any = { id: 'test', kind: 'doc_recognize', projectCode: code, status: 'running', logs: [], progress: {} };
  const ask: ImageAsker | undefined = stub
    ? async (prompt, img) => (prompt.includes('分类员')
        ? '{"doc_type":"pathology_report","reason":"stub"}'
        : '{"records":[{"record_no":1,"pathology_type":"会诊意见","diagnosis":"stub"}]}')
    : undefined;
  const summary = await recognizeAllPages(db, job, ask);
  for (const line of job.logs) console.log('  ' + line);
  console.log(`\n结果：${summarizeRecognition(summary)}`);

  // 4. 落每条记录供核对（含来源页，页图接口可按 page_id 打开）
  const out = path.join(projectDir(code), 'recognize_test.json');
  const pages = db.prepare(
    `SELECT p.id AS page_id, p.document_id, p.recog_status, p.doc_type FROM scan_pages p WHERE p.document_id IN (${docIds.join(',')}) ORDER BY p.id`
  ).all() as any[];
  const dump: any[] = [];
  for (const pg of pages) {
    const def = getDocType(pg.doc_type);
    if (!def || pg.recog_status !== 'ok') continue;
    if (def.kind === 'box') {
      dump.push({ page_id: pg.page_id, doc_type: pg.doc_type, rows: db.prepare('SELECT * FROM scan_boxes WHERE page_id = ?').all(pg.page_id) });
    } else {
      dump.push({ page_id: pg.page_id, doc_type: pg.doc_type, rows: db.prepare(`SELECT * FROM ${def.table} WHERE page_id = ?`).all(pg.page_id) });
    }
  }
  fs.writeFileSync(out, JSON.stringify(dump, null, 2));
  db.close();
  console.log(`明细已写入 ${out}；页图：/api/projects/${code}/pages/<page_id>/image?variant=master`);
})();
