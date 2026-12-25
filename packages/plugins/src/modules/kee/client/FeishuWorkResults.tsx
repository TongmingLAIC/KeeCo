import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ChevronRight } from 'lucide-react';
import {
  ownerItemQuietAfter,
  type FeishuWorkCard,
  type FeishuWorkCoverage,
  type FeishuWorkFinding
} from '@keeco/contracts';
import {
  Button,
  ConfirmActionButton,
  CopyButton,
  DateTimePicker,
  Disclosure,
  StatusNotice
} from '@keeco/components/basic';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { KeeBadge, KeeCard } from './KeeCard';
import type { FollowAction, WorkCommand, WorkProps } from './FeishuWork';

const settingsPath = '/kee?view=settings&pane=feishu';
const resultsPath = '/kee?view=follow-up';
const levels = {
  urgent: ['立即核实', 'error'],
  today: ['今天处理', 'warning'],
  waiting: ['等待他人', 'neutral'],
  info: ['供参考', 'info'],
  resolved: ['情况已变化', 'success']
} as const;
const states = {
  candidate: '待确认',
  open: '跟进中',
  waiting: '等待回复',
  done: '已完成',
  dismissed: '已忽略'
};

function WorkTime({ at }: { at: string }) {
  const language = useInterfaceLanguage();
  const stamp = Date.parse(at);
  if (!Number.isFinite(stamp)) return null;
  return (
    <time dateTime={at}>
      {new Intl.DateTimeFormat(language, {
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
      }).format(stamp)}
    </time>
  );
}

export function WorkCoverage({ rows }: { rows: FeishuWorkCoverage[] }) {
  return (
    <ul className="kee-card-list kee-feishu-coverage">
      {rows.map((row) => (
        <li key={row.source}>
          <div className="kee-card-meta">
            <strong>
              {row.source === 'INBOX'
                ? copy('收件箱')
                : row.source === 'approvals'
                  ? copy('我的审批')
                  : row.source === 'purchase'
                    ? copy('采购预审')
                    : row.source}
            </strong>
            <span>{copy('读取 {{count}} 条', { count: row.read })}</span>
            {!row.complete && <KeeBadge tone="warning">{copy('覆盖不全')}</KeeBadge>}
            <WorkTime at={row.checkedAt} />
          </div>
          {row.gaps.map((gap) => (
            <p className="kee-card-state" key={gap}>
              {gap}
            </p>
          ))}
        </li>
      ))}
    </ul>
  );
}

function Priority({ finding }: { finding: FeishuWorkFinding }) {
  const [label, tone] = levels[finding.level];
  return <KeeBadge tone={tone}>{copy(label)}</KeeBadge>;
}

export function FindingBody({
  finding,
  separate,
  pending
}: {
  finding: FeishuWorkFinding;
  separate?: (refIndex: number) => void;
  pending?: boolean;
}) {
  const sources = { chat: '群消息', mail: '邮件', approval: '审批' };
  return (
    <div className="kee-feishu-body">
      <p>{finding.summary}</p>
      {finding.reason && (
        <p>
          <strong>{copy('判断依据')}</strong> {finding.reason}
        </p>
      )}
      {finding.dueAt && (
        <p>
          {copy('截止时间')} <WorkTime at={finding.dueAt} />
        </p>
      )}
      {finding.reviewAt && (
        <p>
          {copy('建议复查')} <WorkTime at={finding.reviewAt} />
        </p>
      )}
      {!!finding.gaps.length && (
        <StatusNotice tone="warning">{finding.gaps.join(' · ')}</StatusNotice>
      )}
      {finding.action && (
        <p>
          <strong>{copy('建议下一步')}</strong> {finding.action}
        </p>
      )}
      {!!finding.refs.length && (
        <Disclosure>
          <Disclosure.Summary>
            {copy('查看来源（{{count}}）', { count: finding.refs.length })}
          </Disclosure.Summary>
          <ul className="kee-card-list kee-feishu-coverage">
            {finding.refs.map((ref, refIndex) => (
              <li key={JSON.stringify([ref.source, ref.id, ref.scope])}>
                <div className="kee-card-meta">
                  <span>
                    {copy(sources[ref.source])} · {ref.label}
                  </span>
                  {separate &&
                    finding.key.startsWith('order:') &&
                    finding.level !== 'resolved' &&
                    finding.refs.length > 1 &&
                    ref.source !== 'approval' && (
                      <ConfirmActionButton
                        type="link"
                        size="small"
                        danger={false}
                        disabled={
                          pending || !ref.id.trim() || !ref.label.trim() || !ref.scope.trim()
                        }
                        confirmTitle={copy('解除此来源与当前事项的关联？')}
                        confirmContent={
                          <>
                            {ref.label} · {ref.id}
                            <p>{copy('仅解除本项关联，将重新核对判断，飞书原文保持不变。')}</p>
                          </>
                        }
                        confirmLabel={copy('确认解除')}
                        onConfirm={() => separate(refIndex)}
                      >
                        {copy('解除关联')}
                      </ConfirmActionButton>
                    )}
                </div>
                <small>{[ref.scope, ref.id].filter(Boolean).join(' · ')}</small>
              </li>
            ))}
          </ul>
        </Disclosure>
      )}
      {finding.draft && (
        <Disclosure>
          <Disclosure.Summary>{copy('查看询问文稿')}</Disclosure.Summary>
          <p className="kee-feishu-draft">{finding.draft}</p>
          <div className="kee-card-meta">
            {copy('文稿仅供核对，未发送。')}
            <CopyButton size="small" value={finding.draft}>
              {copy('复制文稿')}
            </CopyButton>
          </div>
        </Disclosure>
      )}
    </div>
  );
}

function FindingActions({
  card,
  send,
  pending
}: Pick<WorkProps, 'send' | 'pending'> & { card: FeishuWorkCard }) {
  const [choice, setChoice] = useState<'later' | 'waiting'>();
  const [when, setWhen] = useState('');
  const [invalid, setInvalid] = useState(false);
  const until = Date.parse(when);
  const valid = !invalid && until > Date.now();
  const act = (action: FollowAction) =>
    send(
      {
        id: card.id,
        revision: card.revision,
        action,
        ...(valid && (action === 'later' || action === 'waiting')
          ? { until: new Date(until).toISOString() }
          : {})
      },
      { onSuccess: () => setChoice(undefined) }
    );
  if (card.state === 'dismissed' || card.state === 'done') return null;
  const canIgnore =
    (card.state === 'open' || card.state === 'waiting') && card.level !== 'resolved';
  if (choice)
    return (
      <div className="kee-feishu-body">
        <div className="kee-card-meta">
          <DateTimePicker
            aria-label={copy('复查时间')}
            placeholder={copy('选择复查时间')}
            value={when || null}
            disabled={pending}
            onChange={setWhen}
            onValidityChange={(valid) => setInvalid(!valid)}
          />
          {Intl.DateTimeFormat().resolvedOptions().timeZone}
        </div>
        {!!when && !valid && (
          <StatusNotice tone="warning" role="alert">
            {copy('请设置未来的时间。')}
          </StatusNotice>
        )}
        {valid && card.dueAt && until >= Date.parse(card.dueAt) && (
          <StatusNotice tone="warning">{copy('这次复查会赶不上截止时间。')}</StatusNotice>
        )}
        <div className="kee-feishu-actions">
          <Button disabled={pending} onClick={() => setChoice(undefined)}>
            {copy('取消')}
          </Button>
          <Button type="primary" loading={pending} disabled={!valid} onClick={() => act(choice)}>
            {copy(choice === 'later' ? '稍后提醒' : '等待回复并复查')}
          </Button>
        </div>
      </div>
    );
  return (
    <>
      <div className="kee-feishu-actions">
        {card.state === 'candidate' && card.level !== 'resolved' && (
          <Button type="primary" disabled={pending} onClick={() => act('track')}>
            {copy('跟进')}
          </Button>
        )}
        {(card.state === 'open' || card.state === 'candidate') && card.level !== 'resolved' && (
          <Button disabled={pending} onClick={() => setChoice('waiting')}>
            {copy('等待他人')}
          </Button>
        )}
        {card.level !== 'resolved' && (
          <Button disabled={pending} onClick={() => setChoice('later')}>
            {copy('稍后提醒')}
          </Button>
        )}
        {canIgnore && (
          <Button disabled={pending} onClick={() => act('ignore')}>
            {copy('忽略本次')}
          </Button>
        )}
        <Button disabled={pending} onClick={() => act('recheck')}>
          {copy('重新核对')}
        </Button>
        {card.state === 'candidate' ? (
          <Button disabled={pending} onClick={() => act('dismiss')}>
            {copy('与我无关')}
          </Button>
        ) : (
          <Button disabled={pending} onClick={() => act('done')}>
            {copy('结束跟进')}
          </Button>
        )}
      </div>
      {canIgnore && (
        <p className="kee-card-state">
          {copy('连续忽略 {{count}} 次后将停止提醒，事项仍可查看。', {
            count: ownerItemQuietAfter
          })}
        </p>
      )}
    </>
  );
}

export function FeishuWorkResults({
  data,
  paused,
  compact,
  response,
  issue,
  send,
  pending
}: WorkProps & { compact: boolean; response: WorkCommand | undefined }) {
  const [params] = useSearchParams();
  const selected = !compact && params.get('finding');
  const detail = selected && data.findings.find((f) => f.id === selected);
  const live = data.findings.filter((f) => f.state !== 'done' && f.state !== 'dismissed');
  const current = live.filter((f) => f.level !== 'resolved');
  const waiting = current.filter((f) => f.state === 'waiting' || f.level === 'waiting').length;
  const decisions = current.filter(
    (f) => f.state !== 'waiting' && (f.level === 'urgent' || f.level === 'today')
  ).length;
  const visible = compact ? current.slice(0, 3) : data.findings;
  const answer = response && 'id' in response && response.id === selected ? response.action : null;
  const confirmations: Partial<Record<WorkCommand['action'], string>> = {
    later: '已设置稍后提醒。',
    dismiss: '已忽略此项。',
    done: '已结束跟进。',
    ignore: '已忽略本次提醒。',
    separate: '已解除此来源与当前事项的关联。'
  };
  const handled = answer && confirmations[answer] ? copy(confirmations[answer]) : null;
  const complete =
    data.coverage.length > 0 && data.coverage.every((row) => row.complete && !row.gaps.length);
  const active = data.enabled && !paused;
  const blocked = !active || !!data.error;
  return (
    <KeeCard
      title={copy('飞书工作')}
      action={
        selected ? (
          <Link to={resultsPath}>{copy('返回列表')}</Link>
        ) : compact && active ? (
          <Link to={resultsPath}>{copy('查看全部')}</Link>
        ) : (
          <Link to={settingsPath}>{copy('管理预读')}</Link>
        )
      }
    >
      {issue}
      {blocked ? (
        <StatusNotice tone="warning">
          {data.error || copy(paused ? '后台运行已暂停' : '飞书预读已暂停')}
          {(compact || selected) && active && <Link to={settingsPath}>{copy('检查设置')}</Link>}
        </StatusNotice>
      ) : (
        <>
          <div className="kee-card-meta">
            {data.running ? (
              copy('正在核对')
            ) : data.checkedAt ? (
              <span>
                {copy('上次检查')} <WorkTime at={data.checkedAt} />
              </span>
            ) : (
              copy('等待首次检查')
            )}
            {!complete && data.checkedAt && (
              <KeeBadge tone="warning">{copy('部分内容未核实')}</KeeBadge>
            )}
          </div>
          {!selected && data.briefAt && (
            <div className="kee-card-meta kee-feishu-brief" role="status">
              <span>
                {copy('晨报更新于')} <WorkTime at={data.briefAt} />
              </span>
              {!!current.length && (
                <span>
                  {copy('当前需处理 {{decisions}} 项，等待回复 {{waiting}} 项', {
                    decisions,
                    waiting
                  })}
                </span>
              )}
            </div>
          )}
          {selected ? (
            detail ? (
              <article className="kee-feishu-body">
                <div className="kee-card-meta">
                  <Priority finding={detail} />
                  <span>{copy(states[detail.state])}</span>
                  <WorkTime at={detail.updatedAt} />
                </div>
                <h3>{detail.title}</h3>
                {handled && <p role="status">{handled}</p>}
                <FindingBody
                  key={'body:' + detail.id + ':' + detail.revision}
                  finding={detail}
                  pending={pending}
                  separate={(refIndex) =>
                    send({ action: 'separate', id: detail.id, revision: detail.revision, refIndex })
                  }
                />
                <FindingActions
                  key={detail.id + ':' + detail.revision}
                  card={detail}
                  send={send}
                  pending={pending}
                />
              </article>
            ) : pending || handled ? (
              <p role="status">{pending ? copy('正在更新') : handled}</p>
            ) : (
              <StatusNotice tone="warning">
                {copy('此项已更新或不可见，请返回列表核对。')}
              </StatusNotice>
            )
          ) : visible.length ? (
            <ul className="kee-card-list">
              {visible.map((card) => (
                <li key={card.id}>
                  <Link
                    className="kee-row-link"
                    to={resultsPath + '&finding=' + encodeURIComponent(card.id)}
                  >
                    <span>{card.title}</span>
                    {!compact && <small>{copy(states[card.state])}</small>}
                    <Priority finding={card} />
                    <ChevronRight size={16} aria-hidden />
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            complete &&
            data.checkedAt &&
            !data.running && (
              <p className="kee-card-state">{copy('本次检查未发现需要你处理的事项。')}</p>
            )
          )}
        </>
      )}
      {!compact && active && (
        <>
          <WorkCoverage rows={data.coverage} />
          <div className="kee-section-footer">
            <Button disabled={pending || data.running} onClick={() => send({ action: 'check' })}>
              {copy('立即检查')}
            </Button>
          </div>
        </>
      )}
    </KeeCard>
  );
}
