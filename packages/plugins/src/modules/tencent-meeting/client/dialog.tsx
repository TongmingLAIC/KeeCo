import {
  ConnectionReview,
  ConnectionReviewDialog
} from '../../connections/client/ConnectionReview';
import { tencentMeetingLogoUrl } from '@keeco/shared/assets/logos';
import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  ConnectionDialogTitle,
  DisconnectAccountButton
} from '@keeco/components/basic/ConnectionDialogTitle';
import { serviceAccountName } from '../../connections/client/ServiceAccountRow';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Badge, Button, Modal } from '@keeco/components/basic';
import { apiCommand, apiGet } from '@keeco/shared/api/client';
import { createPollSignal, keepUnchangedJson, useIdlePoll } from '@keeco/shared/hooks/useIdlePoll';
import {
  ArrowUpRight,
  CalendarDays,
  ExternalLink,
  LockKeyhole,
  ShieldCheck,
  Video
} from 'lucide-react';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { CaldavConnectionDialog } from './caldav-connection';

import { reserveAuthorizationWindow } from '@keeco/shared/authorizationWindow';
const path = '/api/v1/connectors/tencent-meeting';
type Status = {
  available: boolean;
  phase: 'idle' | 'pending' | 'connected' | 'failed' | 'cancelled';
  authorizeUrl?: string;
  error?: string;
  connections: { id: string; label: string; status: string }[];
};
function safeUrl(value?: string) {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.origin === 'https://meeting.tencent.com' &&
      url.pathname === '/marketplace/tencentmeeting-cli-auth.html' &&
      !url.username &&
      !url.password &&
      url.searchParams.size === 1 &&
      /^[A-Za-z0-9_-]{6,128}$/.test(url.searchParams.get('code') ?? '') &&
      !url.hash
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}
export function TencentConnectionDialog({
  onClose,
  onConnected,
  assertActive,
  onSync,
  onSelectCalendar,
  returnAfterAuthorization = false
}: {
  returnAfterAuthorization?: boolean;
  onClose: () => void;
  onConnected: () => Promise<void>;
  assertActive: () => void;
  onSync: (connectionId: string) => Promise<void>;
  onSelectCalendar: (connectionId: string, calendarId: string) => Promise<void>;
}) {
  useInterfaceLanguage();
  const [status, setStatus] = useState<Status>();
  const statusRef = useRef(status);
  statusRef.current = status;
  const [fallback, setFallback] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const authorizationWindow = useRef<ReturnType<typeof reserveAuthorizationWindow> | null>(null);
  const mounted = useRef(true),
    pending = useRef(false),
    autoSync = useRef(false);
  const load = useCallback(async () => {
    assertActive();
    const next = await apiGet<Status>(path);
    if (mounted.current) {
      setStatus((prev) => (prev ? keepUnchangedJson(prev, next) : next));
      const authorizeUrl = safeUrl(next.authorizeUrl);
      if (next.phase === 'pending' && authorizeUrl && authorizationWindow.current) {
        authorizationWindow.current.navigate(authorizeUrl);
        authorizationWindow.current = null;
      } else if (next.phase !== 'pending') {
        authorizationWindow.current?.cancel();
        authorizationWindow.current = null;
      }
    }
    return next;
  }, [assertActive]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      authorizationWindow.current?.cancel();
      authorizationWindow.current = null;
    };
  }, []);
  const pollSignal = useMemo(() => createPollSignal(), []);
  useIdlePoll({
    enabled: !fallback && (!status || status.phase === 'pending'),
    immediate: !status,
    signal: pollSignal,
    intervalMs: 1500,
    idleIntervalsMs: [1500, 3000, 6000],
    maxErrorIntervalMs: 15000,
    wakeOnFocus: true,
    onError: (cause) => {
      if (mounted.current)
        setError(cause instanceof Error ? cause.message : '无法读取连接，请重试。');
    },
    poll: async ({ signal }) => {
      if (pending.current || fallback) return 'active';
      const previous = statusRef.current;
      const next = await load();
      if (signal.aborted || !mounted.current) return 'stop';
      if (next.phase !== 'pending') return 'stop';
      return previous && keepUnchangedJson(previous, next) === previous ? 'idle' : 'active';
    }
  });
  async function run(action: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      assertActive();
      await action();
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : '连接失败，请重试。');
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  async function sync(connectionId: string) {
    if (!returnAfterAuthorization) await onSync(connectionId);
    await onConnected();
    if (mounted.current) onClose();
  }
  useEffect(() => {
    const connection = status?.connections[0];
    if (!connection || connection.status !== 'active' || !autoSync.current || pending.current)
      return;
    autoSync.current = false;
    void run(() => sync(connection.id));
  });
  if (fallback)
    return (
      <CaldavConnectionDialog
        open
        returnAfterAuthorization={returnAfterAuthorization}
        onSelectCalendar={onSelectCalendar}
        onClose={() => (returnAfterAuthorization ? onClose() : setFallback(false))}
        onConnected={onConnected}
        assertActive={assertActive}
      />
    );
  const url = safeUrl(status?.authorizeUrl);
  const close = () =>
    void run(async () => {
      if (status?.phase === 'pending') await apiCommand(path, { action: 'cancel' });
      onClose();
    });
  const mayAuthorize = status && status.phase !== 'pending' && !status.connections.length;
  const showCalendar =
    status?.phase !== 'pending' &&
    (!returnAfterAuthorization || (mayAuthorize && !status.available));
  const footer =
    showCalendar || error || (mayAuthorize && status.available) ? (
      <>
        {showCalendar && (
          <Button
            type={error || (mayAuthorize && status.available) ? 'text' : 'primary'}
            disabled={busy}
            onClick={() => setFallback(true)}
          >
            {copy('使用日历同步')}
          </Button>
        )}
        {error && (
          <Button
            type={mayAuthorize && status.available ? 'text' : 'primary'}
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await load();
              })
            }
          >
            {copy('重试')}
          </Button>
        )}
        {mayAuthorize && status.available && (
          <Button
            type="primary"
            icon={
              returnAfterAuthorization ? (
                <ArrowUpRight size={14} aria-hidden />
              ) : (
                <ExternalLink size={16} aria-hidden />
              )
            }
            iconPlacement={returnAfterAuthorization ? 'end' : 'start'}
            loading={busy}
            onClick={() =>
              void run(async () => {
                autoSync.current = true;
                authorizationWindow.current = reserveAuthorizationWindow();
                try {
                  await apiCommand(path, { action: 'authorize' });
                  await load();
                } catch (cause) {
                  authorizationWindow.current?.cancel();
                  authorizationWindow.current = null;
                  throw cause;
                }
              })
            }
          >
            {copy(
              returnAfterAuthorization
                ? status.phase === 'failed' || error
                  ? '重新授权'
                  : '前往授权'
                : '授权腾讯会议'
            )}
          </Button>
        )}
      </>
    ) : null;
  if (returnAfterAuthorization && status && !status.connections.length) {
    const waiting = status.phase === 'pending';
    const failed = status.phase === 'failed' || !!error;
    const title = copy(
      failed ? '腾讯会议授权未完成' : waiting ? '等待腾讯会议授权' : '连接腾讯会议'
    );
    return (
      <ConnectionReviewDialog title={title} busy={busy} onCancel={close}>
        <ConnectionReview
          logo={<img alt="" src={tencentMeetingLogoUrl} />}
          title={title}
          domain="meeting.tencent.com"
          phase={failed ? 'failed' : waiting ? 'waiting' : 'review'}
          hint={
            error ||
            status.error ||
            copy(
              !status.available
                ? '当前设备暂不支持直接授权。'
                : waiting
                  ? url
                    ? '等待腾讯会议授权'
                    : '正在准备授权…'
                  : failed
                    ? '授权未完成或已超时，请重试。'
                    : '在腾讯会议官网确认授权'
            )
          }
          lines={[
            [ShieldCheck, copy('腾讯会议申请的权限'), copy('涉及用户信息、会议及录制管理。')],
            [CalendarDays, copy('KeeCo 仅读取日程'), copy('每次最多读取 31 天的会议安排。')],
            [LockKeyhole, copy('不会更改会议'), copy('不会创建、修改或取消会议。')]
          ]}
          actions={
            <>
              <Button variant="outlined" disabled={busy} onClick={close}>
                {copy(waiting ? '取消授权' : '取消')}
              </Button>
              {waiting ? (
                <>
                  {url && (
                    <Button type="link" href={url} target="_blank" rel="noreferrer">
                      {copy('打开腾讯会议授权')}
                    </Button>
                  )}
                  <Button
                    type="primary"
                    loading={busy}
                    onClick={() =>
                      void run(async () => {
                        await load();
                      })
                    }
                  >
                    {copy('检查状态')}
                  </Button>
                </>
              ) : (
                footer
              )}
            </>
          }
        />
      </ConnectionReviewDialog>
    );
  }
  return (
    <Modal
      title={
        <ConnectionDialogTitle>
          {copy(returnAfterAuthorization ? '腾讯会议网页授权' : '腾讯会议')}
        </ConnectionDialogTitle>
      }
      open
      overlaySize="compact"
      footer={footer}
      onCancel={close}
      closable={!busy}
      mask={{ closable: !busy }}
    >
      <div className="tencent-authorization">
        {error && (
          <StatusNotice as="p" tone="error" role="alert">
            {error}
          </StatusNotice>
        )}
        {!status && !error && <ContentState busy title={copy('正在读取授权状态…')} />}
        {busy && (
          <StatusNotice as="p" tone="loading" role="status">
            {copy('正在处理…')}
          </StatusNotice>
        )}
        {status?.phase === 'pending' ? (
          <>
            <StatusNotice as="p" tone={url ? 'info' : 'loading'} role="status">
              {copy(url ? '等待腾讯会议授权' : '正在准备授权…')}
            </StatusNotice>
            {url && (
              <a href={url} target="_blank" rel="noreferrer">
                {copy('打开腾讯会议授权')}
              </a>
            )}
            <Button
              type="text"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  autoSync.current = false;
                  await apiCommand(path, { action: 'cancel' });
                  await load();
                })
              }
            >
              {copy('取消授权')}
            </Button>
          </>
        ) : status?.connections.length ? (
          status.connections.map((connection) => (
            <div key={connection.id} className="tencent-authorization-account">
              <div className="tencent-authorization-identity">
                <strong>{serviceAccountName(connection.label, 'tencent-meeting')}</strong>
                <Badge
                  status={connection.status === 'active' ? 'success' : 'warning'}
                  text={copy(connection.status === 'active' ? '已授权' : '授权已失效')}
                />
              </div>
              {!returnAfterAuthorization && (
                <Button
                  type="text"
                  disabled={busy || connection.status !== 'active'}
                  onClick={() => void run(() => sync(connection.id))}
                >
                  {copy('同步会议')}
                </Button>
              )}
              <DisconnectAccountButton
                name={serviceAccountName(connection.label, 'tencent-meeting')}
                disabled={busy}
                detail={copy('KeeCo 将停止读取此账号的会议日程。腾讯会议官网可管理网页授权。')}
                onConfirm={async () => {
                  assertActive();
                  await apiCommand(path, { action: 'disconnect', connectionId: connection.id });
                  await load();
                  await onConnected();
                }}
              />
            </div>
          ))
        ) : (
          <>
            {status?.phase === 'failed' && (
              <StatusNotice as="p" tone="error" role="alert">
                {status.error || '授权未完成或已超时，请重试。'}
              </StatusNotice>
            )}
            {status && !status.available && (
              <Alert showIcon type="info" title={copy('当前设备暂不支持直接授权。')} />
            )}
            {status && (
              <dl className="tencent-authorization-scope">
                <div>
                  <dt>
                    <ShieldCheck size={17} aria-hidden />
                    {copy('腾讯会议授权范围')}
                  </dt>
                  <dd>{copy('用户信息、会议及录制管理')}</dd>
                </div>
                <div>
                  <dt>
                    <Video size={17} aria-hidden />
                    {copy('KeeCo 使用的权限')}
                  </dt>
                  <dd>{copy('读取已授权账号的会议日程。')}</dd>
                </div>
              </dl>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
