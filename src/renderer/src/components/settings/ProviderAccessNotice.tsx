import React from 'react';
import { useI18n } from '@renderer/i18n';

/**
 * 快速接入的通用免责说明。
 * 产品只提供配置入口与官方文档链接，不对服务商套餐的使用范围、账号处置与条款变更作担保。
 */
export const PROVIDER_ACCESS_NOTICE =
  'settings.b.providerAccessNotice.quickSetupProvidesConfigurationAndLinksTo';

export const ProviderAccessNotice: React.FC<{ className?: string }> = ({
  className = '',
}) => {
  const { t } = useI18n();
  return (
    <p
      className={[
        'm-0 border-t border-[var(--border-hairline)] pt-3 text-[length:var(--fs-xs)] leading-relaxed text-[var(--text-muted)]',
        className,
      ].join(' ')}
    >
      {t(PROVIDER_ACCESS_NOTICE)}
    </p>
  );
};
