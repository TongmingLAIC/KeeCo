import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  WorkspaceGuideButton,
  WorkspaceGuideSplit
} from '@keeco/components/advanced/WorkspaceGuideButton';
import { useTranslation } from 'react-i18next';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { useEffect, useRef, useState } from 'react';
import { App, Button, Dropdown } from '@keeco/components/basic';
import { Terminal, ChevronDown } from 'lucide-react';
import { useAuth } from '@keeco/shared/auth';
import type { WorkspaceResourceLauncherProps } from '@keeco/shared/pluginUI/workspaceResource';
import type { UserTerminalEnvironment, UserTerminalInfo } from '@keeco/contracts';
import { apiQuery, apiCommand } from '@keeco/shared/api/client';
import { ApiError } from '@keeco/shared/api/errors';
import { createClientIdempotencyKey } from '@keeco/shared/api/idempotency';
import { terminalCommand } from './terminalApi';
import './TerminalPanel.css';

export function TerminalLauncher(props: WorkspaceResourceLauncherProps) {
  const { user } = useAuth();
  if (user?.unavailableFeatures?.includes('userTerminals')) return null;
  return <LaunchControl {...props} />;
}

function LaunchControl({ target, onOpen }: WorkspaceResourceLauncherProps) {
  useTranslation();
  const [environment, setEnvironment] = useState<UserTerminalEnvironment>();
  const [existing, setExisting] = useState<UserTerminalInfo[]>([]);
  const [failure, setFailure] = useState('');
  const [checking, setChecking] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const { message } = App.useApp();
  const [busy, setBusy] = useState(false);
  const pending = useRef<{ shell: string; key: string } | undefined>(undefined);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    let canceled = false;
    setEnvironment(undefined);
    const check = () => {
      setChecking(true);
      setExisting([]);
      // A stale refusal must not sit under the re-check indicator.
      setFailure('');
      void apiQuery<UserTerminalEnvironment>('/api/v1/user-terminals/environment', {
        query: { ...target }
      })
        .then((value) => {
          if (!canceled) {
            setEnvironment(value.available && value.shells.length ? value : undefined);
            setFailure(
              value.available && value.shells.length
                ? ''
                : (value.reason ?? interfaceCopy('本机未找到可用的 shell。'))
            );
          }
        })
        .catch((cause) => {
          if (!canceled) {
            setEnvironment(undefined);
            setFailure(
              cause instanceof Error ? cause.message : interfaceCopy('无法连接本机终端。')
            );
          }
        })
        .finally(() => {
          if (!canceled) setChecking(false);
        });
    };
    check();
    window.addEventListener('online', check);
    window.addEventListener('focus', check);
    return () => {
      canceled = true;
      window.removeEventListener('online', check);
      window.removeEventListener('focus', check);
    };
  }, [target.sessionId, target.projectId, refresh]);
  const discover = async () => {
    const value = await apiQuery<UserTerminalEnvironment>('/api/v1/user-terminals/environment', {
      query: { ...target }
    });
    if (!value.available || !value.shells.length)
      throw new Error(value.reason ?? interfaceCopy('本机未找到可用的 shell。'));
    if (mounted.current) {
      setEnvironment(value);
      setFailure('');
    }
    return value;
  };
  const refreshMenu = async () => {
    setExisting([]);
    try {
      await discover();
      const result = await apiQuery<{ terminals: UserTerminalInfo[] }>('/api/v1/user-terminals', {
        query: { ...target }
      });
      if (mounted.current) setExisting(result.terminals);
    } catch (cause) {
      if (mounted.current)
        setFailure(cause instanceof Error ? cause.message : interfaceCopy('无法读取已有终端。'));
    }
  };
  const create = async (selectedShell?: string) => {
    if (busy) return;
    setBusy(true);
    let submitted = false;
    try {
      const discovered = await discover();
      const shell = selectedShell ?? pending.current?.shell ?? discovered.shells[0]!.path;
      if (!mounted.current) return;
      if (pending.current?.shell !== shell)
        pending.current = { shell, key: createClientIdempotencyKey('terminal-create') };
      submitted = true;
      const info = await apiCommand<UserTerminalInfo>('/api/v1/user-terminals', {
        ...target,
        shell,
        requestKey: pending.current.key
      });
      pending.current = undefined;
      if (!mounted.current || !onOpen(info)) await terminalCommand(info.id, { action: 'close' });
    } catch (e) {
      const code =
        e instanceof ApiError
          ? (e.body as { error?: { code?: string } } | undefined)?.error?.code
          : undefined;
      // Unknown outcomes retain the same key; only confirmed refusals allow a new request.
      if (
        code &&
        [
          'terminal_limit',
          'terminal_unavailable',
          'terminal_plugin_unavailable',
          'terminal_shell_unavailable',
          'terminal_closed',
          'terminal_request_conflict'
        ].includes(code)
      )
        pending.current = undefined;
      if (mounted.current) {
        if (
          !submitted ||
          [
            'terminal_unavailable',
            'terminal_plugin_unavailable',
            'terminal_shell_unavailable',
            'terminal_directory_unavailable',
            'terminal_session_denied',
            'terminal_project_archived'
          ].includes(code ?? '')
        ) {
          setEnvironment(undefined);
          setFailure(e instanceof Error ? e.message : interfaceCopy('终端暂不可用。'));
        } else
          void message.error(
            e instanceof Error ? e.message : interfaceCopy('终端创建未完成，请重试。')
          );
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  return (
    <div className="workspace-terminal-launcher">
      <WorkspaceGuideSplit className="workspace-terminal-launch-actions">
        <WorkspaceGuideButton
          type="text"
          disabled={busy || checking || !environment?.available}
          onClick={() => void create()}
          title={interfaceCopy('新建默认终端')}
        >
          <Terminal size={18} aria-hidden />
          <span>{busy ? interfaceCopy('正在打开终端…') : interfaceCopy('新建终端')}</span>
        </WorkspaceGuideButton>
        <Dropdown
          trigger={['click']}
          onOpenChange={(open) => {
            if (open) void refreshMenu();
          }}
          menu={{
            items: [
              ...(environment?.shells.map((shell) => ({
                key: `shell:${shell.path}`,
                label: interfaceCopy('新建 {{v0}}', { v0: shell.name }),
                onClick: () => void create(shell.path)
              })) ?? []),
              ...existing.map((info) => ({
                key: `existing:${info.id}`,
                label: interfaceCopy('打开 {{v0}}{{v1}}', {
                  v0: info.title,
                  v1: info.state === 'exited' ? ' · 已退出' : ''
                }),
                onClick: () => {
                  onOpen(info);
                }
              })),
              ...(!existing.length
                ? [{ key: 'empty', label: interfaceCopy('暂无已有终端'), disabled: true }]
                : [])
            ]
          }}
        >
          <Button
            type="text"
            disabled={busy || checking || !environment?.available}
            aria-label={interfaceCopy('选择 shell 或打开已有终端')}
            title={interfaceCopy('选择 shell 或打开已有终端')}
          >
            <ChevronDown size={16} aria-hidden />
          </Button>
        </Dropdown>
      </WorkspaceGuideSplit>
      {checking ? (
        <StatusNotice as="small" tone="loading" role="status">
          {interfaceCopy('正在检查本机终端…')}
        </StatusNotice>
      ) : null}
      {failure ? (
        <StatusNotice
          as="div"
          tone="error"
          role="status"
          className="workspace-terminal-unavailable"
          actions={
            <Button type="text" size="small" onClick={() => setRefresh((value) => value + 1)}>
              {interfaceCopy('重新检查')}
            </Button>
          }
        >
          <span>{failure}</span>
        </StatusNotice>
      ) : null}
    </div>
  );
}
