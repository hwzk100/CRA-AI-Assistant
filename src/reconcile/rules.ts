import Database from 'better-sqlite3';
import { ComputeResult, dtNum } from './compute';
import { nowStamp } from '../util/misc';

/**
 * 规则引擎 R1~R12（02-技术设计文档 §8.2）。
 * 规则产出统一 DiffItem 落 diffs 表；严重级/容差在 rulesConfig（JSON 配置化）。
 * 执行顺序：R1/R12 守恒门槛 → 不过红灯终止；通过后跑 R2~R11。
 */

export interface DiffItem {
  rule_id: string;
  severity: 'red' | 'orange' | 'yellow';
  object_type: 'kit' | 'batch' | 'subject';
  kit_number?: string | null;
  batch_no?: string | null;
  drug_name?: string | null;
  subject_screen_no?: string | null;
  visit?: string | null;
  title: string;
  detail: Record<string, unknown>;
}

export interface RulesConfig {
  r7_tolerance_days: number; // 0=同天；可调 1
  severities: Record<string, 'red' | 'orange' | 'yellow'>;
}

export const DEFAULT_RULES: RulesConfig = {
  r7_tolerance_days: 0,
  severities: {
    R1: 'red', R2: 'orange', R3: 'yellow', R4: 'yellow', R5: 'red',
    R6: 'orange', R7: 'orange', R8: 'yellow', R9: 'red', R10: 'red',
    R11: 'red', R12: 'red',
  },
};

export interface ReconcileOutcome {
  redLight: boolean;
  redLightReason?: string;
  diffs: DiffItem[];
  summary: Record<string, number>;
}

export function runAllRules(db: Database.Database, comp: ComputeResult, cfg: RulesConfig = DEFAULT_RULES): ReconcileOutcome {
  const diffs: DiffItem[] = [];

  // ---- R1/R12 守恒门槛（消费 batch_ledger） ----
  for (const row of comp.ledger) {
    const label = `${row.drug_name ?? '?'} 批号 ${row.batch_no ?? '?'}`;
    if (row.recv_qty - row.dispense_qty - row.return_qty !== row.stock_calc) {
      // 恒等式由构造保证不触发，防御性保留
      diffs.push(mk('R1', 'batch', cfg, {
        batch_no: row.batch_no, drug_name: row.drug_name,
        title: `${label} 账本恒等式异常`,
        detail: { ...row },
      }));
    }
    if (row.stock_calc < 0 || row.dispense_qty > row.recv_qty || row.return_qty > row.recv_qty) {
      diffs.push(mk('R12', 'batch', cfg, {
        batch_no: row.batch_no, drug_name: row.drug_name,
        title: `批号 ${row.batch_no ?? '?'} 收−发−退不守恒：收 ${row.recv_qty}、发 ${row.dispense_qty}、退 ${row.return_qty}、在库计算 ${row.stock_calc}`,
        detail: { ...row },
      }));
    }
  }
  const hardFails = diffs.filter((d) => d.rule_id === 'R1' || d.rule_id === 'R12');
  if (hardFails.length > 0) {
    return {
      redLight: true,
      redLightReason: `收发守恒校验未通过（${hardFails.length} 条），数据不可信，拒绝出报告。请检查提取数据或重新提取。`,
      diffs,
      summary: countBy(diffs),
    };
  }

  // ---- R2 收了未发（kit：接收有值 ∧ 无发放 ∧ 非替换终态；photo_date ≥ IRT 截点由快照机制保证） ----
  const dispensedKits = new Set(
    (db.prepare("SELECT DISTINCT kit_number FROM drug_events WHERE event_type='dispense' AND kit_number IS NOT NULL").all() as any[]).map((r) => r.kit_number)
  );
  for (const [kit, st] of comp.kits) {
    if (st.receiptDatetime && !dispensedKits.has(kit) && !st.returnDatetime && st.lastEvent !== 'replace') {
      diffs.push(mk('R2', 'kit', cfg, {
        kit_number: kit, batch_no: st.batch_no, drug_name: st.drug_name,
        title: `药物编号 ${kit} 收了未发（接收 ${st.receiptDatetime}，无发放记录）`,
        detail: { receipt: st.receiptDatetime },
      }));
    }
  }

  // ---- R3 空盒编号 IRT 查无；R4 空盒未读到 ----
  const invKits = new Set(
    (db.prepare('SELECT kit_number FROM calc.drug_inventory WHERE kit_number IS NOT NULL').all() as any[]).map((r) => r.kit_number)
  );
  const boxes = db.prepare('SELECT id, page_id, box_no, kit_number, batch FROM scan_boxes').all() as any[];
  for (const b of boxes) {
    if (b.kit_number && !invKits.has(b.kit_number)) {
      diffs.push(mk('R3', 'kit', cfg, {
        kit_number: b.kit_number, batch_no: b.batch,
        title: `空盒识别药物编号 ${b.kit_number} 在 IRT 库存中查无（OCR 存疑，请人工复核）`,
        detail: { box_id: b.id, page_id: b.page_id, box_no: b.box_no },
      }));
    }
  }
  // 只看判为空药盒的页（页级类型优先，回落文档级）：医嘱/化验单等其他类型识别失败不应报"页内空盒未读到"
  const badPages = db
    .prepare(
      `SELECT p.id, p.document_id, p.page_no, p.recog_status FROM scan_pages p
       JOIN scan_documents d ON d.id = p.document_id
       WHERE COALESCE(p.doc_type, d.doc_type) = 'empty_box' AND p.recog_status != 'ok'`
    )
    .all() as any[];
  for (const p of badPages) {
    diffs.push(mk('R4', 'kit', cfg, {
      title: `扫描件第 ${p.page_no} 页识别${p.recog_status === 'unreadable' ? '失败（模糊，请重拍）' : '未完成'}，页内空盒未读到`,
      detail: { page_id: p.id, document_id: p.document_id, page_no: p.page_no, status: p.recog_status },
    }));
  }

  // ---- R5 EDC有IRT无 / R6 IRT有EDC无 / R7 日期不符 ----
  const dispRecs = db
    .prepare('SELECT subject_screen_no, visit, drug_name, batch_no, kit_number, injection_start_datetime, has_empty_box FROM drug_dispense_records')
    .all() as any[];
  const irtDispense = db
    .prepare("SELECT kit_number, drug_name, batch_no, event_datetime, subject_screen_no, visit FROM drug_events WHERE event_type='dispense' AND kit_number IS NOT NULL")
    .all() as any[];
  const irtByKit = new Map(irtDispense.map((r) => [r.kit_number, r]));

  for (const r of dispRecs) {
    const irt = r.kit_number ? irtByKit.get(r.kit_number) : undefined;
    if (!irt) {
      diffs.push(mk('R5', 'kit', cfg, {
        kit_number: r.kit_number ?? null, batch_no: r.batch_no, drug_name: r.drug_name,
        subject_screen_no: r.subject_screen_no, visit: r.visit,
        title: r.kit_number
          ? `药物编号 ${r.kit_number} 在 EDC 有、IRT 无（${r.subject_screen_no} ${r.visit ?? ''}）`
          : `受试者 ${r.subject_screen_no} ${r.visit ?? ''} 的 EDC 用药记录在 IRT 无对应发放`,
        detail: { edc: r },
      }));
    } else {
      // R7 日期对比（注射开始 vs IRT 发放）
      const edcD = dtNum(r.injection_start_datetime);
      const irtD = dtNum(irt.event_datetime);
      const dayDiff = Math.abs(Math.floor(edcD / 10000) - Math.floor(irtD / 10000));
      if (edcD && irtD && dayDiff > cfg.r7_tolerance_days) {
        diffs.push(mk('R7', 'kit', cfg, {
          kit_number: r.kit_number, batch_no: r.batch_no, drug_name: r.drug_name,
          subject_screen_no: r.subject_screen_no, visit: r.visit,
          title: `药物编号 ${r.kit_number} 日期不符：EDC 注射 ${r.injection_start_datetime} vs IRT 发放 ${irt.event_datetime}（差 ${dayDiff} 天）`,
          detail: { edc: r.injection_start_datetime, irt: irt.event_datetime, dayDiff },
        }));
      }
    }
    // R8 发放记录无空盒
    if (!r.has_empty_box) {
      diffs.push(mk('R8', 'kit', cfg, {
        kit_number: r.kit_number ?? null, batch_no: r.batch_no, drug_name: r.drug_name,
        subject_screen_no: r.subject_screen_no, visit: r.visit,
        title: `受试者 ${r.subject_screen_no} ${r.visit ?? ''} 用药记录无空盒扫描件`,
        detail: { edc: r },
      }));
    }
  }
  // R6：IRT 有 EDC 无（按受试者-访视近似匹配）
  const edcKeys = new Set(dispRecs.map((r) => `${r.subject_screen_no}|${r.visit ?? ''}`));
  for (const irt of irtDispense) {
    if (irt.subject_screen_no && !edcKeys.has(`${irt.subject_screen_no}|${irt.visit ?? ''}`)) {
      diffs.push(mk('R6', 'kit', cfg, {
        kit_number: irt.kit_number, batch_no: irt.batch_no, drug_name: irt.drug_name,
        subject_screen_no: irt.subject_screen_no, visit: irt.visit,
        title: `药物编号 ${irt.kit_number} IRT 有发放、EDC 无记录（${irt.subject_screen_no} ${irt.visit ?? ''}）`,
        detail: { irt },
      }));
    }
  }

  // ---- R9 有效期异常 / R10 时序 / R11 非法迁移 ----
  const invRows = db.prepare('SELECT kit_number, batch_no, drug_name, receipt_datetime, expiry_datetime, dispense_datetime FROM calc.drug_inventory').all() as any[];
  for (const row of invRows) {
    if (row.kit_number && row.expiry_datetime && row.dispense_datetime && dtNum(row.dispense_datetime) > dtNum(row.expiry_datetime)) {
      diffs.push(mk('R9', 'kit', cfg, {
        kit_number: row.kit_number, batch_no: row.batch_no, drug_name: row.drug_name,
        title: `药物编号 ${row.kit_number} 发放日期 ${row.dispense_datetime} 晚于有效日期 ${row.expiry_datetime}`,
        detail: { ...row },
      }));
    }
  }
  // 状态机（2026-12-20 用 AK112-312 全量实测 27312 事件推导，观测到的迁移 100% 合法）：
  // receipt→dispense 11237 / receipt→return_sponsor 26 / receipt→replace 22（替换 kit，在库不可用）
  // dispense→return_site 59（发放后退回站点）/ return_site→return_sponsor 40 / return_site→dispense 19（补发）
  const LEGAL_NEXT: Record<string, string[]> = {
    receipt: ['randomization', 'dispense', 'return_sponsor', 'replace'],
    randomization: ['dispense', 'return_sponsor', 'replace'],
    dispense: ['return_sponsor', 'return_site'],
    return_site: ['return_sponsor', 'dispense'],
    replace: [],
    return_sponsor: [],
  };
  for (const [kit, st] of comp.kits) {
    // R10 时序：发放/退回/随机 早于接收
    const recvN = dtNum(st.receiptDatetime);
    if (recvN) {
      if (st.dispenseDatetime && dtNum(st.dispenseDatetime) < recvN) {
        diffs.push(mk('R10', 'kit', cfg, {
          kit_number: kit, batch_no: st.batch_no, drug_name: st.drug_name,
          title: `药物编号 ${kit} 时序错误：发放 ${st.dispenseDatetime} 早于接收 ${st.receiptDatetime}`,
          detail: { receipt: st.receiptDatetime, dispense: st.dispenseDatetime },
        }));
      }
      if (st.returnDatetime && dtNum(st.returnDatetime) < recvN) {
        diffs.push(mk('R10', 'kit', cfg, {
          kit_number: kit, batch_no: st.batch_no, drug_name: st.drug_name,
          title: `药物编号 ${kit} 时序错误：退回 ${st.returnDatetime} 早于接收 ${st.receiptDatetime}`,
          detail: { receipt: st.receiptDatetime, return: st.returnDatetime },
        }));
      }
    }
    // R11 状态机非法迁移
    const seq = st.sequence;
    const counts = new Map<string, number>();
    for (let i = 0; i < seq.length; i++) {
      const cur = seq[i];
      const prev = i > 0 ? seq[i - 1] : null;
      if (cur === 'receipt') counts.set('receipt', (counts.get('receipt') ?? 0) + 1);
      if (cur === 'receipt' && prev !== null) {
        diffs.push(mk('R11', 'kit', cfg, {
          kit_number: kit, batch_no: st.batch_no, drug_name: st.drug_name,
          title: `药物编号 ${kit} 非法迁移：发放/随机后再次出现收货事件（序列 ${seq.join('→')}）`,
          detail: { sequence: seq },
        }));
      }
      if (prev && !LEGAL_NEXT[prev]?.includes(cur)) {
        diffs.push(mk('R11', 'kit', cfg, {
          kit_number: kit, batch_no: st.batch_no, drug_name: st.drug_name,
          title: `药物编号 ${kit} 非法迁移：${prev} → ${cur}（合法链 收货→随机→发放→退回；序列 ${seq.join('→')}）`,
          detail: { sequence: seq },
        }));
      }
    }
  }

  return { redLight: false, diffs, summary: countBy(diffs) };
}

function mk(
  ruleId: string,
  objectType: 'kit' | 'batch',
  cfg: RulesConfig,
  f: {
    kit_number?: string | null; batch_no?: string | null; drug_name?: string | null;
    subject_screen_no?: string | null; visit?: string | null; title: string; detail: Record<string, unknown>;
  }
): DiffItem {
  return {
    rule_id: ruleId,
    severity: cfg.severities[ruleId] ?? 'yellow',
    object_type: objectType,
    kit_number: f.kit_number ?? null,
    batch_no: f.batch_no ?? null,
    drug_name: f.drug_name ?? null,
    subject_screen_no: f.subject_screen_no ?? null,
    visit: f.visit ?? null,
    title: f.title,
    detail: f.detail,
  };
}

function countBy(diffs: DiffItem[]): Record<string, number> {
  const s: Record<string, number> = {};
  for (const d of diffs) s[d.rule_id] = (s[d.rule_id] ?? 0) + 1;
  return s;
}
