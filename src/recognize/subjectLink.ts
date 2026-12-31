import Database from 'better-sqlite3';

/**
 * 受试者归属（2026-12-29）：医院单子几乎不印试验筛选号，归属主要靠**文件名约定**。
 *  - 文件名前缀：`10101_化验单.pdf` / `10101-第3访视.jpg` / `10101.pdf` → 取开头 4~8 位数字
 *  - 校验：项目库里已有 EDC 受试者列表时（drug_dispense_records 的 distinct subject_screen_no），
 *    前缀不在列表 → 不归属（防项目编号 "1038-Y005-…" 被误当成筛选号）；EDC 还没提取时按原样接受
 *  - 记录级（页面识别出的筛选号）优先于文档级；文档级为空且记录也为空 = 待归属
 */

const FILENAME_PREFIX = /^(\d{4,8})(?=[_\-.()（）\s]|$)/;

/** 从文件名解析筛选号；解析不到返回 null */
export function subjectFromFilename(filename: string): string | null {
  const m = filename.trim().match(FILENAME_PREFIX);
  return m ? m[1] : null;
}

/** EDC 已提取的受试者筛选号集合；没提取过 EDC 返回 null（表示"无法校验"） */
function knownSubjects(db: Database.Database): Set<string> | null {
  const rows = db
    .prepare("SELECT COUNT(*) AS n FROM data_coverage WHERE source = 'edc_dispense'")
    .get() as any;
  const hasEdc = (rows?.n ?? 0) > 0;
  if (!hasEdc) return null;
  const subs = db
    .prepare('SELECT DISTINCT subject_screen_no FROM drug_dispense_records WHERE subject_screen_no IS NOT NULL')
    .all() as any[];
  return new Set(subs.map((r) => r.subject_screen_no));
}

/** 入库时决定文档级归属：文件名前缀 + EDC 校验。返回 { no, source } 或 null */
export function resolveDocumentSubject(
  db: Database.Database,
  originalName: string
): { no: string; source: 'filename' } | null {
  const no = subjectFromFilename(originalName);
  if (!no) return null;
  const known = knownSubjects(db);
  if (known && !known.has(no)) {
    console.warn(`[subject] 文件名前缀 ${no}（${originalName}）不在 EDC 受试者列表，不自动归属`);
    return null;
  }
  return { no, source: 'filename' };
}

/** 待归属文档：已识别出内容但两级都没有筛选号的文档 */
export function unassignedDocuments(db: Database.Database): { id: number; filename: string }[] {
  return db
    .prepare(
      `SELECT d.id, d.filename FROM scan_documents d
       WHERE d.subject_screen_no IS NULL
         AND EXISTS (SELECT 1 FROM scan_pages p WHERE p.document_id = d.id AND p.recog_status = 'ok')
       ORDER BY d.id`
    )
    .all() as any;
}

/** 人工指定文档归属：更新文档级 + 回填该文档下所有记录行为空的 subject_screen_no。
 *  记录级已有值（页面识别出的）不覆盖。返回回填行数。 */
export function assignDocumentSubject(db: Database.Database, documentId: number, subjectNo: string): number {
  const tables = ['med_orders', 'medical_records', 'prescriptions', 'lab_results', 'imaging_reports', 'sample_handling', 'pathology_reports'];
  let filled = 0;
  const tx = db.transaction(() => {
    db.prepare("UPDATE scan_documents SET subject_screen_no = ?, subject_source = 'manual' WHERE id = ?").run(subjectNo, documentId);
    for (const t of tables) {
      const r = db
        .prepare(`UPDATE ${t} SET subject_screen_no = ? WHERE document_id = ? AND subject_screen_no IS NULL`)
        .run(subjectNo, documentId);
      filled += r.changes;
    }
  });
  tx();
  return filled;
}
