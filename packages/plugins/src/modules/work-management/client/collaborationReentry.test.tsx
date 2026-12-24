import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MatterReentrySectionView } from '@keeco/shared/api';
import { CollaborationReentry } from './collaborationReentry';

afterEach(cleanup);

const sections: MatterReentrySectionView[] = [
  {
    kind: 'changed',
    entries: [
      {
        summary: '新测试结果影响方案 B 的一个依赖',
        sourceRef: 'message-12',
        at: '2026-09-08T09:00:00Z',
        validity: 'pending_verification'
      }
    ]
  },
  {
    kind: 'still_effective',
    entries: [
      {
        summary: '发布日期 10/16',
        sourceRef: 'message-3',
        at: '2026-09-01T09:00:00Z',
        validity: 'effective'
      }
    ]
  },
  {
    kind: 'pending_decisions',
    entries: [
      {
        summary: '建议推迟到 10/18',
        sourceRef: 'message-9',
        at: '2026-09-05T09:00:00Z',
        validity: 'candidate'
      }
    ]
  }
];

describe('CollaborationReentry', () => {
  it('orders changes by event sequence and gives non-fact events no invented status', () => {
    render(
      <CollaborationReentry
        sections={[
          {
            kind: 'changed',
            entries: [
              {
                summary: '先记录的结论',
                sourceRef: 'old',
                at: '2026-09-10T09:00:00Z',
                validity: 'effective',
                eventId: 'first',
                eventSequence: 1
              },
              {
                summary: '收到新证据',
                sourceRef: 'new',
                at: '2026-09-09T09:00:00Z',
                validity: '',
                eventId: 'second',
                eventSequence: 2
              }
            ]
          }
        ]}
        loading={false}
        hasUnread
      />
    );
    fireEvent.click(screen.getByText('自上次查看以来'));
    expect(screen.getAllByRole('listitem')[0].textContent).toContain('收到新证据');
    expect(screen.queryByText('状态待核对')).toBeNull();
    expect(screen.getAllByText('已确认')).toHaveLength(1);
  });

  it('explains a legacy cursor without claiming every historical record is new', () => {
    const onMarkViewed = vi.fn();
    render(
      <CollaborationReentry
        sections={sections}
        loading={false}
        hasUnread
        requiresReadRefresh
        onMarkViewed={onMarkViewed}
      />
    );
    expect(screen.queryByText('自上次查看以来')).toBeNull();
    fireEvent.click(screen.getByText('变更记录'));
    expect(
      screen.getByText('此前的阅读进度无法完整还原。请核对这些变更后再标记已读。')
    ).toBeTruthy();
    expect(onMarkViewed).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '标记已读' }));
    expect(onMarkViewed).toHaveBeenCalledOnce();
  });

  it('keeps changes collapsed and leaves current decisions and proposals to the facts board', () => {
    render(<CollaborationReentry sections={sections} loading={false} hasUnread />);
    const disclosure = screen.getByText('自上次查看以来').closest('details');
    expect(disclosure?.open).toBe(false);
    expect(screen.queryByText('发布日期 10/16')).toBeNull();
    expect(screen.queryByText('建议推迟到 10/18')).toBeNull();
    fireEvent.click(screen.getByText('自上次查看以来'));
    expect(disclosure?.open).toBe(true);
    expect(disclosure?.textContent).toContain('新测试结果影响方案 B 的一个依赖');
    expect(disclosure?.textContent).toContain('待核验');
    const provenance = screen.getByText('message-12').closest('details');
    expect(provenance).not.toBe(disclosure);
    expect(provenance?.open).toBe(false);
    fireEvent.click(screen.getByText('来源与时间'));
    expect(provenance?.open).toBe(true);
    expect(provenance?.querySelector('time')?.dateTime).toBe('2026-09-08T09:00:00Z');
  });

  it('offers an explicit read marker that advances only this user cursor', () => {
    const onMarkViewed = vi.fn();
    render(
      <CollaborationReentry
        sections={sections}
        loading={false}
        hasUnread
        onMarkViewed={onMarkViewed}
      />
    );
    expect(onMarkViewed).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('自上次查看以来'));
    expect(onMarkViewed).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '标记已读' }));
    expect(onMarkViewed).toHaveBeenCalledOnce();
  });

  it('hides the marker when nothing is unread and renders nothing when empty', () => {
    const { rerender } = render(
      <CollaborationReentry sections={sections} loading={false} hasUnread={false} />
    );
    expect(screen.queryByRole('button', { name: '标记已读' })).toBeNull();
    rerender(
      <CollaborationReentry sections={sections.slice(1)} loading={false} hasUnread={false} />
    );
    expect(screen.queryByLabelText('最近变化')).toBeNull();
    rerender(<CollaborationReentry sections={[]} loading={false} hasUnread={false} />);
    expect(screen.queryByLabelText('最近变化')).toBeNull();
  });

  it('labels an old decision by its actual standing and preserves current artifacts', () => {
    render(
      <CollaborationReentry
        sections={[
          { kind: 'changed', entries: [{ ...sections[1].entries[0], validity: 'superseded' }] },
          {
            kind: 'artifacts',
            entries: [{ ...sections[1].entries[0], summary: '发布说明第 3 版' }]
          }
        ]}
        loading={false}
        hasUnread
      />
    );
    fireEvent.click(screen.getByText('自上次查看以来'));
    expect(screen.getByText('已被替代')).toBeTruthy();
    expect(screen.queryByText('旧提议')).toBeNull();
    const artifacts = screen.getByText('当前成果').closest('details');
    expect(artifacts?.open).toBe(false);
    fireEvent.click(screen.getByText('当前成果'));
    expect(artifacts?.open).toBe(true);
    expect(artifacts?.textContent).toContain('发布说明第 3 版');
  });
});
