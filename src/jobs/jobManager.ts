import { randomUUID } from 'crypto';
import { classifyError } from '../util/appError';

/**
 * 内存任务队列：单用户串行执行（避免并发登录互踩），
 * htmx 前端通过 GET /api/jobs/:id 轮询状态片段。
 * 每步一个 SQLite 事务的任务天然支持断点续传（页级/批次级 commit 在各管线内部实现）。
 */

export type JobStatus =
  | 'queued'
  | 'running'
  | 'needs_captcha'
  | 'done'
  | 'red_light'
  | 'error';

export interface Job {
  id: string;
  kind: string;
  projectCode?: string;
  status: JobStatus;
  progress: { done: number; total: number; label?: string };
  logs: string[];
  result?: unknown;
  error?: string;
  /** 统一错误码 + 处置建议（classifyError 保证总有值） */
  errorCode?: string;
  errorHint?: string;
  /** needs_captcha 时的验证码图（data url）与提交回调 */
  captcha?: { dataUrl: string };
  captchaResolve?: (code: string) => void;
  createdAt: number;
}

const jobs = new Map<string, Job>();
const queue: (() => Promise<void>)[] = [];
let running = false;

export function submitJob(
  kind: string,
  projectCode: string | undefined,
  fn: (job: Job) => Promise<void>
): Job {
  const job: Job = {
    id: randomUUID().slice(0, 8),
    kind,
    projectCode,
    status: 'queued',
    progress: { done: 0, total: 0 },
    logs: [],
    createdAt: Date.now(),
  };
  jobs.set(job.id, job);
  queue.push(async () => {
    job.status = 'running';
    try {
      await fn(job);
      if (job.status === 'running') job.status = 'done';
    } catch (e: any) {
      job.status = 'error';
      const c = classifyError(e);
      job.errorCode = c.code;
      job.errorHint = c.hint;
      job.error = e?.message ?? String(e);
      job.logs.push(`ERROR: [${c.code}] ${job.error}`);
    }
  });
  pump();
  return job;
}

async function pump(): Promise<void> {
  if (running) return;
  running = true;
  try {
    while (queue.length) {
      const task = queue.shift()!;
      await task();
    }
  } finally {
    running = false;
  }
}

export function getJob(id: string): Job | undefined {
  return jobs.get(id);
}

export function log(job: Job, msg: string): void {
  job.logs.push(msg);
  // 防止日志无限膨胀
  if (job.logs.length > 500) job.logs.splice(0, job.logs.length - 500);
}

export function setProgress(job: Job, done: number, total: number, label?: string): void {
  job.progress = { done, total, label };
}

/** driver 遇到验证码时调用：任务挂起，等用户通过路由提交 */
export function requestCaptcha(job: Job, dataUrl: string): Promise<string> {
  job.status = 'needs_captcha';
  job.captcha = { dataUrl };
  return new Promise((resolve) => {
    job.captchaResolve = (code) => {
      job.status = 'running';
      job.captcha = undefined;
      resolve(code);
    };
  });
}

export function submitCaptcha(job: Job, code: string): boolean {
  if (job.status !== 'needs_captcha' || !job.captchaResolve) return false;
  job.captchaResolve(code);
  return true;
}
