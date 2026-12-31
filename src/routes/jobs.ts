import { Router } from 'express';
import { getJob, submitCaptcha } from '../jobs/jobManager';
import { ERROR_DEFS } from '../util/appError';

const router = Router();

/** 任务状态片段（htmx 轮询；终态片段自带 hx-swap-oob 移除轮询） */
router.get('/api/jobs/:id', (req, res) => {
  const job = getJob(req.params.id);
  if (!job) {
    res.send('<div class="job">任务不存在或已过期</div>');
    return;
  }
  const pct = job.progress.total ? Math.round((job.progress.done / job.progress.total) * 100) : 0;
  const statusText: Record<string, string> = {
    queued: '排队中…',
    running: '运行中…',
    needs_captcha: '需要验证码',
    done: '✓ 完成',
    red_light: '🔴 红灯（数据不可信，不出报告）',
    error: '✗ 失败',
  };
  const terminal = ['done', 'red_light', 'error'].includes(job.status);

  let html = `<div class="job" id="job-${job.id}">`;
  html += `<div class="status status-${job.status}">${statusText[job.status] ?? job.status}`;
  if (job.progress.total) html += ` — ${job.progress.done}/${job.progress.total}${job.progress.label ? `（${job.progress.label}）` : ''}`;
  html += `</div>`;
  html += `<div class="bar"><div style="width:${pct}%"></div></div>`;

  if (job.status === 'needs_captcha' && job.captcha) {
    html += `<div class="captcha-box">
      <div>需要验证码，请输入：</div>
      <img src="${job.captcha.dataUrl}" alt="captcha" width="180">
      <form hx-post="/api/jobs/${job.id}/captcha" hx-target="#job-${job.id}" hx-swap="outerHTML">
        <input type="text" name="code" required autofocus>
        <button type="submit">提交</button>
      </form>
    </div>`;
  }

  if (job.error) {
    const def = ERROR_DEFS[job.errorCode ?? ''] ?? null;
    const title = def ? def.title : '';
    html += `<div class="err"><span class="err-code">${escapeHtml(job.errorCode ?? 'UNKNOWN_ERROR')}</span>${title ? ` ${escapeHtml(title)} — ` : ' '}${escapeHtml(job.error)}</div>`;
    if (job.errorHint) html += `<div class="err-hint">建议：${escapeHtml(job.errorHint)}</div>`;
  }
  if (terminal && job.result) {
    html += `<div class="ok">${renderResult(job.result)}</div>`;
  }
  html += `<pre>${escapeHtml(job.logs.slice(-30).join('\n'))}</pre>`;

  html += `</div>`;
  // 报告区由 #report-slot 自身 every 10s 轮询刷新，无需额外触发
  res.send(html);
});

router.post('/api/jobs/:id/captcha', (req, res) => {
  const job = getJob(req.params.id);
  if (!job) {
    res.send('<div class="job">任务不存在</div>');
    return;
  }
  const ok = submitCaptcha(job, String(req.body?.code ?? '').trim());
  res.send(
    `<div class="job" id="job-${job.id}" hx-get="/api/jobs/${job.id}" hx-trigger="every 2s" hx-swap="outerHTML">${
      ok ? '验证码已提交，继续运行…' : '验证码提交失败（任务不处于等待状态）'
    }</div>`
  );
});

function renderResult(r: unknown): string {
  if (typeof r === 'string') return escapeHtml(r);
  return escapeHtml(JSON.stringify(r, null, 1)).replace(/\n/g, '<br>');
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}

export default router;
