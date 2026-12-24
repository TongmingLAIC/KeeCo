import { BrandLogoAvatar } from '@keeco/components/basic/BrandLogoAvatar';
import { resolveCommunicationLogo } from '@keeco/shared/brandLogos';
import { ServiceAccountReview } from '@keeco/shared/pluginUI/connectionAccounts';
import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import './FeishuPluginPermissions.css';
import type {
  CatalogDetailContext,
  CatalogResourceControls
} from '@keeco/shared/pluginUI/catalogDetail';
import { PluginConnectionRow } from '@keeco/components/advanced/market/PluginConnectionRow';
import { FeishuCalendarSources } from './FeishuCalendarSources';
import { FeishuTodoSync } from './FeishuTodoSync';
import { FeishuWorkApplications } from './FeishuWorkApplications';
import { useSearchParams } from 'react-router-dom';
import { FeishuWorkConsent } from './FeishuWorkConsent';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { FeishuPermissionManager } from './FeishuPermissionManager';
import {
  catalogGroup,
  matchesCatalog,
  moduleGrant,
  type PermissionGroup
} from './permission-directory';
import { FeishuConnectionSummary } from './FeishuConnectionSummary';
import { FeishuFeatures } from './FeishuFeatures';
import { FeishuMcpAccess } from './FeishuMcpAccess';
import { catalogEntries, catalogSummary, FeishuMcpCatalog } from './FeishuMcpCatalog';
import {
  FeishuConsentReview,
  FeishuDisableDocumentsReview,
  FeishuProgressReview,
  type ProgressPurpose,
  type ReviewKind
} from './FeishuConsentReview';
import { isMcpModule, messagePermissionChoices } from './account-permissions';
import { FeishuAuthorizationStatus, FeishuWebRegistration } from './FeishuWebRegistration';
import {
  PluginConnectionOverview,
  PluginConnectionMessage,
  PluginConnectionSection,
  PluginAccountRow,
  ConnectAccountRow
} from '@keeco/components/advanced/market/PluginAccountRow';
import { useContext, useEffect, useId, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarDays, ChevronRight, Ellipsis } from 'lucide-react';
import {
  feishuWorkAccess as workAccess,
  feishuWorkSources,
  type FeishuWorkSource as WorkSource,
  type FeishuPermissionReport
} from '@keeco/contracts';
import {
  Button,
  Disclosure,
  Drawer,
  Dropdown,
  IconButton,
  InlineTabs,
  ListItemButton,
  Modal,
  Select,
  Switch
} from '@keeco/components/basic';
import { ConfirmActionButton } from '@keeco/components/basic/ConfirmActionButton';
import {
  FeishuConnectionDialog,
  feishuAccountPermissionGroups
} from '@keeco/plugins/feishu/client';
import { UnavailableSurface } from '@keeco/shared/pluginUI/optionalSurface';
import { connectionAuthorization } from '@keeco/shared/pluginUI/connectionAuthorization';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId, isLocalOwner } from '@keeco/shared/auth/subject';
import { apiCommand, apiGet, apiRequest } from '@keeco/shared/api/client';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  reserveAuthorizationWindow,
  returnToDesktopAfterAuthorization
} from '@keeco/shared/authorizationWindow';
import { feishuAuthorizationUrl } from '@keeco/plugins/feishu/authorization-url';

type Props = {
  pkg: CatalogDetailContext['pkg'];
  renderCapabilities?: CatalogDetailContext['renderCapabilities'];
  resourceControls?: CatalogResourceControls | undefined;
  installationId?: string | undefined;
};
function hasMcpAccount(report: FeishuPermissionReport | undefined, id?: string) {
  return (
    !!id &&
    report?.selectedId === id &&
    report.identities.some(
      (row) => row.kind === 'user' && row.id === id && row.status !== 'expired'
    ) &&
    report.account?.status === 'active' &&
    !!report.account.disabledModules &&
    report.userBinding?.connectionId === id &&
    (report.userBinding.authMethod === 'device-code' ||
      report.userBinding.authMethod === 'oauth-pkce') &&
    report.legacyConnectionId !== id
  );
}

function mcpAccessKey(report: FeishuPermissionReport) {
  return JSON.stringify([
    report.selectedId,
    report.userBinding?.appId,
    report.userBinding?.authMethod,
    report.account?.label,
    report.account?.scopes,
    report.account?.disabledModules,
    report.mcpAuto
  ]);
}

function McpConsentButton({
  group,
  operation,
  account,
  automatic,
  onConfirm
}: {
  group: PermissionGroup;
  operation: PermissionGroup['entries'][number];
  account: NonNullable<FeishuPermissionReport['account']>;
  automatic: boolean;
  onConfirm(): void;
}) {
  const language = useInterfaceLanguage();
  const { missing } = moduleGrant({ ...group, entries: [operation] }, account.scopes);
  const { grantedIds } = moduleGrant(group, [...account.scopes, ...missing]);
  const actions = new Intl.ListFormat(language).format(
    group.entries.filter((item) => grantedIds.has(item.id)).map((item) => item.title)
  );
  const label = copy(missing.length ? '授权「{{name}}」' : '启用「{{name}}」', {
    name: operation.title
  });
  return (
    <ConfirmActionButton
      type="link"
      danger={false}
      aria-label={label}
      confirmTitle={label}
      confirmLabel={copy(missing.length ? '前往授权' : '在 KeeCo 启用')}
      confirmContent={
        <>
          <p>{copy('将为「{{account}}」启用{{actions}}。', { account: account.label, actions })}</p>
          <p>
            {copy(
              automatic && missing.length
                ? '补充授权后，使用相同权限的其他 MCP 工具也会自动可用，手动停用的工具除外。'
                : '本模块中已获授权或共用同一权限的操作会一并启用。'
            )}
          </p>
          {group.id === 'mcp-messages-writing' ? (
            <p>{copy('执行发送操作时，智能体会以当前飞书账号向指定收件人或群聊发送消息。')}</p>
          ) : (
            group.id.endsWith('-writing') && <p>{copy('这些操作会在飞书中创建或修改内容。')}</p>
          )}
        </>
      }
      onConfirm={onConfirm}
    >
      {copy(missing.length ? '去授权' : '启用')}
    </ConfirmActionButton>
  );
}

function permissionPurpose(group: PermissionGroup, single: boolean): ProgressPurpose {
  if (
    !single &&
    (group.id === 'documents' || group.id === 'document-writing' || group.id === 'calendar')
  )
    return group.id;
  return {
    kind: 'permission',
    title: single ? (group.entries[0]?.title ?? group.title) : group.title
  };
}

type Consent = {
  onVerified?: (id: string) => Promise<void>;
  purpose?: ProgressPurpose;
  title: string;
  name?: string;
  connectionId?: string;
  appId?: string;
  enableModule?: PermissionGroup;
  method: 'device-code' | 'oauth-pkce';
  scopes: string[];
};

export function FeishuPluginPermissions(props: Props) {
  const { user } = useAuth();
  const owner = JSON.stringify([authSubjectId(user), user?.tenantId, props.installationId]);
  const [params] = useSearchParams();
  const setup = params.get('setup') === 'work' ? params : undefined;
  const panel = JSON.stringify([
    owner,
    setup?.get('connectionId'),
    setup?.get('sources'),
    setup?.get('purchase'),
    setup?.get('grant')
  ]);
  if (!connectionAuthorization) return <UnavailableSurface />;
  return <PersonalAccounts key={panel} {...props} owner={owner} setup={setup} />;
}

function PersonalAccounts({
  pkg,
  installationId,
  owner,
  setup,
  renderCapabilities,
  resourceControls
}: Props & { owner: string; setup: URLSearchParams | undefined }) {
  if (!connectionAuthorization) return <UnavailableSurface />;
  const {
    GenericConnectionDialog,
    browserAuthMethods,
    disconnectConnection,
    migrateLegacyConnection
  } = connectionAuthorization;
  const { user } = useAuth();
  const language = useInterfaceLanguage();
  const listFormat = new Intl.ListFormat(language, { type: 'conjunction' });
  const client = useQueryClient();
  const descriptionId = useId();
  const mobile = useMobileForm();
  const browser = useRef<ReturnType<typeof reserveAuthorizationWindow> | null>(null);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      browser.current?.cancel();
    };
  }, []);
  const requestedId = setup?.get('connectionId') || undefined;
  const [selectedId, setSelectedId] = useState(requestedId);
  const [selection, setSelection] = useState<{ id: string; sources: WorkSource[] }>();
  const [applications, setApplications] = useState<boolean>();
  const [consent, setConsent] = useState<Consent>();
  const [review, setReview] = useState<{ kind: ReviewKind; connectionId: string | undefined }>();
  const authPanel = useRef<HTMLDivElement>(null);
  const authorizing = !!consent;
  useEffect(() => {
    if (authorizing) authPanel.current?.focus();
  }, [authorizing]);
  const [registering, setRegistering] = useState(false);
  const [renew, setRenew] = useState<{
    id: string;
    label: string;
    requestedScopes: string[];
    authorizeUrl?: string;
    enableModule?: PermissionGroup;
  }>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const prefix = ['feishu-plugin-permissions', owner];
  const permissionsPath = `/api/v1/standard-plugins/installations/${encodeURIComponent(installationId ?? '')}/feishu-permissions`;
  const reportOptions = (id?: string) => ({
    queryKey: [...prefix, id ?? ''],
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      apiGet<FeishuPermissionReport>(permissionsPath, {
        signal,
        query: { view: 'account', identity: id }
      }),
    enabled: !!installationId,
    // Let the bounded API read surface a transport error instead of pausing indefinitely.
    networkMode: 'always' as const,
    retry: false as const
  });
  const list = useQuery(reportOptions());
  const accounts = list.isSuccess ? list.data.identities.filter((row) => row.kind === 'user') : [];
  const selected =
    accounts.find((row) => row.id === selectedId) ??
    (!selectedId && accounts.length === 1 ? accounts[0] : undefined);
  const returning = !!requestedId && requestedId === selected?.id;
  const requestedSources = (setup?.get('sources') ?? '').split(',');
  const sources =
    selection && selection.id === selected?.id
      ? selection.sources
      : returning
        ? (Object.keys(feishuWorkSources) as WorkSource[]).filter((id) =>
            requestedSources.includes(id)
          )
        : [];
  const [purchaseId, setPurchaseId] = useState<string>();
  const purchase =
    ((returning && setup?.get('purchase') === '1') ||
      (!!purchaseId && selected?.id === purchaseId)) &&
    sources.includes('approval');
  const accountOptions = accounts.map((row) => ({
    value: row.id,
    label:
      accounts.filter((a) => a.label === row.label).length > 1
        ? [row.label, row.tenantKey, row.id.slice(-8)].filter(Boolean).join(' · ')
        : row.label
  }));
  const scoped = useQuery({
    ...reportOptions(selected?.id),
    enabled: !!selected && selected.id !== list.data?.selectedId
  });
  const report =
    !selected || !list.isSuccess
      ? undefined
      : list.data.selectedId === selected.id
        ? list.data
        : scoped.isSuccess
          ? scoped.data
          : undefined;
  const account = report?.selectedId === selected?.id ? report?.account : null;
  const legacyCalendarAccount =
    !!report?.legacyConnectionId && report.legacyConnectionId === selected?.id;
  const groups = feishuAccountPermissionGroups(pkg, language, legacyCalendarAccount)
    .map(messagePermissionChoices)
    .filter((group) => group.entries.length > 0);
  const documentAccess = groups.find((group) => group.id === 'documents');
  const calendar = groups.find((group) => group.id === 'calendar');
  const readers = calendar?.entries.filter(
    (entry) =>
      ['calendar.list-calendars', 'calendar.read-events'].includes(entry.id) && entry.scopes.length
  );
  const readCalendar =
    calendar && readers?.length === 2 ? { ...calendar, entries: readers } : undefined;
  const [detailGroupId, setDetailGroupId] = useState<string>();
  const detailGroup = groups.find((group) => group.id === detailGroupId);
  const granted = account?.status === 'active' ? account.scopes : [];
  const mcpReady = hasMcpAccount(report, selected?.id);
  const mcpDetails = !!detailGroup && isMcpModule(detailGroup.id);
  const detailsGrant = detailGroup && moduleGrant(detailGroup, granted);
  const detailsDisabled = detailGroup && account?.disabledModules?.includes(detailGroup.id);
  const canChange =
    !!installationId &&
    list.isSuccess &&
    !busy &&
    !consent &&
    !renew &&
    (!accounts.length || (!!selected && !!account));
  const [disableTarget, setDisableTarget] = useState<{
    connectionId: string;
    group: PermissionGroup;
  }>();
  const excludeFromAuto =
    report?.mcpAuto &&
    disableTarget?.group.catalogTool &&
    moduleGrant(disableTarget.group, granted).missing.length > 0;
  const modalOpen = !!disableTarget && disableTarget.connectionId === selected?.id;
  function saveAccess(connectionId: string, module: string, enabled: boolean) {
    return apiRequest<void>(permissionsPath, {
      method: 'PATCH',
      body: { connectionId, module, enabled }
    });
  }
  async function confirmDisable() {
    if (busy || !modalOpen) return;
    setBusy(true);
    setError('');
    try {
      await saveAccess(disableTarget.connectionId, disableTarget.group.id, false);
      await refresh();
      if (live.current) {
        setDisableTarget(undefined);
        setReviewAccount(undefined);
      }
    } catch (cause) {
      if (live.current)
        setError(cause instanceof Error ? cause.message : copy('保存失败，请重试。'));
    } finally {
      if (live.current) setBusy(false);
    }
  }
  async function afterConsent(id: string, group?: PermissionGroup, appId?: string) {
    try {
      if (group) {
        const value = await boundReport(id);
        const mcp = isMcpModule(group.id);
        if (mcp && (!hasMcpAccount(value, id) || value.userBinding?.appId !== appId))
          throw Error(copy('无法确认原账号，请刷新后重试。'));
        if (!matchesCatalog(group, value)) throw Error(copy('授权状态已变化，请重新核对后再试。'));
        const missing = moduleGrant(group, value.account?.scopes ?? []).missing.length;
        if (mcp && missing) throw Error(copy('飞书尚未授予所选操作所需的权限。请重新授权。'));
        if (
          value.account?.status === 'active' &&
          value.account.disabledModules?.includes(group.id) &&
          !missing
        )
          await saveAccess(id, group.id, true);
      }
    } finally {
      await refresh();
    }
  }
  async function refresh() {
    await Promise.all([
      client.invalidateQueries({ queryKey: ['feishu-plugin-permissions'] }),
      refreshDependents()
    ]);
  }
  async function refreshDependents() {
    await Promise.all(
      [
        'connections-view',
        'agent-connector-accounts',
        'kee-feishu-users',
        'kee-feishu-apps',
        'kee-feishu-work'
      ].map((key) => client.invalidateQueries({ queryKey: [key] }))
    );
  }
  async function boundReport(id: string) {
    const value = await client.fetchQuery({ ...reportOptions(id), staleTime: 0 });
    if (
      !live.current ||
      value.selectedId !== id ||
      !value.account ||
      !value.identities.some((row) => row.id === id && row.kind === 'user')
    )
      throw Error(copy('无法确认原账号，请刷新后重试。'));
    return value;
  }
  async function syncPermissions(afterConsent: boolean) {
    const binding = report?.userBinding;
    if (!binding || binding.connectionId !== selected?.id)
      throw Error(copy('无法确认原账号，请刷新后重试。'));
    const value = await apiCommand<FeishuPermissionReport>(permissionsPath + '/sync', {
      connectionId: binding.connectionId,
      appId: binding.appId,
      ...(afterConsent && { afterConsent: true })
    });
    const user = value.identities.find((i) => i.id === binding.connectionId && i.kind === 'user');
    if (
      !live.current ||
      !user ||
      user.clientId !== selected.clientId ||
      user.tenantKey !== selected.tenantKey ||
      value.selectedId !== binding.connectionId ||
      value.userBinding?.connectionId !== binding.connectionId ||
      value.userBinding.appId !== binding.appId ||
      value.userBinding.authMethod !== binding.authMethod ||
      !value.account ||
      !Array.isArray(value.account.scopes)
    )
      throw Error(copy('无法确认原账号，请刷新后重试。'));
    await client.cancelQueries({ queryKey: prefix });
    if (!live.current) throw Error(copy('当前身份已变化，请重新打开插件。'));
    client.setQueriesData<FeishuPermissionReport>({ queryKey: prefix }, (previous) =>
      previous?.selectedId === value.selectedId ? value : previous
    );
    await refreshDependents();
    return value;
  }
  async function authorizeSelection(
    title: string,
    scopes: string[],
    check: (fresh: FeishuPermissionReport) => boolean,
    onVerified: (id: string) => Promise<void>
  ) {
    if (!selected || !canChange || !scopes.length) throw Error(copy('请重新核对账号和所选权限。'));
    browser.current = mobile ? null : reserveAuthorizationWindow();
    try {
      const value = await boundReport(selected.id);
      const binding = value.userBinding;
      if (
        !binding ||
        binding.connectionId !== selected.id ||
        binding.authMethod === 'client-credentials' ||
        !check(value)
      ) {
        await refresh();
        throw Error(copy('授权状态已变化，请重新核对后再试。'));
      }
      setConsent({
        title,
        purpose: { kind: 'permission', title },
        method: binding.authMethod,
        appId: binding.appId,
        connectionId: selected.id,
        name: selected.label,
        scopes: [...new Set([...scopes, 'offline_access'])],
        onVerified
      });
    } catch (cause) {
      browser.current?.cancel();
      throw cause;
    }
  }
  async function changeSelection(
    group: PermissionGroup,
    enabled: boolean,
    expected: FeishuPermissionReport
  ) {
    const id = expected.selectedId;
    if (!id || id !== selected?.id) throw Error(copy('无法确认原账号，请刷新后重试。'));
    const fresh = await boundReport(id);
    if (
      !hasMcpAccount(fresh, id) ||
      mcpAccessKey(fresh) !== mcpAccessKey(expected) ||
      !matchesCatalog(group, fresh)
    ) {
      await refresh();
      throw Error(copy('授权状态已变化，请重新核对后再试。'));
    }
    await saveAccess(id, group.id, enabled);
    await refresh();
  }
  async function requestWork(sources: WorkSource[]) {
    if (!canChange || !selected || !report || !mcpReady || !sources.length) return;
    const expected = workAccess(report, sources);
    if (expected.unavailable) return;
    const id = selected.id;
    browser.current = expected.missing.length && !mobile ? reserveAuthorizationWindow() : null;
    setBusy(true);
    setError('');
    try {
      const fresh = await boundReport(id);
      const binding = fresh.userBinding;
      const access = workAccess(fresh, sources);
      if (
        !hasMcpAccount(fresh, id) ||
        !binding ||
        binding.authMethod === 'client-credentials' ||
        mcpAccessKey(fresh) !== mcpAccessKey(report) ||
        JSON.stringify(access) !== JSON.stringify(expected)
      )
        throw Error(copy('授权状态已变化，请重新核对后再试。'));
      if (access.missing.length) {
        setConsent({
          purpose: {
            kind: 'work',
            sources,
            missing: access.missing,
            app: fresh.identities.find((row) => row.id === id)?.clientId
          },
          title: copy('飞书工作只读授权'),
          name: fresh.account!.label,
          connectionId: id,
          appId: binding.appId,
          method: binding.authMethod,
          scopes: [...access.missing, 'offline_access']
        });
        return;
      }
      for (const [module] of access.enable) {
        if (!live.current) return;
        await saveAccess(id, module, true);
      }
    } catch (cause) {
      browser.current?.cancel();
      if (live.current)
        setError(cause instanceof Error ? cause.message : copy('保存失败，请重试。'));
    } finally {
      await refresh();
      if (live.current) setBusy(false);
    }
  }
  async function changeMcpAuto(enabled: boolean) {
    if (
      !canChange ||
      !mcpReady ||
      !selected ||
      !report ||
      typeof report.mcpAuto !== 'boolean' ||
      report.mcpAuto === enabled
    )
      return;
    setBusy(true);
    setError('');
    try {
      const value = await boundReport(selected.id);
      if (!hasMcpAccount(value, selected.id) || mcpAccessKey(value) !== mcpAccessKey(report)) {
        await refresh();
        throw Error(copy('授权状态已变化，请重新核对后再试。'));
      }
      await saveAccess(selected.id, 'mcp-auto', enabled);
      await refresh();
    } catch (cause) {
      if (live.current)
        setError(cause instanceof Error ? cause.message : copy('保存失败，请重试。'));
    } finally {
      if (live.current) setBusy(false);
    }
  }
  async function authorize(id: string, group?: PermissionGroup, single = false) {
    if (busy || consent || renew) return;
    if (!group)
      browser.current = mobile || legacyCalendarAccount ? null : reserveAuthorizationWindow();
    setBusy(true);
    setError('');
    try {
      let value = await boundReport(id);
      const mcp = group && isMcpModule(group.id);
      if (
        mcp &&
        (!hasMcpAccount(value, id) ||
          !matchesCatalog(group, value) ||
          value.userBinding?.appId !== report?.userBinding?.appId ||
          value.mcpAuto !== report?.mcpAuto ||
          value.account?.disabledModules?.includes(group.id) !==
            account?.disabledModules?.includes(group.id) ||
          value.account?.scopes.length !== granted.length ||
          value.account.scopes.some((scope) => !granted.includes(scope)))
      ) {
        await refresh();
        throw Error(copy('授权状态已变化，请重新核对后再试。'));
      }
      const missingFor = (report: FeishuPermissionReport) =>
        group
          ? moduleGrant(group, report.account?.status === 'active' ? report.account.scopes : [])
              .missing
          : [];
      let scopes = missingFor(value);
      if ((!group || scopes.length) && value.legacyConnectionId === id && !isLocalOwner(user)) {
        await migrateLegacyConnection(id);
        value = await boundReport(id);
        scopes = missingFor(value);
      }
      if (single && group && !mcp && value.account?.disabledModules?.includes(group.id)) {
        browser.current?.cancel();
        await refresh();
        throw Error(copy('已在 KeeCo 停用'));
      }
      if (group && !scopes.length) {
        browser.current?.cancel();
        if (value.account?.disabledModules?.includes(group.id))
          await saveAccess(id, group.id, true);
        await refresh();
        return;
      }
      const restore =
        group && value.account?.disabledModules?.includes(group.id) ? { enableModule: group } : {};
      if (value.legacyConnectionId === id && isLocalOwner(user)) {
        const legacy = { id, label: value.account!.label, requestedScopes: scopes, ...restore };
        if (group) {
          const result = await apiCommand<{ authorizeUrl: string }>('/api/v1/connectors/feishu', {
            action: 'authorize',
            connectionId: id,
            requestedScopes: scopes
          });
          if (!live.current) return;
          const authorizeUrl = feishuAuthorizationUrl(result.authorizeUrl);
          browser.current?.navigate(authorizeUrl);
          setRenew({ ...legacy, authorizeUrl });
        } else {
          browser.current?.cancel();
          setRenew(legacy);
        }
        return;
      }
      const binding = value.userBinding;
      if (binding?.connectionId !== id || binding.authMethod === 'client-credentials')
        throw Error(copy('无法确认原账号，请刷新后重试。'));
      setConsent({
        ...restore,
        purpose: group ? permissionPurpose(group, single) : 'reconnect',
        title: group?.title ?? copy('重新连接'),
        name: value.account!.label,
        connectionId: id,
        appId: binding.appId,
        method: binding.authMethod,
        scopes: [...new Set([...scopes, 'offline_access'])]
      });
    } catch (cause) {
      browser.current?.cancel();
      if (live.current)
        setError(cause instanceof Error ? cause.message : copy('授权失败，请重试。'));
    } finally {
      if (live.current) setBusy(false);
    }
  }
  async function disconnect(id: string) {
    const value = await boundReport(id);
    if (value.legacyConnectionId === id)
      await apiCommand('/api/v1/connectors/feishu', { action: 'disconnect', connectionId: id });
    else if (value.userBinding?.connectionId === id) await disconnectConnection(id);
    else throw Error(copy('无法确认原账号，请刷新后重试。'));
    await refresh();
  }
  function requestAccess(
    group: PermissionGroup,
    entry?: PermissionGroup['entries'][number],
    reviewed = false
  ) {
    if (!canChange) return;
    if (isMcpModule(group.id)) {
      if (!selected || !mcpReady) return;
      if (!entry) {
        setDetailGroupId(group.id);
        return;
      }
    }
    const target = entry ? { ...group, entries: [entry] } : group;
    const { missing } = moduleGrant(target, granted);
    setDetailGroupId(undefined);
    if (
      !reviewed &&
      !entry &&
      missing.length &&
      !legacyCalendarAccount &&
      (group.id === 'calendar' || group.id === 'documents' || group.id === 'document-writing')
    ) {
      setReview({ kind: group.id, connectionId: selected?.id });
      return;
    }
    browser.current = missing.length && !mobile ? reserveAuthorizationWindow() : null;
    setError('');
    if (selected) void authorize(selected.id, target, !!entry);
    else
      setConsent({
        title: group.title,
        purpose: permissionPurpose(target, !!entry),
        ...(!entry && { enableModule: group }),
        method: 'device-code',
        scopes: [...new Set([...missing, 'offline_access'])]
      });
  }
  function requestDisable(group: PermissionGroup) {
    if (!canChange || !selected) return;
    setDetailGroupId(undefined);
    setError('');
    setDisableTarget({ connectionId: selected.id, group });
  }
  function confirmReview(scan: boolean) {
    setReview(undefined);
    if (review?.kind === 'connect') {
      if (busy || consent || renew || !list.isSuccess || !installationId) return;
      browser.current = mobile || scan ? null : reserveAuthorizationWindow();
      setError('');
      setConsent({ title: copy('飞书账号'), method: 'device-code', scopes: ['offline_access'] });
      return;
    }
    const group = groups.find((item) => item.id === review?.kind);
    if (!group || review?.connectionId !== selected?.id || !canChange) {
      setError(copy('无法确认原账号，请刷新后重试。'));
      return;
    }
    requestAccess(group, undefined, true);
  }
  const [permissionAccount, setPermissionAccount] = useState<string>();
  const [settings, setSettings] = useState(!!setup);
  const [reviewAccount, setReviewAccount] = useState<string>();
  const overview = useContext(PluginConnectionOverview);
  const localWork =
    hostCapability('localIdentity', user) &&
    hostCapability('automationTasks', user) &&
    !!user?.tenantId;
  const [page, setManaging] = useState<'all' | 'sync' | 'mcp' | 'accounts' | false>(false);
  const tabbed = !!overview && !!installationId && list.isSuccess && page !== 'accounts';
  const managing = tabbed && !localWork && !page ? 'all' : page;
  const locked = busy || !!consent || !!renew;
  const calendarGroup = (id: string) => id === 'calendar' || id === 'tasks';
  const visibleGroups = tabbed
    ? groups.filter(({ id }) =>
        managing === 'mcp'
          ? isMcpModule(id)
          : !isMcpModule(id) && calendarGroup(id) === (managing === 'sync')
      )
    : groups;
  const accountPicker =
    accounts.length > 1 || (accounts.length && !selected) ? (
      <div className="feishu-account-picker">
        {!selected && selectedId && <p>{copy('原飞书账号已不可用，请重新选择。')}</p>}
        <Select
          disabled={locked}
          aria-label={copy('选择飞书账号')}
          placeholder={copy('选择飞书账号')}
          value={selected?.id}
          options={accountOptions}
          onChange={(id) => {
            setSelectedId(id);
            setError('');
            setSelection(undefined);
            setApplications(undefined);
          }}
        />
      </div>
    ) : null;
  const mcpGroups = groups.filter((group) => isMcpModule(group.id));
  const mcpOnly = managing === 'mcp' && mcpGroups.length > 0;
  const permissionTitle = useRef<HTMLHeadingElement>(null);
  const taskPanel = useRef<HTMLElement>(null);
  const arrived = useRef(false);
  useEffect(() => {
    if (!tabbed || !requestedId || arrived.current || !taskPanel.current) return;
    arrived.current = true;
    taskPanel.current.scrollIntoView?.({ block: 'nearest' });
  }, [tabbed, requestedId]);
  useEffect(() => {
    if (!tabbed && mcpOnly && mcpReady) permissionTitle.current?.focus();
  }, [mcpOnly, mcpReady, tabbed]);
  const catalog =
    mcpReady && account && report?.mcpCatalog?.length
      ? catalogEntries(report.mcpCatalog, account)
      : undefined;
  const summary = (tabbed || !managing) && installationId && list.isSuccess;
  const singleAccount =
    summary &&
    renderCapabilities &&
    accounts.length === 1 &&
    !legacyCalendarAccount &&
    account?.status === 'active' &&
    selected?.status !== 'expired'
      ? selected
      : undefined;
  const documentsGranted =
    !!documentAccess &&
    !legacyCalendarAccount &&
    account?.status === 'active' &&
    !account.disabledModules?.includes('documents') &&
    moduleGrant(documentAccess, granted).missing.length === 0;
  const connect = () => setReview({ kind: 'connect', connectionId: undefined });
  const authorizeDocuments =
    documentAccess &&
    canChange &&
    !legacyCalendarAccount &&
    account?.status === 'active' &&
    (moduleGrant(documentAccess, granted).missing.length > 0 ||
      account.disabledModules?.includes('documents'))
      ? () => requestAccess(documentAccess)
      : undefined;
  const buttonText = accounts.length ? '连接另一个账号' : '去认证';
  function permissionContext() {
    if (!detailGroup || !detailsGrant) return null;
    if (!accounts.length && mcpDetails) return copy('请先连接个人飞书账号。');
    if (!selected && accounts.length > 0) return copy('选择飞书账号');
    if (account?.status === 'expired') return [account.label, copy('认证已过期')].join(' · ');
    if (mcpDetails && !mcpReady) return copy('无法确认原账号，请刷新后重试。');
    if (!account) return null;
    const status = detailsDisabled
      ? copy('已在 KeeCo 停用')
      : copy('已授权 {{count}}/{{total}} 项', {
          count: detailsGrant.approved,
          total: detailGroup.entries.length
        });
    return [account.label, status].join(' · ');
  }
  function permissionAction(operation: PermissionGroup['entries'][number]) {
    if (!detailGroup || !detailsGrant || (mcpDetails && !mcpReady) || (tabbed && !selected))
      return null;
    if (!detailsDisabled && detailsGrant.grantedIds.has(operation.id))
      return <small>{copy('已授权')}</small>;
    if (!canChange || !operation.scopes.length || account?.status === 'expired') return null;
    if (mcpDetails && account)
      return (
        <McpConsentButton
          key={JSON.stringify([selected?.id, report?.userBinding?.appId, report?.mcpAuto])}
          group={detailGroup}
          operation={operation}
          account={account}
          automatic={report?.mcpAuto === true}
          onConfirm={() => requestAccess(detailGroup, operation)}
        />
      );
    if (detailsDisabled || (!account && detailGroup.id === 'document-writing')) return null;
    return (
      <Button
        type="link"
        aria-label={copy('授权「{{name}}」', { name: operation.title })}
        onClick={() => requestAccess(detailGroup, operation)}
      >
        {copy('去授权')}
      </Button>
    );
  }
  function closeConsent() {
    browser.current?.cancel();
    browser.current = null;
    setConsent(undefined);
    setRegistering(false);
  }
  const inspectOnly = tabbed && !mcpOnly;
  const permissionGroups = managing && (
    <ul className="feishu-account-permissions">
      {(mcpOnly ? mcpGroups : visibleGroups).map((group) => {
        const mcp = isMcpModule(group.id);
        const { approved } = moduleGrant(group, granted);
        const total = group.entries.length;
        const locallyDisabled = account?.disabledModules?.includes(group.id) === true;
        const checked = !locallyDisabled && (mcp ? mcpReady && approved > 0 : approved === total);
        const titles = group.entries.map((entry) => entry.title);
        const summary =
          titles.length > 4
            ? copy('{{actions}}等 {{count}} 项操作', {
                actions: listFormat.format(titles.slice(0, 2)),
                count: total
              })
            : listFormat.format(titles);
        const summaryId = descriptionId + group.id;
        return (
          <li key={group.id} data-inspect={inspectOnly}>
            <ListItemButton
              variant="row"
              aria-describedby={inspectOnly ? summaryId + ' ' + summaryId + '-state' : summaryId}
              aria-label={copy('查看{{v0}}详情', { v0: group.title })}
              aria-haspopup="dialog"
              onClick={() => setDetailGroupId(group.id)}
            >
              <span className="feishu-permission-detail">
                <strong>{group.title}</strong>
                <span id={summaryId}>
                  {summary}
                  {!inspectOnly && locallyDisabled && ' · ' + copy('已在 KeeCo 停用')}
                  {!inspectOnly &&
                    !locallyDisabled &&
                    (!mcp || mcpReady) &&
                    approved > 0 &&
                    approved < total &&
                    ' · ' + copy('已授权 {{count}}/{{total}} 项', { count: approved, total })}
                </span>
                {inspectOnly && (
                  <small
                    id={summaryId + '-state'}
                    className="feishu-grant-state"
                    data-granted={checked}
                  >
                    {!selected
                      ? copy(accounts.length ? '待选择账号' : '待连接')
                      : !account
                        ? copy('待确认')
                        : account.status === 'expired'
                          ? copy('认证已过期')
                          : locallyDisabled
                            ? copy('已在 KeeCo 停用')
                            : checked
                              ? copy('已授权')
                              : approved
                                ? copy('已授权 {{count}}/{{total}} 项', { count: approved, total })
                                : copy('待授权')}
                  </small>
                )}
                <ChevronRight size={18} aria-hidden />
              </span>
            </ListItemButton>
            {!inspectOnly && (
              <Switch
                aria-label={group.title}
                aria-describedby={summaryId}
                checked={checked}
                disabled={
                  !canChange ||
                  (mcp && !mcpReady) ||
                  group.entries.some((entry) => !entry.scopes.length)
                }
                onChange={(enabled) => (enabled ? requestAccess(group) : requestDisable(group))}
              />
            )}
          </li>
        );
      })}
    </ul>
  );
  const features = (!managing || tabbed) && renderCapabilities && (
    <FeishuFeatures
      toolsOnly={!!overview}
      pkg={pkg}
      renderCapabilities={renderCapabilities}
      catalogLabel={catalog && catalogSummary(catalog)}
      onManageMcp={
        installationId && list.isSuccess && !busy && !consent && !renew && mcpGroups.length
          ? () => setManaging('mcp')
          : undefined
      }
    />
  );
  const workPanel = localWork && installationId && user?.tenantId && list.isSuccess && (
    <div className="feishu-work-panel">
      {!overview && accountPicker}
      {!accounts.length ? (
        <p>{copy('先连接飞书账号，再选择需要预读的资料。')}</p>
      ) : !selected ? (
        <p>{copy('请先选择要使用的飞书账号。')}</p>
      ) : scoped.isError && selected.id !== list.data.selectedId ? (
        <LoadFailure title={copy('无法读取授权状态')} onRetry={scoped.refetch} />
      ) : !report ? (
        <p>{copy('正在读取账号状态')}</p>
      ) : account?.status === 'expired' || selected.status === 'expired' ? (
        <div className="feishu-task-intro">
          <p>{copy('账号认证已过期，重新连接后可继续设置预读。')}</p>
          <Button disabled={locked} onClick={() => void authorize(selected.id)}>
            {copy('重新连接原账号')}
          </Button>
        </div>
      ) : !mcpReady ? (
        <div className="feishu-task-intro">
          <p>
            {copy(
              legacyCalendarAccount
                ? '此账号仅连接了日历。请使用飞书账号授权后再设置预读。'
                : '无法确认当前账号的读取权限，请检查连接。'
            )}
          </p>
          <Button disabled={locked} onClick={() => setManaging(overview ? 'accounts' : 'all')}>
            {copy('检查账号连接')}
          </Button>
        </div>
      ) : (
        <FeishuWorkConsent
          report={report}
          installationId={installationId}
          selected={sources}
          onSelect={(sources) => setSelection({ id: selected.id, sources })}
          purchase={purchase}
          needsPurchaseGrant={
            purchase && purchaseId !== selected.id && setup?.get('grant') === 'app'
          }
          disabled={!canChange}
          onRequest={(sources) => void requestWork(sources)}
        />
      )}
      <Disclosure
        className="feishu-applications"
        open={applications ?? purchase}
        onToggle={(event) => setApplications(event.currentTarget.open)}
      >
        <Disclosure.Summary>{copy('自建应用与采购预审')}</Disclosure.Summary>
        {(applications ?? purchase) && (
          <FeishuWorkApplications
            key={JSON.stringify([owner, selected?.id, report?.userBinding?.appId])}
            owner={owner}
            tenantId={user.tenantId}
            user={mcpReady ? report?.userBinding : undefined}
            disabled={locked}
            onConnected={(id) => {
              if (id) setSelectedId(id);
              else if (selected) {
                setPurchaseId(selected.id);
                setSelection({
                  id: selected.id,
                  sources: sources.includes('approval') ? sources : [...sources, 'approval']
                });
              }
              void refresh();
            }}
          />
        )}
      </Disclosure>
    </div>
  );
  const permissionPanel = managing && groups.length > 0 && (
    <section
      className="feishu-permission-section"
      data-mcp={mcpOnly && !tabbed}
      aria-label={copy(mcpOnly ? 'MCP 权限' : '访问权限')}
    >
      {tabbed ? (
        <div className="feishu-task-intro">
          <p>
            {copy(
              mcpOnly
                ? '按操作检查智能体能使用的工具。发送消息和写入内容需要单独授权。'
                : managing === 'sync'
                  ? '选择同步来源，或单独调整日历与任务的读取和修改权限。'
                  : '点开一项查看具体操作和授权范围。读写权限可以分开管理。'
            )}
          </p>
          {mcpOnly && features}
        </div>
      ) : (
        <header className="feishu-permission-heading">
          <div>
            <h2 ref={permissionTitle} tabIndex={-1}>
              {copy(mcpOnly ? 'MCP 权限' : '访问权限')}
            </h2>
            <div>
              {mcpOnly ? (
                <Button
                  type="link"
                  inline
                  disabled={busy || !!consent || !!renew}
                  onClick={() => setManaging('all')}
                >
                  {copy('全部权限')}
                </Button>
              ) : (
                authorizeDocuments && (
                  <Button variant="outlined" onClick={authorizeDocuments}>
                    {copy('授权文档')}
                  </Button>
                )
              )}
              {!mcpOnly && catalog && (
                <Button
                  type="link"
                  inline
                  disabled={busy || !!consent || !!renew}
                  onClick={() => setManaging('mcp')}
                >
                  {copy('管理 MCP 权限')}
                </Button>
              )}
              <Button
                type="text"
                inline
                disabled={busy || !!consent || !!renew}
                onClick={() => setManaging(false)}
              >
                {copy('收起')}
              </Button>
            </div>
          </div>
          {(!mcpOnly || !mcpReady) && (
            <p>
              {copy(
                mcpOnly
                  ? '使用前会核对账号授权和可用工具。缺少权限时可补充授权。'
                  : '展开详情可查看和补充授权。访问具体资源时仍会核验你的权限。'
              )}
            </p>
          )}
        </header>
      )}
      {!overview && accountPicker}
      {(!tabbed || (managing === 'sync' && account?.status === 'active')) &&
        !mcpOnly &&
        installationId &&
        !locked && <FeishuTodoSync installation={installationId} report={report} />}
      {legacyCalendarAccount && (
        <p>
          {copy(
            overview
              ? '此账号仅连接了日历。请使用「管理连接」添加飞书账号。'
              : '此账号使用旧版日历连接。要在会话中读写文档和浏览知识库，请选择账号列表底部的加号并完成飞书授权。'
          )}
        </p>
      )}
      {selected && scoped.isError && selected.id !== list.data?.selectedId && (
        <LoadFailure title={copy('无法读取授权状态')} onRetry={scoped.refetch} />
      )}
      {(!tabbed || managing === 'sync') &&
        !mcpOnly &&
        resourceControls &&
        pkg.calendarSource &&
        installationId &&
        isLocalOwner(user) &&
        selected &&
        account?.status === 'active' &&
        readCalendar &&
        (account.disabledModules?.includes('calendar') ? (
          <StatusNotice as="p" tone="info">
            {copy('日历已停用，请先检查日历访问权限。')}
          </StatusNotice>
        ) : moduleGrant(readCalendar, granted).missing.length ? (
          <PluginConnectionRow
            icon={CalendarDays}
            name={copy('日历来源')}
            description={copy('只需读取日历与日程，授权后可选择要同步的日历。')}
          >
            <Button
              variant="outlined"
              disabled={!canChange}
              onClick={() => requestAccess(readCalendar, undefined, true)}
            >
              {copy('授权读取日历和日程')}
            </Button>
          </PluginConnectionRow>
        ) : (
          <FeishuCalendarSources
            key={selected.id}
            controls={resourceControls}
            itemId={pkg.calendarSource}
            pluginInstallationId={installationId}
            connectionId={selected.id}
          />
        ))}
      {(!tabbed || mcpOnly) && mcpReady && report && (
        <FeishuMcpAccess
          key={mcpAccessKey(report)}
          report={report}
          disabled={!canChange}
          onChange={changeMcpAuto}
        />
      )}
      {catalog && report && account && mcpOnly ? (
        <FeishuMcpCatalog
          key={JSON.stringify([
            selected?.id,
            report.userBinding?.appId,
            report.userBinding?.authMethod
          ])}
          account={account.label}
          automatic={report.mcpAuto === true}
          entries={catalog}
          groups={permissionGroups}
          disabled={!canChange}
          onEnable={(tool) => {
            const group = catalogGroup(tool);
            requestAccess(group, group.entries[0]);
          }}
          onDisable={(tool) => requestDisable(catalogGroup(tool))}
        />
      ) : (
        permissionGroups
      )}
      <Drawer
        title={<h2 className="feishu-permission-title">{detailGroup?.title}</h2>}
        aria-label={detailGroup?.title}
        placement="right"
        closable={{ placement: 'end' }}
        open={!!detailGroup}
        onClose={() => setDetailGroupId(undefined)}
        destroyOnHidden
      >
        {detailGroup && detailsGrant && (
          <>
            <p className="feishu-permission-context">{permissionContext()}</p>
            <p className="feishu-permission-context">
              {copy(
                mcpDetails
                  ? '使用前会核对账号授权和可用工具。缺少权限时可补充授权。'
                  : detailsDisabled
                    ? tabbed
                      ? '此模块已在 KeeCo 停用，飞书端仍保留原授权。'
                      : '此模块已停用。请先在权限列表中开启。'
                    : '飞书授权适用于使用同一权限的操作。访问具体资源时仍会核验你的权限。'
              )}
            </p>
            {(mcpDetails || tabbed) && canChange && !accounts.length && (
              <Button
                type="primary"
                onClick={() => {
                  setDetailGroupId(undefined);
                  connect();
                }}
              >
                {copy('连接账号')}
              </Button>
            )}
            <dl className="feishu-permission-operations">
              {detailGroup.entries.map((operation) => (
                <div key={operation.id}>
                  <dt>
                    <span>{operation.title}</span>
                    {permissionAction(operation)}
                  </dt>
                  <dd>{operation.description}</dd>
                </div>
              ))}
            </dl>
            <div className="feishu-account-options">
              {inspectOnly &&
                canChange &&
                selected &&
                account?.status === 'active' &&
                (detailsDisabled || detailsGrant.missing.length > 0) &&
                detailGroup.entries.every((entry) => entry.scopes.length) && (
                  <Button type="primary" onClick={() => requestAccess(detailGroup)}>
                    {copy(
                      !detailsGrant.missing.length
                        ? '恢复使用'
                        : detailsDisabled
                          ? '授权并启用全部操作'
                          : '授权全部操作'
                    )}
                  </Button>
                )}
              {canChange &&
                selected &&
                (!mcpDetails || mcpReady) &&
                !detailsDisabled &&
                detailsGrant.approved > 0 && (
                  <Button variant="outlined" onClick={() => requestDisable(detailGroup)}>
                    {copy('仅在 KeeCo 停用')}
                  </Button>
                )}
            </div>
          </>
        )}
      </Drawer>
      <Modal
        title={copy(
          excludeFromAuto ? '从自动使用中排除「{{name}}」？' : '在 KeeCo 中停用{{name}}？',
          { name: disableTarget?.group.title ?? '' }
        )}
        open={modalOpen && !!managing}
        overlaySize="compact"
        destroyOnHidden
        okText={copy(excludeFromAuto ? '排除自动使用' : '仅在 KeeCo 停用')}
        cancelText={copy('取消')}
        confirmLoading={busy}
        cancelButtonProps={{ disabled: busy }}
        closable={!busy}
        onOk={confirmDisable}
        onCancel={() => {
          if (!busy) {
            setDisableTarget(undefined);
            setError('');
          }
        }}
      >
        <StatusNotice as="p" tone="warning">
          {copy(
            excludeFromAuto
              ? '即使「{{account}}」以后获得所需飞书权限，智能体也不会自动使用此工具。你可以随时在目录中恢复。'
              : disableTarget?.group.catalogTool
                ? '停用后，智能体将无法通过「{{account}}」使用此工具。飞书授权和其他工具的设置不变。'
                : '停用后，KeeCo 和智能体将无法通过「{{account}}」使用此模块。飞书端保留原授权，其他模块的设置不受影响。',
            { account: selected?.label ?? '' }
          )}
        </StatusNotice>
        {error && (
          <StatusNotice as="p" tone="error" role="alert">
            {error}
          </StatusNotice>
        )}
      </Modal>
    </section>
  );
  return (
    <>
      {!overview && features}
      {permissionAccount &&
        permissionAccount === selected?.id &&
        report?.userBinding &&
        account && (
          <FeishuPermissionManager
            key={JSON.stringify([permissionAccount, report.userBinding.appId])}
            report={report}
            groups={groups}
            pkg={pkg}
            authorizing={!!consent}
            onClose={() => setPermissionAccount(undefined)}
            onReconnect={() => {
              setPermissionAccount(undefined);
              void authorize(permissionAccount);
            }}
            onAuthorize={authorizeSelection}
            onSync={syncPermissions}
            onSave={changeSelection}
          />
        )}
      {singleAccount && reviewAccount === singleAccount.id && !modalOpen && (
        <ServiceAccountReview
          key={singleAccount.id}
          logo={<BrandLogoAvatar logo={resolveCommunicationLogo('feishu')} size={32} />}
          service={copy('飞书')}
          domain="accounts.feishu.cn"
          name={singleAccount.label}
          status={copy('已连接')}
          active
          permissions={[
            copy('验证账号身份'),
            ...groups.flatMap((group) => {
              if (isMcpModule(group.id) || account?.disabledModules?.includes(group.id)) return [];
              const { approved } = moduleGrant(group, granted);
              return approved
                ? [
                    group.title +
                      ' ' +
                      copy('已授权 {{count}}/{{total}} 项', {
                        count: approved,
                        total: group.entries.length
                      })
                  ]
                : [];
            })
          ]}
          onDisconnect={() => disconnect(singleAccount.id)}
          onClose={() => setReviewAccount(undefined)}
        >
          <div className="feishu-account-options">
            {overview && (
              <Button
                variant="outlined"
                onClick={() => {
                  setReviewAccount(undefined);
                  connect();
                }}
              >
                {copy('连接另一个账号')}
              </Button>
            )}
            <Button
              variant="outlined"
              onClick={() => {
                setReviewAccount(undefined);
                if (overview) void authorize(singleAccount.id);
                else setManaging('all');
              }}
            >
              {copy(overview ? '重新连接' : '管理权限')}
            </Button>
            {overview && !settings && (
              <Button
                variant="outlined"
                onClick={() => {
                  setReviewAccount(undefined);
                  setSettings(true);
                }}
              >
                {copy('功能设置')}
              </Button>
            )}
            {!overview && authorizeDocuments && (
              <Button
                variant="outlined"
                onClick={() => {
                  setReviewAccount(undefined);
                  authorizeDocuments();
                }}
              >
                {copy('授权文档')}
              </Button>
            )}
            {!overview && documentsGranted && documentAccess && (
              <Button
                variant="outlined"
                onClick={() => {
                  requestDisable(documentAccess);
                }}
              >
                {copy('关闭文档访问')}
              </Button>
            )}
          </div>
        </ServiceAccountReview>
      )}
      {!managing && modalOpen && disableTarget.group.id === 'documents' && selected && (
        <FeishuDisableDocumentsReview
          account={selected.label}
          busy={busy}
          error={error}
          onCancel={() => {
            if (busy) return;
            setDisableTarget(undefined);
            setError('');
          }}
          onConfirm={confirmDisable}
        />
      )}
      {review && (
        <FeishuConsentReview
          kind={review.kind}
          account={
            review.kind === 'connect' || review.connectionId !== selected?.id
              ? undefined
              : selected?.label
          }
          onCancel={() => setReview(undefined)}
          onDetails={() => {
            if (overview) setManaging(review.kind === 'calendar' ? 'sync' : 'all');
            setDetailGroupId(review.kind);
            setReview(undefined);
          }}
          onContinue={confirmReview}
        />
      )}
      {(tabbed || !mcpOnly || !mcpReady || !!consent) && (
        <PluginConnectionSection
          title={copy(overview || summary ? '连接与授权' : '账号认证')}
          label={copy('飞书账号')}
        >
          {!installationId ? (
            <PluginConnectionMessage>{copy('启用插件后可连接账号。')}</PluginConnectionMessage>
          ) : list.isPending && list.isFetching ? (
            <PluginConnectionMessage loading>{copy('正在读取账号状态')}</PluginConnectionMessage>
          ) : list.isError || list.isPending ? (
            <PluginConnectionMessage
              error
              action={
                <Button
                  variant="outlined"
                  loading={list.isFetching}
                  onClick={() => void list.refetch()}
                >
                  {copy('重试')}
                </Button>
              }
            >
              {copy('无法读取账号状态')}
            </PluginConnectionMessage>
          ) : (
            <>
              {summary ? (
                <FeishuConnectionSummary
                  count={accounts.length}
                  account={account}
                  legacy={legacyCalendarAccount}
                  documents={documentsGranted}
                  onConnect={connect}
                  onRenew={
                    selected && account?.status === 'expired'
                      ? () => void authorize(selected.id)
                      : undefined
                  }
                  onPermissions={
                    selected &&
                    (mcpReady ||
                      (account?.status === 'expired' &&
                        report?.userBinding?.connectionId === selected.id))
                      ? () => setPermissionAccount(selected.id)
                      : undefined
                  }
                  onManage={() =>
                    singleAccount
                      ? setReviewAccount(singleAccount.id)
                      : setManaging(overview ? 'accounts' : 'all')
                  }
                  onDocuments={accounts.length === 1 ? authorizeDocuments : undefined}
                  busy={busy || !!renew || !!consent}
                >
                  {overview && accountPicker}
                  {overview &&
                    !singleAccount &&
                    accounts.length > 0 &&
                    !settings &&
                    account?.status !== 'expired' && (
                      <Button type="link" disabled={locked} onClick={() => setSettings(true)}>
                        {copy('功能设置')}
                      </Button>
                    )}
                </FeishuConnectionSummary>
              ) : (
                accounts.map((row) => {
                  const label = accountOptions.find(({ value }) => value === row.id)!.label;
                  const expired =
                    row.status === 'expired' ||
                    (list.data.selectedId === row.id && list.data.account?.status === 'expired');
                  const active =
                    row.status === 'active' ||
                    (row.id === list.data.selectedId && list.data.account?.status === 'active');
                  return (
                    <PluginAccountRow
                      key={row.id}
                      name={label}
                      status={
                        expired
                          ? copy('认证已过期')
                          : active
                            ? copy('已认证 · 飞书授权')
                            : undefined
                      }
                    >
                      {expired && (
                        <Button
                          color="primary"
                          disabled={busy || !!consent || !!renew}
                          onClick={() => void authorize(row.id)}
                        >
                          {copy('重新连接')}
                        </Button>
                      )}
                      <ConfirmActionButton
                        confirmTitle={copy('断开「{{name}}」的连接？', { name: label })}
                        confirmLabel={copy('断开连接')}
                        confirmContent={copy(
                          '断开后，KeeCo 将停止通过这个账号访问服务。你可以随时重新连接。'
                        )}
                        onConfirm={() => disconnect(row.id)}
                        renderTrigger={(confirm) => (
                          <Dropdown
                            trigger={['click']}
                            menu={{
                              items: [
                                {
                                  key: 'renew',
                                  label: copy('重新连接'),
                                  disabled: busy || !!consent || !!renew,
                                  onClick: () => void authorize(row.id)
                                },
                                {
                                  key: 'disconnect',
                                  label: copy('断开连接'),
                                  danger: true,
                                  onClick: confirm
                                }
                              ]
                            }}
                          >
                            <IconButton
                              label={copy('{{v0}}的更多操作', { v0: label })}
                              aria-haspopup="menu"
                              icon={<Ellipsis size={18} />}
                            />
                          </Dropdown>
                        )}
                      />
                    </PluginAccountRow>
                  );
                })
              )}
              {consent ? (
                <div
                  ref={authPanel}
                  tabIndex={-1}
                  className="plugin-account-auth-flow"
                  role="group"
                  aria-label={consent.name ? consent.title + ' · ' + consent.name : consent.title}
                >
                  {registering && installationId ? (
                    <FeishuWebRegistration
                      review={!!overview || !managing}
                      installationId={installationId}
                      authorizationWindow={browser.current}
                      onCancel={closeConsent}
                      onReady={(appId) => {
                        setConsent({ ...consent, appId });
                        setRegistering(false);
                      }}
                    />
                  ) : (
                    <GenericConnectionDialog
                      autoOpenAuthorization={!!browser.current}
                      authorizationWindow={browser.current}
                      renderBrowserFailure={
                        managing && !overview
                          ? undefined
                          : (message, onRetry, retrying) => (
                              <FeishuProgressReview
                                purpose={consent.purpose}
                                account={consent.name}
                                message={message}
                                onCancel={closeConsent}
                                onRetry={onRetry}
                                busy={retrying}
                              />
                            )
                      }
                      renderBrowserStep={(url, userCode, onCheck) =>
                        overview || !managing ? (
                          <FeishuProgressReview
                            purpose={consent.purpose}
                            account={consent.name}
                            url={url}
                            userCode={userCode}
                            onCheck={onCheck}
                            onCancel={closeConsent}
                          />
                        ) : (
                          <FeishuAuthorizationStatus
                            onCheck={onCheck}
                            account={consent.name}
                            scopes={consent.scopes}
                            message={
                              userCode
                                ? copy('如需验证码，请输入 {{code}}。', {
                                    code: userCode
                                  })
                                : copy(url ? '请在飞书中确认账号后返回' : '正在发起授权…')
                            }
                            url={url}
                            onCancel={closeConsent}
                          />
                        )
                      }
                      allowAppSetup={false}
                      onAppMissing={() => setRegistering(true)}
                      open
                      contentOnly
                      allowedAuthMethods={browserAuthMethods}
                      providerId="feishu"
                      authMethod={consent.method}
                      {...(consent.appId && { appId: consent.appId })}
                      {...(consent.connectionId && { connectionId: consent.connectionId })}
                      requestedScopes={consent.scopes}
                      includeGrantedScopes={!!consent.connectionId}
                      returnToKind="plugin-detail"
                      onClose={closeConsent}
                      onConnected={(row) => {
                        if (!live.current) return;
                        browser.current?.cancel();
                        returnToDesktopAfterAuthorization();
                        if (consent.onVerified) {
                          setConsent(undefined);
                          void consent.onVerified(row.connectionId);
                          return;
                        }
                        setSelectedId(row.connectionId);
                        void afterConsent(
                          row.connectionId,
                          !consent.connectionId || row.connectionId === consent.connectionId
                            ? consent.enableModule
                            : undefined,
                          consent.appId
                        )
                          .catch((cause: unknown) => {
                            if (live.current)
                              setError(
                                cause instanceof Error ? cause.message : copy('保存失败，请重试。')
                              );
                          })
                          .finally(() => {
                            if (live.current)
                              setConsent((current) => (current === consent ? undefined : current));
                          });
                      }}
                    />
                  )}
                </div>
              ) : page === 'accounts' && accounts.length ? (
                <Button type="link" disabled={locked} onClick={connect}>
                  {copy('连接另一个账号')}
                </Button>
              ) : (
                !summary && (
                  <ConnectAccountRow
                    prompt={!accounts.length}
                    label={copy(buttonText)}
                    disabled={busy || !!renew}
                    hint={
                      !accounts.length && copy('先连接飞书账号，再管理智能体可用的工具和权限。')
                    }
                    onConnect={connect}
                  />
                )
              )}
              {page === 'accounts' && (
                <Button type="link" disabled={locked} onClick={() => setManaging(false)}>
                  {copy('返回飞书设置')}
                </Button>
              )}
            </>
          )}
        </PluginConnectionSection>
      )}
      {error && !modalOpen && (
        <StatusNotice as="p" tone="error" role="alert">
          {error}
        </StatusNotice>
      )}
      {tabbed && !settings ? null : tabbed ? (
        <section ref={taskPanel} aria-label={copy('飞书功能设置')} className="feishu-task-settings">
          {!setup && (
            <Button
              type="link"
              disabled={locked}
              onClick={() => {
                setSettings(false);
                setManaging(false);
              }}
            >
              {copy('收起功能设置')}
            </Button>
          )}
          <InlineTabs
            className="feishu-task-tabs"
            activeKey={managing || 'work'}
            onChange={(key) => {
              setError('');
              setManaging(key === 'sync' || key === 'mcp' || key === 'all' ? key : false);
            }}
            destroyOnHidden
            items={[
              ...(localWork
                ? [{ key: 'work', label: copy('预读与预审'), children: workPanel }]
                : []),
              {
                key: 'all',
                label: copy('文档与资料'),
                children: managing === 'all' && permissionPanel
              },
              {
                key: 'sync',
                label: copy('日历与待办'),
                children: managing === 'sync' && permissionPanel
              },
              ...(mcpGroups.length
                ? [{ key: 'mcp', label: copy('工具权限'), children: mcpOnly && permissionPanel }]
                : [])
            ].map((item) => ({ ...item, disabled: locked }))}
          />
        </section>
      ) : (
        page !== 'accounts' &&
        (managing
          ? permissionPanel
          : workPanel && (
              <PluginConnectionSection title={copy('KeeBot 飞书工作')}>
                {workPanel}
              </PluginConnectionSection>
            ))
      )}
      {renew && (
        <FeishuConnectionDialog
          open
          returnAfterAuthorization
          renewAccount={renew}
          assertActive={() => {
            if (!live.current) throw Error(copy('当前身份已变化，请重新打开插件。'));
          }}
          onConnected={(id) => {
            if (id === renew.id) returnToDesktopAfterAuthorization();
            return afterConsent(renew.id, id === renew.id ? renew.enableModule : undefined);
          }}
          onClose={() => setRenew(undefined)}
          onSelectCalendar={async () => {}}
        />
      )}
    </>
  );
}
