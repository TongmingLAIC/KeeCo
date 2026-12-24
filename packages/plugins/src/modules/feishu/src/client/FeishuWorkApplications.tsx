import { Building2, ClipboardCheck } from 'lucide-react';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { AuthMethodId, ConnectionIndexView, FeishuConsentBinding } from '@keeco/contracts';
import { PluginConnectionRow } from '@keeco/components/advanced/market/PluginConnectionRow';
import { Button, Modal, StatusNotice } from '@keeco/components/basic';
import { connectionAuthorization } from '@keeco/shared/pluginUI/connectionAuthorization';
import { UnavailableSurface } from '@keeco/shared/pluginUI/optionalSurface';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { ExternalAuthorization } from './ExternalAuthorization';

const purchaseScopes = [
  'tenant:tenant:readonly',
  'approval:approval:readonly',
  'sheets:spreadsheet:readonly'
];
const applicationAuth = ['client-credentials'] as const;
type Mode = 'personal' | 'purchase';
type Props = {
  tenantId: string;
  owner: string;
  user: FeishuConsentBinding | undefined;
  disabled: boolean;
  onConnected: (personalId?: string) => void;
};
type Attempt = {
  authMethod: 'device-code' | 'oauth-pkce' | 'client-credentials';
  requestedScopes: string[];
  appId: string;
  connectionId?: string;
};

function SelectApplication({
  owner,
  tenantId,
  user,
  mode,
  onClose,
  onConnected
}: Props & { mode: Mode; onClose: () => void }) {
  if (!connectionAuthorization) return <UnavailableSurface />;
  const {
    ProviderAppSelectionDialog,
    browserAuthMethods,
    isBrowserAuthMethod,
    listProviderApps,
    listConnectionProviders,
    listConnections,
    isIndexedConnection
  } = connectionAuthorization;
  const purchase = mode === 'purchase';
  const [attempt, setAttempt] = useState<Attempt>();
  const [error, setError] = useState('');
  const request = purchase ? purchaseScopes : ['offline_access'];
  const directory = useQuery({
    queryKey: ['feishu-work-applications', owner, mode, user?.connectionId],
    queryFn: async () => {
      const [catalog, apps, connections] = await Promise.all([
        listConnectionProviders(),
        listProviderApps(),
        listConnections()
      ]);
      const provider = catalog.providers.find((p) => p.providerId === 'feishu');
      if (!provider) throw Error('feishu_unavailable');
      return {
        provider: {
          ...provider,
          personalAppClientTypes:
            provider.personalAppClientTypes?.filter((type) => type === 'confidential') ?? []
        },
        apps: apps.apps.filter(
          (app) =>
            app.providerId === 'feishu' &&
            app.tenantId === tenantId &&
            app.appType === 'personal' &&
            app.clientType === 'confidential' &&
            (!purchase || app.appId === user?.appId)
        ),
        connections: connections.connections
          .filter(isIndexedConnection)
          .filter((row) => row.providerId === 'feishu' && row.status !== 'revoked')
      };
    },
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false
  });
  const data = directory.data;
  function connect(appId: string, authMethod: AuthMethodId, scopes: string[]) {
    if (
      !data ||
      !request.every((scope) => scopes.includes(scope)) ||
      scopes.some((scope) => !request.includes(scope)) ||
      (purchase
        ? authMethod !== 'client-credentials' || appId !== user?.appId
        : !isBrowserAuthMethod(authMethod))
    ) {
      setError(copy('应用或授权范围已变更，请重新选择。'));
      return;
    }
    const existing = data.connections.filter(
      (row) =>
        row.appId === appId &&
        (purchase ? row.authMethod === 'client-credentials' : isBrowserAuthMethod(row.authMethod))
    );
    const target =
      existing.find((row) => row.connectionId === user?.connectionId) ??
      (existing.length === 1 ? existing[0] : undefined);
    if (existing.length && !target) {
      setError(copy('该应用有多个连接，请在管理连接中先选择账号。'));
      return;
    }
    if (purchase && target?.grantedScopes.some((scope) => !request.includes(scope))) {
      setError(copy('现有应用身份还用于其他业务。请先在 KeeBot 预览已有权限，避免覆盖原连接。'));
      return;
    }
    if (authMethod === 'client-credentials' || isBrowserAuthMethod(authMethod))
      setAttempt({
        appId,
        authMethod,
        requestedScopes: request,
        ...(target ? { connectionId: target.connectionId } : {})
      });
  }
  function connected(row: ConnectionIndexView) {
    if (
      !attempt ||
      row.providerId !== 'feishu' ||
      row.appId !== attempt.appId ||
      row.authMethod !== attempt.authMethod ||
      (attempt.connectionId && attempt.connectionId !== row.connectionId)
    ) {
      setAttempt(undefined);
      setError(copy('无法核对授权结果，请刷新后检查连接。'));
      return;
    }
    if (purchase && !purchaseScopes.every((s) => row.grantedScopes.includes(s))) {
      setAttempt(undefined);
      setError(copy('应用身份未取得全部只读权限，请确认飞书中已发布所需权限。'));
      return;
    }
    onConnected(purchase ? undefined : row.connectionId);
    onClose();
  }
  if (attempt)
    return <ExternalAuthorization {...attempt} onClose={onClose} onAuthorized={connected} />;
  return (
    <Modal
      open
      title={copy(purchase ? '授权采购预审的应用身份' : '选择飞书自建应用')}
      overlaySize="compact"
      footer={null}
      onCancel={onClose}
    >
      {directory.isError ? (
        <StatusNotice
          tone="error"
          actions={<Button onClick={() => void directory.refetch()}>{copy('重试')}</Button>}
        >
          {copy('无法读取本机应用目录。')}
        </StatusNotice>
      ) : !data ? (
        <p role="status">{copy('正在读取本机应用')}</p>
      ) : error ? (
        <StatusNotice tone="warning">{error}</StatusNotice>
      ) : purchase && !data.apps.length ? (
        <StatusNotice tone="warning">
          {copy('请先使用本人登记的自建应用连接个人账号，再授权同一应用读取采购资料。')}
        </StatusNotice>
      ) : (
        <>
          <p className="feishu-permission-context">
            {copy(
              purchase
                ? '仅为当前个人账号的同一应用申请读取组织信息、审批和表格。请确认组织允许此项使用。'
                : '首次连接只申请保持登录。选用已连接的应用会为原账号重新认证，保留原授权。已有应用请直接选择，重复登记会更新其配置。'
            )}
          </p>
          <ProviderAppSelectionDialog
            open
            contentOnly
            provider={data.provider}
            apps={data.apps}
            appsLoading={false}
            requestedScopes={request}
            allowedAuthMethods={purchase ? applicationAuth : browserAuthMethods}
            allowRegistration={!purchase}
            onClose={onClose}
            onConnect={connect}
          />
        </>
      )}
    </Modal>
  );
}

export function FeishuWorkApplications(props: Props) {
  const [mode, setMode] = useState<Mode>();
  const [linked, setLinked] = useState(false);
  if (!connectionAuthorization) return null;
  return (
    <>
      <PluginConnectionRow
        icon={Building2}
        name={copy('连接自建应用')}
        description={copy('仅在组织要求使用指定应用时，选择已发布的应用连接个人账号。')}
      >
        <Button disabled={props.disabled} onClick={() => setMode('personal')}>
          {copy('使用自建应用连接')}
        </Button>
      </PluginConnectionRow>
      <PluginConnectionRow
        icon={ClipboardCheck}
        name={copy('采购预算核对')}
        description={copy(
          props.user
            ? '使用同一应用读取采购审批和预算表。个人审批预读无需此授权。'
            : '请先使用自建应用连接个人账号，再授权读取采购审批和预算表。'
        )}
      >
        {props.user && (
          <Button disabled={props.disabled} onClick={() => setMode('purchase')}>
            {copy('授权采购预审')}
          </Button>
        )}
      </PluginConnectionRow>
      {mode && (
        <SelectApplication
          {...props}
          mode={mode}
          onClose={() => setMode(undefined)}
          onConnected={(id) => {
            setLinked(!id);
            props.onConnected(id);
          }}
        />
      )}
      {linked && (
        <StatusNotice tone="success">
          {copy('已连接采购预审的应用身份，请在 KeeBot 选择审批和预算表。')}
        </StatusNotice>
      )}
    </>
  );
}
