/**
 * 离线回填 drug_events.expiry_date（不登录外部系统）。
 * 原料：data/projects/{code}/snapshots/{run}/ships_list.json + recv_{pk}.html（收货单原始快照）。
 * 用法：npx tsx scripts/backfillExpiry.ts <项目编号> [快照runId，默认取最新]
 * 只 UPDATE receipt 行的有效期，不改任何其他事件；回填后重建 drug_inventory 投影。
 */
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as path from 'path';
import { openProjectDb } from '../src/db/project';
import { parseReceiveForm } from '../src/collectors/irtoneParse';
import { irtoneToEvents, IrtoneShip } from '../src/collectors/irtoneCanonical';
import { projectInventory } from '../src/collectors/irtoneInventory';
import { projectDir } from '../src/util/paths';

const code = String(process.argv[2] ?? '').trim();
if (!code) { console.error('用法: npx tsx scripts/backfillExpiry.ts <项目编号> [快照runId]'); process.exit(1); }

const snapRoot = path.join(projectDir(code), 'snapshots');
let run = process.argv[3];
if (!run) {
  const dirs = fs.readdirSync(snapRoot).filter((d) => fs.existsSync(path.join(snapRoot, d, 'ships_list.json')));
  run = dirs.sort((a, b) => Number(a) - Number(b)).pop();
}
if (!run) { console.error(`未找到含 ships_list.json 的快照目录：${snapRoot}`); process.exit(1); }
const snapDir = path.join(snapRoot, run);
console.log(`快照目录 snapshots/${run}`);

const shipsList: { pk: string; insNo: string; receiveDate: string; status: string }[] =
  JSON.parse(fs.readFileSync(path.join(snapDir, 'ships_list.json'), 'utf-8'));
const receipts = shipsList.filter((s) => s.status === 'Received' || s.status === '已接收');

const ships: IrtoneShip[] = [];
let missing = 0;
for (const s of receipts) {
  const p = path.join(snapDir, `recv_${s.pk}.html`);
  if (!fs.existsSync(p)) { missing++; continue; }
  const form = parseReceiveForm(fs.readFileSync(p, 'utf-8'));
  ships.push({ pk: s.pk, insNo: s.insNo, receiveDate: String(s.receiveDate).slice(0, 10), items: form.items });
}
console.log(`收货单 ${receipts.length} 张，快照缺失 ${missing} 张`);

const events = irtoneToEvents(ships, [], []).filter((e) => e.event_type === 'receipt' && e.expiry_date);
console.log(`解析出带有效期的收货事件 ${events.length} 条`);

const db: Database.Database = openProjectDb(code);
const updKit = db.prepare(`UPDATE drug_events SET expiry_date = ? WHERE kit_number = ? AND event_type = 'receipt' AND expiry_date IS NULL`);
const updBulk = db.prepare(`UPDATE drug_events SET expiry_date = ?
  WHERE kit_number IS NULL AND event_type = 'receipt' AND drug_name = ? AND batch_no = ? AND optime = ? AND expiry_date IS NULL`);
let kitRows = 0, bulkRows = 0;
const tx = db.transaction(() => {
  for (const e of events) {
    if (e.kit_number) kitRows += updKit.run(e.expiry_date, e.kit_number).changes;
    else bulkRows += updBulk.run(e.expiry_date, e.drug_name, e.batch_no, e.optime).changes;
  }
});
tx();
console.log(`回填 kit 行 ${kitRows}，散装行 ${bulkRows}`);

const total = db.prepare("SELECT COUNT(*) c FROM drug_events WHERE event_type='receipt'").get() as any;
const filled = db.prepare("SELECT COUNT(*) c FROM drug_events WHERE event_type='receipt' AND expiry_date IS NOT NULL").get() as any;
console.log(`收货事件有效期覆盖 ${filled.c}/${total.c}`);

const lastRun = (db.prepare('SELECT MAX(id) m FROM extraction_runs').get() as any).m ?? 0;
console.log(`重建 drug_inventory 投影：${projectInventory(db, lastRun)} 行`);
const inv = db.prepare('SELECT COUNT(*) c FROM calc.drug_inventory WHERE expiry_datetime IS NOT NULL').get() as any;
console.log(`inventory 带有效期 ${inv.c} 行`);
db.close();
