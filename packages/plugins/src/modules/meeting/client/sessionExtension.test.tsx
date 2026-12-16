import { act, render, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SlotSignalContext } from '@keeco/client-ui';
import { emptyMeetingDraft } from '@keeco/contracts';
import {
  ContributionContext,
  SessionContributions
} from '@keeco/shared/pluginUI/sessionExtensions';
import { MeetingRuntimeProvider } from './resident';
import { MeetingExtension } from './sessionExtension';

const mocks = vi.hoisted(() => ({
  read: vi.fn(),
  openStore: vi.fn(),
  speech: vi.fn(),
  binding: { acquire: () => () => {} }
}));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { accountId: 'owner', tenantId: 'tenant', id: 'member' } })
}));
vi.mock('./runtime', () => ({ useMeetingUIBinding: () => mocks.binding }));
vi.mock('@keeco/shared/api', () => ({ apiQuery: mocks.read }));
vi.mock('@keeco/plugins/speech/client/api/asrStream', () => ({ fetchSpeechModels: mocks.speech }));
vi.mock('./audioJournal', () => ({
  openMeetingAudioStore: mocks.openStore,
  MeetingAudioJournal: class {
    status = async () => ({ count: 0, blocked: [] });
  }
}));

beforeEach(() => {
  localStorage.clear();
  mocks.openStore.mockResolvedValue({});
  mocks.read.mockResolvedValue({ meeting: null });
  mocks.speech.mockResolvedValue([]);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function session(sessionId?: string, search = '', tool = 'memory.read') {
  const owner = { sessionId, scopeKey: sessionId ?? 'home' };
  const bus = new SessionContributions(owner);
  let closeTab!: () => void;
  function Host() {
    const [active, setActive] = useState<string | null>(null);
    closeTab = () => setActive(null);
    return (
      <MeetingExtension
        {...owner}
        toolActivity={(matches, scope) =>
          scope === 'history' && matches(tool) ? 'call-id' : undefined
        }
        workspace={{
          active,
          open: (tab) => setActive(tab.key),
          hideIfActive: () => setActive(null)
        }}
      />
    );
  }
  const view = render(
    <MemoryRouter initialEntries={['/session/' + (sessionId ?? '') + search]}>
      <SlotSignalContext.Provider value={new AbortController().signal}>
        <ContributionContext.Provider value={bus}>
          <MeetingRuntimeProvider>
            <Host />
          </MeetingRuntimeProvider>
        </ContributionContext.Provider>
      </SlotSignalContext.Provider>
    </MemoryRouter>
  );
  return { ...view, contribution: () => bus.snapshot()[0]!, closeTab };
}

it('keeps the recording action idle on login, ordinary sessions and focus until explicitly opened', async () => {
  const intervals = vi.spyOn(window, 'setInterval');
  const home = session();
  expect(home.contribution().composer?.action?.newSession.query).toEqual({ meeting: '1' });
  home.unmount();
  localStorage.setItem('keeco.meeting.pane.owner.A', 'closed');
  localStorage.setItem('keeco.meeting.pending.other.A.finish', '{}');
  const view = session('A');
  await act(async () => window.dispatchEvent(new Event('focus')));
  expect(view.contribution().overlay).toBeUndefined();
  expect(mocks.read).not.toHaveBeenCalled();
  expect(mocks.openStore).not.toHaveBeenCalled();
  expect(mocks.speech).not.toHaveBeenCalled();
  expect(intervals).not.toHaveBeenCalled();
  act(() => view.contribution().composer?.action?.onOpen?.());
  await waitFor(() => expect(mocks.speech).toHaveBeenCalledOnce());
  expect(mocks.read).toHaveBeenCalledExactlyOnceWith('/api/v1/sessions/A/meeting', { query: {} });
  expect(mocks.openStore).toHaveBeenCalledOnce();
  await act(async () => view.closeTab());
  expect(view.contribution().overlay).toBeUndefined();
  await act(async () => window.dispatchEvent(new Event('focus')));
  expect(mocks.read).toHaveBeenCalledOnce();
  expect(localStorage.getItem('keeco.meeting.pane.owner.A')).toBe('closed');
});

it('restores a confirmed recording without a transcript after closing its pane', async () => {
  mocks.read.mockResolvedValue({
    meeting: { ...emptyMeetingDraft(), id: 'record', sessionId: 'A', status: 'paused' }
  });
  const view = session('A', '?meeting=1');
  await waitFor(() => expect(view.contribution().timelineEntries).toHaveLength(1));
  act(() => view.contribution().actions?.[0]?.onExecute());
  view.unmount();
  expect(localStorage.getItem('keeco.meeting.pane.owner.A')).toBe('closed');
  const restored = session('A');
  await waitFor(() => expect(restored.contribution().timelineEntries).toHaveLength(1));
  expect(mocks.read).toHaveBeenCalledTimes(2);
});

it('reopens recovery storage for a pending recording in the current account and session', async () => {
  localStorage.setItem('keeco.meeting.pending.owner.B.audioCapture', 'capture');
  session('B');
  await waitFor(() => expect(mocks.openStore).toHaveBeenCalledOnce());
  expect(mocks.read).toHaveBeenCalledExactlyOnceWith('/api/v1/sessions/B/meeting', { query: {} });
});

it('uses meeting calls already present in session history to restore across devices', async () => {
  session('C', '', 'meeting.notes.update');
  await waitFor(() => expect(mocks.openStore).toHaveBeenCalledOnce());
  expect(mocks.read).toHaveBeenCalledExactlyOnceWith('/api/v1/sessions/C/meeting', { query: {} });
});
