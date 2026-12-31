import { useI18n } from '@renderer/i18n';
import React, { useEffect, useRef, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import type { TranslationKey } from '@shared/i18n';
import type { ProviderConfigPublic } from '@shared/contracts';
import type {
  LocalQuotaLimitType,
  LocalQuotaRule,
  LocalQuotaWindowType,
} from '@shared/usage-analytics';
import { Button } from '@renderer/components/ui/Button';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { IconButton } from '@renderer/components/ui/IconButton';
import { FIELD_INPUT } from '@renderer/components/settings/utils/settings-prefs';

const WINDOW_OPTIONS = [
  ['5h', 'settings.a.usageV2.rules.window.5h'],
  ['daily', 'settings.a.usageV2.rules.window.daily'],
  ['weekly', 'settings.a.usageV2.rules.window.weekly'],
  ['monthly', 'settings.a.usageV2.rules.window.monthly'],
] as const satisfies ReadonlyArray<readonly [LocalQuotaWindowType, TranslationKey]>;

const LIMIT_OPTIONS = [
  ['requests', 'settings.a.usageV2.rules.limit.requests'],
  ['tokens', 'settings.a.usageV2.rules.limit.tokens'],
  ['USD', 'settings.a.usageV2.rules.limit.usd'],
] as const satisfies ReadonlyArray<readonly [LocalQuotaLimitType, TranslationKey]>;

let ruleSeq = 0;
export function createLocalQuotaRuleId(): string {
  ruleSeq += 1;
  return `local-rule-${Date.now().toString(36)}-${ruleSeq}`;
}

export interface UsageQuotaRulesModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  rules: readonly LocalQuotaRule[];
  monthlyBudget: { amount: number | null; currency: 'USD' | 'CNY' };
  providers: readonly ProviderConfigPublic[];
  privacyMaskEnabled?: boolean;
  onSaveRules: (rules: LocalQuotaRule[]) => Promise<void>;
  onSaveBudget: (budget: { amount: number | null; currency: 'USD' | 'CNY' }) => Promise<void>;
}

export const UsageQuotaRulesModal: React.FC<UsageQuotaRulesModalProps> = ({
  open,
  onOpenChange,
  rules,
  monthlyBudget,
  providers,
  privacyMaskEnabled = false,
  onSaveRules,
  onSaveBudget,
}) => {
  const { t } = useI18n();
  const [draft, setDraft] = useState<LocalQuotaRule[]>([]);
  const [budget, setBudget] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // R46 B#33：保存中途父级 settings 回流会重置草稿；保存期间禁止重置，
  // 规则写成功、预算写失败时也保留用户刚改的另一半，不让输入被抹掉。
  const savingRef = useRef(false);

  useEffect(() => {
    if (!open || savingRef.current) return;
    setDraft(rules.map((rule) => ({ ...rule })));
    setBudget(monthlyBudget.amount != null ? String(monthlyBudget.amount) : '');
    setError(null);
  }, [open, rules, monthlyBudget.amount]);

  const patchRule = (id: string, patch: Partial<LocalQuotaRule>) => {
    setDraft((current) => current.map((rule) => (rule.id === id ? { ...rule, ...patch } : rule)));
  };

  const addRule = () => {
    setDraft((current) => [...current, {
      id: createLocalQuotaRuleId(),
      providerId: providers[0]?.id ?? '',
      label: '',
      windowType: '5h',
      limitType: 'tokens',
      limitValue: 0,
    }]);
  };

  const handleSave = async () => {
    if (saving) return;
    const normalized: LocalQuotaRule[] = [];
    for (const rule of draft) {
      if (!rule.providerId || !rule.label.trim()) {
        setError(t('settings.a.usageV2.rules.invalid'));
        return;
      }
      if (!Number.isFinite(rule.limitValue) || rule.limitValue <= 0) {
        setError(t('settings.a.usageV2.rules.invalid'));
        return;
      }
      normalized.push({ ...rule, label: rule.label.trim() });
    }
    const budgetText = budget.trim().replace(',', '.');
    let budgetAmount: number | null = null;
    if (budgetText) {
      const parsed = Number(budgetText);
      if (!Number.isFinite(parsed) || parsed < 0) {
        setError(t('settings.a.usageV2.rules.budgetInvalid'));
        return;
      }
      budgetAmount = parsed;
    }
    setSaving(true);
    savingRef.current = true;
    setError(null);
    try {
      await onSaveRules(normalized);
      // 预算单独提交：失败时保留刚才输入的规则与预算，提示可以重试，
      // 不关弹窗、不静默回滚已成功的规则。
      await onSaveBudget({ amount: budgetAmount, currency: monthlyBudget.currency });
      onOpenChange(false);
    } catch {
      setError(t('settings.a.usageV2.rules.saveFailed'));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  return (
    <ModalDialog
      open={open}
      onOpenChange={onOpenChange}
      title={t('settings.a.usageV2.rules.title')}
      description={t('settings.a.usageV2.rules.description')}
      maxWidthClass="max-w-[640px]"
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={saving}>
            {t('settings.a.usageV2.rules.cancel')}
          </Button>
          <Button onClick={() => void handleSave()} loading={saving} data-testid="usage-rules-save">
            {t('settings.a.usageV2.rules.save')}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        {draft.length === 0 ? (
          <div className="text-[length:var(--fs-sm)] text-[var(--text-muted)]">
            {t('settings.a.usageV2.rules.empty')}
          </div>
        ) : null}

        {draft.map((rule, index) => (
          <div
            key={rule.id}
            className="space-y-1.5 rounded-[var(--radius-tag)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/55 p-2.5"
          >
            <div className="grid gap-1.5 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_32px]">
              <input
                className={FIELD_INPUT}
                aria-label={t('settings.a.usageV2.rules.label')}
                placeholder={t('settings.a.usageV2.rules.label')}
                value={rule.label}
                onChange={(event) => patchRule(rule.id, { label: event.target.value })}
              />
              <select
                className={FIELD_INPUT}
                aria-label={t('settings.a.usageV2.rules.provider')}
                value={rule.providerId}
                onChange={(event) => patchRule(rule.id, { providerId: event.target.value })}
              >
                {providers.map((provider) => (
                  <option key={provider.id} value={provider.id}>{provider.name}</option>
                ))}
              </select>
              <IconButton
                label={t('settings.a.usageV2.rules.remove')}
                size="sm"
                onClick={() => setDraft((current) => current.filter((item) => item.id !== rule.id))}
              >
                <Trash2 className="icon-14" aria-hidden="true" />
              </IconButton>
            </div>
            <div className="grid gap-1.5 sm:grid-cols-3">
              <select
                className={FIELD_INPUT}
                aria-label={t('settings.a.usageV2.rules.window')}
                value={rule.windowType}
                onChange={(event) => patchRule(rule.id, { windowType: event.target.value as LocalQuotaWindowType })}
              >
                {WINDOW_OPTIONS.map(([value, labelKey]) => (
                  <option key={value} value={value}>{t(labelKey)}</option>
                ))}
              </select>
              <select
                className={FIELD_INPUT}
                aria-label={t('settings.a.usageV2.rules.limitType')}
                value={rule.limitType}
                onChange={(event) => patchRule(rule.id, { limitType: event.target.value as LocalQuotaLimitType })}
              >
                {LIMIT_OPTIONS.map(([value, labelKey]) => (
                  <option key={value} value={value}>{t(labelKey)}</option>
                ))}
              </select>
              <input
                type={privacyMaskEnabled && rule.limitType === 'USD' ? 'password' : 'number'}
                autoComplete="off"
                min={0}
                step="any"
                inputMode="decimal"
                className={FIELD_INPUT}
                aria-label={t('settings.a.usageV2.rules.limitValue')}
                placeholder={t('settings.a.usageV2.rules.limitValue')}
                value={Number.isFinite(rule.limitValue) ? String(rule.limitValue) : ''}
                onChange={(event) => patchRule(rule.id, { limitValue: Number(event.target.value) })}
                data-rule-index={index}
              />
            </div>
          </div>
        ))}

        <Button
          size="sm"
          variant="secondary"
          leftIcon={<Plus className="icon-14" aria-hidden="true" />}
          onClick={addRule}
        >
          {t('settings.a.usageV2.rules.add')}
        </Button>

        <div className="space-y-1 border-t border-[var(--border-hairline)] pt-2.5">
          <label className="block text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
            {t('settings.a.usageV2.rules.monthlyBudget')}
          </label>
          <input
            type={privacyMaskEnabled ? 'password' : 'number'}
            autoComplete="off"
            min={0}
            step="any"
            inputMode="decimal"
            className={`${FIELD_INPUT} max-w-[220px]`}
            aria-label={t('settings.a.usageV2.rules.monthlyBudget')}
            placeholder={t('settings.a.usageV2.rules.monthlyBudgetPlaceholder')}
            value={budget}
            onChange={(event) => setBudget(event.target.value)}
          />
          <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
            {t('settings.a.usageV2.rules.monthlyBudgetHint')}
          </div>
        </div>

        {error ? (
          <div role="alert" className="text-[length:var(--fs-xs)] text-[var(--status-danger)]">{error}</div>
        ) : null}
      </div>
    </ModalDialog>
  );
};
