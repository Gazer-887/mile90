import { useEffect, useRef, useState } from 'react';
import type { PermissionMode, ProviderConfigPublic, WorkMode } from '@shared/contracts';
import type { ModelMetadata } from '@renderer/types/bridge';
import { DEFAULT_APP_SETTINGS } from '@renderer/types/bridge';
import { loadReference } from '@shared/model-config/reference';
import type { ModelReference } from '@shared/model-config/types';
import { type ComposerHandle } from '@renderer/components/chat/Composer';
import { resolveInitialPermissionMode } from '../services/app-session-helpers';

export function useComposerModel() {
  const [providers, setProviders] = useState<ProviderConfigPublic[]>([]);
  const [modelMetadata, setModelMetadata] = useState<ModelMetadata[]>([]);
  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(null);
  const [selectedModelId, setSelectedModelId] = useState<string | null>(null);
  const [newSessionRouteGroupId, setNewSessionRouteGroupId] = useState<string | null>(null);
  const [reasoningEffort, setReasoningEffort] = useState<string | null>(null);

  // 公开参考数据懒加载：发送闸门与输入台共用同一档位解析（覆盖 > 推荐 > 端点元数据）。
  const [modelReference, setModelReference] = useState<ModelReference | null>(null);
  useEffect(() => {
    let alive = true;
    loadReference()
      .then((ref) => {
        if (alive) setModelReference(ref);
      })
      .catch(() => {
        // 参考数据不可用时回退端点元数据，不阻断发送。
      });
    return () => {
      alive = false;
    };
  }, []);
  const [newSessionPermission, setNewSessionPermission] = useState<PermissionMode>(() =>
    resolveInitialPermissionMode(DEFAULT_APP_SETTINGS),
  );
  // 新建会话页的工作模式与持续推进开关必须随创建会话一起交给宿主（D3），且两者正交独立。
  const [newSessionWorkMode, setNewSessionWorkMode] = useState<WorkMode>('chat');
  const [newSessionGoalEnabled, setNewSessionGoalEnabled] = useState(false);
  const handleNewSessionGoalEnabledChange = (next: boolean) => {
    setNewSessionGoalEnabled(next);
    if (!next) {
      setNewSessionWorkMode((prev) => (prev === 'goal' ? 'chat' : prev));
    }
  };

  const composerTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const composerHandleRef = useRef<ComposerHandle | null>(null);
  const newSessionComposerHandleRef = useRef<ComposerHandle | null>(null);

  return {
    providers, setProviders, modelMetadata, setModelMetadata, selectedProviderId,
    setSelectedProviderId, selectedModelId, setSelectedModelId, reasoningEffort,
    newSessionRouteGroupId, setNewSessionRouteGroupId,
    setReasoningEffort, modelReference, setNewSessionPermission, newSessionPermission,
    setNewSessionWorkMode, newSessionWorkMode, setNewSessionGoalEnabled,
    newSessionGoalEnabled, handleNewSessionGoalEnabledChange, composerTextareaRef,
    composerHandleRef, newSessionComposerHandleRef,
  };
}

export function useInitialModelEffort(
  modelState: ReturnType<typeof useComposerModel>,
) {
  const {
    providers, modelMetadata, selectedProviderId, selectedModelId, reasoningEffort,
    setReasoningEffort,
  } = modelState;

  useEffect(() => {
    if (reasoningEffort !== null) return;
    const prov =
      providers.find((p) => p.id === selectedProviderId) ??
      providers.find((p) => p.hasApiKey) ??
      providers[0] ??
      null;
    const modelId = selectedModelId ?? prov?.defaultModelId ?? null;
    if (!modelId) return;
    const meta = modelMetadata.find(
      (m) => m.modelId === modelId && (!prov || m.providerId === prov.id),
    );
    const fallback = meta?.defaultReasoningEffort ?? null;
    if (fallback && meta?.reasoningEfforts?.includes(fallback)) {
      setReasoningEffort(fallback);
    }
  }, [reasoningEffort, providers, selectedProviderId, selectedModelId, modelMetadata]);
}
