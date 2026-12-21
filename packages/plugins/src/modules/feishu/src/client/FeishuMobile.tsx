import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CalendarDays,
  CheckSquare,
  ChevronRight,
  ExternalLink,
  RefreshCw,
  Smartphone
} from 'lucide-react';
import type {
  MobileFeishuRequest,
  MobileFeishuResponse
} from '@keeco/contracts/mobile-native-bridge';
import {
  Button,
  ConfirmActionButton,
  ListItemButton,
  Segmented,
  Select,
  StatusNotice
} from '@keeco/components/basic';
import { requestMobileFeishu } from '@keeco/shared/api/mobileFeishu';
import { performMobileDeviceAction } from '@keeco/shared/api/mobileDevice';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { phoneAuthorizationUrl } from './FeishuPhoneAuthorization';
import './FeishuMobile.css';

type Result = MobileFeishuResponse;
type Account = Extract<
  Result,
  { phase: 'connected' | 'idle' | 'expired' | 'waiting' | 'registered' }
>;
type Access = Extract<Result, { phase: 'connected' }>['access'];
type Group = NonNullable<Extract<Result, { phase: 'connected' }>['groups']>[number];
type Calendar = Extract<Result, { phase: 'calendars' }>['items'][number];

function when(event: Extract<Result, { phase: 'events' }>['items'][number]) {
  if (event.allDay) return event.startsAt.slice(0, 10) + ' · ' + copy('全天');
  return new Date(event.startsAt).toLocaleString(interfaceLocale(), {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

export function FeishuMobile() {
  const [access, setAccess] = useState<Access>('both');
  const [groups, setGroups] = useState<Group[]>([]);
  const labels: Record<Group, string> = {
    attendance: copy('本人考勤'),
    docs: copy('文档正文'),
    wiki: copy('知识库'),
    drive: copy('云盘和文档搜索'),
    sheets: copy('电子表格'),
    base: copy('多维表格'),
    meetings: copy('会议和录制'),
    minutes: copy('妙记'),
    contacts: copy('通讯录、部门和企业邮箱'),
    im: copy('单聊和群聊消息'),
    mail: copy('邮件和正文'),
    approval: copy('审批进度'),
    okr: copy('目标与关键结果')
  };
  const [account, setAccount] = useState<Account>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [tasks, setTasks] = useState<Extract<Result, { phase: 'tasks' }>>();
  const [calendars, setCalendars] = useState<Calendar[]>();
  const [offset, setOffset] = useState<number>();
  const [chosen, setChosen] = useState('');
  const [events, setEvents] = useState<Extract<Result, { phase: 'events' }>>();
  const active = useRef<AbortController | null>(null);
  const clear = useCallback(() => {
    setTasks(undefined);
    setCalendars(undefined);
    setChosen('');
    setEvents(undefined);
  }, []);
  const run = useCallback(
    async (command: MobileFeishuRequest) => {
      if (active.current) return;
      const controller = new AbortController();
      active.current = controller;
      setBusy(true);
      setError('');
      try {
        const response = await requestMobileFeishu(command, controller.signal);
        if (controller.signal.aborted) return;
        switch (response.phase) {
          case 'error': {
            clear();
            if (response.reason !== 'retry') setAccount(undefined);
            const messages = {
              unavailable: copy('本机飞书暂不可用，请检查插件是否启用并更新 KeeCo。'),
              changed: copy('连接已变化，请重新检查。'),
              denied: copy('飞书未授权此操作，请重新检查连接。'),
              failed: copy('未能完成飞书请求，请检查网络和账号权限。'),
              retry: copy('暂时无法查询授权结果，请稍后检查状态。')
            };
            setError(messages[response.reason]);
            return;
          }
          case 'calendars':
            if (command.action === 'calendars' && command.offset) {
              setCalendars((prev) => [
                ...(prev ?? []),
                ...response.items.filter(
                  (item) => !prev?.some((old) => old.calendarId === item.calendarId)
                )
              ]);
            } else {
              clear();
              setCalendars(response.items);
            }
            setOffset(response.nextOffset);
            return;
          case 'tasks':
            setCalendars(undefined);
            setEvents(undefined);
            setTasks((prev) =>
              command.action === 'tasks' && command.cursor && prev?.id === response.id
                ? {
                    ...response,
                    items: [
                      ...prev.items,
                      ...response.items.filter(
                        (item) => !prev.items.some((old) => old.guid === item.guid)
                      )
                    ]
                  }
                : response
            );
            return;
          case 'events':
            setEvents(response);
            return;
          default:
            clear();
            setAccount(response);
        }
      } catch {
        if (!controller.signal.aborted) {
          clear();
          setAccount(undefined);
          setError(copy('本机飞书暂不可用，请检查插件是否启用并更新 KeeCo。'));
        }
      } finally {
        if (active.current === controller) {
          active.current = null;
          setBusy(false);
        }
      }
    },
    [clear]
  );
  useEffect(() => {
    void run({ action: 'status' });
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, [run]);
  useEffect(() => {
    if (account?.phase !== 'waiting' || busy) return;
    const check = () => {
      if (document.visibilityState === 'visible') void run({ action: 'poll', id: account.id });
    };
    const timer = error ? undefined : window.setTimeout(check, Math.max(350, account.retryInMs));
    document.addEventListener('visibilitychange', check);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', check);
    };
  }, [account, busy, error, run]);

  async function open(url: string | null) {
    try {
      if (!url) throw Error();
      const result = await performMobileDeviceAction('browser.open', { url });
      if (result.status === 'opened' || result.status === 'cancelled') return;
    } catch {
      // Native refusal details can contain device information.
    }
    setError(
      url?.startsWith('https://applink.feishu.cn/client/web_url/open?')
        ? copy('无法唤起飞书，请确认已安装飞书，或选择打开飞书授权网页。')
        : copy('无法打开链接，请检查本机浏览器插件。')
    );
  }
  const url =
    account?.phase === 'waiting'
      ? (account.stage === 'application'
          ? 'https://open.feishu.cn/page/cli'
          : 'https://accounts.feishu.cn/oauth/v1/device/verify') +
        '?user_code=' +
        encodeURIComponent(account.userCode)
      : null;
  function calendar(calendarId: string) {
    if (account?.phase !== 'connected') return;
    setChosen(calendarId);
    setEvents(undefined);
    const from = new Date();
    from.setHours(0, 0, 0, 0);
    const to = new Date(from);
    to.setDate(to.getDate() + 7);
    void run({
      action: 'events',
      id: account.id,
      calendarId,
      from: from.toISOString(),
      to: to.toISOString()
    });
  }
  const choices = [
    { label: copy('任务'), value: 'tasks' },
    { label: copy('日历'), value: 'calendar' },
    { label: copy('两者'), value: 'both' },
    { label: copy('都不选'), value: 'extra' }
  ];
  return (
    <div className="feishu-mobile" aria-busy={busy}>
      {error && <StatusNotice tone="error">{error}</StatusNotice>}
      {!account &&
        (busy ? (
          <p role="status">{copy('正在读取连接…')}</p>
        ) : (
          <Button onClick={() => void run({ action: 'status' })}>{copy('检查状态')}</Button>
        ))}
      {account?.phase === 'idle' && (
        <>
          <h3>{copy('在本机连接飞书')}</h3>
          <p>
            {copy('选择允许本机面板和会话读取的内容。连接凭据加密保存在此设备上，用于保持授权。')}
          </p>
          <p>{copy('任务和日历')}</p>
          <Segmented
            block
            aria-label={copy('读取权限')}
            options={choices}
            value={access}
            onChange={(value) => setAccess(value as Access)}
            disabled={busy}
          />
          <p>{copy('会话还可以读取哪些内容？')}</p>
          <Select
            mode="multiple"
            aria-label={copy('其他飞书读取权限')}
            placeholder={copy('按需选择，可多选')}
            disabled={busy}
            value={groups}
            options={Object.entries(labels).map(([value, label]) => ({ value, label }))}
            optionFilterProp="label"
            onChange={(chosen: Group[]) => setGroups(chosen)}
          />
          {access === 'extra' && groups.length === 0 && <p>{copy('请至少选择一项读取权限。')}</p>}
          <Button
            type="primary"
            loading={busy}
            disabled={access === 'extra' && !groups.length}
            onClick={() =>
              void run({ action: 'connect', access, ...(groups.length ? { groups } : {}) })
            }
          >
            {copy('连接飞书账号')}
          </Button>
        </>
      )}
      {account?.phase === 'waiting' && url && (
        <>
          <h3>
            {account.stage === 'application' ? copy('登记飞书应用') : copy('确认飞书账号授权')}
          </h3>
          <p>
            {account.stage === 'application'
              ? copy('首次连接需先在飞书登记个人应用，返回后继续确认账号权限。')
              : copy('核对飞书账号和权限，确认后返回 KeeCo。')}
          </p>
          <div className="feishu-mobile-code">
            <span>{copy('如需验证码，请输入')}</span>
            <strong dir="ltr">{account.userCode}</strong>
          </div>
          <Button
            type="primary"
            icon={<Smartphone size={16} />}
            onClick={() => void open(phoneAuthorizationUrl(url, true))}
          >
            {copy('打开飞书 App')}
          </Button>
          <Button type="link" icon={<ExternalLink size={15} />} onClick={() => void open(url)}>
            {copy('打开飞书授权网页')}
          </Button>
          <div className="feishu-mobile-pair">
            <Button
              disabled={busy}
              onClick={() => void run({ action: 'disconnect', id: account.id })}
            >
              {copy('取消授权')}
            </Button>
            <Button
              icon={<RefreshCw size={15} />}
              loading={busy}
              onClick={() => void run({ action: 'poll', id: account.id })}
            >
              {copy('检查状态')}
            </Button>
          </div>
        </>
      )}
      {account?.phase === 'registered' && (
        <>
          <p>{copy('已登记应用，尚未取得账号授权。可重试或取消本次连接。')}</p>
          <div className="feishu-mobile-pair">
            <Button
              disabled={busy}
              onClick={() => void run({ action: 'disconnect', id: account.id })}
            >
              {copy('取消授权')}
            </Button>
            <Button
              type="primary"
              loading={busy}
              onClick={() => void run({ action: 'poll', id: account.id })}
            >
              {copy('继续授权')}
            </Button>
          </div>
        </>
      )}
      {account?.phase === 'expired' && (
        <>
          <StatusNotice tone="warning">{copy('飞书授权已过期，请重新连接。')}</StatusNotice>
          <Button
            disabled={busy}
            onClick={() => void run({ action: 'disconnect', id: account.id })}
          >
            {copy('重新连接')}
          </Button>
        </>
      )}
      {account?.phase === 'connected' && (
        <>
          <div className="feishu-mobile-header">
            <h3>
              <bdi>{account.label || copy('飞书账号')}</bdi>
            </h3>
            <ConfirmActionButton
              type="link"
              mobileSheet
              disabled={busy}
              confirmTitle={copy('断开飞书连接？')}
              confirmContent={copy('将移除此设备的飞书凭据。其他设备和飞书端授权保持不变。')}
              onConfirm={() => run({ action: 'disconnect', id: account.id })}
            >
              {copy('断开连接')}
            </ConfirmActionButton>
          </div>
          {account.groups?.length ? (
            <p>
              {copy('会话已获准读取')} · {account.groups.map((g) => labels[g]).join(' · ')}
            </p>
          ) : null}
          <div className="feishu-mobile-pair">
            {(account.access === 'tasks' || account.access === 'both') && (
              <Button
                icon={<CheckSquare size={16} />}
                type={tasks ? 'primary' : 'default'}
                disabled={busy}
                onClick={() => void run({ action: 'tasks', id: account.id })}
              >
                {copy('我的飞书任务')}
              </Button>
            )}
            {(account.access === 'calendar' || account.access === 'both') && (
              <Button
                icon={<CalendarDays size={16} />}
                type={calendars ? 'primary' : 'default'}
                disabled={busy}
                onClick={() => void run({ action: 'calendars', id: account.id })}
              >
                {copy('飞书日历')}
              </Button>
            )}
          </div>
          {busy && <p role="status">{copy('正在读取…')}</p>}
          {tasks && (
            <>
              <p>{tasks.items.length ? copy('我负责的未完成任务') : copy('没有未完成的任务')}</p>
              {tasks.items.map((task) => (
                <ListItemButton
                  key={task.guid}
                  variant="detail"
                  onClick={() =>
                    void open(
                      'https://applink.feishu.cn/client/todo/detail?guid=' +
                        encodeURIComponent(task.guid) +
                        '&mode=app'
                    )
                  }
                >
                  <bdi>{task.title || copy('未命名任务')}</bdi>
                  <ChevronRight size={16} />
                </ListItemButton>
              ))}
              {tasks.cursor && (
                <Button
                  disabled={busy}
                  onClick={() =>
                    void run({ action: 'tasks', id: account.id, cursor: tasks.cursor! })
                  }
                >
                  {copy('加载更多')}
                </Button>
              )}
            </>
          )}
          {calendars &&
            (calendars.length ? (
              <>
                <Select
                  aria-label={copy('选择飞书日历')}
                  placeholder={copy('选择飞书日历')}
                  disabled={busy}
                  value={chosen || undefined}
                  onChange={calendar}
                  options={calendars.map(({ title, calendarId }) => ({
                    label: title,
                    value: calendarId
                  }))}
                />
                {offset !== undefined && (
                  <Button
                    disabled={busy}
                    onClick={() => void run({ action: 'calendars', id: account.id, offset })}
                  >
                    {copy('加载更多日历')}
                  </Button>
                )}
                {events && (
                  <>
                    <p>{events.items.length ? copy('未来七天的日程') : copy('未来七天暂无日程')}</p>
                    {events.items.map((event, index) => (
                      <div className="feishu-mobile-event" key={index}>
                        <bdi>{event.title}</bdi>
                        <time dateTime={event.startsAt}>{when(event)}</time>
                      </div>
                    ))}
                    {events.more && <p>{copy('仅显示前 100 项日程')}</p>}
                  </>
                )}
              </>
            ) : (
              <p>{copy('没有可读取的日历')}</p>
            ))}
        </>
      )}
    </div>
  );
}
