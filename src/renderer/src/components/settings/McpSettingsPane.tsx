import { getLocale, t } from '@shared/i18n/index.js';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { FileUp, Plug, Plus, ShieldCheck, Trash2 } from 'lucide-react';
import type {
  McpConfigInput, McpConfigPreview, McpLoadingPolicy, McpOverviewSnapshot,
  McpProjectTrustFile, McpServerDefinition, McpServerSummary,
} from '@shared/contracts';
import { Button } from '@renderer/components/ui/Button';
import { IconButton } from '@renderer/components/ui/IconButton';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { SelectMenu } from '@renderer/components/ui/SelectMenu';
import { PaneSwitch } from './PaneSwitch';
import { MasterDetailLayout } from './MasterDetailLayout';
import { formatErrorMessage } from '@renderer/services/host-bridge';
import { mcpHost } from '@renderer/services/mcp-host';

const island = 'min-w-0 space-y-3 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-4 py-3.5';
const field = 'w-full min-w-0 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2 text-[length:var(--fs-sm)] text-[var(--text-primary)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)]';
const bareField = 'min-w-0 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2 text-[length:var(--fs-sm)] text-[var(--text-primary)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)]';
const muted = 'text-[length:var(--fs-xs)] text-[var(--text-secondary)]';
const statusText = {
  get disabled() { return t('settings.c.mcp.disabled'); }, get untrusted() { return t('settings.c.mcp.awaitingTrust'); }, get disconnected() { return t('settings.c.mcp.disconnected'); },
  get connecting() { return t('settings.c.mcp.connecting'); }, get connected() { return t('settings.c.mcp.connected'); }, get failed() { return t('settings.c.mcp.connectionFailed'); },
} satisfies Record<McpServerSummary['status'], string>;
const sourceText = { get managed() { return t('settings.c.mcp.added'); }, get 'global-file'() { return t('settings.c.mcp.globalConfigurationFile'); }, get 'project-file'() { return t('settings.c.mcp.projectConfigurationFile'); } };
const transportText = { get stdio() { return t('settings.c.mcp.localProgram'); }, get http() { return t('settings.c.mcp.streamingHttp'); }, get sse() { return t('settings.c.mcp.serverSentEvents'); } };
const loadingText = { get auto() { return t('settings.c.mcp.automatic'); }, get 'always-full'() { return t('settings.c.mcp.alwaysProvideDirectly'); }, get 'always-deferred'() { return t('settings.c.mcp.alwaysLoadOnDemand'); } };
const MAX_IMPORT_SIZE = 262_144;

type ValueRow = { id: string; key: string; value: string };
type Draft =
  | { kind: 'import'; raw: string }
  | {
    kind: 'server'; id?: string; name: string; transport: McpServerDefinition['type'];
    endpoint: string; args: string; values: string; loading: McpLoadingPolicy; enabled: boolean;
    /** 界面上逐行编辑的「键 + 值」；空行要留在界面上，而 JSON 对象表达不了空行，故单独缓存。 */
    valueRows?: ValueRow[];
    /** 本地程序的启动参数按「参数值」逐行编辑，同样保留空行。 */
    argRows?: ValueRow[];
  };
type Confirmation =
  | { kind: 'save'; input: McpConfigInput; preview: McpConfigPreview }
  | { kind: 'trust'; file: McpProjectTrustFile }
  | { kind: 'remove'; server: McpServerSummary }
  | { kind: 'discard' };

let rowSequence = 0;
function newRow(key = '', value = ''): ValueRow {
  rowSequence += 1;
  return { id: `row-${rowSequence}`, key, value };
}

/** 键名里不能出现空白或等号，否则写进环境变量与请求头时会被解析成另一层结构。 */
const KEY_PATTERN = /^[^\s=]+$/;

/** 逐行检查：空行忽略，缺键、键名非法、键名重复都给出中文原因，就地提示。 */
function valueRowIssues(rows: ValueRow[]): (string | null)[] {
  const seen = new Set<string>();
  return rows.map((row) => {
    const key = row.key.trim();
    if (!key) return row.value.trim() ? t('settings.c.mcp.enterAKey') : null;
    if (!KEY_PATTERN.test(key)) return t('settings.c.mcp.keysCannotContainSpacesOrEquals');
    if (seen.has(key)) return t('settings.c.mcp.duplicateKey', { key });
    seen.add(key);
    return null;
  });
}

function rowsToValues(rows: ValueRow[]): Record<string, string> {
  const values: Record<string, string> = {};
  for (const row of rows) {
    const key = row.key.trim();
    if (key) values[key] = row.value;
  }
  return values;
}

function argsFromDraft(draft: ServerDraft): string[] {
  if (draft.argRows) {
    return draft.argRows.map((row) => row.value).filter((value) => value.trim().length > 0);
  }
  return draft.args.split(/\r?\n/).filter((line) => line.trim().length > 0);
}

function makeDraft(current?: McpServerSummary): Draft {
  const config = current?.definition;
  const endpoint = config ? config.type === 'stdio' ? config.command : config.url : '';
  const values = config ? config.type === 'stdio' ? config.env : config.headers : {};
  const args = config?.type === 'stdio' ? (config.args ?? []) : [];
  const entryRows = Object.entries(values ?? {});
  return {
    kind: 'server', id: current?.id, name: current?.name ?? '', transport: config?.type ?? 'stdio',
    endpoint, args: args.join('\n'),
    // 新建时先摆一行空行，保存时空行被忽略；编辑已有配置时按现有条目原样铺开。
    argRows: (args.length ? args : ['']).map((arg) => newRow('', arg)),
    values: JSON.stringify(values ?? {}, null, 2),
    valueRows: (entryRows.length ? entryRows : [['', ''] as [string, string]]).map(([key, value]) => newRow(key, value)),
    loading: current?.loading ?? 'auto', enabled: current?.enabled ?? true,
  };
}

export type ServerDraft = Extract<Draft, { kind: 'server' }>;

/** 把表单草稿整理成服务器配置；格式问题在这里用中文说清，不留给后端报错。 */
export function serverDraftToConfig(draft: ServerDraft): McpServerDefinition {
  if (!/^[A-Za-z0-9_-]{1,48}$/.test(draft.name.trim())) {
    throw new Error(t('settings.c.mcp.use148LettersDigitsHyphens'));
  }
  if (!draft.endpoint.trim()) {
    throw new Error(draft.transport === 'stdio' ? t('settings.c.mcp.enterTheProgramToStart') : t('settings.c.mcp.enterTheServerUrl'));
  }
  let values: Record<string, string>;
  if (draft.valueRows) {
    const firstIssue = valueRowIssues(draft.valueRows).find(Boolean);
    if (firstIssue) throw new Error(firstIssue);
    values = rowsToValues(draft.valueRows);
  } else {
    // 兼容没有逐行数据的老草稿（含旧配置导入路径）：仍按 JSON 对象解析。
    let parsed: unknown;
    try { parsed = JSON.parse(draft.values || '{}'); }
    catch { throw new Error(t('settings.c.mcp.enterAValidJsonObjectFor')); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(t('settings.c.mcp.enterAValidJsonObjectFor'));
    }
    values = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value !== 'string') throw new Error(t('settings.c.mcp.variableAndHeaderValuesMustBe'));
      values[key] = value;
    }
  }
  const flags = { enabled: draft.enabled, loading: draft.loading };
  return draft.transport === 'stdio'
    ? { ...flags, type: 'stdio', command: draft.endpoint.trim(), env: values, args: argsFromDraft(draft) }
    : { ...flags, type: draft.transport, url: draft.endpoint.trim(), headers: values };
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="block min-w-0 space-y-1.5"><span className="block text-[length:var(--fs-sm)] font-medium">{label}</span>{children}</label>;
}

/** 「键 + 值」增删行；启动参数复用同一套行编辑，只保留一个参数值输入框。 */
function RowEditor({ legend, rows, mode, busy, onChange }: {
  legend: string; rows: ValueRow[]; mode: 'pair' | 'list'; busy: boolean;
  onChange: (rows: ValueRow[]) => void;
}) {
  const issues = mode === 'pair' ? valueRowIssues(rows) : [];
  const patch = (index: number, next: Partial<ValueRow>) =>
    onChange(rows.map((row, at) => (at === index ? { ...row, ...next } : row)));
  return <div role="group" aria-label={legend} className="block min-w-0 space-y-1.5">
    <span className="block text-[length:var(--fs-sm)] font-medium">{legend}</span>
    {rows.length > 0 && <ul className="m-0 list-none space-y-1.5 p-0">
      {rows.map((row, index) => {
        const issue = issues[index] ?? null;
        const issueId = `mcp-${mode}-row-${index}-issue`;
        return <li key={row.id} className="flex min-w-0 flex-wrap items-start gap-1.5">
          {mode === 'pair' && <input
            className={`${bareField} flex-1 basis-32`}
            value={row.key}
            placeholder={t('settings.c.mcp.key')}
            disabled={busy}
            aria-label={t('settings.c.mcp.rowKey', { field: legend, number: index + 1 })}
            aria-invalid={issue ? true : undefined}
            aria-describedby={issue ? issueId : undefined}
            onChange={(event) => patch(index, { key: event.target.value })}
          />}
          <input
            className={`${bareField} flex-[2] basis-40`}
            value={row.value}
            placeholder={mode === 'pair' ? t('settings.c.mcp.value') : t('settings.c.mcp.argumentValue')}
            disabled={busy}
            aria-label={mode === 'pair' ? t('settings.c.mcp.rowValue', { field: legend, number: index + 1 }) : t('settings.c.mcp.item', { field: legend, number: index + 1 })}
            aria-invalid={issue ? true : undefined}
            aria-describedby={issue ? issueId : undefined}
            onChange={(event) => patch(index, { value: event.target.value })}
          />
          <IconButton label={t('settings.c.mcp.removeRow', { field: legend, number: index + 1 })} size="sm" disabled={busy}
            onClick={() => onChange(rows.filter((_, at) => at !== index))}>
            <Trash2 className="icon-14" aria-hidden="true" />
          </IconButton>
          {issue && <p id={issueId} className="m-0 basis-full text-[length:var(--fs-xs)] text-[var(--status-danger)]">{issue}</p>}
        </li>;
      })}
    </ul>}
    <Button type="button" size="sm" variant="ghost" leftIcon={<Plus className="icon-14" />} disabled={busy}
      onClick={() => onChange([...rows, newRow()])}>{mode === 'pair' ? t('settings.c.mcp.addRow') : t('settings.c.mcp.addArgument')}</Button>
  </div>;
}

export function McpSettingsPane({ workspaceRoot }: { workspaceRoot?: string | null }) {
  const root = workspaceRoot ?? null;
  const [snapshot, setSnapshot] = useState<McpOverviewSnapshot | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const busyRef = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const listAction = useRef<HTMLElement | null>(null);

  const update = useCallback(async (action: () => Promise<McpOverviewSnapshot | void>, id: string) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(id);
    setError(null);
    setNotice(null);
    try {
      const next = await action();
      if (next) setSnapshot(next);
    } catch (failure) {
      setError(formatErrorMessage(failure).message);
    } finally {
      setBusy(null);
      busyRef.current = false;
    }
  }, []);

  useEffect(() => {
    let dead = false;
    let pending = false;
    const refresh = async () => {
      if (busyRef.current || pending) return;
      pending = true;
      try {
        const next = await mcpHost.overview(root);
        if (!dead && !busyRef.current) setSnapshot(next);
      } catch (failure) {
        if (!dead && !busyRef.current) setError(formatErrorMessage(failure).message);
      } finally {
        pending = false;
      }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 2500);
    return () => { dead = true; clearInterval(timer); };
  }, [root]);


  const openDraft = (next: Draft, trigger?: HTMLElement) => {
    if (trigger) listAction.current = trigger;
    setDraft(next);
    setError(null);
    setNotice(null);
  };
  const goBack = () => {
    setDraft(null);
    setDetailId(null);
    setError(null);
    requestAnimationFrame(() => {
      if (listAction.current?.isConnected) listAction.current.focus();
      else heading.current?.focus();
    });
  };
  const previewDraft = () => void update(async () => {
    if (!draft) return;
    let input: McpConfigInput;
    if (draft.kind === 'import') {
      input = { json: draft.raw, workspaceRoot: root };
    } else {
      input = { name: draft.name.trim(), json: JSON.stringify(serverDraftToConfig(draft)), workspaceRoot: root };
    }
    const preview = await mcpHost.preview(input);
    if (preview.servers.length === 0) {
      // 空的 mcpServers 不算保存成功：如实告诉用户没有可导入的内容，不写任何配置。
      throw new Error(t('settings.c.mcp.thisConfigurationContainsNoServersTo'));
    }
    if (
      preview.secretCount ||
      (preview.conflicts.length && !(draft.kind === 'server' && draft.id)) ||
      (preview.shadowedConflicts?.length ?? 0) > 0
    ) {
      setConfirmation({ kind: 'save', input, preview });
      return;
    }
    const result = await mcpHost.save({ ...input, replace: preview.conflicts.length > 0 });
    goBack();
    setNotice(t('settings.c.mcp.serverConfigurationSaved'));
    return result;
  }, 'save');

  const probe = (server: McpServerSummary) => void update(async () => {
    const next = await mcpHost.probe({ id: server.id, workspaceRoot: root });
    if (next.servers.find((item) => item.id === server.id)?.status === 'connected') setNotice(t('settings.c.mcp.serverConnected'));
    return next;
  }, server.id);

  const confirm = () => {
    if (!confirmation) return;
    if (confirmation.kind === 'discard') {
      setConfirmation(null);
      goBack();
      return;
    }
    void update(async () => {
      let next: McpOverviewSnapshot;
      if (confirmation.kind === 'save') {
        const { input, preview } = confirmation;
        next = await mcpHost.save({ ...input, replace: preview.conflicts.length > 0, secureSecrets: preview.secretCount > 0 });
        goBack();
        setNotice(t('settings.c.mcp.serverConfigurationSaved'));
      } else if (confirmation.kind === 'trust' && root) {
        next = await mcpHost.setTrust({ workspaceRoot: root, path: confirmation.file.path, sha256: confirmation.file.sha256, trusted: true });
        setNotice(t('settings.c.mcp.thisConfigurationVersionIsNowTrusted'));
      } else if (confirmation.kind === 'remove') {
        next = await mcpHost.remove({ id: confirmation.server.id, workspaceRoot: root });
        goBack();
        setNotice(t('settings.c.mcp.serverRemoved'));
      } else {
        return;
      }
      setConfirmation(null);
      return next;
    }, 'confirm');
  };

  const renderServer = (server: McpServerSummary, full: boolean) => (
    <article key={server.id} className={island}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <Plug className="icon-16 shrink-0 text-[var(--text-secondary)]" aria-hidden="true" />
            <span className="break-all font-medium text-[length:var(--fs-sm)]">{server.name}</span>
            <span className={server.status === 'failed' ? 'text-[var(--status-danger)] text-[length:var(--fs-xs)]' : muted}>
              {busy === server.id ? t('settings.c.mcp.working') : statusText[server.status]}
            </span>
          </div>
          <div className={muted}>{sourceText[server.source]} · {transportText[server.type]} · {server.tools.length} {' '}{t('settings.c.mcp.tools')}</div>
          {server.error && <div className="break-words text-[length:var(--fs-xs)] text-[var(--status-danger)]">{server.error}</div>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className={`${muted} inline-flex min-h-8 items-center gap-1.5`}>
            <span>{t('settings.c.mcp.enable')}</span>
            <PaneSwitch label={t('settings.c.mcp.enable2', { name: server.name })} checked={server.enabled} disabled={Boolean(busy) || Boolean(server.corrupt)}
              onToggle={() => void update(() => mcpHost.setEnabled({
                id: server.id, workspaceRoot: root, enabled: !server.enabled,
              }), server.id)} />
          </div>
          <Button size="sm" variant="secondary" loading={busy === server.id} disabled={Boolean(busy) || Boolean(server.corrupt) || !server.enabled || server.status === 'untrusted'} onClick={() => probe(server)}>
            {server.status === 'failed' ? t('settings.c.mcp.reconnect') : t('settings.c.mcp.testConnection')}
          </Button>
          {!full && server.corrupt && (
            <Button size="sm" variant="ghost-danger" disabled={Boolean(busy)} leftIcon={<Trash2 className="icon-14" />} onClick={() => setConfirmation({ kind: 'remove', server })}>{t('settings.c.mcp.remove')}</Button>
          )}
          {!full && <Button size="sm" variant="ghost" disabled={Boolean(busy)} onClick={(event) => {
            listAction.current = event.currentTarget;
            setDetailId(server.id);
            setError(null);
            setNotice(null);
          }}>{t('settings.c.mcp.view')}</Button>}
        </div>
      </div>
      {full && <>
        <div className={muted}>{t('settings.c.mcp.toolAvailability')}{' '} {loadingText[server.loading]}</div>
        {server.tools.length > 0 && <details className="space-y-2">
          <summary className="cursor-pointer text-[length:var(--fs-sm)]">{t('settings.c.mcp.externalToolsCount', { count: server.tools.length })}</summary>
          <ul className="space-y-2 pl-4">{server.tools.map((tool) => <li key={tool.name} className="break-all">
            <code>{tool.name}</code>{tool.deferred && <span className={`ml-2 ${muted}`}>{t('settings.c.mcp.onDemand')}</span>}
            <div className={muted}>{tool.description}</div>
          </li>)}</ul>
        </details>}
        {server.corrupt ? (
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="ghost-danger" disabled={Boolean(busy)} leftIcon={<Trash2 className="icon-14" />} onClick={() => setConfirmation({ kind: 'remove', server })}>{t('settings.c.mcp.remove')}</Button>
          </div>
        ) : server.definition ? <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="secondary" disabled={Boolean(busy)} onClick={() => openDraft(makeDraft(server))}>{t('settings.c.mcp.edit')}</Button>
          <Button size="sm" variant="ghost-danger" disabled={Boolean(busy)} leftIcon={<Trash2 className="icon-14" />} onClick={() => setConfirmation({ kind: 'remove', server })}>{t('settings.c.mcp.remove')}</Button>
        </div> : <div className="space-y-1">
          <p className={`m-0 ${muted}`}>
            {t('settings.c.mcp.thisServerComesFrom')}{sourceText[server.source]}{t('settings.c.mcp.editOrRemoveItInThe')}
          </p>
          {server.sourcePath && <div className={`select-text break-all font-mono ${muted}`} title={server.sourcePath}>{server.sourcePath}</div>}
        </div>}
      </>}
    </article>
  );

  const servers = snapshot?.servers ?? [];
  const listItems = servers.map((server) => ({
    id: server.id,
    label: server.name,
    description: `${sourceText[server.source]} · ${transportText[server.type]}`,
    icon: <Plug className="icon-14 text-[var(--text-secondary)]" />,
    keywords: `${server.name} ${server.source} ${server.type}`,
  }));

  const overviewPanel = (
    <div className="space-y-3">
      {!snapshot && <div className={island}>{error ? <Button size="sm" variant="secondary" onClick={() => void update(() => mcpHost.overview(root), 'refresh')}>{t('settings.c.mcp.retry')}</Button> : <p role="status" className={muted}>{t('settings.c.mcp.loadingServers')}</p>}</div>}
      {snapshot?.issues.map((issue, index) => <p className={muted} key={`${issue}:${index}`}>{issue}</p>)}
      {snapshot?.trustFiles.map((file) => <article key={file.path} className={island}>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2 text-[length:var(--fs-sm)] font-medium">
              <ShieldCheck className="icon-16 shrink-0" aria-hidden="true" />
              {file.status === 'trusted' ? t('settings.c.mcp.projectConfigurationTrusted') : file.status === 'changed' ? t('settings.c.mcp.projectConfigurationChanged') : t('settings.c.mcp.projectConfigurationAwaitingTrust')}
            </div>
            <div className={`break-all ${muted}`} title={file.path}>{file.path}</div>
            <details className={muted}>
              <summary className="cursor-pointer">{t('settings.c.mcp.technicalDetails')}</summary>
              <div className="mt-1 font-mono">SHA-256 {file.sha256.slice(0, 12)}</div>
            </details>
            {file.secretCount > 0 && <div className={muted}>{t('settings.c.mcp.plaintextCredentialsFoundUpdateTheSource')}</div>}
          </div>
          {file.status === 'trusted' ? <Button size="sm" variant="secondary" disabled={Boolean(busy)} onClick={() => {
            if (root) void update(() => mcpHost.setTrust({ workspaceRoot: root, path: file.path, sha256: file.sha256, trusted: false }), file.path);
          }}>{t('settings.c.mcp.revokeTrust')}</Button> : <Button size="sm" variant="secondary" disabled={Boolean(busy) || !root || file.secretCount > 0} onClick={() => setConfirmation({ kind: 'trust', file })}>{t('settings.c.mcp.trustThisFile')}</Button>}
        </div>
      </article>)}
      {snapshot ? (
        servers.length === 0
          ? <p className={island}>{t('settings.c.mcp.noServersYet')}</p>
          : <div className={muted}>{snapshot.toolCount} {t('settings.c.mcp.availableTools')}{snapshot.autoDeferred ? t('settings.c.mcp.autoLoadOnDemand') : ''}</div>
      ) : null}
    </div>
  );

  return <section className="min-w-0 space-y-4" aria-busy={Boolean(busy)}>
    <div className="flex min-h-[36px] flex-wrap items-center gap-2">
      <h2 ref={heading} tabIndex={-1} className="m-0 min-w-0 break-words text-[length:var(--fs-lg)] font-semibold">
        {draft ? draft.kind === 'import' ? t('settings.c.mcp.importServers') : draft.id ? t('settings.c.mcp.editServer') : t('settings.c.mcp.addServer') : t('settings.c.mcp.mcpServers')}
      </h2>
    </div>
    {error && confirmation === null && <p role="alert" className="break-words text-[length:var(--fs-sm)] text-[var(--status-danger)]">{error}</p>}
    {notice && <p role="status" className={muted}>{notice}</p>}
    {draft ? <form className={island} onSubmit={(event) => { event.preventDefault(); previewDraft(); }}>
      {draft.kind === 'import' ? <>
        <Button type="button" size="md" variant="secondary" leftIcon={<FileUp className="icon-16" />} disabled={Boolean(busy)} onClick={() => fileInput.current?.click()}>{t('settings.c.mcp.chooseConfigurationFile')}</Button>
        <input type="file" ref={fileInput} accept=".json,application/json" className="hidden" onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          if (!file) return;
          void update(async () => {
            if (file.size > MAX_IMPORT_SIZE) throw new Error(t('settings.c.mcp.theConfigurationFileExceeds256Kb'));
            const raw = await file.text();
            setDraft({ kind: 'import', raw });
            setNotice(t('settings.c.mcp.configurationFileLoaded'));
          }, 'file');
        }} />
        <Field label={t('settings.c.mcp.configurationPasteHere')}><textarea rows={10} value={draft.raw} disabled={Boolean(busy)} maxLength={MAX_IMPORT_SIZE} className={`${field} resize-none font-mono`} onChange={(event) => setDraft({ ...draft, raw: event.target.value })} /></Field>
      </> : <>
        <Field label={t('settings.c.mcp.serverName')}><input className={field} required maxLength={48} disabled={Boolean(busy) || Boolean(draft.id)} value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} /></Field>
        <Field label={t('settings.c.mcp.connectionType')}><SelectMenu className="w-full min-w-0" ariaLabel={t('settings.c.mcp.connectionType')} value={draft.transport} disabled={Boolean(busy)} onValueChange={(next) => {
          const transport = next as McpServerDefinition['type'];
          setDraft({
            ...draft, transport, endpoint: '', args: '', values: '{}',
            argRows: [newRow('', '')], valueRows: [newRow('', '')],
          });
        }}
          options={Object.entries(transportText).map(([value, label]) => ({ value, label }))} /></Field>
        <Field label={draft.transport === 'stdio' ? t('settings.c.mcp.program') : t('settings.c.mcp.serverUrl')}><input className={field} required value={draft.endpoint} disabled={Boolean(busy)} onChange={(event) => setDraft({ ...draft, endpoint: event.target.value })} /></Field>
        {draft.transport === 'stdio' && <RowEditor legend={t('settings.c.mcp.arguments')} mode="list" rows={draft.argRows ?? []} busy={Boolean(busy)}
          onChange={(argRows) => setDraft({ ...draft, argRows })} />}
        <RowEditor legend={draft.transport === 'stdio' ? t('settings.c.mcp.environmentVariables') : t('settings.c.mcp.requestHeaders')} mode="pair" rows={draft.valueRows ?? []} busy={Boolean(busy)}
          onChange={(valueRows) => setDraft({ ...draft, valueRows })} />
        <Field label={t('settings.c.mcp.toolAvailability2')}><SelectMenu className="w-full min-w-0" ariaLabel={t('settings.c.mcp.toolAvailability2')} value={draft.loading} disabled={Boolean(busy)} onValueChange={(next) => setDraft({ ...draft, loading: next as McpLoadingPolicy })}
          options={Object.entries(loadingText).map(([value, label]) => ({ value, label }))} /></Field>
      </>}
      <Button type="submit" size="lg" variant="primary" loading={busy === 'save'} disabled={Boolean(busy) || draft.kind === 'import' && !draft.raw.trim()}>{draft.kind === 'import' ? t('settings.c.mcp.reviewAndImport') : t('settings.c.mcp.saveServer')}</Button>
    </form> : (
      <MasterDetailLayout
        listLabel={t('settings.c.mcp.mcpServers')}
        searchPlaceholder={t('settings.c.mcp.searchServers')}
        items={listItems}
        selectedId={detailId}
        onSelect={(id) => {
          setDetailId(id);
          setError(null);
          setNotice(null);
        }}
        createAction={{
          label: t('settings.c.mcp.addServer'),
          onClick: () => openDraft(makeDraft()),
          disabled: Boolean(busy),
        }}
        listHeader={
          <div className="flex flex-col gap-1.5">
            <p className="m-0 text-[length:var(--fs-count)] text-[var(--text-muted)]">
              {snapshot ? t('settings.c.mcp.serverCount', { count: servers.length }) : t('settings.c.mcp.loadingServers')}
            </p>
            <button
              type="button"
              disabled={Boolean(busy)}
              onClick={() => openDraft({ kind: 'import', raw: '' })}
              className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-tag)] border border-[var(--border-hairline)] px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-50"
            >
              <FileUp className="icon-12" aria-hidden="true" />
              {t('settings.c.mcp.importConfiguration')}
            </button>
          </div>
        }
        renderDetail={(id) => {
          const server = servers.find((item) => item.id === id);
          return server ? renderServer(server, true) : <p className={muted}>{t('settings.c.mcp.thisServerWasRemovedFromThe')}</p>;
        }}
        autoSelectFirst={false}
        emptyDetail={overviewPanel}
      />
    )}
    <ModalDialog open={confirmation !== null} onOpenChange={(open) => { if (!open && !busy) { setConfirmation(null); setError(null); } }}
      title={confirmation?.kind === 'save' ? t('settings.c.mcp.saveConfiguration') : confirmation?.kind === 'trust' ? t('settings.c.mcp.trustProjectConfiguration') : confirmation?.kind === 'remove' ? t('settings.c.mcp.removeServer') : t('settings.c.mcp.discardUnsavedChanges')}
      footer={<>
        <Button variant="ghost" disabled={Boolean(busy)} onClick={() => { setConfirmation(null); setError(null); }}>{t('settings.c.mcp.cancel')}</Button>
        <Button variant={confirmation?.kind === 'remove' || confirmation?.kind === 'discard' ? 'danger' : 'primary'} loading={busy === 'confirm'} onClick={confirm}>
          {confirmation?.kind === 'save'
            ? confirmation.preview.secretCount
              ? t('settings.c.mcp.encryptAndSave')
              : confirmation.preview.conflicts.length > 0
                ? t('settings.c.mcp.replaceAndSave')
                : t('settings.c.mcp.saveAnyway')
            : confirmation?.kind === 'trust'
              ? t('settings.c.mcp.trustThisFile')
              : confirmation?.kind === 'remove'
                ? t('settings.c.mcp.remove')
                : t('settings.c.mcp.discardChanges')}
        </Button>
      </>}>
      {confirmation?.kind === 'save' && <div className="space-y-2">
        {confirmation.preview.secretCount > 0 && <p>{t('settings.c.mcp.found')}{' '} {confirmation.preview.secretCount} {' '}{t('settings.c.mcp.plaintextCredentialsTheyWillBeEncrypted')}</p>}
        {confirmation.preview.conflicts.length > 0 && <p className="break-all">{t('settings.c.mcp.theseServersWillBeReplaced')}{new Intl.ListFormat(getLocale()).format(confirmation.preview.conflicts)}</p>}
        {(confirmation.preview.shadowedConflicts?.length ?? 0) > 0 && (
          <p className="break-all text-[var(--status-warning)]">
            {t('settings.c.mcp.theProjectAlreadyDefinesTheseServers', { names: new Intl.ListFormat(getLocale()).format(confirmation.preview.shadowedConflicts!) })}
          </p>
        )}
      </div>}
      {confirmation?.kind === 'trust' && <p className="break-words">{t('settings.c.mcp.thisVersionOfTheProjectConfiguration')}</p>}
      {confirmation?.kind === 'remove' && <p className="break-all">{t('settings.c.mcp.removeServerEffect', { name: confirmation.server.name })}</p>}
      {error && <p role="alert" className="break-words text-[var(--status-danger)]">{error}</p>}
    </ModalDialog>
  </section>;
}
