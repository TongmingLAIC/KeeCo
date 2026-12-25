import {
  SessionActionCard,
  type SessionActionField
} from '@keeco/components/advanced/SessionActionCard';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useEffect, useRef, useState } from 'react';
import { Button, PrimaryActionButton, Radio } from '@keeco/components/basic';
import { AUTH_METHOD_IDS } from '@keeco/contracts';
import { reserveAuthorizationWindow } from '@keeco/shared/authorizationWindow';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { connectionRemainingMs } from '@keeco/shared/pluginUI/connectionDeadline';
import {
  sessionAuthorizations,
  type ServiceAuthorization,
  type SessionConnectionRequiredCardProps
} from '@keeco/shared/pluginUI/connections';
export type { SessionConnectionRequiredCardProps } from '@keeco/shared/pluginUI/connections';
import { GenericConnectionDialog } from './GenericConnectionDialog';
import { ServiceAuthorizationDialog } from './ServiceAuthorizationDialog';
import './SessionConnectionRequiredCard.css';

/** A durable request belongs to its original run/call. Selection never grants tool execution. */
export function SessionConnectionRequiredCard({
  request,
  pluginStep,
  selectedConnectionId,
  selectedConnected,
  onSelect,
  onRespond,
  busy = false,
  error
}: SessionConnectionRequiredCardProps) {
  useInterfaceLanguage();
  const [dialog, setDialog] = useState<{
    connectionId?: string;
    service?: ServiceAuthorization;
    authorizationWindow?: ReturnType<typeof reserveAuthorizationWindow>;
  } | null>(null);
  const requirement = request.requirement;
  const fixed = request.status === 'selected';
  const pinned = request.pinnedConnectionId;
  const candidates = requirement.candidates.filter((candidate) => candidate.kind === 'local');
  const choice = fixed ? request.selection?.connectionId : (pinned ?? selectedConnectionId);
  const candidate = candidates.find((entry) => entry.connectionId === choice);
  const selected = fixed || pinned || candidate || selectedConnected ? choice : undefined;
  const reason = candidate?.authorization?.reason ?? requirement.reason;
  const scopesFor = (connectionId?: string) => [
    ...new Set([
      ...(requirement.authorizationScopes ?? []),
      ...(candidates.find((entry) => entry.connectionId === connectionId)?.authorization
        ?.requestedScopes ?? requirement.requestedScopes)
    ])
  ];
  const authorizationScopes = scopesFor(selected);
  const hasExpired = () => connectionRemainingMs(request) === 0;
  const expired = hasExpired();
  const actionable = !expired && (request.status === 'pending' || (fixed && !request.ready));
  const setup = actionable ? pluginStep : undefined;
  const preparing = useRef<ReturnType<typeof reserveAuthorizationWindow> | null>(null);
  const needsPermission =
    reason === 'scope' &&
    (candidate ? candidate.serviceAuthorization : candidates.some((c) => c.serviceAuthorization));
  const reauthorize =
    !needsPermission && (fixed || ((candidate || pinned) && ['scope', 'reauth'].includes(reason)));
  useEffect(() => {
    setDialog(null);
    return () => {
      preparing.current?.cancel();
      preparing.current = null;
    };
  }, [
    request.id,
    request.status,
    request.revision,
    request.requestDigest,
    request.selection?.connectionId,
    pinned
  ]);
  const requiresSetup = !!setup;
  useEffect(() => {
    if (requiresSetup) setDialog(null);
  }, [requiresSetup]);
  useEffect(() => () => dialog?.authorizationWindow?.cancel(), [dialog]);
  async function connect(connectionId?: string) {
    if (hasExpired() || preparing.current || (pinned && pinned !== connectionId)) return;
    const service =
      !scopesFor(connectionId).length &&
      (connectionId
        ? candidates.some((c) => c.connectionId === connectionId && c.serviceAuthorization)
        : requirement.providerId === requirement.connectorId) &&
      sessionAuthorizations.get(requirement.providerId);
    const next = {
      ...(connectionId && { connectionId }),
      ...(service && { service }),
      ...(service &&
        service.autoOpenAuthorization && { authorizationWindow: reserveAuthorizationWindow() })
    };
    if (setup) {
      const popup = next.authorizationWindow;
      if (popup) preparing.current = popup;
      const ready = await setup.action?.apply();
      if (popup && preparing.current !== popup) return;
      preparing.current = null;
      if (!ready || hasExpired()) {
        popup?.cancel();
        return;
      }
    }
    setDialog(next);
  }
  const submit = (connectionId: string) =>
    onRespond({ kind: 'selected', selection: { kind: 'local', connectionId } });
  function connected(providerId: string, connectionId: string) {
    setDialog(null);
    if (
      !actionable ||
      fixed ||
      hasExpired() ||
      providerId !== requirement.providerId ||
      (pinned && pinned !== connectionId) ||
      (dialog?.connectionId && dialog.connectionId !== connectionId)
    )
      return;
    onSelect(connectionId, true);
    void submit(connectionId);
  }
  const fields: SessionActionField[] = [];
  if (authorizationScopes.length > 0)
    fields.push({
      label: interfaceCopy('授权范围'),
      value: (
        <ul className="session-connection-required-scopes">
          {authorizationScopes.map((scope) => (
            <li key={scope}>{requirement.scopeTitles?.[scope] ?? scope}</li>
          ))}
        </ul>
      )
    });
  if (actionable && !setup && pinned && candidate)
    fields.push({ label: interfaceCopy('账号'), value: candidate.label });
  if (actionable && !setup && !pinned && !fixed && (candidates.length > 0 || selected))
    fields.push({
      label: interfaceCopy('选择连接'),
      value: (
        <Radio.Group
          aria-label={interfaceCopy('选择连接')}
          value={selected}
          disabled={busy}
          onChange={(event) => onSelect(String(event.target.value))}
        >
          {candidates.map((candidate) => (
            <Radio key={candidate.connectionId} value={candidate.connectionId}>
              {candidate.label}
            </Radio>
          ))}
          {selected && !candidates.some((candidate) => candidate.connectionId === selected) && (
            <Radio value={selected}>{interfaceCopy('刚刚连接的账号')}</Radio>
          )}
        </Radio.Group>
      )
    });
  const pending = actionable && !fixed;
  const connectAfterSetup = pending && !selected && !candidates.length;
  const instructions =
    pending &&
    !(pinned && reason === 'choose') &&
    interfaceCopy(
      needsPermission
        ? '请在 {{provider}} 插件的「管理权限」中启用「{{operation}}」，然后选择账号继续。'
        : reason === 'choose'
          ? '请选择用于此次操作的账号。'
          : reason === 'scope'
            ? '当前连接缺少此次操作所需的权限，需要补充授权后才能继续。'
            : reason === 'reauth'
              ? '当前连接已失效，需要重新授权后才能继续。'
              : '此操作需要连接 {{provider}}，目前尚无可用连接。',
      { provider: requirement.providerTitle, operation: requirement.operationTitle }
    );
  const status = expired
    ? '已过期'
    : fixed
      ? request.ready
        ? '已选择'
        : '需处理'
      : actionable
        ? '需处理'
        : '已取消';
  return (
    <SessionActionCard
      provider={requirement.providerTitle}
      title={requirement.operationTitle}
      fields={fields}
      status={interfaceCopy(status)}
      tone={expired || actionable ? 'warning' : fixed ? 'success' : 'neutral'}
      note={
        setup ? (
          <>
            {setup.note}
            {setup.action &&
              connectAfterSetup &&
              interfaceCopy(' 启用后将请求连接 {{provider}} 账号。', {
                provider: requirement.providerTitle
              })}
          </>
        ) : (
          instructions
        )
      }
      actions={
        actionable && (
          <>
            {!fixed && (
              <Button
                className="keeco-decision-cancel"
                disabled={busy || setup?.busy}
                onClick={() => void onRespond({ kind: 'dismissed' })}
              >
                {interfaceCopy('取消本次调用')}
              </Button>
            )}
            {setup?.alternative}
            {setup?.action && (
              <PrimaryActionButton
                loading={setup.busy}
                disabled={busy || setup.busy}
                onClick={() => {
                  if (connectAfterSetup) void connect();
                  else void setup.action?.apply();
                }}
              >
                {setup.action.label}
              </PrimaryActionButton>
            )}
            {!setup && !fixed && !pinned && candidates.length > 0 && (
              <Button variant="outlined" disabled={busy} onClick={() => void connect()}>
                {interfaceCopy('连接其他账号')}
              </Button>
            )}
            {!setup && (
              <PrimaryActionButton
                loading={busy}
                disabled={busy || (!selected && candidates.length > 0) || (fixed && !selected)}
                onClick={() => {
                  if (hasExpired()) return;
                  if (selected && !reauthorize) void submit(selected);
                  else void connect(selected);
                }}
              >
                {interfaceCopy(
                  reauthorize && selected
                    ? reason === 'scope'
                      ? '补充授权'
                      : '重新授权'
                    : selected || candidates.length > 0
                      ? '使用此连接'
                      : '连接并继续'
                )}
              </PrimaryActionButton>
            )}
          </>
        )
      }
    >
      {!setup && fixed && !expired && (
        <StatusNotice as="p" tone={request.ready ? 'info' : 'warning'} role="status">
          {interfaceCopy(request.ready ? '已选择，等待继续' : '所选连接需要重新授权')}
        </StatusNotice>
      )}
      {!actionable && (!fixed || expired) && (
        <StatusNotice as="p" tone={expired ? 'warning' : 'info'} role="status">
          {interfaceCopy(expired ? '连接请求已过期' : '本次调用已取消')}
        </StatusNotice>
      )}
      {error && (
        <StatusNotice
          as="p"
          tone="error"
          className="session-connection-required-error"
          role="alert"
        >
          {error}
        </StatusNotice>
      )}
      {dialog?.service && actionable && !setup && (
        <ServiceAuthorizationDialog
          service={dialog.service}
          connectionId={dialog.connectionId}
          authorizationWindow={dialog.authorizationWindow}
          onClose={() => setDialog(null)}
          onConnected={(connection) => connected(connection.connectorId, connection.connectionId)}
        />
      )}
      <GenericConnectionDialog
        open={dialog !== null && !dialog.service && actionable && !setup}
        allowAppSetup={false}
        allowedAuthMethods={AUTH_METHOD_IDS}
        onClose={() => setDialog(null)}
        providerId={requirement.providerId}
        providerTitle={requirement.providerTitle}
        requestedScopes={scopesFor(dialog?.connectionId)}
        scopeTitles={requirement.scopeTitles}
        connectionId={dialog?.connectionId}
        returnToKind="session"
        onConnected={(connection) => connected(connection.providerId, connection.connectionId)}
      />
    </SessionActionCard>
  );
}
