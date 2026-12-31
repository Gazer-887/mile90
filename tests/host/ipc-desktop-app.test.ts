import assert from 'node:assert/strict';
import path from 'node:path';
import { test, vi } from 'vitest';
import { IPC_CHANNELS } from '../../src/host/ipc-channels.js';
import type { DesktopHostActions } from '../../src/host/ipc-router.js';
import { CLIPBOARD_TEXT_MAX } from '../../src/host/ipc-schemas.js';
import type { IpcInvokeEventLike } from '../../src/host/ipc-security.js';
import type { WorkbenchPtyEvent } from '../../src/shared/contracts.js';
import type { AppSettings, AppSettingsPatch, AppUpdateApplyResult, AppUpdateStatus, DesktopShellId } from '../../src/shared/desktop.js';
import { createIpcTestHarness } from './ipc-test-harness.js';

test('桌面基础 IPC：应用信息等待宿主并原样回执', async () => {
  const getAppInfo = vi.fn<DesktopHostActions['getAppInfo']>();
  const h = createIpcTestHarness({ app: { getAppInfo } });
  try {
    const info = { ...h.runtime.getAppInfo(), nativeWorkbenchDragAvailable: true };
    const host = Promise.withResolvers<typeof info>();
    getAppInfo.mockReturnValueOnce(host.promise);
    let settled = false;
    const pending = h.invoke(IPC_CHANNELS.APP_GET_INFO).then(receipt => {
      settled = true;
      return receipt;
    });
    try {
      await new Promise<void>(done => setImmediate(done));
      assert.deepEqual(getAppInfo.mock.calls, [[]], '应用信息须调用原宿主');
      assert.equal(settled, false, '应用信息须等待宿主结算');
    } finally {
      host.resolve(info);
      await pending;
    }
    assert.deepEqual(await pending, { ok: true, data: info }, '应用信息须保留完整宿主回执');
  } finally {
    h.cleanup();
  }
});

test('桌面基础 IPC：目录接受可选参数并保留选择、取消和业务错误', async () => {
  const pickDirectory = vi.fn<DesktopHostActions['pickDirectory']>();
  const h = createIpcTestHarness({ app: { pickDirectory } });
  try {
    const defaultPath = path.join(h.runtime.getDefaultWorkspaceDir(), '初始位置');
    const selected = { canceled: false, path: path.join(defaultPath, '选择结果') };
    const canceled = { canceled: true, path: null };
    const unavailable = { ...canceled, error: '主窗口已关闭' };
    pickDirectory.mockResolvedValueOnce(selected).mockResolvedValueOnce(canceled).mockResolvedValueOnce(unavailable);

    const receipt = await h.invoke(IPC_CHANNELS.APP_PICK_DIRECTORY, { title: '  选择目录  ', defaultPath: `  ${defaultPath}  ` });
    assert.deepEqual(receipt, { ok: true, data: selected }, '目录选择须保留宿主路径回执');
    assert.deepEqual(await h.invoke(IPC_CHANNELS.APP_PICK_DIRECTORY), { ok: true, data: canceled }, '目录取消须保留原回执');
    assert.deepEqual(await h.invoke(IPC_CHANNELS.APP_PICK_DIRECTORY, {}), { ok: true, data: unavailable }, '目录业务错误须保留宿主回执');
    assert.deepEqual(pickDirectory.mock.calls, [[{ title: '选择目录', defaultPath }], [undefined], [{}]], '目录选择须转发校验后的参数');
  } finally {
    h.cleanup();
  }
});

test('桌面基础 IPC：非法目录参数和鉴权拒绝都不分派', async () => {
  const getAppInfo = vi.fn<DesktopHostActions['getAppInfo']>();
  const canceledDirectory = { canceled: true, path: null };
  const canceledVideo = { canceled: true, token: null };
  const pickDirectory = vi.fn<DesktopHostActions['pickDirectory']>(async () => canceledDirectory);
  const pickWallpaperVideo = vi.fn<DesktopHostActions['pickWallpaperVideo']>(async () => canceledVideo);
  const h = createIpcTestHarness({ app: { getAppInfo, pickDirectory, pickWallpaperVideo } });
  try {
    const info = h.runtime.getAppInfo();
    getAppInfo.mockReturnValue(info);
    const outsider = { ...h.mainEvent.sender, id: 999 };
    const requests = [
      [IPC_CHANNELS.APP_GET_INFO, undefined, getAppInfo, info],
      [IPC_CHANNELS.APP_PICK_DIRECTORY, { title: '选择目录' }, pickDirectory, canceledDirectory],
      [IPC_CHANNELS.APP_PICK_WALLPAPER_VIDEO, undefined, pickWallpaperVideo, canceledVideo],
    ] as const;
    for (const [channel, input, host, data] of requests) {
      assert.deepEqual(await h.invoke(channel, input), { ok: true, data });
      assert.equal(host.mock.calls.length, 1, '须先确认授权请求确实到达宿主');
      const rejectedWindow = await h.invoke(channel, input, { sender: outsider, senderFrame: outsider.mainFrame });
      assert.ok(!rejectedWindow.ok, channel);
      assert.equal(rejectedWindow.error.code, 'APPROVAL_DENIED', '桌面通道须保留未授权拒绝码');
      assert.match(rejectedWindow.error.message, /不属于受控窗口集合/);
      const rejectedFrame = await h.invoke(channel, input, { senderFrame: { url: h.mainEvent.sender.getURL() } });
      assert.ok(!rejectedFrame.ok, channel);
      assert.equal(rejectedFrame.error.code, 'APPROVAL_DENIED');
      assert.match(rejectedFrame.error.message, /禁止非主 frame/);
      assert.equal(host.mock.calls.length, 1, '鉴权拒绝后须维持原宿主调用次数');
    }
    const invalidInputs = [
      null,
      [],
      { title: 1 },
      { title: ' ' },
      { title: '字'.repeat(129) },
      { defaultPath: 1 },
      { defaultPath: ' ' },
      { defaultPath: '目录\0名称' },
      { defaultPath: 'a'.repeat(4097) },
      { unexpected: true },
    ];
    for (const input of invalidInputs) {
      const receipt = await h.invoke(IPC_CHANNELS.APP_PICK_DIRECTORY, input);
      assert.ok(!receipt.ok, '非法目录参数须拒绝');
      assert.equal(receipt.error.code, 'VALIDATION_ERROR', '目录选择须保留参数校验回执');
      assert.match(receipt.error.message, /参数校验失败/);
      assert.equal(pickDirectory.mock.calls.length, 1, '校验拒绝后须维持原宿主调用次数');
    }
  } finally {
    h.cleanup();
  }
});

test('桌面基础 IPC：视频壁纸保留取消、拒绝和再次选择的令牌', async () => {
  const canceled = { canceled: true, token: null };
  const selected = { canceled: false, token: 'isolated-video-token' };
  const pickWallpaperVideo = vi.fn<DesktopHostActions['pickWallpaperVideo']>()
    .mockResolvedValueOnce(canceled)
    .mockRejectedValueOnce(new Error('隔离视频选择失败'))
    .mockResolvedValueOnce(selected);
  const h = createIpcTestHarness({ app: { pickWallpaperVideo } });
  try {
    assert.deepEqual(await h.invoke(IPC_CHANNELS.APP_PICK_WALLPAPER_VIDEO), { ok: true, data: canceled }, '视频取消须保留原回执');
    const failure = await h.invoke(IPC_CHANNELS.APP_PICK_WALLPAPER_VIDEO);
    assert.deepEqual(failure, {
      ok: false,
      error: { code: 'INTERNAL_ERROR', message: '隔离视频选择失败', detail: null, recoverable: false },
    }, '视频选择须返回原宿主失败');
    assert.deepEqual(await h.invoke(IPC_CHANNELS.APP_PICK_WALLPAPER_VIDEO), { ok: true, data: selected }, '视频选择须保留原宿主令牌');
    assert.deepEqual(pickWallpaperVideo.mock.calls, [[], [], []]);
  } finally {
    h.cleanup();
  }
});

function createDesktopActionFixture() {
  const app = {
    copyText: vi.fn<DesktopHostActions['copyText']>(() => undefined),
    copyImage: vi.fn<DesktopHostActions['copyImage']>(() => undefined),
    openExternal: vi.fn<DesktopHostActions['openExternal']>(() => undefined),
  };
  const h = createIpcTestHarness({ app });
  const text = '  隔离文本\n第二行  ';
  const screenshot = path.join(h.runtime.layout.storageDir, 'browser', 'captures', 'isolated.png');
  const url = 'https://example.invalid/docs?q=isolated#intro';
  const actions = [
    { channel: IPC_CHANNELS.APP_COPY_TEXT, input: { text }, host: app.copyText, args: [text] },
    { channel: IPC_CHANNELS.APP_COPY_IMAGE, input: { path: `  ${screenshot}  ` }, host: app.copyImage, args: [{ path: screenshot }] },
    { channel: IPC_CHANNELS.APP_OPEN_EXTERNAL, input: { url: `  ${url}  ` }, host: app.openExternal, args: [url] },
  ] as const;
  return { h, app, actions };
}

test('桌面操作 IPC：保留文本、截图路径与支持的外链参数', async () => {
  const { h, app, actions } = createDesktopActionFixture();
  try {
    for (const { channel, input, host, args } of actions) {
      assert.deepEqual(await h.invoke(channel, input), { ok: true, data: undefined });
      assert.deepEqual(host.mock.calls, [args], `桌面操作须转发校验后的参数：${channel}`);
    }
    const maxText = '字'.repeat(CLIPBOARD_TEXT_MAX);
    assert.deepEqual(await h.invoke(IPC_CHANNELS.APP_COPY_TEXT, { text: maxText }), { ok: true, data: undefined });
    assert.equal(app.copyText.mock.calls.length, 2);
    assert.equal(app.copyText.mock.lastCall?.[0], maxText);
    for (const url of ['http://example.invalid/docs', 'mailto:fixture@example.invalid']) {
      assert.deepEqual(await h.invoke(IPC_CHANNELS.APP_OPEN_EXTERNAL, { url }), { ok: true, data: undefined });
      assert.deepEqual(app.openExternal.mock.lastCall, [url], '支持的外链须按原值转发');
    }
    assert.equal(app.openExternal.mock.calls.length, 3);
  } finally {
    h.cleanup();
  }
});

test('桌面操作 IPC：非法参数拒绝且不分派到宿主', async () => {
  const { h, actions } = createDesktopActionFixture();
  const invalid = {
    [IPC_CHANNELS.APP_COPY_TEXT]: [null, [], {}, { text: 3 }, { text: '' },
      { text: 'a'.repeat(CLIPBOARD_TEXT_MAX + 1) }, { text: '隔离文本', unexpected: true }],
    [IPC_CHANNELS.APP_COPY_IMAGE]: [null, [], {}, { path: 3 }, { path: '  ' },
      { path: 'a'.repeat(4097) }, { path: 'isolated.png', unexpected: true }],
    [IPC_CHANNELS.APP_OPEN_EXTERNAL]: [null, [], {}, { url: 3 }, { url: '  ' },
      { url: '/not-an-absolute-url' }, { url: 'ftp://example.invalid/docs' },
      { url: `https://example.invalid/${'a'.repeat(4096)}` }, { url: 'https://example.invalid/', unexpected: true }],
  };
  try {
    for (const { channel, input, host, args } of actions) {
      assert.deepEqual(await h.invoke(channel, input), { ok: true, data: undefined });
      assert.deepEqual(host.mock.calls, [args], '先确认有效参数能到达同一宿主');
      for (const payload of invalid[channel]) {
        const receipt = await h.invoke(channel, payload);
        assert.ok(!receipt.ok, `桌面操作须拒绝非法参数：${channel}`);
        assert.equal(receipt.error.code, 'VALIDATION_ERROR', `桌面操作须保留校验拒绝码：${channel}`);
        assert.match(receipt.error.message, /参数校验失败/);
        assert.deepEqual(host.mock.calls, [args], '参数拒绝后宿主调用应保持原值');
      }
    }
  } finally {
    h.cleanup();
  }
});

test('桌面操作 IPC：等待宿主，保留失败回执并允许重试', async () => {
  const { h, actions } = createDesktopActionFixture();
  try {
    for (const { channel, input, host, args } of actions) {
      const completion = Promise.withResolvers<void>();
      host.mockReturnValueOnce(completion.promise);
      let settled = false;
      const pending = h.invoke(channel, input).then(receipt => {
        settled = true;
        return receipt;
      });
      try {
        await new Promise<void>(done => setImmediate(done));
        assert.deepEqual(host.mock.calls, [args], '须先确认桌面操作已分派');
        assert.equal(settled, false, `桌面操作须等待宿主结算：${channel}`);
      } finally {
        completion.resolve();
        await pending;
      }
      assert.deepEqual(await pending, { ok: true, data: undefined });
      host.mockRejectedValueOnce(new Error('隔离桌面动作失败'));
      assert.deepEqual(await h.invoke(channel, input), {
        ok: false,
        error: { code: 'INTERNAL_ERROR', message: '隔离桌面动作失败', detail: null, recoverable: false },
      }, `桌面操作须保留原宿主失败：${channel}`);
      assert.deepEqual(await h.invoke(channel, input), { ok: true, data: undefined });
      assert.deepEqual(host.mock.calls, [args, args, args]);
    }
  } finally {
    h.cleanup();
  }
});

test('桌面操作 IPC：未授权窗口与同源子帧均不能调用宿主', async () => {
  const { h, actions } = createDesktopActionFixture();
  try {
    const peer = h.addWindow(202).webContents;
    const outsider = { ...h.mainEvent.sender, id: 999 };
    for (const { channel, input, host, args } of actions) {
      const accepted = await h.invoke(channel, input, { sender: peer, senderFrame: peer.mainFrame });
      assert.deepEqual(accepted, { ok: true, data: undefined });
      assert.deepEqual(host.mock.calls, [args], '须先确认受控副窗请求确实到达宿主');
      const rejectedWindow = await h.invoke(channel, input, { sender: outsider, senderFrame: outsider.mainFrame });
      assert.ok(!rejectedWindow.ok, channel);
      assert.equal(rejectedWindow.error.code, 'APPROVAL_DENIED', `桌面操作须保留窗口拒绝码：${channel}`);
      assert.match(rejectedWindow.error.message, /不属于受控窗口集合/);
      const rejectedFrame = await h.invoke(channel, input, { sender: peer, senderFrame: { url: peer.getURL() } });
      assert.ok(!rejectedFrame.ok, channel);
      assert.equal(rejectedFrame.error.code, 'APPROVAL_DENIED');
      assert.match(rejectedFrame.error.message, /禁止非主 frame/, `桌面操作须保留子帧拒绝消息：${channel}`);
      assert.deepEqual(host.mock.calls, [args], '鉴权拒绝后宿主调用应保持原值');
    }
  } finally {
    h.cleanup();
  }
});

const attachmentImageDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

test('桌面附件 IPC：选择参数、文件路径和取消回执', async () => {
  const pickAttachmentFiles = vi.fn<DesktopHostActions['pickAttachmentFiles']>();
  const h = createIpcTestHarness({ app: { pickAttachmentFiles } });
  try {
    const defaultPath = h.runtime.getDefaultWorkspaceDir();
    const selected = {
      canceled: false,
      paths: [path.join(defaultPath, '第一份.md'), path.join(defaultPath, '第二份.png')],
    };
    const canceled = { canceled: true, paths: [] };
    const unavailable = { ...canceled, error: '主窗口已关闭' };
    const dialog = Promise.withResolvers<typeof selected>();
    pickAttachmentFiles.mockReturnValueOnce(dialog.promise)
      .mockResolvedValueOnce(canceled)
      .mockResolvedValueOnce(unavailable);
    const input = { title: '选择附件', defaultPath };
    let settled = false;
    const pending = h.invoke(IPC_CHANNELS.APP_PICK_FILES, {
      title: `  ${input.title}  `,
      defaultPath: `  ${input.defaultPath}  `,
    }).then(receipt => {
      settled = true;
      return receipt;
    });
    try {
      await new Promise<void>(done => setImmediate(done));
      assert.deepEqual(pickAttachmentFiles.mock.calls, [[input]], '附件选择须转发校验后的参数');
      assert.equal(settled, false, '附件选择须等待宿主结算');
    } finally {
      dialog.resolve(selected);
      await pending;
    }
    assert.deepEqual(await pending, { ok: true, data: selected }, '附件选择须保留所选文件路径及顺序');
    assert.deepEqual(await h.invoke(IPC_CHANNELS.APP_PICK_FILES), { ok: true, data: canceled }, '附件取消须保留空路径回执');
    assert.deepEqual(await h.invoke(IPC_CHANNELS.APP_PICK_FILES, {}), { ok: true, data: unavailable }, '附件选择须保留宿主业务错误');
    assert.deepEqual(pickAttachmentFiles.mock.calls, [[input], [undefined], [{}]]);
  } finally {
    h.cleanup();
  }
});

test('桌面附件 IPC：粘贴图片等待保存并保留成功和失败回执', async () => {
  const savePastedImage = vi.fn<DesktopHostActions['savePastedImage']>();
  const h = createIpcTestHarness({ app: { savePastedImage } });
  try {
    const input = { dataUrl: attachmentImageDataUrl, suggestedName: '截图' };
    const saved = { path: path.join(h.runtime.layout.storageDir, 'pasted-images', 'isolated.png') };
    const businessFailure = { path: null, error: '隔离保存目录不可写' };
    const withoutName = { dataUrl: attachmentImageDataUrl };
    const completion = Promise.withResolvers<typeof saved>();
    savePastedImage.mockReturnValueOnce(completion.promise)
      .mockResolvedValueOnce(businessFailure)
      .mockRejectedValueOnce(new Error('隔离图片保存异常'))
      .mockResolvedValueOnce(saved);
    let settled = false;
    const pending = h.invoke(IPC_CHANNELS.APP_SAVE_PASTED_IMAGE, {
      dataUrl: `  ${input.dataUrl}  `,
      suggestedName: `  ${input.suggestedName}  `,
    }).then(receipt => {
      settled = true;
      return receipt;
    });
    try {
      await new Promise<void>(done => setImmediate(done));
      assert.deepEqual(savePastedImage.mock.calls, [[input]], '粘贴图片须转发校验后的参数');
      assert.equal(settled, false, '粘贴图片须等待宿主保存');
    } finally {
      completion.resolve(saved);
      await pending;
    }
    assert.deepEqual(await pending, { ok: true, data: saved }, '粘贴图片须保留宿主返回的保存路径');
    assert.deepEqual(await h.invoke(IPC_CHANNELS.APP_SAVE_PASTED_IMAGE, withoutName), { ok: true, data: businessFailure }, '粘贴图片须保留宿主业务失败');
    assert.deepEqual(await h.invoke(IPC_CHANNELS.APP_SAVE_PASTED_IMAGE, withoutName), {
      ok: false,
      error: { code: 'INTERNAL_ERROR', message: '隔离图片保存异常', detail: null, recoverable: false },
    });
    assert.deepEqual(await h.invoke(IPC_CHANNELS.APP_SAVE_PASTED_IMAGE, withoutName), { ok: true, data: saved });
    assert.deepEqual(savePastedImage.mock.calls, [[input], [withoutName], [withoutName], [withoutName]]);
  } finally {
    h.cleanup();
  }
});

test('桌面附件 IPC：严格参数拒绝且不增加宿主调用', async () => {
  const selected = { canceled: false, paths: ['isolated.png'] };
  const saved = { path: 'isolated.png' };
  const app = {
    pickAttachmentFiles: vi.fn<DesktopHostActions['pickAttachmentFiles']>(async () => selected),
    savePastedImage: vi.fn<DesktopHostActions['savePastedImage']>(async () => saved),
  };
  const h = createIpcTestHarness({ app });
  try {
    const pickInput = { title: '选择附件' };
    const saveInput = { dataUrl: attachmentImageDataUrl };
    const cases = [
      {
        channel: IPC_CHANNELS.APP_PICK_FILES, host: app.pickAttachmentFiles, input: pickInput, data: selected,
        invalid: [null, [], { title: 3 }, { title: ' ' }, { title: '字'.repeat(129) },
          { defaultPath: 3 }, { defaultPath: ' ' }, { defaultPath: '附件\0目录' },
          { defaultPath: 'a'.repeat(4097) }, { unexpected: true }],
      },
      {
        channel: IPC_CHANNELS.APP_SAVE_PASTED_IMAGE, host: app.savePastedImage, input: saveInput, data: saved,
        invalid: [undefined, null, [], {}, { dataUrl: 3 },
          { dataUrl: 'data:text/plain;base64,YQ==' }, { dataUrl: 'data:image/svg+xml;base64,YQ==' },
          { dataUrl: 'data:image/png,YQ==' }, { dataUrl: 'data:image/png;base64,' },
          { dataUrl: 'data:image/png;base64,*' }, { dataUrl: `data:image/png;base64,${'A'.repeat(24 * 1024 * 1024)}` },
          { ...saveInput, suggestedName: 3 }, { ...saveInput, suggestedName: ' ' },
          { ...saveInput, suggestedName: '字'.repeat(129) }, { ...saveInput, unexpected: true }],
      },
    ] as const;
    for (const { channel, host, input, data, invalid } of cases) {
      assert.deepEqual(await h.invoke(channel, input), { ok: true, data });
      assert.deepEqual(host.mock.calls, [[input]], '须先确认合法参数确实到达宿主');
      for (const payload of invalid) {
        const receipt = await h.invoke(channel, payload);
        assert.ok(!receipt.ok, `附件通道须拒绝非法参数：${channel}`);
        assert.equal(receipt.error.code, 'VALIDATION_ERROR', `附件通道须保留校验拒绝码：${channel}`);
        assert.match(receipt.error.message, /参数校验失败/);
        assert.deepEqual(host.mock.calls, [[input]], '非法参数拒绝后宿主调用须保持原值');
      }
    }
  } finally {
    h.cleanup();
  }
});

test('桌面附件 IPC：未授权窗口与同源子帧均不能调用宿主', async () => {
  const canceled = { canceled: true, paths: [] };
  const saved = { path: 'isolated.png' };
  const app = {
    pickAttachmentFiles: vi.fn<DesktopHostActions['pickAttachmentFiles']>(async () => canceled),
    savePastedImage: vi.fn<DesktopHostActions['savePastedImage']>(async () => saved),
  };
  const h = createIpcTestHarness({ app });
  try {
    const peer = h.addWindow(202).webContents;
    const outsider = { ...h.mainEvent.sender, id: 999 };
    const cases = [
      [IPC_CHANNELS.APP_PICK_FILES, { title: '选择附件' }, app.pickAttachmentFiles, canceled],
      [IPC_CHANNELS.APP_SAVE_PASTED_IMAGE, { dataUrl: attachmentImageDataUrl }, app.savePastedImage, saved],
    ] as const;
    for (const [channel, input, host, data] of cases) {
      const accepted = await h.invoke(channel, input, { sender: peer, senderFrame: peer.mainFrame });
      assert.deepEqual(accepted, { ok: true, data });
      assert.deepEqual(host.mock.calls, [[input]], '须先确认受控副窗调用确实到达宿主');
      const rejectedWindow = await h.invoke(channel, input, { sender: outsider, senderFrame: outsider.mainFrame });
      assert.ok(!rejectedWindow.ok, channel);
      assert.equal(rejectedWindow.error.code, 'APPROVAL_DENIED', '附件通道须保留窗口拒绝码');
      assert.match(rejectedWindow.error.message, /不属于受控窗口集合/);
      assert.deepEqual(host.mock.calls, [[input]], '未授权窗口被拒后宿主调用须保持原值');
      const rejectedFrame = await h.invoke(channel, input, { sender: peer, senderFrame: { url: peer.getURL() } });
      assert.ok(!rejectedFrame.ok, channel);
      assert.equal(rejectedFrame.error.code, 'APPROVAL_DENIED');
      assert.match(rejectedFrame.error.message, /禁止非主 frame/, '附件通道须保留子帧拒绝消息');
      assert.deepEqual(host.mock.calls, [[input]], '非主帧被拒后宿主调用须保持原值');
    }
  } finally {
    h.cleanup();
  }
});

test('桌面设置 IPC：读取等待宿主并返回完整设置', async () => {
  const getSettings = vi.fn<DesktopHostActions['getSettings']>();
  const h = createIpcTestHarness({ app: { getSettings } });
  try {
    const snapshot: AppSettings = {
      ...h.runtime.getSettings(), fontSize: 18, updatedAt: '2026-01-02T03:04:05.000Z',
    };
    const reading = Promise.withResolvers<AppSettings>();
    getSettings.mockReturnValueOnce(reading.promise)
      .mockRejectedValueOnce(new Error('隔离设置读取失败'))
      .mockReturnValueOnce({ ...snapshot, fontSize: 19 });
    let settled = false;
    const pending = h.invoke(IPC_CHANNELS.SETTINGS_GET).then(receipt => {
      settled = true;
      return receipt;
    });
    try {
      await new Promise<void>(done => setImmediate(done));
      assert.deepEqual(getSettings.mock.calls, [[]], '读取须先到达宿主');
      assert.equal(settled, false, '读取须等待宿主结算');
    } finally {
      reading.resolve(snapshot);
      await pending;
    }
    assert.deepEqual(await pending, { ok: true, data: snapshot }, '读取须保留完整宿主设置');
    assert.deepEqual(await h.invoke(IPC_CHANNELS.SETTINGS_GET), {
      ok: false,
      error: { code: 'INTERNAL_ERROR', message: '隔离设置读取失败', detail: null, recoverable: false },
    });
    assert.deepEqual(await h.invoke(IPC_CHANNELS.SETTINGS_GET), { ok: true, data: { ...snapshot, fontSize: 19 } });
    assert.deepEqual(getSettings.mock.calls, [[], [], []]);
  } finally {
    h.cleanup();
  }
});

test('桌面设置 IPC：转发已校验补丁并等待宿主更新回执', async () => {
  const updateSettings = vi.fn<DesktopHostActions['updateSettings']>();
  const h = createIpcTestHarness({ app: { updateSettings } });
  try {
    const current = h.runtime.getSettings();
    const patch = {
      fontSize: 18,
      fontFamily: '隔离测试字体',
      accentColor: null,
      reducedMotion: false,
      approvalModelOverride: { providerId: 'fixture-provider', modelId: 'fixture-model' },
      customTheme: { overlayOpacity: 0 },
    } satisfies AppSettingsPatch;
    const input = {
      ...patch,
      fontFamily: `  ${patch.fontFamily}  `,
      approvalModelOverride: {
        providerId: '  fixture-provider  ', modelId: '  fixture-model  ', unlistedField: true,
      },
    };
    const saved: AppSettings = {
      ...current,
      ...patch,
      customTheme: { ...current.customTheme, ...patch.customTheme },
      updatedAt: '2026-01-02T03:04:05.000Z',
    };
    const writing = Promise.withResolvers<AppSettings>();
    updateSettings.mockReturnValueOnce(writing.promise)
      .mockRejectedValueOnce(new Error('隔离设置更新失败'))
      .mockReturnValue(saved);
    let settled = false;
    const pending = h.invoke(IPC_CHANNELS.SETTINGS_UPDATE, input).then(receipt => {
      settled = true;
      return receipt;
    });
    try {
      await new Promise<void>(done => setImmediate(done));
      assert.deepEqual(updateSettings.mock.calls, [[patch]], '更新须仅转发校验后的补丁');
      assert.equal(settled, false, '更新须等待宿主结算');
    } finally {
      writing.resolve(saved);
      await pending;
    }
    assert.deepEqual(await pending, { ok: true, data: saved }, '更新须保留完整宿主回执');
    assert.deepEqual(await h.invoke(IPC_CHANNELS.SETTINGS_UPDATE, input), {
      ok: false,
      error: { code: 'INTERNAL_ERROR', message: '隔离设置更新失败', detail: null, recoverable: false },
    }, '更新须保留宿主异常回执');
    assert.deepEqual(await h.invoke(IPC_CHANNELS.SETTINGS_UPDATE, input), { ok: true, data: saved });
    assert.deepEqual(await h.invoke(IPC_CHANNELS.SETTINGS_UPDATE, {}), { ok: true, data: saved });
    assert.deepEqual(updateSettings.mock.calls, [[patch], [patch], [patch], [{}]]);
  } finally {
    h.cleanup();
  }
});

test('桌面设置 IPC：拒绝严格补丁中的非法参数且无宿主分派', async () => {
  const updateSettings = vi.fn<DesktopHostActions['updateSettings']>();
  const h = createIpcTestHarness({ app: { updateSettings } });
  try {
    const current = h.runtime.getSettings();
    const acceptedPatches = [
      { fontSize: 20 },
      { smartApprovalTuning: { maxFileMiB: 1, maxEditsPerTurn: 1 } },
      { smartApprovalTuning: { maxFileMiB: 64, maxEditsPerTurn: 200 } },
      { smartApprovalTuning: { maxFileMiB: 1.5, maxEditsPerTurn: 8 } },
    ];
    for (const patch of acceptedPatches) {
      const saved = { ...current, ...patch };
      updateSettings.mockReturnValueOnce(saved);
      const receipt = await h.invoke(IPC_CHANNELS.SETTINGS_UPDATE, patch);
      assert.deepEqual(receipt, { ok: true, data: saved }, '须接受范围内的设置补丁');
    }
    const baseline = acceptedPatches.map(patch => [patch]);
    assert.deepEqual(updateSettings.mock.calls, baseline, '须先确认有效补丁到达宿主');
    for (const input of [
      undefined, null, [], 'fontSize',
      { fontSize: 18, updatedAt: '2026-01-02T03:04:05.000Z' },
      { theme: 'unknown' }, { fontSize: '18' }, { fontSize: 11 }, { fontSize: 21 },
      { fontSize: Number.POSITIVE_INFINITY }, { fontFamily: '  ' }, { reducedMotion: 'false' },
      { customTheme: { enabled: false, unexpected: true } }, { customTheme: { overlayOpacity: 1 } },
      { smartApprovalTuning: { maxFileMiB: 4, maxEditsPerTurn: 8, unexpected: true } },
      { smartApprovalTuning: { maxFileMiB: 0, maxEditsPerTurn: 1 } },
      { smartApprovalTuning: { maxFileMiB: 65, maxEditsPerTurn: 200 } },
      { smartApprovalTuning: { maxFileMiB: 1, maxEditsPerTurn: 0 } },
      { smartApprovalTuning: { maxFileMiB: 64, maxEditsPerTurn: 201 } },
      { smartApprovalTuning: { maxFileMiB: 4, maxEditsPerTurn: 1.5 } },
      { approvalModelOverride: { providerId: 'fixture-provider', modelId: 3 } },
      { defaultWorkspaceDir: '工作区\0目录' },
    ]) {
      const receipt = await h.invoke(IPC_CHANNELS.SETTINGS_UPDATE, input);
      assert.ok(!receipt.ok, '须拒绝整个非法设置补丁');
      assert.equal(receipt.error.code, 'VALIDATION_ERROR', '设置补丁须保留校验拒绝码');
      assert.match(receipt.error.message, /参数校验失败/);
      assert.deepEqual(updateSettings.mock.calls, baseline, '非法补丁被拒后不得新增宿主更新');
    }
  } finally {
    h.cleanup();
  }
});

test('桌面设置 IPC：窗口和子帧鉴权拒绝后读写均无新增宿主调用', async () => {
  const getSettings = vi.fn<DesktopHostActions['getSettings']>();
  const updateSettings = vi.fn<DesktopHostActions['updateSettings']>();
  const h = createIpcTestHarness({ app: { getSettings, updateSettings } });
  try {
    const current = h.runtime.getSettings();
    const patch = { fontSize: 18 };
    const saved = { ...current, ...patch };
    getSettings.mockReturnValue(current);
    updateSettings.mockReturnValue(saved);
    const peer = h.addWindow(202).webContents;
    const accepted = { sender: peer, senderFrame: peer.mainFrame };
    assert.deepEqual(await h.invoke(IPC_CHANNELS.SETTINGS_GET, undefined, accepted), { ok: true, data: current });
    assert.deepEqual(await h.invoke(IPC_CHANNELS.SETTINGS_UPDATE, patch, accepted), { ok: true, data: saved });
    const calls = () => [getSettings.mock.calls, updateSettings.mock.calls];
    const baseline = [[[]], [[patch]]];
    assert.deepEqual(calls(), baseline, '须先确认授权副窗读写均到达宿主');
    const outsider = { ...peer, id: 999 };
    for (const [channel, input] of [[IPC_CHANNELS.SETTINGS_GET, undefined], [IPC_CHANNELS.SETTINGS_UPDATE, patch]] as const) {
      const deniedWindow = await h.invoke(channel, input, { sender: outsider, senderFrame: outsider.mainFrame });
      assert.ok(!deniedWindow.ok, channel);
      assert.equal(deniedWindow.error.code, 'APPROVAL_DENIED', '设置通道须保留窗口拒绝码');
      assert.match(deniedWindow.error.message, /不属于受控窗口集合/);
      assert.deepEqual(calls(), baseline, '未授权窗口被拒后宿主读写记录应保持原值');
      const deniedFrame = await h.invoke(channel, input, { sender: peer, senderFrame: { url: peer.getURL() } });
      assert.ok(!deniedFrame.ok, channel);
      assert.equal(deniedFrame.error.code, 'APPROVAL_DENIED');
      assert.match(deniedFrame.error.message, /禁止非主 frame/, '设置通道须保留子帧拒绝消息');
      assert.deepEqual(calls(), baseline, '非主帧被拒后宿主读写记录应保持原值');
    }
  } finally {
    h.cleanup();
  }
});

test('桌面终端类型 IPC：等待宿主并保留列表顺序和空列表', async () => {
  const lookup = Promise.withResolvers<DesktopShellId[]>();
  const listAvailableShells = vi.fn<DesktopHostActions['listAvailableShells']>()
    .mockReturnValueOnce(lookup.promise)
    .mockReturnValueOnce([]);
  const h = createIpcTestHarness({ app: { listAvailableShells } });
  try {
    const shells: DesktopShellId[] = ['powershell', 'git-bash'];
    let settled = false;
    const pending = h.invoke(IPC_CHANNELS.SHELLS_LIST).then(receipt => {
      settled = true;
      return receipt;
    });
    try {
      await new Promise<void>(done => setImmediate(done));
      assert.deepEqual(listAvailableShells.mock.calls, [[]], '终端查询须先以无参数调用宿主');
      assert.equal(settled, false, '终端查询须等待宿主结算');
    } finally {
      lookup.resolve(shells);
      await pending;
    }
    assert.deepEqual(await pending, { ok: true, data: ['powershell', 'git-bash'] }, '终端查询须保留宿主列表及顺序');
    assert.deepEqual(await h.invoke(IPC_CHANNELS.SHELLS_LIST), { ok: true, data: [] }, '终端查询须保留宿主空列表');
    assert.deepEqual(listAvailableShells.mock.calls, [[], []]);
  } finally {
    h.cleanup();
  }
});

test('桌面终端类型 IPC：返回同步和异步异常且重试可用', async () => {
  const listAvailableShells = vi.fn<DesktopHostActions['listAvailableShells']>()
    .mockImplementationOnce(() => { throw new Error('隔离终端查询同步失败'); })
    .mockRejectedValueOnce(new Error('隔离终端查询异步失败'))
    .mockReturnValueOnce(['git-bash']);
  const h = createIpcTestHarness({ app: { listAvailableShells } });
  try {
    const synchronous = await h.invoke(IPC_CHANNELS.SHELLS_LIST);
    assert.deepEqual(synchronous, {
      ok: false,
      error: { code: 'INTERNAL_ERROR', message: '隔离终端查询同步失败', detail: null, recoverable: false },
    }, '终端查询须保留同步异常回执');
    const asynchronous = await h.invoke(IPC_CHANNELS.SHELLS_LIST);
    assert.deepEqual(asynchronous, {
      ok: false,
      error: { code: 'INTERNAL_ERROR', message: '隔离终端查询异步失败', detail: null, recoverable: false },
    }, '终端查询须保留异步异常回执');
    assert.deepEqual(await h.invoke(IPC_CHANNELS.SHELLS_LIST), { ok: true, data: ['git-bash'] });
    assert.deepEqual(listAvailableShells.mock.calls, [[], [], []]);
  } finally {
    h.cleanup();
  }
});

test('桌面终端类型 IPC：鉴权拒绝后无新增宿主调用', async () => {
  const listAvailableShells = vi.fn<DesktopHostActions['listAvailableShells']>(() => ['powershell']);
  const h = createIpcTestHarness({ app: { listAvailableShells } });
  try {
    const peer = h.addWindow(202).webContents;
    const allowed = { sender: peer, senderFrame: peer.mainFrame };
    const success = { ok: true, data: ['powershell'] };
    assert.deepEqual(await h.invoke(IPC_CHANNELS.SHELLS_LIST, undefined, allowed), success);
    assert.deepEqual(listAvailableShells.mock.calls, [[]], '须先确认授权副窗调用了终端宿主');
    const outsider = { ...peer, id: 999 };
    const deniedWindow = await h.invoke(IPC_CHANNELS.SHELLS_LIST, undefined, { sender: outsider, senderFrame: outsider.mainFrame });
    assert.ok(!deniedWindow.ok);
    assert.equal(deniedWindow.error.code, 'APPROVAL_DENIED', '终端查询须保留窗口拒绝码');
    assert.match(deniedWindow.error.message, /不属于受控窗口集合/);
    assert.deepEqual(listAvailableShells.mock.calls, [[]], '未授权窗口被拒后终端宿主调用应保持原值');
    const deniedFrame = await h.invoke(IPC_CHANNELS.SHELLS_LIST, undefined, { sender: peer, senderFrame: { url: peer.getURL() } });
    assert.ok(!deniedFrame.ok);
    assert.equal(deniedFrame.error.code, 'APPROVAL_DENIED');
    assert.match(deniedFrame.error.message, /禁止非主 frame/, '终端查询须保留子帧拒绝消息');
    assert.deepEqual(listAvailableShells.mock.calls, [[]], '非主帧被拒后终端宿主调用应保持原值');
    assert.deepEqual(await h.invoke(IPC_CHANNELS.SHELLS_LIST, undefined, allowed), success);
    assert.deepEqual(listAvailableShells.mock.calls, [[], []]);
  } finally {
    h.cleanup();
  }
});

function createUpdaterFixture() {
  type Updater = NonNullable<DesktopHostActions['updater']>;
  const idle: AppUpdateStatus = {
    state: 'idle', currentVersion: '0.1.0', availableVersion: null, releaseNotes: null,
    downloadProgress: null, installerPath: null, sha256: null, feedUrl: null,
    lastCheckedAt: null, message: null,
  };
  const available: AppUpdateStatus = { ...idle, state: 'available', availableVersion: '0.2.0', releaseNotes: '隔离更新说明' };
  const cancelled: AppUpdateStatus = { ...available, state: 'cancelled', downloadProgress: null, canCancelDownload: false };
  const downloaded: AppUpdateStatus = { ...available, state: 'downloaded', downloadProgress: 100 };
  const blocked: AppUpdateApplyResult = { started: false, blockedReason: 'busy', activeTaskCount: 2, message: '隔离安装暂缓' };
  const accepted: AppUpdateApplyResult = { started: true, blockedReason: null, activeTaskCount: 0, message: '隔离安装已受理' };
  const listeners = new Set<(status: AppUpdateStatus) => void>();
  const unsubscribe = vi.fn((listener: (status: AppUpdateStatus) => void) => { listeners.delete(listener); });
  const updater = {
    getStatus: vi.fn<Updater['getStatus']>(() => idle),
    checkForUpdates: vi.fn<Updater['checkForUpdates']>(async () => available),
    downloadUpdate: vi.fn<Updater['downloadUpdate']>(async () => downloaded),
    cancelDownload: vi.fn<Updater['cancelDownload']>(() => cancelled),
    applyUpdate: vi.fn<Updater['applyUpdate']>(async input => input?.force === true ? accepted : blocked),
    onStatusChange: vi.fn<Updater['onStatusChange']>(listener => {
      listeners.add(listener);
      return () => unsubscribe(listener);
    }),
  };
  return { updater, idle, available, cancelled, downloaded, blocked, accepted, listeners, unsubscribe };
}

test('应用更新 IPC：五个通道在宿主缺失时均返回不支持', async () => {
  const h = createIpcTestHarness();
  try {
    assert.equal(h.runtime.getAppInfo().isTestMode, true);
    for (const [channel, capability] of [
      [IPC_CHANNELS.UPDATER_GET_STATUS, '检查'],
      [IPC_CHANNELS.UPDATER_CHECK, '检查'],
      [IPC_CHANNELS.UPDATER_DOWNLOAD, '下载'],
      [IPC_CHANNELS.UPDATER_CANCEL_DOWNLOAD, '下载'],
      [IPC_CHANNELS.UPDATER_APPLY, '安装'],
    ]) {
      const receipt = await h.invoke(channel);
      assert.ok(!receipt.ok, channel);
      assert.equal(receipt.error.code, 'UNSUPPORTED', '缺更新宿主须返回不支持');
      assert.equal(receipt.error.message, `当前版本或运行时不支持：应用更新${capability}（当前桌面应用未提供更新服务）`);
    }
  } finally {
    h.cleanup();
  }
});

test('应用更新 IPC：按原方法分派五个操作并等待宿主回执', async () => {
  const { updater, idle, available, cancelled, downloaded, blocked, accepted } = createUpdaterFixture();
  const h = createIpcTestHarness({ updater });
  try {
    assert.deepEqual(await h.invoke(IPC_CHANNELS.UPDATER_GET_STATUS), { ok: true, data: idle }, '状态通道须返回宿主查询回执');
    assert.deepEqual(updater.getStatus.mock.calls, [[]]);
    updater.checkForUpdates.mockRejectedValueOnce(new Error('隔离更新检查失败'));
    const failure = await h.invoke(IPC_CHANNELS.UPDATER_CHECK);
    assert.ok(!failure.ok);
    assert.equal(failure.error.code, 'INTERNAL_ERROR');
    assert.equal(failure.error.message, '隔离更新检查失败');
    assert.deepEqual(await h.invoke(IPC_CHANNELS.UPDATER_CHECK), { ok: true, data: available });
    assert.deepEqual(updater.checkForUpdates.mock.calls, [[], []]);

    const hostDownload = Promise.withResolvers<AppUpdateStatus>();
    updater.downloadUpdate.mockReturnValueOnce(hostDownload.promise);
    let settled = false;
    const pending = h.invoke(IPC_CHANNELS.UPDATER_DOWNLOAD).then(receipt => { settled = true; return receipt; });
    try {
      await new Promise<void>(done => setImmediate(done));
      assert.deepEqual(updater.downloadUpdate.mock.calls, [[]], '须先观测到下载已分派');
      assert.equal(settled, false, '下载 IPC 须等待宿主结算');
    } finally {
      hostDownload.resolve(downloaded);
      await pending;
    }
    assert.deepEqual(await pending, { ok: true, data: downloaded });

    const activeDownload = Promise.withResolvers<AppUpdateStatus>();
    updater.downloadUpdate.mockReturnValueOnce(activeDownload.promise);
    updater.cancelDownload.mockImplementationOnce(() => {
      activeDownload.resolve(cancelled);
      return activeDownload.promise;
    });
    const downloading = h.invoke(IPC_CHANNELS.UPDATER_DOWNLOAD);
    await new Promise<void>(done => setImmediate(done));
    try {
      assert.equal(updater.downloadUpdate.mock.calls.length, 2);
      assert.deepEqual(await h.invoke(IPC_CHANNELS.UPDATER_CANCEL_DOWNLOAD), { ok: true, data: cancelled });
      assert.deepEqual(updater.cancelDownload.mock.calls, [[]]);
      assert.deepEqual(await downloading, { ok: true, data: cancelled });
    } finally {
      activeDownload.resolve(cancelled);
      await downloading;
    }

    assert.deepEqual(await h.invoke(IPC_CHANNELS.UPDATER_APPLY), { ok: true, data: blocked });
    const peer = h.addWindow(202).webContents;
    const receipt = await h.invoke(IPC_CHANNELS.UPDATER_APPLY, { force: true }, { sender: peer, senderFrame: peer.mainFrame });
    assert.deepEqual(receipt, { ok: true, data: accepted }, '安装通道须转发 force 和宿主业务回执');
    assert.deepEqual(updater.applyUpdate.mock.calls, [[undefined], [{ force: true }]]);
  } finally {
    h.cleanup();
  }
});

test('应用更新 IPC：安装参数严格校验，未授权调用不得分派', async () => {
  const { updater, blocked } = createUpdaterFixture();
  const h = createIpcTestHarness({ updater });
  try {
    assert.deepEqual(await h.invoke(IPC_CHANNELS.UPDATER_APPLY, {}), { ok: true, data: blocked });
    assert.deepEqual(await h.invoke(IPC_CHANNELS.UPDATER_APPLY, { force: false }), { ok: true, data: blocked });
    assert.deepEqual(updater.applyUpdate.mock.calls, [[{}], [{ force: false }]], '宿主须收到校验后的原参数');
    for (const payload of [null, { force: 'true' }, { force: 1 }, { force: true, unexpected: true }]) {
      const receipt = await h.invoke(IPC_CHANNELS.UPDATER_APPLY, payload);
      assert.ok(!receipt.ok, '不符合安装参数定义的请求须拒绝');
      assert.equal(receipt.error.code, 'VALIDATION_ERROR');
      assert.match(receipt.error.message, /参数校验失败/, '安装错误须保留参数校验回执');
    }

    const outsider = { ...h.mainEvent.sender, id: 999 };
    for (const channel of [IPC_CHANNELS.UPDATER_GET_STATUS, IPC_CHANNELS.UPDATER_CHECK, IPC_CHANNELS.UPDATER_DOWNLOAD, IPC_CHANNELS.UPDATER_CANCEL_DOWNLOAD, IPC_CHANNELS.UPDATER_APPLY]) {
      const receipt = await h.invoke(channel, undefined, { sender: outsider, senderFrame: outsider.mainFrame });
      assert.ok(!receipt.ok, channel);
      assert.equal(receipt.error.code, 'APPROVAL_DENIED');
    }
    const subframe = await h.invoke(IPC_CHANNELS.UPDATER_APPLY, { force: true }, {
      senderFrame: { url: h.mainEvent.sender.getURL() },
    });
    assert.ok(!subframe.ok);
    assert.equal(subframe.error.code, 'APPROVAL_DENIED');
    assert.match(subframe.error.message, /禁止非主 frame/);
    assert.deepEqual(updater.applyUpdate.mock.calls, [[{}], [{ force: false }]], '拒绝的请求不得调用安装宿主');
    assert.deepEqual(updater.cancelDownload.mock.calls, [], '拒绝的请求不得取消下载');
    assert.equal(updater.getStatus.mock.calls.length + updater.checkForUpdates.mock.calls.length + updater.downloadUpdate.mock.calls.length, 0);
  } finally {
    h.cleanup();
  }
});

test('应用更新 IPC：状态广播随授权窗口变化并在退出时解绑', async () => {
  const { updater, idle, available, downloaded, listeners, unsubscribe } = createUpdaterFixture();
  const h = createIpcTestHarness({ updater });
  try {
    const event = (status: AppUpdateStatus) => ({ channel: IPC_CHANNELS.UPDATER_STATUS_EVENT, payload: status });
    const publish = (status: AppUpdateStatus) => {
      for (const listener of listeners) listener(status);
    };
    assert.equal(updater.onStatusChange.mock.calls.length, 1);
    assert.equal(listeners.size, 1);
    publish(idle);
    assert.deepEqual(h.sentEvents, [event(idle)], '单一授权窗口须收到完整更新状态');

    const closing = h.addWindow(303);
    const peer = h.addWindow(202);
    publish(available);
    assert.deepEqual(h.sentEvents, [event(idle), event(available)]);
    assert.deepEqual(peer.sentEvents, [event(available)], '新增授权窗口须收到完整更新状态');
    assert.deepEqual(closing.sentEvents, [event(available)]);
    closing.webContents.isDestroyed = () => true;
    publish(downloaded);
    assert.deepEqual(h.sentEvents, [event(idle), event(available), event(downloaded)]);
    assert.deepEqual(peer.sentEvents, [event(available), event(downloaded)], '跳过销毁窗口后须继续向其余授权窗口广播');
    assert.deepEqual(closing.sentEvents, [event(available)], '已销毁窗口不得继续收到广播');

    const [listener] = updater.onStatusChange.mock.calls[0]!;
    h.disposeRouter();
    assert.deepEqual(unsubscribe.mock.calls, [[listener]], '路由退出须解绑已注册的更新监听');
    assert.equal(listeners.size, 0);
    publish(idle);
    assert.deepEqual(h.sentEvents, [event(idle), event(available), event(downloaded)]);
    assert.deepEqual(peer.sentEvents, [event(available), event(downloaded)]);
    assert.deepEqual(closing.sentEvents, [event(available)]);
    await assert.rejects(h.invoke(IPC_CHANNELS.UPDATER_GET_STATUS), /未注册 IPC 通道/);
  } finally {
    h.cleanup();
  }
});

test('终端 IPC 按窗口和终端去重订阅，单窗注销和整体退出各自清理', async () => {
  const h = createIpcTestHarness();
  try {
    const peer = h.addWindow(102);
    const peerEvent = { sender: peer.webContents, senderFrame: peer.webContents.mainFrame };
    const port = h.runtime.service.getWorkbenchPort();
    const listeners = new Set<(event: WorkbenchPtyEvent) => void>();
    const detach = vi.fn((listener: (event: WorkbenchPtyEvent) => void) => {
      listeners.delete(listener);
    });
    const listen = vi.spyOn(port, 'ptySubscribe').mockImplementation((_ptyId, listener) => {
      listeners.add(listener);
      return () => detach(listener);
    });
    const ptyId = 'pty-terminal-regression';
    const emit = (event: WorkbenchPtyEvent) => {
      for (const listener of listeners) listener(event);
    };
    const subscribe = (target?: IpcInvokeEventLike) => h.invoke(IPC_CHANNELS.PTY_SUBSCRIBE, { ptyId }, target);
    const subscribed = { ok: true, data: { subscribed: true, ptyId } };

    assert.deepEqual(await subscribe(), subscribed);
    assert.deepEqual(await subscribe(), subscribed);
    assert.equal(listen.mock.calls.length, 1);
    assert.deepEqual(await subscribe(peerEvent), subscribed);
    assert.equal(listen.mock.calls.length, 2);
    emit({ type: 'data', ptyId: 'pty-other', data: '不属于当前终端' });
    assert.equal(h.sentEvents.length, 0);
    assert.equal(peer.sentEvents.length, 0);
    const first: WorkbenchPtyEvent = { type: 'data', ptyId, data: '首条真实路由回显' };
    emit(first);
    const delivery = { channel: IPC_CHANNELS.PTY_EVENT, payload: { ptyId, event: first } };
    assert.deepEqual(h.sentEvents, [delivery]);
    assert.deepEqual(peer.sentEvents, [delivery]);

    peer.webContents.isDestroyed = () => true;
    emit(first);
    assert.equal(h.sentEvents.length, 2);
    assert.equal(peer.sentEvents.length, 1);
    peer.webContents.isDestroyed = () => false;

    assert.deepEqual(await h.invoke(IPC_CHANNELS.PTY_UNSUBSCRIBE, { ptyId }), {
      ok: true, data: { subscribed: false, ptyId },
    });
    assert.equal(detach.mock.calls.length, 1);
    emit(first);
    assert.equal(h.sentEvents.length, 2);
    assert.equal(peer.sentEvents.length, 2);
    assert.deepEqual(await subscribe(), subscribed);
    h.cleanupWindow(h.mainEvent.sender.id);
    assert.equal(detach.mock.calls.length, 2);
    emit(first);
    assert.equal(h.sentEvents.length, 2);
    assert.equal(peer.sentEvents.length, 3);

    h.disposeRouter();
    assert.equal(detach.mock.calls.length, 3);
    assert.equal(listeners.size, 0);
    await assert.rejects(subscribe(), /未注册 IPC 通道/);
    h.disposeRouter();
    assert.equal(detach.mock.calls.length, 3);
  } finally {
    h.cleanup();
  }
});

test('终端 IPC 接管先校验参数，宿主未提供能力时返回不支持', async () => {
  const h = createIpcTestHarness({ withoutServiceBindings: true });
  try {
    for (const channel of [IPC_CHANNELS.PTY_TAKEOVER_START, IPC_CHANNELS.PTY_TAKEOVER_END]) {
      const invalid = await h.invoke(channel, { ptyId: false });
      assert.ok(!invalid.ok);
      assert.equal(invalid.error.code, 'VALIDATION_ERROR');
      const absent = await h.invoke(channel, { ptyId: 'pty-unavailable' });
      assert.ok(!absent.ok);
      assert.equal(absent.error.code, 'UNSUPPORTED');
    }
  } finally {
    h.cleanup();
  }
});

test('终端 IPC 替换代际、忽略迟到退订并在回嵌前清扫已销毁窗口', async () => {
  const h = createIpcTestHarness();
  try {
    const ptyId = 'pty-generations';
    const listeners = new Set<(event: WorkbenchPtyEvent) => void>();
    const event: WorkbenchPtyEvent = { type: 'data', ptyId, data: 'history' };
    const port = h.runtime.service.getWorkbenchPort();
    const listen = vi.spyOn(port, 'ptySubscribe').mockImplementation((_, listener) => {
      if (!listeners.size) listener(event);
      listeners.add(listener);
      return () => listeners.delete(listener);
    });
    const peer = h.addWindow(102);
    const target = { sender: peer.webContents, senderFrame: peer.webContents.mainFrame };
    const subscribe = (subscriptionId: string, wc?: IpcInvokeEventLike) =>
      h.invoke(IPC_CHANNELS.PTY_SUBSCRIBE, { ptyId, subscriptionId }, wc);
    await subscribe('one', target);
    await subscribe('two', target);
    await subscribe('two', target);
    assert.equal(listen.mock.calls.length, 2);
    await h.invoke(IPC_CHANNELS.PTY_UNSUBSCRIBE, { ptyId, subscriptionId: 'one' }, target);
    for (const listener of listeners) listener(event);
    const message = (subscriptionId: string) => ({
      channel: IPC_CHANNELS.PTY_EVENT, payload: { ptyId, subscriptionId, event },
    });
    assert.deepEqual(peer.sentEvents, [message('one'), message('two'), message('two')]);
    peer.webContents.isDestroyed = () => true;
    await subscribe('three');
    assert.equal(listeners.size, 1);
    assert.deepEqual(h.sentEvents, [message('three')]);
  } finally {
    h.cleanup();
  }
});
