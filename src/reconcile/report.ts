import Database from 'better-sqlite3';
import { DiffItem } from './rules';
import { nowStamp } from '../util/misc';

/** 差异聚合落库（diffs 表 = 前端展示与 Excel 导出唯一数据源） */
export function persistDiffs(db: Database.Database, runId: number, diffs: DiffItem[]): void {
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM calc.diffs WHERE run_id = ?').run(runId);
    const ins = db.prepare(
      `INSERT INTO calc.diffs (run_id, rule_id, severity, object_type, kit_number, batch_no, drug_name,
                          subject_screen_no, visit, title, detail_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const d of diffs) {
      ins.run(
        runId, d.rule_id, d.severity, d.object_type, d.kit_number ?? null, d.batch_no ?? null,
        d.drug_name ?? null, d.subject_screen_no ?? null, d.visit ?? null,
        d.title, JSON.stringify(d.detail), nowStamp()
      );
    }
  });
  tx();
}

export interface CoverageCheck {
  ok: boolean;
  missing: { source: string; coverageDate: string | null; required: string }[];
  coverage: { source: string; coverageDate: string | null }[];
}

/**
 * 覆盖门卫（02-技术设计文档 §8.4）：
 * 核对只消费库内数据；cutoff 超出任一数据源覆盖日 → 报缺哪路补哪路。
 */
export function checkCoverage(db: Database.Database, cutoff: string | null): CoverageCheck {
  const rows = db
    .prepare('SELECT source, coverage_date FROM data_coverage')
    .all() as any[];
  const coverage = rows.map((r) => ({ source: r.source, coverageDate: r.coverage_date }));
  const bySource = new Map(rows.map((r) => [r.source, r.coverage_date as string | null]));

  const required: { source: string; coverageDate: string | null; required: string }[] = [];
  for (const src of ['irt_inventory', 'edc_dispense']) {
    const cov = bySource.get(src) ?? null;
    if (cov == null) {
      // 该路数据从未提取过；无截止日期要求时允许空跑（有什么核什么），否则报缺
      if (cutoff) required.push({ source: src, coverageDate: null, required: cutoff });
    } else if (cutoff && cutoff > cov) {
      required.push({ source: src, coverageDate: cov, required: cutoff });
    }
  }
  return { ok: required.length === 0, missing: required, coverage };
}

/** 覆盖状态展示（右区项目标题旁常显） */
export function coverageText(db: Database.Database): string {
  const c = checkCoverage(db, null);
  const label: Record<string, string> = { irt_inventory: 'IRT', edc_dispense: 'EDC' };
  if (c.coverage.length === 0) return '暂无提取数据';
  return c.coverage.map((r) => `${label[r.source] ?? r.source} 数据至 ${r.coverageDate ?? '—'}`).join(' · ');
}
