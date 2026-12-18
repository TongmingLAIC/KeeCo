import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  createContext,
  forwardRef,
  useContext,
  type ComponentPropsWithoutRef,
  type ReactNode,
  type Ref
} from 'react';
import { Ellipsis, Plus, RefreshCw } from 'lucide-react';
import { Button, IconButton, NameAvatar } from '@keeco/components/basic';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import './PluginConnectionSection.css';

export const ConnectionActionPlacement = createContext<
  'toolbar' | 'standalone' | 'sheet' | undefined
>(undefined);

export const ConnectionActionButton = forwardRef<
  HTMLButtonElement | HTMLAnchorElement,
  ComponentPropsWithoutRef<typeof Button>
>(function ConnectionActionButton({ mobileAction, ...props }, ref) {
  const placement = useContext(ConnectionActionPlacement);
  return (
    <Button
      {...props}
      ref={ref}
      data-connection-action={placement}
      mobileAction={placement === 'sheet' ? 'primary' : mobileAction}
    />
  );
});

export function PluginConnectionSection({
  title,
  label = title,
  children
}: {
  title: string;
  label?: string;
  children: ReactNode;
}) {
  return (
    <section className="plugin-accounts-section" aria-label={label}>
      <h2>{title}</h2>
      <div className="plugin-account-box">{children}</div>
    </section>
  );
}

export function PluginConnectionMessage({
  children,
  action,
  error,
  loading
}: {
  children: ReactNode;
  action?: ReactNode;
  error?: boolean;
  loading?: boolean;
}) {
  return (
    <div className="plugin-connection-message">
      <StatusNotice
        as="span"
        tone={loading ? 'loading' : error ? 'error' : 'info'}
        role={error ? 'alert' : 'status'}
        icon={
          loading ? (
            <RefreshCw
              className="state-icon state-icon--loading plugin-connection-spinner"
              size={18}
              aria-hidden
            />
          ) : undefined
        }
      >
        {children}
      </StatusNotice>
      {action}
    </div>
  );
}

type IdentityProps = { name: string; status?: ReactNode; icon?: ReactNode; heading?: boolean };

export function PluginConnectionIdentity({ name, status, icon, heading }: IdentityProps) {
  return (
    <>
      {icon ? (
        <span className="plugin-connection-icon" aria-hidden>
          {icon}
        </span>
      ) : (
        <NameAvatar fullText={name} size={32} aria-hidden />
      )}
      <span className="plugin-account-identity">
        {heading ? (
          <strong role="heading" aria-level={3}>
            {name}
          </strong>
        ) : (
          <strong>{name}</strong>
        )}
        {status && <small>{status}</small>}
      </span>
    </>
  );
}

export function PluginAccountRow({
  children,
  onManage,
  ...identity
}: IdentityProps & {
  children?: ReactNode;
  onManage?: () => void;
}) {
  return (
    <div className="plugin-personal-account">
      <PluginConnectionIdentity {...identity} />
      {children}
      {onManage && (
        <IconButton
          label={interfaceCopy('{{v0}}的更多操作', { v0: identity.name })}
          aria-haspopup="dialog"
          icon={<Ellipsis size={18} />}
          onClick={onManage}
        />
      )}
    </div>
  );
}

export function ConnectAccountRow({
  label,
  onConnect,
  href,
  prompt = false,
  disabled,
  buttonRef,
  loading,
  hint
}: {
  label: string;
  prompt?: boolean;
  disabled?: boolean;
  loading?: boolean;
  hint?: ReactNode;
  buttonRef?: Ref<HTMLButtonElement>;
} & ({ onConnect: () => void; href?: never } | { href: string; onConnect?: never })) {
  if (prompt)
    return (
      <div className="plugin-account-empty">
        {hint && <span className="plugin-connection-hint">{hint}</span>}
        <ConnectionActionButton
          ref={buttonRef}
          presentation="catalog-primary"
          type="primary"
          href={href}
          disabled={disabled}
          loading={loading}
          onClick={onConnect}
        >
          {label}
        </ConnectionActionButton>
      </div>
    );
  const icon = <Plus size={20} aria-hidden />;
  if (href)
    return (
      <a className="plugin-connect-account" href={href} aria-label={label} title={label}>
        {icon}
      </a>
    );
  return (
    <button
      ref={buttonRef}
      type="button"
      className="plugin-connect-account"
      aria-label={label}
      title={label}
      disabled={disabled || loading}
      onClick={onConnect}
    >
      {icon}
    </button>
  );
}
