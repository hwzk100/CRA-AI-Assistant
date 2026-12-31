import * as path from 'path';

/** 数据根目录：库中所有相对路径以此为基准 */
export const DATA_DIR = path.join(process.cwd(), 'data');

export const GLOBAL_DB_PATH = path.join(DATA_DIR, 'app.db');

export function projectDir(projectCode: string): string {
  return path.join(DATA_DIR, 'projects', safeCode(projectCode));
}

/** 提取库（真源）：采集/识别得到的规范数据，只追加、带 source_rank（待加）。旧单文件 {code}.db 打开时自动改名为此 */
export function projectDbPath(projectCode: string): string {
  return path.join(projectDir(projectCode), `${safeCode(projectCode)}_src.db`);
}

/** 派生库（计算结果）：库存投影 / 批号账本 / 差异项，随时可删掉重算 */
export function calcDbPath(projectCode: string): string {
  return path.join(projectDir(projectCode), `${safeCode(projectCode)}_calc.db`);
}

/** 拆库前的单文件路径（仅 project.ts 做一次性改名用） */
export function legacyProjectDbPath(projectCode: string): string {
  return path.join(projectDir(projectCode), `${safeCode(projectCode)}.db`);
}

/** 项目编号只允许字母数字-_，防止路径穿越 */
export function safeCode(code: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(code)) {
    throw new Error(`项目编号含非法字符: ${code}`);
  }
  return code;
}

/** 相对路径转绝对（data/ 为根） */
export function abs(relPath: string): string {
  return path.join(DATA_DIR, relPath);
}

/** 绝对路径转相对（data/ 为根），库中一律存这个 */
export function rel(absPath: string): string {
  return path.relative(DATA_DIR, absPath).replace(/\\/g, '/');
}
