import ExcelJS from 'exceljs';
import Database from 'better-sqlite3';
import * as path from 'path';
import templates from './templates.json';
import { rel } from '../util/paths';
import { nowStamp } from '../util/misc';

/**
 * Excel 导出层（02-技术设计文档 §8.3/导出约定）：
 * 只读 diffs + batch_ledger + 业务表；列映射全部走 templates.json（配置化）。
 * 单表导出随时可用；报告导出需核对绿灯。文件名 {项目编号}_{表名}_{yyyyMMdd}.xlsx
 */

interface ColumnDef { sheetName: string; columns: [string, string][]; systemColumns?: [string, string][] }

function headerRow(ws: ExcelJS.Worksheet, def: ColumnDef): void {
  const cols = [...def.columns, ...(def.systemColumns ?? [])];
  const hr = ws.addRow(cols.map((c) => c[1]));
  hr.font = { bold: true };
  hr.eachCell((c) => {
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8F0FE' } };
  });
  ws.columns.forEach((col, i) => {
    col.width = Math.min(46, Math.max(12, (cols[i]?.[1] ?? '').length * 1.6 + (cols[i]?.[0].includes('datetime') ? 6 : 2)));
  });
}

function fillRows(ws: ExcelJS.Worksheet, def: ColumnDef, rows: Record<string, any>[], key: string): void {
  headerRow(ws, def);
  const cols = [...def.columns, ...(def.systemColumns ?? [])];
  for (const r of rows) {
    ws.addRow(cols.map(([field]) => {
      const v = field === 'detail_json' && r[field] ? JSON.stringify(r[field]) : r[field];
      if (v == null) return '';
      if (field === 'has_empty_box') return v ? '有空盒' : '无';
      return v;
    }));
  }
  if (rows.length === 0) ws.addRow([`（${def.sheetName}：无数据）`]);
}

function styleSeverity(v: unknown): ExcelJS.Cell | undefined {
  return undefined; // 颜色在 fillRows 后统一处理见 buildDiffWorkbook
}

export function exportFileName(projectCode: string, what: string): string {
  const d = new Date();
  const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  return `${projectCode}_${what}_${ymd}.xlsx`;
}

/** 单表导出：inventory / dispense / boxes */
export function exportTable(
  db: Database.Database,
  projectCode: string,
  what: 'inventory' | 'dispense' | 'boxes'
): ExcelJS.Buffer {
  const wb = new ExcelJS.Workbook();
  const def = (templates as any)[what] as ColumnDef;
  const ws = wb.addWorksheet(def.sheetName);
  let rows: Record<string, any>[];
  if (what === 'inventory') {
    rows = db.prepare('SELECT * FROM calc.drug_inventory ORDER BY kit_number IS NULL, kit_number').all() as any[];
  } else if (what === 'dispense') {
    rows = db.prepare('SELECT * FROM drug_dispense_records ORDER BY subject_screen_no, visit').all() as any[];
  } else {
    rows = db.prepare(
      `SELECT b.id, p.page_no, b.box_no, b.kit_number, b.batch, b.status, b.confidence, p.document_id
       FROM scan_boxes b JOIN scan_pages p ON b.page_id = p.id ORDER BY p.document_id, p.page_no, b.box_no`
    ).all() as any[];
  }
  fillRows(ws, def, rows, what);
  return wb.xlsx.writeBuffer() as Promise<ExcelJS.Buffer> as unknown as ExcelJS.Buffer;
}

/** 报告导出：四 sheet（差异报告/批次守恒差异/批号账本 + 库存/发放节选并入差异） */
export function exportReport(
  db: Database.Database,
  projectCode: string,
  latestRunId: number
): ExcelJS.Buffer {
  const wb = new ExcelJS.Workbook();
  const t = templates as any;

  // 差异报告（kit 级 + subject 级）
  const kitDiffs = db
    .prepare("SELECT * FROM calc.diffs WHERE run_id = ? AND object_type IN ('kit','subject') ORDER BY severity, rule_id")
    .all(latestRunId) as any[];
  const wsKit = wb.addWorksheet(t.diffsKit.sheetName);
  fillRows(wsKit, t.diffsKit, kitDiffs, 'diffsKit');
  paintSeverity(wsKit);

  // 批次守恒差异（batch 级）
  const batchDiffs = db
    .prepare("SELECT * FROM calc.diffs WHERE run_id = ? AND object_type = 'batch' ORDER BY severity, rule_id")
    .all(latestRunId) as any[];
  const wsBatch = wb.addWorksheet(t.diffsBatch.sheetName);
  fillRows(wsBatch, t.diffsBatch, batchDiffs, 'diffsBatch');
  paintSeverity(wsBatch);

  // 批号账本
  const ledger = db
    .prepare('SELECT * FROM calc.batch_ledger WHERE run_id = ? ORDER BY drug_name, batch_no')
    .all(latestRunId) as any[];
  const wsLedger = wb.addWorksheet(t.ledger.sheetName);
  fillRows(wsLedger, t.ledger, ledger, 'ledger');

  return wb.xlsx.writeBuffer() as Promise<ExcelJS.Buffer> as unknown as ExcelJS.Buffer;
}

const SEV_COLOR: Record<string, string> = { red: 'FFFFC7CE', orange: 'FFFFEB9C', yellow: 'FFFFEB9C' };
const SEV_TEXT: Record<string, string> = { red: '🔴 红灯', orange: '🟠 橙', yellow: '🟡 黄' };

function paintSeverity(ws: ExcelJS.Worksheet): void {
  const headerVals = (ws.getRow(1).values ?? []) as unknown[];
  const sevCol = headerVals.findIndex((v) => v === '严重级');
  if (sevCol < 1) return;
  ws.eachRow((row, rn) => {
    if (rn === 1) return;
    const sev = String(row.getCell(sevCol).value ?? '');
    if (SEV_COLOR[sev]) {
      row.getCell(sevCol).value = SEV_TEXT[sev] ?? sev;
      row.getCell(sevCol).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: SEV_COLOR[sev] } };
    }
  });
}
