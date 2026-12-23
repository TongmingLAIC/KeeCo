import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { formatDateTime } from '@keeco/shared/dateTime';
import { useTodoApi } from './TodoApi';
import { TodoResourcePicker } from './TodoResourcePicker';
import { useState, useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { personalFileHref } from '@keeco/shared/domain/personalFileHref';
import { ApiError } from '@keeco/shared/api/errors';
import type { FileEntry } from '@keeco/shared/api/types/files';
import type {
  TodoDetails,
  AgendaSnapshot,
  AgendaEvent,
  ProjectCatalogView
} from '@keeco/contracts';
import { Button, FilePicker, Input, Modal, Select, DateTimePicker } from '@keeco/components/basic';
import {
  apiGet,
  apiCommand,
  createClientIdempotencyKey,
  uploadAgentAttachment,
  downloadAgentAttachment
} from '@keeco/shared/api';

type Links = TodoDetails['links'];
export function TodoLinkList({ links }: { links: Links }) {
  const [error, setError] = useState('');
  const [missing, setMissing] = useState<string>();
  const navigate = useNavigate();
  const { remote } = useTodoApi();
  async function openAttachment(link: Links[number]) {
    setError('');
    if (link.attachmentSource === 'upload' || missing === link.target)
      return downloadAgentAttachment(link.target, link.label);
    // Older links used a single kind for picked catalog entries and uploaded attachments.
    const entry = await apiGet<FileEntry>('/api/v1/files/entry', {
      query: { kind: 'attachment', id: link.target }
    }).catch((reason) => {
      if (!(reason instanceof ApiError) || reason.status !== 404) throw reason;
      setMissing(link.target);
      setError(interfaceCopy('原文件不可用。若曾上传附件，可单独下载上传时的版本。'));
    });
    if (!entry) return;
    if (entry.kind !== 'attachment' || entry.id !== link.target)
      throw new Error(interfaceCopy('来源返回的文件不匹配'));
    await navigate(personalFileHref(entry));
  }
  return (
    <div className="keeco-todo-links">
      {links.map((link, i) =>
        remote && link.kind !== 'url' ? (
          <span key={i}>{link.label}（需在原账号打开）</span>
        ) : link.kind === 'attachment' && link.attachmentSource === 'catalog' ? (
          <Link key={i} to={personalFileHref({ kind: 'attachment', id: link.target })}>
            {link.label} ↗
          </Link>
        ) : link.kind === 'attachment' ? (
          <Button
            key={i}
            onClick={() => void openAttachment(link).catch((e) => setError(e.message))}
          >
            {missing === link.target ? interfaceCopy('下载已上传的附件') + ' · ' : ''}
            {link.label}
          </Button>
        ) : link.kind === 'url' ? (
          <a key={i} href={link.target} target="_blank" rel="noopener noreferrer">
            {link.label} ↗
          </a>
        ) : (
          <Link
            key={i}
            to={
              link.kind === 'calendar'
                ? `/session/agenda?agendaEvent=${encodeURIComponent(link.target)}`
                : link.kind === 'session'
                  ? `/session/${encodeURIComponent(link.target)}`
                  : `/files?fileKind=document&fileId=${encodeURIComponent(link.target)}`
            }
          >
            {link.label} ↗
          </Link>
        )
      )}
      {error && (
        <StatusNotice as="p" tone="error" role="alert">
          {error}
        </StatusNotice>
      )}
    </div>
  );
}
export function TodoLinksEditor({
  value,
  onChange,
  disabled,
  title,
  draftKey
}: {
  value: Links;
  onChange: (value: Links) => void;
  disabled: boolean;
  title: string;
  draftKey: string;
}) {
  const [resources, setResources] = useState(false);
  const [mode, setMode] = useState<'calendar' | 'schedule' | 'url' | null>(null),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const [invalidTimes, setInvalidTimes] = useState<Partial<Record<'start' | 'end', boolean>>>({});
  const [url, setUrl] = useState(''),
    [label, setLabel] = useState(''),
    [start, setStart] = useState(''),
    [end, setEnd] = useState('');
  const client = useQueryClient(),
    calendarKey = ['todo-calendar-command', draftKey];
  const [command, setCommand] = useState<
    { commandKey: string; event: { title: string; startsAt: string; endsAt: string } } | undefined
  >(() => client.getQueryData(calendarKey));
  useEffect(() => {
    client.setQueryData(calendarKey, command ?? null);
  }, [command, client, draftKey]);

  const agenda = useQuery({
    queryKey: ['todo-calendar-picker', draftKey],
    queryFn: () => apiGet<AgendaSnapshot>('/api/v1/meeting-agenda'),
    enabled: mode === 'calendar',
    retry: false
  });
  function add(link: Links[number]) {
    onChange([...value.filter((x) => !(x.kind === link.kind && x.target === link.target)), link]);
    setMode(null);
    setError('');
  }
  async function schedule() {
    if (busy) return;
    if (invalidTimes.start || invalidTimes.end) {
      setError(interfaceCopy('请先修正标记的日期或时间。'));
      return;
    }
    setBusy(true);
    setError('');
    try {
      const payload = command ?? {
        commandKey: createClientIdempotencyKey('todo-calendar'),
        event: {
          title: title.trim(),
          startsAt: new Date(start).toISOString(),
          endsAt: new Date(end).toISOString()
        }
      };
      if (!payload.event.title || payload.event.endsAt <= payload.event.startsAt)
        throw new Error('请填写名称，结束时间须晚于开始时间。');
      setCommand(payload);
      const result = await apiCommand<{ event: AgendaEvent }>('/api/v1/meeting-agenda', {
        action: 'create-personal-event',
        ...payload
      });
      add({ kind: 'calendar', target: result.event.id, label: result.event.title });
      setCommand(undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : '日程保存失败。');
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="keeco-todo-section">
      <h3>关联内容</h3>
      {value.map((link, i) => (
        <div className="keeco-todo-inline" key={i}>
          <span>{link.label}</span>
          <Button
            disabled={disabled}
            aria-label={`移除关联：${link.label}`}
            onClick={() => onChange(value.filter((_, n) => n !== i))}
          >
            移除
          </Button>
        </div>
      ))}
      {resources && (
        <TodoResourcePicker
          onClose={() => setResources(false)}
          onSelect={(link) => {
            add(link);
            setResources(false);
          }}
        />
      )}
      <div className="keeco-todo-link-actions">
        <Button disabled={disabled} onClick={() => setResources(true)}>
          关联资料
        </Button>
        <Button disabled={disabled} onClick={() => setMode('calendar')}>
          关联日程
        </Button>
        <Button
          disabled={disabled}
          onClick={() => {
            setInvalidTimes({});
            setMode('schedule');
          }}
        >
          安排时间
        </Button>
        <Button variant="outlined" disabled={disabled} onClick={() => setMode('url')}>
          添加链接
        </Button>
        <FilePicker
          disabled={disabled || busy}
          aria-label="添加附件"
          onChange={async (e) => {
            const file = e.target.files?.[0];
            if (!file) return;
            setBusy(true);
            setError('');
            try {
              const saved = await uploadAgentAttachment(file);
              add({
                kind: 'attachment',
                attachmentSource: 'upload',
                target: saved.id,
                label: saved.name
              });
            } catch (c) {
              setError(c instanceof Error ? c.message : '附件上传失败。');
            } finally {
              setBusy(false);
              e.target.value = '';
            }
          }}
        />
      </div>
      {busy && (
        <StatusNotice as="p" tone="loading" role="status">
          正在保存…
        </StatusNotice>
      )}
      {error && (
        <StatusNotice as="p" tone="error" role="alert">
          {error}
        </StatusNotice>
      )}
      <Modal
        open={mode !== null}
        title={mode === 'calendar' ? '关联日程' : mode === 'schedule' ? '安排时间' : '添加链接'}
        overlaySize="standard"
        footer={null}
        onCancel={() => !busy && setMode(null)}
      >
        {mode === 'calendar' && (
          <div className="keeco-todo-links">
            {agenda.isPending ? (
              <ContentState busy title={'正在读取日程…'} />
            ) : agenda.isError ? (
              <StatusNotice as="p" tone="error" role="alert">
                日程读取失败或无权访问。<Button onClick={() => void agenda.refetch()}>重试</Button>
              </StatusNotice>
            ) : agenda.data.events.filter((e) => e.status !== 'cancelled').length ? (
              agenda.data.events
                .filter((e) => e.status !== 'cancelled')
                .map((e) => (
                  <Button
                    key={e.id}
                    onClick={() => add({ kind: 'calendar', target: e.id, label: e.title })}
                  >
                    {e.title} {e.startsAt && formatDateTime(e.startsAt)}
                  </Button>
                ))
            ) : (
              <StatusNotice as="p" tone="neutral">
                暂无日程
              </StatusNotice>
            )}
          </div>
        )}
        {mode === 'schedule' && (
          <div className="keeco-todo-form">
            {command && (
              <StatusNotice as="p" tone="neutral" role="status">
                上次日程提交尚未确认：{command.event.title} ·{' '}
                {formatDateTime(command.event.startsAt)}。重试将核对同一请求。
              </StatusNotice>
            )}
            <label>
              开始时间
              <DateTimePicker
                aria-label="开始时间"
                onValidityChange={(valid) =>
                  setInvalidTimes((current) => ({ ...current, start: !valid }))
                }
                value={start}
                disabled={busy || !!command}
                onChange={setStart}
              />
            </label>
            <label>
              结束时间
              <DateTimePicker
                aria-label="结束时间"
                onValidityChange={(valid) =>
                  setInvalidTimes((current) => ({ ...current, end: !valid }))
                }
                value={end}
                disabled={busy || !!command}
                onChange={setEnd}
              />
            </label>
            <p className="keeco-todo-meta">
              {Intl.DateTimeFormat().resolvedOptions().timeZone} ·
              日程独立保存，取消待办不会删除日程。
            </p>
            {error && (
              <StatusNotice as="p" tone="error" role="alert">
                {error}
              </StatusNotice>
            )}
            <Button type="primary" loading={busy} onClick={() => void schedule()}>
              {command ? '重试原日程' : '创建并关联'}
            </Button>
          </div>
        )}
        {mode === 'url' && (
          <form
            className="keeco-todo-form"
            onSubmit={(e) => {
              e.preventDefault();
              try {
                const target = new URL(url);
                if (!['https:', 'http:'].includes(target.protocol)) throw new Error();
                add({ kind: 'url', target: target.href, label: label.trim() || target.hostname });
              } catch {
                setError('请输入有效的 http 或 https 链接。');
              }
            }}
          >
            <label>
              名称
              <Input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={500} />
            </label>
            <label>
              链接
              <Input type="url" required value={url} onChange={(e) => setUrl(e.target.value)} />
            </label>
            {error && (
              <StatusNotice as="p" tone="error" role="alert">
                {error}
              </StatusNotice>
            )}
            <Button type="primary" htmlType="submit">
              关联
            </Button>
          </form>
        )}
      </Modal>
    </section>
  );
}
export function TodoPeople({
  identity,
  value,
  onChange,
  disabled
}: {
  identity: string;
  value: TodoDetails['people'];
  onChange: (p: TodoDetails['people']) => void;
  disabled: boolean;
}) {
  const [open, setOpen] = useState(false),
    [search, setSearch] = useState('');
  const query = useQuery({
    queryKey: ['todo-contacts', identity, search],
    queryFn: () =>
      apiGet<{ contacts: { id: string; name: string }[] }>('/api/v1/personal-contacts', {
        query: { query: search }
      }),
    enabled: open,
    retry: false
  });
  return (
    <label>
      关联人员
      <Select
        mode="multiple"
        value={value.map((p) => p.contactId)}
        placeholder="选择人员"
        disabled={disabled}
        onOpenChange={setOpen}
        onSearch={setSearch}
        filterOption={false}
        loading={query.isFetching}
        options={[
          ...value.map((p) => ({ value: p.contactId, label: p.name })),
          ...(query.data?.contacts ?? [])
            .filter((c) => !value.some((p) => p.contactId === c.id))
            .map((c) => ({ value: c.id, label: c.name }))
        ]}
        onChange={(ids) =>
          onChange(
            ids.map((id: string) => ({
              contactId: id,
              name:
                value.find((p) => p.contactId === id)?.name ??
                query.data?.contacts.find((c) => c.id === id)?.name ??
                ''
            }))
          )
        }
      />
      {query.isError && (
        <StatusNotice as="span" tone="error" role="alert">
          通讯录读取失败。<Button onClick={() => void query.refetch()}>重试</Button>
        </StatusNotice>
      )}
      <span className="keeco-todo-meta">仅关联人员，不分享待办或发送通知。</span>
    </label>
  );
}

export function TodoProject({
  identity,
  value,
  onChange,
  disabled
}: {
  identity: string;
  value: string | null;
  onChange: (id: string | null) => void;
  disabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const projects = useQuery({
    queryKey: ['todo-projects', identity],
    queryFn: () => apiGet<ProjectCatalogView>('/api/v1/projects'),
    enabled: !disabled && (open || Boolean(value)),
    retry: false
  });
  return (
    <label>
      项目
      <Select
        allowClear
        disabled={disabled}
        value={value ?? undefined}
        placeholder="选择项目"
        onOpenChange={setOpen}
        loading={projects.isFetching}
        options={(projects.data?.projects ?? []).map((p) => ({ value: p.id, label: p.name }))}
        onChange={(id) => onChange(id ?? null)}
      />
      {projects.isError && (
        <StatusNotice as="span" tone="error" role="alert">
          项目读取失败。<Button onClick={() => void projects.refetch()}>重试</Button>
        </StatusNotice>
      )}
      {projects.data && !projects.data.available && (
        <StatusNotice as="span" tone="warning" role="status">
          {projects.data.unavailableReason === 'identity_unavailable'
            ? interfaceCopy('暂时无法验证项目权限，请检查登录状态。')
            : interfaceCopy('项目暂不可用，请稍后重试。')}
        </StatusNotice>
      )}
    </label>
  );
}
