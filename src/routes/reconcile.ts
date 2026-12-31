import { Router } from 'express';
import { openProjectDb, finishRun } from '../db/project';
import { compute } from '../reconcile/compute';
import { runAllRules, DEFAULT_RULES } from '../reconcile/rules';
import { checkCoverage, persistDiffs } from '../reconcile/report';
import { submitJob } from '../jobs/jobManager';
import { fmtDate } from '../util/misc';

const router = Router();

/** 运行核对（离线优先：只读库内数据，不登录外部系统） */
router.post('/api/reconcile', (req, res) => {
  const code = String(req.body?.projectCode ?? '').trim();
  const cutoffRaw = String(req.body?.cutoffDate ?? '').trim();
  const cutoff = cutoffRaw ? fmtDate(cutoffRaw) : null;
  if (!code) {
    res.status(400).send('项目编号不能为空');
    return;
  }

  let db;
  try {
    db = openProjectDb(code);
  } catch (e: any) {
    res.status(400).send(`项目编号非法：${e.message}`);
    return;
  }

  // 覆盖门卫：cutoff 超出数据覆盖 → 报缺哪路补哪路（不自动登录）
  const cov = checkCoverage(db, cutoff);
  if (!cov.ok) {
    const label: Record<string, string> = { irt_inventory: 'IRT', edc_dispense: 'EDC' };
    const missingText = cov.missing
      .map((m) => `${label[m.source]} 数据覆盖至 ${m.coverageDate ?? '（从未提取）'}，需覆盖至 ${m.required}`)
      .join('；');
    db.close();
    res.status(409).send(`数据覆盖不足：${missingText}。请回左侧框②重新提取（缺哪路补哪路，无需重复提取未过期数据）。`);
    return;
  }

  db.close();

  const job = submitJob('reconcile', code, async (job) => {
    const db = openProjectDb(code);
    try {
      const comp = compute(db, cutoff);
      const outcome = runAllRules(db, comp, DEFAULT_RULES);
      persistDiffs(db, comp.runId, outcome.diffs);
      if (outcome.redLight) {
        finishRun(db, comp.runId, 'red_light', { verdict: 'red_light', error: outcome.redLightReason });
        job.status = 'red_light';
        job.result = outcome.redLightReason;
      } else {
        finishRun(db, comp.runId, 'ok', {
          verdict: 'ok',
          summary: `核对完成：${outcome.diffs.length} 条差异（${Object.entries(outcome.summary).map(([k, v]) => `${k}:${v}`).join(' ') || '全部通过'}）`,
        });
        job.result = `核对完成，发现 ${outcome.diffs.length} 条差异。报告已生成，可查看/导出。`;
      }
    } finally {
      db.close();
    }
  });

  res.send(jobFragment(job.id));
});

/** 差异报告片段（右区轮询渲染；数据来自 diffs 表，与导出同源） */
router.get('/api/report', (req, res) => {
  const code = String(req.query.projectCode ?? '').trim();
  if (!code) {
    res.send('<p class="hint">填写项目编号后查看报告</p>');
    return;
  }
  let db;
  try {
    db = openProjectDb(code);
  } catch {
    res.send('<p class="hint">项目尚未提取数据</p>');
    return;
  }
  try {
    const run = db
      .prepare("SELECT id, verdict, summary, finished_at FROM extraction_runs WHERE kind='reconcile' AND status='ok' ORDER BY id DESC LIMIT 1")
      .get() as any;
    if (!run) {
      res.send('<p class="hint">尚未运行核对。左侧运行后此处显示差异报告。</p>');
      return;
    }
    const diffs = db
      .prepare(`SELECT * FROM calc.diffs WHERE run_id = ? ORDER BY CASE severity WHEN 'red' THEN 0 WHEN 'orange' THEN 1 ELSE 2 END, rule_id, id`)
      .all(run.id) as any[];
    const counts = { red: 0, orange: 0, yellow: 0 };
    for (const d of diffs) counts[d.severity as keyof typeof counts]++;
    const code2 = encodeURIComponent(code);

    let html = `<div class="report">`;
    html += `<div class="meta">最近核对：${run.finished_at ?? ''} ${cutoffOf(db, run.id)} · <a href="/api/projects/${code2}/export/report">导出Excel（四sheet）</a></div>`;
    html += `<div class="summary">
      <span class="sev-red">🔴 ${counts.red}</span>
      <span class="sev-orange">🟠 ${counts.orange}</span>
      <span class="sev-yellow">🟡 ${counts.yellow}</span>
      <span>${run.summary ?? ''}</span>
    </div>`;
    const lastRule: Record<string, string[]> = { red: [], orange: [], yellow: [] };
    for (const d of diffs) {
      if (!lastRule[d.severity].includes(d.rule_id)) {
        lastRule[d.severity].push(d.rule_id);
        html += `<details open data-sev="${d.severity}"><summary><strong>${d.rule_id} 组</strong></summary>`;
      }
      html += `<details data-sev="${d.severity}"><summary>${escapeHtml(d.title)}</summary>
        <div class="meta">对象：${d.object_type === 'kit' ? `编号 ${d.kit_number ?? '—'}` : `批号 ${d.batch_no ?? '—'}`} ${d.subject_screen_no ? `· 受试者 ${d.subject_screen_no}` : ''} ${d.visit ? `· ${d.visit}` : ''}</div>
        <pre>${escapeHtml(prettyDetail(d.detail_json))}</pre></details>`;
    }
    html += `</details></div>`;
    res.send(html);
  } finally {
    db.close();
  }
});

function cutoffOf(db: any, runId: number): string {
  const row = db.prepare('SELECT cutoff_date FROM calc.batch_ledger WHERE run_id = ? LIMIT 1').get(runId);
  return row?.cutoff_date ? `（截止 ${row.cutoff_date}）` : '';
}

function prettyDetail(json: string | null): string {
  if (!json) return '';
  try {
    return JSON.stringify(JSON.parse(json), null, 1);
  } catch {
    return json;
  }
}

function escapeHtml(s: string): string {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}

function jobFragment(id: string): string {
  return `<div class="job" id="job-${id}" hx-get="/api/jobs/${id}" hx-trigger="every 2s" hx-swap="outerHTML">已提交…</div>`;
}

export default router;
