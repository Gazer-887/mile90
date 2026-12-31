import React from 'react';
import { t } from '@shared/i18n/index.js';
import type { PluginConfigField, PluginConfigSnapshot } from '@shared/plugin';
import { useI18n } from '../../i18n';
import { formatErrorMessage, getBridgeOrNull } from '../../services/host-bridge';
import { Button } from '../ui/Button';
import { SelectMenu } from '../ui/SelectMenu';

export interface PluginConfigFormProps {
  pluginId: string;
  schema: readonly PluginConfigField[];
  onSaved?: (snapshot: PluginConfigSnapshot) => void;
}

export interface PluginConfigFormBuildResult {
  ok: true;
  values: Record<string, unknown>;
}

export interface PluginConfigFormBuildError {
  ok: false;
  fieldErrors: Record<string, string>;
  message: string;
}

function getInitialFieldValue(field: PluginConfigField): unknown {
  if (field.type === 'secret') return '';
  if (field.defaultValue !== undefined) return field.defaultValue;
  if (field.type === 'boolean') return false;
  if (field.type === 'select') return field.options[0]?.value ?? '';
  return '';
}

export function createInitialConfigValues(
  schema: readonly PluginConfigField[],
  snapshot?: PluginConfigSnapshot | null,
): Record<string, unknown> {
  const next: Record<string, unknown> = {};
  const loaded = snapshot?.values ?? {};
  for (const field of schema) {
    if (field.type === 'secret') {
      // 绝不从快照读取或回显 secret 明文
      next[field.key] = '';
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(loaded, field.key) && loaded[field.key] !== undefined) {
      next[field.key] = loaded[field.key];
    } else {
      next[field.key] = getInitialFieldValue(field);
    }
  }
  return next;
}

/**
 * 迟到的配置快照只补齐用户尚未编辑过的字段；已编辑字段一律保留当前值，
 * 避免 loading 期间用户输入被 pluginGetConfig 回包覆盖。
 */
export function mergeSnapshotPreservingDirtyValues(
  schema: readonly PluginConfigField[],
  snapshot: PluginConfigSnapshot | null | undefined,
  currentValues: Record<string, unknown>,
  dirtyKeys: ReadonlySet<string>,
): Record<string, unknown> {
  const next = createInitialConfigValues(schema, snapshot);
  for (const key of dirtyKeys) {
    if (Object.prototype.hasOwnProperty.call(currentValues, key)) {
      next[key] = currentValues[key];
    }
  }
  return next;
}

export function buildPluginConfigPayload(
  schema: readonly PluginConfigField[],
  formValues: Record<string, unknown>,
  secretInputs: Record<string, string>,
  clearedSecrets: ReadonlySet<string>,
  secretKeysSet: ReadonlySet<string>,
): PluginConfigFormBuildResult | PluginConfigFormBuildError {
  const values: Record<string, unknown> = {};
  const fieldErrors: Record<string, string> = {};

  for (const field of schema) {
    if (field.type === 'secret') {
      const nextSecret = secretInputs[field.key] ?? '';
      const isCleared = clearedSecrets.has(field.key);
      if (isCleared) {
        values[field.key] = '';
      } else if (nextSecret.length > 0) {
        values[field.key] = nextSecret;
      } else if (field.required && !secretKeysSet.has(field.key)) {
        fieldErrors[field.key] = t('main.pluginFieldRequired', { label: field.label });
      }
      // 留空且未标记清除时，不发送该键以免误删系统凭证库中的已有密钥
      continue;
    }

    const raw = formValues[field.key];

    if (field.type === 'boolean') {
      values[field.key] = Boolean(raw);
      continue;
    }

    if (field.type === 'number') {
      const str = typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : '';
      if (!str) {
        if (field.required) {
          fieldErrors[field.key] = t('main.pluginNumberRequired', { label: field.label });
        }
        continue;
      }
      const num = Number(str);
      if (!Number.isFinite(num)) {
        fieldErrors[field.key] = t('main.pluginInvalidNumber', { label: field.label });
        continue;
      }
      values[field.key] = num;
      continue;
    }

    const text = typeof raw === 'string' ? raw.trim() : '';
    if (field.required && !text) {
      fieldErrors[field.key] = t('main.pluginFieldRequired', { label: field.label });
      continue;
    }
    values[field.key] = typeof raw === 'string' ? raw : '';
  }

  if (Object.keys(fieldErrors).length > 0) {
    return {
      ok: false,
      fieldErrors,
      message: t('main.pluginConfigFixErrors'),
    };
  }

  return { ok: true, values };
}

export const PluginConfigForm: React.FC<PluginConfigFormProps> = ({
  pluginId,
  schema,
  onSaved,
}) => {
  const { t } = useI18n();
  const [formValues, setFormValues] = React.useState<Record<string, unknown>>(() =>
    createInitialConfigValues(schema),
  );
  const [secretInputs, setSecretInputs] = React.useState<Record<string, string>>({});
  const [clearedSecrets, setClearedSecrets] = React.useState<Set<string>>(() => new Set());
  const [secretKeysSet, setSecretKeysSet] = React.useState<Set<string>>(() => new Set());
  const [fieldErrors, setFieldErrors] = React.useState<Record<string, string>>({});
  const [loading, setLoading] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [statusMessage, setStatusMessage] = React.useState<{
    kind: 'success' | 'error';
    text: string;
  } | null>(null);
  const dirtyFieldsRef = React.useRef<Set<string>>(new Set());

  React.useEffect(() => {
    dirtyFieldsRef.current = new Set();
  }, [pluginId]);

  React.useEffect(() => {
    let active = true;
    const bridge = getBridgeOrNull();
    if (!bridge?.pluginGetConfig) {
      setFormValues(createInitialConfigValues(schema));
      return () => {
        active = false;
      };
    }

    setLoading(true);
    setStatusMessage(null);
    bridge
      .pluginGetConfig({ pluginId })
      .then((snapshot) => {
        if (!active) return;
        setFormValues((current) => mergeSnapshotPreservingDirtyValues(
          schema,
          snapshot,
          current,
          dirtyFieldsRef.current,
        ));
        setSecretKeysSet(new Set(snapshot?.secretKeysSet ?? []));
        setSecretInputs((current) => {
          const next: Record<string, string> = {};
          for (const field of schema) {
            if (field.type !== 'secret') continue;
            if (dirtyFieldsRef.current.has(field.key)) next[field.key] = current[field.key] ?? '';
          }
          return next;
        });
        setClearedSecrets((current) => {
          const next = new Set<string>();
          for (const field of schema) {
            if (field.type === 'secret' && dirtyFieldsRef.current.has(field.key) && current.has(field.key)) {
              next.add(field.key);
            }
          }
          return next;
        });
        setFieldErrors((current) => {
          const next = { ...current };
          for (const key of dirtyFieldsRef.current) delete next[key];
          return next;
        });
      })
      .catch((err) => {
        if (!active) return;
        setStatusMessage({
          kind: 'error',
          text: t('main.pluginConfigLoadFailed', { error: formatErrorMessage(err).message }),
        });
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [pluginId, schema]);

  const handleFieldChange = (key: string, value: unknown) => {
    dirtyFieldsRef.current.add(key);
    setFormValues((prev) => ({ ...prev, [key]: value }));
    setFieldErrors((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const handlePickDirectory = async (field: { key: string; label: string }) => {
    const bridge = getBridgeOrNull();
    if (!bridge?.pickDirectory) {
      setFieldErrors((prev) => ({
        ...prev,
        [field.key]: t('main.pluginDirectoryPickerUnavailable'),
      }));
      return;
    }
    try {
      const { canceled, error, path } = await bridge.pickDirectory({ title: field.label });
      if (error) {
        setFieldErrors((prev) => ({ ...prev, [field.key]: error }));
        return;
      }
      if (!canceled && path) {
        handleFieldChange(field.key, path);
      }
    } catch (err) {
      setFieldErrors((prev) => ({
        ...prev,
        [field.key]: formatErrorMessage(err).message,
      }));
    }
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setStatusMessage(null);

    const built = buildPluginConfigPayload(
      schema,
      formValues,
      secretInputs,
      clearedSecrets,
      secretKeysSet,
    );
    if (!built.ok) {
      setFieldErrors(built.fieldErrors);
      setStatusMessage({ kind: 'error', text: built.message });
      return;
    }

    const bridge = getBridgeOrNull();
    if (!bridge?.pluginSaveConfig) {
      setStatusMessage({ kind: 'error', text: t('main.pluginConfigSaveUnavailable') });
      return;
    }

    setSaving(true);
    try {
      const snapshot = await bridge.pluginSaveConfig({
        pluginId,
        values: built.values,
      });
      setFormValues(createInitialConfigValues(schema, snapshot));
      setSecretKeysSet(new Set(snapshot?.secretKeysSet ?? []));
      setSecretInputs({});
      setClearedSecrets(new Set());
      setFieldErrors({});
      dirtyFieldsRef.current = new Set();
      setStatusMessage({ kind: 'success', text: t('main.pluginConfigSaved') });
      onSaved?.(snapshot);
    } catch (err) {
      const msg = formatErrorMessage(err).message;
      setStatusMessage({ kind: 'error', text: msg });
    } finally {
      setSaving(false);
    }
  };

  if (schema.length === 0) {
    return (
      <div className="rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
        {t('main.pluginConfigEmpty')}
      </div>
    );
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-3">
      {loading ? (
        <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">{t('main.pluginConfigLoading')}</div>
      ) : null}

      {schema.map((field) => {
        const inputId = `plugin-cfg-${pluginId}-${field.key}`;
        const errText = fieldErrors[field.key];

        if (field.type === 'boolean') {
          return (
            <div key={field.key} className="flex flex-col gap-1">
              <label
                htmlFor={inputId}
                className="inline-flex items-center gap-2 text-[length:var(--fs-xs)] font-medium text-[var(--text-primary)] cursor-pointer"
              >
                <input
                  id={inputId}
                  type="checkbox"
                  checked={Boolean(formValues[field.key])}
                  disabled={loading}
                  onChange={(e) => handleFieldChange(field.key, e.target.checked)}
                  className="h-3.5 w-3.5 rounded border border-[var(--border-strong)] accent-[var(--accent)]"
                />
                <span>{field.label}</span>
                {field.required ? <span className="text-[var(--status-danger)]">*</span> : null}
              </label>
              {field.description ? (
                <p className="text-[length:var(--fs-count)] text-[var(--text-muted)]">
                  {field.description}
                </p>
              ) : null}
              {errText ? (
                <p className="text-[length:var(--fs-count)] text-[var(--status-danger)]">{errText}</p>
              ) : null}
            </div>
          );
        }

        if (field.type === 'secret') {
          const isStored = secretKeysSet.has(field.key);
          const isMarkedClear = clearedSecrets.has(field.key);
          return (
            <div key={field.key} className="flex flex-col gap-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label
                  htmlFor={inputId}
                  className="text-[length:var(--fs-xs)] font-medium text-[var(--text-primary)]"
                >
                  {field.label}
                  {field.required ? <span className="ml-0.5 text-[var(--status-danger)]">*</span> : null}
                </label>
                {isStored && !isMarkedClear ? (
                  <span className="inline-flex items-center rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[length:var(--fs-count)] text-[var(--text-secondary)]">
                    {t('main.pluginSecretStored')}
                  </span>
                ) : null}
                {isMarkedClear ? (
                  <span className="inline-flex items-center rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[length:var(--fs-count)] text-[var(--status-danger)]">
                    {t('main.pluginSecretClearPending')}
                  </span>
                ) : null}
              </div>
              <div className="flex items-center gap-2">
                <input
                  id={inputId}
                  type="password"
                  autoComplete="new-password"
                  value={secretInputs[field.key] ?? ''}
                  disabled={loading}
                  onChange={(e) => {
                    const val = e.target.value;
                    dirtyFieldsRef.current.add(field.key);
                    setSecretInputs((prev) => ({ ...prev, [field.key]: val }));
                    if (val.length > 0) {
                      setClearedSecrets((prev) => {
                        if (!prev.has(field.key)) return prev;
                        const next = new Set(prev);
                        next.delete(field.key);
                        return next;
                      });
                    }
                    setFieldErrors((prev) => {
                      if (!prev[field.key]) return prev;
                      const next = { ...prev };
                      delete next[field.key];
                      return next;
                    });
                  }}
                  placeholder={isStored ? t('main.pluginSecretUpdate') : t('main.pluginSecretEnter')}
                  className="min-w-0 flex-1 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 py-1.5 text-[length:var(--fs-xs)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--border-strong)] focus:outline-none"
                />
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={loading}
                  onClick={() => {
                    dirtyFieldsRef.current.add(field.key);
                    setSecretInputs((prev) => ({ ...prev, [field.key]: '' }));
                    setClearedSecrets((prev) => {
                      const next = new Set(prev);
                      if (next.has(field.key)) {
                        next.delete(field.key);
                      } else {
                        next.add(field.key);
                      }
                      return next;
                    });
                  }}
                >
                  {isMarkedClear ? t('main.pluginSecretUndoClear') : t('main.pluginSecretClear')}
                </Button>
              </div>
              {field.description ? (
                <p className="text-[length:var(--fs-count)] text-[var(--text-muted)]">
                  {field.description}
                </p>
              ) : null}
              {errText ? (
                <p className="text-[length:var(--fs-count)] text-[var(--status-danger)]">{errText}</p>
              ) : null}
            </div>
          );
        }

        if (field.type === 'select') {
          return (
            <div key={field.key} className="flex flex-col gap-1">
              <div className="text-[length:var(--fs-xs)] font-medium text-[var(--text-primary)]">
                {field.label}
                {field.required ? <span className="ml-0.5 text-[var(--status-danger)]">*</span> : null}
              </div>
              <SelectMenu
                ariaLabel={field.label}
                value={typeof formValues[field.key] === 'string' ? (formValues[field.key] as string) : ''}
                options={field.options}
                disabled={loading}
                onValueChange={(value) => handleFieldChange(field.key, value)}
              />
              {field.description ? (
                <p className="text-[length:var(--fs-count)] text-[var(--text-muted)]">
                  {field.description}
                </p>
              ) : null}
              {errText ? (
                <p className="text-[length:var(--fs-count)] text-[var(--status-danger)]">{errText}</p>
              ) : null}
            </div>
          );
        }

        if (field.type === 'directory') {
          return (
            <div key={field.key} className="flex flex-col gap-1">
              <label
                htmlFor={inputId}
                className="text-[length:var(--fs-xs)] font-medium text-[var(--text-primary)]"
              >
                {field.label}
                {field.required ? <span className="ml-0.5 text-[var(--status-danger)]">*</span> : null}
              </label>
              <div className="flex items-center gap-2">
                <input
                  id={inputId}
                  type="text"
                  value={typeof formValues[field.key] === 'string' ? (formValues[field.key] as string) : ''}
                  disabled={loading}
                  onChange={(e) => handleFieldChange(field.key, e.target.value)}
                  placeholder={t('main.pluginDirectoryPlaceholder')}
                  className="min-w-0 flex-1 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 py-1.5 text-[length:var(--fs-xs)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--border-strong)] focus:outline-none"
                />
                <Button size="sm" variant="secondary" disabled={loading} onClick={() => void handlePickDirectory(field)}>
                  {t('main.pluginChooseDirectory')}
                </Button>
              </div>
              {field.description ? (
                <p className="text-[length:var(--fs-count)] text-[var(--text-muted)]">
                  {field.description}
                </p>
              ) : null}
              {errText ? (
                <p className="text-[length:var(--fs-count)] text-[var(--status-danger)]">{errText}</p>
              ) : null}
            </div>
          );
        }

        // string 或 number
        const inputType = field.type === 'number' ? 'number' : 'text';
        const rawVal = formValues[field.key];
        const strVal =
          typeof rawVal === 'string'
            ? rawVal
            : typeof rawVal === 'number' && Number.isFinite(rawVal)
              ? String(rawVal)
              : '';

        return (
          <div key={field.key} className="flex flex-col gap-1">
            <label
              htmlFor={inputId}
              className="text-[length:var(--fs-xs)] font-medium text-[var(--text-primary)]"
            >
              {field.label}
              {field.required ? <span className="ml-0.5 text-[var(--status-danger)]">*</span> : null}
            </label>
            <input
              id={inputId}
              type={inputType}
              value={strVal}
              disabled={loading}
              onChange={(e) => handleFieldChange(field.key, e.target.value)}
              className="rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 py-1.5 text-[length:var(--fs-xs)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--border-strong)] focus:outline-none"
            />
            {field.description ? (
              <p className="text-[length:var(--fs-count)] text-[var(--text-muted)]">
                {field.description}
              </p>
            ) : null}
            {errText ? (
              <p className="text-[length:var(--fs-count)] text-[var(--status-danger)]">{errText}</p>
            ) : null}
          </div>
        );
      })}

      <div className="flex flex-wrap items-center gap-2 pt-1">
        <Button type="submit" size="sm" variant="primary" loading={saving} disabled={loading}>
          {t('main.pluginSaveConfig')}
        </Button>
        {statusMessage ? (
          <span
            className={
              statusMessage.kind === 'error'
                ? 'text-[length:var(--fs-xs)] text-[var(--status-danger)]'
                : 'text-[length:var(--fs-xs)] text-[var(--text-secondary)]'
            }
          >
            {statusMessage.text}
          </span>
        ) : null}
      </div>
    </form>
  );
};
