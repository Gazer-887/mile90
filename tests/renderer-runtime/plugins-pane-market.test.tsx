import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import pluginsPaneSource from '../../src/renderer/src/components/settings/PluginsPane.tsx?raw';
import type {
  JsllPackExportResult,
  JsllPackInspection,
  LocalMarketPackageItem,
  PluginSummary,
} from '../../src/shared/plugin';
import {
  InstallConfirmBody,
  MarketPackageCard,
  PackExportResultCard,
  PluginsPane,
  UninstallConfirmBody,
  filterMarketPackages,
  formatProvidesTags,
  formatShortSha256,
  trustTierBadgeMeta,
} from '../../src/renderer/src/components/settings/PluginsPane';

function makeMarketItem(overrides: Partial<LocalMarketPackageItem> = {}): LocalMarketPackageItem {
  return {
    sourceId: 'src-1',
    sourceName: '本地共享源',
    id: 'demo-bundle',
    name: '示例组合包',
    version: '1.2.0',
    kind: 'bundle',
    description: '提供代码审查技能与快捷命令',
    file: 'demo-bundle-1.2.0.jsllpack',
    packPath: 'D:/market/demo-bundle-1.2.0.jsllpack',
    sha256: 'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890',
    signed: true,
    signerKeyId: 'key-local-01',
    permissions: ['读取当前工作区只读文件'],
    trustTier: 'green',
    trustReason: '已通过可信 Ed25519 签名校验',
    revoked: false,
    revocationReason: null,
    installedVersion: null,
    updateAvailable: false,
    ...overrides,
  };
}

function makeInspection(overrides: Partial<JsllPackInspection> = {}): JsllPackInspection {
  return {
    packPath: 'D:/packs/helper-1.0.0.jsllpack',
    manifest: {
      schemaVersion: 1,
      id: 'helper-cap',
      name: '效率助手',
      version: '1.0.0',
      kind: 'capability',
      description: '提供本地效率能力',
      entry: 'index.mjs',
      permissions: ['访问本地工具目录'],
    },
    contentSha256: '11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff',
    entryCount: 4,
    totalBytes: 8192,
    signature: {
      present: true,
      valid: true,
      trustedSigner: true,
      keyId: 'ed25519-main-01',
      publicKeyPem: '-----BEGIN PUBLIC KEY-----\nTEST\n-----END PUBLIC KEY-----',
      error: null,
    },
    trustTier: 'green',
    trustReason: '签名校验通过且签名者受信任',
    revoked: false,
    revocationReason: null,
    permissions: ['访问本地工具目录'],
    providesSummary: {
      skills: true,
      rules: false,
      commands: true,
      hooks: true,
      agents: false,
      mcp: false,
    },
    hasHooksOrMcp: true,
    alreadyInstalled: false,
    installedVersion: null,
    ...overrides,
  };
}

describe('PluginsPane 纯辅助函数与静态守护', () => {
  it('trustTierBadgeMeta 正确映射绿/黄/红/吊销徽章', () => {
    const green = trustTierBadgeMeta('green');
    expect(green.tone).toBe('green');
    expect(green.label).toBe('可信签名');

    const yellow = trustTierBadgeMeta('yellow');
    expect(yellow.tone).toBe('yellow');
    expect(yellow.label).toBe('未签名');

    const red = trustTierBadgeMeta('red');
    expect(red.tone).toBe('red');
    expect(red.label).toBe('校验异常');

    const revoked = trustTierBadgeMeta('green', true);
    expect(revoked.tone).toBe('red');
    expect(revoked.label).toBe('已吊销');
  });

  it('filterMarketPackages 支持按名称、描述、ID 大小写不敏感筛选', () => {
    const items = [
      makeMarketItem({ id: 'sticker-pack', name: '表情包', description: '本地图片表情选择器' }),
      makeMarketItem({ id: 'git-helper', name: 'Git 助手', description: 'Code review workflow' }),
    ];

    expect(filterMarketPackages(items, '')).toHaveLength(2);
    expect(filterMarketPackages(items, '表情')).toHaveLength(1);
    expect(filterMarketPackages(items, 'REVIEW')).toHaveLength(1);
    expect(filterMarketPackages(items, 'sticker-pack')).toHaveLength(1);
    expect(filterMarketPackages(items, 'nonexistent')).toHaveLength(0);
  });

  it('formatProvidesTags 与 formatShortSha256 输出预期格式', () => {
    expect(
      formatProvidesTags({
        skills: true,
        rules: false,
        commands: true,
        hooks: true,
        agents: false,
        mcp: true,
      }),
    ).toEqual(['技能', '命令', '钩子', 'MCP']);

    expect(formatShortSha256('abcdef1234567890')).toBe('abcdef123456');
    expect(formatShortSha256(null)).toBe('');
  });

  it('PluginsPane.tsx 遵守禁用文案铁律并派发 jsll:plugins-changed 事件', () => {
    const stripped = pluginsPaneSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(stripped).not.toContain('本批只支持');
    expect(stripped).not.toContain('不随安装包分发');
    expect(stripped).toContain('jsll:plugins-changed');
  });
});

describe('PluginsPane 舞台市场与设置内嵌模式 SSR 渲染', () => {
  it('PluginsPane 舞台模式专注插件市场，不渲染页签切换条', () => {
    const html = renderToString(<PluginsPane surface="stage" onOpenPluginSettings={() => {}} />);
    expect(html).not.toContain('role="tablist"');
    expect(html).toContain('插件市场');
    expect(html).toContain('官方推荐');
    expect(html).toContain('本地市场');
    expect(html).toContain('管理已装插件');
  });

  it('PluginsPane 设置内嵌模式渲染已安装与导入签名两个页签及去插件市场入口', () => {
    const html = renderToString(
      <PluginsPane surface="embedded" initialTab="installed" onOpenPluginMarket={() => {}} />,
    );
    expect(html).toContain('role="tablist"');
    expect(html).toContain('已安装');
    expect(html).toContain('导入与签名');
    expect(html).toContain('去插件市场');
    expect(html).toContain('role="tabpanel"');
    expect(html).not.toContain('发现市场');
  });

  it('本地市场空态渲染目录源按钮与筛选框', () => {
    const html = renderToString(<PluginsPane initialTab="market" />);
    expect(html).toContain('添加本地目录源');
    expect(html).toContain('暂无目录');
    expect(html).toContain('按名称、描述或标识筛选');
  });

  it('导入与签名页签渲染拖拽区、路径输入框与 Ed25519 密钥管理区', () => {
    const html = renderToString(<PluginsPane surface="embedded" initialTab="import" />);
    expect(html).toContain('选择 .jsllpack 文件');
    expect(html).toContain('本机签名密钥');
    expect(html).toContain('生成签名密钥');
    expect(html).toContain('添加可信签名者');
  });

  it('MarketPackageCard 展示绿标与升级标记，并在吊销红标时禁用安装按钮', () => {
    const greenHtml = renderToString(
      <MarketPackageCard
        item={makeMarketItem({ updateAvailable: true, installedVersion: '1.0.0' })}
        busy={false}
        onInstallClick={() => {}}
      />,
    );
    expect(greenHtml).toContain('可信签名');
    expect(greenHtml).toContain('有新版本');
    expect(greenHtml).toContain('升级');
    expect(greenHtml).not.toContain('disabled=""');

    const revokedHtml = renderToString(
      <MarketPackageCard
        item={makeMarketItem({
          trustTier: 'red',
          revoked: true,
          revocationReason: '发现高危命令注入漏洞',
        })}
        busy={false}
        onInstallClick={() => {}}
      />,
    );
    expect(revokedHtml).toContain('已吊销');
    expect(revokedHtml).toContain('发现高危命令注入漏洞');
    expect(revokedHtml).toContain('disabled=""');
  });

  it('InstallConfirmBody 展示权限清单、SHA-256、能力信任与 Hook/MCP 信任勾选项', () => {
    const html = renderToString(
      <InstallConfirmBody
        inspection={makeInspection()}
        trustCapability={false}
        onTrustCapabilityChange={() => {}}
        trustBundleHooksMcp={false}
        onTrustBundleHooksMcpChange={() => {}}
      />,
    );
    expect(html).toContain('效率助手');
    expect(html).toContain('11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff');
    expect(html).toContain('访问本地工具目录');
    expect(html).toContain('信任并启用当前代码版本');
    expect(html).toContain('信任附带的钩子与 MCP 配置');
    expect(html).toContain('技能');
    expect(html).toContain('钩子');
  });

  it('UninstallConfirmBody 默认勾选保留插件配置与数据', () => {
    const plugin: PluginSummary = {
      manifest: {
        id: 'global-demo',
        name: '全局演示插件',
        version: '0.2.0',
        kind: 'bundle',
        description: '测试卸载弹窗',
      },
      dir: 'D:/data/plugins/global-demo',
      enabled: true,
      loadError: null,
      scope: 'global',
    };
    const html = renderToString(
      <UninstallConfirmBody
        plugin={plugin}
        preserveData={true}
        onPreserveDataChange={() => {}}
      />,
    );
    expect(html).toContain('全局演示插件');
    expect(html).toContain('保留插件配置与数据');
    expect(html).toContain('checked=""');
  });

  it('PackExportResultCard 展示导出路径、SHA-256 与脱敏项数量提示', () => {
    const result: JsllPackExportResult = {
      outputPath: 'D:/exports/demo-1.0.0.jsllpack',
      sha256: 'deadbeef1234',
      signed: true,
      signerKeyId: 'key-self-01',
      fileCount: 5,
      redactedItems: ['apiKey', 'data/'],
    };
    const html = renderToString(<PackExportResultCard result={result} />);
    expect(html).toContain('D:/exports/demo-1.0.0.jsllpack');
    expect(html).toContain('deadbeef1234');
    expect(html).toContain('key-self-01');
    expect(html).toContain('已自动脱敏 2 项敏感配置');
  });
});
