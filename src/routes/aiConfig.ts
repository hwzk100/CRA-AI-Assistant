import { Router, Request, Response } from 'express';
import { getAiConfig, saveAiConfig, testAiConnection } from '../ai/sdk';
import { ERROR_DEFS } from '../util/appError';

const router = Router();

/** 当前配置回显（Key 脱敏） */
router.get('/api/ai-config', (_req, res) => {
  const cfg = getAiConfig();
  res.json({
    baseUrl: cfg.baseUrl ?? '',
    hasKey: !!cfg.apiKey,
    keyMasked: cfg.apiKey ? cfg.apiKey.slice(0, 8) + '****' : '',
    model: cfg.model,
  });
});

router.post('/api/ai-config', async (req: Request, res: Response) => {
  const { baseUrl, apiKey, model } = req.body ?? {};
  if (!model || typeof model !== 'string' || !model.trim()) {
    return res.status(400).send('模型不能为空');
  }
  saveAiConfig({ baseUrl: (baseUrl ?? '') || undefined, apiKey: (apiKey ?? '') || undefined, model: model.trim() });
  // 保存后立即连通测试
  const test = await testAiConnection();
  const hint = test.ok ? '' : ERROR_DEFS[test.code ?? '']?.hint ? `<div class="err-hint">建议：${ERROR_DEFS[test.code ?? ''].hint}</div>` : '';
  res.send(
    test.ok
      ? `✓ 保存成功，连通正常（${test.message}）`
      : `✗ 已保存，但连通测试失败：[${test.code ?? 'UNKNOWN_ERROR'}] ${test.message}${hint}`
  );
});

export default router;
