/**
 * 化验项目码表归一回填：对已有 lab_results 行按 config/lab_test_codes.json 重算 test_code_std。
 * 用法：npx tsx scripts/normalizeLabCodes.ts <项目编号> [更多项目编号...]
 *       npx tsx scripts/normalizeLabCodes.ts --all      → data/projects 下全部项目
 * 何时跑：改了码表（加别名/标准码）之后；新识别的行入库时已自动归一，不用跑。不登录任何系统。
 */
import * as fs from 'fs';
import * as path from 'path';
import { openProjectDb } from '../src/db/project';
import { normalizeLabItem, allLabCodes } from '../src/recognize/labCodes';
import { projectDir, DATA_DIR } from '../src/util/paths';

const args = process.argv.slice(2);
const codes = args[0] === '--all'
  ? fs.readdirSync(path.join(DATA_DIR, 'projects'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
  : args;
if (codes.length === 0) {
  console.log('用法：npx tsx scripts/normalizeLabCodes.ts <项目编号> [...] | --all');
  process.exit(1);
}
console.log(`码表 ${allLabCodes().length} 项`);
let totalUpdated = 0;
for (const code of codes) {
  if (!fs.existsSync(projectDir(code))) { console.log(`${code}: 项目不存在，跳过`); continue; }
  const db = openProjectDb(code);
  const rows = db.prepare('SELECT id, test_code, test_item, test_code_std FROM lab_results').all() as any[];
  const upd = db.prepare('UPDATE lab_results SET test_code_std = ? WHERE id = ?');
  let updated = 0;
  const unmapped = new Set<string>();
  const tx = db.transaction(() => {
    for (const r of rows) {
      const m = normalizeLabItem(r.test_code, r.test_item);
      const next = m?.code ?? null;
      if (!m) unmapped.add(`${r.test_item ?? ''}${r.test_code ? `(${r.test_code})` : ''}`);
      if (next !== r.test_code_std) { upd.run(next, r.id); updated++; }
    }
  });
  tx();
  db.close();
  totalUpdated += updated;
  console.log(`${code}: lab_results ${rows.length} 行，更新 ${updated} 行，未映射 ${unmapped.size} 种${unmapped.size ? '：' + [...unmapped].join(' / ') : ''}`);
}
console.log(`完成，共更新 ${totalUpdated} 行`);
