import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  BookmarkPlus,
  Check,
  CircleSlash,
  Clock3,
  RotateCcw,
  X,
  type LucideIcon
} from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  ownerItemDue,
  ownerItemQuietAfter,
  type OwnerItem,
  type OwnerItemDetail,
  type OwnerItemKind,
  type OwnerItemPage,
  type OwnerItemUpdate
} from '@keeco/contracts';
import {
  Button,
  DateTimePicker,
  Dropdown,
  Input,
  ListItemButton,
  Segmented,
  Select
} from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { formatAttentionSourceText } from '@keeco/shared/attentionSourceText';
import { apiCommand, apiGet } from '@keeco/shared/api/client';
import { createClientIdempotencyKey } from '@keeco/shared/api/idempotency';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { KeeActionButton, KeeBadge, KeeCard, KeeLoadFailure } from './KeeCard';

const itemsPath = '/api/v1/owner-items';
const kinds: Record<OwnerItemKind, string> = {
  commitment: '我答应的',
  waiting: '等别人',
  decision: '要我决定',
  follow_up: '要跟进',
  reminder: '到时提醒'
};
const live: OwnerItem['state'][] = ['open', 'waiting'];
const filters = [
  { key: 'live', label: '进行中', states: 'candidate,open,waiting' },
  { key: 'closed', label: '已结束', states: 'done,dropped,dismissed,expired' }
] as const;
const stateLabels: Partial<Record<OwnerItem['state'], string>> = {
  done: '已完成',
  dropped: '已放弃',
  dismissed: '没有记下',
  expired: '没有确认'
};
const nextActorLabels: Record<OwnerItem['nextActor'], string> = {
  owner: '轮到你',
  keebot: '等待 Kee',
  other: '等待对方'
};
const eventLabels: Record<OwnerItemDetail['events'][number]['kind'], string> = {
  proposed: '提出',
  reminded: '提醒',
  created: '记下',
  confirmed: '确认',
  updated: '修改',
  responded: '回应提醒',
  closed: '结束',
  reopened: '重新打开',
  expired: '过期'
};
const stateNames: Record<OwnerItem['state'], string> = {
  candidate: '待确认',
  open: '进行中',
  waiting: '等对方',
  done: '已完成',
  dropped: '已放弃',
  dismissed: '没有记下',
  expired: '没有确认'
};

/**
 * The server records why each history event happened; the row's actor and kind
 * alone would hide whether a reminder was deferred or ignored, and which fields
 * an edit touched. Render the recorded detail instead of dropping it.
 */
function eventDetailText(detail: Record<string, unknown>, time: Intl.DateTimeFormat): string {
  if (detail.response === 'later') {
    const until = typeof detail.until === 'string' ? Date.parse(detail.until) : NaN;
    return Number.isFinite(until)
      ? copy('稍后再看 · {{time}}', { time: time.format(until) })
      : copy('稍后再看');
  }
  if (detail.response === 'ignore') return copy('不再提醒');
  if (typeof detail.reason === 'string' && detail.reason.trim()) return detail.reason;
  if (typeof detail.from === 'string' && typeof detail.to === 'string') {
    const from = stateNames[detail.from as OwnerItem['state']] ?? detail.from;
    const to = stateNames[detail.to as OwnerItem['state']] ?? detail.to;
    return copy('{{from}} → {{to}}', { from, to });
  }
  return '';
}

export function useOwnerItems(scope: unknown[], states: string, enabled: boolean) {
  return useQuery({
    queryKey: ['kee-items', ...scope, states],
    queryFn: ({ signal }) => apiGet<OwnerItemPage>(itemsPath, { signal, query: { states } }),
    enabled,
    refetchInterval: 30_000,
    retry: false
  });
}

export function useOwnerItemClock() {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

type OwnerItemChange = { item: OwnerItem } & (
  | Omit<OwnerItemUpdate, 'expectedRevision'>
  | { answer: { response: 'ignore' } | { response: 'later'; until: string } }
);

export function useOwnerItemChange(scope: unknown[]) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ item, ...change }: OwnerItemChange) =>
      'answer' in change
        ? apiCommand<{ item: OwnerItem }>(`${itemsPath}/${encodeURIComponent(item.id)}/respond`, {
            expectedRevision: item.revision,
            ...change.answer
          })
        : apiCommand<{ item: OwnerItem }>(`${itemsPath}/${encodeURIComponent(item.id)}/update`, {
            expectedRevision: item.revision,
            ...change
          }),
    onSettled: () => client.invalidateQueries({ queryKey: ['kee-items', ...scope] })
  });
}

const laterChoices = {
  hour: '1 小时后',
  tomorrow: '明天上午',
  week: '下周一上午'
} as const;

function laterTime(choice: keyof typeof laterChoices) {
  const at = new Date();
  if (choice === 'hour') return new Date(at.getTime() + 3_600_000);
  at.setDate(at.getDate() + (choice === 'tomorrow' ? 1 : (8 - at.getDay()) % 7 || 7));
  at.setHours(9, 0, 0, 0);
  return at;
}

/**
 * The one-step answers an item accepts in its current state. A reminder
 * offers to be ignored; the full list offers to drop the item instead.
 */
export function OwnerItemActions({
  item,
  change,
  reminder = false
}: {
  item: OwnerItem;
  change: ReturnType<typeof useOwnerItemChange>;
  reminder?: boolean;
}) {
  const [laterOpen, setLaterOpen] = useState(false);
  const act = (state: NonNullable<OwnerItemUpdate['state']>, label: string, Icon: LucideIcon) => (
    <KeeActionButton
      label={copy(label)}
      icon={<Icon size={16} aria-hidden />}
      disabled={change.isPending}
      onClick={() => change.mutate({ item, state })}
    />
  );
  return (
    <div className="kee-item-actions" role="group" aria-label={item.title}>
      {item.state === 'candidate' ? (
        <>
          {act('open', '记下', BookmarkPlus)}
          {act('dismissed', '不用记', X)}
        </>
      ) : item.state === 'open' || item.state === 'waiting' ? (
        <>
          {act('done', '完成', Check)}
          <Dropdown
            autoFocus
            open={laterOpen}
            onOpenChange={setLaterOpen}
            trigger={['click']}
            disabled={change.isPending}
            menu={{
              items: (Object.keys(laterChoices) as (keyof typeof laterChoices)[]).map((key) => ({
                key,
                label: copy(laterChoices[key])
              })),
              onClick: ({ key }) =>
                change.mutate({
                  item,
                  answer: {
                    response: 'later',
                    until: laterTime(key as keyof typeof laterChoices).toISOString()
                  }
                })
            }}
          >
            <KeeActionButton
              label={copy('稍后再看')}
              icon={<Clock3 size={16} aria-hidden />}
              aria-haspopup="menu"
              aria-expanded={laterOpen}
              disabled={change.isPending}
            />
          </Dropdown>
          {reminder ? (
            <KeeActionButton
              label={copy('忽略')}
              icon={<X size={16} aria-hidden />}
              disabled={change.isPending}
              onClick={() => change.mutate({ item, answer: { response: 'ignore' } })}
            />
          ) : (
            act('dropped', '放弃', CircleSlash)
          )}
        </>
      ) : item.state === 'done' || item.state === 'dropped' ? (
        act('open', '重新打开', RotateCcw)
      ) : null}
    </div>
  );
}

function ItemHistory({ scope, item }: { scope: unknown[]; item: OwnerItem }) {
  const language = useInterfaceLanguage();
  const time = new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'short' });
  const detail = useQuery({
    queryKey: ['kee-items', ...scope, 'detail', item.id, item.revision],
    queryFn: ({ signal }) =>
      apiGet<{ item: OwnerItemDetail }>(`${itemsPath}/${encodeURIComponent(item.id)}`, { signal }),
    retry: false
  });
  if (detail.isError)
    return <KeeLoadFailure title={copy('经过暂时无法加载')} retry={detail.refetch} />;
  if (!detail.data)
    return (
      <p role="status" className="kee-card-state">
        {copy('正在读取经过')}
      </p>
    );
  return (
    <>
      {detail.data.item.links.length > 0 && (
        <p className="kee-item-links">
          {detail.data.item.links.map((link) => {
            // A conversation item carries "sessionId:sourceInputSeq"; only a
            // conversation has a place to open. Other evidence kinds stay text.
            const sessionId =
              link.targetKind === 'session_item' ? link.targetId.split(':')[0] : undefined;
            return sessionId ? (
              <Link
                key={link.targetKind + link.targetId}
                to={`/session/${encodeURIComponent(sessionId)}`}
              >
                {copy('来自会话')}
              </Link>
            ) : null;
          })}
        </p>
      )}
      <ol className="kee-item-history" aria-label={copy('经过')}>
        {detail.data.item.events.map((event) => {
          const detailText = eventDetailText(event.detail, time);
          return (
            <li key={event.seq}>
              <time dateTime={event.at}>{time.format(new Date(event.at))}</time>
              <span>
                {copy(
                  event.actor === 'owner' ? '你' : event.actor === 'keebot' ? 'KeeBot' : '系统'
                )}
                {' · '}
                {copy(eventLabels[event.kind])}
                {detailText ? ` · ${detailText}` : ''}
              </span>
            </li>
          );
        })}
      </ol>
    </>
  );
}

function AddItem({ scope }: { scope: unknown[] }) {
  const client = useQueryClient();
  const [title, setTitle] = useState('');
  const [kind, setKind] = useState<OwnerItemKind>('commitment');
  const [due, setDue] = useState('');
  const [commandKey, setCommandKey] = useState(() => createClientIdempotencyKey('owner-item'));
  const add = useMutation({
    mutationFn: () =>
      apiCommand<{ item: OwnerItem }>(itemsPath, {
        commandKey,
        kind,
        title,
        nextActor: kind === 'waiting' ? 'other' : 'owner',
        ...(due ? { dueAt: new Date(due).toISOString() } : {})
      }),
    onSuccess: () => {
      setTitle('');
      setDue('');
      setCommandKey(createClientIdempotencyKey('owner-item'));
      return client.invalidateQueries({ queryKey: ['kee-items', ...scope] });
    }
  });
  function submit(event: FormEvent) {
    event.preventDefault();
    if (title.trim()) add.mutate();
  }
  return (
    <form className="kee-item-form" onSubmit={submit}>
      <Input
        aria-label={copy('要跟的事')}
        placeholder={copy('要跟的事，例如：周五前给财务回数字')}
        maxLength={200}
        value={title}
        disabled={add.isPending}
        onChange={(event) => setTitle(event.target.value)}
      />
      <Select
        aria-label={copy('类型')}
        disabled={add.isPending}
        value={kind}
        options={Object.entries(kinds).map(([value, label]) => ({ value, label: copy(label) }))}
        onChange={(value) => setKind(value as OwnerItemKind)}
      />
      <DateTimePicker
        aria-label={copy('截止时间')}
        placeholder={copy('截止时间（可不填）')}
        value={due || null}
        disabled={add.isPending}
        onChange={setDue}
      />
      <Button htmlType="submit" type="primary" loading={add.isPending} disabled={!title.trim()}>
        {copy('记下')}
      </Button>
      {add.isError && (
        <StatusNotice as="span" tone="error">
          {copy('没有记下，请重试。')}
        </StatusNotice>
      )}
    </form>
  );
}

export function KeeItems({ scope, local = false }: { scope: unknown[]; local?: boolean }) {
  const language = useInterfaceLanguage();
  const time = new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'short' });
  const [search, setSearch] = useSearchParams();
  // Inside the main tab the filter and selection stay panel-local: writing the
  // outer session address would steer the conversation route.
  const [panel, setPanel] = useState<{ items?: string; item?: string }>({});
  const filter =
    filters.find(({ key }) => key === (local ? panel.items : search.get('items'))) ?? filters[0];
  const selected = local ? panel.item : search.get('item');
  const list = useOwnerItems(scope, filter.states, true);
  const change = useOwnerItemChange(scope);
  const now = useOwnerItemClock();

  function patch(name: 'items' | 'item', value: string | null) {
    if (local) {
      setPanel((previous) => ({ ...previous, [name]: value ?? undefined }));
      return;
    }
    setSearch(
      (previous) => {
        const next = new URLSearchParams(previous);
        if (value) next.set(name, value);
        else next.delete(name);
        return next;
      },
      { replace: true }
    );
  }

  return (
    <div className="kee-dashboard kee-items">
      <KeeCard title={copy('记一件事')}>
        <AddItem scope={scope} />
      </KeeCard>
      <KeeCard
        title={copy('事项')}
        action={
          <Segmented
            aria-label={copy('事项筛选')}
            value={filter.key}
            options={filters.map(({ key, label }) => ({ value: key, label: copy(label) }))}
            onChange={(key) => patch('items', key === 'live' ? null : key)}
          />
        }
      >
        {change.isError && (
          <StatusNotice tone="error" role="alert">
            {copy('这一项刚刚有变化，没有保存。请再试一次。')}
          </StatusNotice>
        )}
        {list.isError ? (
          <KeeLoadFailure title={copy('事项暂时无法加载')} retry={list.refetch} />
        ) : !list.data ? (
          <p role="status" className="kee-card-state">
            {copy('正在读取事项')}
          </p>
        ) : !list.data.items.length ? (
          <p className="kee-card-state">
            {copy(filter.key === 'live' ? '现在没有在跟的事' : '还没有结束的事项')}
          </p>
        ) : (
          <ul className="kee-card-list">
            {list.data.items.map((item) => {
              const due = ownerItemDue(item, now);
              const overdue =
                live.includes(item.state) && !!item.dueAt && Date.parse(item.dueAt) <= now;
              const open = selected === item.id;
              return (
                <li
                  key={item.id}
                  className="kee-item"
                  data-attention={due ? (overdue ? 'error' : 'warning') : undefined}
                  data-selected={open || undefined}
                >
                  <div className="kee-item-main">
                    <ListItemButton
                      variant="row"
                      className="kee-item-title"
                      aria-expanded={open}
                      onClick={() => patch('item', open ? null : item.id)}
                    >
                      {item.title}
                    </ListItemButton>
                    {item.remindReason && (
                      <p className="kee-item-reason">
                        {formatAttentionSourceText(item.remindReason)}
                      </p>
                    )}
                    {/* What actually happened is durable: a run proposes it and
                        the owner can edit it. Show it rather than dropping it. */}
                    {item.outcome && <p className="kee-item-outcome">{item.outcome}</p>}
                    <div className="kee-card-meta">
                      <KeeBadge tone={item.state === 'candidate' ? 'info' : 'neutral'}>
                        {copy(
                          item.state === 'candidate'
                            ? '要不要记下'
                            : (stateLabels[item.state] ?? kinds[item.kind])
                        )}
                      </KeeBadge>
                      {item.trust !== 'owner' && (
                        <KeeBadge tone="warning">
                          {copy(item.trust === 'member' ? '同事写的' : '外部内容')}
                        </KeeBadge>
                      )}
                      {live.includes(item.state) && (
                        <KeeBadge tone={item.nextActor === 'owner' ? 'info' : 'neutral'}>
                          {copy(nextActorLabels[item.nextActor])}
                        </KeeBadge>
                      )}
                      {live.includes(item.state) && item.remindedAt && (
                        <KeeBadge tone="warning">{copy('待回应提醒')}</KeeBadge>
                      )}
                      {live.includes(item.state) && item.ignored >= ownerItemQuietAfter && (
                        <KeeBadge tone="neutral">{copy('不再提醒')}</KeeBadge>
                      )}
                      {due && (
                        <KeeBadge tone={overdue ? 'error' : 'warning'}>{copy('该看了')}</KeeBadge>
                      )}
                      {item.reviewAt && Date.parse(item.reviewAt) > now && (
                        <time dateTime={item.reviewAt}>
                          {copy('{{time}} 再看', { time: time.format(new Date(item.reviewAt)) })}
                        </time>
                      )}
                      {item.dueAt && (
                        <time dateTime={item.dueAt} data-overdue={overdue || undefined}>
                          {copy(overdue ? '已逾期 · {{time}}' : '截止 {{time}}', {
                            time: time.format(new Date(item.dueAt))
                          })}
                        </time>
                      )}
                      {/* A closed item's own end time; updatedAt changes on every
                          edit, so it cannot stand in for when the item ended. */}
                      {!live.includes(item.state) && item.closedAt && (
                        <time dateTime={item.closedAt}>
                          {copy('结束于 {{time}}', {
                            time: time.format(new Date(item.closedAt))
                          })}
                        </time>
                      )}
                      {/* Without a follow-up, due or end time a row would be
                          undated; surface when it was captured instead. */}
                      {!item.dueAt &&
                        !(item.reviewAt && Date.parse(item.reviewAt) > now) &&
                        !(!live.includes(item.state) && item.closedAt) && (
                          <time dateTime={item.createdAt}>
                            {copy('记下于 {{time}}', {
                              time: time.format(new Date(item.createdAt))
                            })}
                          </time>
                        )}
                    </div>
                  </div>
                  <OwnerItemActions item={item} change={change} />
                  {open && <ItemHistory scope={scope} item={item} />}
                </li>
              );
            })}
          </ul>
        )}
        {list.data?.nextCursor && <p className="kee-card-state">{copy('只显示最近 50 件')}</p>}
      </KeeCard>
    </div>
  );
}
