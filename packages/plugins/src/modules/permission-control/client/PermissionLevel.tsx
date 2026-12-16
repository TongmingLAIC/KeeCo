import { useEffect, useRef, type ReactNode } from 'react';
import { Trans } from 'react-i18next';
import { Link, useInRouterContext, useLocation } from 'react-router-dom';
import type { PermissionLevelOwner } from '@keeco/shared/pluginUI/permissionControl';
import { capabilityHref } from '@keeco/shared/pluginUI/catalogLinks';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Button, Popover } from '@keeco/components/basic';
import {
  CircleHelp,
  Pencil,
  TriangleAlert,
  ShieldAlert,
  ShieldCheck,
  Check,
  ChevronDown
} from 'lucide-react';
import { AgentFullAccessConfirmation } from '@keeco/components/advanced/AgentFullAccessConfirmation';
import { marketDetailOrigin } from '@keeco/components/advanced/market/MarketDetailBack';
import { agentPermissionOptions } from './options';
import { SlotOutlet } from '@keeco/components/advanced/PluginSurface';
import { useUserTaskDefaults } from '@keeco/shared/userTaskDefaults';

const permissionPluginHref = capabilityHref(
  new URLSearchParams(),
  { plugin: '@keeco/plugins/permission-control' },
  '/market/plugins'
);

const permissionIcons = {
  always_ask: CircleHelp,
  on_demand: Pencil,
  on_risk: ShieldCheck,
  full_access: TriangleAlert
};

function PermissionPluginLink({
  children,
  onClick
}: {
  children?: ReactNode;
  onClick: () => void;
}) {
  const location = useLocation();
  return (
    <Link to={permissionPluginHref} state={marketDetailOrigin(location)} onClick={onClick}>
      {children}
    </Link>
  );
}

export function PermissionLevel({
  permission,
  permissionPending,
  permissionStatus,
  sessionId,
  permissionOpen,
  setPermissionOpen,
  fullAccessConfirmOpen,
  setFullAccessConfirmOpen,
  onPermissionChange,
  onOpenPermissionDocs
}: PermissionLevelOwner) {
  useInterfaceLanguage();
  const [defaults] = useUserTaskDefaults();
  const inRouter = useInRouterContext();
  const trigger = useRef<HTMLButtonElement | HTMLAnchorElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!permissionOpen) return;
    const frame = requestAnimationFrame(() => {
      const panel = menu.current;
      if (!panel || panel.contains(document.activeElement)) return;
      const current = panel.querySelector<HTMLButtonElement>('[aria-checked="true"]:enabled');
      const first = panel.querySelector<HTMLButtonElement>('[role="menuitemradio"]:enabled');
      (current ?? first)?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [permissionOpen]);
  if (permissionStatus === 'remote')
    return (
      <span className="agent-home-permission" title={interfaceCopy('执行权限由远端设备管理')}>
        <ShieldCheck size={16} />
        {interfaceCopy('远端设备权限')}
      </span>
    );
  const selected = agentPermissionOptions.find((option) => option.value === permission)!;
  const label =
    permissionStatus === 'unconfirmed'
      ? interfaceCopy('权限待核实')
      : interfaceCopy(selected.label);
  const closePermissionMenu = () => setPermissionOpen(false);
  function requestFullAccess() {
    setPermissionOpen(false);
    setFullAccessConfirmOpen(true);
  }

  function closeFullAccessConfirmation() {
    setFullAccessConfirmOpen(false);
  }

  function enableFullAccess() {
    onPermissionChange('full_access');
    closeFullAccessConfirmation();
  }

  return (
    <>
      <Popover
        open={permissionOpen}
        onOpenChange={setPermissionOpen}
        trigger="click"
        placement="topLeft"
        align={{ overflow: { adjustX: true, adjustY: true, shiftX: true, shiftY: true } }}
        arrow={false}
        classNames={{ root: 'agent-home-permission-popover' }}
        content={
          <div
            ref={menu}
            className="agent-home-permission-panel"
            role="menu"
            aria-label={interfaceCopy('执行权限')}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                setPermissionOpen(false);
                trigger.current?.focus();
                return;
              }
              if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
              const options = Array.from(
                event.currentTarget.querySelectorAll<HTMLButtonElement>(
                  '[role="menuitemradio"]:not(:disabled)'
                )
              );
              if (!options.length) return;
              event.preventDefault();
              const current = options.indexOf(document.activeElement as HTMLButtonElement);
              const next =
                event.key === 'Home'
                  ? 0
                  : event.key === 'End'
                    ? options.length - 1
                    : (current + (event.key === 'ArrowUp' ? -1 : 1) + options.length) %
                      options.length;
              options[next]?.focus();
            }}
          >
            <header>
              <h3>{interfaceCopy('执行权限')}</h3>
              <SlotOutlet
                name="permission.records"
                entryKey="link"
                bundledPluginKey="keeco.permission-control"
                owner={{ scopeKey: sessionId ?? 'draft', sessionId }}
              />
              {onOpenPermissionDocs ? (
                <Button
                  onClick={() => {
                    setPermissionOpen(false);
                    onOpenPermissionDocs();
                  }}
                >
                  {interfaceCopy('了解更多')}
                </Button>
              ) : null}
            </header>
            <p className="agent-home-permission-intro">
              {interfaceCopy('选择 KeeCo 什么时候先问你。')}
            </p>
            {agentPermissionOptions.map((option) => {
              const Icon = permissionIcons[option.value];
              return (
                <Button
                  key={option.value}
                  htmlType="button"
                  role="menuitemradio"
                  disabled={permissionPending}
                  aria-checked={!permissionStatus && permission === option.value}
                  onClick={() => {
                    if (option.value === 'full_access') requestFullAccess();
                    else {
                      onPermissionChange(option.value);
                      setPermissionOpen(false);
                    }
                  }}
                >
                  <span className="agent-home-permission-option-icon">
                    <Icon size={18} aria-hidden />
                  </span>
                  <span className="agent-home-permission-option-copy">
                    <span className="agent-home-permission-option-title">
                      <b>{interfaceCopy(option.label)}</b>
                      {option.value === defaults.permission ? (
                        <span className="agent-home-permission-default">
                          {interfaceCopy('默认')}
                        </span>
                      ) : null}
                    </span>
                    <small>{interfaceCopy(option.hint)}</small>
                  </span>
                  {!permissionStatus && permission === option.value ? (
                    <Check size={17} aria-hidden />
                  ) : null}
                </Button>
              );
            })}
            <p className="agent-home-permission-note">
              <Trans
                ns="interface"
                i18nKey="由「<plugin>权限许可</plugin>」插件提供。"
                components={{
                  plugin: inRouter ? (
                    <PermissionPluginLink onClick={closePermissionMenu} />
                  ) : (
                    <a href={permissionPluginHref} onClick={closePermissionMenu} />
                  )
                }}
              />
            </p>
          </div>
        }
      >
        <Button
          ref={trigger}
          className={`agent-home-permission${!permissionStatus && permission === 'full_access' ? ' danger' : ''}`}
          htmlType="button"
          aria-haspopup="menu"
          aria-label={interfaceCopy('选择执行权限')}
          aria-expanded={permissionOpen}
          title={permissionPending ? interfaceCopy('正在更新当前任务权限…') : label}
          disabled={permissionPending}
        >
          {!permissionStatus && permission === 'full_access' ? (
            <ShieldAlert size={16} aria-hidden />
          ) : (
            <ShieldCheck size={16} aria-hidden />
          )}
          <span className="agent-home-permission-label">{label}</span>
          <ChevronDown size={15} aria-hidden />
        </Button>
      </Popover>
      {fullAccessConfirmOpen ? (
        <AgentFullAccessConfirmation
          onCancel={closeFullAccessConfirmation}
          onConfirm={enableFullAccess}
        />
      ) : null}
    </>
  );
}
