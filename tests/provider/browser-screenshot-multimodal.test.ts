import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProviderTurnRequest } from '../../src/core/ports.js';
import {
  executeToolCallBatch,
  modelSupportsVision,
  screenshotPart,
} from '../../src/core/provider/tool-batch-executor.js';
import { StuckDetector } from '../../src/core/provider/stuck-detector.js';
import type { ToolLoopExecutionState } from '../../src/core/provider/tools.js';

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);
const TINY_PNG_SHA256 = crypto.createHash('sha256').update(TINY_PNG).digest('hex');

const tempRoots: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-shot-mm-'));
  tempRoots.push(dir);
  return dir;
}

function makeRequest(workspaceRoot: string, overrides: Partial<ProviderTurnRequest> = {}): ProviderTurnRequest {
  return {
    sessionId: 'sess_1',
    turnId: 'turn_1',
    callId: 'call_1',
    providerId: 'openai',
    modelId: 'gpt-4o',
    workspaceRoot,
    messages: [],
    ...overrides,
  };
}

function makeToolState(): ToolLoopExecutionState {
  return {
    currentStepIndex: 0,
    fatalToolError: null,
    recordedToolCallIds: new Set(),
    toolAbortController: new AbortController(),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('browser-screenshot-multimodal (R31#4)', () => {
  it('按 supportsVision 覆盖与模型名族准确识别多模态能力', () => {
    const root = makeTempDir();
    expect(modelSupportsVision(makeRequest(root, { modelId: 'gpt-4o' }))).toBe(true);
    expect(modelSupportsVision(makeRequest(root, { modelId: 'claude-3-7-sonnet' }))).toBe(true);
    expect(modelSupportsVision(makeRequest(root, { modelId: 'gemini-2.5-pro' }))).toBe(true);
    expect(modelSupportsVision(makeRequest(root, { modelId: 'gpt-6.1-terra' }))).toBe(true);
    expect(modelSupportsVision(makeRequest(root, { modelId: 'deepseek-chat' }))).toBe(false);
    expect(modelSupportsVision(makeRequest(root, { modelId: 'gpt-4o', supportsVision: false }))).toBe(false);
    expect(modelSupportsVision(makeRequest(root, { modelId: 'deepseek-chat', supportsVision: true }))).toBe(true);
  });

  it('允许工作区外浏览器捕获目录内的真实 PNG 注入图片块，对非视觉模型跳过注入', () => {
    const root = makeTempDir();
    const workspaceDir = path.join(root, 'workspace');
    const capturesDir = path.join(root, 'data', 'browser', 'captures');
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(capturesDir, { recursive: true });

    const shotPath = path.join(capturesDir, 'browser-viewport-cap_1.png');
    fs.writeFileSync(shotPath, TINY_PNG);
    const payload = JSON.stringify({
      attachment: {
        kind: 'image',
        mimeType: 'image/png',
        path: shotPath,
        sha256: TINY_PNG_SHA256,
      },
    });

    const visionParts = screenshotPart(makeRequest(workspaceDir, { modelId: 'gpt-4o' }), 'browser_screenshot', payload);
    expect(visionParts).toEqual([
      { type: 'text', text: payload },
      { type: 'image', mimeType: 'image/png', dataBase64: TINY_PNG.toString('base64') },
    ]);

    expect(screenshotPart(makeRequest(workspaceDir, { modelId: 'deepseek-chat' }), 'browser_screenshot', payload)).toBeUndefined();
    expect(screenshotPart(makeRequest(workspaceDir, { modelId: 'gpt-4o', supportsVision: false }), 'browser_screenshot', payload)).toBeUndefined();
    expect(screenshotPart(makeRequest(workspaceDir, { modelId: 'gpt-4o' }), 'read_file', payload)).toBeUndefined();
  });

  it('拦截越界普通文件、伪造 PNG 头、SHA-256 不匹配与超限截图', () => {
    const root = makeTempDir();
    const workspaceDir = path.join(root, 'workspace');
    const capturesDir = path.join(root, 'data', 'browser', 'captures');
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(capturesDir, { recursive: true });
    const req = makeRequest(workspaceDir, { modelId: 'gpt-4o' });

    const outsideOther = path.join(root, 'secret.png');
    fs.writeFileSync(outsideOther, TINY_PNG);
    expect(
      screenshotPart(req, 'browser_screenshot', JSON.stringify({ attachment: { mimeType: 'image/png', path: outsideOther } })),
    ).toBeUndefined();

    const fakePng = path.join(capturesDir, 'browser-full-cap_fake.png');
    fs.writeFileSync(fakePng, Buffer.from('not-a-png'));
    expect(
      screenshotPart(req, 'browser_full_screenshot', JSON.stringify({ attachment: { mimeType: 'image/png', path: fakePng } })),
    ).toBeUndefined();

    const realPng = path.join(capturesDir, 'browser-viewport-cap_badhash.png');
    fs.writeFileSync(realPng, TINY_PNG);
    expect(
      screenshotPart(
        req,
        'browser_screenshot',
        JSON.stringify({ attachment: { mimeType: 'image/png', path: realPng, sha256: '0'.repeat(64) } }),
      ),
    ).toBeUndefined();

    const hugePng = path.join(capturesDir, 'browser-viewport-cap_huge.png');
    const fd = fs.openSync(hugePng, 'w');
    fs.writeSync(fd, TINY_PNG);
    fs.ftruncateSync(fd, 8 * 1024 * 1024 + 1);
    fs.closeSync(fd);
    expect(
      screenshotPart(req, 'browser_screenshot', JSON.stringify({ attachment: { mimeType: 'image/png', path: hugePng } })),
    ).toBeUndefined();

    vi.spyOn(fs, 'lstatSync').mockReturnValue({
      isSymbolicLink: () => true,
      isFile: () => false,
      size: TINY_PNG.length,
    } as fs.Stats);
    expect(
      screenshotPart(req, 'browser_screenshot', JSON.stringify({ attachment: { mimeType: 'image/png', path: realPng, sha256: TINY_PNG_SHA256 } })),
    ).toBeUndefined();
  });

  it('通过 executeToolCallBatch 真实批次路径透传截图 contentParts', async () => {
    const root = makeTempDir();
    const workspaceDir = path.join(root, 'workspace');
    const capturesDir = path.join(root, 'data', 'browser', 'captures');
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(capturesDir, { recursive: true });

    const shotPath = path.join(capturesDir, 'browser-full-cap_batch.png');
    fs.writeFileSync(shotPath, TINY_PNG);
    const toolPayload = {
      attachment: {
        id: `browser-shot-${TINY_PNG_SHA256}`,
        kind: 'image',
        mimeType: 'image/png',
        path: shotPath,
        sha256: TINY_PNG_SHA256,
      },
      notice: 'ok',
    };

    const toolState = makeToolState();
    const batch = await executeToolCallBatch({
      items: [{ id: 'tc_1', name: 'browser_full_screenshot', rawArgumentsText: '{}' }],
      toolOptions: {
        executor: async () => toolPayload,
        definitions: [{ name: 'browser_full_screenshot', description: 'shot', parameters: { type: 'object', properties: {} }, supported: true }],
        sessionId: 'sess_1',
        turnId: 'turn_1',
        turnCallId: 'call_1',
        workspaceRoot: workspaceDir,
        turnSignal: new AbortController().signal,
        state: toolState,
        maxOutputChars: 32_000,
        knownSecrets: [],
      },
      toolState,
      request: makeRequest(workspaceDir, { modelId: 'claude-3-7-sonnet' }),
      stepIndex: 0,
      signal: new AbortController().signal,
      unknownToolCounts: new Map(),
      stuckDetector: new StuckDetector(),
    });

    expect(batch.outcomes).toHaveLength(1);
    expect(batch.outcomes[0]!.contentParts).toEqual([
      { type: 'text', text: JSON.stringify(toolPayload) },
      { type: 'image', mimeType: 'image/png', dataBase64: TINY_PNG.toString('base64') },
    ]);
  });
});
