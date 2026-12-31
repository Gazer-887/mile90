import { describe, expect, it } from 'vitest';
import { judgeSmartWrite, type SmartWriteCandidate } from '../../src/core/security/smart-approval.js';

const policy = { maxFileBytes: 1024, maxEditsPerTurn: 5 };

function candidate(patch: Partial<SmartWriteCandidate> = {}): SmartWriteCandidate {
  return {
    canonicalRealPath: '/workspace/src/app.ts',
    isProtectedPath: false,
    isCrossWorkspace: false,
    newSizeBytes: 100,
    currentSizeBytes: null,
    turnEditCount: 0,
    ...patch,
  };
}

describe('智能审批规则判官', () => {
  it('源码与文档白名单自动放行', () => {
    expect(judgeSmartWrite(candidate(), policy).verdict).toBe('approve');
    expect(
      judgeSmartWrite(candidate({ canonicalRealPath: '/workspace/README.md' }), policy).verdict,
    ).toBe('approve');
  });

  it('脚本、配置与锁定文件升级为人审', () => {
    for (const path of [
      '/workspace/package.json',
      '/workspace/scripts/build.sh',
      '/workspace/.github/workflows/ci.yml',
      '/workspace/Dockerfile',
      '/workspace/vite.config.ts',
      '/workspace/eslint.config.mjs',
      '/workspace/tsconfig.web.json',
      '/workspace/pnpm-lock.yaml',
      '/workspace/.eslintrc.js',
      '/workspace/.babelrc.json',
      '/workspace/.prettierrc.cjs',
      '/workspace/.devcontainer.json',
      '/workspace/project.json',
      '/workspace/.devcontainer/devcontainer.json',
      '/workspace/karma.conf.js',
      '/workspace/gatsby-config.js',
      '/workspace/.mcp.json',
      '/workspace/mcp.json',
      '/workspace/claude_desktop_config.json',
      '/workspace/README.js',
    ]) {
      const result = judgeSmartWrite(candidate({ canonicalRealPath: path }), policy);
      expect(result.verdict, path).toBe('escalate');
    }
  });

  it('凭证、越界、超尺寸与超轮次一律升级', () => {
    expect(
      judgeSmartWrite(candidate({ canonicalRealPath: '/workspace/.env' }), policy).verdict,
    ).toBe('escalate');
    expect(judgeSmartWrite(candidate({ isCrossWorkspace: true }), policy).verdict).toBe(
      'escalate',
    );
    expect(judgeSmartWrite(candidate({ newSizeBytes: 2048 }), policy).verdict).toBe('escalate');
    expect(judgeSmartWrite(candidate({ turnEditCount: 5 }), policy).verdict).toBe('escalate');
  });

  it('未知扩展名不猜，交给人', () => {
    expect(
      judgeSmartWrite(candidate({ canonicalRealPath: '/workspace/data.bin' }), policy).verdict,
    ).toBe('escalate');
  });

  it('清空已有文件一律升级为人审（哪怕是文档白名单路径）', () => {
    // 报告 §4.3 实测：把 .md 覆写成 0 字节曾被 autoApproved 放行。
    const clearDoc = judgeSmartWrite(
      candidate({ canonicalRealPath: '/workspace/TOOL-GAPS.md', newSizeBytes: 0, currentSizeBytes: 9208 }),
      policy,
    );
    expect(clearDoc.verdict).toBe('escalate');
    expect(clearDoc.reason).toContain('清空');
    // 新建空文件没有破坏性，仍按白名单处理。
    expect(
      judgeSmartWrite(
        candidate({ canonicalRealPath: '/workspace/NOTES.md', newSizeBytes: 0, currentSizeBytes: null }),
        policy,
      ).verdict,
    ).toBe('approve');
  });

  it('大幅缩水（>90% 且原文件 ≥4KiB）升级为人审，小幅删减仍放行', () => {
    // 这组用例的字节量超过默认单文件上限，单独给一个更宽的策略，只测缩水规则。
    const widePolicy = { maxFileBytes: 64 * 1024, maxEditsPerTurn: 5 };
    const shrunk = judgeSmartWrite(
      candidate({ canonicalRealPath: '/workspace/README.md', newSizeBytes: 300, currentSizeBytes: 9000 }),
      widePolicy,
    );
    expect(shrunk.verdict).toBe('escalate');
    const normalEdit = judgeSmartWrite(
      candidate({ canonicalRealPath: '/workspace/README.md', newSizeBytes: 8000, currentSizeBytes: 9000 }),
      widePolicy,
    );
    expect(normalEdit.verdict).toBe('approve');
  });
});
