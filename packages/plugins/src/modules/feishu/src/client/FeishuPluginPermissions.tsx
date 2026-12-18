import { BrandLogoAvatar } from '@keeco/components/basic/BrandLogoAvatar';
import { resolveCommunicationLogo } from '@keeco/shared/brandLogos';
import { ServiceAccountReview } from '../../../connections/client/ServiceAccountReview';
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
import { FeishuConnectionSummary } from './FeishuConnectionSummary';
import { FeishuFeatures } from './FeishuFeatures';
import { FeishuMcpAccess } from './FeishuMcpAccess';
import { catalogEntries, catalogSummary, FeishuMcpCatalog } from './FeishuMcpCatalog';
import {
  FeishuConsentReview,
  FeishuDisableDocumentsReview,
  FeishuProgressReview,
  type ReviewKind
} from './FeishuConsentReview';
import { isMcpModule, messagePermissionChoices } from './account-permissions';
import { browserAuthMethods } from '@keeco/plugins/connections/client/connectionRows';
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
  operationScopes,
  type FeishuPermissionReport,
  type FeishuMcpCatalogItem
} from '@keeco/contracts';
import {
  Button,
  Drawer,
  Dropdown,
  IconButton,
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
import { GenericConnectionDialog } from '@keeco/plugins/connections/client/GenericConnectionDialog';
import {
  disconnectConnection,
  migrateLegacyConnection
} from '@keeco/plugins/connections/client/connectionAttempt';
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
type PermissionGroup = ReturnType<typeof feishuAccountPermissionGroups>[number] & {
  catalogTool?: FeishuMcpCatalogItem;
};

function catalogGroup(tool: FeishuMcpCatalogItem): PermissionGroup {
  return {
    id: tool.id,
    title: tool.title,
    catalogTool: tool,
    entries: [{ id: tool.name, title: tool.title, description: tool.service, scopes: tool.scopes }]
  };
}

function matchesCatalog(group: PermissionGroup, report: FeishuPermissionReport) {
  const chosen = group.catalogTool;
  if (!chosen) return true;
  const tool = report.mcpCatalog?.find((candidate) => candidate.id === chosen.id);
  return (
    tool?.name === chosen.name &&
    tool.title === chosen.title &&
    tool.service === chosen.service &&
    tool.risk === chosen.risk &&
    JSON.stringify(tool.scopes) === JSON.stringify(chosen.scopes)
  );
}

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

function moduleGrant(group: PermissionGroup, granted: readonly string[]) {
  const missing = new Set<string>();
  const grantedIds = new Set<string>();
  for (const entry of group.entries) {
    if (!entry.scopes.length) continue;
    const operation = { requiredScopes: [], requiredScopeAlternatives: entry.scopes };
    if (operationScopes(operation, granted).every((scope) => granted.includes(scope))) {
      grantedIds.add(entry.id);
      continue;
    }
    // A scope already requested by another action in this module can satisfy a compound grant.
    for (const scope of operationScopes(operation, [...granted, ...missing])) {
      if (!granted.includes(scope)) missing.add(scope);
    }
  }
  return { approved: grantedIds.size, grantedIds, missing: [...missing] };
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
  onConfirm(): Promise<void>;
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

type Consent = {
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
  return <PersonalAccounts key={owner} {...props} owner={owner} />;
}

function PersonalAccounts({
  pkg,
  installationId,
  owner,
  renderCapabilities,
  resourceControls
}: Props & { owner: string }) {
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
  const [selectedId, setSelectedId] = useState<string>();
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
    (accounts.length === 1 ? accounts[0] : undefined);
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
    await Promise.all(
      ['feishu-plugin-permissions', 'connections-view', 'agent-connector-accounts'].map((key) =>
        client.invalidateQueries({ queryKey: [key] })
      )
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
  async function requestAccess(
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
    if (selected) await authorize(selected.id, target, !!entry);
    else
      setConsent({
        title: group.title,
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
    void requestAccess(group, undefined, true);
  }
  const [reviewAccount, setReviewAccount] = useState<string>();
  const [managing, setManaging] = useState<'all' | 'mcp' | false>(false);
  const mcpGroups = groups.filter((group) => isMcpModule(group.id));
  const mcpOnly = managing === 'mcp' && mcpGroups.length > 0;
  const permissionTitle = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (mcpOnly && mcpReady) permissionTitle.current?.focus();
  }, [mcpOnly, mcpReady]);
  const catalog =
    mcpReady && account && report?.mcpCatalog?.length
      ? catalogEntries(report.mcpCatalog, account)
      : undefined;
  const summary = !managing && installationId && list.isSuccess;
  const singleAccount =
    summary &&
    renderCapabilities &&
    accounts.length === 1 &&
    !legacyCalendarAccount &&
    account?.status === 'active'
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
      ? () => void requestAccess(documentAccess)
      : undefined;
  const buttonText = accounts.length ? '连接另一个账号' : '去认证';
  function permissionContext() {
    if (!detailGroup || !detailsGrant) return null;
    if (!accounts.length && mcpDetails) return copy('请先连接个人飞书账号。');
    if (!selected && accounts.length > 1) return copy('选择飞书账号');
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
    if (!detailGroup || !detailsGrant || (mcpDetails && !mcpReady)) return null;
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
        onClick={() => void requestAccess(detailGroup, operation)}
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
  const permissionGroups = managing && (
    <ul className="feishu-account-permissions">
      {(mcpOnly ? mcpGroups : groups).map((group) => {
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
          <li key={group.id}>
            <ListItemButton
              variant="row"
              aria-label={copy('查看{{v0}}详情', { v0: group.title })}
              aria-haspopup="dialog"
              onClick={() => setDetailGroupId(group.id)}
            >
              <span className="feishu-permission-detail">
                <strong>{group.title}</strong>
                <span id={summaryId}>
                  {summary}
                  {locallyDisabled && ' · ' + copy('已在 KeeCo 停用')}
                  {!locallyDisabled &&
                    (!mcp || mcpReady) &&
                    approved > 0 &&
                    approved < total &&
                    ' · ' + copy('已授权 {{count}}/{{total}} 项', { count: approved, total })}
                </span>
                <ChevronRight size={18} aria-hidden />
              </span>
            </ListItemButton>
            <Switch
              aria-label={group.title}
              aria-describedby={summaryId}
              checked={checked}
              disabled={
                !canChange ||
                (mcp && !mcpReady) ||
                group.entries.some((entry) => !entry.scopes.length)
              }
              onChange={(enabled) => (enabled ? void requestAccess(group) : requestDisable(group))}
            />
          </li>
        );
      })}
    </ul>
  );
  const overview = useContext(PluginConnectionOverview);
  const features = !managing && renderCapabilities && (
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
  return (
    <>
      {!overview && features}
      {singleAccount && reviewAccount === singleAccount.id && !modalOpen && (
        <ServiceAccountReview
          key={singleAccount.id}
          logo={<BrandLogoAvatar logo={resolveCommunicationLogo('feishu')} size={32} />}
          service={copy('飞书')}
          domain="accounts.feishu.cn"
          name={singleAccount.label}
          status={copy(documentsGranted ? '已授权文档' : '已连接')}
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
            <Button
              variant="outlined"
              onClick={() => {
                setReviewAccount(undefined);
                setManaging('all');
              }}
            >
              {copy('管理权限')}
            </Button>
            {authorizeDocuments && (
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
            {documentsGranted && documentAccess && (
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
          onConfirm={() => confirmDisable()}
        />
      )}
      {singleAccount && reviewAccount === singleAccount.id && (
        <ServiceAccountReview
          key={singleAccount.id}
          logo={<BrandLogoAvatar logo={resolveCommunicationLogo('feishu')} size={32} />}
          service={copy('飞书')}
          domain="accounts.feishu.cn"
          name={singleAccount.label}
          status={copy(documentsGranted ? '已授权文档' : '已连接')}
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
            <Button
              variant="outlined"
              onClick={() => {
                setReviewAccount(undefined);
                setManaging('all');
              }}
            >
              {copy('管理权限')}
            </Button>
            {authorizeDocuments && (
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
            {documentsGranted && documentAccess && (
              <Button
                variant="outlined"
                onClick={() => {
                  setReviewAccount(undefined);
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
            setReviewAccount(singleAccount?.id);
          }}
          onConfirm={() => void confirmDisable()}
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
            setDetailGroupId(review.kind);
            setReview(undefined);
          }}
          onContinue={confirmReview}
        />
      )}
      {(!mcpOnly || !mcpReady || !!consent) && (
        <PluginConnectionSection
          title={copy(managing ? '账号认证' : '连接与授权')}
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
                  onManage={() =>
                    singleAccount ? setReviewAccount(singleAccount.id) : setManaging('all')
                  }
                  onDocuments={accounts.length === 1 ? authorizeDocuments : undefined}
                  onManageDocuments={
                    singleAccount && documentsGranted && documentAccess
                      ? () => requestDisable(documentAccess)
                      : undefined
                  }
                  busy={busy || !!renew || !!consent}
                >
                  {overview && features}
                </FeishuConnectionSummary>
              ) : (
                accounts.map((row) => {
                  const label =
                    accounts.filter((a) => a.label === row.label).length > 1
                      ? [row.label, row.tenantKey, row.id.slice(-8)].filter(Boolean).join(' · ')
                      : row.label;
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
                      review={!managing}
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
                        managing
                          ? undefined
                          : (message, onRetry, retrying) => (
                              <FeishuProgressReview
                                account={consent.name}
                                message={message}
                                onCancel={closeConsent}
                                onRetry={onRetry}
                                busy={retrying}
                              />
                            )
                      }
                      renderBrowserStep={(url, userCode, onCheck) =>
                        !managing ? (
                          <FeishuProgressReview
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
            </>
          )}
        </PluginConnectionSection>
      )}
      {error && !modalOpen && (
        <StatusNotice as="p" tone="error" role="alert">
          {error}
        </StatusNotice>
      )}
      {managing && groups.length > 0 && (
        <section
          className="feishu-permission-section"
          data-mcp={mcpOnly}
          aria-label={copy(mcpOnly ? 'MCP 权限' : '访问权限')}
        >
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
          {accounts.length > 1 && (
            <Select
              disabled={busy || !!consent || !!renew}
              aria-label={copy('选择飞书账号')}
              placeholder={copy('选择飞书账号')}
              value={selected?.id}
              options={accounts.map((row) => ({
                value: row.id,
                label:
                  accounts.filter((a) => a.label === row.label).length > 1
                    ? row.label + ' · ' + row.id.slice(-8)
                    : row.label
              }))}
              onChange={(id) => {
                setSelectedId(id);
                setError('');
              }}
            />
          )}
          {!mcpOnly && installationId && !busy && !consent && !renew && (
            <FeishuTodoSync installation={installationId} report={report} />
          )}
          {legacyCalendarAccount && (
            <p>
              {copy(
                '此账号使用旧版日历连接。要在会话中读写文档和浏览知识库，请选择账号列表底部的加号并完成飞书授权。'
              )}
            </p>
          )}
          {selected && scoped.isError && selected.id !== list.data?.selectedId && (
            <LoadFailure title={copy('无法读取授权状态')} onRetry={scoped.refetch} />
          )}
          {!mcpOnly &&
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
                  onClick={() => void requestAccess(readCalendar, undefined, true)}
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
          {mcpReady && report && (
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
                void requestAccess(group, group.entries[0]);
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
                        ? '此模块已停用。请先在权限列表中开启。'
                        : '飞书授权适用于使用同一权限的操作。访问具体资源时仍会核验你的权限。'
                  )}
                </p>
                {mcpDetails && canChange && !accounts.length && (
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
                {canChange &&
                  selected &&
                  (!mcpDetails || mcpReady) &&
                  !detailsDisabled &&
                  detailsGrant.approved > 0 && (
                    <Button variant="outlined" onClick={() => requestDisable(detailGroup)}>
                      {copy('仅在 KeeCo 停用')}
                    </Button>
                  )}
              </>
            )}
          </Drawer>
          <Modal
            title={copy(
              excludeFromAuto ? '从自动使用中排除「{{name}}」？' : '在 KeeCo 中停用{{name}}？',
              { name: disableTarget?.group.title ?? '' }
            )}
            open={modalOpen}
            overlaySize="compact"
            destroyOnHidden
            okText={copy(excludeFromAuto ? '排除自动使用' : '仅在 KeeCo 停用')}
            cancelText={copy('取消')}
            confirmLoading={busy}
            cancelButtonProps={{ disabled: busy }}
            closable={!busy}
            onOk={() => void confirmDisable()}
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
