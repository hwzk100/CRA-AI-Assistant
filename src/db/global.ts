import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as path from 'path';
import { GLOBAL_DB_PATH, projectDir } from '../util/paths';
import { GLOBAL_SCHEMA } from './schema';

/** 全局库：项目登记 + AI 配置（极轻量） */
export function openGlobalDb(): Database.Database {
  fs.mkdirSync(path.dirname(GLOBAL_DB_PATH), { recursive: true });
  const db = new Database(GLOBAL_DB_PATH);
  db.pragma('journal_mode = WAL');
  db.exec(GLOBAL_SCHEMA);
  return db;
}

export function registerProject(db: Database.Database, code: string, displayName?: string): void {
  fs.mkdirSync(projectDir(code), { recursive: true });
  db.prepare(
    `INSERT INTO projects (code, display_name, created_at) VALUES (?, ?, datetime('now','localtime'))
     ON CONFLICT(code) DO NOTHING`
  ).run(code, displayName ?? null);
}
