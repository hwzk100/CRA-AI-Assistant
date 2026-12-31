/**
 * P6 里程碑回归：金标准 _batch_core_1218.py（ALL_OK）复现验证。
 *
 * 原料（D:/CRA AI/tools/irt/）：
 *   receipts_312_1002.json + new_receipts_20261218.json   收货 73 单（已抓取快照）
 *   _return_{808,1348,1349,1734,2240,2227}.html           回收单明细页（原始 HTML）
 *   all_dispense_rows_20261218.json                       发药日志 15277 行
 *   _batch_stock_20261218.json                             金标准批号账本
 *
 * 验证内容：irtoneParse + irtoneCanonical（采集器实际使用的解析/规范化代码）
 *   → upsertEvents → compute(全量) 批号账本对比 golden(recv/alloc/ret_sponsor/now)
 *   → compute(截止 2026-12-11) 对比 golden d1211。
 * 用法：npx tsx scripts/regressionAllOk.ts
 */
import * as fs from 'fs';
import * as path from 'path';
import Database from 'better-sqlite3';
import { openProjectDb } from '../src/db/project';
import { compute, BatchLedgerRow } from '../src/reconcile/compute';
import { parseReceiveForm, parseReturnBulkRows } from '../src/collectors/irtoneParse';
import {
  irtoneToEvents, legacyItem, IrtoneShip, IrtoneReturnOrder, IrtoneDispenseRow,
} from '../src/collectors/irtoneCanonical';
import { upsertEvents } from '../src/collectors/irtoneInventory';

const BASE = 'D:/CRA AI/tools/irt';
const CODE = 'GOLD312';
const CUT = '2026-12-11 23:59:59'; // 与金标准 CUT 一致

const readJson = (p: string): any => JSON.parse(fs.readFileSync(path.join(BASE, p), 'utf-8'));
const readHtml = (p: string): string => fs.readFileSync(path.join(BASE, p), 'utf-8');

// ---------- 1. 收货单（Python 时代快照 JSON → legacyItem 归一 → IrtoneShip[]） ----------
const ships: IrtoneShip[] = [];
const legacyShip = (pk: string, s: any): IrtoneShip =>
  ({ pk, insNo: s.insNo, receiveDate: String(s.receiveDate).slice(0, 10), items: (s.items as any[]).map(legacyItem) });
for (const s of readJson('receipts_312_1002.json')) ships.push(legacyShip(String(s.shipId), s));
for (const s of readJson('new_receipts_20261218.json')) ships.push(legacyShip(String(s.pk), s));

// ---------- 2. 回收单（原始 HTML → 采集器同款 parse 层；日期取运单列表快照） ----------
const shipsList: { pk: string; insNo: string; receiveDate: string; status: string }[] = readJson('ships_list_20261218.json');
const dateOf = new Map(shipsList.map((s) => [s.pk, s.receiveDate]));
const returnOrders: IrtoneReturnOrder[] = [];
for (const pk of ['808', '1348', '1349', '1734', '2240', '2227']) {
  const html = readHtml(`_return_${pk}.html`);
  const form = parseReceiveForm(html);
  const bulk = parseReturnBulkRows(html);
  const returned = form.kitNos.filter((k) => !form.retainedKits.includes(k));
  const date = dateOf.get(pk) || '2026-12-18'; // 2227 列表无日期：金标准按 12-18 后处理
  returnOrders.push({ pk, date, returnedKits: returned, bulk });
  console.log(`回收单 ${pk}: kit ${returned.length}（留置 ${form.retainedKits.length}）bulk行 ${bulk.length}`);
}

// ---------- 3. 发药日志（快照 JSON） ----------
const dispenseRows: IrtoneDispenseRow[] = readJson('all_dispense_rows_20261218.json');

// ---------- 4. 规范化 → 事件流 → 落库（采集器同款 upsert） ----------
const events = irtoneToEvents(ships, returnOrders, dispenseRows);
console.log(`规范化产出事件 ${events.length} 条`);

const db: Database.Database = openProjectDb(CODE);
for (const t of ['drug_events', 'calc.drug_inventory', 'drug_dispense_records', 'calc.diffs', 'calc.batch_ledger', 'extraction_runs', 'data_coverage']) {
  db.prepare(`DELETE FROM ${t}`).run();
}
const runId = 9001;
const nEvents = upsertEvents(db, runId, events);
console.log(`事件流落库 ${nEvents} 条`);
const exp = db.prepare("SELECT COUNT(*) c FROM drug_events WHERE event_type='receipt' AND expiry_date IS NOT NULL").get() as any;
const expAll = db.prepare("SELECT COUNT(*) c FROM drug_events WHERE event_type='receipt'").get() as any;
console.log(`收货事件带有效期 ${exp.c}/${expAll.c}`);
for (const r of db.prepare("SELECT kit_number, batch_no, expiry_date FROM drug_events WHERE event_type='receipt' AND expiry_date IS NOT NULL LIMIT 2").all()) console.log('  样例', r);

// ---------- 5. 对比金标准 ----------
interface GoldRow { cat: string; batch: string; recv: number; now: number; d1211: number; alloc: number; ret_sponsor: number }
const gold: GoldRow[] = readJson('_batch_stock_20261218.json').result;
const goldMap = new Map(gold.map((g) => [`${g.cat}|${g.batch}`, g]));

function compare(label: string, ledger: BatchLedgerRow[], pick: (g: GoldRow) => { recv?: number; out?: number; ret?: number; stock: number }): number {
  let mism = 0;
  const calcMap = new Map(ledger.map((r) => [`${r.drug_name ?? ''}|${r.batch_no ?? ''}`, r]));
  for (const [key, g] of goldMap) {
    const c = calcMap.get(key);
    const want = pick(g);
    if (!c) {
      if (want.stock === 0) continue; // 截止回算时该批尚未发生任何事件（在库 0 等价）
      mism++;
      console.log(`  ✗ ${key}：计算层缺失`);
      continue;
    }
    const ok =
      (want.recv === undefined || c.recv_qty === want.recv) &&
      (want.out === undefined || c.dispense_qty === want.out) &&
      (want.ret === undefined || c.return_qty === want.ret) &&
      c.stock_calc === want.stock;
    if (!ok) {
      mism++;
      console.log(
        `  ✗ ${key}：计算(收${c.recv_qty} 发${c.dispense_qty} 退${c.return_qty} 在${c.stock_calc}) ` +
        `vs 金标准(收${want.recv ?? '—'} 发${want.out ?? '—'} 退${want.ret ?? '—'} 在${want.stock})`
      );
    }
  }
  for (const key of calcMap.keys()) {
    if (!goldMap.has(key)) {
      mism++;
      console.log(`  ✗ ${key}：金标准无此批号`);
    }
  }
  console.log(`${label}：${gold.length} 个批号，不符 ${mism} 个`);
  return mism;
}

console.log('== 全量回算（对比 12-18 金标准 now）==');
const compNow = compute(db, null);
let bad = compare('now', compNow.ledger, (g) => ({ recv: g.recv, out: g.alloc, ret: g.ret_sponsor, stock: g.now }));

console.log('== 截止回算（对比金标准 d1211）==');
const compCut = compute(db, CUT);
bad += compare('d1211', compCut.ledger, (g) => ({ stock: g.d1211 }));

// 类别级汇总（对照 _batch_stock_summary.txt 的 ✓ 行）
const byCat = new Map<string, { recv: number; out: number; ret: number; stock: number }>();
for (const r of compNow.ledger) {
  const c = byCat.get(r.drug_name ?? '') ?? { recv: 0, out: 0, ret: 0, stock: 0 };
  c.recv += r.recv_qty; c.out += r.dispense_qty; c.ret += r.return_qty; c.stock += r.stock_calc;
  byCat.set(r.drug_name ?? '', c);
}
console.log('== 类别级汇总（应与报表一致）==');
for (const [cat, v] of byCat) {
  console.log(`  ${cat}: 在库${v.stock} 配发${v.out} 退回${v.ret} 收货${v.recv}`);
}

db.close();
console.log(bad === 0 ? 'ALL_OK：parse+canonical+compute 与金标准完全一致' : `FAILED：${bad} 处不符`);
process.exit(bad === 0 ? 0 : 1);
