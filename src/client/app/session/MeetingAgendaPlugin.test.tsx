import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import {
  createMeetingAgendaUI,
  useMeetingAgendaProject,
  MeetingAgendaNavigation,
  MeetingAgendaHandoff,
  MeetingAgendaSurface,
  MeetingAgendaProjectSurface
} from '@keeco/plugins/agenda/client';

const state = vi.hoisted(() => ({
  accountId: 'account-one',
  unavailableFeatures: [] as string[],
  get: vi.fn(),
  command: vi.fn()
}));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({
    user: { accountId: state.accountId, unavailableFeatures: state.unavailableFeatures }
  })
}));
vi.mock('@keeco/shared/api/client', () => ({
  apiGet: (...args: unknown[]) => state.get(...args),
  apiCommand: (...args: unknown[]) => state.command(...args)
}));
afterEach(() => {
  state.get.mockReset();
  state.command.mockReset();
  state.unavailableFeatures = [];
  state.accountId = 'account-one';
});

it('revokes live UI bindings and notifies mounted surfaces when the Cordis plugin is unloaded', async () => {
  const runtime = await createMeetingAgendaUI();
  const update = vi.fn();
  const unsubscribe = runtime.registry.subscribe(update);
  expect(runtime.registry.snapshot()).toBe(true);
  runtime.registry.assertActive();
  await runtime.dispose();
  expect(runtime.registry.snapshot()).toBe(false);
  expect(update).toHaveBeenCalledOnce();
  expect(() => runtime.registry.assertActive()).toThrow('日程插件已停用');
  unsubscribe();
});

it('does not expose unavailable plugin navigation or reuse a prior account availability result', async () => {
  state.get.mockImplementation(async (path: string) =>
    path.endsWith('/project') ? { projectId: null } : { available: true }
  );
  const view = render(
    <MemoryRouter>
      <MeetingAgendaNavigation />
    </MemoryRouter>
  );
  expect((await screen.findByRole('link', { name: '日程' })).getAttribute('href')).toBe(
    '/session/agenda'
  );
  let resolve: (value: { available: boolean }) => void = () => {};
  state.get.mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done;
      })
  );
  state.accountId = 'account-two';
  view.rerender(
    <MemoryRouter>
      <MeetingAgendaNavigation />
    </MemoryRouter>
  );
  expect(screen.queryByRole('link', { name: '日程' })).toBeNull();
  await act(async () => resolve({ available: false }));
  await waitFor(() => expect(state.get).toHaveBeenCalledTimes(4));
  expect(screen.queryByRole('link', { name: '日程' })).toBeNull();
});

it('contributes only to the backend-bound project and does not reuse a prior account binding', async () => {
  state.get.mockResolvedValue({ projectId: 'owned-project' });
  const view = renderHook(({ id, account }) => useMeetingAgendaProject(id, account), {
    initialProps: { id: 'other-project', account: 'account-one' }
  });
  await waitFor(() => expect(state.get).toHaveBeenCalledOnce());
  expect(view.result.current).toBeUndefined();
  view.rerender({ id: 'owned-project', account: 'account-one' });
  await waitFor(() => expect(view.result.current?.key).toBe('agenda'));
  state.get.mockResolvedValue({ projectId: null });
  view.rerender({ id: 'owned-project', account: 'account-two' });
  expect(view.result.current).toBeUndefined();
  await waitFor(() => expect(state.get).toHaveBeenCalledTimes(3));
  expect(view.result.current).toBeUndefined();
});

it('opens the native personal agenda without probing unavailable project bindings', async () => {
  const transport = await import('@keeco/shared/api/mobileNativeTransport');
  const native = vi.spyOn(transport, 'hasMobileNativeCarrier').mockReturnValue(true);
  try {
    state.get.mockResolvedValue({ available: true, meetingSession: false });
    const hook = renderHook(() => useMeetingAgendaProject('project', 'account-one'));
    expect(hook.result.current).toBeUndefined();
    expect(state.get).not.toHaveBeenCalled();
    render(
      <MemoryRouter>
        <MeetingAgendaNavigation />
      </MemoryRouter>
    );
    expect((await screen.findByRole('link', { name: '日程' })).getAttribute('href')).toBe(
      '/session/agenda'
    );
    expect(state.get).toHaveBeenCalledOnce();
    expect(state.get).toHaveBeenCalledWith('/api/v1/meeting-agenda/capability');
  } finally {
    native.mockRestore();
  }
});

it('keeps the project agenda selected when switching its inner tabs', async () => {
  state.get.mockImplementation(async (path: string) => {
    if (path.endsWith('/capability')) return { available: true, manualCreate: true };
    if (path.endsWith('/due')) return { events: [] };
    return { sources: [], events: [] };
  });
  function ProjectLocation() {
    return <output aria-label="项目地址">{useLocation().search}</output>;
  }
  render(
    <MemoryRouter initialEntries={['/projects?project=owned-project&tab=agenda']}>
      <MeetingAgendaProjectSurface />
      <ProjectLocation />
    </MemoryRouter>
  );
  function params() {
    return new URLSearchParams(screen.getByLabelText('项目地址').textContent ?? '');
  }
  fireEvent.click(await screen.findByRole('tab', { name: '日程来源' }));
  expect(params().get('tab')).toBe('agenda');
  expect(screen.getByRole('tab', { name: '日程来源', selected: true })).toBeTruthy();
  fireEvent.click(screen.getByRole('tab', { name: '日程列表' }));
  expect(params().get('tab')).toBe('agenda');
  expect(screen.getByRole('tab', { name: '日程列表', selected: true })).toBeTruthy();
});

it('hides the discovery shortcut once the native project exists', async () => {
  state.get.mockImplementation(async (path: string) =>
    path.endsWith('/project') ? { projectId: 'owned-project' } : { available: true }
  );
  render(
    <MemoryRouter>
      <MeetingAgendaNavigation />
    </MemoryRouter>
  );
  await waitFor(() => expect(state.get).toHaveBeenCalledTimes(2));
  expect(screen.queryByRole('link', { name: '日程' })).toBeNull();
});

const meeting = {
  start: vi.fn(async () => {}),
  audioSource: 'microphone' as const,
  setOpen: vi.fn(),
  recording: false,
  busy: false,
  startError: ''
};

it('does not query or mount agenda contributions when the host has no agenda owner', async () => {
  state.unavailableFeatures = ['meetingAgenda'];
  const view = render(
    <MemoryRouter>
      <MeetingAgendaNavigation />
      <MeetingAgendaHandoff subjectId="account-one" sessionId="session-one" meeting={meeting} />
      <MeetingAgendaProjectSurface />
      <MeetingAgendaSurface />
    </MemoryRouter>
  );
  const hook = renderHook(() => useMeetingAgendaProject('owned-project', 'account-one'));
  await act(async () => {});
  expect(state.get).not.toHaveBeenCalled();
  expect(state.command).not.toHaveBeenCalled();
  expect(hook.result.current).toBeUndefined();
  expect(view.container.textContent).toBe('当前设备不支持日程。');
});

it('preserves a real failure from an installed agenda owner', async () => {
  state.get.mockImplementation(async (path: string) => {
    if (path.endsWith('/capability')) return { meetingSession: true };
    throw new Error('日程来源访问被拒绝');
  });
  render(
    <MemoryRouter>
      <MeetingAgendaHandoff subjectId="account-one" sessionId="session-one" meeting={meeting} />
    </MemoryRouter>
  );
  expect((await screen.findByRole('alert')).textContent).toContain('日程来源访问被拒绝');
  expect(state.get).toHaveBeenCalledWith('/api/v1/meeting-agenda/sessions/session-one');
});

it('does not read a meeting binding when the agenda host only provides personal events', async () => {
  state.get.mockResolvedValue({ available: true, meetingSession: false });
  const view = render(
    <MemoryRouter>
      <MeetingAgendaHandoff subjectId="account-one" sessionId="session-one" meeting={meeting} />
    </MemoryRouter>
  );
  await waitFor(() => expect(state.get).toHaveBeenCalledWith('/api/v1/meeting-agenda/capability'));
  await act(async () => {});
  expect(state.get).toHaveBeenCalledOnce();
  expect(view.container.textContent).toBe('');
});

it('preserves the selected range, calendar and event when opening the native agenda project', async () => {
  state.get.mockResolvedValue({ meetingSession: true });
  state.command.mockResolvedValue({ projectId: 'agenda-project' });
  function ProjectLocation() {
    return <output>{useLocation().search}</output>;
  }
  render(
    <MemoryRouter
      initialEntries={[
        '/session/agenda?week=2026-11-02&day=2026-11-06&span=1&calendar=home&event=notice&tab=sources'
      ]}
    >
      <Routes>
        <Route path="/session/agenda" element={<MeetingAgendaSurface />} />
        <Route path="/session" element={<ProjectLocation />} />
      </Routes>
    </MemoryRouter>
  );
  await waitFor(() =>
    expect(screen.getByRole('status').textContent).toContain('project=agenda-project')
  );
  expect(
    Object.fromEntries(new URLSearchParams(screen.getByRole('status').textContent || ''))
  ).toEqual({
    project: 'agenda-project',
    agendaEvent: 'notice',
    week: '2026-11-02',
    day: '2026-11-06',
    span: '1',
    calendar: 'home',
    tab: 'sources'
  });
});
