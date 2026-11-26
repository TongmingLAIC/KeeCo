import { describe, expect, it } from 'vitest';
import {
  collaborationTimeGroupLabel,
  groupCollaborationsByParticipation,
  groupCollaborationsByTime
} from './collaborationHistoryGroups';

// These groups follow the viewer's local calendar day in every runner timezone.
const now = new Date('2026-08-29T16:00:00');

function item(
  id: string,
  updatedAt: string,
  extra: { createdByUserId?: string; participation?: 'initiated' | 'participated' } = {}
) {
  return { id, updatedAt, ...extra };
}

describe('collaborationHistoryGroups', () => {
  it('groups by today, weekday distance, and month', () => {
    expect(collaborationTimeGroupLabel('2026-08-29T01:00:00', now)).toBe('今天');
    expect(collaborationTimeGroupLabel('2026-08-28T23:00:00', now)).toBe('昨天');
    expect(collaborationTimeGroupLabel('2026-08-26T12:00:00', now)).toBe('3天前');
    expect(collaborationTimeGroupLabel('2026-07-12T12:00:00', now)).toBe('2026年7月');
  });

  it('keeps time-group order from the incoming recency list', () => {
    const groups = groupCollaborationsByTime(
      [
        item('today', '2026-08-29T10:00:00'),
        item('yesterday', '2026-08-28T10:00:00'),
        item('today-2', '2026-08-29T08:00:00')
      ],
      now
    );
    expect(groups.map((group) => group.label)).toEqual(['今天', '昨天']);
    expect(groups[0].items.map((entry) => entry.id)).toEqual(['today', 'today-2']);
  });

  it('falls back to creation when a historical update timestamp is unreadable', () => {
    const entry = { id: 'history', updatedAt: 'unknown', createdAt: '2026-08-28T10:00:00' };
    expect(groupCollaborationsByTime([entry], now)).toMatchObject([
      { label: '昨天', items: [entry] }
    ]);
  });

  it('splits initiated and participated, then groups each by time', () => {
    const sections = groupCollaborationsByParticipation(
      [
        item('mine', '2026-08-29T10:00:00', { participation: 'initiated' }),
        item('theirs', '2026-08-28T10:00:00', { createdByUserId: 'other' }),
        item('mine-old', '2026-07-01T10:00:00', { createdByUserId: 'me' })
      ],
      'me',
      now
    );
    expect(sections.map((section) => section.label)).toEqual(['我发起的', '我参与的']);
    expect(sections[0].groups.map((group) => group.label)).toEqual(['今天', '2026年7月']);
    expect(sections[1].groups[0].items.map((entry) => entry.id)).toEqual(['theirs']);
  });
});
