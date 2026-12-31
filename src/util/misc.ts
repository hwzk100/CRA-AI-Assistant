import * as crypto from 'crypto';
import * as fs from 'fs';

export function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (c) => hash.update(c));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

/** 统一日期时间格式 yyyy-MM-dd HH:mm；输入解析失败原样返回 */
export function fmtDateTime(v: unknown): string | null {
  if (v == null || v === '') return null;
  const s = String(v).trim();
  const d = new Date(s.replace(/(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}).*/, (m, d1, t) => `${d1}T${t}:00`));
  if (isNaN(d.getTime())) return s || null;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function fmtDate(v: unknown): string | null {
  const dt = fmtDateTime(v);
  return dt ? dt.slice(0, 10) : null;
}

export function nowStamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
