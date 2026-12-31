import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { findElements, mountReactTree } from './plan18-stage2-ui-harness';
import { ApprovalBanner } from '../../src/renderer/src/components/chat/ApprovalBanner';
import {
  isApprovalDeniedTurn,
  isToolMessageApprovalDenied,
  TurnProcessSummary,
} from '../../src/renderer/src/components/chat/TimelineList';
import timelineListSource from '../../src/renderer/src/components/chat/TimelineList.tsx?raw';
import workspacePanelSource from '../../src/renderer/src/components/chat/WorkspacePanel.tsx?raw';
import {
  classifyApprovalAuditOrigin,
  type ApprovalAuditRecord,
  type ApprovalRequest,
  type Message,
  type Turn,
} from '../../src/shared/contracts';

/**
 * M6-4 遗留两处显示问题（2026-11-24）：
 * ① 人工审批被时间线标成「自动放行」——auditOnly 恒为 true，不能拿来区分；改按决定来源分组；
 * ② 审批被拒后整轮标红「执行失败 (APPROVAL_DENIED)」——拒绝是用户的决定，按「已拒绝，未执行」中性呈现。
 */
const nowIso = '2026-11-24T02:00:00.000Z';

function audit(overrides: Partial<ApprovalAuditRecord>): ApprovalAuditRecord {
  return {
    id: 'audit', approvalId: 'appr_1', sessionId: 's', turnId: 't', callId: 'c', actionDigest: 'd',
    toolName: 'write_file', actionType: 'write', normalizedPath: null, summary: '写入文件',
    decision: 'approved', decidedByProcessId: 'proc', reason: null, auditOnly: true,
    requestedAt: nowIso, decidedAt: '2026-11-24T02:00:05.000Z', ...overrides,
  };
}

function turn(overrides: Partial<Turn> = {}): Turn {
  return {
    id: 't', sessionId: 's', seq: 1, status: 'completed', providerId: null, modelId: null,
    startedAt: nowIso, endedAt: nowIso, error: null, ...overrides,
  };
}

function renderExpanded(element: React.ReactElement): string {
  const mounted = mountReactTree(element);
  try {
    const [toggle] = findElements(mounted.tree, (node) => node.type === 'button' && node.props['aria-expanded'] === false);
    expect(toggle).toBeDefined();
    (toggle!.props.onClick as () => void)();
    expect(findElements(mounted.tree, (node) => node.type === 'button' && node.props['aria-expanded'] === true)).not.toHaveLength(0);
    return renderToString(<>{mounted.tree}</>);
  } finally {
    mounted.unmount();
  }
}

describe('审批来源与拒绝呈现', () => {
  it('决定来源推导：新前缀、旧记录兼容与人工审批', () => {
    expect(classifyApprovalAuditOrigin(audit({ approvalId: 'auto_1' }))).toBe('auto');
    expect(classifyApprovalAuditOrigin(audit({ decidedByProcessId: 'hook:proc' }))).toBe('hook');
    expect(classifyApprovalAuditOrigin(audit({
      approvalId: 'appr_legacy', reason: 'full 完全访问模式自动放行', decidedAt: nowIso,
    }))).toBe('auto');
    expect(classifyApprovalAuditOrigin(audit({ reason: '生命周期钩子自动放行' }))).toBe('hook');
    expect(classifyApprovalAuditOrigin(audit({}))).toBe('manual');
    // 人工批准即使理由里写了「自动放行」字样，只要请求与决定不是同一刻，也不误判为自动
    expect(classifyApprovalAuditOrigin(audit({ reason: '请以后自动放行这类操作' }))).toBe('manual');
    expect(classifyApprovalAuditOrigin(audit({ decision: 'pending', decidedAt: null }))).toBe('manual');
  });

  it('时间线摘要：人工审批、规则自动放行、钩子决定分开计数与标注', () => {
    const html = renderExpanded(
      <TurnProcessSummary
        turn={turn({ status: 'failed', error: { code: 'INTERNAL_ERROR', message: '展开以便检查条目', recoverable: true, detail: null } })}
        toolMessages={[]}
        fileChanges={[]}
        approvalAudits={[
          audit({ id: 'a1', summary: '人工批准的写入' }),
          audit({ id: 'a2', approvalId: 'auto_2', summary: '规则放行的读取', decidedAt: nowIso }),
          audit({ id: 'a3', decidedByProcessId: 'hook:p', summary: '钩子放行的命令' }),
          audit({ id: 'a4', decidedByProcessId: 'hook:p', decision: 'denied', summary: '钩子拦下的命令' }),
        ]}
        onOpenFileDiff={() => {}}
      />,
    );
    expect(html).toContain('1 条审批');
    expect(html).toContain('1 条自动放行');
    expect(html).toContain('2 条钩子决定');
    // 钩子拒绝不能被标成「自动放行」，且使用警示色
    const hookDenied = html.slice(html.indexOf('钩子拦下的命令'), html.indexOf('钩子拦下的命令') + 250);
    expect(hookDenied).toContain('钩子拒绝');
    expect(hookDenied).toContain('text-[var(--status-warning)]');
    expect(hookDenied).not.toContain('自动放行');
  });

  it('跨工作区命令保留脱敏换行且操作区独立于滚动内容', () => {
    const request = {
      id: 'long-command',
      action: { actionType: 'crossWorkspace', toolName: 'run_command', command: 'private-value', cwd: 'F:/demo' },
      summary: '执行命令：echo [REDACTED]\n  echo second',
      consequence: 'shell=powershell',
      isCrossWorkspace: true,
    } as ApprovalRequest;
    const html = renderToString(<ApprovalBanner request={request} onRespond={async () => {}} />);
    expect(html).toContain('approval-details');
    expect(html).toContain('<code>echo [REDACTED]\n  echo second</code>');
    expect(html.match(/echo second/g)).toHaveLength(1);
    expect(html).not.toContain('private-value');
    expect(html).toContain('F:/demo');
    expect(html).toMatch(/approval-actions[^]*data-approval-quick="denied"[^]*data-approval-quick="approved"/);
  });

  it('MCP 审批卡参数预览采用中性色与脱敏提示，不误染 diff 红绿', () => {
    const baseRequest: ApprovalRequest = {
      id: 'appr_mcp',
      sessionId: 's',
      turnId: 't',
      callId: 'c',
      action: {
        sessionId: 's',
        turnId: 't',
        callId: 'c',
        actionType: 'exec',
        toolName: 'mcp:github:create_issue',
        normalizedPath: null,
        command: 'github.create_issue',
        args: [],
        cwd: null,
        beforeContentHash: null,
        afterContentHash: null,
        envPolicy: 'mcp',
        actionDigest: 'd',
      },
      summary: '调用外部工具 create_issue',
      consequence: '将向外部服务器发送参数\n\n---FILE_PREVIEW---\n+title: 测试\n-flag: 否\ntoken: [REDACTED]',
      isProtectedPath: false,
      isCrossWorkspace: false,
      sendsToModel: false,
      requestedAt: nowIso,
      expiresAt: nowIso,
    };
    const mcpHtml = renderToString(
      <ApprovalBanner request={baseRequest} onRespond={async () => {}} />,
    );
    expect(mcpHtml).toContain('参数预览（已脱敏）');
    const parameterClasses = [...mcpHtml.matchAll(/<div class="([^"]+)">(?:\+title: 测试|-flag: 否|token: \[REDACTED\])<\/div>/g)]
      .map((match) => match[1]);
    expect(parameterClasses).toHaveLength(3);
    for (const className of parameterClasses) {
      expect(className).toContain('text-[var(--text-secondary)]');
      expect(className).not.toMatch(/--status-(success|danger)/);
    }

    const diffHtml = renderToString(
      <ApprovalBanner
        request={{
          ...baseRequest,
          action: { ...baseRequest.action, envPolicy: 'default', actionType: 'edit', toolName: 'edit_file' },
          consequence: '修改文件\n\n---FILE_PREVIEW---\n+added\n-removed',
        }}
        onRespond={async () => {}}
      />,
    );
    expect(diffHtml).not.toContain('参数预览（已脱敏）');
    expect(diffHtml).toMatch(/<div class="[^"]*text-\[var\(--status-success\)\][^"]*">\+added<\/div>/);
    expect(diffHtml).toMatch(/<div class="[^"]*text-\[var\(--status-danger\)\][^"]*">-removed<\/div>/);
  });

  it('工具调用被拒绝时显示警示色「已拒绝」，工作台状态胶囊同步收敛', () => {
    const deniedToolMsg: Message = {
      id: 'm_tool_denied',
      sessionId: 's',
      turnId: 't',
      seq: 1,
      role: 'tool',
      content: JSON.stringify({ error: { code: 'APPROVAL_DENIED', message: '审批未通过 (denied)' } }),
      reasoning: null,
      reasoningVisible: false,
      toolName: 'write_file',
      toolCallId: 'c1',
      status: 'failed',
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    expect(isToolMessageApprovalDenied(deniedToolMsg)).toBe(true);
    expect(isToolMessageApprovalDenied({ ...deniedToolMsg, content: '审批未通过 (denied)' })).toBe(true);
    expect(isToolMessageApprovalDenied({ ...deniedToolMsg, content: 'Tool error: APPROVAL_DENIED' })).toBe(true);
    const failedTool = {
      ...deniedToolMsg,
      id: 'm_tool_failed',
      content: JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: 'Upstream output mentioned APPROVAL_DENIED' } }),
    };
    expect(isToolMessageApprovalDenied(failedTool)).toBe(false);
    expect(isToolMessageApprovalDenied({
      ...deniedToolMsg,
      content: JSON.stringify({ output: { error: { code: 'APPROVAL_DENIED', message: 'User declined' } } }),
    })).toBe(true);
    const mixedHtml = renderExpanded(
      <TurnProcessSummary turn={turn({ status: 'failed' })} toolMessages={[failedTool, deniedToolMsg]}
        fileChanges={[]} approvalAudits={[]} onOpenFileDiff={() => {}} />,
    );
    expect(mixedHtml).toContain('· 1 失败');
    expect(mixedHtml).toContain('· 1 已拒绝');

    const html = renderExpanded(
      <TurnProcessSummary
        turn={turn({ status: 'failed', error: { code: 'APPROVAL_DENIED', message: '用户拒绝', recoverable: true, detail: null } })}
        toolMessages={[deniedToolMsg]}
        fileChanges={[]}
        approvalAudits={[]}
        onOpenFileDiff={() => {}}
      />,
    );
    expect(html).toContain('· 1 已拒绝');
    expect(html).not.toContain('失败');
    expect(html).not.toContain('status-underline-failed');
    expect(html).toContain('text-[var(--status-warning)]');

    expect(workspacePanelSource).toContain("session.status === 'failed' && latestTurn !== null && isApprovalDeniedTurn(latestTurn)");
    expect(workspacePanelSource).toContain("text: t('team.approvalDenied')");
    expect(workspacePanelSource).toContain("dotClass: 'bg-[var(--status-warning)]'");
  });

  it('审批被拒的轮次不按执行失败标红', () => {
    const denied = turn({ status: 'failed', error: { code: 'APPROVAL_DENIED', message: '用户拒绝了写入', recoverable: true, detail: null } });
    const broken = turn({ status: 'failed', error: { code: 'INTERNAL_ERROR', message: '网络中断', recoverable: true, detail: null } });
    expect(isApprovalDeniedTurn(denied)).toBe(true);
    expect(isApprovalDeniedTurn(broken)).toBe(false);
    expect(isApprovalDeniedTurn(turn({ status: 'completed' }))).toBe(false);

    const deniedHtml = renderExpanded(
      <TurnProcessSummary turn={denied} toolMessages={[]} fileChanges={[]}
        approvalAudits={[audit({ decision: 'denied', summary: '被拒绝的写入' })]} onOpenFileDiff={() => {}} />,
    );
    const brokenHtml = renderToString(
      <TurnProcessSummary turn={broken} toolMessages={[]} fileChanges={[]}
        approvalAudits={[audit({})]} onOpenFileDiff={() => {}} />,
    );
    // 前提校准：真正的失败仍标红
    expect(brokenHtml).toContain('status-underline-failed');
    // 回看 P2：超时、取消的审计行仍用危险色（只有「已拒绝」改为警示色）
    const timedOutHtml = renderExpanded(
      <TurnProcessSummary turn={broken} toolMessages={[]} fileChanges={[]}
        approvalAudits={[audit({ decision: 'timedOut', summary: '超时的写入' })]} onOpenFileDiff={() => {}} />,
    );
    const timedOutRow = timedOutHtml.slice(timedOutHtml.indexOf('超时的写入'));
    expect(timedOutRow).toContain('已超时');
    expect(timedOutRow).toContain('text-[var(--status-danger)]');
    // 真实情形：被拒轮次里带着一条「已拒绝」的人工审计；展开后这条也不标红
    expect(deniedHtml).toContain('已拒绝');
    expect(deniedHtml).not.toContain('status-underline-failed');
    expect(deniedHtml).not.toContain('text-[var(--status-danger)]');
    expect(deniedHtml).toContain('text-[var(--status-warning)]');

    // 轮次级提示：拒绝分支在失败分支之前，文案为「已拒绝，未执行」
    const deniedPos = timelineListSource.indexOf('{isApprovalDeniedTurn(turn) ? (');
    const failedPos = timelineListSource.indexOf("turn.status === 'failed' ? (", deniedPos);
    expect(deniedPos).toBeGreaterThan(-1);
    expect(failedPos).toBeGreaterThan(deniedPos);
    expect(timelineListSource.slice(deniedPos, failedPos)).toContain("t('team.deniedNotRun')");
  });
});
