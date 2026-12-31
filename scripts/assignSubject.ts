/**
 * 人工指定文档的受试者归属：更新文档级 subject_screen_no（source='manual'）并回填该文档下
 * 所有记录行为空的 subject_screen_no（页面识别出的已有值不覆盖）。
 * 用法：npx tsx scripts/assignSubject.ts <项目编号> <document_id> <筛选号> [<document_id> <筛选号> ...]
 * 查待归属文档：预览区「待归属文档」视图，或 SELECT id, filename FROM scan_documents WHERE subject_screen_no IS NULL;
 */
import { openProjectDb } from '../src/db/project';
import { assignDocumentSubject, unassignedDocuments } from '../src/recognize/subjectLink';

const args = process.argv.slice(2);
if (args.length < 3 || args.length % 2 === 0) {
  console.log('用法：npx tsx scripts/assignSubject.ts <项目编号> <document_id> <筛选号> [<document_id> <筛选号> ...]');
  process.exit(1);
}
const code = args[0];
const db = openProjectDb(code);
const before = unassignedDocuments(db);
console.log(`${code}: 待归属文档 ${before.length} 份${before.length ? '（' + before.map((d) => `#${d.id} ${d.filename}`).join('；') + '）' : ''}`);
for (let i = 1; i < args.length; i += 2) {
  const docId = Number(args[i]);
  const subject = args[i + 1];
  const doc = db.prepare('SELECT id, filename FROM scan_documents WHERE id = ?').get(docId) as any;
  if (!doc) { console.log(`  文档 #${docId} 不存在，跳过`); continue; }
  const filled = assignDocumentSubject(db, docId, subject);
  console.log(`  #${docId} ${doc.filename} → ${subject}（回填记录 ${filled} 行）`);
}
const after = unassignedDocuments(db);
console.log(`完成：待归属文档 ${after.length} 份`);
db.close();
