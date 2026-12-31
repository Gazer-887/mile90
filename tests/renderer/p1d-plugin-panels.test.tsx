import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  buildHardwareAiPrompt,
  humanizeDiskCleanupError,
  invalidatePlanForTargetDir,
  isScanReceiptCurrent,
  normalizeDriveRoot,
  parseHardwareDashboard,
  parseQuickDrives,
  parseVoiceInstallStatus,
  parseVoiceStatus,
  PluginActionChecklistPanel,
  PLUGIN_PANEL_OPEN_EVENT,
  requestPluginPanelOpen,
  shouldRenderRawPluginMessage,
  volumeUsageLevel,
} from '../../src/renderer/src/components/plugins/PluginActionChecklistPanel';
import {
  mergeSnapshotPreservingDirtyValues,
} from '../../src/renderer/src/components/plugins/PluginConfigForm';
import type { PluginConfigField, PluginUiSlotDeclaration } from '../../src/shared/plugin';

const GIB = 1024 ** 3;

describe('P1-D 磁盘面板计划失效', () => {
  it('目标目录变化立即清空旧 planId、勾选与结果', () => {
    const next = invalidatePlanForTargetDir('D:\\work');
    expect(next).toEqual({
      targetDir: 'D:\\work',
      scan: null,
      selectedIds: [],
      result: null,
      pendingTotals: null,
      directConfirm: null,
      confirmOpen: false,
    });
  });

  it('错误文案不再泄露 scanDirectory/targetDir/planId/itemIds', () => {
    const messages = [
      humanizeDiskCleanupError('scanDirectory 需要 targetDir。'),
      humanizeDiskCleanupError('executeCleanup 需要非空 itemIds。'),
      humanizeDiskCleanupError("Error invoking remote method 'jiushililu:plugin:invoke': Error: planId 不存在"),
    ];
    for (const message of messages) {
      expect(message).not.toMatch(/scanDirectory|targetDir|planId|itemIds/);
      expect(message.length).toBeGreaterThan(0);
    }
  });

  it('盘符胶囊解析只接受本机盘符并保留可用空间', () => {
    expect(parseQuickDrives({
      ok: true,
      drives: [
        { root: 'D:\\', letter: 'D', totalBytes: 100, freeBytes: 40 },
        { root: 'not-a-drive', letter: 'X', totalBytes: 1, freeBytes: 1 },
      ],
    })).toEqual([{ root: 'D:\\', letter: 'D', totalBytes: 100, freeBytes: 40 }]);
    expect(parseQuickDrives(null)).toEqual([]);
  });
});

describe('P1-D 硬件仪表盘与语音管理面板', () => {
  it('解析卷容量元数据、语义色阈值与脱敏 AI 诊断请求', () => {
    const parsed = parseHardwareDashboard({
      sections: [
        { id: 'cpu', title: '处理器', titleKey: 'main.pluginHardwareCpu', items: [
          { key: '型号', value: '示例 CPU', labelKey: 'main.pluginHardwareModel' },
        ] },
        { id: 'smart', title: '硬盘健康快照', items: [{ key: '来源', value: '本地快照路径 C:\\secret' }] },
      ],
      storage: { volumes: [
        { deviceId: 'D:', volumeName: 'Data', totalBytes: 100 * GIB, freeBytes: 10 * GIB },
        { deviceId: 'E:', totalBytes: null, freeBytes: null },
      ] },
      cdi: { detected: false, source: null, path: null, message: '未找到', entryCount: 0 },
    });
    expect(parsed).not.toBeNull();
    expect(parsed!.volumes).toHaveLength(2);
    expect(parsed!.cdi).toMatchObject({ detected: false, entryCount: 0 });
    // 阈值口径（3.0-R7-1）：>=75% 转 tight（琥珀）、>=90% 转 critical（朱砂）。
    expect(volumeUsageLevel(74)).toBe('comfortable');
    expect(volumeUsageLevel(75)).toBe('tight');
    expect(volumeUsageLevel(89)).toBe('tight');
    expect(volumeUsageLevel(90)).toBe('critical');
    const prompt = buildHardwareAiPrompt(parsed!);
    expect(prompt).toContain('示例 CPU');
    expect(prompt).toContain('D:');
    expect(prompt).not.toContain('secret');
    expect(prompt).not.toContain('本地快照路径');
  });

  it('语音状态与下载进度按真实回执解析', () => {
    const status = parseVoiceStatus({
      installed: false,
      engineLabel: '本地离线语音',
      message: '语音模型校验未通过，需要重新下载修复',
      totalAssets: 3,
      assetStatuses: [
        { id: 'model', label: '模型', installed: false, needsRepair: true, reason: 'hash-mismatch', sizeBytes: 10 },
        { id: 'vad', label: 'VAD', installed: true, needsRepair: false, reason: 'ok', sizeBytes: 2 },
      ],
    });
    expect(status?.assetsReady).toBe(1);
    expect(status?.assetStatuses[0]).toMatchObject({ needsRepair: true, reason: 'hash-mismatch' });
    const progress = parseVoiceInstallStatus({ active: true, phase: '下载模型', pct: 42.6, bytes: 100, total: 200 });
    expect(progress).toMatchObject({ active: true, pct: 43, bytes: 100, total: 200 });
    expect(parseVoiceInstallStatus({ pct: 999 })).toMatchObject({ pct: 100 });
  });

  it('配置表单的快照合并不会覆盖用户已编辑字段', () => {
    const schema: PluginConfigField[] = [
      { key: 'stickerDir', type: 'directory', label: '目录' },
      { key: 'insertMode', type: 'select', label: '行为', options: [{ value: 'attach', label: '附件' }] },
      { key: 'token', type: 'secret', label: '密钥' },
    ];
    const merged = mergeSnapshotPreservingDirtyValues(
      schema,
      { values: { stickerDir: 'D:\\server', insertMode: 'attach' }, secretKeysSet: [] },
      { stickerDir: 'D:\\user-typed', insertMode: 'attach', token: '' },
      new Set(['stickerDir']),
    );
    expect(merged.stickerDir).toBe('D:\\user-typed');
    expect(merged.insertMode).toBe('attach');
    expect(merged.token).toBe('');
  });

  it('硬件控制台与语音模型面板可按插件路由渲染', () => {
    const slot = (pluginSlotId: string, pluginIdTitle: string, invokeMethod: string, executeMethod?: string): PluginUiSlotDeclaration => ({
      id: pluginSlotId,
      slot: 'settings.page',
      title: pluginIdTitle,
      uiKind: 'action-checklist-panel',
      invokeMethod,
      ...(executeMethod ? { executeMethod } : {}),
    });
    const hardware = renderToStaticMarkup(
      React.createElement(PluginActionChecklistPanel, {
        pluginId: 'hardware-diagnostics',
        slot: slot('hardware-live', '硬件体检控制台', 'inspect'),
      }),
    );
    expect(hardware).toContain('data-testid="hardware-dashboard-panel"');
    expect(hardware).toContain('data-testid="hardware-status-bar-toggle"');
    expect(hardware).toContain('data-testid="hardware-cdi-redetect"');
    expect(hardware).toContain('data-testid="hardware-cdi-pick"');

    const voice = renderToStaticMarkup(
      React.createElement(PluginActionChecklistPanel, {
        pluginId: 'voice-input',
        slot: slot('voice-model', '语音模型', 'status', 'install'),
      }),
    );
    expect(voice).toContain('data-testid="voice-model-panel"');
    expect(voice).toContain('data-testid="voice-model-install"');
    expect(voice).toContain('下载语音模型');
  });

  it('加载期间禁用输入，目标目录变化走失效回调', () => {
    const panelSource = fs.readFileSync(
      path.join(process.cwd(), 'src/renderer/src/components/plugins/PluginActionChecklistPanel.tsx'),
      'utf8',
    );
    expect(panelSource).toContain('onChange={(event) => handleTargetDirInput(event.target.value)}');
    expect(panelSource).toContain('invalidatePlanForTargetDir');
    expect(panelSource).toContain('disk-cleanup-stop-scan');
    expect(panelSource).toContain('disk-cleanup-space-comparison');
    expect(panelSource).toContain('hardware-clean-volume-');
    expect(panelSource).toContain('hardware-ask-ai');
    expect(panelSource).toContain('voice-model-install');
    const formSource = fs.readFileSync(
      path.join(process.cwd(), 'src/renderer/src/components/plugins/PluginConfigForm.tsx'),
      'utf8',
    );
    const disabledLoadingCount = (formSource.match(/disabled=\{loading\}/g) ?? []).length;
    expect(disabledLoadingCount).toBeGreaterThanOrEqual(6);
    expect(formSource).toContain('mergeSnapshotPreservingDirtyValues');
  });
});

describe('P1-D 插件面板回执、跨面板跳转与表情预览', () => {
  it('迟到的扫描回执在目录变更或新请求后失效', () => {
    // 目录 A 的请求（序号 1）在目录切到 B 后返回：序号与目录都必须匹配才可落盘。
    expect(isScanReceiptCurrent(1, 1, 'D:\\A', ' D:\\A ')).toBe(true);
    expect(isScanReceiptCurrent(1, 2, 'D:\\A', 'D:\\A')).toBe(false);
    expect(isScanReceiptCurrent(1, 1, 'D:\\A', 'D:\\B')).toBe(false);
    expect(isScanReceiptCurrent(2, 2, 'D:\\B', 'D:\\B')).toBe(true);

    const panelSource = fs.readFileSync(
      path.join(process.cwd(), 'src/renderer/src/components/plugins/PluginActionChecklistPanel.tsx'),
      'utf8',
    );
    expect(panelSource).toContain('scanRequestSeq');
    expect(panelSource).toContain('isScanReceiptCurrent');
    expect(panelSource).toContain('stillCurrent()');
    expect(panelSource).toContain("requestPluginPanelOpen('disk-cleanup')");
  });

  it('「清理此盘」规范化盘符并请求打开磁盘体检面板', () => {
    expect(normalizeDriveRoot('D:')).toBe('D:\\');
    expect(normalizeDriveRoot(' D:\\ ')).toBe('D:\\');
    expect(normalizeDriveRoot('')).toBe('');

    const g = globalThis as { window?: unknown; CustomEvent?: unknown };
    const originalWindow = g.window;
    const originalCustomEvent = g.CustomEvent;
    const events: Array<{ type: string; detail?: unknown }> = [];
    class FakeCustomEvent {
      readonly type: string;
      readonly detail?: unknown;
      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type;
        this.detail = init?.detail;
      }
    }
    if (typeof g.CustomEvent !== 'function') g.CustomEvent = FakeCustomEvent;
    g.window = {
      dispatchEvent: (event: { type?: string; detail?: unknown }) => {
        events.push({ type: String(event?.type ?? ''), detail: event?.detail });
        return true;
      },
    };
    try {
      expect(requestPluginPanelOpen('disk-cleanup')).toBe(true);
      expect(requestPluginPanelOpen('  ')).toBe(false);
    } finally {
      g.window = originalWindow;
      g.CustomEvent = originalCustomEvent;
    }
    expect(events).toEqual([{ type: PLUGIN_PANEL_OPEN_EVENT, detail: { pluginId: 'disk-cleanup' } }]);

    const paneSource = fs.readFileSync(
      path.join(process.cwd(), 'src/renderer/src/components/settings/PluginsPane.tsx'),
      'utf8',
    );
    expect(paneSource).toContain('PLUGIN_PANEL_OPEN_EVENT');
    expect(paneSource).toContain("setActiveTab('installed')");
    expect(paneSource).toContain('plugin-settings-');
  });

  it('非中文界面不渲染插件返回的原始中文状态串', () => {
    expect(shouldRenderRawPluginMessage('en-US', '语音模型校验未通过，需要重新下载修复')).toBe(false);
    expect(shouldRenderRawPluginMessage('en-US', 'Voice model needs download')).toBe(true);
    expect(shouldRenderRawPluginMessage('zh-CN', '语音模型校验未通过，需要重新下载修复')).toBe(true);
    expect(shouldRenderRawPluginMessage('en-US', '   ')).toBe(false);

    const panelSource = fs.readFileSync(
      path.join(process.cwd(), 'src/renderer/src/components/plugins/PluginActionChecklistPanel.tsx'),
      'utf8',
    );
    expect(panelSource).toContain('shouldRenderRawPluginMessage(getLocale(), status.message)');
  });

  it('表情面板请求缩略预览并允许重打已标注表情', () => {
    const paneSource = fs.readFileSync(
      path.join(process.cwd(), 'src/renderer/src/components/settings/PluginsPane.tsx'),
      'utf8',
    );
    expect(paneSource).toContain('includePreview: true');
    expect(paneSource).toContain('previewTruncated');
    expect(paneSource).toContain('STICKER_PREVIEW_LIMIT');
    expect(paneSource).toContain('thumbnailDataUrl');
    expect(paneSource).toContain('sticker-thumb-');
    expect(paneSource).toContain('sticker-retag-all');
    expect(paneSource).toContain('onlyUntagged: !retagAllStickers');

    const zh = fs.readFileSync(
      path.join(process.cwd(), 'src/shared/i18n/locales/zh-CN/settings-extensions.ts'),
      'utf8',
    );
    const en = fs.readFileSync(
      path.join(process.cwd(), 'src/shared/i18n/locales/en-US/settings-extensions.ts'),
      'utf8',
    );
    expect(zh).toContain('"c.plugins.retagAllStickers"');
    expect(en).toContain('"c.plugins.retagAllStickers"');
  });
});
