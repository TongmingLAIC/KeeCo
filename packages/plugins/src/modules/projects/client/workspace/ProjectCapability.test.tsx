import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { apiCommand } from '@keeco/shared/api';
import { ProjectCapability } from './ProjectCapability';
vi.mock('@keeco/shared/api', async (load) => ({
  ...(await load<typeof import('@keeco/shared/api')>()),
  apiCommand: vi.fn()
}));

const origin = 'https://weather.example.com';
const operation = 'weather.today';
const check = {
  ok: true,
  isolated: true,
  problems: [],
  recent: [],
  trials: [],
  project: {
    title: '本地天气',
    version: '1',
    network: [origin],
    cases: [],
    skills: [],
    operations: [
      {
        id: operation,
        title: '天气',
        effect: 'none',
        input: { properties: { city: { type: 'string' } } }
      }
    ]
  }
};
const base = '/api/v1/projects/project-a/capability/';
function Path() {
  const { pathname, search } = useLocation();
  return <output aria-label="location">{pathname + search}</output>;
}
function mount(sessionId?: string) {
  const createSession = vi.fn(async () => ({ sessionId: 'new-session' }));
  render(
    <MemoryRouter>
      <ProjectCapability
        active
        sessionId={sessionId}
        projectId="project-a"
        createSession={createSession}
        ask={vi.fn()}
        openFile={vi.fn()}
      />
      <Path />
    </MemoryRouter>
  );
  return createSession;
}
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it('runs offline by default, saves the exact run and reuses a session after failed activation', async () => {
  const trial = vi
    .fn()
    .mockRejectedValueOnce(new Error('activation failed'))
    .mockResolvedValueOnce({ enabled: true });
  vi.mocked(apiCommand).mockImplementation(async (path, body) => {
    if (path === base + 'check') return check as never;
    if (path === base + 'run')
      return {
        run: {
          id: 'run-a',
          operation,
          ok: true,
          durationMs: 1,
          logs: [],
          http: [],
          output: { temperature: 20 }
        }
      } as never;
    if (path === base + 'save') return { saved: ['tests/weather.yaml'] } as never;
    if (path === base + 'trial') return trial(body);
    throw Error(path);
  });
  const createSession = mount();
  fireEvent.change(await screen.findByLabelText('city'), { target: { value: '上海' } });
  fireEvent.click(screen.getByRole('button', { name: '运行一次' }));
  await screen.findByText('运行成功');
  expect(apiCommand).toHaveBeenCalledWith(
    base + 'run',
    { operation, input: { city: '上海' }, allowedOrigins: [] },
    expect.objectContaining({ signal: expect.anything() })
  );
  fireEvent.change(screen.getByLabelText('用例名称'), { target: { value: '天气' } });
  fireEvent.click(screen.getByRole('button', { name: '存为用例' }));
  await screen.findByText('tests/weather.yaml');
  expect(apiCommand).toHaveBeenCalledWith(base + 'save', { runId: 'run-a', name: '天气' });
  fireEvent.click(screen.getByRole('checkbox', { name: origin }));
  const start = screen.getByRole('button', { name: '在新会话中试用' });
  fireEvent.click(start);
  await screen.findByText('activation failed');
  fireEvent.click(start);
  await waitFor(() =>
    expect(screen.getByLabelText('location').textContent).toBe('/session/new-session?capability=1')
  );
  expect(createSession).toHaveBeenCalledTimes(1);
  expect(trial).toHaveBeenCalledTimes(2);
  expect(trial).toHaveBeenLastCalledWith({
    sessionId: 'new-session',
    enabled: true,
    allowedOrigins: [origin]
  });
});
it('can stop a live trial even when isolation becomes unavailable', async () => {
  vi.mocked(apiCommand)
    .mockResolvedValueOnce({ ...check, isolated: false, trials: ['here'] })
    .mockResolvedValueOnce({ enabled: false })
    .mockResolvedValue(check);
  const createSession = mount('here');
  fireEvent.click(await screen.findByRole('button', { name: '停止试用' }));
  await screen.findByRole('button', { name: '在新会话中试用' });
  expect(apiCommand).toHaveBeenCalledWith(base + 'trial', {
    sessionId: 'here',
    enabled: false,
    allowedOrigins: []
  });
  expect(createSession).not.toHaveBeenCalled();
});
