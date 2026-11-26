import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useState, type ReactNode } from 'react';
import type { ManagedConnection } from '@keeco/contracts';
import { Badge, NameAvatar, Switch } from '@keeco/components/basic';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { Check, ShieldCheck } from 'lucide-react';

const badgeStatus = {
  active: 'success',
  pending: 'processing',
  degraded: 'warning',
  expired: 'warning',
  revoked: 'default'
} as const;

export function serviceAccountName(label: string, _connector: string) {
  const value = label.trim();
  return /[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(value) ? value : interfaceCopy('我的账号');
}

export function ServiceAccountRow({
  connection,
  displayName,
  statusLabel,
  ownership,
  method,
  operations,
  onChangeOperation,
  children
}: {
  connection: ManagedConnection;
  displayName?: string;
  statusLabel: string;
  ownership: string;
  method: string;
  operations: { id: string; title: string }[];
  onChangeOperation?: ((id: string, allowed: boolean) => Promise<void>) | undefined;
  children?: ReactNode;
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const name = displayName ?? serviceAccountName(connection.accountLabel, connection.connectorId);
  return (
    <li className="service-account">
      <div className="service-account-identity">
        <NameAvatar fullText={name} size={40} aria-hidden />
        <div className="service-account-name">
          <div className="service-account-title">
            <strong>{name}</strong>
            <Badge status={badgeStatus[connection.status]} text={statusLabel} />
          </div>
          <span>
            {ownership}
            <i aria-hidden>·</i>
            <span aria-label={interfaceCopy('使用的认证方式')}>{method}</span>
          </span>
        </div>
        {children && <div className="service-account-actions">{children}</div>}
      </div>
      <div className="service-account-access">
        <span>
          <ShieldCheck size={16} aria-hidden />
          {interfaceCopy(onChangeOperation ? '管理权限' : '已授权操作')}
        </span>
        {operations.length ? (
          <ul aria-label={interfaceCopy(onChangeOperation ? '管理权限' : '已授权操作')}>
            {operations.map((op) => (
              <li key={op.id}>
                {onChangeOperation ? (
                  <Switch
                    aria-label={op.title}
                    checked={connection.grantedOperations.includes(op.id)}
                    disabled={saving}
                    onChange={async (allowed) => {
                      setSaving(true);
                      setError('');
                      try {
                        await onChangeOperation(op.id, allowed);
                      } catch (failure) {
                        setError(
                          failure instanceof Error
                            ? failure.message
                            : interfaceCopy('权限保存失败，请重试。')
                        );
                      } finally {
                        setSaving(false);
                      }
                    }}
                  />
                ) : (
                  <Check size={14} aria-hidden />
                )}
                {op.title}
              </li>
            ))}
          </ul>
        ) : (
          <span>{interfaceCopy('未授权')}</span>
        )}
        {error && (
          <StatusNotice as="p" tone="error" role="alert">
            {error}
          </StatusNotice>
        )}
      </div>
    </li>
  );
}
