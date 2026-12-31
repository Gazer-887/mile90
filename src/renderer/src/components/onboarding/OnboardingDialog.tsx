import { useI18n } from '@renderer/i18n';
import { useState } from 'react';
import { Button } from '@renderer/components/ui/Button';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import {
  ONBOARDING_STEPS,
  TIP_CARDS,
} from '@shared/onboarding-gate';

/**
 * 60 秒新手首程 + 「10 秒学会」技巧卡（E-14）。
 *
 * 三步讲「怎么开始用」，三张卡讲「用的时候有什么省事的做法」。
 * 两段都只讲一件事、给一个立刻能试的动作——不讲架构名词，
 * 也不列一屏用户记不住的快捷键。
 *
 * 入口由 `decideOnboarding` 决定（见 onboarding-gate.ts）：这里只负责展示，
 * 不做「看起来像不像新用户」的判断。
 */
export function OnboardingDialog({
  open,
  onFinish,
  onSkip,
}: {
  open: boolean;
  /** 走完或跳过都要落 `onboardingCompleted`，否则每次启动都会再弹。 */
  onFinish: () => void;
  onSkip: () => void;
}) {
  const { t } = useI18n();
  const [phase, setPhase] = useState<'steps' | 'tips'>('steps');
  const [stepIndex, setStepIndex] = useState(0);
  const [tipIndex, setTipIndex] = useState(0);

  if (!open) return null;

  const step = ONBOARDING_STEPS[stepIndex];
  const tip = TIP_CARDS[tipIndex];
  const lastStep = stepIndex >= ONBOARDING_STEPS.length - 1;
  const lastTip = tipIndex >= TIP_CARDS.length - 1;

  return (
    <ModalDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onSkip();
      }}
      title={phase === 'steps' ? t('workbench.onboardingStepsTitle') : t('workbench.onboardingTipsTitle')}
      maxWidthClass="max-w-[460px]"
      placement="top"
      footer={
        <>
          <Button variant="ghost" onClick={onSkip}>
            {t('workbench.onboardingSkip')}
          </Button>
          {phase === 'steps' ? (
            <Button
              onClick={() => {
                if (lastStep) {
                  setPhase('tips');
                  setTipIndex(0);
                } else {
                  setStepIndex((value) => value + 1);
                }
              }}
            >
              {lastStep ? t('workbench.onboardingViewTips') : t('workbench.onboardingNextStep')}
            </Button>
          ) : (
            <Button
              onClick={() => {
                if (lastTip) onFinish();
                else setTipIndex((value) => value + 1);
              }}
            >
              {lastTip ? t('workbench.onboardingGetStarted') : t('workbench.onboardingNextTip')}
            </Button>
          )}
        </>
      }
    >
      {phase === 'steps' ? (
        <div className="space-y-3">
          <p className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
            {t('workbench.onboardingStepProgress', { index: stepIndex + 1, count: ONBOARDING_STEPS.length })}
          </p>
          <h3 className="m-0 text-[length:var(--fs-md)] font-medium text-[var(--text-primary)]">
            {step?.title}
          </h3>
          <p className="m-0 text-[length:var(--fs-sm)] leading-[var(--lh-base)] text-[var(--text-secondary)]">
            {step?.body}
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          <p className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
            {t('workbench.onboardingTipProgress', { index: tipIndex + 1, count: TIP_CARDS.length })}
          </p>
          <h3 className="m-0 text-[length:var(--fs-md)] font-medium text-[var(--text-primary)]">
            {tip?.title}
          </h3>
          <p className="m-0 text-[length:var(--fs-sm)] leading-[var(--lh-base)] text-[var(--text-secondary)]">
            {tip?.body}
          </p>
          <p className="m-0 rounded-[var(--radius-control)] bg-[var(--bg-subtle)] px-2.5 py-2 text-[length:var(--fs-sm)] text-[var(--text-primary)]">
            {tip ? t('workbench.onboardingTryIt', { action: tip.tryIt }) : null}
          </p>
        </div>
      )}
    </ModalDialog>
  );
}
