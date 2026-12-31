import { expect, test } from 'vitest';
import type { ProviderProtocol } from '../../src/shared/contracts.js';
import {
  type AuthDefault,
  getProviderPreset,
  resolvePresetAuth,
  validatePresetBase,
} from '../../src/shared/provider-presets.js';

type Face = [protocol: ProviderProtocol, base: string, auth: AuthDefault, models?: string];
const goModels = 'https://opencode.ai/inference/go/v1/models';
const zenModels = 'https://opencode.ai/zen/v1/models';
const expected: Record<string, Face[]> = {
  openrouter: [
    ['openai-compatible', 'https://openrouter.ai/api/v1', 'bearer'],
    ['openai-responses', 'https://openrouter.ai/api/v1', 'bearer'],
    ['anthropic', 'https://openrouter.ai/api', 'bearer', 'https://openrouter.ai/api/v1/models'],
  ],
  xai: [
    ['openai-compatible', 'https://api.x.ai/v1', 'bearer'],
    ['openai-responses', 'https://api.x.ai/v1', 'bearer'],
  ],
  bailian: [
    ['openai-compatible', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'bearer'],
    ['anthropic', 'https://dashscope.aliyuncs.com/apps/anthropic', 'bearer',
      'https://dashscope.aliyuncs.com/compatible-mode/v1/models'],
  ],
  'zhipu-glm': [
    ['openai-compatible', 'https://open.bigmodel.cn/api/paas/v4', 'bearer'],
    ['anthropic', 'https://open.bigmodel.cn/api/anthropic', 'bearer'],
  ],
  'opencode-go': [
    ['openai-compatible', 'https://opencode.ai/inference/go/openai/v1', 'bearer', goModels],
    ['anthropic', 'https://opencode.ai/inference/go/anthropic', 'unknown', goModels],
    ['openai-responses', 'https://opencode.ai/inference/go/openai/v1', 'bearer', goModels],
  ],
  ark: [
    ['openai-compatible', 'https://ark.cn-beijing.volces.com/api/v3', 'bearer'],
    ['anthropic', 'https://ark.cn-beijing.volces.com/api/compatible', 'x-api-key'],
    ['openai-responses', 'https://ark.cn-beijing.volces.com/api/v3', 'bearer'],
  ],
  qianfan: [
    ['openai-compatible', 'https://qianfan.baidubce.com/v2', 'bearer'],
    ['openai-responses', 'https://qianfan.baidubce.com/v2', 'bearer'],
    ['anthropic', 'https://qianfan.baidubce.com/anthropic', 'bearer'],
  ],
  'opencode-zen': [
    ['openai-compatible', 'https://opencode.ai/zen/v1', 'bearer', zenModels],
    ['openai-responses', 'https://opencode.ai/zen/v1', 'bearer', zenModels],
    ['anthropic', 'https://opencode.ai/zen', 'unknown', zenModels],
    ['gemini', 'https://opencode.ai/inference/google/v1beta', 'x-goog-api-key', zenModels],
  ],
};

for (const [id, faces] of Object.entries(expected)) {
  test(id + ' 的协议、地址与认证约束', () => {
    const preset = getProviderPreset(id)!;
    const protocols = preset.faces.map(f => f.protocol);
    expect(protocols).toEqual(faces.map(([protocol]) => protocol));
    if (id === 'xai') expect(protocols).not.toContain('anthropic');
    const unsupported = id === 'xai' ? 'anthropic' : id === 'opencode-zen' ? 'invalid' : 'gemini';
    expect(validatePresetBase(preset, unsupported as ProviderProtocol, faces[0]![1]).ok).toBe(false);

    for (const [protocol, base, auth, models] of faces) {
      const face = preset.faces.find(f => f.protocol === protocol)!;
      expect(face.baseUrlTemplate).toBe(base);
      expect(face.modelsUrl).toBe(models);
      if (id === 'opencode-go') {
        expect(face.baseUrlTemplate).toContain('/inference/go/');
        expect(face.modelsUrl).toContain('/inference/go/');
      }
      expect(validatePresetBase(preset, protocol, base).ok).toBe(true);
      expect(validatePresetBase(preset, protocol, base.replace('https:', 'http:')).ok).toBe(false);
      expect(preset.authDefault[protocol]).toBe(auth);
      if (protocol === 'gemini') expect(face.authMode).toBe('x-goog-api-key');
      const auto = resolvePresetAuth(preset, protocol, 'auto');
      if (auth === 'unknown') {
        expect(auto.ok).toBe(false);
        expect(resolvePresetAuth(preset, protocol, 'x-api-key')).toEqual({ ok: true, auth: 'x-api-key' });
      } else {
        expect(auto).toEqual({ ok: true, auth });
      }
      const invalid = protocol === 'anthropic' ? 'x-goog-api-key' : 'x-api-key';
      expect(resolvePresetAuth(preset, protocol, invalid).ok).toBe(false);
    }
  });
}

test('百炼订阅版仍需手动选择 Anthropic 认证', () => {
  const plan = getProviderPreset('bailian-token-plan')!;
  expect(plan.authDefault.anthropic).toBe('unknown');
  expect(resolvePresetAuth(plan, 'anthropic', 'auto').ok).toBe(false);
});
