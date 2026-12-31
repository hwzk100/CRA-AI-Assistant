import { AuthDriver, DriverSession, CaptchaRequiredError } from './base';
import { AppError } from '../util/appError';

/**
 * IrtoneAuthDriver —— 登录链路移植自 login_and_fetch.py（2026-12 已验证链路）：
 *  1. login(): POST https://platformapi.irtone.com/api/v1/login {username,password,validateCode}
 *     遇验证码（data.image=JPEG base64）抛 CaptchaRequiredError 挂起，人工输入后带 validateCode 重登录
 *  2. openStudy(): POST /api/v1/studies/list {pageNum,pageSize} header token → 按项目编号匹配 → apps[0].url
 *  3. GET apps[0].url 手动跟随 302 收 Set-Cookie（JSESSIONID）→ 研究平台会话建立
 * 红线（基类已内置）：密码错 1 次即停（本驱动登录失败绝不自动重试）；
 * 只读白名单；破盲 URL 黑名单（drugAllOpen / unblind*）。
 */

const PLATFORM = 'https://platformapi.irtone.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export interface IrtoneSession extends DriverSession {
  tokens: Record<string, string>;
}

export class IrtoneAuthDriver extends AuthDriver {
  /** 平台登录（密码错 1 次即停：任何失败直接抛，绝不自动重试） */
  async login(account: string, password: string, validateCode = ''): Promise<IrtoneSession> {
    const resp = await fetch(`${PLATFORM}/api/v1/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', lang: 'CHN', platform: 'prod', 'User-Agent': UA },
      body: JSON.stringify({ username: account, password, validateCode }),
    });
    const d = (await resp.json().catch(() => null)) as any;
    if (!d) throw new AppError('PLATFORM_CHANGED', `登录响应非 JSON（HTTP ${resp.status}）`);
    if (d?.data?.image) {
      // 平台要求验证码：抛出挂起，由 collector 捕获走 onCaptcha 回调，再带码重调 login
      throw new CaptchaRequiredError(`data:image/jpeg;base64,${d.data.image}`);
    }
    const token = d?.data?.token;
    if (!token) {
      const msg = String(d?.message ?? d?.msg ?? JSON.stringify(d).slice(0, 200));
      if (/密码|账号|用户名|password|user/i.test(msg)) this.failPassword(msg);
      throw new AppError('AUTH_LOGIN_FAILED', `平台登录失败：${msg}`);
    }
    return { cookies: new Map(), tokens: { platformToken: token } };
  }

  /** 按项目编号匹配研究并建立研究平台会话（JSESSIONID） */
  async openStudy(s: IrtoneSession, projectCode: string): Promise<IrtoneSession> {
    const resp = await fetch(`${PLATFORM}/api/v1/studies/list`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json', lang: 'CHN', platform: 'prod', 'User-Agent': UA,
        token: s.tokens.platformToken,
      },
      body: JSON.stringify({ pageNum: 1, pageSize: 100 }),
    });
    const d = (await resp.json().catch(() => null)) as any;
    const lst: any[] = d?.data?.list ?? (Array.isArray(d?.data) ? d.data : []);
    if (lst.length === 0) throw new AppError('PLATFORM_CHANGED', 'IRT 研究列表为空（账号无研究权限或平台结构变化）');
    const hit = lst.find(
      (x: any) => (x.studyCode ?? '').includes(projectCode) || (x.name ?? '').includes(projectCode)
    );
    if (!hit) {
      throw new AppError(
        'PROJECT_NOT_FOUND_IRT',
        `未找到研究 ${projectCode} | 可见研究：${lst.map((x: any) => x.studyCode ?? String(x.name ?? '').slice(0, 30)).join(', ')}`
      );
    }
    const url: string = hit.apps[0].url;
    s.tokens.studyAppUrl = url;
    // 手动跟随 302 收全部 Set-Cookie（等价 Python NoRedirect + 手动收包）
    let current = url;
    for (let hop = 0; hop < 6; hop++) {
      const r = await super.fetch(s, current, { headers: { 'User-Agent': UA } });
      const loc = r.headers.get('location');
      if (r.status >= 300 && r.status < 400 && loc) {
        current = new URL(loc, current).toString();
        continue;
      }
      break;
    }
    s.tokens.studyHost = new URL(url).origin;
    if (s.cookies.size === 0) {
      throw new AppError('PLATFORM_CHANGED', '研究平台会话建立失败：跳转链未收到任何 Cookie（platform 登录可能已过期）');
    }
    return s;
  }

  /** 研究平台 GET（HTML/JSON 页面统一入口；带"服务器繁忙"退避） */
  async getPage(s: IrtoneSession, path: string, retries = 2): Promise<string> {
    const url = `${s.tokens.studyHost}${path}`;
    let lastErr = '';
    for (let i = 0; i <= retries; i++) {
      const r = await super.fetch(s, url, { headers: { 'User-Agent': UA } });
      const body = await r.text();
      if (body.includes('服务器繁忙') || body.includes('Server Is Too Busy')) {
        lastErr = '服务器繁忙(500)';
        await sleep(1500 * (i + 1));
        continue;
      }
      return body;
    }
    throw new AppError('NET_UNREACHABLE', `请求失败（已重试 ${retries} 次）：${path} ${lastErr}`);
  }

  /** 研究平台 POST（查询类表单，如受试者列表） */
  async postForm(s: IrtoneSession, path: string, form: Record<string, string>, retries = 4): Promise<string> {
    const url = `${s.tokens.studyHost}${path}`;
    let lastErr = '';
    for (let i = 0; i <= retries; i++) {
      const r = await super.fetch(s, url, {
        method: 'POST',
        headers: {
          'User-Agent': UA,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams(form).toString(),
      });
      const body = await r.text();
      if (body.includes('服务器繁忙') || body.includes('Server Is Too Busy')) {
        lastErr = '服务器繁忙(500)';
        await sleep(3000 + i * 3000); // 与 scan_subjects.py 的 3s+3n 退避一致
        continue;
      }
      return body;
    }
    throw new AppError('NET_UNREACHABLE', `请求失败（已重试 ${retries} 次）：${path} ${lastErr}`);
  }

  async isExpired(s: IrtoneSession): Promise<boolean> {
    return s.cookies.size === 0;
  }

  async refresh(s: IrtoneSession): Promise<IrtoneSession> {
    return s;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
