import { t } from './i18n/index.js';

/**
 * 新手首程与「从其他 AI 搬家」的门禁判定（E-14 + R-07）。
 *
 * **老用户零触发**是这里唯一重要的性质：首程弹窗对老用户出现一次，
 * 就是一次「我明明用了半年，你把我当新人」的冒犯。所以判定必须是
 * 「任一条件命中就永久跳过」，而不是「看起来像新用户就弹」。
 *
 * 判定放在纯函数里而不是组件里：这条规则的边界条件多（测试模式、软删会话、
 * 无 Key 的本地端点都算「用过」），混进组件就只能靠渲染结果反推。
 */

/** 判定所需的水合快照：每一项都必须**已经落定**，否则判定的是半成品。 */
export interface OnboardingSnapshot {
  /** 启动水合是否完成（供应商/会话/归档/软删/项目/设置全部落定）。 */
  bootHydrated: boolean;
  settings: {
    onboardingCompleted?: boolean;
    /** 显式重开入口：用户在设置里主动要求再看一遍。 */
    onboardingReopened?: boolean;
  };
  /** 供应商数（含没有 Key 的本地端点：配过就算用过）。 */
  providerCount: number;
  /** 活跃会话数。 */
  activeSessionCount: number;
  /** 归档会话数。 */
  archivedSessionCount: number;
  /** 软删会话数。 */
  deletedSessionCount: number;
  /** 项目数。 */
  projectCount: number;
  /** 是否内置演练沙箱（测试模式）：自动化与截图不该被首程弹窗挡住。 */
  isTestMode: boolean;
}

export type OnboardingDecision =
  | { show: false; reason: 'not-hydrated' | 'test-mode' | 'completed' | 'has-history' | 'has-provider' | 'has-project' }
  | { show: true; reason: 'reopened' | 'first-run' };

/**
 * 判定是否该弹首程。
 *
 * 顺序刻意从「最不该弹」排到「可以弹」：
 * ① 未水合 → 不判定（此时数据是空的，判定结果必然是「像新用户」）；
 * ② 测试模式 → 跳过（否则每张截图都带着引导遮罩）；
 * ③ 已完成过 → 跳过（除非用户显式重开）；
 * ④ 有任何会话（活跃/归档/软删）→ 跳过：软删也算，用户没清空过数据；
 * ⑤ 有任何供应商 → 跳过：配过端点就是老用户，哪怕那个端点没 Key；
 * ⑥ 有任何项目 → 跳过。
 */
export function decideOnboarding(snapshot: OnboardingSnapshot): OnboardingDecision {
  if (!snapshot.bootHydrated) return { show: false, reason: 'not-hydrated' };
  if (snapshot.isTestMode) return { show: false, reason: 'test-mode' };
  if (snapshot.settings.onboardingReopened === true) return { show: true, reason: 'reopened' };
  if (snapshot.settings.onboardingCompleted === true) return { show: false, reason: 'completed' };
  if (
    snapshot.activeSessionCount > 0 ||
    snapshot.archivedSessionCount > 0 ||
    snapshot.deletedSessionCount > 0
  ) {
    return { show: false, reason: 'has-history' };
  }
  if (snapshot.providerCount > 0) return { show: false, reason: 'has-provider' };
  if (snapshot.projectCount > 0) return { show: false, reason: 'has-project' };
  return { show: true, reason: 'first-run' };
}

/** 三步轻首程：大白话，不讲架构名词。 */
export interface OnboardingStep {
  id: string;
  title: string;
  body: string;
}

export const ONBOARDING_STEPS: readonly OnboardingStep[] = [
  {
    id: 'connect-model',
    get title() { return t('common.onboarding.step.connect-model.title'); },
    get body() { return t('common.onboarding.step.connect-model.body'); },
  },
  {
    id: 'open-folder',
    get title() { return t('common.onboarding.step.open-folder.title'); },
    get body() { return t('common.onboarding.step.open-folder.body'); },
  },
  {
    id: 'start-chat',
    get title() { return t('common.onboarding.step.start-chat.title'); },
    get body() { return t('common.onboarding.step.start-chat.body'); },
  },
];

/** 三档「10 秒学会」技巧卡：每张只讲一件事，配一个立刻能试的动作。 */
export interface TipCard {
  id: string;
  title: string;
  body: string;
  /** 用户照着做的那一步（写在卡片上，不含任何快捷键黑话）。 */
  tryIt: string;
}

export const TIP_CARDS: readonly TipCard[] = [
  {
    id: 'plan-first',
    get title() { return t('common.onboarding.tip.plan-first.title'); },
    get body() { return t('common.onboarding.tip.plan-first.body'); },
    get tryIt() { return t('common.onboarding.tip.plan-first.tryIt'); },
  },
  {
    id: 'permission',
    get title() { return t('common.onboarding.tip.permission.title'); },
    get body() { return t('common.onboarding.tip.permission.body'); },
    get tryIt() { return t('common.onboarding.tip.permission.tryIt'); },
  },
  {
    id: 'rewind',
    get title() { return t('common.onboarding.tip.rewind.title'); },
    get body() { return t('common.onboarding.tip.rewind.body'); },
    get tryIt() { return t('common.onboarding.tip.rewind.tryIt'); },
  },
];
