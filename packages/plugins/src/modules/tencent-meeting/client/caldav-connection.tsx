import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  ConnectionDialogTitle,
  DisconnectAccountButton
} from '@keeco/components/basic/ConnectionDialogTitle';
import { useEffect, useId, useRef, useState } from 'react';
import { Button, Input, Modal } from '@keeco/components/basic';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { apiCommand, apiGet } from '@keeco/shared/api/client';
import './connection.css';

const path = '/api/v1/connectors/tencent-meeting';
type Connection = { id: string; label: string; status: string };
export function CaldavConnectionDialog({
  open,
  onClose,
  onConnected,
  assertActive,
  onSelectCalendar,
  returnAfterAuthorization = false
}: {
  returnAfterAuthorization?: boolean;
  open: boolean;
  onClose: () => void;
  onConnected: () => Promise<void>;
  assertActive: () => void;
  onSelectCalendar: (connectionId: string, calendarId: string) => Promise<void>;
}) {
  useInterfaceLanguage();
  const formId = useId();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [connections, setConnections] = useState<Connection[]>();
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const [retryLoad, setRetryLoad] = useState(false);
  const [selected, setSelected] = useState<string>();
  const [calendars, setCalendars] = useState<{ id: string; title: string }[]>([]);
  const generation = useRef(0),
    pending = useRef(false);
  useEffect(() => {
    const current = ++generation.current;
    setError('');
    setRetryLoad(false);
    setSelected(undefined);
    setCalendars([]);
    setConnections(undefined);
    if (open) {
      void (async () => {
        try {
          assertActive();
          const result = await apiGet<{ connections: Connection[] }>(`${path}/calendar`);
          if (generation.current === current) setConnections(result.connections);
        } catch {
          if (generation.current === current) {
            setError('无法读取日历连接');
            setRetryLoad(true);
          }
        }
      })();
    }
    return () => {
      generation.current++;
    };
  }, [open, assertActive]);
  async function run(
    action: (valid: () => boolean) => Promise<void>,
    mode?: 'reload' | 'disconnect'
  ) {
    if (pending.current) return;
    const current = generation.current;
    const valid = () => generation.current === current;
    pending.current = true;
    setBusy(true);
    setError('');
    setRetryLoad(false);
    try {
      assertActive();
      await action(valid);
      if (valid()) {
        const result = await apiGet<{ connections: Connection[] }>(`${path}/calendar`);
        if (valid()) setConnections(result.connections);
      }
    } catch (cause) {
      if (mode === 'disconnect') throw cause;
      if (valid()) {
        setError(cause instanceof Error ? cause.message : '操作失败，请重试');
        setRetryLoad(mode === 'reload');
      }
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  async function select(id: string, valid: () => boolean) {
    const result = await apiGet<{ calendars: { id: string; title: string }[] }>(
      `${path}/calendar/calendars`,
      { query: { connectionId: id } }
    );
    if (valid()) {
      setSelected(id);
      setCalendars(result.calendars);
    }
  }
  return (
    <Modal
      title={<ConnectionDialogTitle>{copy('腾讯会议日历同步')}</ConnectionDialogTitle>}
      open={open}
      overlaySize="compact"
      onCancel={() => {
        if (!busy) onClose();
      }}
      closable={!busy}
      mask={{ closable: !busy }}
      footer={
        returnAfterAuthorization && (connections || error) ? (
          <Button type="primary" form={formId} htmlType="submit" loading={busy}>
            {copy('连接账号')}
          </Button>
        ) : null
      }
    >
      {error && (
        <StatusNotice as="div" tone="error" role="alert">
          <p>{error}</p>
          {retryLoad && (
            <Button type="text" disabled={busy} onClick={() => void run(async () => {}, 'reload')}>
              重试
            </Button>
          )}
        </StatusNotice>
      )}
      {!connections && !error ? (
        <StatusNotice as="p" tone="loading" role="status">
          正在读取…
        </StatusNotice>
      ) : (
        <>
          <form
            id={formId}
            className="tencent-connection-form"
            onSubmit={(event) => {
              event.preventDefault();
              void run(async (valid) => {
                const result = await apiCommand<{ connectionId: string }>(path, {
                  action: 'connect-calendar',
                  username,
                  password
                });
                if (valid()) {
                  setPassword('');
                  if (returnAfterAuthorization) {
                    await onConnected();
                    if (valid()) onClose();
                  } else await select(result.connectionId, valid);
                }
              });
            }}
          >
            <p className="tencent-credential-hint">
              {copy(
                '在腾讯会议的「设置 → 同步日历 → 通过账号同步至其他日历」中获取同步账号和专用密码。'
              )}
            </p>
            <label>
              {copy('同步账号')}
              <Input
                aria-label={copy('同步账号')}
                value={username}
                autoComplete="off"
                required
                disabled={busy}
                onChange={(event) => setUsername(event.target.value)}
              />
            </label>
            <label>
              {copy('日历同步密码')}
              <Input.Password
                aria-label={copy('日历同步密码')}
                value={password}
                autoComplete="new-password"
                required
                disabled={busy}
                onChange={(event) => setPassword(event.target.value)}
              />
            </label>
            {!returnAfterAuthorization && (
              <Button type="primary" htmlType="submit" loading={busy}>
                {copy('连接并读取日历')}
              </Button>
            )}
          </form>
          {!returnAfterAuthorization && !!connections?.length && (
            <>
              {connections.map((connection) => (
                <div key={connection.id} className="tencent-connection-row">
                  <span>
                    {connection.label}
                    {connection.status === 'active' ? '' : ' · 授权已失效'}
                  </span>
                  <div className="tencent-connection-actions">
                    {!returnAfterAuthorization &&
                      connection.status === 'active' &&
                      selected !== connection.id && (
                        <Button
                          type="text"
                          disabled={busy}
                          onClick={() => void run((valid) => select(connection.id, valid))}
                        >
                          选择日历
                        </Button>
                      )}
                    <DisconnectAccountButton
                      name={connection.label}
                      disabled={busy}
                      onConfirm={() =>
                        run(async (valid) => {
                          await apiCommand(path, {
                            action: 'disconnect-calendar',
                            connectionId: connection.id
                          });
                          if (valid()) {
                            setSelected(undefined);
                            setCalendars([]);
                            await onConnected();
                          }
                        }, 'disconnect')
                      }
                    />
                  </div>
                </div>
              ))}
              {selected && (
                <section aria-label="选择日历">
                  <p>同步范围：过去 1 天至未来 30 天</p>
                  {!calendars.length && (
                    <StatusNotice as="p" tone="neutral">
                      暂无可读取的日历
                    </StatusNotice>
                  )}
                  {calendars.map((calendar) => (
                    <div key={calendar.id} className="tencent-connection-row">
                      <span>{calendar.title}</span>
                      <Button
                        type="text"
                        disabled={busy}
                        onClick={() =>
                          void run(async (valid) => {
                            await onSelectCalendar(selected, calendar.id);
                            if (valid()) {
                              await onConnected();
                              onClose();
                            }
                          })
                        }
                      >
                        同步
                      </Button>
                    </div>
                  ))}
                </section>
              )}
            </>
          )}
        </>
      )}
    </Modal>
  );
}
