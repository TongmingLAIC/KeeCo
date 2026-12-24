import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  PluginConnectionMessage,
  PluginConnectionSection,
  PluginAccountRow,
  ConnectAccountRow
} from '@keeco/components/advanced/market/PluginAccountRow';
import {
  ArrowLeft,
  AtSign,
  ChevronRight,
  ExternalLink,
  Link2,
  RefreshCw,
  ShieldCheck,
  UserRound
} from 'lucide-react';
import { Fragment, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Alert,
  Button,
  IconButton,
  Input,
  ListItemButton,
  Modal,
  Select
} from '@keeco/components/basic';
import { FormActions } from '@keeco/components/basic/FormLayout';
import { QueryState } from '@keeco/components/basic/QueryState';
import {
  PluginAccessPanel,
  PluginOperationList
} from '@keeco/components/advanced/market/PluginAccessPanel';
import type { ComponentType } from 'react';
import type { AuthMethodId } from '@keeco/contracts';
import type { ConnectionDialogProps } from '@keeco/shared/pluginUI/connectionDialog';
import { optionalContribution } from '@keeco/shared/pluginUI/discovery';
import { apiCommand, apiGet } from '../../shared/api/client';
import type { ApiError } from '@keeco/shared/api/errors';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { formatFullDateTime } from '@keeco/shared/format';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { connectionIndexViewSchema } from '@keeco/contracts';
import type {
  ConnectionIndexView,
  DeclaredProvider,
  PluginDeclaration,
  PluginPermissionChoice
} from '@keeco/contracts';
import { connectionIcon, type ConnectionPicker } from '@keeco/shared/pluginUI/catalogDisplay';
import { localText, packageDisplay, type PluginPackage } from './pluginLibraryPresentation';
import { PluginConnectionRow } from '@keeco/components/advanced/market/PluginConnectionRow';

type ConnectionControls = {
  browserAuthMethods: readonly AuthMethodId[];
  isBrowserAuthMethod(method: string): boolean;
  reauthorizationMethod(
    previous: string,
    methods?: readonly AuthMethodId[]
  ): AuthMethodId | undefined;
  GenericConnectionDialog: ComponentType<ConnectionDialogProps>;
  PluginAccountGrant: ComponentType<{
    row: ConnectionIndexView;
    readOnly: boolean;
    includeAuthorizationScopes: boolean;
    refresh: () => Promise<void>;
  }>;
};
const controls = optionalContribution<ConnectionControls>(
  'catalog.connectionControls',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/catalog.connectionControls.ts',
    { eager: true, import: 'default' }
  )
);
const GenericConnectionDialog = controls?.GenericConnectionDialog;
type Capability = PluginDeclaration['capabilities'][number];
type Provider = { alias: string; providerId: string; manifest: DeclaredProvider };
type Access = { allowed: boolean; choices: PluginPermissionChoice[]; expiresAt: string | null };
type PermissionListEntry = { id: string; title: string };
type AccessPanelProps = {
  pkg: PluginPackage;
  installationId: string;
  capabilities: Capability[];
  readOnlyOperations: PermissionListEntry[];
  title: string;
};
type Expiry = { mode: 'none' } | { mode: 'date'; value: string };

function ConnectionMark({ icon }: { icon: string | undefined }) {
  const src = connectionIcon(icon);
  return (
    <span className="connection-picker-mark" aria-hidden>
      {src ? <img src={src} alt="" /> : <AtSign size={20} />}
    </span>
  );
}

function AddConnectionDialog({
  picker,
  providers,
  onClose,
  onConnected
}: {
  picker: ConnectionPicker;
  providers: Provider[];
  onClose(): void;
  onConnected(account: ConnectionIndexView): void;
}) {
  const language = useInterfaceLanguage();
  const [choice, setChoice] = useState<ConnectionPicker['options'][number]>();
  const [busy, setBusy] = useState(false);
  if (!controls || !GenericConnectionDialog) return null;
  const { browserAuthMethods, isBrowserAuthMethod } = controls;
  const available = (alias: string) => providers.find((p) => p.alias === alias);
  const selected = choice && available(choice.provider);
  const method = selected?.manifest.authMethods.find(isBrowserAuthMethod);
  const title = localText(picker.action, language);
  const registration = method && choice?.registration;
  const alternative = registration?.alternative;
  const fields =
    choice?.fields &&
    Object.fromEntries(
      Object.entries(choice.fields).map(([name, hint]) => [
        name,
        {
          ...hint,
          label: localText(hint.label, language),
          placeholder: localText(hint.placeholder, language),
          help: localText(hint.help, language),
          link: hint.link && (
            <a
              className="connection-picker-link"
              href={hint.link.url}
              target="_blank"
              rel="noopener noreferrer"
            >
              {localText(hint.link.label, language)}
              <ExternalLink size={14} aria-hidden />
            </a>
          )
        }
      ])
    );
  return (
    <Modal
      open
      overlaySize="compact"
      className="connection-picker-modal"
      title={
        choice && selected ? (
          <span className="connection-picker-title">
            <IconButton
              label={copy('返回')}
              icon={<ArrowLeft size={18} />}
              disabled={busy}
              onClick={() => setChoice(undefined)}
            />
            <ConnectionMark icon={choice.icon} />
            {localText(choice.title, language)}
          </span>
        ) : (
          <span className="connection-picker-title">{title}</span>
        )
      }
      footer={null}
      onCancel={onClose}
    >
      {choice && selected ? (
        <GenericConnectionDialog
          key={selected.providerId}
          open
          contentOnly
          providerId={selected.providerId}
          providerTitle={selected.manifest.title}
          authMethod={method ?? selected.manifest.authMethods[0]}
          allowedAuthMethods={method ? browserAuthMethods : selected.manifest.authMethods}
          autoOpenAuthorization={!!method}
          allowAppSetup={!!registration}
          registration={
            registration
              ? {
                  label: registration.label,
                  url: registration.url,
                  help: localText(registration.help, language),
                  redirectUri: window.location.origin + '/api/v1/connections/oauth/callback',
                  renderUnavailable: (register) => (
                    <div className="connection-picker-unavailable">
                      <strong>{localText(registration.unavailable, language)}</strong>
                      <p>{localText(registration.guidance, language)}</p>
                      <div className="connection-picker-actions">
                        {register && (
                          <Button type="text" onClick={register}>
                            {copy('开发者选项')}
                          </Button>
                        )}
                        {alternative && available(alternative.provider) ? (
                          <Button
                            type="primary"
                            onClick={() =>
                              setChoice({
                                ...alternative,
                                title: choice.title,
                                description: choice.description,
                                icon: choice.icon
                              })
                            }
                          >
                            {localText(alternative.action, language)}
                          </Button>
                        ) : (
                          <Button type="primary" onClick={() => setChoice(undefined)}>
                            {copy('返回')}
                          </Button>
                        )}
                      </div>
                    </div>
                  )
                }
              : undefined
          }
          fieldHints={fields}
          connectionId={null}
          requestedScopes={Object.keys(selected.manifest.scopes)}
          scopeTitles={Object.fromEntries(
            Object.entries(selected.manifest.scopes).map(([scope, v]) => [scope, v.title])
          )}
          returnToKind="plugin-detail"
          onBusyChange={setBusy}
          onClose={onClose}
          onConnected={onConnected}
        />
      ) : (
        <div className="connection-picker">
          {picker.options.map((option) => {
            const name = localText(option.title, language);
            const ready = !!available(option.provider);
            return (
              <Fragment key={name}>
                {option.heading && picker.options.length > 1 && (
                  <span className="connection-picker-heading">
                    {localText(option.heading, language)}
                  </span>
                )}
                <ListItemButton
                  variant="option"
                  disabled={!ready}
                  onClick={() => setChoice(option)}
                >
                  <ConnectionMark icon={option.icon} />
                  <span className="connection-picker-text">
                    <strong>{name}</strong>
                    <small>
                      {ready ? localText(option.description, language) : copy('连接服务不可用')}
                    </small>
                  </span>
                  <ChevronRight size={16} aria-hidden />
                </ListItemButton>
              </Fragment>
            );
          })}
          {picker.note && (
            <div className="connection-picker-note">
              <ShieldCheck size={16} aria-hidden />
              {localText(picker.note, language)}
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}

const scopeLabels: Partial<Record<string, string>> = {
  'session-browser/read': '可读取你在会话里交给 KeeCo 的标签页内容。',
  'session-browser/interact': '可操作你在会话里交给 KeeCo 的标签页。',
  'artifact/read': '读取文件',
  'artifact/write': '写入文件'
};

function operationLabel(pkg: PluginPackage, capability: Capability, language: string) {
  const action = pkg.publicActions?.find((item) => item.id === capability.id);
  const translation =
    action?.translations?.[language] ?? action?.translations?.[language.split('-')[0]!];
  const name = translation?.title ?? capability.title;
  const description = translation?.description ?? capability.description;
  const summary = description.split(/[\n。！？]|[.!?](?:\s|$)/, 1)[0]?.trim();
  const machineName = name === capability.id || /^[a-z0-9]+(?:[._-][a-z0-9]+)+$/.test(name);
  const summaryTitle = summary?.replace(/^只读(?=查询|读取|查看)/, '');
  const title = machineName && summaryTitle && summaryTitle.length <= 64 ? summaryTitle : name;
  return {
    title,
    description:
      summary && summary !== title && summaryTitle !== title && summary.length <= 160
        ? summary
        : undefined
  };
}

function grantStatus(grant: Access) {
  return copy(grant.allowed ? '已授权' : grant.expiresAt ? '已到期' : '待授权');
}

async function indexedAccounts() {
  const { connections } = await apiGet<{ connections: unknown[] }>('/api/v1/connections');
  return {
    connections: connections.flatMap((row) => {
      const parsed = connectionIndexViewSchema.strip().safeParse(row);
      return parsed.success ? [parsed.data] : [];
    })
  };
}
type AccessProps = { pkg: PluginPackage; installationId: string; capability: Capability };
function useOperationAccess({ pkg, installationId, capability }: AccessProps, editing: boolean) {
  const { user } = useAuth();
  const base = '/api/v1/standard-plugins/installations/' + encodeURIComponent(installationId);
  const subject = user && authSubjectId(user);
  const queryKey = [
    'plugin-access',
    subject,
    user?.tenantId,
    installationId,
    pkg.digest,
    capability.id
  ];
  const access = useQuery<Access, ApiError>({
    queryKey,
    queryFn: () =>
      apiGet<Access>(base + '/access', {
        query: { operation: capability.id, digest: pkg.digest }
      }),
    enabled: !!user,
    refetchInterval: ({ state }) =>
      editing || (state.data?.allowed && state.data.expiresAt) ? 30_000 : false
  });
  return { access, queryKey, base, subject, user };
}

function DeclaredOperationRow({
  title,
  description,
  onEdit,
  ...props
}: AccessProps & {
  title: string;
  description?: string | undefined;
  onEdit: (button: HTMLElement) => void;
}) {
  const { access } = useOperationAccess(props, false);
  const grant = access.data;
  const expired = !grant?.allowed && !!grant?.expiresAt;
  const expiry = grant?.expiresAt
    ? expired
      ? formatFullDateTime(grant.expiresAt)
      : copy('{{date}} 到期', { date: formatFullDateTime(grant.expiresAt) })
    : grant?.allowed
      ? copy('不设期限')
      : undefined;
  const status = access.isError
    ? copy('无法读取授权状态')
    : grant
      ? [grantStatus(grant), expiry].filter(Boolean).join(' · ')
      : copy('正在读取授权状态…');
  const action = copy(expired ? '重新授权' : grant?.allowed ? '编辑' : '授权');
  return (
    <PluginConnectionRow
      icon={ShieldCheck}
      name={title}
      description={description}
      status={status}
      tone={access.isError || expired ? 'warning' : grant?.allowed ? 'success' : undefined}
    >
      {access.isError ? (
        <Button variant="outlined" onClick={() => void access.refetch()}>
          {copy('重试')}
        </Button>
      ) : (
        <Button
          variant="outlined"
          disabled={!grant}
          aria-label={`${title} · ${action}`}
          onClick={(event) => onEdit(event.currentTarget)}
        >
          {action}
        </Button>
      )}
    </PluginConnectionRow>
  );
}

export function DeclaredPluginAccessPanel(props: AccessPanelProps & { inline?: boolean }) {
  return (
    <PluginAccessPanel
      title={props.title}
      triggerMode={props.inline ? 'link' : 'summary'}
      action={copy('管理权限')}
      renderDialog={(close) => <DeclaredPluginAccessDialog {...props} onClose={close} />}
    />
  );
}

function DeclaredPluginAccessDialog({
  pkg,
  installationId,
  capabilities,
  readOnlyOperations,
  title,
  onClose
}: AccessPanelProps & { onClose: () => void }) {
  const language = useInterfaceLanguage();
  const single = capabilities.length === 1 && readOnlyOperations.length === 0;
  const [selectedId, setSelectedId] = useState(single ? capabilities[0]?.id : undefined);
  const [busy, setBusy] = useState(false);
  const lastOperation = useRef<HTMLElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const operations = capabilities.map((capability) => ({
    ...operationLabel(pkg, capability, language),
    id: capability.id,
    capability
  }));
  const selected = operations.find((operation) => operation.id === selectedId);
  function showList() {
    setSelectedId(undefined);
    requestAnimationFrame(() => lastOperation.current?.focus({ preventScroll: true }));
  }
  return (
    <Modal
      open
      overlaySize={single ? 'compact' : 'standard'}
      mobileFullscreen
      title={selected?.title ?? title}
      footer={null}
      onCancel={onClose}
      closable={!busy}
      mask={{ closable: !busy }}
      keyboard={!busy}
    >
      {!single && (
        <div hidden={!!selected}>
          <PluginOperationList
            operations={[
              ...readOnlyOperations,
              ...operations.map((operation) => ({
                id: operation.id,
                title: operation.title,
                content: (
                  <DeclaredOperationRow
                    title={operation.title}
                    description={operation.description}
                    pkg={pkg}
                    installationId={installationId}
                    capability={operation.capability}
                    onEdit={(button) => {
                      lastOperation.current = button;
                      setSelectedId(operation.id);
                      requestAnimationFrame(() => back.current?.focus({ preventScroll: true }));
                    }}
                  />
                )
              }))
            ]}
          />
        </div>
      )}
      {selected && (
        <>
          {!single && (
            <Button
              ref={back}
              variant="text"
              className="declared-grant-back"
              icon={<ArrowLeft size={16} />}
              disabled={busy}
              onClick={showList}
            >
              {copy('返回权限列表')}
            </Button>
          )}
          <DeclaredPluginAccessEditor
            key={selected.id}
            pkg={pkg}
            installationId={installationId}
            capability={selected.capability}
            description={selected.description}
            busy={busy}
            setBusy={setBusy}
            onDone={single ? onClose : showList}
          />
        </>
      )}
    </Modal>
  );
}

function DeclaredPluginAccessEditor(
  props: AccessProps & {
    description?: string | undefined;
    busy: boolean;
    setBusy: (busy: boolean) => void;
    onDone: () => void;
  }
) {
  const { pkg, installationId, capability, description, busy, setBusy, onDone } = props;
  const language = useInterfaceLanguage();
  const picker = packageDisplay(pkg)?.connectionPicker;
  const { access, queryKey, base, subject, user } = useOperationAccess(props, true);
  const client = useQueryClient(),
    [draft, setDraft] = useState<PluginPermissionChoice[] | null>(null);
  const [connecting, setConnecting] = useState<number | null>(null),
    [failed, setFailed] = useState(false),
    [expiryDraft, setExpiryDraft] = useState<Expiry | null>(null);
  const needsAccount = capability.permissions.some((p) => p.connection);
  const providers = useQuery({
    queryKey: ['plugin-providers', subject, user?.tenantId, installationId, pkg.digest],
    queryFn: () => apiGet<{ providers: Provider[] }>(base + '/providers'),
    enabled: !!user && needsAccount
  });
  const accounts = useQuery({
    queryKey: ['plugin-access-accounts', subject, user?.tenantId],
    queryFn: () => indexedAccounts(),
    enabled: !!user && needsAccount
  });
  const needsArtifact = capability.permissions.some(
    (p) => 'target' in p && !!p.target && !p.connection && p.resourceType === 'artifact'
  );
  const artifacts = useQuery({
    queryKey: ['plugin-artifacts', subject, user?.tenantId],
    enabled: !!user && needsArtifact,
    queryFn: () =>
      apiGet<{ data: { artifactId: string; name: string; createdBy: string }[] }>(
        '/api/v1/artifacts',
        { query: { status: 'available', limit: 200 } }
      )
  });
  const grant = access.data;
  const choices: PluginPermissionChoice[] =
    draft ?? (grant?.allowed ? grant.choices : capability.permissions.map(() => ({})));
  const change = (i: number, v: PluginPermissionChoice) =>
    setDraft(choices.map((c, j) => (j === i ? { ...c, ...v } : c)));
  const provider = (i: number) =>
    providers.data?.providers.find((p) => p.alias === capability.permissions[i]?.connection);
  const selection = (i: number) =>
    accounts.data?.connections.find(
      (a) => a.providerId === provider(i)?.providerId && a.connectionId === choices[i]?.connectionId
    );
  function methodFor(i: number) {
    if (!controls) return;
    const { reauthorizationMethod, isBrowserAuthMethod } = controls;
    const bound = selection(i);
    const methods = provider(i)?.manifest.authMethods;
    if (bound) return reauthorizationMethod(bound.authMethod, methods);
    const identities = capability.permissions[i]?.identities;
    if (identities?.includes('app') && !identities.includes('user'))
      return methods?.find((method) => method === 'client-credentials');
    return methods?.find(isBrowserAuthMethod) ?? methods?.[0];
  }
  const scopes = (i: number) => capability.permissions[i]?.scopeAlternatives ?? [];
  const readyAccount = (i: number) => {
    const a = selection(i);
    return (
      !!a &&
      a.status === 'active' &&
      (!a.expiresAt || Date.parse(a.expiresAt) > Date.now()) &&
      (!scopes(i).length ||
        scopes(i).some((group) => group.every((s) => a.grantedScopes.includes(s))))
    );
  };
  const valid = capability.permissions.every(
    (p, i) =>
      (!('target' in p) || !p.target || choices[i]?.resourceId?.trim()) &&
      (!p.connection || readyAccount(i))
  );
  const expiry: Expiry =
    expiryDraft ??
    (grant?.expiresAt
      ? {
          mode: 'date',
          value: grant.allowed
            ? formatFullDateTime(grant.expiresAt).slice(0, 16).replace(' ', 'T')
            : ''
        }
      : { mode: 'none' });
  const expiresAt =
    expiry.mode === 'date'
      ? Date.parse(
          !expiryDraft && grant?.allowed && grant.expiresAt ? grant.expiresAt : expiry.value
        )
      : null;
  const validExpiry = expiresAt === null || expiresAt > Date.now();
  const readErrors = [providers, accounts, artifacts].filter((query) => query.isError);
  const changed = draft !== null || expiryDraft !== null;
  const reviewing = !!grant?.allowed && !changed;
  const canSave = valid && validExpiry && readErrors.length === 0;
  async function save(allowed: boolean) {
    if (!grant || busy || (allowed && !canSave)) return;
    setBusy(true);
    setFailed(false);
    try {
      const data = await apiCommand<Access>(base + '/access', {
        capability: capability.id,
        digest: pkg.digest,
        choices: allowed ? choices : [],
        allowed,
        ...(allowed && expiresAt !== null ? { expiresAt: new Date(expiresAt).toISOString() } : {})
      });
      await client.cancelQueries({ queryKey, exact: true });
      client.setQueryData(queryKey, data);
      setDraft(null);
      setExpiryDraft(null);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  const chosen = connecting === null ? undefined : provider(connecting);
  const method = connecting === null ? undefined : methodFor(connecting);
  function connected(account: ConnectionIndexView) {
    if (connecting === null || account.providerId !== chosen?.providerId) return;
    change(connecting, { connectionId: account.connectionId });
    setConnecting(null);
    void accounts.refetch();
  }
  return (
    <>
      <QueryState
        data={grant}
        error={access.error}
        isLoading={access.isLoading}
        isEmpty={() => false}
        retainDataOnError={false}
        errorMessage={copy('无法读取授权状态')}
        onRetry={() => void access.refetch()}
      >
        {(current) => (
          <div className="declared-grant-fields">
            {description && <p className="declared-grant-description">{description}</p>}
            <div className="declared-grant-summary">
              <div className="declared-grant-scopes" role="group" aria-label={copy('授权范围')}>
                {capability.permissions.map((p, i) => {
                  const label = scopeLabels[`${p.resourceType}/${p.action}`];
                  return (
                    <div key={i} className="declared-grant-permission">
                      <p>{label ? copy(label) : `${p.resourceType} · ${p.action}`}</p>
                      {p.connection && (
                        <div className="declared-grant-account">
                          <label>
                            {copy('账号')}{' '}
                            <Select
                              value={choices[i]?.connectionId ?? ''}
                              disabled={busy}
                              onChange={(value) => change(i, { connectionId: value })}
                              aria-label={copy('账号')}
                              options={[
                                { value: '', label: copy('选择账号') },
                                ...(accounts.data?.connections ?? [])
                                  .filter((c) => c.providerId === provider(i)?.providerId)
                                  .map((c) => ({
                                    value: c.connectionId,
                                    label: c.displayLabel ?? c.connectionId
                                  }))
                              ]}
                            />
                          </label>
                          <Button
                            variant="outlined"
                            icon={<Link2 size={16} />}
                            disabled={busy || !methodFor(i)}
                            onClick={() => setConnecting(i)}
                          >
                            {picker && !choices[i]?.connectionId
                              ? localText(picker.action, language)
                              : copy(
                                  methodFor(i) === 'secret-input'
                                    ? choices[i]?.connectionId
                                      ? '更新服务凭据'
                                      : '配置服务凭据'
                                    : choices[i]?.connectionId
                                      ? '重新授权'
                                      : '连接账号'
                                )}
                          </Button>
                        </div>
                      )}
                      {'target' in p && p.target && (
                        <label>
                          {copy('资源标识')}{' '}
                          {!p.connection && p.resourceType === 'artifact' ? (
                            <Select
                              aria-label={copy('选择文件')}
                              value={choices[i]?.resourceId ?? ''}
                              disabled={busy}
                              onChange={(value) => change(i, { resourceId: value })}
                              options={[
                                { value: '', label: copy('选择文件') },
                                ...(artifacts.data?.data ?? [])
                                  .filter((row) => row.createdBy === user?.id)
                                  .map((row) => ({ value: row.artifactId, label: row.name }))
                              ]}
                            />
                          ) : (
                            <Input
                              value={choices[i]?.resourceId ?? ''}
                              disabled={busy}
                              onChange={(e) => change(i, { resourceId: e.target.value })}
                            />
                          )}
                        </label>
                      )}
                    </div>
                  );
                })}
              </div>
              <div className="declared-grant-status" role="status">
                <span
                  className="declared-grant-state"
                  data-tone={
                    current.allowed ? 'success' : current.expiresAt ? 'warning' : undefined
                  }
                >
                  {grantStatus(current)}
                </span>
                {!current.allowed && current.expiresAt && (
                  <time dateTime={current.expiresAt}>{formatFullDateTime(current.expiresAt)}</time>
                )}
              </div>
            </div>
            {readErrors.length > 0 && (
              <Alert
                showIcon
                type="error"
                title={copy('无法读取授权资源')}
                action={
                  <Button
                    variant="outlined"
                    onClick={() => readErrors.forEach((query) => void query.refetch())}
                  >
                    {copy('重试')}
                  </Button>
                }
              />
            )}
            {current.allowed && !valid && readErrors.length === 0 && (
              <StatusNotice as="p" tone="warning">
                {copy('需补充授权')}
              </StatusNotice>
            )}
            <label className="declared-grant-expiry">
              {copy('有效期')}
              <Select
                aria-label={copy('有效期')}
                value={expiry.mode}
                disabled={busy}
                onChange={(value) =>
                  setExpiryDraft(value === 'date' ? { mode: 'date', value: '' } : { mode: 'none' })
                }
                options={[
                  { value: 'none', label: copy('不设期限') },
                  { value: 'date', label: copy('指定时间') }
                ]}
              />
            </label>
            {expiry.mode === 'date' && (
              <label>
                {copy('到期时间')}
                <Input
                  type="datetime-local"
                  value={expiry.value}
                  disabled={busy}
                  required
                  aria-invalid={!!expiry.value && !validExpiry}
                  onChange={(event) => setExpiryDraft({ mode: 'date', value: event.target.value })}
                />
                {expiry.value && !validExpiry && (
                  <StatusNotice as="span" tone="warning" role="status">
                    {copy('到期时间须晚于当前时间。')}
                  </StatusNotice>
                )}
              </label>
            )}
            {failed && <Alert showIcon type="error" title={copy('无法保存授权，请重试。')} />}
            <FormActions className="declared-grant-actions">
              {current.allowed && (
                <Button variant="text" danger disabled={busy} onClick={() => void save(false)}>
                  {copy('撤销授权')}
                </Button>
              )}
              <Button
                type="primary"
                disabled={busy || (!reviewing && !canSave)}
                onClick={reviewing ? onDone : () => void save(true)}
              >
                {copy(
                  reviewing
                    ? '完成'
                    : current.allowed
                      ? '保存'
                      : current.expiresAt
                        ? '重新授权'
                        : '授权'
                )}
              </Button>
            </FormActions>
          </div>
        )}
      </QueryState>
      {controls &&
        GenericConnectionDialog &&
        connecting !== null &&
        chosen &&
        method &&
        (picker && !choices[connecting]?.connectionId ? (
          <AddConnectionDialog
            picker={{
              ...picker,
              options: picker.options.filter((option) => option.provider === chosen.alias)
            }}
            providers={[chosen]}
            onClose={() => setConnecting(null)}
            onConnected={connected}
          />
        ) : (
          <GenericConnectionDialog
            open
            onClose={() => setConnecting(null)}
            allowAppSetup={false}
            authMethod={method}
            allowedAuthMethods={
              controls.isBrowserAuthMethod(method) ? controls.browserAuthMethods : [method]
            }
            autoOpenAuthorization={controls.isBrowserAuthMethod(method)}
            providerId={chosen.providerId}
            providerTitle={chosen.manifest.title}
            connectionId={choices[connecting]?.connectionId ?? null}
            requestedScopes={[
              ...new Set([
                ...(picker && controls.isBrowserAuthMethod(method)
                  ? (chosen.manifest.authorizationScopesByMethod?.[method] ??
                    chosen.manifest.authorizationScopes ??
                    [])
                  : []),
                ...(selection(connecting)?.grantedScopes ?? []),
                ...(scopes(connecting)[0] ?? [])
              ])
            ]}
            scopeTitles={Object.fromEntries(
              Object.entries(chosen.manifest.scopes).map(([s, v]) => [s, v.title])
            )}
            returnToKind="plugin-detail"
            onConnected={connected}
          />
        ))}
    </>
  );
}

export function DeclaredPluginConnections({
  pkg,
  installationId,
  management = true,
  catalogOverview = false
}: {
  pkg: PluginPackage;
  installationId?: string | undefined;
  management?: boolean;
  catalogOverview?: boolean;
}) {
  const { user } = useAuth();
  const [alias, setAlias] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [detailsId, setDetailsId] = useState<string>();
  const language = useInterfaceLanguage();
  const subject = user && authSubjectId(user);
  const providers = useQuery({
    queryKey: ['plugin-providers', subject, user?.tenantId, installationId, pkg.digest],
    enabled: !!user && !!installationId,
    queryFn: () =>
      apiGet<{ providers: Provider[] }>(
        '/api/v1/standard-plugins/installations/' +
          encodeURIComponent(installationId!) +
          '/providers'
      )
  });
  const accounts = useQuery({
    queryKey: ['plugin-access-accounts', subject, user?.tenantId],
    queryFn: () => indexedAccounts(),
    enabled: !!user && !!installationId
  });
  const chosen = providers.data?.providers.find((p) => p.alias === alias);
  const picker = packageDisplay(pkg)?.connectionPicker;
  const declared = pkg.declaredConnections ?? [];
  const groups = picker && declared.length ? [declared] : declared.map((d) => [d]);
  if (!controls || !GenericConnectionDialog)
    return <StatusNotice tone="warning">{copy('当前入口不可用。')}</StatusNotice>;
  const { isBrowserAuthMethod, browserAuthMethods, PluginAccountGrant } = controls;
  const browserMethod = chosen?.manifest.authMethods.find(isBrowserAuthMethod);
  const failed = providers.isError || accounts.isError;
  const statuses = {
    active: '已连接',
    reauth_required: '需要重新授权',
    revoked: '已断开',
    revoke_pending: '正在断开'
  } as const;
  const retry = (
    <Button
      variant="outlined"
      icon={<RefreshCw size={15} />}
      onClick={() => {
        void providers.refetch();
        void accounts.refetch();
      }}
    >
      {copy('重试')}
    </Button>
  );
  return (
    <div className="plugin-declared-accounts">
      {groups.map((group) => {
        const d = group[0]!;
        const members =
          providers.data?.providers.filter((p) => group.some((c) => c.id === p.alias)) ?? [];
        const live = members[0];
        const manifest = live?.manifest ?? ('title' in d ? d : undefined);
        const credentialsOnly =
          manifest?.authMethods.length === 1 && manifest.authMethods[0] === 'secret-input';
        const supportsWebAuth = manifest?.authMethods.some(isBrowserAuthMethod);
        const connectLabel = picker
          ? localText(picker.action, language)
          : copy(credentialsOnly ? '配置服务凭据' : supportsWebAuth ? '去认证' : '连接账号');
        const connect = () => (picker ? setAdding(true) : setAlias(d.id));
        const rows =
          accounts.data?.connections.filter((c) =>
            members.some((p) => p.providerId === c.providerId)
          ) ?? [];
        const title = picker
          ? localText(pkg.name, language)
          : (manifest?.title ?? localText(pkg.name, language));
        if (!management) {
          if (!installationId) return null;
          const pending = providers.isPending || accounts.isPending;
          const visible = rows.filter((row) => row.status !== 'revoked');
          return (
            <div className="plugin-account-row" key={d.id}>
              <UserRound size={18} aria-hidden />
              <div className="plugin-account-description">
                <strong>
                  {title} · {copy('账号')}
                </strong>
                {!failed &&
                  (pending || !visible.length ? (
                    <StatusNotice as="small" tone={pending ? 'loading' : 'warning'}>
                      {copy(pending ? '正在读取账号状态' : live ? '未连接' : '连接服务不可用')}
                    </StatusNotice>
                  ) : (
                    visible.map((row) => (
                      <small key={row.connectionId}>
                        {row.displayLabel && row.displayLabel + ' · '}
                        {copy(
                          row.status === 'active' &&
                            row.expiresAt &&
                            Date.parse(row.expiresAt) <= Date.now()
                            ? '需要重新授权'
                            : statuses[row.status]
                        )}
                      </small>
                    ))
                  ))}
              </div>
              {live && !failed && !pending && !visible.length && (
                <Button variant="outlined" icon={<Link2 size={16} />} onClick={connect}>
                  {connectLabel}
                </Button>
              )}
            </div>
          );
        }
        const visible = rows.filter((row) => row.status !== 'revoked');
        const details = visible.find((row) => row.connectionId === detailsId);
        const pending = providers.isPending || accounts.isPending;
        return (
          <PluginConnectionSection
            key={d.id}
            label={title}
            title={
              groups.length > 1
                ? title
                : catalogOverview
                  ? copy('连接与授权')
                  : copy(!picker && supportsWebAuth ? '账号认证' : '服务连接')
            }
          >
            {!installationId ? (
              <PluginConnectionMessage>{copy('启用插件后可连接账号。')}</PluginConnectionMessage>
            ) : failed ? (
              <PluginConnectionMessage error action={retry}>
                {copy('无法读取账号状态')}
              </PluginConnectionMessage>
            ) : pending || !live ? (
              <PluginConnectionMessage>
                {copy(pending ? '正在读取账号状态' : '连接服务不可用')}
              </PluginConnectionMessage>
            ) : (
              <>
                {visible.map((row) => (
                  <PluginAccountRow
                    key={row.connectionId}
                    name={row.displayLabel || copy('账号') + ' · ' + row.connectionId.slice(-8)}
                    status={[
                      picker &&
                        members.find((p) => p.providerId === row.providerId)?.manifest.title,
                      copy(
                        row.status !== 'active'
                          ? statuses[row.status]
                          : row.expiresAt && Date.parse(row.expiresAt) <= Date.now()
                            ? '需要重新授权'
                            : isBrowserAuthMethod(row.authMethod ?? '')
                              ? '已认证'
                              : '已连接'
                      )
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                    onManage={() => setDetailsId(row.connectionId)}
                  />
                ))}
                <ConnectAccountRow
                  prompt={!visible.length}
                  label={
                    visible.length && !credentialsOnly && !picker
                      ? copy('连接另一个账号')
                      : connectLabel
                  }
                  onConnect={connect}
                />
              </>
            )}
            {details && (
              <Modal
                open
                title={
                  details.displayLabel || copy('账号') + ' · ' + details.connectionId.slice(-8)
                }
                footer={null}
                onCancel={() => setDetailsId(undefined)}
              >
                <ul className="plugin-service-list">
                  <PluginAccountGrant
                    row={details}
                    readOnly={false}
                    includeAuthorizationScopes={!!picker}
                    refresh={async () => {
                      await accounts.refetch();
                    }}
                  />
                </ul>
              </Modal>
            )}
          </PluginConnectionSection>
        );
      })}
      {!management && !installationId && <p>{copy('启用插件后可连接账号。')}</p>}
      {!management && failed && installationId && (
        <StatusNotice as="div" tone="warning" role="alert" className="plugin-account-row">
          <span>{copy('无法读取账号状态')}</span>
          {retry}
        </StatusNotice>
      )}
      {picker && adding && installationId && !failed && (
        <AddConnectionDialog
          picker={picker}
          providers={providers.data?.providers ?? []}
          onClose={() => setAdding(false)}
          onConnected={() => {
            setAdding(false);
            void accounts.refetch();
          }}
        />
      )}
      {chosen && (
        <GenericConnectionDialog
          open
          onClose={() => setAlias(null)}
          allowAppSetup={false}
          {...(browserMethod && {
            authMethod: browserMethod,
            allowedAuthMethods: browserAuthMethods,
            autoOpenAuthorization: true
          })}
          providerId={chosen.providerId}
          providerTitle={chosen.manifest.title}
          connectionId={null}
          requestedScopes={[]}
          returnToKind="plugin-detail"
          onConnected={() => {
            setAlias(null);
            void accounts.refetch();
          }}
        />
      )}
    </div>
  );
}
