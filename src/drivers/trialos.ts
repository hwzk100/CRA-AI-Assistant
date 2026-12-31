import { AuthDriver, DriverSession } from './base';
import { AppError } from '../util/appError';
import { createHash } from 'crypto';

/**
 * TrialOsAuthDriver —— 登录与项目发现链路（2026-12-21 全链路实测验证）：
 *  1. POST https://www.trialos.com.cn/api/sso-web/sso/sso/doLogin
 *     {accountName, accountPswd=MD5(密码)} → 收 Set-Cookie
 *  2. GET  /api/acl-service/portal/getProjectAuthUserList?appId=itaimei-edc → 授权项目列表
 *     （前端 chunk 78512 逆向 + 实测；data.data[] 的 id 即 studyId）
 *  3. POST /api/acl-service/portal/getProjectEnv
 *     {appId:'itaimei-edc', isFilterUser:'1', subAppCode:'itaimei-edc', projectIds:[studyId]}
 *     → data[studyId] = [{id: envId, envCode:'PROD', envType}]（subAppCode 必传，否则 500）
 *  4. POST /api/sso-web/sso/sso/selectEnvironment4Trace
 *     {appId:'itaimei-edc', projectId=studyId, envId, tenantId, tenantName} → environmentToken
 *  5. GET  /api/edcr-app/aclRole/getProjectRoles?subAppCode=itaimei-edc（带 TM env token 头）
 *     → data[] 按 envId 匹配 → roleId（业务接口的 TM-Header-RoleId 必填，否则 500）
 *  6. 业务请求头：TM-Header-Environment-Token / TM-Header-RoleId / DDCCTT 等
 * 红线（基类内置）：密码错 1 次即停；只读白名单（本驱动只调用查询类接口）；
 * 写操作端点（triggerDispense/triggerRandom/saveSubjectInfo/update/updateStatus 等）绝不调用。
 */

const HOST = 'https://www.trialos.com.cn';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const APP_ID = 'itaimei-edc';

export interface TrialosSession extends DriverSession {
  tokens: Record<string, string>;
  roleId: string;
  studyId: string; // EDC 研究 id（selectEnvironment4Trace 的 projectId）
  envId: string;
}

/** 项目发现结果（findProject 返回） */
export interface TrialosProject {
  studyId: string;
  envId: string;
  tenantId: string;
  tenantName: string;
  names: string[]; // 项目名/编号（报错提示用）
}

export class TrialOsAuthDriver extends AuthDriver {
  /** 登录（MD5 密码；错 1 次即停：任何失败直接抛，绝不自动重试） */
  async login(account: string, password: string): Promise<TrialosSession> {
    const pwMd5 = createHash('md5').update(password.trim()).digest('hex');
    const resp = await fetch(`${HOST}/api/sso-web/sso/sso/doLogin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': UA },
      body: JSON.stringify({ accountName: account, accountPswd: pwMd5 }),
    });
    const d = (await resp.json().catch(() => null)) as any;
    if (!d || (!d.data && d.code !== 200 && d.code !== '200' && d.code !== 0)) {
      const msg = String(d?.message ?? d?.msg ?? `HTTP ${resp.status}`);
      if (/密码|账号|锁定|password/i.test(msg)) this.failPassword(msg);
      throw new AppError('AUTH_LOGIN_FAILED', `EDC 登录失败：${msg}`);
    }
    const s: TrialosSession = { cookies: new Map(), tokens: {}, roleId: '', studyId: '', envId: '' };
    for (const line of resp.headers.getSetCookie?.() ?? []) {
      const [kv] = line.split(';');
      const eq = kv.indexOf('=');
      if (eq > 0) s.cookies.set(kv.slice(0, eq).trim(), kv.slice(eq + 1).trim());
    }
    if (s.cookies.size === 0) throw new AppError('PLATFORM_CHANGED', 'EDC 登录响应未携带 Cookie');
    return s;
  }

  /** 项目发现：授权项目列表 → 按项目编号匹配 → getProjectEnv 拿 envId（PROD 优先） */
  async findProject(s: TrialosSession, projectCode: string): Promise<TrialosProject> {
    // 1. 授权项目列表（Cookie 即可）
    const qs = new URLSearchParams({
      pageIndex: '1', pageSize: '100', projectInfoParam: '', appId: APP_ID,
    });
    const r = await this.fetch(s, `${HOST}/api/acl-service/portal/getProjectAuthUserList?${qs}`);
    const d = (await r.json().catch(() => null)) as any;
    const list: any[] = d?.data?.data ?? [];
    if (!d?.success || !Array.isArray(list) || list.length === 0) {
      throw new AppError('PLATFORM_CHANGED', `EDC 项目列表为空（getProjectAuthUserList）：${JSON.stringify(d).slice(0, 200)}`);
    }
    const flat = list.map((p) => ({
      studyId: String(p.id ?? ''),
      tenantId: String(p.tenantId ?? ''),
      tenantName: String(p.tenantName ?? ''),
      names: [p.projectName, p.projectCode, p.programCode].filter(Boolean).map(String),
    })).filter((p) => p.studyId && p.tenantId);
    const hit = flat.find((p) => p.names.some((n) => n.includes(projectCode)));
    if (!hit) {
      const visible = flat.map((p) => p.names[0] ?? p.studyId).slice(0, 10).join('、');
      throw new AppError(
        'PROJECT_NOT_FOUND_EDC',
        `未找到研究 ${projectCode}（该账号 EDC 可见项目：${visible}${flat.length > 10 ? '…' : ''}）`
      );
    }

    // 2. env 列表（subAppCode 必传，否则服务器 500）
    const r2 = await this.fetch(s, `${HOST}/api/acl-service/portal/getProjectEnv`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': UA },
      body: JSON.stringify({ appId: APP_ID, isFilterUser: '1', subAppCode: APP_ID, projectIds: [hit.studyId] }),
    });
    const d2 = (await r2.json().catch(() => null)) as any;
    const envs: any[] = d2?.data?.[hit.studyId] ?? [];
    if (!d2?.success || !Array.isArray(envs) || envs.length === 0) {
      throw new AppError('PLATFORM_CHANGED', `EDC 环境(${hit.names[0]})列表为空（getProjectEnv）：${JSON.stringify(d2).slice(0, 200)}`);
    }
    const env = envs.find((e) => e.envType === 'PROD') ?? envs[0];
    return { ...hit, envId: String(env.id), names: hit.names };
  }

  /** 选择环境：selectEnvironment4Trace → environmentToken；getProjectRoles → roleId */
  async selectEnvironment(s: TrialosSession, p: TrialosProject): Promise<void> {
    const resp = await this.fetch(s, `${HOST}/api/sso-web/sso/sso/selectEnvironment4Trace`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': UA },
      body: JSON.stringify({
        appId: APP_ID, envId: p.envId, projectId: p.studyId,
        tenantId: p.tenantId, tenantName: p.tenantName,
      }),
    });
    const d = (await resp.json().catch(() => null)) as any;
    const et = d?.data?.environmentToken;
    if (!et) throw new AppError('PLATFORM_CHANGED', `EDC 环境选择失败：${String(d?.message ?? JSON.stringify(d).slice(0, 150))}`);
    s.tokens.environmentToken = et;
    s.studyId = p.studyId;
    s.envId = p.envId;

    // 角色发现：TM-Header-Environment-Token 必带；按 envId 匹配角色
    const r2 = await this.fetch(s, `${HOST}/api/edcr-app/aclRole/getProjectRoles?subAppCode=${APP_ID}`, {
      headers: this.headers(s, { 'TM-Header-Environment-Token': et, 'TM-Header-RoleId': '' }),
    });
    const d2 = (await r2.json().catch(() => null)) as any;
    const roles: any[] = d2?.data ?? [];
    if (!d2?.success || !Array.isArray(roles) || roles.length === 0) {
      throw new AppError('PLATFORM_CHANGED', `EDC 角色列表为空（getProjectRoles）：${JSON.stringify(d2).slice(0, 200)}`);
    }
    const role = roles.find((x) => String(x.envId) === p.envId) ?? roles[0];
    if (!role?.id) throw new AppError('PLATFORM_CHANGED', 'EDC 角色发现失败：角色无 id');
    s.roleId = String(role.id);
  }

  /** EDC 业务请求统一入口（全部走基类 fetch：只读白名单+破盲黑名单强制生效） */
  async callJson<T = any>(
    s: TrialosSession,
    method: 'GET' | 'POST',
    apiPath: string,
    opts: { params?: Record<string, string | number>; body?: unknown } = {}
  ): Promise<T> {
    let url = `${HOST}/api/edcr-app${apiPath}`;
    if (opts.params) {
      url += `?${new URLSearchParams(Object.entries(opts.params).map(([k, v]): [string, string] => [k, String(v)]))}`;
    }
    const r = await super.fetch(s, url, {
      method,
      headers: this.headers(s, {
        'Content-Type': 'application/json',
        'TM-Header-Environment-Token': s.tokens.environmentToken,
        'TM-Header-RoleId': s.roleId,
        'tm-header-version-code': 'pc.5.0',
        'TM-Header-Locale': 'zh_CN',
        'tm-header-data-origin': '1',
        DDCCTT: 'itaimei',
        'tm-header-edc-frontend-version': 'richy',
        'tm-header-MicroServiceId': 'itaimei',
      }),
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const text = await r.text();
    let d: any;
    try {
      d = JSON.parse(text);
    } catch {
      throw new AppError('PLATFORM_CHANGED', `EDC 接口响应非 JSON（${apiPath}，HTTP ${r.status}）：${text.slice(0, 150)}`);
    }
    if (d?.success === false || (d?.code !== undefined && ![200, '200', 0].includes(d.code) && !d?.data)) {
      const msg = String(d?.errors?.[0]?.message ?? d?.message ?? d?.msg ?? d?.code);
      throw new AppError('PLATFORM_CHANGED', `EDC 接口错误（${apiPath}）：${msg}`);
    }
    return (d?.data ?? d) as T;
  }

  private headers(s: TrialosSession, extra: Record<string, string>): Record<string, string> {
    const cookies = [...s.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    return { 'User-Agent': UA, ...(cookies ? { Cookie: cookies } : {}), ...extra };
  }

  async isExpired(s: TrialosSession): Promise<boolean> {
    return !s.tokens.environmentToken;
  }

  async refresh(s: TrialosSession): Promise<TrialosSession> {
    return s;
  }
}
