import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as path from 'path';
import { projectDbPath, calcDbPath, legacyProjectDbPath, projectDir } from '../util/paths';
import { PROJECT_MIGRATIONS, CALC_MIGRATIONS, CALC_TABLES } from './schema';
import { uidV7 } from '../util/uid';

/**
 * 打开（必要时创建+迁移）项目库 —— 一项目两库（2026-12-28 拆库）：
 *   main = {code}_src.db  提取库（真源）：采集/识别的规范数据，只追加
 *   calc = {code}_calc.db 派生库：库存投影 / 批号账本 / 差异项，可删掉重算
 * 返回一个连接（calc 已 ATTACH），SQL 里派生表写 calc.<table>；db.close() 一起关。
 * 跨两库的写入不在同一事务里（SQLite 跨文件事务不保证原子），流程设计上每步只写一边。
 */
export function openProjectDb(projectCode: string): Database.Database {
  const dir = projectDir(projectCode);
  fs.mkdirSync(dir, { recursive: true });

  // 一次性：拆库前的单文件 {code}.db → {code}_src.db（先把 WAL 合并进主文件再改名，避免丢数据）
  const legacy = legacyProjectDbPath(projectCode);
  const srcPath = projectDbPath(projectCode);
  if (fs.existsSync(legacy) && !fs.existsSync(srcPath)) {
    const old = new Database(legacy);
    old.pragma('wal_checkpoint(TRUNCATE)');
    old.close();
    fs.renameSync(legacy, srcPath);
    for (const suffix of ['-wal', '-shm']) {
      if (fs.existsSync(legacy + suffix)) fs.unlinkSync(legacy + suffix);
    }
    console.log(`[db] ${projectCode}: 已改名 ${path.basename(legacy)} → ${path.basename(srcPath)}（拆库）`);
  }

  const db = new Database(srcPath);
  db.pragma('journal_mode = WAL');
  // 供 uid 触发器/回填调用（必须在 migrate 之前；函数注册在连接上，main 与 calc 都能用）
  db.function('gen_uid', uidV7);

  // 派生库先用自己的连接迁移，再 ATTACH：
  // SQLite 在 ATTACH + 事务里，不带前缀的 CREATE TABLE 会落到 main，而 CREATE INDEX 又不允许 ON calc.x，
  // 所以派生库的 DDL 保持不带前缀、在"它自己就是 main"的连接上跑，最干净。
  const calcPath = calcDbPath(projectCode);
  const calcFresh = migrateCalc(calcPath);
  db.prepare('ATTACH DATABASE ? AS calc').run(calcPath);

  if (calcFresh) migrateLegacyDerived(db); // 老库：派生数据从 src 搬到 calc（必须在 src v8 删表之前）
  migrate(db, PROJECT_MIGRATIONS);
  return db;
}

/** 迁移派生库（独立连接）。返回它是否是"从未建过表"的全新库（user_version 0） */
function migrateCalc(calcPath: string): boolean {
  const cdb = new Database(calcPath);
  try {
    cdb.pragma('journal_mode = WAL');
    cdb.function('gen_uid', uidV7);
    const fresh = ((cdb.pragma('user_version', { simple: true }) as number) ?? 0) === 0;
    migrate(cdb, CALC_MIGRATIONS);
    return fresh;
  } finally {
    cdb.close();
  }
}

function migrate(db: Database.Database, migrations: { version: number; sql: string }[]): void {
  const current = (db.pragma('user_version', { simple: true }) as number) ?? 0;
  for (const m of migrations) {
    if (m.version > current) {
      const tx = db.transaction(() => {
        db.exec(m.sql);
        db.pragma(`user_version = ${m.version}`);
      });
      tx();
    }
  }
}

/** 拆库搬迁：src 里若还有派生表（老库 / 新库 v1 刚建的空表），整表复制到 calc，行数校验一致 */
function migrateLegacyDerived(db: Database.Database): void {
  for (const t of CALC_TABLES) {
    const exists = (db.prepare(`SELECT name FROM main.sqlite_master WHERE type='table' AND name=?`).get(t) as any);
    if (!exists) continue; // 全新项目还没跑过 v1，没有可搬的
    const srcCount = (db.prepare(`SELECT COUNT(*) AS n FROM main.${t}`).get() as any).n;
    const tx = db.transaction(() => {
      db.exec(`INSERT INTO calc.${t} SELECT * FROM main.${t}`);
    });
    tx();
    const dstCount = (db.prepare(`SELECT COUNT(*) AS n FROM calc.${t}`).get() as any).n;
    if (srcCount !== dstCount) {
      throw new Error(`拆库搬迁失败：${t} main=${srcCount} 行，calc=${dstCount} 行（已中止，src 未改动）`);
    }
    if (srcCount > 0) console.log(`[db] 搬迁 ${t}: ${srcCount} 行 → calc`);
  }
}

/** 记一次运行（留痕），返回 run_id */
export function startRun(
  db: Database.Database,
  kind: string,
  system: string | null
): number {
  const info = db
    .prepare(
      `INSERT INTO extraction_runs (kind, system, status, started_at)
       VALUES (?, ?, 'running', datetime('now','localtime'))`
    )
    .run(kind, system);
  return Number(info.lastInsertRowid);
}

export function finishRun(
  db: Database.Database,
  runId: number,
  status: string,
  extra: { verdict?: string; summary?: string; error?: string; snapshotDir?: string } = {}
): void {
  db.prepare(
    `UPDATE extraction_runs
     SET status = ?, verdict = COALESCE(?, verdict), summary = COALESCE(?, summary),
         error = COALESCE(?, error), snapshot_dir = COALESCE(?, snapshot_dir),
         finished_at = datetime('now','localtime')
     WHERE id = ?`
  ).run(status, extra.verdict ?? null, extra.summary ?? null, extra.error ?? null, extra.snapshotDir ?? null, runId);
}

export function updateCoverage(
  db: Database.Database,
  source: string,
  coverageDate: string,
  runId: number
): void {
  db.prepare(
    `INSERT INTO data_coverage (source, coverage_date, run_id, updated_at)
     VALUES (?, ?, ?, datetime('now','localtime'))
     ON CONFLICT(source) DO UPDATE SET
       coverage_date = excluded.coverage_date,
       run_id = excluded.run_id,
       updated_at = excluded.updated_at`
  ).run(source, coverageDate, runId);
}
