import { Disclosure } from '@keeco/components/basic/Disclosure';
import { automationSignalSourceLabel, type ScheduledTaskHandoff } from '@keeco/contracts';
import { presentKeeTaskRequirement } from '@keeco/plugins/kee/client/taskRequirement';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { CalendarClock } from 'lucide-react';
import type { JSX } from 'react';
import { legacyScheduledTaskNote } from './scheduledTaskNote';

export type ScheduledTaskView = Partial<ScheduledTaskHandoff>;

function triggerText(task: ScheduledTaskView, language: string): string | undefined {
  const legacy = /^来源 (.+?) 有变化(.*)$/u.exec(task.trigger ?? '');
  const source = task.source ?? legacy?.[1];
  const reason = source
    ? interfaceCopy('{{source}}有更新', {
        source: interfaceCopy(automationSignalSourceLabel(source))
      })
    : task.trigger?.split('（本次 ')[0];
  if (!reason) return undefined;
  const occurrence = task.trigger?.match(/（本次 ([\d-]{10}) ([\d:]{5})，UTC）$/u);
  const at = task.scheduledAt ?? (occurrence ? `${occurrence[1]}T${occurrence[2]}:00Z` : undefined);
  if (at && Number.isFinite(Date.parse(at))) {
    const time = new Intl.DateTimeFormat(language, {
      dateStyle: 'short',
      timeStyle: 'short'
    }).format(new Date(at));
    const scheduleZone = task.trigger?.match(/（本次 [\d-]{10} [\d:]{5}，([^）]+)）$/u)?.[1];
    const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const scheduleReason =
      !source && scheduleZone && scheduleZone !== localZone
        ? `${reason} (${scheduleZone})`
        : reason;
    return interfaceCopy('{{reason}}（本次 {{time}}）', { reason: scheduleReason, time });
  }
  return source ? reason + (legacy?.[2] ?? '') : task.trigger;
}

function referenceLink(link?: string): string | undefined {
  if (!link || /[\\\s]/u.test(link)) return undefined;
  return /^\/(?!\/)|^https?:\/\//iu.test(link) ? link : undefined;
}

export function ScheduledTaskCard({
  task,
  note,
  rejected
}: {
  task: ScheduledTaskView;
  note?: string | undefined;
  rejected?: boolean | undefined;
}): JSX.Element {
  const language = useInterfaceLanguage();
  const reason = triggerText(task, language);
  const { requirement, references = [] } =
    task.requirement === undefined && note ? legacyScheduledTaskNote(note) : task;
  const level =
    task.level === 'remind'
      ? interfaceCopy('提醒')
      : task.level === 'draft'
        ? interfaceCopy('备好')
        : undefined;
  return (
    <article className="sess-task-card" data-rejected={rejected || undefined}>
      <header className="sess-task-card-head">
        <span className="sess-task-card-icon" aria-hidden>
          <CalendarClock size={16} />
        </span>
        <div className="sess-task-card-title">
          <span className="sess-task-card-eyebrow">
            {interfaceCopy('定时任务')} ·{' '}
            {rejected ? interfaceCopy('未执行') : interfaceCopy('已触发')}
          </span>
          <strong>{task.name}</strong>
        </div>
        {level ? <span className="sess-task-card-level">{level}</span> : null}
      </header>
      <dl className="sess-task-card-facts">
        {reason ? (
          <div>
            <dt>{interfaceCopy('触发原因')}</dt>
            <dd>{reason}</dd>
          </div>
        ) : null}
        {task.records === undefined ? null : (
          <div>
            <dt>{interfaceCopy('参考资料')}</dt>
            <dd>{interfaceCopy('{{v0}} 条', { v0: task.records })}</dd>
          </div>
        )}
      </dl>
      {requirement || references.length ? (
        <Disclosure className="sess-task-card-note">
          <Disclosure.Summary>{interfaceCopy('查看任务详情')}</Disclosure.Summary>
          <div className="sess-task-card-material">
            {requirement && (
              <p>
                {interfaceCopy('任务要求')}
                {'\n'}
                {presentKeeTaskRequirement(requirement)}
              </p>
            )}
            {references.length > 0 && (
              <ul aria-label={interfaceCopy('参考资料')}>
                {references.map((reference, index) => {
                  const source = interfaceCopy(automationSignalSourceLabel(reference.source));
                  const href = referenceLink(reference.link);
                  return (
                    <li key={index}>
                      {reference.title && <>{source} · </>}
                      {href ? (
                        <a href={href}>{reference.title || source}</a>
                      ) : (
                        reference.title || source
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </Disclosure>
      ) : null}
    </article>
  );
}
