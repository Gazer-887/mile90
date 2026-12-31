import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, vi } from 'vitest';
import { disposeWin32HandleWorker, win32CleanStagedNonceDir, win32ReleaseStagedFilePin } from '../../src/core/security/index.js';
import { IPC_CHANNELS } from '../../src/host/ipc-channels.js';
import { removeNonceDirFallback, WorkbenchDragStager } from '../../src/host/workbench-drag-stage.js';
import type { WorkbenchImportResult } from '../../src/shared/contracts.js';
import { createEmptyWorkbenchLayout } from '../../src/shared/workbench-window.js';
import { createIpcTestHarness, type HarnessResult } from './ipc-test-harness.js';

test('拖出文件仅接受已授权窗口当前会话内的普通真实文件，并以绑定暂存副本交接', async () => {
  const snapshot = createEmptyWorkbenchLayout();
  const dragged: string[] = [];
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-workbench-drag-'));
  let dragStagingDir = '';
  const nonWinStagedSources = new Map<string, string>();
  const harness = createIpcTestHarness({
    workbench: ({ storageDir }) => {
      dragStagingDir = path.join(storageDir, 'drag-staging');
      return {
        dragStagingDir,
        startWorkbenchDrag: (_sender, draggedPath) => {
          dragged.push(draggedPath);
          if (process.platform === 'win32') {
            if (path.basename(draggedPath) === '附件.txt') {
              assert.equal(fs.readFileSync(draggedPath, 'utf8'), 'file');
            } else {
              assert.ok(fs.readFileSync(draggedPath).length > 0);
            }
            assert.throws(() => fs.writeFileSync(draggedPath, 'tamper'));
            assert.throws(() => fs.unlinkSync(draggedPath));
          }
        },
        ...(process.platform === 'win32' ? {} : {
          stageWorkbenchDragFile: async ({ canonicalPath }) => {
            const outDir = path.join(dragStagingDir, 'staged');
            fs.mkdirSync(outDir, { recursive: true });
            const staged = path.join(outDir, path.basename(canonicalPath));
            fs.copyFileSync(canonicalPath, staged);
            nonWinStagedSources.set(fs.realpathSync.native(staged), canonicalPath);
            return staged;
          },
          resolveWorkbenchDragSourcePath: (stagedPath: string) => {
            try {
              return nonWinStagedSources.get(fs.realpathSync.native(stagedPath)) ?? null;
            } catch {
              return nonWinStagedSources.get(stagedPath) ?? null;
            }
          },
          releaseWorkbenchDragFile: async (stagedPath: string) => {
            try {
              nonWinStagedSources.delete(fs.realpathSync.native(stagedPath));
            } catch {
              nonWinStagedSources.delete(stagedPath);
            }
            fs.rmSync(stagedPath, { force: true });
          },
        }),
        workbenchLayout: {
          getSnapshot: () => snapshot,
          dispatch: () => snapshot,
          getWindowInfo: () => ({ role: 'main', windowId: 'main', tabId: null, sessionId: null }),
        },
      };
    },
  });
  try {
    const workspaceRoot = path.join(fixture, 'workspace');
    const outside = path.join(fixture, 'workspace-backup');
    const subdir = path.join(workspaceRoot, 'sub');
    fs.mkdirSync(subdir, { recursive: true });
    fs.mkdirSync(outside);
    const file = path.join(workspaceRoot, '附件.txt');
    const escaped = path.join(outside, '附件.txt');
    const hardlinkSrc = path.join(workspaceRoot, '硬链接源.txt');
    const hardlink = path.join(workspaceRoot, '硬链接.txt');
    fs.writeFileSync(file, 'file');
    fs.writeFileSync(escaped, 'outside');
    fs.writeFileSync(hardlinkSrc, 'hl');
    let hardlinkCreated = false;
    try {
      fs.linkSync(hardlinkSrc, hardlink);
      hardlinkCreated = true;
    } catch {
      // 个别受限环境若禁止硬链接则跳过此分支
    }
    const junction = path.join(workspaceRoot, 'escape');
    fs.symlinkSync(outside, junction, process.platform === 'win32' ? 'junction' : 'dir');
    const active = harness.runtime.service.createSession({ workspaceRoot, title: '拖拽' });
    const other = harness.runtime.service.createSession({ workspaceRoot, title: '其他会话' });
    snapshot.main.sessionId = active.id;
    const input = { sessionId: active.id, path: file };
    const channel = IPC_CHANNELS.WORKBENCH_START_DRAG;
    const dragRes = await harness.invoke(channel, input);
    assert.equal(dragRes.ok, true, JSON.stringify(dragRes));
    assert.equal(dragged.length, 1);
    const stagedPath = dragged[0]!;
    const stagingReal = fs.realpathSync.native(dragStagingDir);
    assert.equal(path.basename(stagedPath), '附件.txt');
    assert.notEqual(stagedPath, fs.realpathSync.native(file));
    assert.ok(stagedPath.toLowerCase().startsWith(stagingReal.toLowerCase()));
    assert.equal(fs.readFileSync(stagedPath, 'utf8'), 'file');

    // 将 extraRoots 加入白名单后，WORKBENCH_START_DRAG 仍必须前置拒绝拖出工作区外文件
    await harness.invoke(IPC_CHANNELS.SETTINGS_UPDATE, { extraRoots: [outside] });
    const extraRootDrag = await harness.invoke(channel, { ...input, path: escaped });
    assert.equal(extraRootDrag.ok, false);
    if (!extraRootDrag.ok) {
      assert.match(extraRootDrag.error.message, /只能拖出当前会话工作区内的文件/);
    }

    for (const override of [
      { sessionId: other.id }, { sessionId: 'not-valid\n' }, { path: '附件.txt' },
      { path: path.join(junction, '附件.txt') },
      { path: path.join(workspaceRoot, 'missing.txt') }, { path: workspaceRoot },
      ...(hardlinkCreated ? [{ path: hardlink }] : []),
    ]) {
      assert.equal((await harness.invoke(channel, { ...input, ...override })).ok, false);
    }
    assert.equal((await harness.invoke(channel, input, { senderFrame: { url: 'https://example.test/' } })).ok, false);
    assert.equal(dragged.length, 1);

    // 拖出的暂存副本若落回工作台资源树，必须静默忽略而不报错或重复导入
    const reimportStaged = await harness.invoke<WorkbenchImportResult>(IPC_CHANNELS.WORKBENCH_IMPORT_PATHS, {
      requestId: crypto.randomUUID(),
      sessionId: active.id,
      targetDir: subdir,
      sourcePaths: [stagedPath],
    });
    assert.ok(reimportStaged.ok, JSON.stringify(reimportStaged));
    assert.equal(reimportStaged.data.changed, false);
    assert.equal(reimportStaged.data.skippedCount, 0);
    assert.equal(fs.existsSync(path.join(subdir, '附件.txt')), false);
    assert.equal(fs.existsSync(stagedPath), true);

    // 拖出的暂存副本若落回同一会话 Composer 附件栏，SESSION_INSPECT_ATTACHMENT 应映射回真实源文件并通过校验
    const inspectStagedSameSession = await harness.invoke<{
      state: string;
      attachment: { path: string; name: string } | null;
    }>(IPC_CHANNELS.SESSION_INSPECT_ATTACHMENT, {
      sessionId: active.id,
      workspaceRoot,
      path: stagedPath,
    });
    assert.equal(inspectStagedSameSession.ok, true);
    assert.equal(inspectStagedSameSession.data.state, 'ok');
    assert.equal(inspectStagedSameSession.data.attachment?.path, fs.realpathSync.native(file));

    // 未登记在活动拖出记录中的 drag-staging 文件不得通过附件校验（仍受 storageDir 保护策略拦截）
    const rogueStageDir = path.join(stagingReal, 'deadbeefdeadbeefdeadbeefdeadbeef');
    fs.mkdirSync(rogueStageDir, { recursive: true });
    const rogueStageFile = path.join(rogueStageDir, 'rogue.txt');
    fs.writeFileSync(rogueStageFile, 'rogue', 'utf8');
    const inspectRogue = await harness.invoke<{ state: string }>(IPC_CHANNELS.SESSION_INSPECT_ATTACHMENT, {
      sessionId: active.id,
      workspaceRoot,
      path: rogueStageFile,
    });
    assert.equal(inspectRogue.ok, true);
    assert.equal(inspectRogue.data.state, 'rejected');

    // 原生拖出的 .png 图片若落回同一会话 Composer 附件栏，SESSION_INSPECT_ATTACHMENT 应映射回工作区真实图片并通过校验；未登记的 .png 同样拦截
    const pngFile = path.join(workspaceRoot, '预览图.png');
    fs.writeFileSync(
      pngFile,
      Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'),
    );
    const pngDragRes = await harness.invoke(channel, { sessionId: active.id, path: pngFile });
    assert.equal(pngDragRes.ok, true, JSON.stringify(pngDragRes));
    const stagedPngPath = dragged[1]!;
    assert.equal(path.basename(stagedPngPath), '预览图.png');
    const inspectStagedPng = await harness.invoke<{
      state: string;
      attachment: { path: string; name: string; kind: string } | null;
      imageDataUrl: string | null;
    }>(IPC_CHANNELS.SESSION_INSPECT_ATTACHMENT, {
      sessionId: active.id,
      workspaceRoot,
      path: stagedPngPath,
    });
    assert.equal(inspectStagedPng.ok, true);
    assert.equal(inspectStagedPng.data.state, 'ok');
    assert.equal(inspectStagedPng.data.attachment?.kind, 'image');
    assert.equal(inspectStagedPng.data.attachment?.path, fs.realpathSync.native(pngFile));
    assert.ok(inspectStagedPng.data.imageDataUrl);

    const roguePngFile = path.join(rogueStageDir, 'rogue.png');
    fs.writeFileSync(roguePngFile, fs.readFileSync(pngFile));
    const inspectRoguePng = await harness.invoke<{ state: string }>(IPC_CHANNELS.SESSION_INSPECT_ATTACHMENT, {
      sessionId: active.id,
      workspaceRoot,
      path: roguePngFile,
    });
    assert.equal(inspectRoguePng.ok, true);
    assert.equal(inspectRoguePng.data.state, 'rejected');
  } finally {
    await harness.cleanupAsync();
    for (const cleaned of dragged) {
      if (process.platform === 'win32' && cleaned) {
        assert.equal(fs.existsSync(cleaned), false);
      }
    }
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('WorkbenchDragStager：拒绝联接根目录、启动清理仅回收合法 nonce 目录、空闲 TTL 自动释放句柄并清除副本', async () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-drag-stager-'));
  try {
    const outsideDir = path.join(fixture, 'outside');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'keep-me', 'utf8');

    const junctionRoot = path.join(fixture, 'junction-root');
    fs.symlinkSync(outsideDir, junctionRoot, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => new WorkbenchDragStager(junctionRoot), /符号链接或目录联接/);
    assert.equal(fs.readFileSync(path.join(outsideDir, 'secret.txt'), 'utf8'), 'keep-me');

    const cleanDir = path.join(fixture, 'clean-root');
    const safeNonce = '0123456789abcdef0123456789abcdef';
    const unownedNonce = '33333333333343338333333333333333';
    const swappedNonce = '44444444444444448444444444444444';
    const evilNonce = 'fedcba9876543210fedcba9876543210';
    fs.mkdirSync(path.join(cleanDir, safeNonce), { recursive: true });
    const orphanFile = path.join(cleanDir, safeNonce, 'orphan.txt');
    fs.writeFileSync(orphanFile, 'old', 'utf8');
    if (process.platform === 'win32') {
      fs.chmodSync(orphanFile, 0o444);
    }
    fs.mkdirSync(path.join(cleanDir, unownedNonce), { recursive: true });
    const unownedFile = path.join(cleanDir, unownedNonce, 'unowned.txt');
    fs.writeFileSync(unownedFile, 'keep-unregistered', 'utf8');

    const cleanRootReal = fs.realpathSync.native(cleanDir);
    const cleanRootStat = fs.lstatSync(cleanRootReal, { bigint: true });
    const cleanDirStat = fs.lstatSync(path.join(cleanDir, safeNonce), { bigint: true });
    const orphanStat = fs.lstatSync(orphanFile, { bigint: true });
    const manifestEntries: Array<Record<string, string>> = [
      {
        nonce: safeNonce,
        fileName: 'orphan.txt',
        stagedDev: orphanStat.dev.toString(),
        stagedIno: orphanStat.ino.toString(),
        nonceDirDev: cleanDirStat.dev.toString(),
        nonceDirIno: cleanDirStat.ino.toString(),
      },
    ];
    let swappedFile = '';
    if (process.platform === 'win32') {
      fs.mkdirSync(path.join(cleanDir, swappedNonce), { recursive: true });
      swappedFile = path.join(cleanDir, swappedNonce, 'swapped.txt');
      fs.writeFileSync(swappedFile, 'keep-wrong-ino', 'utf8');
      const swappedDirStat = fs.lstatSync(path.join(cleanDir, swappedNonce), { bigint: true });
      const swappedStat = fs.lstatSync(swappedFile, { bigint: true });
      manifestEntries.push({
        nonce: swappedNonce,
        fileName: 'swapped.txt',
        stagedDev: swappedStat.dev.toString(),
        stagedIno: (swappedStat.ino + 1n).toString(),
        nonceDirDev: swappedDirStat.dev.toString(),
        nonceDirIno: swappedDirStat.ino.toString(),
      });
    }
    fs.writeFileSync(
      path.join(cleanDir, '.drag-staging-manifest.json'),
      JSON.stringify({
        version: 1,
        rootIdentity: `${cleanRootStat.dev}:${cleanRootStat.ino}`,
        entries: manifestEntries,
      }),
      'utf8',
    );
    fs.mkdirSync(path.join(cleanDir, 'custom-dir'), { recursive: true });
    fs.writeFileSync(path.join(cleanDir, 'custom-dir', 'note.txt'), 'keep', 'utf8');
    fs.symlinkSync(outsideDir, path.join(cleanDir, evilNonce), process.platform === 'win32' ? 'junction' : 'dir');

    const cleanStager = new WorkbenchDragStager(cleanDir);
    try {
      await cleanStager.waitUntilReady();
      assert.equal(fs.existsSync(path.join(cleanDir, safeNonce)), false);
      assert.equal(fs.existsSync(path.join(cleanDir, '.drag-staging-manifest.json')), false);
      assert.equal(fs.readFileSync(unownedFile, 'utf8'), 'keep-unregistered');
      if (process.platform === 'win32') {
        assert.equal(fs.readFileSync(swappedFile, 'utf8'), 'keep-wrong-ino');
      }
      assert.equal(fs.readFileSync(path.join(cleanDir, 'custom-dir', 'note.txt'), 'utf8'), 'keep');
      assert.equal(fs.readFileSync(path.join(outsideDir, 'secret.txt'), 'utf8'), 'keep-me');
    } finally {
      await cleanStager.disposeAsync();
    }

    // 异步暂存等待期间若窗口切换会话，交接前二次复核必须拒绝调用 startWorkbenchDrag 并释放暂存副本
    const switchSnapshot = createEmptyWorkbenchLayout();
    const switchFixture = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-drag-switch-'));
    const switchStagingDir = path.join(switchFixture, 'staging');
    const switchedDragged: string[] = [];
    const releasedPaths: string[] = [];
    let switchHarness: HarnessResult | null = null;
    let firstSessId = '';
    try {
      switchHarness = createIpcTestHarness({
        workbench: {
          dragStagingDir: switchStagingDir,
          startWorkbenchDrag: (_sender, draggedPath) => { switchedDragged.push(draggedPath); },
          stageWorkbenchDragFile: async ({ canonicalPath }) => {
            const outDir = path.join(switchStagingDir, '0123456789abcdef0123456789abcdef');
            fs.mkdirSync(outDir, { recursive: true });
            const staged = path.join(outDir, path.basename(canonicalPath));
            fs.copyFileSync(canonicalPath, staged);
            // 模拟异步暂存耗时期间主窗切到另一个会话
            switchSnapshot.main.sessionId = 'sess_switched_other';
            return staged;
          },
          releaseWorkbenchDragFile: async (stagedPath) => {
            releasedPaths.push(stagedPath);
            fs.rmSync(stagedPath, { force: true });
          },
          workbenchLayout: {
            getSnapshot: () => switchSnapshot,
            dispatch: () => switchSnapshot,
            getWindowInfo: () => ({ role: 'main', windowId: 'main', tabId: null, sessionId: null }),
          },
        },
      });
      const ws = path.join(switchFixture, 'ws');
      fs.mkdirSync(ws, { recursive: true });
      const demoFile = path.join(ws, 'doc.txt');
      fs.writeFileSync(demoFile, 'hello', 'utf8');
      const s1 = switchHarness.runtime.service.createSession({ workspaceRoot: ws, title: '会话1' });
      firstSessId = s1.id;
      switchSnapshot.main.sessionId = firstSessId;
      const raceRes = await switchHarness.invoke(IPC_CHANNELS.WORKBENCH_START_DRAG, {
        sessionId: firstSessId,
        path: demoFile,
      });
      assert.equal(raceRes.ok, false);
      assert.equal(switchedDragged.length, 0);
      assert.equal(releasedPaths.length, 1);
      assert.equal(fs.existsSync(releasedPaths[0]!), false);
    } finally {
      await switchHarness?.cleanupAsync();
      fs.rmSync(switchFixture, { recursive: true, force: true });
    }

    if (process.platform === 'win32') {
      const ws = path.join(fixture, 'ws');
      fs.mkdirSync(ws, { recursive: true });
      const srcFile = path.join(ws, 'ttl-demo.txt');
      fs.writeFileSync(srcFile, 'ttl-data', 'utf8');
      const ttlStager = new WorkbenchDragStager(path.join(fixture, 'ttl-root'), { ttlMs: 80 });
      try {
        const staged = await ttlStager.stageFile({
          targetCanonical: fs.realpathSync.native(srcFile),
          workspaceRootReal: fs.realpathSync.native(ws),
        });
        assert.equal(fs.existsSync(staged.stagedPath), true);
        assert.throws(() => fs.unlinkSync(staged.stagedPath));
        await new Promise((resolve) => setTimeout(resolve, 260));
        assert.equal(fs.existsSync(staged.stagedPath), false);
      } finally {
        await ttlStager.disposeAsync();
      }

      // 暂存根目录同路径被置换为其他物理目录（dev/ino 变化）时，句柄锁清理必须拒绝删错新目录内容
      const swapBase = path.join(fixture, 'swap-root-test');
      const swapStageRoot = path.join(swapBase, 'staging');
      const archivedRoot = path.join(swapBase, 'archived-staging');
      const replacementRoot = path.join(swapBase, 'replacement-staging');
      fs.mkdirSync(swapStageRoot, { recursive: true });
      const origRootStat = fs.lstatSync(swapStageRoot, { bigint: true });
      const swapStager = new WorkbenchDragStager(swapStageRoot, { cleanExisting: false });
      try {
        const swapStaged = await swapStager.stageFile({
          targetCanonical: fs.realpathSync.native(srcFile),
          workspaceRootReal: fs.realpathSync.native(ws),
        });
        assert.equal(fs.existsSync(swapStaged.stagedPath), true);
        await swapStager.releaseStagedPath(swapStaged.stagedPath);
        assert.equal(fs.existsSync(swapStaged.stagedPath), false);
      } finally {
        await swapStager.disposeAsync();
      }

      const rogueNonce = 'abcdef0123456789abcdef0123456789';
      const rogueDirPath = path.join(replacementRoot, rogueNonce);
      fs.mkdirSync(rogueDirPath, { recursive: true });
      const rogueDirStat = fs.lstatSync(rogueDirPath, { bigint: true });
      const preciousPath = path.join(rogueDirPath, 'precious.txt');
      fs.writeFileSync(preciousPath, 'do-not-delete', 'utf8');
      const preciousStat = fs.lstatSync(preciousPath, { bigint: true });
      fs.renameSync(swapStageRoot, archivedRoot);
      fs.renameSync(replacementRoot, swapStageRoot);

      const swappedReal = fs.realpathSync.native(swapStageRoot);
      const swapCleanRes = await win32CleanStagedNonceDir(
        swappedReal,
        rogueNonce,
        origRootStat.dev.toString(),
        origRootStat.ino.toString(),
        {
          fileName: 'precious.txt',
          dev: preciousStat.dev.toString(),
          ino: preciousStat.ino.toString(),
          dirDev: rogueDirStat.dev.toString(),
          dirIno: rogueDirStat.ino.toString(),
        },
      );
      assert.equal(swapCleanRes.cleaned, false);
      assert.equal(swapCleanRes.retryable, false);
      assert.equal(
        fs.readFileSync(path.join(swapStageRoot, rogueNonce, 'precious.txt'), 'utf8'),
        'do-not-delete',
      );

      // live stageFile() 若发现暂存根目录已在调用前被替换为不同 dev/ino 目录，必须以 APPROVAL_MISMATCH 拒绝且零新建子目录
      const liveSwapRoot = path.join(swapBase, 'live-staging');
      const liveArchivedRoot = path.join(swapBase, 'live-archived-staging');
      const liveReplacementRoot = path.join(swapBase, 'live-replacement-staging');
      fs.mkdirSync(liveSwapRoot, { recursive: true });
      fs.mkdirSync(liveReplacementRoot, { recursive: true });
      const liveSwapStager = new WorkbenchDragStager(liveSwapRoot, { cleanExisting: false });
      try {
        fs.renameSync(liveSwapRoot, liveArchivedRoot);
        fs.renameSync(liveReplacementRoot, liveSwapRoot);
        await assert.rejects(
          () =>
            liveSwapStager.stageFile({
              targetCanonical: fs.realpathSync.native(srcFile),
              workspaceRootReal: fs.realpathSync.native(ws),
            }),
          (err: unknown) =>
            typeof err === 'object' &&
            err !== null &&
            (err as { code?: string }).code === 'APPROVAL_MISMATCH' &&
            /STAGE_DEST_ROOT_IDENTITY_MISMATCH/.test(String((err as { message?: string }).message)),
        );
        assert.deepEqual(fs.readdirSync(liveSwapRoot), []);
      } finally {
        await liveSwapStager.disposeAsync();
      }

      // 传预期文件与目录身份调用 win32CleanStagedNonceDir：dev/ino 不匹配时拒删保留（含文件已消失时的空目录），匹配时才清理
      const fileIdRoot = path.join(swapBase, 'file-identity-staging');
      const fileIdNonce = '11111111111111111111111111111111';
      const fileIdNonceDir = path.join(fileIdRoot, fileIdNonce);
      fs.mkdirSync(fileIdNonceDir, { recursive: true });
      const fileIdTarget = path.join(fileIdNonceDir, 'target.txt');
      fs.writeFileSync(fileIdTarget, 'keep-wrong-ino', 'utf8');
      const idRootReal = fs.realpathSync.native(fileIdRoot);
      const idRootStat = fs.lstatSync(idRootReal, { bigint: true });
      const idDirStat = fs.lstatSync(fileIdNonceDir, { bigint: true });
      const idFileStat = fs.lstatSync(fileIdTarget, { bigint: true });
      const wrongFileRes = await win32CleanStagedNonceDir(
        idRootReal,
        fileIdNonce,
        idRootStat.dev.toString(),
        idRootStat.ino.toString(),
        {
          fileName: 'target.txt',
          dev: idFileStat.dev.toString(),
          ino: (idFileStat.ino + 1n).toString(),
          dirDev: idDirStat.dev.toString(),
          dirIno: idDirStat.ino.toString(),
        },
      );
      assert.equal(wrongFileRes.cleaned, false);
      assert.equal(wrongFileRes.retryable, false);
      assert.equal(fs.readFileSync(fileIdTarget, 'utf8'), 'keep-wrong-ino');
      const rightFileRes = await win32CleanStagedNonceDir(
        idRootReal,
        fileIdNonce,
        idRootStat.dev.toString(),
        idRootStat.ino.toString(),
        {
          fileName: 'target.txt',
          dev: idFileStat.dev.toString(),
          ino: idFileStat.ino.toString(),
          dirDev: idDirStat.dev.toString(),
          dirIno: idDirStat.ino.toString(),
        },
      );
      assert.equal(rightFileRes.cleaned, true);
      assert.equal(fs.existsSync(fileIdTarget), false);
      assert.equal(fs.existsSync(fileIdNonceDir), false);

      // Spec P2 #1：预期文件已消失时，若空 nonce 目录被同名替换为不同 dev/ino 目录，仍必须拒删保留
      const emptyIdNonce = '77777777777747778777777777777777';
      const emptyIdNonceDir = path.join(idRootReal, emptyIdNonce);
      fs.mkdirSync(emptyIdNonceDir, { recursive: true });
      const emptyDirStat = fs.lstatSync(emptyIdNonceDir, { bigint: true });
      const wrongEmptyDirRes = await win32CleanStagedNonceDir(
        idRootReal,
        emptyIdNonce,
        idRootStat.dev.toString(),
        idRootStat.ino.toString(),
        {
          fileName: 'missing.txt',
          dev: idFileStat.dev.toString(),
          ino: idFileStat.ino.toString(),
          dirDev: emptyDirStat.dev.toString(),
          dirIno: (emptyDirStat.ino + 1n).toString(),
        },
      );
      assert.equal(wrongEmptyDirRes.cleaned, false);
      assert.equal(wrongEmptyDirRes.retryable, false);
      assert.equal(fs.existsSync(emptyIdNonceDir), true);
      const rightEmptyDirRes = await win32CleanStagedNonceDir(
        idRootReal,
        emptyIdNonce,
        idRootStat.dev.toString(),
        idRootStat.ino.toString(),
        {
          fileName: 'missing.txt',
          dev: idFileStat.dev.toString(),
          ino: idFileStat.ino.toString(),
          dirDev: emptyDirStat.dev.toString(),
          dirIno: emptyDirStat.ino.toString(),
        },
      );
      assert.equal(rightEmptyDirRes.cleaned, true);
      assert.equal(fs.existsSync(emptyIdNonceDir), false);

      // 受控故障注入：当目标 nonce 目录或文件已存在触发 APPROVAL_MISMATCH（STAGE_NONCE_DIR_EXISTS_RACE）时，
      // 上层 stageFile() catch 与后续重启启动清理均不得误删未在清单登记的原目录内容
      const conflictRoot = path.join(swapBase, 'conflict-preserve-staging');
      const conflictUuid = '22222222-2222-4222-8222-222222222222';
      const conflictNonce = '22222222222242228222222222222222';
      fs.mkdirSync(path.join(conflictRoot, conflictNonce), { recursive: true });
      const preservedConflictFile = path.join(conflictRoot, conflictNonce, 'ttl-demo.txt');
      fs.writeFileSync(preservedConflictFile, 'preserve-me-on-mismatch', 'utf8');
      const conflictStager = new WorkbenchDragStager(conflictRoot, { cleanExisting: false });
      const uuidSpy = vi.spyOn(crypto, 'randomUUID').mockReturnValueOnce(conflictUuid);
      try {
        await assert.rejects(
          () =>
            conflictStager.stageFile({
              targetCanonical: fs.realpathSync.native(srcFile),
              workspaceRootReal: fs.realpathSync.native(ws),
            }),
          (err: unknown) =>
            typeof err === 'object' &&
            err !== null &&
            (err as { code?: string }).code === 'APPROVAL_MISMATCH' &&
            /STAGE_NONCE_DIR_EXISTS_RACE/.test(String((err as { message?: string }).message)),
        );
        assert.equal(fs.readFileSync(preservedConflictFile, 'utf8'), 'preserve-me-on-mismatch');
      } finally {
        uuidSpy.mockRestore();
        await conflictStager.disposeAsync();
      }
      const restartStager = new WorkbenchDragStager(conflictRoot);
      try {
        await restartStager.waitUntilReady();
        assert.equal(fs.readFileSync(preservedConflictFile, 'utf8'), 'preserve-me-on-mismatch');
      } finally {
        await restartStager.disposeAsync();
      }

      // maxEntries=1 暂存进入 trimToLimitAsync 淘汰阶段后并发触发 disposeAsync()：必须走过淘汰后二次 disposed 检查并回收新建副本
      const raceTrimRoot = path.join(swapBase, 'trim-dispose-race');
      const raceTrimStager = new WorkbenchDragStager(raceTrimRoot, { maxEntries: 1, cleanExisting: false });
      await raceTrimStager.stageFile({
        targetCanonical: fs.realpathSync.native(srcFile),
        workspaceRootReal: fs.realpathSync.native(ws),
      });
      let enteredTrimEviction = false;
      let twoNonceDirsObservedDuringTrim = false;
      let pendingDispose: Promise<void> | null = null;
      const trimStagerInternal = raceTrimStager as unknown as {
        releaseAndRemove: (record: {
          nonce: string;
          fileName: string;
          stagedDev?: string;
          stagedIno?: string;
        }) => Promise<void>;
      };
      const origTrimRelease = trimStagerInternal.releaseAndRemove.bind(raceTrimStager);
      const trimSpy = vi.spyOn(trimStagerInternal, 'releaseAndRemove').mockImplementationOnce(async (rec) => {
        enteredTrimEviction = true;
        const hexDirs = fs.readdirSync(raceTrimRoot).filter((name) => /^[a-f0-9]{32}$/.test(name));
        twoNonceDirsObservedDuringTrim = hexDirs.length === 2;
        pendingDispose = raceTrimStager.disposeAsync();
        return origTrimRelease(rec);
      });
      try {
        const pendingSecondStage = raceTrimStager.stageFile({
          targetCanonical: fs.realpathSync.native(srcFile),
          workspaceRootReal: fs.realpathSync.native(ws),
        });
        await assert.rejects(() => pendingSecondStage, /拖出暂存服务已停止/);
        assert.equal(enteredTrimEviction, true);
        assert.equal(twoNonceDirsObservedDuringTrim, true);
        assert.ok(pendingDispose);
        await pendingDispose;
        assert.deepEqual(fs.readdirSync(raceTrimRoot), []);
      } finally {
        trimSpy.mockRestore();
        await raceTrimStager.disposeAsync();
      }

      // P1-2：releaseStagedPath 先摘除 records 再异步释放句柄并清理磁盘时，hasPendingCleanupWork 与 disposeAsync 必须等待该释放完成
      const releaseRoot = path.join(swapBase, 'release-inflight-dispose');
      const releaseStager = new WorkbenchDragStager(releaseRoot, { cleanExisting: false });
      let releaseStarted = false;
      let releaseGate!: () => void;
      const gatePromise = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      const relInternal = releaseStager as unknown as {
        releaseAndRemove: (record: {
          nonce: string;
          fileName: string;
          stagedDev?: string;
          stagedIno?: string;
        }) => Promise<void>;
      };
      const origRelRemove = relInternal.releaseAndRemove.bind(releaseStager);
      const relSpy = vi.spyOn(relInternal, 'releaseAndRemove').mockImplementationOnce(async (rec) => {
        releaseStarted = true;
        await gatePromise;
        return origRelRemove(rec);
      });
      try {
        const stagedItem = await releaseStager.stageFile({
          targetCanonical: fs.realpathSync.native(srcFile),
          workspaceRootReal: fs.realpathSync.native(ws),
        });
        const pendingRelease = releaseStager.releaseStagedPath(stagedItem.stagedPath);
        assert.equal(releaseStager.hasPendingCleanupWork(), true);
        let disposeSettled = false;
        const pendingRelDispose = releaseStager.disposeAsync().then(() => {
          disposeSettled = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 40));
        assert.equal(releaseStarted, true);
        assert.equal(disposeSettled, false);
        releaseGate();
        await pendingRelease;
        await pendingRelDispose;
        assert.equal(disposeSettled, true);
        assert.equal(releaseStager.hasPendingCleanupWork(), false);
        assert.deepEqual(fs.readdirSync(releaseRoot), []);
      } finally {
        releaseGate();
        relSpy.mockRestore();
        await releaseStager.disposeAsync();
      }

      // Spec P1 #1：外部进程持有暂存文件触发共享冲突删除失败时，清单条目必须保留且跨重启维持可重试，解锁后再重启彻底清净
      const lockRetryRoot = path.join(swapBase, 'locked-retry-preserve');
      const lockRetryStager = new WorkbenchDragStager(lockRetryRoot, { cleanExisting: false });
      const lockedStaged = await lockRetryStager.stageFile({
        targetCanonical: fs.realpathSync.native(srcFile),
        workspaceRootReal: fs.realpathSync.native(ws),
      });
      const extFd = fs.openSync(lockedStaged.stagedPath, 'r');
      let extClosed = false;
      try {
        await lockRetryStager.releaseStagedPath(lockedStaged.stagedPath);
        await lockRetryStager.disposeAsync();
        assert.equal(fs.existsSync(lockedStaged.stagedPath), true);
        assert.equal(fs.existsSync(path.join(lockRetryRoot, '.drag-staging-manifest.json')), true);

        const restartWhileLocked = new WorkbenchDragStager(lockRetryRoot);
        try {
          await restartWhileLocked.waitUntilReady();
        } finally {
          await restartWhileLocked.disposeAsync();
        }
        assert.equal(fs.existsSync(lockedStaged.stagedPath), true);
        assert.equal(fs.existsSync(path.join(lockRetryRoot, '.drag-staging-manifest.json')), true);

        fs.closeSync(extFd);
        extClosed = true;

        const restartAfterUnlock = new WorkbenchDragStager(lockRetryRoot);
        try {
          await restartAfterUnlock.waitUntilReady();
        } finally {
          await restartAfterUnlock.disposeAsync();
        }
        assert.deepEqual(fs.readdirSync(lockRetryRoot), []);
      } finally {
        if (!extClosed) {
          fs.closeSync(extFd);
        }
      }

      // R9-P1-2：启动清理遇到 manifest 临时不可读（EACCES/EBUSY）时不得清空或覆盖清单，恢复可读后再重启清理干净
      const unreadableRoot = path.join(swapBase, 'unreadable-manifest-preserve');
      const unreadableManifestPath = path.join(unreadableRoot, '.drag-staging-manifest.json');
      const setupUnreadable = new WorkbenchDragStager(unreadableRoot, { cleanExisting: false });
      const stagedBeforeReadFail = await setupUnreadable.stageFile({
        targetCanonical: fs.realpathSync.native(srcFile),
        workspaceRootReal: fs.realpathSync.native(ws),
      });
      const keepFd = fs.openSync(stagedBeforeReadFail.stagedPath, 'r');
      let keepClosed = false;
      try {
        await setupUnreadable.releaseStagedPath(stagedBeforeReadFail.stagedPath);
        await setupUnreadable.disposeAsync();
      } finally {
        fs.closeSync(keepFd);
        keepClosed = true;
      }
      assert.equal(keepClosed, true);
      const manifestRawBefore = fs.readFileSync(unreadableManifestPath, 'utf8');
      const unreadableManifestReal = fs.realpathSync.native(unreadableManifestPath).toLowerCase();
      const origReadFileSync = fs.readFileSync.bind(fs);
      const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementation(((target: fs.PathOrFileDescriptor, options?: never) => {
        if (typeof target === 'string' && path.resolve(target).toLowerCase() === unreadableManifestReal) {
          throw Object.assign(new Error('EACCES: transient manifest read failure'), { code: 'EACCES' });
        }
        return origReadFileSync(target, options);
      }) as typeof fs.readFileSync);
      try {
        const transientStager = new WorkbenchDragStager(unreadableRoot);
        try {
          await transientStager.waitUntilReady();
        } finally {
          await transientStager.disposeAsync();
        }
      } finally {
        readSpy.mockRestore();
      }
      assert.equal(fs.existsSync(unreadableManifestPath), true);
      assert.equal(fs.readFileSync(unreadableManifestPath, 'utf8'), manifestRawBefore);
      assert.equal(fs.existsSync(stagedBeforeReadFail.stagedPath), true);

      const recoveredFromReadFail = new WorkbenchDragStager(unreadableRoot);
      try {
        await recoveredFromReadFail.waitUntilReady();
      } finally {
        await recoveredFromReadFail.disposeAsync();
      }
      assert.deepEqual(fs.readdirSync(unreadableRoot), []);
    }

    // R9-P2-1：非 Win32 回退路径必须强制要求目录与文件四项身份齐全，缺字段或身份不符时拒绝删除
    const fallbackRoot = path.join(fixture, 'fallback-identity-check');
    fs.mkdirSync(fallbackRoot, { recursive: true });
    const fbRootReal = fs.realpathSync.native(fallbackRoot);
    const fbRootStat = fs.lstatSync(fbRootReal, { bigint: true });
    const fbRootIdentity = `${fbRootStat.dev}:${fbRootStat.ino}`;
    const fbNonce = 'abcdef0123456789abcdef0123456789';
    const fbNonceDir = path.join(fbRootReal, fbNonce);
    fs.mkdirSync(fbNonceDir, { recursive: true });
    const fbFilePath = path.join(fbNonceDir, 'fb.txt');
    fs.writeFileSync(fbFilePath, 'fallback-check\n', 'utf8');
    const fbDirStat = fs.lstatSync(fbNonceDir, { bigint: true });
    const fbFileStat = fs.lstatSync(fbFilePath, { bigint: true });

    const missingIdentityRes = removeNonceDirFallback(fbRootReal, fbRootIdentity, fbNonce, 'fb.txt', {
      fileDev: fbFileStat.dev.toString(),
      fileIno: fbFileStat.ino.toString(),
      dirDev: fbDirStat.dev.toString(),
    });
    assert.equal(missingIdentityRes.cleaned, false);
    assert.equal(missingIdentityRes.retryable, false);
    assert.equal(missingIdentityRes.reason, 'MISSING_FALLBACK_IDENTITY');
    assert.equal(fs.existsSync(fbFilePath), true);
    assert.equal(fs.existsSync(fbNonceDir), true);

    const wrongInoRes = removeNonceDirFallback(fbRootReal, fbRootIdentity, fbNonce, 'fb.txt', {
      fileDev: fbFileStat.dev.toString(),
      fileIno: `${fbFileStat.ino + 99n}`,
      dirDev: fbDirStat.dev.toString(),
      dirIno: fbDirStat.ino.toString(),
    });
    assert.equal(wrongInoRes.cleaned, false);
    assert.equal(wrongInoRes.retryable, false);
    assert.equal(wrongInoRes.reason, 'STAGE_FILE_IDENTITY_MISMATCH');
    assert.equal(fs.existsSync(fbFilePath), true);

    const matchedFbRes = removeNonceDirFallback(fbRootReal, fbRootIdentity, fbNonce, 'fb.txt', {
      fileDev: fbFileStat.dev.toString(),
      fileIno: fbFileStat.ino.toString(),
      dirDev: fbDirStat.dev.toString(),
      dirIno: fbDirStat.ino.toString(),
    });
    assert.deepEqual(matchedFbRes, { cleaned: true, retryable: false });
    assert.equal(fs.existsSync(fbNonceDir), false);

    if (process.platform === 'win32') {
      // R10-P1-1：祖先目录发生真实 ERROR_ACCESS_DENIED (5)（C# 返回 VALIDATION_ERROR）时，清理必须判为可重试并保留清单；非纯目录永久失败仍结束重试
      const { execFileSync } = await import('node:child_process');
      const aclWs = path.join(fixture, 'r11-win32-ws');
      fs.mkdirSync(aclWs, { recursive: true });
      const aclSrcFile = path.join(aclWs, 'sample.txt');
      fs.writeFileSync(aclSrcFile, 'r11-sample\n', 'utf8');
      const aclParent = path.join(
        fixture,
        'acl-parent-SYMLINK_OR_JUNCTION_DETECTED-CLEAN_ROOT_IDENTITY_MISMATCH',
      );
      const aclStaging = path.join(aclParent, 'drag-staging');
      const setupAclStager = new WorkbenchDragStager(aclStaging, { cleanExisting: false });
      const aclStaged = await setupAclStager.stageFile({
        targetCanonical: fs.realpathSync.native(aclSrcFile),
        workspaceRootReal: fs.realpathSync.native(aclWs),
      });
      const aclManifestPath = path.join(aclStaging, '.drag-staging-manifest.json');
      const aclManifestBefore = fs.readFileSync(aclManifestPath, 'utf8');
      const aclRootReal = fs.realpathSync.native(aclStaging);
      const aclRootStat = fs.lstatSync(aclRootReal, { bigint: true });
      const aclNonceDir = path.dirname(aclStaged.stagedPath);
      const aclNonceSeg = path.basename(aclNonceDir);
      const aclDirStat = fs.lstatSync(aclNonceDir, { bigint: true });
      const aclFileStat = fs.lstatSync(aclStaged.stagedPath, { bigint: true });
      await win32ReleaseStagedFilePin(aclNonceSeg);

      const toggleParentListAcl = (action: 'deny' | 'allow') => {
        // Node 可能继承 PowerShell 7 的模块搜索路径，Windows PowerShell 5.1 须加载自身的权限模块。
        const ps = [
          "$ErrorActionPreference = 'Stop'",
          "Import-Module -Name ([IO.Path]::Combine($PSHOME, 'Modules', 'Microsoft.PowerShell.Security', 'Microsoft.PowerShell.Security.psd1'))",
          `$p = '${aclParent.replace(/'/g, "''")}'`,
          '$acl = Get-Acl -LiteralPath $p',
          '$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User',
          '$rule = New-Object System.Security.AccessControl.FileSystemAccessRule($sid, [System.Security.AccessControl.FileSystemRights]::ReadData, [System.Security.AccessControl.InheritanceFlags]::None, [System.Security.AccessControl.PropagationFlags]::None, [System.Security.AccessControl.AccessControlType]::Deny)',
          action === 'deny' ? '$acl.AddAccessRule($rule)' : '[void]$acl.RemoveAccessRuleAll($rule)',
          'Set-Acl -LiteralPath $p -AclObject $acl',
        ].join('; ');
        execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'pipe' });
      };

      toggleParentListAcl('deny');
      try {
        const directAccessDenied = await win32CleanStagedNonceDir(
          aclRootReal,
          aclNonceSeg,
          aclRootStat.dev.toString(),
          aclRootStat.ino.toString(),
          {
            fileName: path.basename(aclStaged.stagedPath),
            dev: aclFileStat.dev.toString(),
            ino: aclFileStat.ino.toString(),
            dirDev: aclDirStat.dev.toString(),
            dirIno: aclDirStat.ino.toString(),
          },
        );
        assert.equal(directAccessDenied.cleaned, false);
        assert.equal(directAccessDenied.retryable, true);

        const blockedAclStager = new WorkbenchDragStager(aclStaging);
        try {
          await blockedAclStager.waitUntilReady();
        } finally {
          await blockedAclStager.disposeAsync();
        }
        assert.equal(fs.existsSync(aclManifestPath), true);
        assert.equal(fs.readFileSync(aclManifestPath, 'utf8'), aclManifestBefore);
        assert.equal(fs.existsSync(aclStaged.stagedPath), true);
      } finally {
        toggleParentListAcl('allow');
        await setupAclStager.disposeAsync().catch(() => undefined);
      }

      const recoveredAfterAcl = new WorkbenchDragStager(aclStaging);
      try {
        await recoveredAfterAcl.waitUntilReady();
      } finally {
        await recoveredAfterAcl.disposeAsync();
      }
      assert.deepEqual(fs.readdirSync(aclStaging), []);

      // 永久结构异常（nonce 目标为普通文件 -> NONCE_DIR_NOT_PLAIN_DIR）仍必须判定不可重试并停止继续重试
      const permNonDirNonce = '77777777777747778777777777777777';
      const permRoot = path.join(fixture, 'perm-non-dir-root');
      fs.mkdirSync(permRoot, { recursive: true });
      const permPlainTarget = path.join(permRoot, permNonDirNonce);
      fs.writeFileSync(permPlainTarget, 'plain-not-dir\n', 'utf8');
      const permRootReal = fs.realpathSync.native(permRoot);
      const permRootStat = fs.lstatSync(permRootReal, { bigint: true });
      const permPlainStat = fs.lstatSync(permPlainTarget, { bigint: true });
      const permRes = await win32CleanStagedNonceDir(
        permRootReal,
        permNonDirNonce,
        permRootStat.dev.toString(),
        permRootStat.ino.toString(),
        {
          fileName: 'ghost.txt',
          dev: permPlainStat.dev.toString(),
          ino: permPlainStat.ino.toString(),
          dirDev: permPlainStat.dev.toString(),
          dirIno: permPlainStat.ino.toString(),
        },
      );
      assert.equal(permRes.cleaned, false);
      assert.equal(permRes.retryable, false);
      assert.equal(fs.readFileSync(permPlainTarget, 'utf8'), 'plain-not-dir\n');

      // R10-P1-2：stageFile 遇到 send 超时但守护进程迟到完成时，迟到响应必须经 abandonedHandlers 自动接管、解锁并清净磁盘副本
      const warmLateRoot = path.join(fixture, 'late-stage-warm');
      const warmLateStager = new WorkbenchDragStager(warmLateRoot, { cleanExisting: false });
      try {
        await warmLateStager.stageFile({
          targetCanonical: fs.realpathSync.native(aclSrcFile),
          workspaceRootReal: fs.realpathSync.native(aclWs),
        });
      } finally {
        await warmLateStager.disposeAsync();
      }

      const lateRoot = path.join(fixture, 'late-stage-timeout');
      const lateSrc = path.join(aclWs, 'large-stage-32m.bin');
      fs.writeFileSync(lateSrc, Buffer.alloc(32 * 1024 * 1024, 0x41));
      const lateStager = new WorkbenchDragStager(lateRoot, {
        cleanExisting: false,
        stageTimeoutMs: 1,
      });
      let lateFailed = false;
      try {
        await assert.rejects(
          () =>
            lateStager.stageFile({
              targetCanonical: fs.realpathSync.native(lateSrc),
              workspaceRootReal: fs.realpathSync.native(aclWs),
            }),
          /超时/,
        );
        assert.equal(lateStager.hasPendingCleanupWork(), true);
        await lateStager.disposeAsync();
        assert.equal(lateStager.hasPendingCleanupWork(), false);
        assert.deepEqual(fs.readdirSync(lateRoot), []);

        // R13 Standards P1：原生拷贝/刷盘长期阻塞时，预写早身份已入清单，disposeAsync 在有限退出宽限内返回避免卡死 before-quit；will-quit 销毁守护进程后重启可确定性回收副本
        const stuckRoot = path.join(fixture, 'stuck-stage-quit');
        const stuckStager = new WorkbenchDragStager(stuckRoot, {
          cleanExisting: false,
          stageTimeoutMs: 120,
          disposeTimeoutMs: 180,
          stageHoldCopyMs: 4000,
        });
        await assert.rejects(
          () =>
            stuckStager.stageFile({
              targetCanonical: fs.realpathSync.native(aclSrcFile),
              workspaceRootReal: fs.realpathSync.native(aclWs),
            }),
          /超时/,
        );
        assert.equal(stuckStager.hasPendingCleanupWork(), true);
        const stuckManifestPath = path.join(stuckRoot, '.drag-staging-manifest.json');
        assert.equal(fs.existsSync(stuckManifestPath), true);
        const tDisposeStart = Date.now();
        await stuckStager.disposeAsync();
        const disposeElapsed = Date.now() - tDisposeStart;
        assert.equal(
          disposeElapsed < 2000,
          true,
          `Expected bounded disposeAsync, elapsed=${disposeElapsed}ms`,
        );
        disposeWin32HandleWorker();
        const recoveredStuck = new WorkbenchDragStager(stuckRoot);
        try {
          await recoveredStuck.waitUntilReady();
        } finally {
          await recoveredStuck.disposeAsync();
        }
        assert.deepEqual(fs.readdirSync(stuckRoot), []);

        // R14 Standards P1 #1：写恢复清单失败时，原生必须在写入任何文件字节/sleep 前立刻收到 FAIL 回执并自清残留
        const earlyFailRoot = path.join(fixture, 'early-manifest-fail');
        fs.mkdirSync(path.join(earlyFailRoot, '.drag-staging-manifest.json'), { recursive: true });
        const earlyFailStager = new WorkbenchDragStager(earlyFailRoot, {
          cleanExisting: false,
          stageHoldCopyMs: 4000,
        });
        const tEarlyFail0 = Date.now();
        try {
          await assert.rejects(
            () =>
              earlyFailStager.stageFile({
                targetCanonical: fs.realpathSync.native(aclSrcFile),
                workspaceRootReal: fs.realpathSync.native(aclWs),
              }),
            /EARLY_MANIFEST_PERSIST_FAILED/,
          );
          assert.equal(Date.now() - tEarlyFail0 < 2000, true);
          assert.deepEqual(fs.readdirSync(earlyFailRoot), ['.drag-staging-manifest.json']);
        } finally {
          await earlyFailStager.disposeAsync();
        }
      } catch (err) {
        lateFailed = true;
        throw err;
      } finally {
        if (lateFailed) {
          try {
            disposeWin32HandleWorker();
          } catch {
            // preserve inner assertion error
          }
          try {
            fs.rmSync(lateSrc, { force: true });
          } catch {
            // preserve inner assertion error
          }
          await lateStager.disposeAsync().catch(() => undefined);
        } else {
          fs.rmSync(lateSrc, { force: true });
          await lateStager.disposeAsync();
        }
      }
    }
  } finally {
    try {
      fs.rmSync(fixture, { recursive: true, force: true });
    } catch {
      // inner errors take precedence if worker handle lingered during failure
    }
  }
});

test('WorkbenchDragStager：启动清理超时退出保留恢复清单且重启后仅由新实例回收', async () => {
  if (process.platform !== 'win32') return;
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-drag-startup-timeout-'));
  const wsDir = path.join(fixture, 'ws');
  const srcFile = path.join(wsDir, 'seed.txt');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(srcFile, 'startup-timeout-payload', 'utf8');
  const startupRoot = path.join(fixture, 'startup-timeout-preserve');
  const blockerRoot = path.join(fixture, 'startup-blocker');
  let seedStager: WorkbenchDragStager | null = null;
  let blockerStager: WorkbenchDragStager | null = null;
  try {
    seedStager = new WorkbenchDragStager(startupRoot, { cleanExisting: false });
    const seedStaged = await seedStager.stageFile({
      targetCanonical: fs.realpathSync.native(srcFile),
      workspaceRootReal: fs.realpathSync.native(wsDir),
    });
    const seedManifestPath = path.join(startupRoot, '.drag-staging-manifest.json');
    const seedManifestRaw = fs.readFileSync(seedManifestPath, 'utf8');
    const seedNonceSeg = path.basename(path.dirname(seedStaged.stagedPath));
    await win32ReleaseStagedFilePin(seedNonceSeg);

    blockerStager = new WorkbenchDragStager(blockerRoot, {
      cleanExisting: false,
      stageTimeoutMs: 120,
      disposeTimeoutMs: 120,
      stageHoldCopyMs: 3500,
    });
    await assert.rejects(
      () =>
        blockerStager!.stageFile({
          targetCanonical: fs.realpathSync.native(srcFile),
          workspaceRootReal: fs.realpathSync.native(wsDir),
        }),
      /超时/,
    );

    const startupTimeoutStager = new WorkbenchDragStager(startupRoot, { disposeTimeoutMs: 120 });
    const tDispose0 = Date.now();
    await startupTimeoutStager.disposeAsync();
    assert.equal(Date.now() - tDispose0 < 2000, true);
    assert.equal(fs.existsSync(seedManifestPath), true);
    assert.equal(fs.readFileSync(seedManifestPath, 'utf8'), seedManifestRaw);
    assert.equal(fs.existsSync(seedStaged.stagedPath), true);

    // 仅释放阻塞的共享守护进程与不同目录的 blockerStager，绝不提前 dispose seedStager
    disposeWin32HandleWorker();
    await blockerStager.disposeAsync().catch(() => undefined);
    blockerStager = null;

    // 启动恢复前前条件证明：清单与副本仍完好留在 startupRoot 中
    assert.equal(fs.existsSync(seedManifestPath), true);
    assert.equal(fs.readFileSync(seedManifestPath, 'utf8'), seedManifestRaw);
    assert.equal(fs.existsSync(seedStaged.stagedPath), true);
    assert.equal(fs.readdirSync(startupRoot).includes(seedNonceSeg), true);

    const recoveredStartup = new WorkbenchDragStager(startupRoot);
    try {
      await recoveredStartup.waitUntilReady();
      assert.equal(fs.existsSync(seedManifestPath), false);
      assert.equal(fs.existsSync(seedStaged.stagedPath), false);
      assert.deepEqual(fs.readdirSync(startupRoot), []);
    } finally {
      await recoveredStartup.disposeAsync();
    }
  } finally {
    if (blockerStager) {
      disposeWin32HandleWorker();
      await blockerStager.disposeAsync().catch(() => undefined);
    }
    if (seedStager) {
      await seedStager.disposeAsync().catch(() => undefined);
    }
    try {
      fs.rmSync(fixture, { recursive: true, force: true });
    } catch {
      // inner errors take precedence if worker handle lingered during failure
    }
  }
}, 20_000);

test('经目录联接打开的工作区拖回同工作区其他子目录被静默拦截，且 SESSION_FORK 触发列表刷新', async () => {
  let sessionListChanges = 0;
  const harness = createIpcTestHarness({
    onSessionListChanged: () => { sessionListChanges += 1; },
  });
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-junction-ws-'));
  try {
    const realRoot = path.join(fixture, 'real-ws');
    const subA = path.join(realRoot, 'subA');
    const subB = path.join(realRoot, 'subB');
    fs.mkdirSync(subA, { recursive: true });
    fs.mkdirSync(subB, { recursive: true });
    const realFile = path.join(subA, 'demo.txt');
    fs.writeFileSync(realFile, 'hello', 'utf8');
    const wsJunction = path.join(fixture, 'link-ws');
    fs.symlinkSync(realRoot, wsJunction, process.platform === 'win32' ? 'junction' : 'dir');

    const sess = harness.runtime.service.createSession({ workspaceRoot: wsJunction, title: '联接工作区' });
    const dropBack = await harness.invoke<WorkbenchImportResult>(IPC_CHANNELS.WORKBENCH_IMPORT_PATHS, {
      requestId: crypto.randomUUID(),
      sessionId: sess.id,
      targetDir: subB,
      sourcePaths: [realFile],
    });
    assert.ok(dropBack.ok, JSON.stringify(dropBack));
    assert.equal(dropBack.data.changed, false);
    assert.equal(dropBack.data.skippedCount, 0);
    assert.equal(fs.existsSync(path.join(subB, 'demo.txt')), false);

    const turn = harness.runtime.storage.createTurn({
      id: 'turn_fork_notify',
      sessionId: sess.id,
      providerId: 'p',
      modelId: 'm',
    });
    const msg = harness.runtime.storage.upsertMessage({
      id: 'msg_fork_notify',
      sessionId: sess.id,
      turnId: turn.id,
      role: 'assistant',
      content: '已回复',
      status: 'completed',
    });
    sessionListChanges = 0;
    const forkRes = await harness.invoke(IPC_CHANNELS.SESSION_FORK, {
      sessionId: sess.id,
      atMessageId: msg.id,
    });
    assert.equal(forkRes.ok, true);
    assert.equal(sessionListChanges, 1);
  } finally {
    harness.cleanup();
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});
