import { useI18n } from '@renderer/i18n';

export function useBrandSlogan(): string {
  const { t } = useI18n();
  return t('common.brandSlogan');
}
