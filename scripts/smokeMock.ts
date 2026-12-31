/**
 * 冒烟脚本：注入 mock 事件流 → 验证 计算层/规则引擎/diffs/导出。
 * 用法：npx tsx scripts/smokeMock.ts
 */
import Database from 'better-sqlite3';
import { openProjectDb } from '../src/db/project';
import { compute } from '../src/reconcile/compute';
import { runAllRules, DEFAULT_RULES } from '../src/reconcile/rules';
import { persistDiffs } from '../src/reconcile/report';

const CODE = 'MOCK-001';

const db: Database.Database = openProjectDb(CODE);

// 清场
for (const t of ['drug_events', 'calc.drug_inventory', 'drug_dispense_records', 'calc.diffs', 'calc.batch_ledger', 'scan_boxes', 'scan_pages', 'scan_documents', 'extraction_runs', 'data_coverage']) {
  db.prepare(`DELETE FROM ${t}`).run();
}

// ---- mock 事件流：批号 BA20260404 ----
const runId = 1;
const ev = db.prepare(
  `INSERT OR IGNORE INTO drug_events (kit_number, event_type, event_datetime, optime, drug_name, batch_no, qty, subject_screen_no, visit, source_run_id)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
);
// A 类：收→发（正常）
for (const [kit, subj] of [['B000001', '10101'], ['B000002', '10101']] as [string, string][]) {
  ev.run(kit, 'receipt', '2026-11-01 09:00', '2026-11-01 09:00', 'AK112', 'BA20260404', 1, null, null, runId);
  ev.run(kit, 'dispense', '2026-12-10 10:00', '2026-12-10 10:05', 'AK112', 'BA20260404', 1, subj, 'V2D1', runId);
}
// B 类：收→发→退回（空盒正常）
ev.run('B000003', 'receipt', '2026-11-01 09:00', '2026-11-01 09:00', 'AK112', 'BA20260404', 1, null, null, runId);
ev.run('B000003', 'dispense', '2026-12-10 10:00', '2026-12-10 10:05', 'AK112', 'BA20260404', 1, '10102', 'V2D1', runId);
ev.run('B000003', 'return_sponsor', '2026-12-15 09:00', '2026-12-15 09:01', 'AK112', 'BA20260404', 1, null, null, runId);
// C 类：收了未发（应触发 R2）
ev.run('B000004', 'receipt', '2026-11-02 09:00', '2026-11-02 09:00', 'AK112', 'BA20260404', 1, null, null, runId);
// D 类：编号错乱（应触发 R10 时序 + R11 非法迁移）
ev.run('B000005', 'dispense', '2026-10-01 09:00', '2026-10-01 09:00', 'AK112', 'BA20260404', 1, '10103', 'V2D1', runId);
ev.run('B000005', 'receipt', '2026-11-05 09:00', '2026-11-05 09:00', 'AK112', 'BA20260404', 1, null, null, runId);
// 无编号药物：收 5 盒（账本层面；数量守恒由收5-发3-退1=1 在库）
ev.run(null, 'receipt', '2026-11-06 09:00', '2026-11-06 09:00', 'AK112', 'BA20260404', 5, null, null, runId);

// ---- mock 发放记录表：10101 缺 EDC（R6）；10104 EDC 有 IRT 无（R5）----
const dr = db.prepare(
  `INSERT INTO drug_dispense_records (subject_screen_no, drug_name, batch_no, injection_start_datetime, injection_end_datetime, injection_site, has_empty_box, visit, kit_number, source_run_id)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
);
dr.run('10102', 'AK112', 'BA20260404', '2026-12-10 10:00', '2026-12-10 11:00', '左臂', 0, 'V2D1', 'B000003', runId);
dr.run('10104', 'AK112', 'BA20260404', '2026-12-12 10:00', '2026-12-12 11:00', '右臂', 0, 'V2D1', 'B000099', runId);

// ---- mock 库存表投影（模拟 projectInventory 产物）----
const inv = db.prepare(
  `INSERT INTO calc.drug_inventory (kit_number, drug_name, batch_no, receipt_datetime, expiry_datetime, dispense_datetime, return_sponsor_datetime, source_run_id)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
);
inv.run('B000001', 'AK112', 'BA20260404', '2026-11-01 09:00', '2027-04-04', '2026-12-10 10:00', null, runId);
inv.run('B000002', 'AK112', 'BA20260404', '2026-11-01 09:00', '2027-04-04', '2026-12-10 10:00', null, runId);
inv.run('B000003', 'AK112', 'BA20260404', '2026-11-01 09:00', '2027-04-04', '2026-12-10 10:00', '2026-12-15 09:00', runId);
inv.run('B000004', 'AK112', 'BA20260404', '2026-11-02 09:00', '2027-04-04', null, null, runId);
inv.run('B000005', 'AK112', 'BA20260404', '2026-11-05 09:00', '2027-04-04', '2026-10-01 09:00', null, runId);
inv.run('B000099', 'AK112', 'BA20260404', null, null, null, null, runId); // R5 的 kit

// ---- 覆盖日期 ----
db.prepare(`INSERT INTO data_coverage (source, coverage_date, run_id, updated_at) VALUES ('irt_inventory', '2026-12-20', 1, datetime('now'))`).run();
db.prepare(`INSERT INTO data_coverage (source, coverage_date, run_id, updated_at) VALUES ('edc_dispense', '2026-12-20', 1, datetime('now'))`).run();

// ---- 截止上周回算（cutoff=2026-12-13）----
const comp = compute(db, '2026-12-13 23:59');
console.log('== 账本（截至 2026-12-13）==');
for (const r of comp.ledger) {
  console.log(`${r.drug_name} ${r.batch_no}: 收${r.recv_qty} 发${r.dispense_qty} 退${r.return_qty} 在库计算=${r.stock_calc}`);
}

const outcome = runAllRules(db, comp, DEFAULT_RULES);
persistDiffs(db, comp.runId, outcome.diffs);
console.log(`== 规则结果：红灯=${outcome.redLight}，差异 ${outcome.diffs.length} 条 ==`);
for (const d of outcome.diffs) {
  console.log(`  [${d.severity}] ${d.rule_id} ${d.title}`);
}
db.close();
console.log('冒烟完成');
