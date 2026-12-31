import { Router, Response } from 'express';
import * as fs from 'fs';
import { openProjectDb } from '../db/project';
import { openGlobalDb } from '../db/global';
import { getAiConfig } from '../ai/sdk';
import { DOC_TYPES, getDocType } from '../recognize/docTypes';
import { unassignedDocuments, assignDocumentSubject } from '../recognize/subjectLink';
import { safeCode, projectDbPath } from '../util/paths';

/**
 * 三页前端（2026-12-29）：① 核对工作台（原首页）② 资料目录树 ③ 待归属文档。
 * 左侧 el-menu 风格菜单（纯 CSS）切 /page/<name> 片段；数据接口返回 htmx 片段。
 * 受试者归属：文件名约定自动归属；没有的在 ③ 页手工指定（POST → HX-Trigger subject-assigned → 相关片段自刷新）。
 */

const router = Router();

function renderPage(res: Response, name: string) {
  const cfg = getAiConfig();
  res.render(`partials/${name}`, {
    aiConfig: { baseUrl: cfg.baseUrl ?? '', hasKey: !!cfg.apiKey, keyMasked: cfg.apiKey ? cfg.apiKey.slice(0, 8) + '****' : '', model: cfg.model },
    docTypes: Object.values(DOC_TYPES),
  });
}

router.get('/page/home', (_req, res) => renderPage(res, 'home'));
router.get('/page/docs', (_req, res) => renderPage(res, 'docs'));
router.get('/page/unassigned', (_req, res) => renderPage(res, 'unassigned'));

/** 打开项目库；项目编号非法或不存在 → 片段提示（不自动建库） */
function openForQuery(codeRaw: unknown, res: Response) {
  const code = String(codeRaw ?? '').trim();
  if (!code) { res.send('<p class="hint">请填写项目编号</p>'); return null; }
  try { safeCode(code); } catch { res.send('<p class="hint">项目编号含非法字符</p>'); return null; }
  const db = openProjectDb(code); // 不存在会建空库：对树/待归属来说只会得到"无数据"
  return { code, db };
}

const typeLabel = (t: string | null) => (t ? getDocType(t)?.label ?? t : '—');
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));

/** 第 2 页：资料目录树（文档 → 页），含缩略图、类型、状态、归属 */
router.get('/api/docs/tree', (req, res) => {
  const opened = openForQuery(req.query.projectCode, res);
  if (!opened) return;
  const { code, db } = opened;
  try {
    const docs = db.prepare('SELECT id, filename, subject_screen_no, subject_source, page_count, created_at FROM scan_documents ORDER BY id DESC').all() as any[];
    if (docs.length === 0) { res.send('<p class="hint">该项目还没有上传过文档。</p>'); return; }
    const pageStmt = db.prepare('SELECT id, page_no, doc_type, recog_status, thumb_path FROM scan_pages WHERE document_id = ? ORDER BY page_no');
    let html = '<div class="doc-tree">';
    for (const d of docs) {
      const pages = pageStmt.all(d.id) as any[];
      const types = [...new Set(pages.map((p) => typeLabel(p.doc_type)))].join(' / ');
      html += `<details class="doc-node" ${docs.length <= 3 ? 'open' : ''}>
        <summary><span class="doc-icon">📄</span>${esc(d.filename)}
          <span class="meta">#${d.id} · ${pages.length} 页 · ${types || '未识别'} · ${esc(String(d.created_at ?? '').slice(0, 10))}</span>
          <span class="subj ${d.subject_screen_no ? 'ok' : 'warn'}">${d.subject_screen_no ? `受试者 ${esc(d.subject_screen_no)}（${esc(d.subject_source)}）` : '未归属'}</span>
        </summary>
        <div class="doc-hdr" id="doc-hdr-${d.id}" hx-get="/api/docs/doc/${d.id}/header?projectCode=${encodeURIComponent(code)}" hx-trigger="subject-assigned from:body" hx-swap="innerHTML">${docHeaderInner(d, code)}</div>
        <div class="doc-pages">`;
      for (const p of pages) {
        const thumb = `/api/projects/${encodeURIComponent(code)}/pages/${p.id}/image?variant=thumb`;
        const master = `/api/projects/${encodeURIComponent(code)}/pages/${p.id}/image?variant=master`;
        const st = p.recog_status === 'ok' ? '<span class="st ok">✓</span>' : p.recog_status === 'pending' ? '<span class="st">待识别</span>' : '<span class="st err">失败</span>';
        html += `<div class="page-row"><a href="${master}" target="_blank" rel="noopener" title="打开原图"><img src="${thumb}" loading="lazy" alt="第${p.page_no}页"></a>
          <span>第 ${p.page_no} 页 · ${typeLabel(p.doc_type)} ${st}</span></div>`;
      }
      html += `</div></details>`;
    }
    res.send(html + '</div>');
  } finally {
    db.close();
  }
});

function docHeaderInner(d: any, code: string): string {
  if (d.subject_screen_no) return '';
  return assignFormHtml(code, d.id, 'doc-hdr');
}

function assignFormHtml(code: string, docId: number, scope: string): string {
  return `<form class="assign-form" hx-post="/api/projects/${encodeURIComponent(code)}/documents/${docId}/subject" hx-target="#assign-status" hx-swap="innerHTML">
      <input type="text" name="subject" placeholder="筛选号" list="edc-subjects" required autocomplete="off">
      <button type="submit" class="sm">指定</button>
    </form>`;
}

/** 单文档归属头部（HX-Trigger 刷新用） */
router.get('/api/docs/doc/:id/header', (req, res) => {
  const opened = openForQuery(req.query.projectCode, res);
  if (!opened) return;
  try {
    const d = opened.db.prepare('SELECT id, subject_screen_no, subject_source FROM scan_documents WHERE id = ?').get(Number(req.params.id)) as any;
    res.send(d ? (d.subject_screen_no ? `<span class="subj ok">受试者 ${esc(d.subject_screen_no)}（${esc(d.subject_source)}）</span>` : assignFormHtml(opened.code, d.id, 'doc-hdr')) : '');
  } finally {
    opened.db.close();
  }
});

/** 第 3 页：待归属文档列表（每行输入框 + 指定） */
router.get('/api/docs/unassigned', (req, res) => {
  const opened = openForQuery(req.query.projectCode, res);
  if (!opened) return;
  const { code, db } = opened;
  try {
    const un = unassignedDocuments(db);
    if (un.length === 0) { res.send('<p class="hint">没有待归属的文档 🎉</p>'); return; }
    const subjects = (db.prepare('SELECT DISTINCT subject_screen_no FROM drug_dispense_records WHERE subject_screen_no IS NOT NULL ORDER BY 1').all() as any[]).map((r) => r.subject_screen_no);
    let html = `<datalist id="edc-subjects">${subjects.map((s) => `<option value="${esc(s)}">`).join('')}</datalist>
      <table class="data unassigned"><thead><tr><th>页图</th><th>#</th><th>文件名</th><th>识别为</th><th>页数</th><th>指定筛选号${subjects.length ? `<span class="meta">（EDC 共 ${subjects.length} 位受试者，输入有提示）</span>` : '<span class="meta">（该项目尚未提取 EDC，无提示列表）</span>'}</th></tr></thead><tbody>`;
    const pageStmt = db.prepare('SELECT id, doc_type FROM scan_pages WHERE document_id = ? ORDER BY page_no');
    for (const d of un) {
      const pages = pageStmt.all(d.id) as any[];
      const types = [...new Set(pages.filter((p) => p.recog_status !== 'x').map((p) => typeLabel(p.doc_type)))].join(' / ');
      const thumb = `/api/projects/${encodeURIComponent(code)}/pages/${pages[0]?.id ?? 0}/image?variant=thumb`;
      const master = `/api/projects/${encodeURIComponent(code)}/pages/${pages[0]?.id ?? 0}/image?variant=master`;
      html += `<tr>
        <td><a href="${master}" target="_blank" rel="noopener" title="打开原图"><img class="thumb" src="${thumb}" loading="lazy" alt=""></a></td>
        <td>${d.id}</td><td title="${esc(d.filename)}">${esc(d.filename)}</td><td>${types || '—'}</td><td>${pages.length}</td>
        <td>${assignFormHtml(code, d.id, 'row')}</td></tr>`;
    }
    res.send(html + '</tbody></table>');
  } finally {
    db.close();
  }
});

/** 菜单角标：全部项目的待归属文档总数（本地项目数少，逐库 count 可接受） */
router.get('/api/docs/unassigned-count', (_req, res) => {
  const g = openGlobalDb();
  let codes: string[] = [];
  try {
    codes = (g.prepare('SELECT code FROM projects').all() as any[]).map((r) => r.code);
  } finally {
    g.close();
  }
  let n = 0;
  for (const code of codes) {
    const p = projectDbPath(code);
    if (!fs.existsSync(p)) continue;
    const db = openProjectDb(code);
    try { n += unassignedDocuments(db).length; } finally { db.close(); }
  }
  res.send(n ? `<span class="badge" title="${n} 份文档待归属受试者">${n}</span>` : '');
});

/** 指定归属：文档级 + 回填记录行；HX-Trigger 让待归属列表 / 目录里的文档头自刷新 */
router.post('/api/projects/:code/documents/:id/subject', (req, res) => {
  const opened = openForQuery(req.params.code, res);
  if (!opened) return;
  const subject = String(req.body?.subject ?? '').trim();
  const id = Number(req.params.id);
  if (!subject) { res.status(400).send('<span class="err">筛选号不能为空</span>'); return; }
  if (!Number.isInteger(id) || id <= 0) { res.status(400).send('<span class="err">文档 id 非法</span>'); return; }
  try {
    const doc = opened.db.prepare('SELECT id FROM scan_documents WHERE id = ?').get(id);
    if (!doc) { res.status(404).send('<span class="err">文档不存在</span>'); return; }
    const filled = assignDocumentSubject(opened.db, id, subject);
    res.header('HX-Trigger', JSON.stringify({ 'subject-assigned': { id, subject } }));
    res.send(`<span class="ok">已归属 ${esc(subject)}（文档 #${id}，回填记录 ${filled} 行）</span>`);
  } finally {
    opened.db.close();
  }
});

export default router;
