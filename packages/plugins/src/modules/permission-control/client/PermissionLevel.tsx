import type { PermissionLevelOwner } from '@keeco/shared/pluginUI/permissionControl';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Popover } from '@keeco/components/basic';
import { Hand, Pencil, ShieldAlert, ShieldCheck, Check, ChevronDown } from 'lucide-react';
import { AgentFullAccessConfirmation } from '@keeco/components/advanced/AgentFullAccessConfirmation';
import { agentPermissionOptions, permissionLevelsBoundary } from './options';
import { SlotOutlet } from '@keeco/components/advanced/PluginSurface';
import { useUserTaskDefaults } from '@keeco/shared/userTaskDefaults';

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
        arrow={false}
        classNames={{ root: 'agent-home-permission-popover' }}
        content={
          <div
            className="agent-home-permission-panel"
            role="menu"
            aria-label={interfaceCopy('执行权限')}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                setPermissionOpen(false);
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
                <button
                  type="button"
                  onClick={() => {
                    setPermissionOpen(false);
                    onOpenPermissionDocs();
                  }}
                >
                  {interfaceCopy('了解更多')}
                </button>
              ) : null}
            </header>
            <p className="agent-home-permission-intro">
              {interfaceCopy('选择 KeeCo 什么时候先问你。')}
            </p>
            {agentPermissionOptions.map((option, index) => {
              const Icon = [Hand, Pencil, ShieldCheck, ShieldAlert][index]!;
              return (
                <button
                  key={option.value}
                  type="button"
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
                </button>
              );
            })}
            <p className="agent-home-permission-note">{interfaceCopy(permissionLevelsBoundary)}</p>
          </div>
        }
      >
        <button
          className={`agent-home-permission${!permissionStatus && permission === 'full_access' ? ' danger' : ''}`}
          type="button"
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
        </button>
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
