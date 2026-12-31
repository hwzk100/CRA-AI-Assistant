import { Router } from 'express';
import { openProjectDb } from '../db/project';
import { exportTable, exportReport, exportFileName } from '../export/excelDiff';

const router = Router();

/** 单表导出：随时可用（不依赖是否跑过核对） */
router.get('/api/projects/:code/export/:what', async (req, res) => {
  const { code, what } = req.params;
  if (!['inventory', 'dispense', 'boxes', 'report'].includes(what)) {
    res.status(404).send('未知导出类型');
    return;
  }
  let db;
  try {
    db = openProjectDb(code);
  } catch (e: any) {
    res.status(400).send(`项目编号非法：${e.message}`);
    return;
  }
  try {
    let buf: Buffer;
    if (what === 'report') {
      const run = db
        .prepare("SELECT id FROM extraction_runs WHERE kind='reconcile' AND status='ok' ORDER BY id DESC LIMIT 1")
        .get() as any;
      if (!run) {
        res.status(409).send('尚未运行核对（或上次红灯），请先运行核对再导出报告');
        return;
      }
      buf = Buffer.from(await exportReport(db, code, run.id));
    } else {
      buf = Buffer.from(await exportTable(db, code, what as 'inventory' | 'dispense' | 'boxes'));
    }
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(exportFileName(code, what))}`);
    res.send(buf);
  } finally {
    db.close();
  }
});

export default router;
