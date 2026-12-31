import Database from 'better-sqlite3';

/**
 * 空药盒识别的解析与落库（02-技术设计文档 §7）。
 * prompt 已外置到 prompts/empty_box.md，由 docRecognizer.ts 统一加载与分发；
 * 本文件只负责 `{"boxes":[...]}` 契约的 JSON 解析（parseBoxes）与 scan_boxes 落库（persistBoxes）。
 * 识别规则：手写计数/追溯码不是药物编号；易混数字由 prompt 要求模型两遍读取。
 */

export interface RecognizedBox {
  box_no: number;
  kit_number: string | null;
  batch: string | null;
  confidence: string; // 直读 / 多遍交集 / 存疑 / 未读到
}

/** 解析 AI 输出文本中的 `{"boxes":[...]}`；不是该结构返回 null（调用方标 AI_BAD_OUTPUT） */
export function parseBoxes(text: string): RecognizedBox[] | null {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const parsed = JSON.parse(m[0]);
    if (!Array.isArray(parsed.boxes)) return null;
    return parsed.boxes.map((b: any, i: number) => ({
      box_no: Number(b.box_no ?? i + 1),
      kit_number: b.kit_number && String(b.kit_number).trim() ? String(b.kit_number).trim() : null,
      batch: b.batch && String(b.batch).trim() ? String(b.batch).trim() : null,
      confidence: b.confidence ?? (b.kit_number ? '直读' : '未读到'),
    }));
  } catch {
    return null;
  }
}

/** 单页盒子落库：先 DELETE 再 INSERT 保证重跑幂等；status='P' 待 irtBackfill 定终态 */
export function persistBoxes(db: Database.Database, pageId: number, boxes: RecognizedBox[]): void {
  db.prepare('DELETE FROM scan_boxes WHERE page_id = ?').run(pageId);
  const ins = db.prepare(
    `INSERT INTO scan_boxes (page_id, box_no, kit_number, batch, confidence, status, notes)
     VALUES (?, ?, ?, ?, ?, 'P', NULL)`
  );
  for (const b of boxes) {
    ins.run(pageId, b.box_no, b.kit_number, b.batch, b.confidence);
  }
}
