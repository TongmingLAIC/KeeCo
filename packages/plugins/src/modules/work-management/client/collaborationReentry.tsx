import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { CheckCheck, ChevronRight, History } from 'lucide-react';
import type { MatterReentrySectionView } from '@keeco/shared/api';
import { MatterFactDetails, MatterFactStatus } from './matterFactPresentation';
import './collaborationReentry.css';

/** Changes stay inspectable; opening the disclosure never advances the personal cursor. */
export function CollaborationReentry({
  sections,
  loading,
  error,
  marking,
  hasUnread,
  requiresReadRefresh,
  onMarkViewed
}: {
  sections: MatterReentrySectionView[];
  loading: boolean;
  error?: unknown;
  marking?: boolean;
  hasUnread: boolean;
  requiresReadRefresh?: boolean;
  onMarkViewed?: () => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  if (loading) {
    return (
      <StatusNotice as="p" tone="loading" className="collaboration-reentry-empty">
        {interfaceCopy('正在整理你离开后的变化…')}
      </StatusNotice>
    );
  }
  if (error) {
    return (
      <StatusNotice as="p" tone="warning" className="collaboration-reentry-empty" role="status">
        {interfaceCopy('最近变化暂时无法读取。')}
      </StatusNotice>
    );
  }
  // Current decisions and pending items are rendered once, by MatterFactsBoard.
  const historySections = sections.filter(
    (section) =>
      (section.kind === 'changed' || section.kind === 'artifacts') && section.entries.length
  );
  if (!historySections.length) return null;
  return (
    <section className="collaboration-reentry" aria-label={interfaceCopy('最近变化')}>
      {historySections.map((section) => {
        const changed = section.kind === 'changed';
        const Icon = changed ? History : CheckCheck;
        const entries = [...section.entries].sort((left, right) =>
          typeof left.eventSequence === 'number' && typeof right.eventSequence === 'number'
            ? right.eventSequence - left.eventSequence
            : new Date(right.at).getTime() - new Date(left.at).getTime()
        );
        return (
          <Disclosure
            className="collaboration-reentry-section"
            key={section.kind}
            data-kind={section.kind}
          >
            <Disclosure.Summary>
              <Icon size={15} aria-hidden />
              <strong>
                {changed
                  ? requiresReadRefresh
                    ? interfaceCopy('变更记录')
                    : interfaceCopy('自上次查看以来')
                  : interfaceCopy('当前成果')}
              </strong>
              <span>
                {entries.length}
                {interfaceCopy(' 条记录')}
              </span>
              <ChevronRight size={14} aria-hidden />
            </Disclosure.Summary>
            <div className="collaboration-reentry-content">
              {changed && requiresReadRefresh ? (
                <StatusNotice as="p" tone="warning">
                  {interfaceCopy('此前的阅读进度无法完整还原。请核对这些变更后再标记已读。')}
                </StatusNotice>
              ) : null}
              <ul>
                {entries.map((entry, index) => (
                  <li
                    key={entry.eventId || `${entry.sourceRef}-${entry.at}-${index}`}
                    data-validity={entry.validity}
                  >
                    <div className="collaboration-reentry-title">
                      {entry.validity ? <MatterFactStatus validity={entry.validity} /> : null}
                      <span>{entry.summary}</span>
                    </div>
                    <MatterFactDetails sourceRef={entry.sourceRef} recordedAt={entry.at} />
                  </li>
                ))}
              </ul>
              {changed && hasUnread && onMarkViewed ? (
                <ControlButton htmlType="button" disabled={marking} onClick={onMarkViewed}>
                  {marking ? interfaceCopy('正在记录…') : interfaceCopy('标记已读')}
                </ControlButton>
              ) : null}
            </div>
          </Disclosure>
        );
      })}
    </section>
  );
}
