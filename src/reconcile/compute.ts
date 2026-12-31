import Database from 'better-sqlite3';
import { nowStamp } from '../util/misc';

/**
 * L4 计算层（02-技术设计文档 §8.1）——全部确定性代码，不经 LLM。
 * 输入：drug_events（可按统计截止日期过滤，离线可重放）
 * 产出：① kit 末次状态（optime 排序，勿用访视日期）
 *       ② 批号级收−发−退账本（物化 batch_ledger 表）
 *       ③ kit 状态机迁移序列（R11 判差异原料）
 */

/**
 * 事件类型：前 4 类为业务主链；return_site/replace 对应 IRT 发药日志的
 * "Returned"（退回站点，仍在库）与 "Replace"（置换，在库不可用）ops，
 * 参与末次状态判定但不计入账本收发退。
 */
export type EventType =
  | 'receipt'
  | 'randomization'
  | 'dispense'
  | 'return_sponsor'
  | 'return_site'
  | 'replace';

export interface KitEvent {
  kit_number: string | null;
  event_type: EventType;
  event_datetime: string | null;
  optime: string | null;
  drug_name: string | null;
  batch_no: string | null;
  qty: number | null;
  subject_screen_no: string | null;
  visit: string | null;
}

export interface KitState {
  kit_number: string;
  drug_name: string | null;
  batch_no: string | null;
  lastEvent: EventType | null;
  lastDatetime: string | null;
  receiptDatetime: string | null;
  dispenseDatetime: string | null;
  returnDatetime: string | null;
  sequence: EventType[]; // optime 序完整迁移链
  subject_screen_no: string | null;
  visit: string | null;
}

export interface BatchLedgerRow {
  drug_name: string | null;
  batch_no: string | null;
  recv_qty: number;
  dispense_qty: number;
  return_qty: number;
  stock_calc: number;
}

export interface ComputeResult {
  cutoff: string | null;
  kits: Map<string, KitState>; // kit_number → 末次状态
  ledger: BatchLedgerRow[];
  runId: number;
}

/** 加载事件流，按截止日期过滤（离线回算核心） */
export function loadEvents(db: Database.Database, cutoff: string | null): KitEvent[] {
  const where = cutoff ? 'WHERE event_datetime IS NOT NULL AND event_datetime <= ?' : '';
  const rows = db
    .prepare(`SELECT kit_number, event_type, event_datetime, optime, drug_name, batch_no, qty, subject_screen_no, visit
              FROM drug_events ${where} ORDER BY optime`)
    .all(...(cutoff ? [cutoff] : [])) as any[];
  return rows.map((r) => ({ ...r })) as KitEvent[];
}

export function compute(db: Database.Database, cutoff: string | null): ComputeResult {
  const events = loadEvents(db, cutoff);
  const runId = insertRun(db, cutoff);

  // ① kit 末次状态
  const kits = new Map<string, KitState>();
  for (const ev of events) {
    if (!ev.kit_number) continue; // 无编号事件只进账本
    let st = kits.get(ev.kit_number);
    if (!st) {
      st = {
        kit_number: ev.kit_number,
        drug_name: ev.drug_name,
        batch_no: ev.batch_no,
        lastEvent: null,
        lastDatetime: null,
        receiptDatetime: null,
        dispenseDatetime: null,
        returnDatetime: null,
        sequence: [],
        subject_screen_no: null,
        visit: null,
      };
      kits.set(ev.kit_number, st);
    }
    // events 已按 optime 排序，顺序消费即为时间序
    st.lastEvent = ev.event_type;
    st.lastDatetime = ev.event_datetime ?? ev.optime;
    st.sequence.push(ev.event_type);
    switch (ev.event_type) {
      case 'receipt':
        st.receiptDatetime = ev.event_datetime ?? ev.optime;
        // 收货事件补充批号归集信息（账本按收货批号归集，与金标准一致）
        st.drug_name = ev.drug_name ?? st.drug_name;
        st.batch_no = ev.batch_no ?? st.batch_no;
        break;
      case 'dispense':
        st.dispenseDatetime = ev.event_datetime ?? ev.optime;
        st.subject_screen_no = ev.subject_screen_no ?? st.subject_screen_no;
        st.visit = ev.visit ?? st.visit;
        break;
      case 'return_sponsor':
        st.returnDatetime = ev.event_datetime ?? ev.optime;
        break;
    }
  }

  // ② 批号级账本：收 − 发 − 退 = 在库（计算值）
  //   - 无编号（bulk）药物：按事件数量直接求和
  //   - 有编号（kit）药物：末次状态法（对齐金标准 _batch_core_1218.py）——
  //     收 = 有收货事件的 kit 数；发 = 末次事件为 dispense；退 = 末次事件为 return_sponsor；
  //     末次为 return_site / replace / receipt / randomization → 在库
  const ledgerMap = new Map<string, BatchLedgerRow>();
  const rowOf = (drug: string | null, batch: string | null): BatchLedgerRow => {
    const key = `${drug ?? ''}|${batch ?? ''}`;
    let row = ledgerMap.get(key);
    if (!row) {
      row = { drug_name: drug, batch_no: batch, recv_qty: 0, dispense_qty: 0, return_qty: 0, stock_calc: 0 };
      ledgerMap.set(key, row);
    }
    return row;
  };
  const q = (ev: KitEvent) => (ev.qty == null ? 1 : ev.qty); // 无 qty 按盒计
  for (const ev of events) {
    if (ev.kit_number) continue; // kit 走末次状态法
    const row = rowOf(ev.drug_name, ev.batch_no);
    if (ev.event_type === 'receipt') row.recv_qty += q(ev);
    else if (ev.event_type === 'dispense') row.dispense_qty += q(ev);
    else if (ev.event_type === 'return_sponsor') row.return_qty += q(ev);
  }
  for (const st of kits.values()) {
    if (!st.sequence.includes('receipt')) continue; // 无收货记录的 kit 不归集进账本（与金标准一致，由 R3/R5 类规则另行暴露）
    const row = rowOf(st.drug_name, st.batch_no);
    row.recv_qty += 1;
    if (st.lastEvent === 'dispense') row.dispense_qty += 1;
    else if (st.lastEvent === 'return_sponsor') row.return_qty += 1;
  }
  const ledger = [...ledgerMap.values()].map((r) => ({
    ...r,
    stock_calc: r.recv_qty - r.dispense_qty - r.return_qty,
  }));

  // 物化 batch_ledger（本 run 全量替换）
  materializeLedger(db, runId, cutoff, ledger);

  return { cutoff, kits, ledger, runId };
}

function insertRun(db: Database.Database, cutoff: string | null): number {
  const info = db
    .prepare(
      `INSERT INTO extraction_runs (kind, system, status, summary, started_at)
       VALUES ('reconcile', NULL, 'running', ?, datetime('now','localtime'))`
    )
    .run(cutoff ? `截止 ${cutoff}` : '截至最新');
  return Number(info.lastInsertRowid);
}

function materializeLedger(
  db: Database.Database,
  runId: number,
  cutoff: string | null,
  ledger: BatchLedgerRow[]
): void {
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM calc.batch_ledger WHERE run_id = ?').run(runId);
    const ins = db.prepare(
      `INSERT INTO calc.batch_ledger (run_id, cutoff_date, drug_name, batch_no, recv_qty, dispense_qty, return_qty, stock_calc, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const r of ledger) {
      ins.run(runId, cutoff, r.drug_name, r.batch_no, r.recv_qty, r.dispense_qty, r.return_qty, r.stock_calc, nowStamp());
    }
  });
  tx();
}

/** 事件时间解析为可比较的数字（统一归一到 14 位 YYYYMMDDHHMMSS，日期串补零） */
export function dtNum(s: string | null | undefined): number {
  if (!s) return 0;
  const digits = String(s).replace(/[-: ]/g, '').slice(0, 14);
  return Number(digits.padEnd(14, '0'));
}
