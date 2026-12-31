import React, { useEffect, useRef, useState } from 'react';
import type { ProviderCustomIcon } from '@shared/contracts';
import { useI18n } from '@renderer/i18n';
import { Button } from '@renderer/components/ui/Button';
import { SelectMenu } from '@renderer/components/ui/SelectMenu';
import { fetchProviderFavicon } from '@renderer/services/host-bridge';
import { BrandLogo, BUILTIN_BRAND_IDS, isProviderIconDataUrl, PROVIDER_ICON_LIMIT, type BrandId } from './BrandLogo';
import { validateBaseUrl } from './ProviderDraft';

const MIME_BY_EXTENSION: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  svg: 'image/svg+xml',
};
const PREVIEW_SOURCE_SIZE = 96;

export const ProviderIconPicker: React.FC<{
  brand: BrandId;
  baseUrl: string;
  value: ProviderCustomIcon | null;
  onChange: (value: ProviderCustomIcon | null) => void;
  onBusyChange: (busy: boolean) => void;
}> = ({ brand, baseUrl, value, onChange, onBusyChange }) => {
  const { t } = useI18n();
  const fileInput = useRef<HTMLInputElement>(null);
  const request = useRef(0);
  const [busy, setBusy] = useState<'upload' | 'fetch' | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setBusy(null);
    onBusyChange(false);
    setError(null);
    return () => { request.current += 1; };
  }, [baseUrl, onBusyChange]);

  const run = async (mode: 'upload' | 'fetch', load: () => Promise<ProviderCustomIcon>) => {
    const token = ++request.current;
    setError(null);
    setBusy(mode);
    onBusyChange(true);
    try {
      const icon = await load();
      if (request.current === token) onChange(icon);
    } catch (err) {
      if (request.current === token) {
        setError(mode === 'fetch' ? t('settings.providerExtras.faviconFailed')
          : err instanceof Error ? err.message : t('settings.providerExtras.uploadFailed'));
      }
    } finally {
      if (request.current === token) {
        setBusy(null);
        onBusyChange(false);
      }
    }
  };

  const upload = (file: File) => run('upload', async () => {
    if (file.size > PROVIDER_ICON_LIMIT) throw new Error(t('settings.providerExtras.iconFileTooLarge'));
    const extension = file.name.split('.').at(-1)?.toLowerCase() ?? '';
    const mime = MIME_BY_EXTENSION[extension];
    if (!mime || (file.type && file.type !== mime)) throw new Error(t('settings.providerExtras.invalidIconType'));
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await file.arrayBuffer());
    } catch {
      throw new Error(t('settings.providerExtras.uploadFailed'));
    }
    const image = new Image();
    let dataUrl = 'data:' + mime + ';base64,' + btoa(String.fromCharCode(...bytes));
    try {
      if (mime === 'image/svg+xml') {
        const svg = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        const xml = new DOMParser().parseFromString(svg, 'image/svg+xml');
        if (xml.documentElement.localName !== 'svg' ||
          /<(?:script|foreignObject|!DOCTYPE|!ENTITY)|\bon\w+\s*=|javascript\s*:/i.test(svg) || svg.includes('\0')) {
          throw new Error();
        }
      }
      image.src = dataUrl;
      await image.decode();
    } catch {
      throw new Error(t('settings.providerExtras.invalidIconType'));
    }
    // 宿主限制的是编码串长度。原文件合规但 Base64 超限时，按图标尺寸缩小。
    if (!isProviderIconDataUrl(dataUrl)) {
      try {
        const canvas = document.createElement('canvas');
        const scale = Math.min(1, PREVIEW_SOURCE_SIZE / Math.max(image.naturalWidth, image.naturalHeight));
        canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
        const context = canvas.getContext('2d');
        if (!context) throw new Error();
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        dataUrl = canvas.toDataURL('image/png');
      } catch {
        throw new Error(t('settings.providerExtras.iconDataTooLarge'));
      }
    }
    if (!isProviderIconDataUrl(dataUrl)) throw new Error(t('settings.providerExtras.iconDataTooLarge'));
    return { kind: 'data-url', value: dataUrl };
  });

  const fetchIcon = () => run('fetch', async () => {
    const result = await fetchProviderFavicon({ baseUrl: baseUrl.trim() });
    if (!result.ok || result.icon.kind !== 'favicon' || !isProviderIconDataUrl(result.icon.value)) {
      throw new Error(t('settings.providerExtras.faviconFailed'));
    }
    return result.icon;
  });

  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        <span
          role="img"
          aria-label={t('settings.providerExtras.iconPreview')}
          className="grid size-9 shrink-0 place-items-center rounded-[var(--radius-control)] bg-[var(--bg-subtle)] text-[var(--text-secondary)]"
        >
          <BrandLogo brand={brand} customIcon={value} size={24} />
        </span>
        <input
          ref={fileInput}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/svg+xml,.png,.jpg,.jpeg,.webp,.svg"
          hidden
          onChange={event => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            if (file) void upload(file);
          }}
        />
        <Button size="sm" loading={busy === 'upload'} disabled={busy !== null} onClick={() => fileInput.current?.click()}>
          {t('settings.providerExtras.uploadIcon')}
        </Button>
        <Button size="sm" loading={busy === 'fetch'} disabled={busy !== null || !validateBaseUrl(baseUrl).ok} onClick={() => void fetchIcon()}>
          {t('settings.providerExtras.fetchFavicon')}
        </Button>
        <SelectMenu
          ariaLabel={t('settings.providerExtras.providerIcon')}
          className="min-w-32 flex-1"
          disabled={busy !== null}
          value={value?.kind === 'builtin' ? value.value : ''}
          options={[
            { value: '', label: t(value?.kind === 'favicon' ? 'settings.providerExtras.faviconIcon'
              : value?.kind === 'data-url' ? 'settings.providerExtras.uploadedIcon' : 'settings.providerExtras.autoIcon') },
            ...BUILTIN_BRAND_IDS.map(id => ({
              value: id,
              label: t(`settings.providerExtras.brand.${id}`),
            })),
          ]}
          onValueChange={id => {
            if (id) {
              setError(null);
              onChange({ kind: 'builtin', value: id });
            }
          }}
        />
        <Button size="sm" variant="ghost" disabled={busy !== null || !value} onClick={() => { setError(null); onChange(null); }}>
          {t('settings.providerExtras.resetIcon')}
        </Button>
      </div>
      <p className="m-0 text-[length:var(--fs-count)] text-[var(--text-muted)]">
        {t('settings.providerExtras.customIconDecorativeHint')}
      </p>
      {error ? <p role="alert" className="text-[length:var(--fs-xs)] text-[var(--status-danger)]">{error}</p> : null}
    </div>
  );
};
