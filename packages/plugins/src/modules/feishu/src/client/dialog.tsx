import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  ConnectionDialogTitle,
  DisconnectAccountButton
} from '@keeco/components/basic/ConnectionDialogTitle';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Input, Modal } from '@keeco/components/basic';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { apiCommand, apiGet } from '@keeco/shared/api/client';

import { reserveAuthorizationWindow } from '@keeco/shared/authorizationWindow';
import { readHostBridge } from '@keeco/shared/host/hostBridge';
import { feishuAuthorizationUrl } from '../authorization-url';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { FeishuPhoneAuthorization } from './FeishuPhoneAuthorization';
import './connection.css';

const path = '/api/v1/connectors/feishu';
interface Status {
  configured: boolean;
  application?: { clientId: string; managed: boolean };
  phase: string;
  authorizeUrl?: string;
  authorizationStage?: 'application' | 'consent';
  userCode?: string;
  completedConnectionId?: string;
  connections: { id: string; label: string; status: string }[];
}
export function FeishuConnectionDialog({
  open,
  onClose,
  onConnected,
  onSelectCalendar,
  renewAccount,
  returnAfterAuthorization = false,
  assertActive
}: {
  open: boolean;
  onClose: () => void;
  onConnected: (completedConnectionId?: string) => Promise<void>;
  onSelectCalendar: (connectionId: string, calendarId: string) => Promise<void>;
  renewAccount?: { id: string; label: string; requestedScopes?: string[]; authorizeUrl?: string };
  returnAfterAuthorization?: boolean;
  assertActive: () => void;
}) {
  const mobile = useMobileForm();
  const label = '飞书';
  const callbacks = useRef({ assertActive, onConnected, onClose, returnAfterAuthorization });
  callbacks.current = { assertActive, onConnected, onClose, returnAfterAuthorization };
  const [status, setStatus] = useState<Status>();
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [editingApp, setEditingApp] = useState(false);
  const [url, setUrl] = useState(renewAccount?.authorizeUrl ?? '');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<string>();
  const [calendars, setCalendars] = useState<{ id: string; title: string }[]>([]);
  const authorizationWindow = useRef<ReturnType<typeof reserveAuthorizationWindow> | null>(null);
  const live = useRef(false);
  const pending = useRef(false);
  const generation = useRef(0);
  const authorizationRequested = useRef(!!renewAccount?.authorizeUrl);
  const canReturnToDesktop =
    !!renewAccount && returnAfterAuthorization && !!readHostBridge()?.focusWindow;
  const load = useCallback(async () => {
    const { assertActive, onConnected, onClose, returnAfterAuthorization } = callbacks.current;
    assertActive();
    const expected = generation.current;
    const next = await apiGet<Status>(path);
    if (live.current && generation.current === expected) {
      setStatus(next);
      if (next.phase === 'pending') authorizationRequested.current = true;
      if (next.authorizeUrl) setUrl(feishuAuthorizationUrl(next.authorizeUrl));
      if (!['pending', 'exchanging', 'exchanged'].includes(next.phase)) setUrl('');
      if (next.phase === 'complete' && authorizationRequested.current) {
        authorizationRequested.current = false;
        await onConnected(next.completedConnectionId);
        if (!live.current || generation.current !== expected) return;
        if (returnAfterAuthorization) onClose();
        else {
          const connection = next.connections.find(
            (entry) => entry.id === next.completedConnectionId && entry.status === 'active'
          );
          if (connection) {
            const result = await apiGet<{ calendars: { id: string; title: string }[] }>(
              path + '/calendars',
              { query: { connectionId: connection.id } }
            );
            if (live.current && generation.current === expected) {
              setSelected(connection.id);
              setCalendars(result.calendars);
            }
          }
        }
      }
    }
  }, []);
  useEffect(() => {
    live.current = open;
    generation.current += 1;
    if (!open) {
      authorizationRequested.current = false;
      setUrl('');
      setSelected(undefined);
      setCalendars([]);
      setClientSecret('');
      setEditingApp(false);
      setStatus(undefined);
      authorizationWindow.current?.cancel();
      authorizationWindow.current = null;
      return;
    }
    setBusy(pending.current);
    setError('');
    let loading = false;
    const poll = async (initial = false) => {
      if (
        loading ||
        pending.current ||
        (!canReturnToDesktop && !initial && document.visibilityState === 'hidden')
      )
        return;
      loading = true;
      try {
        await load();
      } catch {
        if (live.current) setError(`无法读取${label}应用授权，请重试`);
      } finally {
        loading = false;
      }
    };
    void poll(true);
    const visible = () => void poll();
    document.addEventListener('visibilitychange', visible);
    const timer = window.setInterval(() => void poll(), 3000);
    return () => {
      live.current = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', visible);
      authorizationWindow.current?.cancel();
      authorizationWindow.current = null;
    };
  }, [open, load, canReturnToDesktop]);
  async function run(action: () => Promise<void>, reportToConfirmation = false) {
    if (pending.current) return;
    pending.current = true;
    generation.current += 1;
    setBusy(true);
    setError('');
    try {
      assertActive();
      await action();
      if (live.current) await load();
    } catch (cause) {
      if (reportToConfirmation) throw cause;
      if (live.current) setError(cause instanceof Error ? cause.message : '操作失败，请重试');
    } finally {
      pending.current = false;
      if (live.current) setBusy(false);
    }
  }
  async function authorize(connectionId?: string) {
    const result = await apiCommand<{ authorizeUrl: string }>(path, {
      action: 'authorize',
      ...(connectionId ? { connectionId } : {}),
      ...(renewAccount?.requestedScopes?.length && {
        requestedScopes: renewAccount.requestedScopes
      })
    });
    const safeUrl = feishuAuthorizationUrl(result.authorizeUrl);
    if (live.current) {
      authorizationRequested.current = true;
      setSelected(undefined);
      setCalendars([]);
      setUrl(safeUrl);
      authorizationWindow.current?.navigate(safeUrl);
      authorizationWindow.current = null;
    }
  }
  function startAuthorization(connectionId?: string) {
    void run(async () => {
      authorizationWindow.current = mobile ? null : reserveAuthorizationWindow();
      try {
        await authorize(connectionId);
      } finally {
        authorizationWindow.current?.cancel();
        authorizationWindow.current = null;
      }
    });
  }
  const awaiting = !!status && ['pending', 'exchanging', 'exchanged'].includes(status.phase);
  const close = () =>
    void run(async () => {
      if (awaiting || (!status && renewAccount?.authorizeUrl))
        await apiCommand(path, { action: 'cancel' });
      authorizationRequested.current = false;
      onClose();
    });

  return (
    <Modal
      title={
        <ConnectionDialogTitle>
          {renewAccount ? '重新授权 · ' + renewAccount.label : `${label}日历`}
        </ConnectionDialogTitle>
      }
      open={open}
      overlaySize="compact"
      onCancel={close}
      closable={!busy}
      mask={{ closable: !busy }}
      footer={null}
    >
      {error && (
        <StatusNotice as="p" tone="error" role="alert">
          {error}
        </StatusNotice>
      )}
      {!status ? (
        !error && <ContentState busy title={'正在读取…'} />
      ) : (
        <>
          {editingApp ? (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void run(async () => {
                  await apiCommand(path, {
                    action: 'configure',
                    clientId: clientId.trim(),
                    clientSecret
                  });
                  if (live.current) {
                    setClientSecret('');
                    setEditingApp(false);
                  }
                });
              }}
            >
              <label>
                App ID
                <Input
                  aria-label="App ID"
                  value={clientId}
                  onChange={(event) => setClientId(event.target.value)}
                  autoComplete="off"
                />
              </label>
              <label>
                App Secret
                <Input.Password
                  aria-label="App Secret"
                  value={clientSecret}
                  onChange={(event) => setClientSecret(event.target.value)}
                  autoComplete="off"
                  visibilityToggle={false}
                />
              </label>
              {status.configured && <p>保存后请重新授权已有应用。</p>}
              <Button
                type="primary"
                htmlType="submit"
                disabled={busy || !clientId.trim() || !clientSecret}
              >
                保存应用配置
              </Button>
              {editingApp && (
                <Button
                  type="text"
                  disabled={busy}
                  onClick={() => {
                    setEditingApp(false);
                    setClientSecret('');
                  }}
                >
                  取消
                </Button>
              )}
            </form>
          ) : (
            <>
              {url && <FeishuPhoneAuthorization url={url} />}
              {url ? (
                <p>
                  <a href={url} target="_blank" rel="noopener noreferrer">
                    前往{label}授权
                  </a>
                </p>
              ) : (
                <Button
                  type="primary"
                  disabled={busy || awaiting}
                  onClick={() => startAuthorization(renewAccount?.id)}
                >
                  {renewAccount
                    ? '重新授权'
                    : status.phase === 'configured'
                      ? '继续授权'
                      : '授权' + label}
                </Button>
              )}
              {awaiting && (
                <div className="feishu-connection-actions">
                  <StatusNotice as="span" tone="info" role="status">
                    {status.authorizationStage === 'application'
                      ? '等待飞书应用配置'
                      : '等待飞书授权'}
                  </StatusNotice>
                  {status.authorizationStage === 'consent' && (
                    <span>
                      {renewAccount?.requestedScopes?.length
                        ? interfaceCopy('请在飞书网页中核对本次授权范围。')
                        : '权限：日历与日程读取、离线续期'}
                    </span>
                  )}
                  {status.userCode && (
                    <span>
                      确认码：<code>{status.userCode}</code>
                    </span>
                  )}
                  <Button
                    type="text"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await apiCommand(path, { action: 'cancel' });
                        authorizationRequested.current = false;
                        if (live.current) setUrl('');
                      })
                    }
                  >
                    取消授权
                  </Button>
                </div>
              )}
              {status.phase === 'failed' && (
                <StatusNotice as="p" tone="info" role="status">
                  授权未完成，请重试
                </StatusNotice>
              )}
              {!renewAccount &&
                status.connections.map((connection) => (
                  <div key={connection.id} className="feishu-connection-row">
                    <span>
                      {connection.label}
                      {connection.status !== 'active' ? ' · 授权已失效' : ''}
                    </span>
                    <div className="feishu-connection-actions">
                      {!returnAfterAuthorization &&
                        connection.status === 'active' &&
                        selected !== connection.id && (
                          <Button
                            type="text"
                            disabled={busy}
                            onClick={() =>
                              void run(async () => {
                                const result = await apiGet<{
                                  calendars: { id: string; title: string }[];
                                }>(`${path}/calendars`, {
                                  query: { connectionId: connection.id }
                                });
                                if (live.current) {
                                  setSelected(connection.id);
                                  setCalendars(result.calendars);
                                }
                              })
                            }
                          >
                            选择日历
                          </Button>
                        )}
                      <Button
                        type="text"
                        disabled={busy || awaiting}
                        onClick={() => startAuthorization(connection.id)}
                      >
                        重新授权
                      </Button>
                      <DisconnectAccountButton
                        name={connection.label}
                        disabled={busy}
                        onConfirm={() =>
                          run(async () => {
                            await apiCommand(path, {
                              action: 'disconnect',
                              connectionId: connection.id
                            });
                            if (live.current) {
                              setSelected(undefined);
                              setCalendars([]);
                            }
                            await onConnected();
                          }, true)
                        }
                      />
                    </div>
                  </div>
                ))}
              {!renewAccount && !awaiting && !status.application?.managed && (
                <Button
                  type="text"
                  disabled={busy}
                  onClick={() => {
                    setClientId(status.application?.clientId ?? '');
                    setClientSecret('');
                    setEditingApp(true);
                  }}
                >
                  手动应用配置
                </Button>
              )}
              {selected && (
                <section aria-label={`${label}日历列表`}>
                  <p>同步范围：过去 1 天至未来 30 天</p>
                  {calendars.length ? (
                    calendars.map((calendar) => (
                      <div className="feishu-connection-row" key={calendar.id}>
                        <span>{calendar.title}</span>
                        <Button
                          type="text"
                          disabled={busy}
                          onClick={() =>
                            void run(async () => {
                              await onSelectCalendar(selected, calendar.id);
                              await onConnected();
                              if (live.current) onClose();
                            })
                          }
                        >
                          同步
                        </Button>
                      </div>
                    ))
                  ) : (
                    <p>没有可读取的日历</p>
                  )}
                </section>
              )}
            </>
          )}
        </>
      )}
      {error && (
        <Button type="text" disabled={busy} onClick={() => void run(load)}>
          重试
        </Button>
      )}
      {busy && (
        <StatusNotice as="p" tone="loading" role="status">
          正在处理…
        </StatusNotice>
      )}
    </Modal>
  );
}
