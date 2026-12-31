import { translate } from '../../src/shared/i18n/index';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import paneSource from '../../src/renderer/src/components/settings/McpSettingsPane.tsx?raw';
import hostSource from '../../src/renderer/src/services/mcp-host.ts?raw';
import {
  McpSettingsPane,
  serverDraftToConfig,
  type ServerDraft,
} from '../../src/renderer/src/components/settings/McpSettingsPane';

const stripComments = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const draft = (patch: Partial<ServerDraft> = {}): ServerDraft => ({
  kind: 'server',
  name: 'sample',
  transport: 'stdio',
  endpoint: 'node',
  args: '',
  values: '{}',
  loading: 'auto',
  enabled: true,
  ...patch,
});

describe('MCP 服务器设置面板', () => {
  it('源码与初始界面不含裸色值、原生确认框和英文内部术语', () => {
    const pane = stripComments(paneSource);
    const host = stripComments(hostSource);
    for (const source of [pane, host]) {
      expect(source).not.toMatch(/#[0-9a-f]{3,8}\b/i);
      expect(source).not.toContain('window.confirm');
      expect(source).not.toMatch(/System Prompt/i);
      expect(source).not.toMatch(/\bslug\b/i);
    }

    const html = renderToString(<McpSettingsPane workspaceRoot="F:/repo" />);
    expect(html).toContain('MCP 服务器');
    expect(html).toContain('正在读取服务器');
    expect(html).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });

  it('键值行忽略空行并按行序列化，缺键名与重复键在提交前拦下', () => {
    const config = serverDraftToConfig(draft({
      valueRows: [
        { id: 'v1', key: ' API_TOKEN ', value: '${API_TOKEN}' },
        { id: 'v2', key: '', value: '' },
        { id: 'v3', key: 'REGION', value: 'cn' },
      ],
      argRows: [
        { id: 'a1', key: '', value: 'server.js' },
        { id: 'a2', key: '', value: '   ' },
        { id: 'a3', key: '', value: '--port 8080' },
      ],
    }));
    expect(config).toMatchObject({
      args: ['server.js', '--port 8080'],
      env: { API_TOKEN: '${API_TOKEN}', REGION: 'cn' },
    });
    expect(() => serverDraftToConfig(draft({ valueRows: [
      { id: 'v1', key: 'A', value: '1' },
      { id: 'v2', key: '', value: '孤立值' },
    ] }))).toThrow('请填写键名');
    expect(() => serverDraftToConfig(draft({ valueRows: [
      { id: 'v1', key: 'A', value: '1' },
      { id: 'v2', key: 'A', value: '2' },
    ] }))).toThrow('键名「A」重复');
  });

  it('本地程序草稿按行拆分启动参数并去掉空行，策略与启用状态原样带过去', () => {
    const config = serverDraftToConfig(draft({
      endpoint: ' node ',
      args: 'server.js\r\n\n  --port 8080  \n',
      values: '{"API_TOKEN":"${API_TOKEN}"}',
      loading: 'always-deferred',
      enabled: false,
    }));
    expect(config).toEqual({
      enabled: false,
      loading: 'always-deferred',
      type: 'stdio',
      command: 'node',
      args: ['server.js', '  --port 8080  '],
      env: { API_TOKEN: '${API_TOKEN}' },
    });
  });

  it('网络服务器草稿保留网址与请求头，连接方式变化时结构跟着变', () => {
    const config = serverDraftToConfig(draft({
      transport: 'sse',
      endpoint: ' https://example.invalid/sse ',
      values: '{"Authorization":"Bearer ${SECRET:x}"}',
    }));
    expect(config).toEqual({
      enabled: true,
      loading: 'auto',
      type: 'sse',
      url: 'https://example.invalid/sse',
      headers: { Authorization: 'Bearer ${SECRET:x}' },
    });
  });

  it('名称、空地址和格式错误的变量都用中文说明原因', () => {
    expect(() => serverDraftToConfig(draft({ name: '中 文' }))).toThrow(/服务器名称/);
    expect(() => serverDraftToConfig(draft({ endpoint: '   ' }))).toThrow(/请填写启动程序/);
    expect(() => serverDraftToConfig(draft({ transport: 'http', endpoint: '' }))).toThrow(/请填写服务器网址/);
    expect(() => serverDraftToConfig(draft({ values: '{bad' }))).toThrow(/有效的 JSON 对象/);
    expect(() => serverDraftToConfig(draft({ values: '["a"]' }))).toThrow(/有效的 JSON 对象/);
    expect(() => serverDraftToConfig(draft({ values: '{"A":1}' }))).toThrow(/值必须是字符串/);
  });

  it('复核修复的三处界面口径留在源码里：含明文的项目配置不能点信任、文件来源服务器说明源文件、空配置不算保存成功', () => {
    // 2026-11-24 真机验收抓到：同一文件的并行改动互相覆盖，单测全绿而界面没有生效。这里加源码门禁兜底，
    // 真实点击行为仍以 _scratch/tools/e2e-real/m65-0-mcp-fix.mjs 为准。
    const pane = stripComments(paneSource);
    const trustButton = pane.slice(pane.indexOf("setConfirmation({ kind: 'trust', file })") - 200,
      pane.indexOf("setConfirmation({ kind: 'trust', file })"));
    expect(trustButton).toContain('file.secretCount > 0');
    expect(pane).toContain("t('settings.c.mcp.editOrRemoveItInThe')");
    expect(translate('zh-CN', 'settings.c.mcp.editOrRemoveItInThe')).toContain('需要在源文件中修改或删除');
    expect(pane).toContain('server.sourcePath');
    expect(pane).toContain("t('settings.c.mcp.thisConfigurationContainsNoServersTo')");
    expect(translate('zh-CN', 'settings.c.mcp.thisConfigurationContainsNoServersTo')).toContain('配置里没有可导入的服务器');
  });
});
