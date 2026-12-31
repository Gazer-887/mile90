import type { RendererBridge } from '../../shared/contracts.js';
import { unsupported } from '../errors.js';
import type { SessionService } from '../session-service.js';
import { recordAppliedManualFileChange } from '../tools/workbench-fs.js';

export function createCoreRendererBridge(service: SessionService): RendererBridge {
  return {
    async listProjects() {
      return service.listProjects();
    },
    async createProject(input) {
      return service.createProject(input);
    },
    async selectProject(projectId) {
      return service.selectProject(projectId);
    },
    async getActiveProject() {
      return service.getActiveProject();
    },
    async listSessions(projectId) {
      return service.listSessions(projectId);
    },
    // v14 会话组织（CLI 桥同步暴露，否则 RendererBridge 契约缺方法）
    async renameSession(input) {
      return service.renameSession(input);
    },
    async setSessionArchived(input) {
      return service.setSessionArchived(input);
    },
    async batchSetSessionArchived(input) {
      return service.batchSetSessionArchived(input);
    },
    async setSessionPinned(input) {
      return service.setSessionPinned(input);
    },
    async setSessionStarred(input) {
      return service.setSessionStarred(input);
    },
    async moveSessionToSection(input) {
      return service.moveSessionToSection(input);
    },
    async deleteSession(input) {
      return service.deleteSession(input);
    },
    async batchSoftDeleteSessions(input) {
      return service.batchSoftDeleteSessions(input);
    },
    async batchRestoreSessions(input) {
      return service.batchRestoreSessions(input);
    },
    async batchPurgeSessions(input) {
      return service.batchPurgeSessions(input);
    },
    async restoreSession(input) {
      return service.restoreSession(input.sessionId);
    },
    async listArchivedSessions(projectId) {
      return service.listArchivedSessions(projectId);
    },
    async listDeletedSessions(projectId) {
      return service.listDeletedSessions(projectId);
    },
    async listSessionSections(projectId) {
      return service.listSessionSections(projectId);
    },
    async createSessionSection(input) {
      return service.createSessionSection(input);
    },
    async renameSessionSection(input) {
      return service.renameSessionSection(input);
    },
    async deleteSessionSection(input) {
      return service.deleteSessionSection(input);
    },
    async renameProject(input) {
      return service.renameProject(input);
    },
    async removeProject(input) {
      return service.removeProject(input);
    },
    async listSideSessions(parentSessionId) {
      return service.listSideSessions(parentSessionId);
    },
    async createSession(input) {
      return service.createSession(input);
    },
    async createSideSession(input) {
      return service.createSideSession(input);
    },
    async getSession(sessionId) {
      return service.getSessionDetail(sessionId);
    },
    async saveDraft(input) {
      return service.saveDraft(input);
    },
    async setPermissionMode(sessionId, mode) {
      return service.setPermissionMode(sessionId, mode);
    },
    async setSessionModel(input) {
      const { sessionId, ...selection } = input;
      return service.setSessionModel(sessionId, selection);
    },
    async setWorkMode(input) {
      return service.setWorkMode(input);
    },
    async setSessionGoal(input) {
      return service.setSessionGoal(input);
    },
    async listTurnContinuations() {
      return service.listTurnContinuations();
    },
    async resumeTurnContinuation(sessionId) {
      return service.resumeTurnContinuation(sessionId);
    },
    async dismissTurnContinuation(sessionId) {
      service.dismissTurnContinuation(sessionId);
    },
    async saveGenuiPanel(input) {
      service.saveGenuiPanel(input);
      return { saved: true };
    },
    async resumeQueue(input) {
      const result = service.resumeQueue(input.sessionId);
      return { ...result, remaining: service.listQueuedMessages(input.sessionId) };
    },
    async removeQueuedMessage(input) {
      const removed = service.removeQueuedMessage(input.sessionId, input.messageId);
      return {
        removed,
        remaining: service.listQueuedMessages(input.sessionId),
      };
    },
    async reclaimQueuedMessage(input) {
      return service.reclaimQueuedMessage(input.sessionId, input.messageId);
    },
    async peekQueuedMessage(input) {
      return service.peekQueuedMessage(input.sessionId, input.messageId, { claim: input.claim });
    },
    async releaseQueuedReclaim(input) {
      service.releaseQueuedReclaim(input.sessionId, input.messageId);
      return { released: true };
    },
    async listTodos(input) {
      return service.listTodos(input.sessionId);
    },
    async clearTodos(input) {
      return service.clearTodos(input.sessionId);
    },
    async inspectAttachment(input) {
      return service.inspectAttachment(input);
    },
    async polishText(input) {
      return service.polishText(input);
    },
    async cancelPolish(input) {
      return service.cancelPolish(input.requestId);
    },
    async getVoiceEngineStatus() {
      // CLI 不加载插件（插件可能带 GUI 依赖），因此语音输入在 CLI 端不可用：
      // 如实说明「请用桌面端」，不假装已安装、也不谎称产品没做。
      return {
        installed: false,
        engineId: null,
        engineLabel: null,
        message:
          'CLI 端不加载插件，语音输入不可用。请在桌面端使用：安装语音输入插件后按向导下载引擎与模型即可录音转写。',
      };
    },
    async listPlugins() {
      // CLI 不加载插件（插件可能带 GUI 依赖）：如实返回空列表，不虚构条目。
      return { plugins: [], pluginsDir: '' };
    },
    async setPluginEnabled() {
      throw unsupported('插件启停（CLI 端不加载插件，请在桌面端操作）');
    },
    async invokePlugin() {
      throw unsupported('插件调用（CLI 端不加载插件，请在桌面端操作）');
    },
    async grantMicrophone() {
      // CLI 没有渲染层麦克风：如实报告不可用，不假装授权成功。
      return { granted: false, expiresInMs: 0 };
    },
    async revokeMicrophone() {
      return { revoked: true };
    },
    async send(input) {
      return service.send(input);
    },
    async sendQueuedMessageNow(input) {
      return service.sendQueuedMessageNow(input.sessionId, input.messageId);
    },
    async stop(sessionId) {
      return service.stop(sessionId);
    },
    async resume(input) {
      return service.resume(input);
    },
    subscribe(sessionId, listener) {
      return service.subscribe(sessionId, listener);
    },
    async respondApproval(input) {
      service.submitInteractiveApproval(input);
    },
    async getUsage(sessionId) {
      return service.getSessionUsage(sessionId);
    },
    async getContextXray(sessionId) {
      return service.getContextXray(sessionId);
    },
    async setContextBlock(input) {
      return service.setContextBlock(input);
    },
    async listProviderConfigs() {
      return service.listProviderConfigs();
    },
    async saveProviderConfig(input) {
      return service.saveProviderConfig(input);
    },
    async deleteProviderConfig(providerId) {
      return service.deleteProviderConfig(providerId);
    },
    async hasProviderKey(providerId) {
      return service.hasProviderKey(providerId);
    },
    async setProviderKey(input) {
      return service.setProviderKey(input);
    },
    async deleteProviderKey(providerId) {
      return service.deleteProviderKey(providerId);
    },
    async workbenchReadFile(input) {
      return service.getWorkbenchPort().readFile(input);
    },
    async workbenchReadFileRaw(input) {
      return service.getWorkbenchPort().readFileRaw(input);
    },
    async workbenchWriteFile(input) {
      // 手工保存与 Agent 写入走同一条 FileChange 记录：写盘成功即入库并广播 file.changed。
      // 手工编辑不属于任何活跃轮次，必须绕开轮次栅栏（否则活跃 run 期间会因 turnId 不匹配被拒）。
      const change = await service.getWorkbenchPort().writeFile(input);
      return recordAppliedManualFileChange(service, change);
    },
    async workbenchReadTree(input) {
      return service.getWorkbenchPort().readTree(input);
    },
    async workbenchGetDiff(input) {
      return service.getWorkbenchPort().getDiff(input);
    },
    async workbenchRestoreChange(input) {
      const port = service.getWorkbenchPort();
      if (!port.restoreFileChange) {
        throw unsupported('内容快照恢复（当前宿主未提供该能力）');
      }
      return port.restoreFileChange(input);
    },
    async workbenchPtyCreate(input) {
      return service.getWorkbenchPort().ptyCreate(input);
    },
    async workbenchPtyWrite(ptyId, data) {
      return service.getWorkbenchPort().ptyWrite(ptyId, data);
    },
    async workbenchPtyResize(ptyId, cols, rows) {
      return service.getWorkbenchPort().ptyResize(ptyId, cols, rows);
    },
    async workbenchPtyClose(ptyId) {
      return service.getWorkbenchPort().ptyClose(ptyId);
    },
    workbenchPtySubscribe(ptyId, listener) {
      return service.getWorkbenchPort().ptySubscribe(ptyId, listener);
    },
    async workbenchPtyTakeoverStart(input) {
      const port = service.getWorkbenchPort();
      if (!port.ptyStartTakeover) {
        throw unsupported('终端接管（当前宿主未提供该能力）');
      }
      return port.ptyStartTakeover(input.ptyId);
    },
    async workbenchPtyTakeoverEnd(input) {
      const port = service.getWorkbenchPort();
      if (!port.ptyEndTakeover) {
        throw unsupported('终端接管（当前宿主未提供该能力）');
      }
      return port.ptyEndTakeover(input.ptyId);
    },
  };
}
