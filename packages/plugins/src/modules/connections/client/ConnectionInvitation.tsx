import { useState } from 'react';
import { Building2, Maximize2, Minimize2, MonitorSmartphone, UserRound } from 'lucide-react';
import { IconButton } from '@keeco/components/basic';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { ConnectionQRCode } from './ConnectionQRCode';
import './ConnectionInvitation.css';

type ConnectionKind = 'device' | 'account' | 'enterprise';

export function ConnectionIdentity({
  kind,
  label,
  name
}: {
  kind: ConnectionKind;
  label: string;
  name: string;
}) {
  const Icon = { device: MonitorSmartphone, account: UserRound, enterprise: Building2 }[kind];
  return (
    <div className="connection-flow-identity">
      <span className="connection-flow-symbol" aria-hidden>
        <Icon size={21} />
      </span>
      <dl>
        <dt>{label}</dt>
        <dd>{name}</dd>
      </dl>
    </div>
  );
}

export function ConnectionInvitation({
  value,
  name,
  kind,
  expiresAt,
  instruction
}: {
  value: string;
  name: string;
  kind: ConnectionKind;
  expiresAt: string;
  instruction: string;
}) {
  const locale = useInterfaceLanguage();
  const [large, setLarge] = useState(false);
  return (
    <div className="connection-invitation">
      <ConnectionIdentity
        kind={kind}
        name={name}
        label={copy(kind === 'device' ? '邀请方设备' : kind === 'account' ? '账号' : '站点')}
      />
      <div className="connection-invitation-code">
        <div className="connection-scan-qr">
          <ConnectionQRCode value={value} size={large ? 384 : 208} />
        </div>
        <div className="connection-invitation-meta">
          <dl>
            <dt>{copy('有效至')}</dt>
            <dd>
              <time dateTime={expiresAt}>
                {new Date(expiresAt).toLocaleString(locale, {
                  month: 'short',
                  day: 'numeric',
                  hour: '2-digit',
                  minute: '2-digit',
                  hourCycle: 'h23'
                })}
              </time>
            </dd>
          </dl>
          <IconButton
            variant="outlined"
            label={copy(large ? '缩小二维码' : '放大二维码')}
            icon={large ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
            aria-pressed={large}
            onClick={() => setLarge(!large)}
          />
        </div>
      </div>
      <p className="connection-invitation-instruction">{instruction}</p>
    </div>
  );
}
