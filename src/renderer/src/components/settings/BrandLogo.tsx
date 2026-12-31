import React from 'react';
import type { ProviderCustomIcon } from '@shared/contracts';
import {
  BRAND_BADGE_LABELS,
  brandOf,
  brandOfPreset,
  catalogBrandOfPreset,
  describeProviderEndpoint,
  OFFICIAL_BRAND_ENDPOINT_RULES,
  officialBrandOfHost,
  type BrandId,
  type KnownBrandId,
  type ProviderAccessKind,
  type ProviderCredentialKind,
  type ProviderEndpointSummary,
} from '@shared/provider-identity';

export {
  BRAND_BADGE_LABELS,
  brandOf,
  brandOfPreset,
  catalogBrandOfPreset,
  describeProviderEndpoint,
  OFFICIAL_BRAND_ENDPOINT_RULES,
  officialBrandOfHost,
  type BrandId,
  type KnownBrandId,
  type ProviderAccessKind,
  type ProviderCredentialKind,
  type ProviderEndpointSummary,
};

export const BUILTIN_BRAND_IDS = Object.keys(BRAND_BADGE_LABELS) as KnownBrandId[];
export const PROVIDER_ICON_LIMIT = 64 * 1024;

export function isProviderIconDataUrl(value: string): boolean {
  return value.length <= PROVIDER_ICON_LIMIT &&
    /^data:image\/(?:png|jpeg|webp|svg\+xml);base64,[A-Za-z0-9+/]+={0,2}$/.test(value);
}

/**
 * 供应商徽标渲染器：严格区分「系统核验官方端点标识」与「用户自定义装饰图标」。
 * - 上传图片、站点图标或手工选择的字母样式均仅标记为 `custom-decorative`，不授予 `data-brand-badge` 官方认证语义；
 * - 只有系统按官方端点或目录预设推导的默认徽标才携带 `data-brand-badge`。
 */
export const BrandLogo: React.FC<{
  brand: BrandId;
  customIcon?: ProviderCustomIcon | null;
  mode?: 'verified' | 'catalog';
  size?: number;
  className?: string;
}> = ({
  brand,
  customIcon,
  mode = 'verified',
  size = 18,
  className = 'shrink-0',
}) => {
  const [failedSrc, setFailedSrc] = React.useState<string>();
  const source = customIcon?.value;
  if (customIcon && customIcon.kind !== 'builtin' && source !== failedSrc && isProviderIconDataUrl(customIcon.value)) {
    return (
      <img
        src={customIcon.value}
        width={size}
        height={size}
        alt=""
        aria-hidden="true"
        data-icon-source="custom-decorative"
        data-verified-brand={brand}
        className={className + ' rounded-[var(--radius-tag)] object-contain'}
        onError={() => setFailedSrc(customIcon.value)}
      />
    );
  }
  // 用户自选或历史保存的 builtin 字母装饰图标：与系统认证徽标在属性和描边样式上严格隔离（虚线框 + custom-decorative）。
  if (customIcon?.kind === 'builtin' && Object.hasOwn(BRAND_BADGE_LABELS, customIcon.value)) {
    const decorativeKey = customIcon.value as KnownBrandId;
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        className={`${className} text-[var(--text-secondary)]`}
        data-icon-source="custom-decorative"
        data-custom-icon={decorativeKey}
        data-verified-brand={brand}
        aria-hidden="true"
      >
        <rect
          x="1"
          y="1"
          width="22"
          height="22"
          rx="6"
          fill="currentColor"
          fillOpacity="0.06"
          stroke="currentColor"
          strokeOpacity="0.32"
          strokeWidth="1"
          strokeDasharray="2.5 2"
        />
        <text
          x="12"
          y="12.2"
          textAnchor="middle"
          dominantBaseline="central"
          fontSize="10"
          fontWeight="600"
          letterSpacing="0.02em"
          fill="currentColor"
        >
          {BRAND_BADGE_LABELS[decorativeKey]}
        </text>
      </svg>
    );
  }
  if (brand === 'generic') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.6}
        strokeLinecap="round"
        strokeLinejoin="round"
        className={`${className} text-[var(--text-secondary)]`}
        data-icon-source="generic"
        data-brand-badge="generic"
        data-verified-brand="generic"
        aria-hidden="true"
      >
        <path d="M9 7V3M15 7V3M7 7h10v5a5 5 0 0 1-10 0zM12 17v4" />
      </svg>
    );
  }
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      className={`${className} text-[var(--text-secondary)]`}
      data-icon-source={mode === 'catalog' ? 'catalog-preset' : 'verified-endpoint'}
      data-brand-badge={brand}
      data-verified-brand={brand}
      aria-hidden="true"
    >
      <rect
        x="1"
        y="1"
        width="22"
        height="22"
        rx="6"
        fill="currentColor"
        fillOpacity="0.09"
        stroke="currentColor"
        strokeOpacity="0.22"
        strokeWidth="1"
      />
      <text
        x="12"
        y="12.2"
        textAnchor="middle"
        dominantBaseline="central"
        fontSize="10"
        fontWeight="600"
        letterSpacing="0.02em"
        fill="currentColor"
      >
        {BRAND_BADGE_LABELS[brand]}
      </text>
    </svg>
  );
};

export interface ProviderGroupHeaderProps {
  provider: {
    name: string;
    baseUrl?: string;
    presetId?: string | null;
    protocol?: string;
    customIcon?: ProviderCustomIcon | null;
  };
  customIcon?: ProviderCustomIcon | null;
  trailing?: React.ReactNode;
  className?: string;
}

/** 供应商分组头部：克制的 --bg-subtle 区分底色 + hairline 底分隔 + 中性原创双字母徽标。 */
export const ProviderGroupHeader: React.FC<ProviderGroupHeaderProps> = ({
  provider,
  customIcon = provider.customIcon,
  trailing,
  className = '',
}) => (
  <div
    className={[
      'flex items-center gap-1.5 px-2 py-1 mb-0.5 rounded-[var(--radius-tag)]',
      'bg-[var(--bg-subtle)] border-b border-[var(--border-hairline)]',
      'text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)] select-none',
      className,
    ].join(' ')}
  >
    <BrandLogo
      brand={brandOf({
        baseUrl: provider.baseUrl,
        name: provider.name,
        presetId: provider.presetId,
        protocol: provider.protocol,
      })}
      size={14}
      customIcon={customIcon}
      className="shrink-0"
    />
    <span className="min-w-0 truncate">{provider.name}</span>
    {trailing ? (
      <span className="ml-auto shrink-0 font-normal text-[var(--text-muted)]">{trailing}</span>
    ) : null}
  </div>
);
