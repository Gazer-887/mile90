import { t } from '@shared/i18n/index.js';
import { copyTextToClipboard, saveNewSessionDraft, setLiveNewSessionDraftSnapshot } from '@renderer/services/host-bridge';
import { redactDiagnosticText } from '@renderer/components/common/ErrorBoundary';
import { Button } from '@renderer/components/ui/Button';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { setLiveFullNewSessionDraftSnapshot } from '../../services/initial-send-recovery';
import type { useComposerDrafts } from '../../hooks/useComposerDrafts';
import { type useWindowState } from '../../hooks/useThemeAndWindowSync';
import { type useSessionState, type useSessionOrganization } from '../../hooks/useSessionController';
import { type useConversationActions } from '../../hooks/useConversationActions';

export function renderAppDialogs(
  windowState: ReturnType<typeof useWindowState>,
  sessionState: ReturnType<typeof useSessionState>,
  messageActions: ReturnType<typeof useConversationActions>,
  drafts: ReturnType<typeof useComposerDrafts>,
  organization: ReturnType<typeof useSessionOrganization>,
) {
  const {
    mainCrashDiagnostics, setMainCrashDiagnostics, setMainCrashRecoverToNewSession,
    mainCrashRecoverToNewSession, setMainBoundaryKey,
  } = windowState;
  const {
    activeSessionIdRef, toast, activeProjectId, deleteTarget, setDeleteTarget, orgBusy,
    deleteSectionTarget, setDeleteSectionTarget, removeProjectTarget, setRemoveProjectTarget,
  } = sessionState;
  const { handleAskAiDiagnostics } = messageActions;
  const { newSessionDraft, newSessionDraftTouchedRef, setNewSessionDraft } = drafts;
  const {
    handleNewSession, handleConfirmDeleteSession, handleConfirmDeleteSection,
    handleConfirmRemoveProject,
  } = organization;
  const deletingPermanently = deleteTarget?.deletedAt != null;
  return (
    <>
      <ModalDialog
        open={mainCrashDiagnostics !== null}
        onOpenChange={(open) => {
          if (!open) {
            setMainCrashDiagnostics(null);
            setMainCrashRecoverToNewSession(false);
          }
        }}
        title={t('workbench.dialogsDiagnostics')}
        description={
          mainCrashRecoverToNewSession || !activeSessionIdRef.current
            ? t('workbench.dialogsDiagnosticsNewDraft')
            : t('workbench.dialogsDiagnosticsCurrentDraft')
        }
        maxWidthClass="max-w-2xl"
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => {
                if (!mainCrashDiagnostics) return;
                const safeDiag = redactDiagnosticText(mainCrashDiagnostics);
                void copyTextToClipboard(safeDiag).then((ok) => {
                  toast?.show({
                    tone: ok ? 'success' : 'error',
                    message: ok ? t('workbench.dialogsDiagnosticsCopied') : t('workbench.dialogsDiagnosticsCopyFailed'),
                  });
                });
              }}
            >
              {t('workbench.dialogsCopyDiagnostics')}
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                const diag = mainCrashDiagnostics;
                if (!diag) return;
                const safeDiag = redactDiagnosticText(diag);
                if (!mainCrashRecoverToNewSession && activeSessionIdRef.current) {
                  setMainCrashRecoverToNewSession(false);
                  setMainCrashDiagnostics(null);
                  handleAskAiDiagnostics(safeDiag);
                  return;
                }
                const nextDraft = newSessionDraft.trim()
                  ? newSessionDraft.endsWith('\n')
                    ? `${newSessionDraft}\n${safeDiag}`
                    : `${newSessionDraft}\n\n${safeDiag}`
                  : safeDiag;
                newSessionDraftTouchedRef.current = true;
                setLiveFullNewSessionDraftSnapshot(nextDraft);
                setLiveNewSessionDraftSnapshot(nextDraft);
                setNewSessionDraft(nextDraft);
                saveNewSessionDraft(nextDraft);
                handleNewSession(activeProjectId);
                setMainBoundaryKey((k) => k + 1);
                setMainCrashRecoverToNewSession(false);
                setMainCrashDiagnostics(null);
              }}
            >
              {mainCrashRecoverToNewSession || !activeSessionIdRef.current
                ? t('workbench.dialogsMoveToNewDraft')
                : t('workbench.dialogsAddToCurrentDraft')}
            </Button>
          </>
        }
      >
        <pre className="max-h-[45vh] overflow-auto whitespace-pre-wrap break-words rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-3 font-[family-name:var(--font-mono)] text-[length:var(--fs-xs)] text-[var(--text-primary)]">
          {mainCrashDiagnostics ? redactDiagnosticText(mainCrashDiagnostics) : ''}
        </pre>
      </ModalDialog>

      {/* 普通删除只提供软删；废纸篓里的彻底删除走独立确认，不把两个不可逆程度不同的动作挤在一张卡里 */}
      <ModalDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        title={
          deleteTarget
            ? deletingPermanently
              ? t('workbench.dialogsPermanentlyDeleteSessionNamed', { title: deleteTarget.title || t('workbench.sessionUntitled') })
              : t('workbench.dialogsDeleteSessionNamed', { title: deleteTarget.title || t('workbench.sessionUntitled') })
            : deletingPermanently
              ? t('workbench.dialogsPermanentlyDeleteSession')
              : t('workbench.dialogsDeleteSession')
        }
        description={t('workbench.dialogsProjectFilesUnaffected')}
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeleteTarget(null)} disabled={orgBusy}>
              {t('workbench.shellCancel')}
            </Button>
            {deleteTarget?.deletedAt != null ? (
              <Button
                variant="danger"
                loading={orgBusy}
                onClick={() => void handleConfirmDeleteSession(true)}
              >
                {t('workbench.dialogsDeletePermanently')}
              </Button>
            ) : (
              <Button
                variant="primary"
                loading={orgBusy}
                onClick={() => void handleConfirmDeleteSession(false)}
              >
                {t('workbench.dialogsMoveToTrash')}
              </Button>
            )}
          </>
        }
      >
        <div className="space-y-2 text-[length:var(--fs-sm)] text-[var(--text-secondary)] leading-relaxed">
          {deletingPermanently ? (
            <p>
              <span className="font-medium text-[var(--status-danger)]">{t('workbench.dialogsDeletePermanently')}</span>
              {t('workbench.dialogsPermanentDeleteDetail')}
            </p>
          ) : (
            <p>
              <span className="font-medium text-[var(--text-primary)]">{t('workbench.dialogsMoveToTrash')}</span>
              {t('workbench.dialogsMoveToTrashDetail')}
            </p>
          )}
        </div>
      </ModalDialog>

      {/* 删除分组：只解散分组，会话不删 */}
      <ModalDialog
        open={deleteSectionTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteSectionTarget(null);
        }}
        title={
          deleteSectionTarget ? t('workbench.dialogsDeleteGroupNamed', { name: deleteSectionTarget.name }) : t('workbench.dialogsDeleteGroupQuestion')
        }
        description={t('workbench.dialogsKeepGroupSessions')}
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => setDeleteSectionTarget(null)}
              disabled={orgBusy}
            >
              {t('workbench.shellCancel')}
            </Button>
            <Button
              variant="danger"
              loading={orgBusy}
              onClick={() => void handleConfirmDeleteSection()}
            >
              {t('workbench.dialogsDeleteGroup')}
            </Button>
          </>
        }
      >
        <p className="text-[length:var(--fs-sm)] text-[var(--text-secondary)] leading-relaxed">
          {t('workbench.dialogsDeleteGroupDetail')}
        </p>
      </ModalDialog>

      {/* 移除项目：只解除归属 */}
      <ModalDialog
        open={removeProjectTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRemoveProjectTarget(null);
        }}
        title={removeProjectTarget ? t('workbench.dialogsRemoveProjectNamed', { name: removeProjectTarget.name }) : t('workbench.dialogsRemoveProjectQuestion')}
        description={t('workbench.dialogsKeepLocalData')}
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => setRemoveProjectTarget(null)}
              disabled={orgBusy}
            >
              {t('workbench.shellCancel')}
            </Button>
            <Button
              variant="danger"
              loading={orgBusy}
              onClick={() => void handleConfirmRemoveProject()}
            >
              {t('workbench.dialogsRemoveProject')}
            </Button>
          </>
        }
      >
        <div className="space-y-2 text-[length:var(--fs-sm)] text-[var(--text-secondary)] leading-relaxed">
          <p>
            {t('workbench.dialogsRemoveProjectDetailStart')}
            <span className="text-[var(--text-primary)]">{t('workbench.dialogsKeepProjectFiles')}</span>
            {t('workbench.dialogsRemoveProjectDetailEnd')}
          </p>
          <p className="text-[var(--text-muted)]">
            {t('workbench.dialogsAddProjectAgain')}
          </p>
        </div>
      </ModalDialog>
    </>
  );
}
