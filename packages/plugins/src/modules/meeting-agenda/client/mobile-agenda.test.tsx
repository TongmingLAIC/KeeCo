import { act, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { App } from 'antd';
import { i18n } from '@keeco/shared/i18n';
import type { AgendaEvent, AgendaSource } from '@keeco/contracts';
import { MobileAgendaList } from './mobile-agenda';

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
  location: { name: '总部大楼' }
};

afterEach(async () => {
  await act(() => i18n.changeLanguage('zh-CN'));
});

it('marks an ended event in the mobile agenda row, matching the desktop list', async () => {
  const ended: AgendaEvent = {
    ...event,
    startsAt: '2020-01-01T02:00:00.000Z',
    endsAt: '2020-01-01T03:00:00.000Z',
    location: undefined
  };
  render(
    <App>
      <MobileAgendaList
        day="2020-01-01"
        today="2020-01-01"
        zone="Asia/Shanghai"
        groups={[['2020-01-01', [{ event: ended }]]]}
        onEvent={() => {}}
        onSources={() => {}}
        onDate={() => {}}
        canRead={false}
        filter="all"
        sources={[]}
        failed={false}
        onFilter={() => {}}
        span={1}
        loading={false}
      />
    </App>
  );
  // The desktop agenda list marks an ended event with "已结束" (page.tsx);
  // the mobile row must not present a past event as upcoming.
  expect(await screen.findByText('已结束')).toBeTruthy();
});

it('marks a calendar-missing event in the mobile agenda row, as the card and detail do', async () => {
  const missing: AgendaEvent = { ...event, calendarMissing: true, location: undefined };
  render(
    <App>
      <MobileAgendaList
        day="2026-12-20"
        today="2026-12-20"
        zone="Asia/Shanghai"
        groups={[['2026-12-20', [{ event: missing }]]]}
        onEvent={() => {}}
        onSources={() => {}}
        onDate={() => {}}
        canRead={false}
        filter="all"
        sources={[]}
        failed={false}
        onFilter={() => {}}
        span={1}
        loading={false}
      />
    </App>
  );
  // The agenda card and the schedule detail label an event whose calendar was
  // removed 暂不可用; the mobile row must not read as if it were still reachable.
  expect(await screen.findByText('暂不可用')).toBeTruthy();
});

it('shows the event end time in the mobile agenda row, matching the desktop list', async () => {
  render(
    <App>
      <MobileAgendaList
        day="2026-12-20"
        today="2026-12-20"
        zone="Asia/Shanghai"
        groups={[['2026-12-20', [{ event }]]]}
        onEvent={() => {}}
        onSources={() => {}}
        onDate={() => {}}
        canRead={false}
        filter="all"
        sources={[]}
        failed={false}
        onFilter={() => {}}
        span={1}
        loading={false}
      />
    </App>
  );
  // The desktop agenda row shows the start and end time (page.tsx:674-675); the
  // mobile row must keep the end time instead of showing only the start.
  // 02:00Z–03:00Z is 10:00–11:00 in Asia/Shanghai.
  expect(await screen.findByText(/10:00/)).toBeTruthy();
  expect(screen.getByText(/11:00/)).toBeTruthy();
});

it('shows the event location in the mobile agenda row, matching the desktop list', async () => {
  render(
    <App>
      <MobileAgendaList
        day="2026-12-20"
        today="2026-12-20"
        zone="Asia/Shanghai"
        groups={[['2026-12-20', [{ event }]]]}
        onEvent={() => {}}
        onSources={() => {}}
        onDate={() => {}}
        canRead={false}
        filter="all"
        sources={[]}
        failed={false}
        onFilter={() => {}}
        span={1}
        loading={false}
      />
    </App>
  );
  // The desktop agenda row renders location.name (page.tsx); the mobile row must
  // not silently drop a field the provider carries.
  expect(await screen.findByText('总部大楼')).toBeTruthy();
});

it('shows the participant count in the mobile agenda row, matching the home card', async () => {
  const withPeople: AgendaEvent = {
    ...event,
    participants: ['王工', '李敏', 'Alice']
  };
  render(
    <App>
      <MobileAgendaList
        day="2026-12-20"
        today="2026-12-20"
        zone="Asia/Shanghai"
        groups={[['2026-12-20', [{ event: withPeople }]]]}
        onEvent={() => {}}
        onSources={() => {}}
        onDate={() => {}}
        canRead={false}
        filter="all"
        sources={[]}
        failed={false}
        onFilter={() => {}}
        span={1}
        loading={false}
      />
    </App>
  );
  // The home card and the schedule detail both surface the participants
  // (card.tsx, schedule-detail.tsx); the mobile row must not drop them.
  expect(await screen.findByText(/3 位参与人/)).toBeTruthy();
});

it('shows each event’s calendar source in the mobile agenda row, matching the desktop list', async () => {
  const source: AgendaSource = {
    id: 's1',
    provider: 'feishu',
    label: '团队日历',
    enabled: true,
    connection: 'connected',
    createdAt: '2026-12-01T00:00:00.000Z'
  };
  render(
    <App>
      <MobileAgendaList
        day="2026-12-20"
        today="2026-12-20"
        zone="Asia/Shanghai"
        groups={[['2026-12-20', [{ event }]]]}
        onEvent={() => {}}
        onSources={() => {}}
        onDate={() => {}}
        canRead={false}
        filter="all"
        sources={[source]}
        failed={false}
        onFilter={() => {}}
        span={1}
        loading={false}
      />
    </App>
  );
  // The desktop row names the calendar the event came from (page.tsx); with
  // several sources the phone must not leave every event looking identical.
  expect(await screen.findByText(/团队日历/)).toBeTruthy();
});

it('surfaces a disconnected source on the mobile agenda row, matching the desktop list', async () => {
  const source: AgendaSource = {
    id: 's1',
    provider: 'feishu',
    label: '团队日历',
    enabled: true,
    connection: 'disconnected',
    createdAt: '2026-12-01T00:00:00.000Z'
  };
  render(
    <App>
      <MobileAgendaList
        day="2026-12-20"
        today="2026-12-20"
        zone="Asia/Shanghai"
        groups={[['2026-12-20', [{ event }]]]}
        onEvent={() => {}}
        onSources={() => {}}
        onDate={() => {}}
        canRead={false}
        filter="all"
        sources={[source]}
        failed={false}
        onFilter={() => {}}
        span={1}
        loading={false}
      />
    </App>
  );
  // The desktop row renders AgendaSourceStatus for a disconnected source
  // (page.tsx:696), so the phone must not present its events as if they were
  // still syncing.
  expect(await screen.findByText(/日历来源不可用/)).toBeTruthy();
});
