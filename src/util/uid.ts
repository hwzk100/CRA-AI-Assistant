/**
 * UUIDv7 生成器（RFC 9562）：48 位毫秒时间戳 + 版本 + 随机。
 * 作用：给需要跨库汇总的行一个全局唯一、按时间有序的标识（等同雪花 ID 的效果），
 * 存 TEXT（36 字符），规避雪花 64 位整数在 JS（2^53）和 Excel（15 位）里的精度问题。
 * 同一毫秒内单调递增（counter 借用随机位），保证单进程内严格有序。
 */
import { randomBytes } from 'crypto';

let lastMs = 0;
let lastSeq = 0; // 12 位，同毫秒递增

export function uidV7(): string {
  let ms = Date.now();
  if (ms <= lastMs) {
    // 同毫秒（或借用未来毫秒后真实时钟尚未追上）：沿用 lastMs，序号递增，保证严格单调
    ms = lastMs;
    lastSeq = (lastSeq + 1) & 0xfff;
    if (lastSeq === 0) {
      // 同毫秒 4096 个用尽：借下一毫秒
      ms = lastMs + 1;
    }
  } else {
    lastSeq = randomBytes(2).readUInt16BE(0) & 0xfff;
  }
  lastMs = ms;

  const b = Buffer.alloc(16);
  b.writeUIntBE(ms, 0, 6);
  b[6] = 0x70 | (lastSeq >> 8); // version 7 + rand_a 高 4 位 = 序号
  b[7] = lastSeq & 0xff;        // rand_a 低 8 位 = 序号（同毫秒单调递增）
  b[8] = 0x80 | (randomBytes(1)[0] & 0x3f); // variant 10
  randomBytes(6).copy(b, 9);

  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
