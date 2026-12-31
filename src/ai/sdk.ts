import { query, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { openGlobalDb } from '../db/global';
import { decrypt, encrypt } from '../util/crypto';
import { nowStamp } from '../util/misc';
import { AppError, classifyError } from '../util/appError';

export interface AiConfig {
  baseUrl: string | null;
  apiKey: string | null; // 明文，仅内存/解密后
  model: string;
}

/** 读 AI 配置（解密）。仅本机调用，不返回给前端明文 Key。 */
export function getAiConfig(): AiConfig {
  const db = openGlobalDb();
  try {
    const row = db
      .prepare('SELECT base_url, api_key_encrypted, model FROM ai_config WHERE id = 1')
      .get() as any;
    if (!row) return { baseUrl: null, apiKey: null, model: '' };
    return {
      baseUrl: row.base_url ?? null,
      apiKey: row.api_key_encrypted ? decrypt(row.api_key_encrypted) : null,
      model: row.model ?? '',
    };
  } finally {
    db.close();
  }
}

export function saveAiConfig(cfg: { baseUrl?: string; apiKey?: string; model: string }): void {
  const db = openGlobalDb();
  try {
    const old = db
      .prepare('SELECT api_key_encrypted, base_url FROM ai_config WHERE id = 1')
      .get() as any;
    // Key 留空 = 沿用旧值
    const apiKeyEnc = cfg.apiKey ? encrypt(cfg.apiKey) : old?.api_key_encrypted ?? null;
    db.prepare(
      `INSERT INTO ai_config (id, base_url, api_key_encrypted, model, tested_at, tested_ok)
       VALUES (1, ?, ?, ?, NULL, NULL)
       ON CONFLICT(id) DO UPDATE SET
         base_url = excluded.base_url,
         api_key_encrypted = excluded.api_key_encrypted,
         model = excluded.model,
         tested_at = NULL, tested_ok = NULL`
    ).run(cfg.baseUrl ?? null, apiKeyEnc, cfg.model);
  } finally {
    db.close();
  }
}

export function recordTestResult(ok: boolean): void {
  const db = openGlobalDb();
  try {
    db.prepare('UPDATE ai_config SET tested_at = ?, tested_ok = ? WHERE id = 1').run(
      nowStamp(),
      ok ? 1 : 0
    );
  } finally {
    db.close();
  }
}

/** 用用户配置发起一次 SDK 查询（env 注入），prompt 最小化。
 *  失败统一归到 AI_CONNECT_FAILED（Key 无效/地址不通/限流/超时），带原始信息。
 *  vision=true：放行看图工具（VISION_TOOLS）；智谱端点额外挂视觉 MCP。
 */
/** 看图用的工具：Read 为主（Claude 原生视觉 / 智谱服务端内置图片理解都走它）；智谱视觉 MCP 工具作兜底（GLM 文本模型自己看不到图时调它） */
export const VISION_TOOLS = [
  'Read',
  'mcp__zai-mcp-server__image_analysis',
  'mcp__zai-mcp-server__extract_text_from_screenshot',
];

/** 是否智谱端点（Coding Plan 的 Anthropic 兼容接口）——决定是否挂视觉 MCP 兜底 */
function isZaiEndpoint(baseUrl: string | null): boolean {
  return !!baseUrl && /bigmodel\.cn|z\.ai/i.test(baseUrl);
}

export async function sdkQuery(
  prompt: string,
  options?: { maxTurns?: number; allowedTools?: string[]; systemPrompt?: string; vision?: boolean }
) {
  const cfg = getAiConfig();
  if (!cfg.apiKey) throw new AppError('AI_NOT_CONFIGURED');
  const env: Record<string, string> = { ...process.env } as Record<string, string>;
  // Key 同时注入：官方要 API_KEY，智谱等兼容端点要 AUTH_TOKEN
  env.ANTHROPIC_API_KEY = cfg.apiKey;
  env.ANTHROPIC_AUTH_TOKEN = cfg.apiKey;
  if (cfg.baseUrl) {
    env.ANTHROPIC_BASE_URL = cfg.baseUrl;
    // 自定义端点：关掉 CLI 对官方域名的非必要流量（更新检查/遥测），拉长超时（智谱官方配置同款）
    env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC ?? '1';
    env.API_TIMEOUT_MS = env.API_TIMEOUT_MS ?? '3000000';
  }
  const zai = isZaiEndpoint(cfg.baseUrl);
  const vision = options?.vision ?? false;
  try {
    // query() 返回 AsyncGenerator<SDKMessage>，必须消费完才能拿到消息数组
    // （2026-12-30 修复：此前直接 `return await query()`，拿到的是 generator 不是数组，collectText 永远为空）
    const q = query({
      prompt,
      options: {
        model: cfg.model || undefined,
        maxTurns: options?.maxTurns ?? 4,
        allowedTools: options?.allowedTools ?? (vision ? VISION_TOOLS : ['Read']),
        ...(options?.systemPrompt ? { systemPrompt: options.systemPrompt } : {}),
        // 隔离：不读本机 ~/.claude 配置（IDE 里的 Key/MCP/钩子不泄漏进本应用），只用这里注入的
        settingSources: [],
        strictMcpConfig: true,
        // 智谱端点 + 看图：挂官方视觉 MCP 兜底（用同一个 Key；服务端内置图片理解不可用时模型自己调它）
        ...(vision && zai
          ? {
              mcpServers: {
                'zai-mcp-server': {
                  command: 'npx',
                  args: ['-y', '@z_ai/mcp-server'],
                  env: { Z_AI_API_KEY: cfg.apiKey, Z_AI_MODE: /z\.ai/i.test(cfg.baseUrl ?? '') ? 'ZAI' : 'ZHIPU' },
                },
              },
            }
          : {}),
        env,
      },
    });
    const messages: SDKMessage[] = [];
    for await (const m of q) messages.push(m);
    // 只返回消息数组——Query 对象本身携带完整 process.env（含 Key），绝不能外泄
    const last = messages[messages.length - 1] as any;
    if (last?.type === 'result' && typeof last.subtype === 'string' && last.subtype.startsWith('error')) {
      const detail = Array.isArray(last.errors) ? last.errors.map((e: any) => e?.message ?? String(e)).join('; ') : String(last.subtype);
      throw new AppError(last.subtype === 'error_max_turns' ? 'AI_BAD_OUTPUT' : 'AI_CONNECT_FAILED', `${last.subtype}: ${detail}`.slice(0, 300));
    }
    return messages;
  } catch (e) {
    // 轮次耗尽是单页输出问题（模型没在限定轮次内给出答案），不是连接问题：按 AI_BAD_OUTPUT 只失败本页
    if (/maximum number of turns/i.test(e instanceof Error ? e.message : String(e))) {
      throw new AppError('AI_BAD_OUTPUT', `模型在限定轮次内未给出答案（${e instanceof Error ? e.message : String(e)}）`.slice(0, 300));
    }
    // SDK 失败原因多样（地址不通/Key 无效/超时/限流），统一为连接失败码，附原始信息
    const c = classifyError(e);
    if (c.code === 'NET_UNREACHABLE' || c.code === 'UNKNOWN_ERROR') {
      throw new AppError('AI_CONNECT_FAILED', e instanceof Error ? e.message : String(e));
    }
    throw e;
  }
}

/** 连通测试 */
export async function testAiConnection(): Promise<{ ok: boolean; code?: string; message: string }> {
  try {
    const cfg = getAiConfig();
    if (!cfg.apiKey || !cfg.model) {
      return { ok: false, code: 'AI_NOT_CONFIGURED', message: '请先填写并保存 API Key 与模型' };
    }
    const result = await sdkQuery('只回答两个字：连通', { maxTurns: 1, allowedTools: [] });
    // 必须真的拿到模型文本才算连通（2026-12-30 前 `|| result != null` 恒真，是假阳性）
    const text =
      Array.isArray(result)
        ? result
            .filter((m: any) => m?.type === 'assistant' && Array.isArray(m.message?.content))
            .map((m: any) => m.message.content.filter((c: any) => c.type === 'text').map((c: any) => c.text).join(''))
            .join('')
        : '';
    const ok = text.trim().length > 0;
    recordTestResult(true);
    return { ok: true, message: text?.slice(0, 50) || '连通' };
  } catch (e: any) {
    recordTestResult(false);
    const c = classifyError(e);
    return { ok: false, code: c.code, message: e?.message ?? String(e) };
  }
}
