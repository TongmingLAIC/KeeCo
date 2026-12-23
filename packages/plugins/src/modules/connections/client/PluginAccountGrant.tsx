import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button, Checkbox, Disclosure } from '@keeco/components/basic';
import { DisconnectAccountButton } from '@keeco/components/basic/ConnectionDialogTitle';
import type { ConnectionIndexView } from '@keeco/contracts';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { GenericConnectionDialog } from './GenericConnectionDialog';
import {
  listConnectionProviders,
  disconnectConnection,
  updateConnectionOperations
} from './connectionAttempt';
import {
  isBrowserAuthMethod,
  reauthorizationMethod,
  connectionScopes,
  connectionScopeTitles,
  connectionOperationChoices
} from './connectionRows';

export function PluginAccountGrant({
  row,
  readOnly,
  includeAuthorizationScopes = false,
  refresh,
  repositoryAction
}: {
  row: ConnectionIndexView;
  readOnly: boolean;
  includeAuthorizationScopes?: boolean;
  refresh: () => Promise<void>;
  repositoryAction?: React.ReactNode;
}) {
  const [open, setOpen] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const catalog = useQuery({
    queryKey: ['plugin-grant-provider', row.providerId],
    queryFn: async () =>
      (await listConnectionProviders()).providers.find((p) => p.providerId === row.providerId) ??
      null,
    retry: false
  });
  const entry = catalog.data;
  const method = reauthorizationMethod(row.authMethod, entry?.manifest.authMethods);
  const ops = entry ? connectionOperationChoices(entry) : [];
  const labels = {
    active: '已连接',
    reauth_required: '需要重新授权',
    revoke_pending: '正在断开',
    revoked: '已断开'
  };
  const activeOps = row.enabledOperations.length ? row.enabledOperations : ops.map((op) => op.id);
  return (
    <li className="service-account">
      <div className="plugin-service-account-heading">
        <strong>{row.displayLabel || row.providerId}</strong>
        <span>{copy(labels[row.status])}</span>
      </div>
      {repositoryAction}
      {row.grantedScopes.length > 0 && (
        <p>
          {copy('已授权范围')} ·{' '}
          {row.grantedScopes
            .map((s) => (entry ? (connectionScopeTitles(entry)[s] ?? s) : s))
            .join('、')}
        </p>
      )}
      {!readOnly && row.status !== 'revoked' && row.status !== 'revoke_pending' && (
        <>
          <div className="service-account-actions">
            <Button variant="outlined" disabled={!entry || !method} onClick={() => setOpen(true)}>
              {copy(method === 'secret-input' ? '更新服务凭据' : '重新授权')}
            </Button>
            <DisconnectAccountButton
              name={row.displayLabel || entry?.title || row.providerId}
              onConfirm={async () => {
                await disconnectConnection(row.connectionId);
                await refresh();
              }}
            />
          </div>
          {ops.length > 0 && (
            <Disclosure>
              <Disclosure.Summary>{copy('已授权操作')}</Disclosure.Summary>
              {ops.map((op) => (
                <Checkbox
                  key={op.id}
                  checked={activeOps.includes(op.id)}
                  disabled={busy || row.status !== 'active'}
                  onChange={async (e) => {
                    const next = e.target.checked
                      ? [...new Set([...activeOps, op.id])]
                      : activeOps.filter((id) => id !== op.id);
                    if (!next.length) {
                      setError(copy('至少保留一个已打开的操作。'));
                      return;
                    }
                    setBusy(true);
                    setError('');
                    try {
                      await updateConnectionOperations(row.connectionId, next);
                      await refresh();
                    } catch {
                      setError(copy('权限保存失败，请重试。'));
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  {op.label}
                </Checkbox>
              ))}
            </Disclosure>
          )}
          {error && (
            <StatusNotice as="p" tone="error" role="alert">
              {error}
            </StatusNotice>
          )}
          {catalog.isError && (
            <Button variant="outlined" onClick={() => void catalog.refetch()}>
              {copy('重试')}
            </Button>
          )}
        </>
      )}
      {open && entry && method && (
        <GenericConnectionDialog
          open
          allowAppSetup={false}
          autoOpenAuthorization={isBrowserAuthMethod(method)}
          providerId={row.providerId}
          providerTitle={entry.title}
          appId={row.appId}
          authMethod={method}
          connectionId={row.connectionId}
          requestedScopes={connectionScopes(
            entry,
            row.enabledOperations,
            row.grantedScopes,
            includeAuthorizationScopes && isBrowserAuthMethod(method)
              ? entry.manifest.authorizationScopesByMethod?.[method]
              : []
          )}
          scopeTitles={connectionScopeTitles(entry)}
          returnToKind="plugin-detail"
          onClose={() => setOpen(false)}
          onConnected={() => {
            setOpen(false);
            void refresh();
          }}
        />
      )}
    </li>
  );
}
