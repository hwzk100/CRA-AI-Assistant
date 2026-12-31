/**
 * CanonicalRecord —— L3 中间产物（02-技术设计文档 §5.2）。
 * 业务表（库存/发放记录）由它投影生成；其余字段全量进 extras（禁止字段白名单）。
 */
export interface CanonicalRecord {
  system: 'irtone' | 'trialos';
  subject?: string | null;
  visit?: string | null;
  kit_no?: string | null;
  drug?: string | null;
  batch?: string | null;
  date?: string | null;
  qty?: number | null;
  ops?: string | null; // 原始动作（如 Kits dispensing），留计算层判状态
  extras: Record<string, unknown>;
}
