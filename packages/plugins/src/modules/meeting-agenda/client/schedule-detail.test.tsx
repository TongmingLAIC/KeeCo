import { act, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { App } from 'antd';
import { i18n } from '@keeco/shared/i18n';
import type { AgendaEvent } from '@keeco/contracts';
import { ScheduleDetail } from './schedule-detail';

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
  location: { name: '总部大楼', address: '北京市朝阳区建国路 1 号' }
};

function renderDetail() {
  return render(
    <App>
      <ScheduleDetail
        event={event}
        due={false}
        busy={false}
        canOpenSession={false}
        onClose={() => {}}
        onEdit={() => {}}
        onOpenSession={() => {}}
        onChanged={async () => {}}
      />
    </App>
  );
}

afterEach(async () => {
  await act(() => i18n.changeLanguage('zh-CN'));
});

it('shows the location street address beneath the place name', async () => {
  renderDetail();
  expect(await screen.findByText('总部大楼')).toBeTruthy();
  // The address is a real location field (provider calendars and personal
  // entries carry it) and must not be dropped from the detail view.
  expect(screen.getByText('北京市朝阳区建国路 1 号')).toBeTruthy();
});

it('shows the provider meeting number the event carries', async () => {
  // A provider meeting (e.g. Tencent/Feishu) carries a dial-in meeting number;
  // the detail must surface it so a person can join by number, not only by URL.
  render(
    <App>
      <ScheduleDetail
        event={{ ...event, joinUrl: 'https://meeting.example/join', meetingCode: '123-456-789' }}
        due={false}
        busy={false}
        canOpenSession={false}
        onClose={() => {}}
        onEdit={() => {}}
        onOpenSession={() => {}}
        onChanged={async () => {}}
      />
    </App>
  );
  expect(await screen.findByText(/123-456-789/)).toBeTruthy();
});

it('marks a cancelled event in its detail, as the agenda card does', async () => {
  // The agenda card and list label a cancelled event 已取消; opening its detail
  // must not drop that status and read as if it were still scheduled.
  render(
    <App>
      <ScheduleDetail
        event={{ ...event, status: 'cancelled' }}
        due={false}
        busy={false}
        canOpenSession={false}
        onClose={() => {}}
        onEdit={() => {}}
        onOpenSession={() => {}}
        onChanged={async () => {}}
      />
    </App>
  );
  expect(await screen.findByText('已取消')).toBeTruthy();
});

it('marks a calendar-missing event in its detail, as the agenda card does', async () => {
  // The agenda card labels an event whose calendar was removed 暂不可用; opening
  // its detail must not read as if the event were still reachable.
  render(
    <App>
      <ScheduleDetail
        event={{ ...event, calendarMissing: true }}
        due={false}
        busy={false}
        canOpenSession={false}
        onClose={() => {}}
        onEdit={() => {}}
        onOpenSession={() => {}}
        onChanged={async () => {}}
      />
    </App>
  );
  expect(await screen.findByText('暂不可用')).toBeTruthy();
});

it('shows how the event came to exist, as the agenda card does', async () => {
  // The agenda card labels a hand-entered event 手动整理 and a notification one
  // 来自通知; the detail must not drop how the event was captured.
  render(
    <App>
      <ScheduleDetail
        event={{ ...event, evidence: 'manual' }}
        due={false}
        busy={false}
        canOpenSession={false}
        onClose={() => {}}
        onEdit={() => {}}
        onOpenSession={() => {}}
        onChanged={async () => {}}
      />
    </App>
  );
  expect(await screen.findByText('手动整理')).toBeTruthy();
});
