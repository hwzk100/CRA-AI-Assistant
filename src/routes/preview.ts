import { Router } from 'express';
import * as fs from 'fs';
import * as path from 'path';
import { openProjectDb } from '../db/project';
import { coverageText } from '../reconcile/report';
import { abs, projectDbPath, legacyProjectDbPath, safeCode } from '../util/paths';
import { DOC_TYPES } from '../recognize/docTypes';

const router = Router();

interface TableDef {
  label: string;
  /** 列清单（显式，不含 raw_text）；page_id 列会渲染成页图链接 */
  cols: string[];
  from: string;
  orderBy: string;
  /** 可选过滤条件（不带 WHERE） */
  where?: string;
  /** 可选分组（不带 GROUP BY） */
  groupBy?: string;
}

/** 表清单：核心 3 张 + 事件流 + 每种文档类型一张（registry 驱动，列显式给出） */
const TABLES: Record<string, TableDef> = {
  inventory: {
    label: '药物库存表',
    cols: ['id', 'kit_number', 'drug_name', 'batch_no', 'receipt_datetime', 'expiry_datetime', 'randomization_datetime', 'dispense_datetime', 'return_sponsor_datetime'],
    from: 'calc.drug_inventory',
    orderBy: 'kit_number IS NULL, kit_number',
  },
  dispense: {
    label: '药物发放记录表',
    cols: ['id', 'subject_screen_no', 'drug_name', 'batch_no', 'injection_start_datetime', 'injection_end_datetime', 'injection_site', 'has_empty_box', 'visit', 'kit_number', 'source_rank'],
    from: 'drug_dispense_records',
    orderBy: 'subject_screen_no, visit',
  },
  boxes: {
    label: '空盒识别结果',
    cols: ['b.id', 'p.id AS page_id', 'p.document_id', 'p.page_no', 'b.box_no', 'b.kit_number', 'b.batch', 'b.status', 'b.confidence'],
    from: 'scan_boxes b JOIN scan_pages p ON b.page_id = p.id',
    orderBy: 'p.document_id, p.page_no, b.box_no',
  },
  events: {
    label: '事件流',
    cols: ['id', 'kit_number', 'event_type', 'event_datetime', 'optime', 'drug_name', 'batch_no', 'qty', 'subject_screen_no', 'visit', 'source_rank'],
    from: 'drug_events',
    orderBy: 'optime',
  },
  // ---- 文档识别记录表：按 registry 列生成（raw_text 不在预览展示，太长）----
  ...(Object.fromEntries(
    Object.values(DOC_TYPES)
      .filter((d) => d.kind === 'record')
      .map((d): [string, TableDef] => [
        d.code,
        {
          label: d.label,
          cols: ['r.id', 'r.page_id', 'r.document_id', 'r.record_no', ...d.columns.map((c) => c.name), 'r.confidence', 'r.source_rank', 'r.status'],
          from: `${d.table} r`,
          orderBy: 'r.document_id, r.page_id, r.record_no',
        },
      ])
  ) as Record<string, TableDef>),
  // 码表没对上的化验项目：往 config/lab_test_codes.json 加别名后跑 scripts/normalizeLabCodes.ts
  lab_unmapped: {
    label: '化验单·未映射项目（码表待补别名）',
    cols: ['r.id', 'r.page_id', 'r.test_code', 'r.test_item', 'r.panel', 'r.result', 'r.unit', 'r.raw_text'],
    from: 'lab_results r',
    orderBy: 'r.test_item, r.id',
    where: 'r.test_code_std IS NULL',
  },
  // 已识别出内容但没归属到受试者的文档：文件名没按约定、页面也没识别出筛选号 → scripts/assignSubject.ts 指定
  docs_unassigned: {
    label: '待归属文档（无受试者筛选号）',
    cols: ['d.id', 'd.filename', 'd.page_count', 'd.created_at', 'MIN(p.id) AS page_id', "GROUP_CONCAT(DISTINCT COALESCE(p.doc_type, '?')) AS types"],
    from: 'scan_documents d JOIN scan_pages p ON p.document_id = d.id',
    orderBy: 'd.id',
    where: "d.subject_screen_no IS NULL AND p.recog_status = 'ok'",
    groupBy: 'd.id',
  },
  // 全部文档的归属情况（筛选号 + 来源 filename/manual/空）
  docs: {
    label: '文档归属一览',
    cols: ['d.id', 'd.filename', 'd.subject_screen_no', 'd.subject_source', 'd.page_count', 'd.created_at'],
    from: 'scan_documents d',
    orderBy: 'd.id DESC',
  },
};

router.get('/api/preview', (req, res) => {
  const code = String(req.query.projectCode ?? '').trim();
  const table = String(req.query.table ?? 'inventory');
  const page = Math.max(1, Number(req.query.page ?? 1) || 1);
  const size = 50;
  if (!code) {
    res.send('<p class="hint">请填写项目编号</p>');
    return;
  }
  const def = TABLES[table];
  if (!def) {
    res.send('<p class="hint">未知表</p>');
    return;
  }
  const db = openProjectDb(code);
  try {
    const whereSql = def.where ? ` WHERE ${def.where}` : '';
    const groupSql = def.groupBy ? ` GROUP BY ${def.groupBy}` : '';
    const total = (db.prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM ${def.from}${whereSql}${groupSql})`).get() as any).n;
    const rows = db.prepare(`SELECT ${def.cols.join(', ')} FROM ${def.from}${whereSql}${groupSql} ORDER BY ${def.orderBy} LIMIT ? OFFSET ?`).all(size, (page - 1) * size) as any[];
    const cols = rows.length > 0 ? Object.keys(rows[0]) : [];
    let html = `<p class="hint">${def.label} 共 ${total} 行（${escapeHtml(coverageText(db))}）</p>`;
    if (rows.length === 0) {
      res.send(`${html}<p class="hint">无数据——请先在左侧框②/③提取。</p>`);
      return;
    }
    html += `<table class="data"><thead><tr>${cols.map((c) => `<th>${escapeHtml(c)}</th>`).join('')}</tr></thead><tbody>`;
    for (const r of rows) {
      html += `<tr>${cols.map((c) => `<td>${renderCell(code, c, r[c])}</td>`).join('')}</tr>`;
    }
    html += `</tbody></table><div style="margin-top:6px">`;
    if (page > 1) {
      html += `<button hx-get="/api/preview?projectCode=${encodeURIComponent(code)}&table=${encodeURIComponent(table)}&page=${page - 1}" hx-target="#preview-table">上一页</button> `;
    }
    if (page * size < total) {
      html += `<button hx-get="/api/preview?projectCode=${encodeURIComponent(code)}&table=${encodeURIComponent(table)}&page=${page + 1}" hx-target="#preview-table">下一页</button>`;
    }
    html += `</div>`;
    res.send(html);
  } finally {
    db.close();
  }
});

/** 单元格渲染：AI 产出的 raw_text/备注会进 innerHTML，一律 HTML 转义；page_id 渲染成页图链接 */
function renderCell(code: string, col: string, v: unknown): string {
  if (v == null) return '';
  if (col === 'page_id') {
    const href = `/api/projects/${encodeURIComponent(code)}/pages/${Number(v)}/image?variant=master`;
    return `<a href="${href}" target="_blank" rel="noopener">页图 #${escapeHtml(String(v))}</a>`;
  }
  return escapeHtml(String(v));
}

/** 页图：scan_pages.id 是各项目库自增，必须带项目编号；路径锁死在 data/projects 下 */
router.get('/api/projects/:code/pages/:id/image', (req, res) => {
  let code: string;
  try {
    code = safeCode(String(req.params.code ?? ''));
  } catch {
    res.status(400).send('项目编号含非法字符');
    return;
  }
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).send('页 id 非法');
    return;
  }
  const variant = req.query.variant === 'thumb' ? 'thumb' : 'master';
  // 项目是否存在：新文件名或拆库前的旧文件名都算（旧文件在 openProjectDb 时自动改名）
  if (!fs.existsSync(projectDbPath(code)) && !fs.existsSync(legacyProjectDbPath(code))) {
    res.status(404).send('项目不存在');
    return;
  }
  const db = openProjectDb(code);
  let relPath: string | null = null;
  try {
    const row = db.prepare('SELECT master_path, thumb_path FROM scan_pages WHERE id = ?').get(id) as any;
    if (!row) {
      res.status(404).send('页不存在');
      return;
    }
    relPath = (variant === 'thumb' ? row.thumb_path ?? row.master_path : row.master_path) ?? null;
  } finally {
    db.close();
  }
  if (!relPath) {
    res.status(404).send('页图未物化');
    return;
  }
  const full = path.resolve(abs(relPath));
  const root = path.resolve(abs('projects'));
  if (!(full === root || full.startsWith(root + path.sep))) {
    res.status(404).send('页图路径非法');
    return;
  }
  res.sendFile(full, (err) => {
    if (err && !res.headersSent) res.status(404).send('页图文件不存在');
  });
});

/** 覆盖状态（header 常显）——用最近操作的项目编号 */
router.get('/api/coverage', (req, res) => {
  const code = String(req.query.projectCode ?? '').trim();
  if (!code) {
    res.send('未选择项目');
    return;
  }
  try {
    const db = openProjectDb(code);
    try {
      res.send(coverageText(db));
    } finally {
      db.close();
    }
  } catch {
    res.send('项目尚未提取数据');
  }
});

function escapeHtml(s: unknown): string {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}

export default router;
