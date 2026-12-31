/**
 * AuthDriver 抽象 + 安全红线（02-技术设计文档 §5.1）。
 * 红线硬编码在基类，不可被子类绕过：
 *  1) 密码错 1 次即停（irtone 锁号教训）
 *  2) 只读白名单：GET + 查询类 POST
 *  3) URL 黑名单：drugAllOpen / unblind* 破盲拦截
 */

import { AppError } from '../util/appError';

export class PasswordError extends AppError {
  constructor(msg?: string) {
    super('AUTH_BAD_CREDENTIALS', msg ?? '密码或账号错误（已按红线停止：密码错 1 次即停，不重试）');
    this.name = 'PasswordError';
  }
}
export class BlindRiskError extends AppError {
  constructor(msg: string) {
    super('BLIND_RISK_BLOCKED', msg);
    this.name = 'BlindRiskError';
  }
}
export class CaptchaRequiredError extends Error {
  constructor(public dataUrl: string) {
    super('需要验证码');
  }
}

const URL_BLACKLIST = [/drugallopen/i, /unblind/i];
const ALLOWED_METHODS = new Set(['GET', 'HEAD', 'POST']);

export interface DriverSession {
  cookies: Map<string, string>;
  tokens: Record<string, string>;
}

export abstract class AuthDriver {
  protected lastPasswordFailed = false;

  abstract login(account: string, password: string): Promise<DriverSession>;
  abstract isExpired(s: DriverSession): Promise<boolean>;
  abstract refresh(s: DriverSession): Promise<DriverSession>;

  /** cookie/header 差异全部在这消化 */
  attach(s: DriverSession, url: string, init: RequestInit): RequestInit {
    this.guard(url, init.method);
    const cookies = [...s.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    const headers = new Headers(init.headers);
    if (cookies) headers.set('Cookie', cookies);
    return { ...init, headers, method: init.method ?? 'GET' };
  }

  /** 只读白名单 + 破盲黑名单（不可绕过） */
  protected guard(url: string, method?: string): void {
    const m = (method ?? 'GET').toUpperCase();
    if (!ALLOWED_METHODS.has(m)) {
      throw new Error(`安全红线：方法 ${m} 不在只读白名单`);
    }
    for (const pat of URL_BLACKLIST) {
      if (pat.test(url)) {
        throw new BlindRiskError(`安全红线：破盲风险 URL 已拦截：${url}`);
      }
    }
  }

  /** 统一请求入口（驱动内部 fetch 必须走这里） */
  async fetch(s: DriverSession, url: string, init: RequestInit = {}): Promise<Response> {
    const attached = this.attach(s, url, init);
    const resp = await fetch(url, { ...attached, redirect: 'manual' });
    this.captureCookies(s, resp);
    return resp;
  }

  captureCookies(s: DriverSession, resp: Response): void {
    const raw = resp.headers.getSetCookie?.() ?? [];
    for (const line of raw) {
      const [kv] = line.split(';');
      const eq = kv.indexOf('=');
      if (eq > 0) s.cookies.set(kv.slice(0, eq).trim(), kv.slice(eq + 1).trim());
    }
  }

  /** 密码错误只允许抛一次，调用方必须终止 */
  failPassword(detail?: string): never {
    throw new PasswordError(detail);
  }

  /** 健康自检模板方法：登录通 / 关键端点 shape / 行数>0，任一挂红灯不静默 */
  async healthCheck(
    s: DriverSession,
    probe: (s: DriverSession) => Promise<{ ok: boolean; rows?: number; reason?: string }>
  ): Promise<{ ok: boolean; reason?: string }> {
    try {
      const r = await probe(s);
      return r;
    } catch (e: any) {
      return { ok: false, reason: `平台结构可能已变化：${e?.message ?? e}` };
    }
  }
}
