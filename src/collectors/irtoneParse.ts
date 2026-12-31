/**
 * IRTONE HTML 解析层 —— 移植自 scan_receipts.py / scan_subjects.py / scan_all_dispense_rows.py /
 * _fetch_returns_1218.py / _fetch_1218.py（解析规则逐条对齐，勿随意改动）。
 * 输入：研究平台 HTML 页面；输出：结构化 JSON（与参考脚本落盘的快照同构）。
 */

export interface ShipRow {
  pk: string;
  insNo: string;
  from: string;
  receiveDate: string;
  status: string;
}

export interface SiteOption {
  siteId: string;
  label: string;
}

/** 收货单明细行（已按行布局归一）。页面有三种行布局：
 *   ① 散装行   药物 | 数量 | 批号 | 过期日
 *   ② kit 组头 药物 | 批号 | 过期日 | 数量 | 单位 | 状态   （汇总行，无 kit 无 qty，规范化时跳过）
 *   ③ kit 子行 药物 | 批号 | 过期日 | 药物编号 | 状态
 */
export interface ReceiveItem {
  drug: string;
  batch: string;
  expiry: string;
  /** 散装收货数量（仅布局①） */
  qty?: string;
  /** 药物编号（仅布局③） */
  kit?: string;
}

export interface ReceiveForm {
  items: ReceiveItem[];
  /** 表单内全部 kit 号（drugNos hidden；回收单用） */
  kitNos: string[];
  /** 留置行（option value="1" selected）中的 kit —— 不退回申办方 */
  retainedKits: string[];
  /** 页面含 Received 标记（有效回收单） */
  receivedMark: boolean;
}

export interface SubjectRow {
  id: string;
  screenNo: string;
}

export interface DispenseRow {
  subject: string | null;
  visit: string | null;
  drug: string;
  batch: string | null;
  qty: string | null;
  vdate: string | null;
  optime: string | null;
  ops: string | null;
}

const TD = /<td[^>]*>([\s\S]*?)<\/td>/g;
const TR = /<tr[^>]*>([\s\S]*?)<\/tr>/g;
/** 药物编号格式（与 irtoneCanonical KKNUM 一致） */
const KIT_NO = /^[A-Z]\d{4,8}$/;

/** 去标签 + 压空白（与 Python 版 re.sub(r"\s+"," ",re.sub(r"<[^>]+>","",c)).strip() 等价） */
function stripCell(html: string): string {
  return html.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}

function cellsOf(rowHtml: string): string[] {
  const out: string[] = [];
  TD.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TD.exec(rowHtml)) !== null) out.push(stripCell(m[1]));
  return out;
}

function rowsOf(html: string): string[] {
  const out: string[] = [];
  TR.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TR.exec(html)) !== null) out.push(m[1]);
  return out;
}

/** 运单列表页：/shipping/site/history（收货单 INS + 回收单 RED 同页） */
export function parseShipsList(html: string): ShipRow[] {
  const ships: ShipRow[] = [];
  const re = /<tr data-pk="(\d+)">([\s\S]*?)<\/tr>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const cells = cellsOf(m[2]);
    if (cells.length >= 7 && cells[0]) {
      ships.push({ pk: m[1], insNo: cells[0], from: cells[3], receiveDate: cells[5].slice(0, 10), status: cells[6] });
    }
  }
  return ships;
}

/** 站点下拉：运单历史页 <option value="463">1002-中山大学附属第六医院（状态/仓库选项无 "数字-" 前缀，天然排除） */
export function parseSiteOptions(html: string): SiteOption[] {
  const out: SiteOption[] = [];
  const re = /<option value="(\d+)">([^<]*)<\/option>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    if (/^\d{3,}-/.test(m[2].trim())) out.push({ siteId: m[1], label: m[2].trim() });
  }
  return out;
}

/**
 * 收货/回收单明细页：/shipping/receiveForm?id={pk}
 * 收货单取 items（药物名行）；回收单取 kitNos + retainedKits。
 */
export function parseReceiveForm(html: string): ReceiveForm {
  const items: ReceiveItem[] = [];
  for (const row of rowsOf(html)) {
    const cells = cellsOf(row);
    if (
      cells.length < 4 ||
      !cells[0] ||
      !(cells[0].includes('注射液') || cells[0].includes('注射用')) ||
      !(/^[A-Z]/.test(cells[2]) || /^\d/.test(cells[2]))
    ) {
      continue;
    }
    if (/^\d/.test(cells[1])) {
      // 布局①：散装行 药物|数量|批号|过期日
      items.push({ drug: cells[0], qty: cells[1], batch: cells[2], expiry: cells[3] });
    } else if (KIT_NO.test(cells[3])) {
      // 布局③：kit 子行 药物|批号|过期日|药物编号
      items.push({ drug: cells[0], batch: cells[1], expiry: cells[2], kit: cells[3] });
    } else {
      // 布局②：kit 组头行（汇总，保留批号/过期日供参考，无 qty 无 kit）
      items.push({ drug: cells[0], batch: cells[1], expiry: cells[2] });
    }
  }
  const kitNos = new Set<string>();
  const reKit = /name="shippingDrug\[\d+\]\.drugNos"\s+value="([A-Z]\d{4,8})"/g;
  let m: RegExpExecArray | null;
  while ((m = reKit.exec(html)) !== null) kitNos.add(m[1]);
  // 留置行：tr 内含 kit 号 且 option value="1" selected
  const retainedKits: string[] = [];
  for (const row of rowsOf(html)) {
    const km = row.match(/[AB]\d{6}/);
    if (!km) continue;
    const sel = row.match(/<option[^>]*value="1"[^>]*selected="true"/) ?? row.match(/<option[^>]*selected="true"[^>]*value="1"/);
    if (sel) retainedKits.push(km[0]);
  }
  return { items, kitNos: [...kitNos], retainedKits, receivedMark: /Received|已接收/.test(html) };
}

/** 回收单 bulk 明细行：tableRows 中 [药名, 数量, 批号,...]（数量为纯数字且不以字母+数字开头） */
export function parseReturnBulkRows(html: string): { drug: string; qty: number; batch: string }[] {
  const out: { drug: string; qty: number; batch: string }[] = [];
  for (const row of rowsOf(html)) {
    const cells = cellsOf(row).filter((c) => c);
    if (
      cells.length >= 4 &&
      /(注射|氟尿|AK112|依沃西|贝伐)/.test(cells[0]) &&
      /^\d+$/.test(cells[1]) &&
      !/^[A-Z]\d/.test(cells[1])
    ) {
      out.push({ drug: cells[0], qty: parseInt(cells[1], 10), batch: cells[2] });
    }
  }
  return out;
}

/** 受试者列表页：POST /subject（history('id') 提内部 id；cells[0]=筛选号） */
export function parseSubjects(html: string): SubjectRow[] {
  const subj: SubjectRow[] = [];
  for (const row of rowsOf(html)) {
    const m = row.match(/history\('(\d+)'\)/);
    if (!m) continue;
    const cells = cellsOf(row);
    if (cells.length >= 6 && cells[0]) subj.push({ id: m[1], screenNo: cells[0] });
  }
  return subj;
}

/** 受试者详情页：/subject/info?id= —— 必须从 id="visitInfo" 解析到页面末尾（勿加固定窗口） */
export function parseSubjectInfo(html: string, screenNo: string): DispenseRow[] {
  const out: DispenseRow[] = [];
  const i = html.indexOf('id="visitInfo"');
  if (i < 0) return out;
  const seg = html.slice(i);
  const kitRe = /^[A-Z]\d{4,8}$/;
  for (const row of rowsOf(seg)) {
    const cells = cellsOf(row);
    if (cells.length < 7 || !cells[1]) continue;
    const [visit, drug, batch, qty, vdate, ops, optime] = cells.slice(0, 7);
    if (kitRe.test(drug) || drug.includes('注射')) {
      out.push({ subject: screenNo, visit, drug, batch, qty, vdate, optime, ops });
    }
  }
  return out;
}
