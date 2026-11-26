import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useEffect, useState } from 'react';
import { Button, PrimaryActionButton, Radio } from '@keeco/components/basic';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import type { SessionConnectionRequiredCardProps } from '@keeco/shared/pluginUI/connections';
export type { SessionConnectionRequiredCardProps } from '@keeco/shared/pluginUI/connections';
import { GenericConnectionDialog } from './GenericConnectionDialog';
import './SessionConnectionRequiredCard.css';

/** A durable request belongs to its original run/call. Selection never grants tool execution. */
export function SessionConnectionRequiredCard({
  request,
  selectedConnectionId,
  selectedConnected,
  onSelect,
  onRespond,
  busy = false,
  error
}: SessionConnectionRequiredCardProps) {
  useInterfaceLanguage();
  const [dialog, setDialog] = useState<{ connectionId?: string } | null>(null);
  const requirement = request.requirement;
  const authorizationScopes = [
    ...new Set([...(requirement.authorizationScopes ?? []), ...requirement.requestedScopes])
  ];
  const fixed = request.status === 'selected';
  const selected = fixed ? request.selection?.connectionId : selectedConnectionId;
  const candidates = requirement.candidates.filter((candidate) => candidate.kind === 'local');
  const expired = request.status === 'expired' || Date.parse(request.expiresAt) <= Date.now();
  const actionable = !expired && (request.status === 'pending' || (fixed && !request.ready));
  const reauthorize =
    fixed || (!selectedConnected && ['scope', 'reauth'].includes(requirement.reason));
  useEffect(() => {
    setDialog(null);
  }, [request.id, request.status, request.selection?.connectionId]);
  const submit = (connectionId: string) =>
    onRespond({ kind: 'selected', selection: { kind: 'local', connectionId } });
  return (
    <div className="session-connection-required">
      <strong>
        {requirement.operationTitle} · {requirement.providerTitle}
      </strong>
      {actionable && !fixed && (
        <p>
          {interfaceCopy(
            requirement.reason === 'choose'
              ? '请选择用于此次操作的账号。'
              : requirement.reason === 'scope'
                ? '当前连接缺少此次操作所需的权限，需要补充授权后才能继续。'
                : requirement.reason === 'reauth'
                  ? '当前连接已失效，需要重新授权后才能继续。'
                  : '此操作需要连接 {{provider}}，目前尚无可用连接。',
            { provider: requirement.providerTitle }
          )}
        </p>
      )}
      {authorizationScopes.length > 0 && (
        <div className="session-connection-required-scopes">
          <span>{interfaceCopy('授权范围')}</span>
          <ul>
            {authorizationScopes.map((scope) => (
              <li key={scope}>{requirement.scopeTitles?.[scope] ?? scope}</li>
            ))}
          </ul>
        </div>
      )}
      {actionable && !fixed && (candidates.length > 0 || selected) && (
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
      )}
      {fixed && (
        <StatusNotice as="p" tone={request.ready ? 'info' : 'warning'} role="status">
          {interfaceCopy(request.ready ? '已选择，等待继续' : '所选连接需要重新授权')}
        </StatusNotice>
      )}
      {!actionable && !fixed && (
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
      {actionable && (
        <div className="session-connection-required-actions">
          <PrimaryActionButton
            loading={busy}
            disabled={busy || (!selected && candidates.length > 0) || (fixed && !selected)}
            onClick={() => {
              if (Date.parse(request.expiresAt) <= Date.now()) return;
              if (selected && !reauthorize) void submit(selected);
              else setDialog(selected ? { connectionId: selected } : {});
            }}
          >
            {interfaceCopy(
              reauthorize && selected
                ? requirement.reason === 'scope'
                  ? '补充授权'
                  : '重新授权'
                : selected || candidates.length > 0
                  ? '使用此连接'
                  : '连接并继续'
            )}
          </PrimaryActionButton>
          {!fixed && candidates.length > 0 && (
            <Button variant="outlined" disabled={busy} onClick={() => setDialog({})}>
              {interfaceCopy('连接其他账号')}
            </Button>
          )}
          {!fixed && (
            <Button
              type="text"
              disabled={busy}
              onClick={() => void onRespond({ kind: 'dismissed' })}
            >
              {interfaceCopy('取消本次调用')}
            </Button>
          )}
        </div>
      )}
      <GenericConnectionDialog
        open={dialog !== null && actionable}
        onClose={() => setDialog(null)}
        providerId={requirement.providerId}
        providerTitle={requirement.providerTitle}
        requestedScopes={authorizationScopes}
        scopeTitles={requirement.scopeTitles}
        connectionId={dialog?.connectionId}
        returnToKind="session"
        onConnected={(connection) => {
          setDialog(null);
          if (!actionable || fixed || connection.providerId !== requirement.providerId) return;
          onSelect(connection.connectionId, true);
          void submit(connection.connectionId);
        }}
      />
    </div>
  );
}
