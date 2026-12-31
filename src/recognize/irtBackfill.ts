import Database from 'better-sqlite3';
import { Job, log } from '../jobs/jobManager';

/**
 * IRT 反查纠错 + A~E 状态分类（数据库构建.md §8 口径，02-技术设计文档 §7.2/7.3）：
 * A 正常发放 / B 曾发后退回 / C 收了未发（对照照片日期与 IRT 截点）/ D 查无 / E 未读到
 * 识别出的编号必在 IRT 收货记录中；查无 → 邻近数字候选反查。
 * 末次状态按 optime 排序（提前发药场景勿用访视日期）。
 */
export async function backfillBoxStatus(db: Database.Database, job?: Job): Promise<{ A: number; B: number; C: number; D: number; E: number }> {
  const boxes = db.prepare("SELECT b.id, b.kit_number, b.confidence FROM scan_boxes b WHERE b.status = 'P'").all() as any[];
  const stats = { A: 0, B: 0, C: 0, D: 0, E: 0 };

  const evtStmt = db.prepare(
    `SELECT event_type, event_datetime, optime FROM drug_events
     WHERE kit_number = ? ORDER BY optime`
  );
  const candStmt = db.prepare(
    `SELECT kit_number FROM calc.drug_inventory WHERE kit_number LIKE ? LIMIT 5`
  );

  for (const b of boxes) {
    if (!b.kit_number) {
      // E 未读到
      db.prepare("UPDATE scan_boxes SET status = 'E' WHERE id = ?").run(b.id);
      stats.E++;
      continue;
    }
    const events = evtStmt.all(b.kit_number) as any[];
    if (events.length === 0) {
      // D 查无：邻近候选反查（末位数字 ±1）
      const prefix = b.kit_number.slice(0, -1);
      const last = b.kit_number.slice(-1);
      const cands = candStmt.all(`${prefix}%`) as any[];
      const hint = cands.length ? `，候选：${cands.map((c) => c.kit_number).join('/')}` : '';
      db.prepare("UPDATE scan_boxes SET status = 'D', notes = ? WHERE id = ?").run(
        `IRT 查无此号（OCR 存疑${hint}）`,
        b.id
      );
      stats.D++;
      if (job && cands.length) log(job, `编号 ${b.kit_number} 查无，候选反查：${cands.map((c) => c.kit_number).join('/')}`);
      continue;
    }
    const last = events[events.length - 1]; // 末次动作
    let status: 'A' | 'B' | 'C';
    let note = '';
    if (last.event_type === 'dispense') {
      status = 'A';
      note = `末次发放 ${last.event_datetime ?? last.optime}`;
    } else if (last.event_type === 'return_sponsor') {
      status = 'B';
      note = `曾发后退回（末次 ${last.event_datetime ?? last.optime}），空盒正常`;
    } else {
      // C 收了未发：仅有收货/随机，无发药行
      status = 'C';
      note = `收了未发（末次 ${last.event_type}，请对照照片日期与 IRT 快照截点）`;
    }
    db.prepare("UPDATE scan_boxes SET status = ?, notes = ? WHERE id = ?").run(status, note, b.id);
    stats[status]++;
  }
  return stats;
}

/** 回填发放记录表 has_empty_box：空盒编号 → IRT 末次发放事件 → 受试者/访视 */
export function backfillEmptyBoxFlags(db: Database.Database): number {
  const rows = db
    .prepare(
      `SELECT DISTINCT b.kit_number FROM scan_boxes b
       WHERE b.kit_number IS NOT NULL AND b.status IN ('A','B')`
    )
    .all() as any[];
  let updated = 0;
  for (const r of rows) {
    const disp = db
      .prepare(
        `SELECT subject_screen_no, visit FROM drug_events
         WHERE kit_number = ? AND event_type = 'dispense' AND subject_screen_no IS NOT NULL
         ORDER BY optime DESC LIMIT 1`
      )
      .get(r.kit_number) as any;
    if (!disp) continue;
    const info = db
      .prepare(
        `UPDATE drug_dispense_records SET has_empty_box = 1, updated_at = datetime('now','localtime')
         WHERE subject_screen_no = ? AND (visit = ? OR visit IS NULL)`
      )
      .run(disp.subject_screen_no, disp.visit ?? null);
    updated += info.changes;
  }
  return updated;
}
