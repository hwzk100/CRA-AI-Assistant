/**
 * 统一错误码层（2026-12-21）：所有面向用户的失败都带错误码 + 处置建议。
 * 两级机制：
 *  1) 关键失败点显式抛 AppError（码精确）；
 *  2) classifyError() 兜底——未带码的裸错误（fetch 网络错误、SDK 异常等）按
 *     错误信息/cause 归类，保证任何失败都能给用户一个码与下一步建议。
 */

export interface ErrorDef {
  /** 稳定错误码（前端展示与落库都用它，勿改已有码值） */
  code: string;
  /** 一句话标题 */
  title: string;
  /** 处置建议（用户下一步做什么） */
  hint: string;
}

export const ERROR_DEFS: Record<string, ErrorDef> = {
  AI_NOT_CONFIGURED: {
    code: 'AI_NOT_CONFIGURED',
    title: '尚未配置 AI API',
    hint: '请先在左侧「AI 设置」中填写 API 地址 / Key / 模型并保存，再执行识别。',
  },
  AI_CONNECT_FAILED: {
    code: 'AI_CONNECT_FAILED',
    title: 'AI API 连接失败',
    hint: '请检查 AI API 地址与 Key 是否正确、网络（含代理/VPN）是否可达；平台侧限流或超时也可能导致失败，稍后可重试。',
  },
  AI_BAD_OUTPUT: {
    code: 'AI_BAD_OUTPUT',
    title: 'AI 返回内容无法解析',
    hint: '识别结果非预期格式，通常重试即可恢复；若持续失败，请在「AI 设置」更换模型。',
  },
  AUTH_BAD_CREDENTIALS: {
    code: 'AUTH_BAD_CREDENTIALS',
    title: '账号或密码错误',
    hint: '安全红线：密码错 1 次即停（防锁号）。请确认账号密码后重新提交。',
  },
  AUTH_LOGIN_FAILED: {
    code: 'AUTH_LOGIN_FAILED',
    title: '登录失败（非密码错误）',
    hint: '账号可能被锁定、停用或无系统权限，请联系系统管理员核实。',
  },
  CAPTCHA_EXCEEDED: {
    code: 'CAPTCHA_EXCEEDED',
    title: '验证码连续失败次数过多',
    hint: '为防死循环已停止。请稍后重新发起提取，注意验证码大小写。',
  },
  PROJECT_NOT_FOUND_IRT: {
    code: 'PROJECT_NOT_FOUND_IRT',
    title: 'IRT 平台未找到该研究',
    hint: '请核对项目编号是否正确；确认该账号在 IRT(IRTONE) 平台拥有此研究的权限。',
  },
  PROJECT_NOT_FOUND_EDC: {
    code: 'PROJECT_NOT_FOUND_EDC',
    title: 'EDC 平台未找到该研究',
    hint: '请核对项目编号；注意 EDC 与 IRT 权限相互独立，需在太美 EDC(eCollect) 平台单独开通该项目权限。',
  },
  NET_UNREACHABLE: {
    code: 'NET_UNREACHABLE',
    title: '网页无法打开 / 网络错误',
    hint: '请检查本机网络与 VPN，确认平台站点可访问（可用浏览器打开平台登录页验证）；平台维护期间也会出现此错误。',
  },
  PLATFORM_CHANGED: {
    code: 'PLATFORM_CHANGED',
    title: '平台接口结构变化',
    hint: '数据结构/接口与预期不符（平台升级所致），需要开发更新适配，请把下方详细信息反馈给维护者。',
  },
  IRT_MULTI_SITE: {
    code: 'IRT_MULTI_SITE',
    title: 'IRT 账号可见多个中心',
    hint: '本工具按单中心设计。请确认账号是否只授权一个中心，或联系管理员调整权限。',
  },
  BLIND_RISK_BLOCKED: {
    code: 'BLIND_RISK_BLOCKED',
    title: '破盲风险请求已拦截',
    hint: '安全红线：该请求可能暴露盲态（破盲接口），本工具绝不调用。此为防护行为，非故障。',
  },
  PROMPT_NOT_FOUND: {
    code: 'PROMPT_NOT_FOUND',
    title: '识别 prompt 文件缺失',
    hint: '请在项目根 prompts/ 目录补上对应文档类型的 .md 文件（文件名 = 文档类型编码），或更换文档类型后重试。',
  },
  UNSUPPORTED_FILE_TYPE: {
    code: 'UNSUPPORTED_FILE_TYPE',
    title: '不支持的文件类型',
    hint: '只支持 PDF / JPG / JPEG / PNG。iPhone 原图 HEIC 请先导出为 JPG 再上传。',
  },
  UNKNOWN_ERROR: {
    code: 'UNKNOWN_ERROR',
    title: '未知错误',
    hint: '请把下方详细信息反馈给维护者排查。',
  },
};

/** 带错误码的应用异常（message 面向用户；原始细节放 message 里） */
export class AppError extends Error {
  readonly code: string;
  readonly hint: string;

  constructor(code: keyof typeof ERROR_DEFS | string, detail?: string) {
    const def = ERROR_DEFS[code] ?? ERROR_DEFS.UNKNOWN_ERROR;
    super(detail ? `[${def.code}] ${def.title}：${detail}` : `[${def.code}] ${def.title}`);
    this.name = 'AppError';
    this.code = def.code;
    this.hint = def.hint;
  }
}

/** 未带码错误 → { code, message, hint }（网络错误按 cause/文案识别，其余归 UNKNOWN） */
export function classifyError(e: unknown): { code: string; message: string; hint: string } {
  if (e instanceof AppError) {
    return { code: e.code, message: e.message, hint: e.hint };
  }
  const raw = e instanceof Error ? e.message : String(e);
  const cause: string =
    (e as any)?.cause?.code ?? (e as any)?.cause?.message ?? '';
  const text = `${raw} ${cause}`;
  if (/fetch failed|ENOTFOUND|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|getaddrinfo|network|socket hang up|无法访问/i.test(text)) {
    const def = ERROR_DEFS.NET_UNREACHABLE;
    return { code: def.code, message: raw, hint: def.hint };
  }
  const def = ERROR_DEFS.UNKNOWN_ERROR;
  return { code: def.code, message: raw, hint: def.hint };
}
