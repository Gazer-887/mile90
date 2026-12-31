import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { RunEvent, SessionDetail } from '../../src/shared/contracts.js';

const RENDERER_ROOT = path.resolve(process.cwd(), 'src', 'renderer');

function collectFiles(dir: string, exts: string[], out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(full, exts, out);
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

describe('renderer static compliance gates', () => {
  const sourceFiles = collectFiles(RENDERER_ROOT, ['.ts', '.tsx', '.css', '.html']);

  it('has renderer files and valid entry HTML with strict CSP', () => {
    const indexPath = path.join(RENDERER_ROOT, 'index.html');
    expect(fs.existsSync(indexPath)).toBe(true);
    const html = fs.readFileSync(indexPath, 'utf8');
    expect(html).toContain('<title>九十里路</title>');
    expect(html).toContain("default-src 'self'");
    expect(html).not.toContain('http://');
    expect(html).not.toContain('https://');
  });

  it('never uses innerHTML, dangerouslySetInnerHTML, eval, or hardcoded local drive paths', () => {
    const stripCommentsPreserveStrings = (src: string): string =>
      src.replace(
        /("(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/.*$/gm,
        (_match, literal: string | undefined) => (literal ? literal : ''),
      );
    // 反证：字符串里的 https:// 不得把同行后面的违禁调用当注释剥掉
    expect(
      stripCommentsPreserveStrings("const u = 'https://example.com'; el.innerHTML = u;"),
    ).toMatch(/\binnerHTML\b/);

    expect(sourceFiles.length).toBeGreaterThan(10);
    for (const file of sourceFiles) {
      const raw = fs.readFileSync(file, 'utf8');
      const codeOnly = stripCommentsPreserveStrings(raw);
      /**
       * 语义化（不削弱守护）：真正禁止的是**写入/读取富 HTML**。
       * 唯一豁免是「清空宿主节点」的赋值 `host.innerHTML = ''`——它不注入任何内容，
       * 是卸载第三方编辑器实例（Milkdown/ProseMirror）前的标准清理动作；
       * 一旦右侧出现非空字符串、变量或模板串，仍然原样失败。
       */
      const htmlSinkUses = codeOnly.match(/\b(inner|outer)HTML\b(?!\s*=\s*(''|"")\s*;)/g) ?? [];
      expect(htmlSinkUses, `Forbidden ${htmlSinkUses[0] ?? 'HTML sink'} in ${file}`).toEqual([]);
      expect(codeOnly, `Forbidden outerHTML in ${file}`).not.toMatch(/\bouterHTML\b/);
      expect(codeOnly, `Forbidden dangerouslySetInnerHTML in ${file}`).not.toContain(
        'dangerouslySetInnerHTML',
      );
      expect(codeOnly, `Forbidden eval in ${file}`).not.toMatch(/\beval\s*\(/);
      expect(raw, `Forbidden hardcoded F: path in ${file}`).not.toMatch(/F:[\\/]/i);
      expect(raw, `Forbidden ApiVault reference in ${file}`).not.toContain('ApiVault');
      expect(raw, `Forbidden preview review bar text in ${file}`).not.toContain('交互示例');
      expect(
        raw,
        `Missing length: prefix in Tailwind font-size utility in ${file}`,
      ).not.toMatch(/text-\[var\(--fs-/);
    }
  });

  it('defines light, dark, and custom themes with independent icon sizing in tokens.css', () => {
    const tokensCss = fs.readFileSync(
      path.join(RENDERER_ROOT, 'src', 'styles', 'tokens.css'),
      'utf8',
    );
    const appCss = fs.readFileSync(
      path.join(RENDERER_ROOT, 'src', 'styles', 'app.css'),
      'utf8',
    );
    expect(tokensCss).toContain('--user-font-size: 14px');
    expect(tokensCss).toContain('[data-theme="dark"]');
    expect(tokensCss).toContain('[data-theme="custom"]');
    expect(tokensCss).toContain('[data-reduced-motion="true"]');
    expect(tokensCss).not.toContain('[data-pack="graphite"]');
    expect(tokensCss).not.toContain('[data-pack="warm-clay"]');
    expect(tokensCss).not.toContain('--bg-island-rgb');
    expect(tokensCss).toContain('--pack-fg-muted: #6b6167;');
    expect(tokensCss).toContain('--pack-accent: #3f5359;');
    expect(tokensCss).toContain('--pack-accent: #b09ba9;');
    expect(tokensCss).toContain('--effort-huaxin-from');
    expect(tokensCss).toContain('#f3efed');
    expect(tokensCss).toContain('#111013');
    expect(tokensCss).toContain('--bg-sidebar: var(--pack-sidebar);');
    expect(tokensCss).toContain('--bg-workbench: var(--pack-workbench);');
    expect(tokensCss).toContain('#f4f0ee');
    expect(tokensCss).toContain('#f8f5f3');
    expect(tokensCss).toContain('#141317');
    expect(tokensCss).toContain('#16141a');
    expect(fs.existsSync(path.resolve(process.cwd(), 'resources', 'icon.png'))).toBe(true);
    expect(fs.existsSync(path.resolve(process.cwd(), 'resources', 'icon.ico'))).toBe(true);
    expect(appCss).toContain('.shell-pane-sidebar');
    expect(appCss).toContain('.shell-pane-main');
    expect(appCss).toContain('.shell-pane-workbench');
    expect(appCss).toContain('.shell-pane-splitter');
    expect(appCss).toContain('.icon-16');
    expect(appCss).toContain('width: 16px');
    expect(appCss).toContain('.timeline-scroll');
  });

  it('keeps TimelineList jump button slot rendered without !renderJumpButton guard', () => {
    const timelinePath = path.join(
      RENDERER_ROOT,
      'src',
      'components',
      'chat',
      'TimelineList.tsx',
    );
    const raw = fs.readFileSync(timelinePath, 'utf8');
    expect(raw).not.toContain('{!renderJumpButton');
    expect(raw).toContain('{jumpBtnNode}');
  });

  it('uses floating islands in SettingsOverlay, accurate icons across components, and status capsule without header banner', () => {
    const settingsRaw = fs.readFileSync(
      path.join(RENDERER_ROOT, 'src', 'components', 'settings', 'SettingsOverlay.tsx'),
      'utf8',
    );
    expect(settingsRaw).toContain('shell-pane-settings-nav');
    expect(settingsRaw).toContain('shell-pane-main');
    expect(settingsRaw).toContain('inset-0 z-50');
    expect(settingsRaw).toContain('data-window-controls');
    expect(settingsRaw).toContain('app-canvas-layer');
    expect(settingsRaw).toContain('<SettingsNavigation');
    const navigationRaw = fs.readFileSync(
      path.join(RENDERER_ROOT, 'src', 'components', 'settings', 'sections', 'SettingsNavigation.tsx'),
      'utf8',
    );
    expect(navigationRaw).toMatch(/['"]?models['"]?:\s*<Box\b/);
    const appearanceRaw = fs.readFileSync(
      path.join(RENDERER_ROOT, 'src', 'components', 'settings', 'sections', 'AppearanceSettingsPane.tsx'), 'utf8',
    );
    expect(appearanceRaw).toContain('<Chip');
    expect(appearanceRaw).toContain('selected={!ct.autoThemeFromWallpaper && effectiveAccent.toLowerCase() === hex.toLowerCase()}');
    expect(appearanceRaw).toContain('spellCheck={false}');

    const timelineRaw = fs.readFileSync(
      path.join(RENDERER_ROOT, 'src', 'components', 'chat', 'TimelineList.tsx'),
      'utf8',
    );
    for (const iconName of [
      'FileText',
      'FilePenLine',
      'Search',
      'Wrench',
      'ShieldCheck',
      'ShieldX',
      'Clock',
    ]) {
      expect(timelineRaw).toContain(iconName);
    }

    const appRaw = fs.readFileSync(path.join(RENDERER_ROOT, 'src', 'App.tsx'), 'utf8');
    expect(appRaw).not.toContain('<WorkspacePanel');
    expect(appRaw).toContain('p-0 gap-0');
    expect(appRaw).toContain('shell-pane-main');
    expect(appRaw).toContain('shell-pane-splitter');

    /**
     * 输入台重构：顶栏旧大胶囊退休，状态与 11 项功能迁到输入台上栏双轨。
     * 语义断言（不削弱守护）：顶栏不再挂胶囊，输入台上栏必须真接上双轨与团队浮层。
     */
    const chatHeaderRaw = fs.readFileSync(
      path.join(RENDERER_ROOT, 'src', 'components', 'chat', 'ChatHeader.tsx'),
      'utf8',
    );
    expect(chatHeaderRaw).not.toContain('<WorkspaceStatusCapsule');
    const sideRaw = fs.readFileSync(path.join(RENDERER_ROOT, 'src', 'components', 'chat', 'SideConversationPanel.tsx'), 'utf8');
    expect(sideRaw).not.toContain('<WorkspaceStatusCapsule');
    expect(sideRaw).toContain('onSendQueuedNow=');
    expect(sideRaw).toContain('onOpenAttachment=');
    expect(sideRaw).toContain('<HardwareStatusChip');

    const composerRaw = fs.readFileSync(
      path.join(RENDERER_ROOT, 'src', 'components', 'chat', 'Composer.tsx'),
      'utf8',
    );
    expect(composerRaw).toContain('<ComposerQueueTray');
    expect(composerRaw).toContain('<ComposerVoiceButton');
    expect(composerRaw).not.toContain('VoiceInlineRecorder');
    expect(composerRaw).not.toContain('voiceInlineOpen');
    expect(composerRaw).toContain('shouldEnableQueueSend({');

    const composerWorkBarRaw = fs.readFileSync(
      path.join(RENDERER_ROOT, 'src', 'components', 'chat', 'ComposerWorkBar.tsx'),
      'utf8',
    );
    expect(composerWorkBarRaw).toContain('<ComposerTwinRail');
    // 兜底轮次必须是 20（与核心 DEFAULT_GOAL_MAX_ROUNDS 同值），不再自说 10 轮。
    const twinModelRaw = fs.readFileSync(
      path.join(RENDERER_ROOT, 'src', 'components', 'chat', 'composer-twin-rail.ts'),
      'utf8',
    );
    expect(twinModelRaw).toContain('COMPOSER_GOAL_FALLBACK_MAX_ROUNDS = 20');

    const queueTrayRaw = fs.readFileSync(
      path.join(RENDERER_ROOT, 'src', 'components', 'chat', 'ComposerQueueTray.tsx'),
      'utf8',
    );
    expect(queueTrayRaw).toContain('data-composer-queue-tray');
    expect(queueTrayRaw).toContain('data-queued-send-now');

    const twinRailRaw = fs.readFileSync(
      path.join(RENDERER_ROOT, 'src', 'components', 'chat', 'ComposerTwinRail.tsx'),
      'utf8',
    );
    // 11 项旧胶囊功能必须落在上栏浮层里：待办 / 变更与资料 / 团队与子代理 / 授权记录。
    expect(twinRailRaw).toContain('StatusCapsuleSections');
    expect(twinRailRaw).toContain("controller.isOpen('todos')");
    expect(twinRailRaw).toContain("controller.isOpen('team')");
    expect(twinRailRaw).toContain('team.auditCount');

    const twinRailTeamRaw = fs.readFileSync(
      path.join(RENDERER_ROOT, 'src', 'components', 'chat', 'ComposerTwinRailTeam.tsx'),
      'utf8',
    );
    expect(twinRailTeamRaw).toContain('useMemberPendingApprovals');
    expect(twinRailTeamRaw).toContain('SubagentCapsuleSection');
    expect(twinRailTeamRaw).toContain('confirmDisband');

    // 底栏三等分 + 硬件段：关闭硬件芯片时退化为两段（段数由 hardwareSlot 决定）。
    const usageBarRaw = fs.readFileSync(
      path.join(RENDERER_ROOT, 'src', 'components', 'chat', 'UsageBar.tsx'),
      'utf8',
    );
    expect(usageBarRaw).toContain('composer-metrics-seg');
    expect(usageBarRaw).toContain('hardwareSlot');
    expect(usageBarRaw).toContain('data-compaction-status="true"');

    const hardwareIconComponents = new Set([
      'src/components/chat/HardwareStatusChip.tsx',
      'src/components/plugins/PluginIconBadge.tsx',
      'src/components/plugins/PluginSlotRenderer.tsx',
    ].map((file) => path.join(RENDERER_ROOT, file)));
    for (const file of sourceFiles) {
      if (!file.endsWith('.tsx')) continue;
      const raw = fs.readFileSync(file, 'utf8');
      if (!hardwareIconComponents.has(file)) {
        expect(raw, `Legacy Cpu icon in ${file}`).not.toMatch(/\bCpu\b/);
      }
      expect(raw, `Legacy GitCompare icon in ${file}`).not.toMatch(/\bGitCompare\b/);
      expect(raw, `Legacy LayoutList icon in ${file}`).not.toMatch(/\bLayoutList\b/);
    }
  });
});

describe('renderer runtime pure helpers', () => {
  it('formats null as em-dash and zero as 0', async () => {
    const formatUrl = pathToFileURL(
      path.join(RENDERER_ROOT, 'src', 'utils', 'format.ts'),
    ).href;
    const mod = (await import(/* @vite-ignore */ formatUrl)) as {
      formatCount: (v: number | null | undefined) => string;
      formatCompactCount: (v: number | null | undefined) => string;
      formatRate: (v: number | null | undefined) => string;
      formatPercent: (v: number | null | undefined) => string;
      getContrastForeground: (hex: string) => string;
    };

    expect(mod.formatCount(null)).toBe('—');
    expect(mod.formatCount(undefined)).toBe('—');
    expect(mod.formatCount(0)).toBe('0');
    expect(mod.formatCount(12345)).toBe('12,345');

    expect(mod.formatCompactCount(null)).toBe('—');
    expect(mod.formatCompactCount(0)).toBe('0');
    expect(mod.formatCompactCount(2400)).toBe('2.4k');

    expect(mod.formatRate(null)).toBe('—');
    expect(mod.formatRate(0)).toBe('0 tok/s');
    expect(mod.formatRate(42.3)).toBe('42 tok/s');

    expect(mod.formatPercent(null)).toBe('—');
    expect(mod.formatPercent(0)).toBe('0%');
    expect(mod.formatPercent(0.75)).toBe('75%');

    expect(mod.getContrastForeground('#111827')).toBe('#ffffff');
    expect(mod.getContrastForeground('#ffffff')).toBe('#111827');
  });

  it('merges streaming message.delta and message.completed into SessionDetail', async () => {
    const eventsUrl = pathToFileURL(
      path.join(RENDERER_ROOT, 'src', 'utils', 'events.ts'),
    ).href;
    const mod = (await import(/* @vite-ignore */ eventsUrl)) as {
      applyRunEventToDetail: (detail: SessionDetail, event: RunEvent) => SessionDetail;
    };

    const baseDetail: SessionDetail = {
      session: {
        id: 'sess_1',
        projectId: null,
        title: '测试会话',
        workspaceRoot: '/tmp/ws',
        status: 'idle',
        permissionMode: 'ask',
        activeTurnId: null,
        draftText: '',
        draftUpdatedAt: null,
        kind: 'main',
        parentSessionId: null,
        providerId: null,
        modelId: null,
        workMode: 'chat',
        archivedAt: null,
        pinnedAt: null,
        starredAt: null,
        sectionId: null,
        deletedAt: null,
        createdAt: '2026-11-13T00:00:00.000Z',
        updatedAt: '2026-11-13T00:00:00.000Z',
      },
      turns: [],
      messages: [],
      events: [],
      fileChanges: [],
      approvalAudits: [],
      todos: [],
      goal: null,
      genuiPanels: [],
      queuedMessages: [],
      queuePaused: null,
      messageFeedback: {},
      usage: {
        sessionId: 'sess_1',
        total: {
          callCount: 0,
          inputTokens: null,
          outputTokens: null,
          cacheReadTokens: null,
          cacheWriteTokens: null,
          reasoningTokens: null,
          totalTokens: null,
          cacheHitRate: null,
        },
        main: {
          callCount: 0,
          inputTokens: null,
          outputTokens: null,
          cacheReadTokens: null,
          cacheWriteTokens: null,
          reasoningTokens: null,
          totalTokens: null,
          cacheHitRate: null,
        },
        auxiliary: {
          callCount: 0,
          inputTokens: null,
          outputTokens: null,
          cacheReadTokens: null,
          cacheWriteTokens: null,
          reasoningTokens: null,
          totalTokens: null,
          cacheHitRate: null,
        },
        latestMainTokensPerSecond: null,
        averageMainTokensPerSecond: null,
        contextWindow: {
          modelId: null,
          providerId: null,
          usedTokens: null,
          maxTokens: null,
          utilizationRatio: null,
          cacheReadTokens: null,
          uncachedInputTokens: null,
        },
        byTurn: {},
      },
    };

    const delta1: RunEvent<'message.delta'> = {
      id: 'e1',
      seq: 1,
      sessionId: 'sess_1',
      turnId: 'turn_1',
      callId: 'call_1',
      owner: { kind: 'main', id: 'call_1', label: null },
      type: 'message.delta',
      payload: {
        messageId: 'msg_1',
        role: 'assistant',
        contentDelta: null,
        reasoningDelta: '先分析',
      },
      createdAt: '2026-11-13T00:00:01.000Z',
    };
    const delta2: RunEvent<'message.delta'> = {
      ...delta1,
      id: 'e2',
      seq: 2,
      payload: {
        messageId: 'msg_1',
        role: 'assistant',
        contentDelta: '答案',
        reasoningDelta: null,
      },
    };
    const completed: RunEvent<'message.completed'> = {
      id: 'e3',
      seq: 3,
      sessionId: 'sess_1',
      turnId: 'turn_1',
      callId: 'call_1',
      owner: { kind: 'main', id: 'call_1', label: null },
      type: 'message.completed',
      payload: {
        message: {
          id: 'msg_1',
          sessionId: 'sess_1',
          turnId: 'turn_1',
          seq: 1,
          role: 'assistant',
          content: '最终答案',
          reasoning: '先分析',
          reasoningVisible: true,
          toolCallId: null,
          toolName: null,
          status: 'completed',
          createdAt: '2026-11-13T00:00:01.000Z',
          updatedAt: '2026-11-13T00:00:02.000Z',
        },
      },
      createdAt: '2026-11-13T00:00:02.000Z',
    };

    let next = mod.applyRunEventToDetail(baseDetail, delta1);
    next = mod.applyRunEventToDetail(next, delta2);
    expect(next.messages).toHaveLength(1);
    expect(next.messages[0]?.reasoning).toBe('先分析');
    expect(next.messages[0]?.content).toBe('答案');
    expect(next.messages[0]?.status).toBe('running');

    next = mod.applyRunEventToDetail(next, completed);
    expect(next.messages).toHaveLength(1);
    expect(next.messages[0]?.content).toBe('最终答案');
    expect(next.messages[0]?.status).toBe('completed');

    const compaction: RunEvent<'session.compaction_changed'> = {
      id: 'e4', seq: 0, sessionId: 'sess_1', turnId: null, callId: null,
      owner: { kind: 'system', id: 'compact', label: null }, type: 'session.compaction_changed',
      payload: { sessionId: 'sess_1', prunedToolCount: 2, prunedTokens: 20_000, shadowReady: true, shadowPending: false },
      createdAt: '2026-11-13T00:00:03.000Z',
    };
    next = mod.applyRunEventToDetail(next, compaction);
    expect(next.compaction?.shadowReady).toBe(true);
    expect(next.compaction?.prunedToolCount).toBe(2);
  });

  it('approval validity: expired cards become read-only notices, never clickable ghosts', async () => {
    const approvalUrl = pathToFileURL(
      path.join(RENDERER_ROOT, 'src', 'utils', 'approval.ts'),
    ).href;
    const mod = (await import(/* @vite-ignore */ approvalUrl)) as {
      isApprovalExpired: (r: { expiresAt: string }, nowMs: number) => boolean;
      partitionApprovals: (
        reqs: Array<{ id: string; expiresAt: string }>,
        nowMs: number,
      ) => { active: Array<{ id: string }>; expired: Array<{ id: string }> };
      collectApprovalNotices: (
        expired: Array<{ id: string; action: { toolName: string }; summary: string }>,
        audits: Array<{
          id: string;
          approvalId: string;
          decision: string;
          toolName: string;
          summary: string;
        }>,
        activeIds: ReadonlySet<string>,
      ) => Array<{
        key: string;
        approvalId: string;
        toolName: string;
        summary: string;
        reason: string;
      }>;
    };

    const now = Date.parse('2026-11-14T00:00:00.000Z');
    const live = { id: 'appr_live', expiresAt: '2026-11-14T00:02:00.000Z' };
    const dead = { id: 'appr_dead', expiresAt: '2026-11-13T23:59:00.000Z' };

    expect(mod.isApprovalExpired(live, now)).toBe(false);
    expect(mod.isApprovalExpired(dead, now)).toBe(true);
    // 有效期无法解析时按 fail-closed 视为已过期，不渲染可点击的幽灵审批卡
    expect(mod.isApprovalExpired({ expiresAt: 'not-a-date' }, now)).toBe(true);

    const { active, expired } = mod.partitionApprovals([live, dead], now);
    expect(active.map((r) => r.id)).toEqual(['appr_live']);
    expect(expired.map((r) => r.id)).toEqual(['appr_dead']);

    // 过期请求 + 仍 pending 但已无可点卡片的审计 → 去重后的只读提示；
    // 仍有可点卡片的请求、已批准的审计都不出提示。
    const notices = mod.collectApprovalNotices(
      [{ id: 'appr_dead', action: { toolName: 'write_file' }, summary: '写入 a.txt' }],
      [
        { id: 'audit_1', approvalId: 'appr_dead', decision: 'pending', toolName: 'write_file', summary: '写入 a.txt' },
        { id: 'audit_2', approvalId: 'appr_live', decision: 'pending', toolName: 'edit_file', summary: '编辑 b.txt' },
        { id: 'audit_3', approvalId: 'appr_gone', decision: 'pending', toolName: 'edit_file', summary: '编辑 c.txt' },
        { id: 'audit_4', approvalId: 'appr_done', decision: 'approved', toolName: 'edit_file', summary: '已批准' },
      ],
      new Set(['appr_live']),
    );
    expect(notices.map((n) => n.approvalId).sort()).toEqual(['appr_dead', 'appr_gone']);
    expect(notices.find((n) => n.approvalId === 'appr_dead')?.reason).toBe('expired');
    expect(notices.find((n) => n.approvalId === 'appr_gone')?.reason).toBe('unconfirmed');
  });

  it('migrates legacy theme="custom" and supports >= 2.7MB background data URLs', async () => {
    const bridgeUrl = pathToFileURL(
      path.join(RENDERER_ROOT, 'src', 'services', 'host-bridge.ts'),
    ).href;
    const mod = (await import(/* @vite-ignore */ bridgeUrl)) as {
      MAX_BACKGROUND_DATA_URL_LENGTH: number;
      isAllowedBackgroundImageUrl: (url: unknown) => boolean;
      sanitizeSettings: (raw: unknown) => {
        theme: string;
        customTheme: {
          enabled: boolean;
          backgroundImageUrl: string | null;
        };
      };
    };

    expect(mod.MAX_BACKGROUND_DATA_URL_LENGTH).toBeGreaterThanOrEqual(2_900_000);

    const largeDataUrl = `data:image/png;base64,${'A'.repeat(2_750_000)}`;
    expect(mod.isAllowedBackgroundImageUrl(largeDataUrl)).toBe(true);

    const migrated = mod.sanitizeSettings({
      theme: 'custom',
      customTheme: {
        enabled: false,
        accentColor: '#2563eb',
        backgroundImageUrl: largeDataUrl,
        overlayOpacity: 0.85,
        blurPx: 10,
        surfaceStyle: 'frosted',
      },
    });
    expect(migrated.theme).toBe('light');
    expect(migrated.customTheme.enabled).toBe(true);
    expect(migrated.customTheme.backgroundImageUrl).toBe(largeDataUrl);

    const darkDisabled = mod.sanitizeSettings({
      theme: 'dark',
      customTheme: {
        enabled: false,
      },
    });
    expect(darkDisabled.theme).toBe('dark');
    expect(darkDisabled.customTheme.enabled).toBe(false);
  });

  it('sanitizes extended CustomThemeConfig fields with defaults and bounds', async () => {
    const bridgeUrl = pathToFileURL(
      path.join(RENDERER_ROOT, 'src', 'services', 'host-bridge.ts'),
    ).href;
    const mod = (await import(/* @vite-ignore */ bridgeUrl)) as {
      sanitizeSettings: (raw: unknown) => {
        customTheme: {
          packId: string;
          accentColor: string;
          surfaceColor: string | null;
          foregroundColor: string | null;
          wallpaperPositionX: number;
          wallpaperPositionY: number;
          wallpaperZoom: number;
          autoThemeFromWallpaper: boolean;
          wallpaperVariant: string;
          overlayOpacity: number;
          blurPx: number;
          saturation: number;
          surfaceOpacity: number;
        };
      };
    };

    const defaults = mod.sanitizeSettings({});
    expect(defaults.customTheme.packId).toBe('neutral');
    expect(defaults.customTheme.surfaceColor).toBeNull();
    expect(defaults.customTheme.foregroundColor).toBeNull();
    expect(defaults.customTheme.wallpaperPositionX).toBe(50);
    expect(defaults.customTheme.wallpaperPositionY).toBe(50);
    expect(defaults.customTheme.wallpaperZoom).toBe(1);
    expect(defaults.customTheme.autoThemeFromWallpaper).toBe(false);
    expect(defaults.customTheme.wallpaperVariant).toBe('balanced');
    expect(defaults.customTheme.saturation).toBe(100);
    expect(defaults.customTheme.surfaceOpacity).toBe(0.45);

    const clamped = mod.sanitizeSettings({
      customTheme: {
        packId: 'invalid-pack',
        accentColor: 'not-a-hex',
        surfaceColor: '#FAFAFA',
        foregroundColor: 'rgb(0,0,0)',
        wallpaperPositionX: -20,
        wallpaperPositionY: 160,
        wallpaperZoom: 12,
        autoThemeFromWallpaper: true,
        wallpaperVariant: 'unknown',
        overlayOpacity: -0.2,
        blurPx: 99,
        saturation: 300,
        surfaceOpacity: -1,
      },
    });
    expect(clamped.customTheme.packId).toBe('neutral');
    expect(clamped.customTheme.accentColor).toBe('#3f5359');
    expect(clamped.customTheme.surfaceColor).toBe('#fafafa');
    expect(clamped.customTheme.foregroundColor).toBeNull();
    expect(clamped.customTheme.wallpaperPositionX).toBe(0);
    expect(clamped.customTheme.wallpaperPositionY).toBe(100);
    expect(clamped.customTheme.wallpaperZoom).toBe(10);
    expect(clamped.customTheme.autoThemeFromWallpaper).toBe(true);
    expect(clamped.customTheme.wallpaperVariant).toBe('balanced');
    expect(clamped.customTheme.overlayOpacity).toBe(0);
    expect(clamped.customTheme.blurPx).toBe(30);
    expect(clamped.customTheme.saturation).toBe(140);
    expect(clamped.customTheme.surfaceOpacity).toBe(0.45);

    const lowSaturation = mod.sanitizeSettings({
      customTheme: {
        packId: 'warm-clay',
        wallpaperVariant: 'vibrant',
        overlayOpacity: 2,
        blurPx: -5,
        saturation: 10,
        surfaceOpacity: 2,
        wallpaperZoom: 0.4,
      },
    });
    expect(lowSaturation.customTheme.packId).toBe('neutral');
    expect(lowSaturation.customTheme.wallpaperVariant).toBe('vibrant');
    expect(lowSaturation.customTheme.overlayOpacity).toBe(0.95);
    expect(lowSaturation.customTheme.blurPx).toBe(0);
    expect(lowSaturation.customTheme.saturation).toBe(40);
    expect(lowSaturation.customTheme.surfaceOpacity).toBe(1);
    expect(lowSaturation.customTheme.wallpaperZoom).toBe(1);
  });

  it('derives contrast-safe palettes from wallpaper RGB samples and validates appearance import/export', async () => {
    const wallpaperUrl = pathToFileURL(
      path.join(RENDERER_ROOT, 'src', 'utils', 'wallpaper.ts'),
    ).href;
    const mod = (await import(/* @vite-ignore */ wallpaperUrl)) as {
      contrastRatio: (a: string, b: string) => number;
      deriveThemePaletteFromRgb: (
        samples: Array<{ r: number; g: number; b: number }>,
        variant: 'neutral' | 'balanced' | 'vibrant',
        isDark: boolean,
      ) => { accentColor: string; surfaceColor: string; foregroundColor: string };
      serializeAppearanceConfig: (ct: Record<string, unknown>, theme?: string) => string;
      parseAppearanceConfig: (
        raw: string,
      ) => { ok: true; customTheme: Record<string, unknown> } | { ok: false; error: string };
    };

    const samples = [
      { r: 42, g: 98, b: 196 },
      { r: 58, g: 120, b: 224 },
      { r: 220, g: 228, b: 240 },
    ];
    for (const variant of ['neutral', 'balanced', 'vibrant'] as const) {
      for (const isDark of [false, true]) {
        const res = mod.deriveThemePaletteFromRgb(samples, variant, isDark);
        expect(res.accentColor).toMatch(/^#[0-9a-f]{6}$/);
        expect(mod.contrastRatio(res.foregroundColor, res.surfaceColor)).toBeGreaterThanOrEqual(4.5);
      }
    }

    const exported = mod.serializeAppearanceConfig(
      {
        enabled: true,
        packId: 'graphite',
        accentColor: '#2563eb',
        surfaceColor: '#f7f7f7',
        foregroundColor: '#18181b',
        backgroundImageUrl: 'data:image/png;base64,SHOULD_NOT_APPEAR',
        wallpaperPositionX: 30,
        wallpaperPositionY: 70,
        wallpaperZoom: 1.35,
        autoThemeFromWallpaper: false,
        wallpaperVariant: 'balanced',
        overlayOpacity: 0.4,
        blurPx: 12,
        saturation: 110,
        surfaceOpacity: 0.82,
        surfaceStyle: 'frosted',
      },
      'light',
    );
    expect(exported.startsWith('jsll-appearance-v1:')).toBe(true);
    expect(exported).not.toContain('SHOULD_NOT_APPEAR');

    const parsed = mod.parseAppearanceConfig(exported);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.customTheme.packId).toBe('neutral');
      expect(parsed.customTheme.wallpaperZoom).toBe(1.35);
      expect(parsed.customTheme.blurPx).toBe(12);
    }

    const badPrefix = mod.parseAppearanceConfig('{"packId":"graphite"}');
    expect(badPrefix.ok).toBe(false);

    const rejectedImage = mod.parseAppearanceConfig(
      'jsll-appearance-v1:{"backgroundImageUrl":"data:image/png;base64,AAAA"}',
    );
    expect(rejectedImage.ok).toBe(false);
  });
});
