import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as path from 'path';
import { Job, setProgress, log } from '../jobs/jobManager';
import { IrtoneAuthDriver, IrtoneSession } from '../drivers/irtone';
import { CaptchaRequiredError } from '../drivers/base';
import { AppError } from '../util/appError';
import { projectDir } from '../util/paths';
import { nowStamp, fmtDate } from '../util/misc';
import { SYSTEM_SOURCE_RANK } from '../recognize/docTypes';
import {
  parseShipsList, parseSiteOptions, parseReceiveForm, parseReturnBulkRows,
  parseSubjects, parseSubjectInfo,
} from './irtoneParse';
import {
  irtoneToEvents, IrtoneShip, IrtoneReturnOrder, IrtoneDispenseRow, EventInsert,
} from './irtoneCanonical';

export interface ExtractionContext {
  job: Job;
  onCaptcha: (dataUrl: string) => Promise<string>;
}

export interface ExtractionResult {
  summary: string;
}

/** 验证码重试上限（防死循环；正常 1 次即够） */
const MAX_CAPTCHA_ROUNDS = 3;

/**
 * IRTONE 采集器 —— 移植自 login_and_fetch.py / scan_receipts.py / scan_subjects.py /
 * scan_all_dispense_rows.py / _fetch_1218.py / _fetch_returns_1218.py。
 * 流程：登录(验证码可挂起) → 健康自检 → 运单/回收单/受试者/发药 四类抓取（快照先落盘）
 *      → irtoneCanonical 规范化（与金标准回归共用）→ drug_events 幂等写入 → drug_inventory 投影。
 */
export async function runIrtoneExtraction(
  db: Database.Database,
  projectCode: string,
  cred: { account: string; password: string },
  ctx: ExtractionContext,
  runId: number
): Promise<ExtractionResult> {
  const driver = new IrtoneAuthDriver();

  // ---- 1. 登录（验证码挂起重试）----
  let session: IrtoneSession;
  let captchaCode = '';
  for (let round = 0; ; round++) {
    if (round >= MAX_CAPTCHA_ROUNDS) throw new AppError('CAPTCHA_EXCEEDED', '验证码连续失败次数过多，已停止');
    try {
      session = await driver.login(cred.account, cred.password, captchaCode);
      break;
    } catch (e: any) {
      if (e instanceof CaptchaRequiredError) {
        log(ctx.job, '平台要求验证码，等待输入…');
        captchaCode = await ctx.onCaptcha(e.dataUrl);
        continue;
      }
      throw e; // 密码错/其他错误：红线直接终止
    }
  }
  session = await driver.openStudy(session, projectCode);
  log(ctx.job, `研究平台会话已建立：${session.tokens.studyHost}`);

  // ---- 2. 健康自检：运单列表页（行数>0 + 站点选项存在）----
  const histHtml = await driver.getPage(session, '/shipping/site/history?pageNo=1&pageSize=300');
  const shipsAll = parseShipsList(histHtml);
  const sites = parseSiteOptions(histHtml);
  if (shipsAll.length === 0) {
    throw new AppError('PLATFORM_CHANGED', '健康自检失败：运单列表 0 行（解析失效或会话无效），已中止不写库');
  }
  if (sites.length === 0) {
    throw new AppError('PLATFORM_CHANGED', '健康自检失败：页面未发现站点下拉选项（platform 结构可能变化）');
  }
  // 页面中同一中心的 option 会重复出现（多个下拉/多处引用），按 siteId 去重后再判
  const uniq = [...new Map(sites.map((s) => [s.siteId, s])).values()];
  if (uniq.length > 1) {
    throw new AppError(
      'IRT_MULTI_SITE',
      `账号可见 ${uniq.length} 个中心（${uniq.map((s) => s.label).join('、')}），本工具按单中心设计`
    );
  }
  const siteId = uniq[0].siteId;
  log(ctx.job, `健康自检通过：运单 ${shipsAll.length} 单，中心 ${uniq[0].label}（siteId=${siteId}）`);

  // 快照目录（原始数据先落盘，防中途失败丢数据）
  const snapDir = path.join(projectDir(projectCode), 'snapshots', String(runId));
  fs.mkdirSync(snapDir, { recursive: true });
  fs.writeFileSync(path.join(snapDir, 'ships_list.json'), JSON.stringify(shipsAll, null, 1), 'utf-8');

  const receipts = shipsAll.filter((s) => s.status === 'Received' || s.status === '已接收');
  // 回收单=insNo 前缀 RED；只处理"已回收"状态单。
  // 取消单必须跳过（实测：1347 取消后重开为 1348/1349，内容完全重复；2227 取消后 39 个退回 kit 与 2240 完全重复——
  // 取消=退回未实际发生，重复计入会导致 bulk 双计破坏守恒；留置 kit 本就不算退回，无信息损失）
  const returnLk = shipsAll.filter((s) => /^RED/.test(s.insNo) && (s.status === 'Returned' || s.status === '已回收'));
  const returnVoid = shipsAll.filter((s) => /^RED/.test(s.insNo) && !(s.status === 'Returned' || s.status === '已回收'));
  log(ctx.job, `收货单(已接收) ${receipts.length} 张；回收单(已回收) ${returnLk.length} 张；取消/其他 RED 单 ${returnVoid.length} 张（${returnVoid.map((s) => s.insNo).join('、') || '无'}）已跳过`);

  // ---- 3. 收货单明细 ----
  const ships: IrtoneShip[] = [];
  let f1 = 0;
  for (const s of receipts) {
    f1++;
    setProgress(ctx.job, f1, receipts.length + returnLk.length, `收货单明细 ${s.insNo}`);
    const html = await driver.getPage(session, `/shipping/receiveForm?id=${s.pk}`);
    const form = parseReceiveForm(html);
    fs.writeFileSync(path.join(snapDir, `recv_${s.pk}.html`), html, 'utf-8');
    ships.push({ pk: s.pk, insNo: s.insNo, receiveDate: s.receiveDate, items: form.items });
    await sleep(400); // 与 scan_receipts.py 的 0.4s 限速一致
  }

  // ---- 4. 回收单明细（kitNos 扣留置；无 Received 标记或无内容的单跳过并记日志） ----
  const returnOrders: IrtoneReturnOrder[] = [];
  let f2 = 0;
  for (const s of returnLk) {
    f2++;
    setProgress(ctx.job, receipts.length + f2, receipts.length + returnLk.length, `回收单 ${s.insNo}`);
    const html = await driver.getPage(session, `/shipping/receiveForm?id=${s.pk}`);
    fs.writeFileSync(path.join(snapDir, `return_${s.pk}.html`), html, 'utf-8');
    const form = parseReceiveForm(html);
    const bulk = parseReturnBulkRows(html);
    const returned = form.kitNos.filter((k) => !form.retainedKits.includes(k));
    if (returned.length === 0 && bulk.length === 0) {
      log(ctx.job, `回收单 ${s.insNo} 无退回内容，跳过`);
      continue;
    }
    returnOrders.push({ pk: s.pk, date: s.receiveDate || fmtDate(new Date()) || nowStamp().slice(0, 10), returnedKits: returned, bulk });
    await sleep(400);
  }

  // ---- 5. 受试者列表 + 逐个发药日志 ----
  setProgress(ctx.job, 0, 1, '受试者列表');
  const subjHtml = await driver.postForm(session, '/subject', { pageNo: '1', pageSize: '200', siteId });
  fs.writeFileSync(path.join(snapDir, 'subjects.html'), subjHtml, 'utf-8');
  const subjects = parseSubjects(subjHtml);
  if (subjects.length === 0) {
    throw new AppError('PLATFORM_CHANGED', '受试者列表 0 行（siteId 无效或会话失效），已中止不写库');
  }
  log(ctx.job, `受试者 ${subjects.length} 名，逐个拉取发药日志…`);

  const dispenseRows: IrtoneDispenseRow[] = [];
  const fails: string[] = [];
  const dispenseSnap: IrtoneDispenseRow[] = [];
  for (let i = 0; i < subjects.length; i++) {
    const s = subjects[i];
    setProgress(ctx.job, i + 1, subjects.length, `发药日志 ${s.screenNo}`);
    const html = await driver.getPage(session, `/subject/info?id=${s.id}`);
    fs.writeFileSync(path.join(snapDir, `subj_${s.screenNo}.html`), html, 'utf-8');
    const rows = parseSubjectInfo(html, s.screenNo);
    dispenseRows.push(...rows);
    dispenseSnap.push(...rows);
    if (rows.length === 0) fails.push(s.screenNo);
    await sleep(350); // 与 scan_all_dispense_rows.py 的 0.35s 限速一致
  }
  fs.writeFileSync(path.join(snapDir, 'dispense_rows.json'), JSON.stringify(dispenseSnap, null, 1), 'utf-8');
  log(ctx.job, `发药日志 ${dispenseRows.length} 行（${subjects.length} 受试者，其中 ${fails.length} 名无发药记录）`);

  // ---- 6. 当前库存报表快照（盲态；R1 报表对比原料） ----
  let invHtml = '';
  try {
    invHtml = await driver.getPage(session, `/report/site/drug?siteIds=${siteId}`);
    fs.writeFileSync(path.join(snapDir, 'inv_report.html'), invHtml, 'utf-8');
  } catch (e: any) {
    log(ctx.job, `库存报表快照失败（不影响事件流）：${e?.message ?? e}`);
  }

  // ---- 7. 规范化 → 事件流（与回归共用同一份代码）----
  const events: EventInsert[] = irtoneToEvents(ships, returnOrders, dispenseRows);

  // ---- 8. 落库：bulk 事件全删全插（无自然键，靠删除保幂等）；kit 事件 OR IGNORE 幂等 ----
  const nKit = upsertEvents(db, runId, events);
  const nInv = projectInventory(db, runId);

  return {
    summary:
      `IRT 提取完成：收货单 ${ships.length} 张（明细行 ${ships.reduce((a, s) => a + s.items.length, 0)}）、` +
      `回收单 ${returnOrders.length} 张、受试者 ${subjects.length} 名、发药日志 ${dispenseRows.length} 行；` +
      `事件流新增/保留 ${nKit} 条，库存表 ${nInv} 行。快照已存 snapshots/${runId}/`,
  };
}

/** 事件流写入（幂等只追加）+ 库存表投影（末次状态法） —— 供采集器与回归脚本调用 */
export function upsertEvents(
  db: Database.Database,
  runId: number,
  events: EventInsert[]
): number {
  const ins = db.prepare(
    `INSERT INTO drug_events (kit_number, event_type, event_datetime, optime, drug_name, batch_no, qty, subject_screen_no, visit, source_run_id, expiry_date, source_rank)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(kit_number, event_type, optime) DO NOTHING`
  );
  const irtRank = SYSTEM_SOURCE_RANK.irt_inventory; // 源数据等级：IRT 系统内执行的原始记录
  const updExpiry = db.prepare(
    `UPDATE drug_events SET expiry_date = ? WHERE kit_number = ? AND event_type = 'receipt' AND expiry_date IS NULL`
  );
  const delBulk = db.prepare('DELETE FROM drug_events WHERE kit_number IS NULL');
  const tx = db.transaction(() => {
    // bulk 行（kit_number=NULL）无自然键：删除重建保证重复提取幂等（kit 行保留只追加语义）
    delBulk.run();
    for (const e of events) {
      ins.run(e.kit_number, e.event_type, e.event_datetime, e.optime, e.drug_name, e.batch_no, e.qty, e.subject_screen_no, e.visit, runId, e.expiry_date ?? null, irtRank);
      // kit 行只追加（DO NOTHING）：老数据若缺有效期，用本次解析结果补上
      if (e.event_type === 'receipt' && e.kit_number && e.expiry_date) updExpiry.run(e.expiry_date, e.kit_number);
    }
  });
  tx();
  const row = db.prepare('SELECT COUNT(*) c FROM drug_events').get() as any;
  return row.c;
}

/**
 * 库存表投影：每编号一行；无编号（散装）按 药物|批号 聚合一行，notes 记收货数。
 * 散装无单位标识，发放/退回无法归到具体盒，故不在本表标状态——收发退以 batch_ledger 为准。
 */
export function projectInventory(db: Database.Database, runId: number): number {
  const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
  const events = db.prepare('SELECT * FROM drug_events ORDER BY optime').all() as any[];
  const byKit = new Map<string, any[]>();
  const bulkMap = new Map<string, { drug: string; batch: string; qty: number; receipt: string | null; expiry: string | null }>();
  for (const e of events) {
    if (e.kit_number) {
      const list = byKit.get(e.kit_number) ?? [];
      list.push(e);
      byKit.set(e.kit_number, list);
    } else if (e.event_type === 'receipt') {
      const key = `${e.drug_name ?? ''}|${e.batch_no ?? ''}`;
      const row = bulkMap.get(key) ?? { drug: e.drug_name, batch: e.batch_no, qty: 0, receipt: null, expiry: null };
      row.qty += e.qty ?? 1;
      row.receipt = e.event_datetime ?? e.optime; // 已按 optime 排序，取末次收货日
      row.expiry = e.expiry_date ?? row.expiry;
      bulkMap.set(key, row);
    }
  }
  const unnumbered = [...bulkMap.values()];
  // 事件流全量重放：先清投影再重建（业务表=事件流投影，事件流是真源）→ 普通 INSERT 即可
  // （注意：ux_inv_kit 是部分索引 WHERE kit_number IS NOT NULL，SQLite ON CONFLICT 不支持部分索引，故不可用 upsert）
  const insKit = db.prepare(
    `INSERT INTO calc.drug_inventory (kit_number, drug_name, batch_no, receipt_datetime, expiry_datetime,
        randomization_datetime, dispense_datetime, return_sponsor_datetime, source_run_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  let count = 0;
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM calc.drug_inventory').run(); // 投影在派生库，每次全删重建
    for (const [kit, list] of byKit) {
      const first = list[0];
      const pick = (type: string) => {
        const evs = list.filter((e) => e.event_type === type);
        return evs.length ? evs[evs.length - 1].event_datetime ?? evs[evs.length - 1].optime : null; // 末次
      };
      const recvEvs = list.filter((e) => e.event_type === 'receipt');
      const expiry = recvEvs.length ? recvEvs[recvEvs.length - 1].expiry_date ?? null : null;
      insKit.run(
        kit, first.drug_name, first.batch_no, pick('receipt'), expiry,
        pick('randomization'), pick('dispense'), pick('return_sponsor'),
        runId, now, now
      );
      count++;
    }
    // 无编号药物：药物|批号 一行，收货数记在 notes（状态见 batch_ledger）
    const insUn = db.prepare(
      `INSERT INTO calc.drug_inventory (kit_number, drug_name, batch_no, receipt_datetime, expiry_datetime, source_run_id, created_at, updated_at, notes)
       VALUES (NULL, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const e of unnumbered) {
      insUn.run(e.drug, e.batch, e.receipt, e.expiry, runId, now, now, `散装 ${e.qty} 盒（收发退见账本）`);
      count++;
    }
  });
  tx();
  return count;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
