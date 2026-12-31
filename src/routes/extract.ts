import { Router } from 'express';
import multer from 'multer';
import * as path from 'path';
import * as os from 'os';
import Database from 'better-sqlite3';
import { openProjectDb, startRun, finishRun, updateCoverage } from '../db/project';
import { registerProject } from '../db/global';
import { ingestDoc } from '../pdf/pdfPipeline';
import { recognizeAllPages, BACKFILLERS, summarizeRecognition } from '../recognize/docRecognizer';
import { getDocType, DOC_TYPES } from '../recognize/docTypes';
import { unassignedDocuments } from '../recognize/subjectLink';
import { submitJob, log, Job } from '../jobs/jobManager';
import { runIrtoneExtraction } from '../collectors/irtoneInventory';
import { runTrialosExtraction } from '../collectors/trialosDispense';
import { fmtDate, nowStamp } from '../util/misc';
import { safeCode } from '../util/paths';
import { classifyError } from '../util/appError';

const router = Router();

const upload = multer({
  dest: path.join(os.tmpdir(), 'cra-ai-assistant'),
  limits: { fileSize: 200 * 1024 * 1024, files: 20 },
});

/** ② 系统数据提取：IRT-IRTONE / EDC-太美 */
router.post('/api/extract/system', (req, res) => {
  const projectCode = safeCodeReq(req.body?.projectCode, res);
  const system = String(req.body?.system ?? '');
  const account = String(req.body?.account ?? '').trim();
  const password = String(req.body?.password ?? '');
  if (!projectCode || !account || !password || !['irt_inventory', 'edc_dispense'].includes(system)) {
    res.status(400).send('请完整填写项目编号/账号/密码，并选择系统');
    return;
  }

  const job = submitJob(`extract_${system}`, projectCode, async (job: Job) => {
    log(job, `开始提取 ${system === 'irt_inventory' ? 'IRT-IRTONE' : 'EDC-太美'}，项目 ${projectCode}`);
    const db = openProjectDb(projectCode);
    let runId = -1;
    try {
      registerProject(openGlobal(), projectCode);
      runId = startRun(db, system, system);
      const result =
        system === 'irt_inventory'
          ? await runIrtoneExtraction(db, projectCode, { account, password }, {
              job,
              onCaptcha: async (dataUrl) => {
                const { requestCaptcha } = await import('../jobs/jobManager');
                return requestCaptcha(job, dataUrl);
              },
            }, runId)
          : await runTrialosExtraction(db, projectCode, { account, password }, {
              job,
              onCaptcha: async (dataUrl) => {
                const { requestCaptcha } = await import('../jobs/jobManager');
                return requestCaptcha(job, dataUrl);
              },
            }, runId);
      // 覆盖日期 = 今天（快照日）
      updateCoverage(db, system, fmtDate(new Date()) ?? '', runId);
      finishRun(db, runId, 'ok', { summary: result.summary });
      log(job, result.summary);
      job.result = result.summary;
    } catch (e: any) {
      // 失败落库带错误码（原来 run 行会永远停在 running）
      const c = classifyError(e);
      if (runId > 0) finishRun(db, runId, 'failed', { error: `[${c.code}] ${e?.message ?? String(e)}` });
      throw e; // 原样上抛：AppError 的码在 jobManager 里二次分类保留
    } finally {
      db.close();
    }
  });
  res.send(jobFragment(job.id));
});

/** ③ 文档上传识别（PDF / JPG / PNG；用户不选类型，AI 逐页判定 → 按类别提取；无法识别则反馈） */
router.post('/api/extract/doc', upload.array('files', 20), (req, res) => {
  const projectCode = safeCodeReq(req.body?.projectCode, res);
  const photoDate = req.body?.photoDate ? fmtDate(String(req.body.photoDate)) : null;
  const files = (req.files as Express.Multer.File[]) ?? [];
  if (!projectCode || files.length === 0) {
    res.status(400).send('请填写项目编号并选择文件');
    return;
  }

  const job = submitJob('doc_recognize', projectCode, async (job: Job) => {
    const db = openProjectDb(projectCode);
    try {
      registerProject(openGlobal(), projectCode);
      log(job, `共 ${files.length} 个文件，自动判断类型：${Object.values(DOC_TYPES).map((d) => d.label).join(' / ')}；其他类型将提示无法识别`);
      // 1. 入库 + 页图物化（逐份；扩展名非法 → UNSUPPORTED_FILE_TYPE）
      let created = 0;
      let f = 0;
      for (const file of files) {
        f++;
        log(job, `物化第 ${f}/${files.length} 份：${file.originalname}`);
        const r = await ingestDoc(db, file.path, file.originalname, projectCode, photoDate, job);
        if (r.created) created++;
        else log(job, `跳过：${r.note}`);
        job.progress = { done: f, total: files.length, label: '文档物化' };
      }
      // 2. AI：逐页分类 → 按类别提取（跨类型断点续传；日志每页一行类别）
      const summary = await recognizeAllPages(db, job);
      // 3. 类型级回填钩子：对项目内已识别页的页级类型逐个调用（目前仅空药盒有 IRT 反查；幂等，只处理 status='P'）
      const touchedTypes = (db
        .prepare(`SELECT DISTINCT COALESCE(p.doc_type, d.doc_type) AS t FROM scan_pages p JOIN scan_documents d ON d.id = p.document_id WHERE p.recog_status = 'ok'`)
        .all() as any[]).map((r) => r.t);
      for (const t of touchedTypes) {
        const fn = BACKFILLERS[t];
        if (fn) log(job, `[${getDocType(t)?.label ?? t}] ${await fn(db, job)}`);
      }
      const unassigned = unassignedDocuments(db).length;
      job.result = `识别完成：本次入库 ${created} 份；${summarizeRecognition(summary)}`
        + (unassigned ? `；**${unassigned} 份未归属受试者**（文件名请按「筛选号_说明.pdf」命名，或用 scripts/assignSubject.ts 指定）` : '')
        + '。结果见右侧「数据预览」对应类别表';
      log(job, job.result as string);
      const runId = startRun(db, 'doc_recognize', null);
      finishRun(db, runId, 'ok', { summary: job.result as string });
    } finally {
      db.close();
    }
  });
  res.send(jobFragment(job.id));
});

function safeCodeReq(v: unknown, res: any): string | null {
  try {
    return safeCode(String(v ?? '').trim());
  } catch {
    res.status(400).send('项目编号含非法字符（只允许字母数字-_）');
    return null;
  }
}

function openGlobal(): Database.Database {
  const { openGlobalDb } = require('../db/global') as typeof import('../db/global');
  return openGlobalDb();
}

function jobFragment(id: string): string {
  return `<div class="job" id="job-${id}" hx-get="/api/jobs/${id}" hx-trigger="every 2s" hx-swap="outerHTML">已提交…</div>`;
}

export default router;
