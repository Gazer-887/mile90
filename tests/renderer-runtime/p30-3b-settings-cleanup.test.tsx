import { describe, expect, it } from 'vitest';
import {
  buildImportPreview,
  buildImportSavePlan,
  buildImportedMemoryCandidate,
  classifyImportCandidateOffline,
  IMPORT_PROFILE_VALUE_MAX_CHARS,
  parseGenericText,
} from '@shared/memory/import-parser';
import { chunkForClassify } from '@renderer/components/settings/MemoryImportCard';
import { sanitizeSettings } from '@renderer/services/host-bridge';
import {
  createPresetProfile,
  normalizeImportedProfiles,
  OFFICIAL_PRESET_META,
} from '@renderer/components/settings/sections/ExternalCliSettingsPane';
import { protocolSupportLabel } from '@renderer/components/settings/ProviderDraft';
import { shouldRefreshMemberSessionOnEvent } from '@renderer/components/team/TeamMemberSessionView';
import type { RunEvent } from '@shared/contracts';

describe('P30-3B 设置清债与全站文案回归', () => {
  it('3.0-R3-1：无 rolePreset 的外部 CLI 档案经 sanitizeSettings 与导入校验均完整保留，老配置向后兼容', () => {
    const presetProfile = createPresetProfile(OFFICIAL_PRESET_META[0]!, true);
    expect(presetProfile.rolePreset).toBeUndefined();

    const sanitized = sanitizeSettings({
      externalCli: {
        enabled: true,
        defaultMode: 'read_only',
        maxConcurrentTasks: 3,
        outboundRedaction: true,
        stripHostCredentials: true,
        profiles: [
          {
            id: 'no_role_cli',
            name: 'No Role CLI',
            executable: 'my-cli',
            extraArgs: [],
            supportsResume: true,
            envAllowlist: [],
            enabled: true,
            notes: '用于审稿或临时脚本',
          },
          {
            id: 'legacy_role_cli',
            name: 'Legacy CLI',
            executable: 'old-cli',
            rolePreset: 'reviewer',
            extraArgs: [],
            supportsResume: false,
            envAllowlist: [],
            enabled: true,
          },
        ],
      },
    });
    expect(sanitized.externalCli?.profiles).toHaveLength(2);
    expect(sanitized.externalCli?.profiles[0]?.id).toBe('no_role_cli');
    expect(sanitized.externalCli?.profiles[0]?.notes).toBe('用于审稿或临时脚本');
    expect(sanitized.externalCli?.profiles[1]?.rolePreset).toBe('reviewer');

    const imported = normalizeImportedProfiles([{ name: 'Fresh CLI', executable: 'fresh-cli', notes: '自由备注' }]);
    expect(imported[0]?.rolePreset).toBeUndefined();
    expect(imported[0]?.notes).toBe('自由备注');
  });

  it('3.0-R3-2：记忆搬家离线预分类 0 Token 分流（profile 走 memorySaveProfile、project 缺 ID 硬拦截、作用域去重）', () => {
    const raw = [
      '请叫我 Alice，平时喜欢简短直给的中文回复风格。',
      '每次修改冻结文件前必须先核对审批规则与避坑规范。',
      '2026-12-08 完成了 Wave 1 三包复盘与合并。',
      '本地工作区位于 C:/DemoRepo-Work，Node 版本 24。',
    ].join('\n\n');
    const parsed = parseGenericText(raw);
    expect(parsed.candidates).toHaveLength(4);

    const preview = buildImportPreview(
      parsed.candidates,
      [
        {
          title: '本地工作区位于 C:/DemoRepo-Work，Node 版本 24。',
          body: '本地工作区位于 C:/DemoRepo-Work，Node 版本 24。',
          scope: 'project',
          projectId: 'proj_other',
        },
      ],
      { defaultScope: 'global' },
    );
    // 同文但不同 scope（project vs global）不误判为重复
    expect(preview.items[3]?.duplicate).toBe(false);
    expect(preview.items[0]?.suggestedCategory).toBe('profile');
    expect(preview.items[1]?.suggestedCategory).toBe('playbook');
    expect(preview.items[2]?.suggestedCategory).toBe('episode');
    expect(preview.items[3]?.suggestedCategory).toBe('fact');

    const allKeys = preview.items.map((item) => item.candidate.key);
    const plan = buildImportSavePlan(preview.items, allKeys);
    expect(plan.profiles).toHaveLength(1);
    expect(plan.profiles[0]?.input.category).toBe('identity');
    expect(plan.entries.map((entry) => entry.input.layer)).toEqual(['playbook', 'episode', 'fact']);

    // 拦截 scope='project' && !projectId 非法组合
    const firstKey = preview.items[0]!.candidate.key;
    expect(() =>
      buildImportSavePlan(preview.items, [firstKey], {
        [firstKey]: { scope: 'project', projectId: null },
      }),
    ).toThrow(/缺少所属项目/);

    // 单测离线分类器
    expect(classifyImportCandidateOffline({ title: '不要用冗长客套话', body: '回复尽量直给' }).category).toBe('profile');
  });

  it('3.0-R3-2：智能归类按宿主 80 条上限分批，超长画像正文显式拦截而不是让整批导入被入参校验打断', () => {
    const chunks = chunkForClassify(Array.from({ length: 200 }, (_, index) => index));
    expect(chunks.map((chunk) => chunk.length)).toEqual([80, 80, 40]);
    expect(chunks.flat()).toHaveLength(200);
    expect(chunks.every((chunk) => chunk.length <= 80)).toBe(true);

    // 画像取值上限比记忆正文短：超长内容必须报错指路，不能静默截断或悄悄降级。
    const longBody = '我的偏好：' + '喜欢直给'.repeat(IMPORT_PROFILE_VALUE_MAX_CHARS);
    const longCandidate = buildImportedMemoryCandidate('generic', longBody);
    const longPreview = buildImportPreview([longCandidate], [], { defaultScope: 'global' });
    const longKey = longPreview.items[0]!.candidate.key;
    expect(longPreview.items[0]?.suggestedCategory).toBe('profile');
    expect(() => buildImportSavePlan(longPreview.items, [longKey])).toThrow(/超过 8000 字上限/);

    // 同一批改成事实层就照常入库：拦截只针对画像这一条路。
    const asFact = buildImportSavePlan(longPreview.items, [longKey], { [longKey]: { category: 'fact' } });
    expect(asFact.profiles).toHaveLength(0);
    expect(asFact.entries).toHaveLength(1);
  });

  it('3.0-R3-3：四协议可读名称不出现 O / R / A 单字母', () => {
    const label = protocolSupportLabel([
      { protocol: 'gemini' },
      { protocol: 'anthropic' },
      { protocol: 'openai-responses' },
      { protocol: 'openai-compatible' },
    ]);
    expect(label).toBe('OpenAI / Responses / Anthropic / Gemini');
    expect(label).not.toContain('O / R / A');
  });

  it('3.0-SWM-9④：TeamMemberSessionView 对高频 message.delta 不触发全量 getSession，仅结构性/终态事件刷新', () => {
    const deltaEvent = {
      type: 'message.delta',
      sessionId: 'sess_m1',
      turnId: 'turn_1',
      messageId: 'msg_1',
      delta: 'hello',
    } as unknown as RunEvent;
    const completedEvent = {
      type: 'turn.completed',
      sessionId: 'sess_m1',
      turnId: 'turn_1',
    } as unknown as RunEvent;
    const fileChangedEvent = {
      type: 'file.changed',
      sessionId: 'sess_m1',
    } as unknown as RunEvent;

    expect(shouldRefreshMemberSessionOnEvent(deltaEvent)).toBe(false);
    expect(shouldRefreshMemberSessionOnEvent(completedEvent)).toBe(true);
    expect(shouldRefreshMemberSessionOnEvent(fileChangedEvent)).toBe(true);

    // 用量与模型切换不做内存投影：不回拉会让头部 token 数与模型标签整轮冻结。
    const usageEvent = { type: 'usage.recorded', sessionId: 'sess_m1' } as unknown as RunEvent;
    const modelSwitchedEvent = { type: 'turn.model_switched', sessionId: 'sess_m1' } as unknown as RunEvent;
    expect(shouldRefreshMemberSessionOnEvent(usageEvent)).toBe(true);
    expect(shouldRefreshMemberSessionOnEvent(modelSwitchedEvent)).toBe(true);
  });
});
