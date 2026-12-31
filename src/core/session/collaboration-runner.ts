import type { CollaborationModelChoice, ModelTarget } from '../../shared/contracts.js';
import { validationError } from '../errors.js';
import type { SessionRuntimeState } from './session-state.js';

export function createSubagentRunner(state: SessionRuntimeState): {
  runTurn(input: { sessionId: string; text: string; modelId?: string | null; providerId?: string | null; model?: CollaborationModelChoice | null; coordinatorModel?: ModelTarget }): Promise<{ output: string }>;
  cancel(sessionId: string): void;
  isRunning(sessionId: string): boolean;
} {
  return {
    runTurn: async (input) => {
      const resolved = input.model || input.providerId || input.coordinatorModel
        ? await state.service.resolveCollaborationChoice(input.sessionId, input.model, { providerId: input.providerId, modelId: input.modelId }, input.coordinatorModel)
        : resolveTeamTurnModel(state, input.sessionId, input.modelId ?? null);
      const res = await state.service.resume({
        sessionId: input.sessionId,
        text: input.text,
        ...(resolved.providerId ? { providerId: resolved.providerId } : {}),
        ...(resolved.modelId ? { modelId: resolved.modelId } : {}),
      });
      return {
        output: res.continuedTurn?.assistantMessage?.content ?? '',
      };
    },
    cancel: (sessionId) => {
      state.service.stop(sessionId);
    },
    isRunning: (sessionId) => {
      if (state.activeRuns.has(sessionId)) return true;
      const lease = state.storage.getSessionLease(sessionId);
      return lease !== null && lease.expiresAt > state.clock.nowIso();
    },
  };
}

/**
 * 把本服务适配成团队的「会话运行端口」（结构与 `TeamSessionRunner` 一致，靠结构类型对齐，
 * 不 import team-service——避免两个核心模块互相依赖）。
 *
 * 三个决策写在类型里：
 * - `runTurn` 走 **resume → sendInternal**，绝不用 enqueue：队列在 stop/error 之后会暂停，
 *   唤醒一旦依赖队列，成员就会在「上一次被停止」之后永远叫不醒（复核 P2-2 结论）。
 * - `inject` 走既有 inject 通道：对正在干活的成员是插话，不是叠一轮（叠轮会抢租约）。
 * - `isRunning` 用内存活动态 + 有效租约两处事实：崩溃遗留的假 working 由它识别。
 */
export function createTeamRunner(state: SessionRuntimeState): {
  runTurn(input: { sessionId: string; text: string; internal?: boolean; modelId?: string | null; providerId?: string | null; model?: CollaborationModelChoice | null; coordinatorModel?: ModelTarget }): Promise<void>;
  inject(input: { sessionId: string; text: string; internal?: boolean }): void;
  cancel(sessionId: string): void;
  isRunning(sessionId: string): boolean;
} {
  return {
    runTurn: async (input) => {
      /**
       * 成员唤醒的模型回落（P0 双保险第二道，e2e-accept #202 真机抓出）。
       *
       * 问题：成员会话可能拿着 `providerId='default'` 或 NULL 进轮次（父会话没选过模型、
       * 或成员行被 `updateTeamMember({modelId:null})` 置空后重建）。`sendInternal` 会把它
       * 当真实供应商去建 provider，直接抛「供应商 default 未指定模型 ID」——
       * **产品默认路径（不点模型选择器就建队）全队一个人都跑不起来。**
       *
       * 数据层已做第一道（`createSession` 的 member 分支回落），这里是第二道：
       * 覆盖「会话已建好之后模型又被置空」与「成员行模型热切成 inherit 但父会话也没选」两种局面。
       *
       * 口径与 `resolveSessionModel(fallbackConfigured=true)` 逐条对齐，不另写一套：
       * ①空值/'default' 视为未选；②取首个有效已配置供应商；③model 缺失再补该供应商默认模型；
       * ④**一个供应商都没配时保持原样**——不伪造 id，让上层照常报「请先配置供应商」，
       * 那是有用的错误信息，比一个假 id 撞出来的内部异常好得多。
       */
      const resolved = input.model || input.providerId || input.coordinatorModel
        ? await state.service.resolveCollaborationChoice(input.sessionId, input.model, { providerId: input.providerId, modelId: input.modelId }, input.coordinatorModel)
        : resolveTeamTurnModel(state, input.sessionId, input.modelId ?? null);
      await state.service.send({
        sessionId: input.sessionId,
        text: input.text,
        internal: input.internal,
        ...(resolved.providerId ? { providerId: resolved.providerId } : {}),
        ...(resolved.modelId ? { modelId: resolved.modelId } : {}),
      });
    },
    inject: (input) => {
      const text = input.text.trim();
      if (!text) return;
      state.storage.enqueueMessage({ sessionId: input.sessionId, text, mode: 'inject',
        attachments: { attachments: [], internal: input.internal === true } });
    },
    cancel: (sessionId) => {
      state.service.stop(sessionId);
    },
    isRunning: (sessionId) => {
      if (state.activeRuns.has(sessionId)) return true;
      const lease = state.storage.getSessionLease(sessionId);
      return lease !== null && lease.expiresAt > state.clock.nowIso();
    },
  };
}

/**
 * 协作选模的统一入口：模糊偏好走可比较的定价，其余交给同步的 `resolveCollaborationModel`。
 *
 * 为什么要单独一层而不是把 `resolveCollaborationModel` 改成 async：
 * 那个方法是同步契约，已有调用方与测试直接按同步方式断言（`assert.deepEqual(..., {...})`）。
 * 只有「查 Key」这一步天然是异步的，把它隔离在这里，其余路径保持原样。
 */
export async function resolveCollaborationChoice(
  state: SessionRuntimeState,
  sessionId: string,
  choice?: CollaborationModelChoice | null,
  defaults?: { providerId?: string | null; modelId?: string | null },
  coordinatorModel?: ModelTarget,
): Promise<ModelTarget> {
  if (choice && 'preference' in choice) {
    return pickAffordableModel(state);
  }
  return state.service.resolveCollaborationModel(sessionId, choice, defaults, coordinatorModel);
}

/**
 * 「便宜点 / 用 Flash 档」这类模糊偏好的落地口径：只在**可比较**的前提下做决定，绝不按名字猜。
 *
 * 1. 候选 = 已配置供应商 × 已加入模型，且该供应商当前确实有可用 Key；
 * 2. 只保留 `/models` 报过完整价格的候选（输入与输出单价都非 null）；
 * 3. 同一币种内按「输入 + 输出」每百万 token 单价之和取最低，同价再按标识定序；
 * 4. 没有可比较候选、或候选跨币种无法换算时如实报错并列出候选，交用户显式选择。
 *
 * 为什么不按模型名挑（`*flash*` / `*mini*` 之类）：命名不是契约，同档位在不同厂商的
 * 实际价格与能力都可能不同。按名字挑等于把「看起来便宜」当成「确实便宜」，是伪造依据。
 */
async function pickAffordableModel(state: SessionRuntimeState): Promise<ModelTarget> {
  const configs = state.storage.listProviderConfigs();
  const all = configs.flatMap((config) =>
    [...new Set([...(config.models ?? []), config.defaultModelId].filter(Boolean))].map(
      (modelId) => ({ providerId: config.id, modelId }),
    ),
  );
  const describe = (items: ReadonlyArray<{ providerId: string; modelId: string }>): string =>
    items.map((item) => `${item.providerId}/${item.modelId}`).join('、') || '无';
  if (all.length === 0) {
    throw validationError('还没有配置可用的模型供应商，无法按价格挑选。');
  }

  const authorized: Array<{ providerId: string; modelId: string }> = [];
  // 串行查 Key 是有意的：必须知道**全部**候选里谁真的可用，才能比较价格；
  // 短路（拿到第一个可用的就停）会把更便宜的那个漏掉。
  for (const item of all) {
    if (await state.credentialPort.hasKey(item.providerId)) authorized.push(item);
  }
  if (authorized.length === 0) {
    throw validationError(
      `没有已配置 Key 的供应商，无法自动挑选；候选：${describe(all)}。请先在设置里配置 Key 或直接选择模型。`,
    );
  }

  let excludedByTools = 0;
  const priced = authorized.flatMap((item) => {
    const meta = state.providerPort.getCachedModelMetadata?.(item.providerId, item.modelId) ?? null;
    // 明确声明不支持工具调用的模型不能当协作成员：团队协作本身就靠工具循环干活。
    // null 是「端点没报」，不等于不支持，照常参与比较。
    if (meta?.supportsToolCalling === false) {
      excludedByTools += 1;
      return [];
    }
    const pricing = meta?.pricing ?? null;
    if (!pricing || pricing.inputPerMillion === null || pricing.outputPerMillion === null) {
      return [];
    }
    return [{
      ...item,
      currency: pricing.currency,
      unitPrice: pricing.inputPerMillion + pricing.outputPerMillion,
    }];
  });
  if (priced.length === 0) {
    // 归因必须准：用户看到「缺价格」就会去补价格，看到「不支持工具」才知道要换模型。
    if (excludedByTools === authorized.length) {
      throw validationError(
        `可用模型都声明不支持工具调用，无法承担团队协作；候选：${describe(authorized)}。请换一个支持工具的模型。`,
      );
    }
    throw validationError(
      `已配置模型都缺少价格数据，无法比较便宜程度；候选：${describe(authorized)}。请直接选择模型。`,
    );
  }

  const currencies = [...new Set(priced.map((item) => item.currency))];
  if (currencies.length > 1) {
    throw validationError(
      `候选模型的价格币种不一致（${currencies.join('、')}），无法直接比较；候选：${describe(priced)}。请直接选择模型。`,
    );
  }

  priced.sort(
    (a, b) =>
      a.unitPrice - b.unitPrice ||
      `${a.providerId}/${a.modelId}`.localeCompare(`${b.providerId}/${b.modelId}`),
  );
  const cheapest = priced[0]!;
  return { providerId: cheapest.providerId, modelId: cheapest.modelId };
}

export function resolveCollaborationModel(
  state: SessionRuntimeState,
  sessionId: string,
  choice?: CollaborationModelChoice | null,
  defaults?: { providerId?: string | null; modelId?: string | null },
  coordinatorModel?: ModelTarget,
): ModelTarget {
  const configs = state.storage.listProviderConfigs();
  const candidates = configs.flatMap((config) =>
    [...new Set([...(config.models ?? []), config.defaultModelId].filter(Boolean))]
      .map((modelId) => ({ providerId: config.id, modelId })),
  );
  const describeCandidates = () => candidates.map((item) => `${item.providerId}/${item.modelId}`).join('、') || '无';
  if (choice && 'preference' in choice) {
    // 模糊偏好要异步查 Key，只能从 `resolveCollaborationChoice` 进；这里是误用时的兜底。
    throw validationError(
      `该入口不能按价格自动挑选模型，请直接指定模型。已有候选：${describeCandidates()}`,
    );
  }
  const selected = choice ?? (() => {
    const seatProvider = (defaults?.providerId ?? '').trim();
    const seatModel = (defaults?.modelId ?? '').trim();
    // 席位只配了供应商、没配模型：用它自己的默认模型。绝不静默换成别的供应商——
    // 「配下的供应商被无声丢弃」会让用户以为设置没生效。
    if (seatProvider && !seatModel) {
      const config = configs.find((item) => item.id === seatProvider);
      // 供应商不存在与「存在但没默认模型」是两种故障，用户要改的地方不同。
      if (!config) {
        throw validationError(
          `席位指定的供应商 ${seatProvider} 不在已配置清单；可选：${configs.map((item) => item.id).join('、') || '无'}。`,
        );
      }
      const ownDefault = config.defaultModelId?.trim();
      if (ownDefault) return { providerId: seatProvider, modelId: ownDefault };
      throw validationError(
        `供应商 ${seatProvider} 没有默认模型，请补一个再协作，或直接指定模型。`,
      );
    }
    const providerForSeat = seatProvider || coordinatorModel?.providerId;
    if (seatModel && providerForSeat) return { providerId: providerForSeat, modelId: seatModel };
    return coordinatorModel;
  })();
  if (selected) {
    if (!candidates.some((item) => item.providerId === selected.providerId && item.modelId === selected.modelId)) {
      throw validationError(`模型 ${selected.providerId}/${selected.modelId} 不在已配置清单；候选：${describeCandidates()}`);
    }
    return selected;
  }
  const fallback = resolveTeamTurnModel(state, sessionId, defaults?.modelId ?? null);
  if (!fallback.providerId || !fallback.modelId) throw validationError(`没有可用的协作模型；候选：${describeCandidates()}`);
  return { providerId: fallback.providerId, modelId: fallback.modelId };
}

/**
 * 成员唤醒的模型解析（`createTeamRunner().runTurn` 的回落层专用）。
 *
 * 返回 `{ providerId, modelId }`，两者都可能为 null（表示「按原样走，让上层报缺供应商」）。
 *
 * 优先级（与 `resolveSessionModel(fallbackConfigured=true)` 同构，不另造口径）：
 * 1. 显式入参（`input.modelId` 等）—— 调用方最清楚；
 * 2. 会话行 / 本进程记住的最近模型 —— 沿用会话既有选择；
 * 3. **回落**：取首个有效已配置供应商 + 其默认模型 —— 这是本 P0 新增的一层。
 *
 * 为什么单独抽出来而不直接调 `resolveSessionModel`：那个方法要一个 `Session` 对象，
 * 且它的 `fallbackConfigured` 分支混着「记住的模型」与「最近轮次」两处状态，
 * 在成员唤醒场景里这两处都可能指向已删除的供应商。这里只用**当时库里真实存在的配置**，
 * 让「能跑起来」这件事不依赖历史残留。
 */
function resolveTeamTurnModel(state: SessionRuntimeState, sessionId: string, explicitModelId: string | null): { providerId: string | null; modelId: string | null } {
  const session = state.storage.getSession(sessionId);
  const remembered = state.lastModelBySession.get(sessionId);
  const rawProvider = (session?.providerId ?? remembered?.providerId ?? '').trim();
  const rawModel = (explicitModelId ?? session?.modelId ?? remembered?.modelId ?? '').trim();

  const unselected = (value: string): boolean =>
    value.length === 0 || value.toLowerCase() === 'default';

  let providerId = unselected(rawProvider) ? null : rawProvider;
  let modelId = unselected(rawModel) ? null : rawModel;

  if (providerId === null && session?.parentSessionId) {
    const pickPair = (
      p: string | null | undefined,
      m: string | null | undefined,
    ): { providerId: string; modelId: string | null } | null => {
      const pid = (p ?? '').trim();
      if (unselected(pid)) return null;
      const mid = (m ?? '').trim();
      return { providerId: pid, modelId: unselected(mid) ? null : mid };
    };
    const parent = state.storage.getSession(session.parentSessionId);
    const parentRemembered = state.lastModelBySession.get(session.parentSessionId);
    const parentTurn = [...state.storage.listTurns(session.parentSessionId)]
      .reverse()
      .find((turn) => Boolean(turn.providerId) && !unselected(turn.providerId ?? ''));
    const inherited =
      pickPair(parent?.providerId, parent?.modelId) ??
      pickPair(parentRemembered?.providerId, parentRemembered?.modelId) ??
      (parentTurn ? pickPair(parentTurn.providerId, parentTurn.modelId) : null);
    if (inherited) {
      providerId = inherited.providerId;
      if (modelId === null && inherited.modelId) {
        modelId = inherited.modelId;
      }
    }
  }

  if (providerId === null) {
    // 未选供应商：取首个有效已配置项（`id` 非空）。零配置时保持 null，不伪造。
    const first = state.storage.listProviderConfigs().find((config) => config.id.trim().length > 0);
    if (!first) return { providerId: null, modelId: null };
    providerId = first.id.trim();
    if (modelId === null && first.defaultModelId.trim().length > 0) {
      modelId = first.defaultModelId.trim();
    }
  }

  if (modelId === null) {
    // 供应商已定但模型缺：补该供应商的默认模型（与 resolveSessionModel 第二步同构）。
    const matched = state.storage.getProviderConfig(providerId);
    if (matched?.defaultModelId?.trim()) {
      modelId = matched.defaultModelId.trim();
    }
  }

  return { providerId, modelId };
}
