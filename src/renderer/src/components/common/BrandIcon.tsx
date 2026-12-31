import { useI18n } from '@renderer/i18n';
import React, { useState } from 'react';
import brandMarkLightUrl from '../../assets/brand/brand-mark-light.png';
import brandMarkDarkUrl from '../../assets/brand/brand-mark-dark.png';

export interface BrandIconProps {
  size?: number;
  className?: string;
}

export const BrandIcon: React.FC<BrandIconProps> = ({ size = 24, className = '' }) => {
  const { t } = useI18n();
  const [lightFailed, setLightFailed] = useState(false);
  const [darkFailed, setDarkFailed] = useState(false);
  const brandName = t('common.brandName');

  const renderFallback = (slotClass: string) => (
    <span
      aria-hidden="true"
      style={{ width: size, height: size }}
      className={[
        slotClass,
        'inline-flex items-center justify-center rounded-[var(--radius-tag)]',
        'bg-[var(--accent)] text-[var(--accent-fg)] font-semibold text-[11px] shrink-0 select-none',
      ].join(' ')}
    >
      {brandName.slice(0, 1)}
    </span>
  );

  return (
    <span
      className={['inline-flex items-center justify-center shrink-0 select-none', className]
        .filter(Boolean)
        .join(' ')}
      style={{ width: size, height: size }}
    >
      {lightFailed ? (
        renderFallback('huaxin-brand-light')
      ) : (
        <img
          src={brandMarkLightUrl}
          alt={brandName}
          width={size}
          height={size}
          draggable={false}
          onError={() => setLightFailed(true)}
          style={{ width: size, height: size }}
          className="huaxin-brand-light object-contain shrink-0 select-none"
        />
      )}
      {darkFailed ? (
        renderFallback('huaxin-brand-dark')
      ) : (
        <img
          src={brandMarkDarkUrl}
          alt={brandName}
          width={size}
          height={size}
          draggable={false}
          onError={() => setDarkFailed(true)}
          style={{ width: size, height: size }}
          className="huaxin-brand-dark object-contain shrink-0 select-none"
        />
      )}
    </span>
  );
};
