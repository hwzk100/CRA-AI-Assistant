import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { DATA_DIR } from './paths';

/**
 * 本机静态加密（密钥文件版 AES-256-GCM）。
 * 设计文档首选 Windows DPAPI，但为避免 node-gyp 原生编译依赖，
 * 采用 keyfile 方案：密钥文件仅本机存在，data/ 已被 .gitignore 排除。
 * 足以满足"本地单机、API Key/记住密码不落明文"的需求。
 */

const KEYFILE = path.join(DATA_DIR, '.keyfile');

function loadKey(): Buffer {
  if (!fs.existsSync(KEYFILE)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const key = crypto.randomBytes(32);
    fs.writeFileSync(KEYFILE, key, { mode: 0o600 });
    return key;
  }
  return Buffer.from(fs.readFileSync(KEYFILE));
}

export function encrypt(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', loadKey(), iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64');
}

export function decrypt(blob: string): string {
  const raw = Buffer.from(blob, 'base64');
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const enc = raw.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', loadKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
}
