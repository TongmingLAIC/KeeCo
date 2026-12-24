import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { AgendaEventCard } from './card';
import type { AgendaEvent } from '@keeco/contracts';

const event: AgendaEvent = {
  id: 'e1',
  sourceId: 's1',
  externalId: 'x1',
  title: '季度评审',
  startsAt: '2026-12-20T02:00:00.000Z',
  endsAt: '2026-12-20T03:00:00.000Z',
  joinUrl: null,
  status: 'scheduled',
  evidence: 'manual',
  observedAt: '2026-12-18T00:00:00.000Z',
  revisionAt: '2026-12-18T00:00:00.000Z',
  dismissedUntil: null,
  location: { name: '总部大楼' },
  participants: ['王工', '李敏', 'Alice']
};

it('keeps the location and participant count on the row layout, matching the home card', () => {
  render(<AgendaEventCard event={event} providers={[]} layout="row" assertActive={() => {}} />);
  // The home layout (and the agenda list) surface location and participants; the
  // compact row layout used on the todo home must not drop them.
  expect(screen.getByText(/总部大楼/)).toBeTruthy();
  expect(screen.getByText(/3 位参与人/)).toBeTruthy();
});

it('marks an ended event in the home card layout, as the row and list do', () => {
  const ended: AgendaEvent = {
    ...event,
    startsAt: '2020-01-01T02:00:00.000Z',
    endsAt: '2020-01-01T03:00:00.000Z'
  };
  render(<AgendaEventCard event={ended} providers={[]} layout="home" assertActive={() => {}} />);
  // The row, timeline and agenda list layouts label a past event 已结束; the home
  // card used on the desktop home must not present a past event as upcoming.
  expect(screen.getByText('已结束')).toBeTruthy();
});
