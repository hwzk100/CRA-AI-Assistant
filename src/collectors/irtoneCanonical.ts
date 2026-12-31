/**
 * IRTONE 规范化层：抓取快照 JSON → drug_events 事件流。
 * 规则逐条来自 _batch_core_1218.py 金标准（ALL_OK 回归 scripts/regressionAllOk.ts 消费同一份代码，
 * 改动此处必须跑回归）。采集器与回归共用，防止两处逻辑漂移。
 *
 * 实测坑点（必须保留）：
 *  1. 收货页面三种行布局（散装行 / kit 组头行 / kit 子行），已在 parseReceiveForm 按布局归一为
 *     {drug,batch,expiry,qty?,kit?}；kit 组头行（无 kit 无 qty）跳过。旧快照 JSON（Python 时代混合语义）用 legacyItem() 转换
 *  2. 同单 kit 重复行 / bulk 重复行按 (drug,qty,batch,expiry) 去重
 *  3. 回收单：option value="1" selected = 留置（不退回申办方）
 *  4. kit 类别判定：batch=='CA112P202507010'→F1、kit号 B 前缀→贝伐、否则 AK112（本试验约定）
 *  5. 发药 ops 映射（双语，实测 2026-12-20：新会话返回中文界面）：
 *     Kits dispensing/访视发药、Re-dispensation/补发→dispense；Returned/退回→return_site；Replace/替换→replace；其余跳过
 */

/** 收货单明细行（parseReceiveForm 已按布局归一；回归脚本用 legacyItem() 转换旧快照 JSON） */
export interface IrtoneShipItem {
  drug: string;
  batch?: string | null;
  expiry?: string | null;
  /** 散装数量；kit 组头行无此字段 */
  qty?: string | null;
  /** 药物编号；散装行无此字段 */
  kit?: string | null;
}

export interface IrtoneShip {
  pk?: string;
  insNo?: string;
  /** 收货日期 YYYY-MM-DD */
  receiveDate: string;
  items: IrtoneShipItem[];
}

export interface IrtoneReturnOrder {
  pk: string;
  /** 回收单接收日期 YYYY-MM-DD */
  date: string;
  /** 退回申办方的 kit（已扣除留置） */
  returnedKits: string[];
  /** bulk 退回明细 */
  bulk: { drug: string; qty: number; batch: string }[];
}

export interface IrtoneDispenseRow {
  subject?: string | null;
  visit?: string | null;
  drug: string;
  batch?: string | null;
  qty?: string | null;
  optime?: string | null;
  ops?: string | null;
}

export interface EventInsert {
  kit_number: string | null;
  event_type: string;
  event_datetime: string | null;
  optime: string | null;
  drug_name: string | null;
  batch_no: string | null;
  qty: number | null;
  subject_screen_no: string | null;
  visit: string | null;
  /** 有效期（仅 receipt 事件有） */
  expiry_date?: string | null;
}

const CAT_AK = 'AK112注射液（依沃西单抗注射液）';
const CAT_BEV = '贝伐珠单抗注射液';
const CAT_F1 = '依沃西单抗注射液（F1）';
const CATMAP: Record<string, string> = {
  贝伐珠单抗注射液: CAT_BEV,
  'AK112注射液（依沃西单抗注射液）': CAT_AK,
  '依沃西单抗注射液 (F1)': CAT_F1,
};

const KITQTY = /^[A-Z]{1,2}\d/; // 旧快照：qty 字段实为批号 → kit 组头/子行
const KKNUM = /^[A-Z]\d{4,8}$/; // kit 号
const TS = /\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/;

/**
 * 旧快照 JSON（Python scan_receipts.py 产物）明细行 → 归一结构。
 * 旧格式按 cells[0..3] 固定命名 {drug,qty,batch,expire}，对散装行正确、对 kit 行错位：
 *   散装行   qty=数量, batch=批号, expire=过期日
 *   kit 行   qty=批号,   batch=过期日, expire=kit号（组头行 expire=数量）
 */
export function legacyItem(it: { drug: string; qty?: string | null; batch?: string | null; expire?: string | null }): IrtoneShipItem {
  const qty = String(it.qty ?? '');
  if (!KITQTY.test(qty)) {
    return { drug: it.drug, qty, batch: it.batch, expiry: it.expire };
  }
  const batch = qty;
  const expiry = String(it.batch ?? '');
  const third = String(it.expire ?? '');
  return KKNUM.test(third) ? { drug: it.drug, batch, expiry, kit: third } : { drug: it.drug, batch, expiry };
}

/** kit 行 → 药物类别（发药日志 drug 字段是 kit 号本身） */
export function kitCategory(kit: string, batch: string | null | undefined): string {
  if (batch === 'CA112P202507010') return CAT_F1;
  return kit.startsWith('B') ? CAT_BEV : CAT_AK;
}

function tsOf(optime: string | null | undefined): string | null {
  const m = (optime ?? '').match(TS);
  return m ? m[0] : null;
}

/** 三类快照 → 事件流（与 _batch_core_1218.py §1~§3 逐条对齐） */
export function irtoneToEvents(
  ships: IrtoneShip[],
  returnOrders: IrtoneReturnOrder[],
  dispenseRows: IrtoneDispenseRow[]
): EventInsert[] {
  const events: EventInsert[] = [];

  // ---- 1. 收货（行布局已在 parse 层归一；kit 子行 → kit 事件，散装行 → 数量事件，组头行跳过；同单去重） ----
  for (const sh of ships) {
    const seenK = new Set<string>();
    const seenB = new Set<string>();
    for (const it of sh.items ?? []) {
      const drug = String(it.drug ?? '');
      const batch = String(it.batch ?? '');
      const expiry = it.expiry ? String(it.expiry) : null;
      const kit = String(it.kit ?? '');
      if (kit) {
        if (!KKNUM.test(kit)) continue;
        if (seenK.has(kit)) continue; // 同单重复行
        seenK.add(kit);
        events.push({
          kit_number: kit, event_type: 'receipt', event_datetime: sh.receiveDate, optime: sh.receiveDate,
          drug_name: CATMAP[drug] ?? drug, batch_no: batch, qty: null, subject_screen_no: null, visit: null,
          expiry_date: expiry,
        });
      } else if (it.qty != null && it.qty !== '') {
        const qty = String(it.qty);
        const key = `${drug}|${qty}|${batch}|${expiry ?? ''}`;
        if (seenB.has(key)) continue;
        seenB.add(key);
        const n = parseInt(qty, 10);
        events.push({
          kit_number: null, event_type: 'receipt', event_datetime: sh.receiveDate, optime: sh.receiveDate,
          drug_name: drug, batch_no: batch, qty: Number.isFinite(n) ? n : 0, subject_screen_no: null, visit: null,
          expiry_date: expiry,
        });
      }
      // 其余 = kit 组头行（汇总），跳过
    }
  }

  // ---- 2. 退回申办方（returnedKits 已在解析层扣除留置） ----
  for (const ro of returnOrders) {
    for (const kit of ro.returnedKits) {
      events.push({
        kit_number: kit, event_type: 'return_sponsor', event_datetime: ro.date, optime: ro.date,
        drug_name: null, batch_no: null, qty: null, subject_screen_no: null, visit: null,
      });
    }
    for (const b of ro.bulk) {
      events.push({
        kit_number: null, event_type: 'return_sponsor', event_datetime: ro.date, optime: ro.date,
        drug_name: b.drug, batch_no: b.batch, qty: b.qty, subject_screen_no: null, visit: null,
      });
    }
  }

  // ---- 3. 发药日志（kit 行末次状态法原料；bulk 行按数量） ----
  for (const r of dispenseRows) {
    const drug = String(r.drug ?? '');
    const ops = String(r.ops ?? '');
    const optime = String(r.optime ?? '');
    const dt = tsOf(optime);
    if (KKNUM.test(drug)) {
      let type: string | null = null;
      // 平台界面可能返回中文或英文（取决于会话语言），两组 ops 必须都识别
      if (ops.startsWith('Kits dispensing') || ops.startsWith('Re-dispensation') || ops.startsWith('访视发药') || ops.startsWith('补发')) type = 'dispense';
      else if (ops.startsWith('Returned') || ops.startsWith('退回')) type = 'return_site';
      else if (ops.startsWith('Replace') || ops.startsWith('替换')) type = 'replace';
      if (!type) continue; // 其余 ops 不参与账本
      events.push({
        kit_number: drug, event_type: type, event_datetime: dt, optime,
        drug_name: kitCategory(drug, r.batch), batch_no: String(r.batch ?? ''), qty: null,
        subject_screen_no: r.subject ?? null, visit: r.visit ?? null,
      });
    } else {
      const n = parseInt(String(r.qty ?? '0'), 10);
      events.push({
        kit_number: null, event_type: 'dispense', event_datetime: dt, optime,
        drug_name: drug, batch_no: String(r.batch ?? ''), qty: Number.isFinite(n) ? n : 0,
        subject_screen_no: r.subject ?? null, visit: r.visit ?? null,
      });
    }
  }

  return events;
}
