import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'vitest';
import {
  assertAuthorizedIpcSender,
  isAllowedRendererUrl,
} from '../../src/host/ipc-security.js';
import { isCoreError } from '../../src/core/errors.js';

const rendererHtmlPath = path.resolve('out/renderer/index.html');
const allowedOriginConfig = {
  rendererHtmlPath,
  devServerUrl: undefined,
};
const RENDERER_URL = pathToFileURL(rendererHtmlPath).href;

function makeWebContents(id: number, url: string) {
  const mainFrame = { url };
  return {
    id,
    mainFrame,
    getURL: () => url,
    senderFrame: mainFrame,
  } as unknown as {
    id: number;
    mainFrame: { url: string };
    getURL(): string;
  };
}

function makeEvent(sender: { mainFrame: { url: string } }) {
  return {
    sender,
    // 真实环境里主 frame 的 senderFrame 就是同一个对象。
    senderFrame: sender.mainFrame,
  } as never;
}


test('多窗鉴权：受控集合内的任一窗口都放行', () => {
  const main = makeWebContents(1, RENDERER_URL);
  const dragged = makeWebContents(2, RENDERER_URL);

  for (const wc of [main, dragged]) {
    assert.doesNotThrow(() =>
      assertAuthorizedIpcSender(
        makeEvent(wc),
        [main, dragged] as never,
        allowedOriginConfig,
      ),
    );
  }
});

test('多窗鉴权：集合外的窗口被拒绝', () => {
  const main = makeWebContents(1, RENDERER_URL);
  const intruder = makeWebContents(3, RENDERER_URL);

  assert.throws(
    () =>
      assertAuthorizedIpcSender(
        makeEvent(intruder),
        [main] as never,
        allowedOriginConfig,
      ),
    (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
  );
});

test('多窗鉴权：空集合与 null 都按拒绝处理', () => {
  const wc = makeWebContents(1, RENDERER_URL);
  for (const target of [null, [] as never]) {
    assert.throws(
      () =>
        assertAuthorizedIpcSender(
          makeEvent(wc),
          target as never,
          allowedOriginConfig,
        ),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );
  }
});

test('多窗鉴权：非白名单来源仍被拒绝', () => {
  const main = makeWebContents(1, 'https://evil.example.com/');
  assert.equal(isAllowedRendererUrl('https://evil.example.com/', allowedOriginConfig), false);
  assert.throws(
    () =>
      assertAuthorizedIpcSender(
        makeEvent(main),
        [main] as never,
        allowedOriginConfig,
      ),
    (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
  );
});
