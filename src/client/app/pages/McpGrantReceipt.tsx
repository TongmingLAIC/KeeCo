import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { McpClientInstall } from './McpClientInstall';
import { useState } from 'react';
import {
  Check,
  CircleCheck,
  Eye,
  EyeOff,
  KeyRound,
  Link2,
  Monitor,
  ShieldCheck,
  Terminal
} from 'lucide-react';
import { Button, CopyButton, Disclosure, IconButton } from '@keeco/components/basic';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

export function McpConnectionField({
  label,
  value,
  copyLabel,
  secret = false,
  onCopyError
}: {
  label: string;
  value: string;
  copyLabel: string;
  secret?: boolean;
  onCopyError(): void;
}) {
  const [revealed, setRevealed] = useState(false);
  const Icon = secret ? KeyRound : Link2;
  return (
    <div className="mcp-connection-field">
      <div className="mcp-field-heading">
        <strong>
          <Icon size={15} aria-hidden />
          {label}
        </strong>
        <div>
          {secret && (
            <IconButton
              label={copy('查看{{v0}}', { v0: copy('连接令牌') })}
              aria-pressed={revealed}
              icon={revealed ? <EyeOff size={15} /> : <Eye size={15} />}
              onClick={() => setRevealed(!revealed)}
            />
          )}
          <CopyButton size="small" value={value} onCopyError={onCopyError}>
            {copyLabel}
          </CopyButton>
        </div>
      </div>
      <code>{secret && !revealed ? '••••••••' : value}</code>
    </div>
  );
}

export function McpGrantReceipt({
  grant,
  serviceName,
  drawer,
  onIssuing,
  onDismiss,
  onComplete
}: {
  serviceName: string;
  grant: {
    id: string;
    client: string;
    url: string;
    token: string;
    permissions: string[];
    installed?: boolean;
    installError?: string;
  };
  onIssuing?: ((busy: boolean) => void) | undefined;
  drawer: boolean;
  onDismiss(): void;
  onComplete?: (() => void) | undefined;
}) {
  const [copyFailed, setCopyFailed] = useState(false);
  const [commandsOpen, setCommandsOpen] = useState(false);
  const variable = 'KEECO_MCP_' + grant.id.replaceAll('-', '_');
  const commands = [
    'export ' + variable + '=' + grant.token,
    'codex mcp add keeco-' +
      grant.id +
      ' --url ' +
      grant.url +
      ' --bearer-token-env-var ' +
      variable
  ].join('\n');
  const failed = () => setCopyFailed(true);
  return (
    <section
      className={
        'mcp-sharing mcp-grant-receipt ' +
        (drawer ? 'mcp-drawer-sharing' : 'plugin-setting-section')
      }
    >
      <div className="mcp-sharing-content mcp-receipt-content">
        <header className="mcp-grant-success" role="status">
          <span className="mcp-success-mark">
            <CircleCheck size={22} aria-hidden />
          </span>
          <div>
            <h2>{copy('{{name}} 已获授权', { name: grant.client })}</h2>
            {!grant.installed && <p>{copy('令牌仅显示一次，请在关闭前复制并保存。')}</p>}
          </div>
        </header>
        <McpClientInstall
          serviceName={serviceName}
          id={grant.id}
          name={grant.client}
          installed={!!grant.installed}
          error={grant.installError}
          onIssuing={onIssuing}
        />
        <div className="mcp-grant-fields">
          <McpConnectionField
            label={copy('服务地址')}
            value={grant.url}
            copyLabel={copy('复制地址')}
            onCopyError={failed}
          />
          <McpConnectionField
            secret
            label={copy('连接令牌')}
            value={grant.token}
            copyLabel={copy('复制令牌')}
            onCopyError={failed}
          />
        </div>
        {copyFailed && (
          <StatusNotice as="p" tone="error" role="alert">
            {copy('复制失败，请手动复制')}
          </StatusNotice>
        )}
        <section className="mcp-grant-scope">
          <h3>
            <ShieldCheck size={16} aria-hidden />
            {copy('授权范围')}
          </h3>
          <ul>
            {grant.permissions.map((permission, index) => (
              <li key={index}>
                <Check size={14} aria-hidden />
                {permission}
              </li>
            ))}
          </ul>
        </section>
        {grant.client === 'Codex' && (
          <Disclosure
            className="mcp-setup-command"
            onToggle={(event) => setCommandsOpen(event.currentTarget.open)}
          >
            <Disclosure.Summary>
              <Terminal size={16} aria-hidden />
              {copy('Codex 配置命令')}
            </Disclosure.Summary>
            {commandsOpen && (
              <div className="mcp-command-content">
                <CopyButton size="small" value={commands} onCopyError={failed}>
                  {copy('复制')}
                </CopyButton>
                <pre>
                  <code>{commands}</code>
                </pre>
              </div>
            )}
          </Disclosure>
        )}
        <small className="mcp-local-note">
          <Monitor size={14} aria-hidden />
          {copy('仅限本机连接')}
        </small>
      </div>
      <footer className="mcp-grant-footer mcp-receipt-footer">
        <Button autoFocus onClick={onDismiss}>
          {copy(drawer ? '查看已授权客户端' : '隐藏令牌')}
        </Button>
        {drawer && (
          <Button type="primary" onClick={onComplete}>
            {copy('完成')}
          </Button>
        )}
      </footer>
    </section>
  );
}
