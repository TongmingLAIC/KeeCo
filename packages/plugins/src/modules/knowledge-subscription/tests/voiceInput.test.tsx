// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The voice box on the knowledge-subscription page, against an OpenAI-compatible
// speech model. The box used to lose what was typed: the list under it opens
// and closes on its own while the person types (it closes when the typed text
// matches no saved voice), and each open or close used to clear the box or save
// it, after which a re-sync from the server overwrote whatever was being typed.

const speechPath = '/api/v1/knowledge-subscription/speech-prefs';
const modelId = 'setup-abc:qwen3-tts-flash';
const api = vi.hoisted(() => ({ get: vi.fn(), command: vi.fn() }));
vi.mock('@keeco/shared/api/client', () => ({
  apiGet: (url: string, init: unknown) => api.get(url, init),
  apiCommand: (url: string, body: unknown) => api.command(url, body)
}));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { accountId: 'owner', tenantId: 'tenant', userId: 'owner' } })
}));
vi.mock('@keeco/shared/auth/subject', () => ({
  authSubjectId: () => 'owner',
  isLocalOwner: () => true
}));
vi.mock('react-router-dom', () => ({
  useNavigate: () => vi.fn(),
  useLocation: () => ({ search: '' }),
  useSearchParams: () => [new URLSearchParams(), vi.fn()]
}));
vi.mock('@keeco/shared/pluginUI/workspaceServices', () => ({
  optionalWorkspaceService: () => ({ useResourceChoices: () => ({ data: undefined }) })
}));
vi.mock('../client/KnowledgeSourceDialog', () => ({ KnowledgeSourceDialog: () => null }));
vi.mock('@keeco/components/advanced/market/PluginDetailLayout', () => ({
  PluginDetailSectionHeading: ({ title }: { title: ReactNode }) => <h2>{title}</h2>
}));
// antd measures its dropdown with ResizeObserver, which jsdom does not provide.
class ResizeObserverStub implements ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal('ResizeObserver', ResizeObserverStub);
const { KnowledgePlanManager } = await import('../client/KnowledgeSubscriptionPlans');

type Saved = { voice: string; verified: boolean; lastUsedAt?: number };
const SAVED: Saved[] = [
  { voice: 'Cherry', verified: true, lastUsedAt: 2 },
  { voice: 'Ethan', verified: true, lastUsedAt: 1 }
];

/** What the page reads before it shows the voice box. Unknown paths answer empty. */
function answer() {
  api.get.mockImplementation(async (url: string) => {
    if (url === speechPath)
      return { provider: 'gateway-tts', modelId, voice: SAVED[0]!.voice, voices: SAVED };
    if (url.endsWith('/speech-defaults'))
      return { provider: 'gateway-tts', modelId, voice: SAVED[0]!.voice };
    if (url.endsWith('/speech-voices')) return { voices: SAVED };
    if (url.endsWith('/tts-models'))
      return { models: [{ modelId, name: 'Qwen TTS', source: 'catalog' }] };
    if (url.endsWith('/host-settings')) return { cdnHosts: [] };
    if (url.endsWith('/plans')) return { plans: [], videoAvailable: true };
    return {};
  });
  api.command.mockResolvedValue(undefined);
}

async function renderVoiceBox() {
  const view = render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <KnowledgePlanManager />
      </MemoryRouter>
    </QueryClientProvider>
  );
  // The speech section mounts only once the plans report says video is
  // available, and the box fills once the saved voice has arrived.
  await waitFor(() => {
    expect(view.container.querySelector('.knowledge-voice-field input')).not.toBeNull();
  });
  // The saved voice arrives through two queries; give them the same settle
  // time a person would before reading the box.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 800));
  });
  // The section may mount afresh once its data is in; read the node that is
  // in the document now, not the one that was there first.
  const filled = view.container.querySelector('.knowledge-voice-field input') as HTMLInputElement;
  expect(filled.value).toBe('Cherry');
  return filled;
}

/** Types one character at a time, as a person does; paste raises one event. */
function type(box: HTMLElement, text: string) {
  for (const character of text) fireEvent.change(box, { target: { value: box.value + character } });
}

const enter = (box: HTMLElement) => {
  fireEvent.mouseDown(box);
  fireEvent.focus(box);
};
const buttonNamed = (name: string) => screen.getByRole('button', { name });
const saved = (voice: string) => [speechPath, { provider: 'gateway-tts', modelId, voice }];

beforeEach(() => answer());
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('voice box keeps what is typed', () => {
  it('keeps every character typed one at a time, with saved voices to match against', async () => {
    const box = await renderVoiceBox();
    enter(box);
    type(box, 'abc');
    expect(box.value).toBe('abc');
    // Typing alone saves nothing.
    expect(api.command).not.toHaveBeenCalled();
  });

  it('keeps the rest when letters are deleted one at a time', async () => {
    const box = await renderVoiceBox();
    enter(box);
    type(box, 'abcd');
    for (const value of ['abc', 'ab']) fireEvent.change(box, { target: { value } });
    expect(box.value).toBe('ab');
    expect(api.command).not.toHaveBeenCalled();
  });

  it('is not overwritten while the person goes on typing after a save', async () => {
    const box = await renderVoiceBox();
    enter(box);
    type(box, 'ab');
    fireEvent.keyDown(box, { key: 'Enter' });
    type(box, 'c');
    await waitFor(() => expect(api.command).toHaveBeenCalledWith(...saved('ab')));
    // The save answers and the cache refetches; what was typed after it stays.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    expect(box.value).toBe('abc');
  });
});

describe('voice box when the person clicks in and leaves', () => {
  it('clears on click so a new name is easy to type', async () => {
    const box = await renderVoiceBox();
    enter(box);
    expect(box.value).toBe('');
    type(box, 'abc');
    expect(box.value).toBe('abc');
  });

  it('restores the saved voice when nothing was typed and the person clicks elsewhere', async () => {
    const box = await renderVoiceBox();
    enter(box);
    expect(box.value).toBe('');
    fireEvent.blur(box);
    expect(box.value).toBe('Cherry');
    expect(api.command).not.toHaveBeenCalled();
  });

  it('restores the saved voice when everything typed was deleted and the person leaves', async () => {
    const box = await renderVoiceBox();
    enter(box);
    type(box, 'ab');
    fireEvent.change(box, { target: { value: '' } });
    fireEvent.blur(box);
    expect(box.value).toBe('Cherry');
    expect(api.command).not.toHaveBeenCalled();
  });

  it('restores the saved voice when the list closes after the box lost focus', async () => {
    const box = await renderVoiceBox();
    enter(box);
    // The blur finds the edit still open; the list closes a tick later, and
    // that close is what gives the empty edit up.
    type(box, 'ab');
    fireEvent.change(box, { target: { value: '' } });
    fireEvent.blur(box);
    fireEvent.blur(box);
    expect(box.value).toBe('Cherry');
    expect(api.command).not.toHaveBeenCalled();
  });

  it('keeps a typed name in the box when the person clicks elsewhere, saving nothing', async () => {
    const box = await renderVoiceBox();
    enter(box);
    type(box, 'abc');
    fireEvent.blur(box);
    expect(box.value).toBe('abc');
    expect(api.command).not.toHaveBeenCalled();
  });
});

describe('voice box button', () => {
  it('is absent while the box holds the saved voice', async () => {
    await renderVoiceBox();
    expect(screen.queryByRole('button', { name: '切换' })).toBeNull();
    expect(screen.queryByRole('button', { name: '保存并切换' })).toBeNull();
  });

  it('offers to switch when the box holds another saved voice, and switches', async () => {
    const box = await renderVoiceBox();
    enter(box);
    type(box, 'Ethan');
    fireEvent.click(buttonNamed('切换'));
    await waitFor(() => expect(api.command).toHaveBeenCalledWith(...saved('Ethan')));
  });

  it('offers to save and switch when the box holds a name that is not saved yet', async () => {
    const box = await renderVoiceBox();
    enter(box);
    type(box, 'abc');
    fireEvent.click(buttonNamed('保存并切换'));
    await waitFor(() => expect(api.command).toHaveBeenCalledWith(...saved('abc')));
  });

  it('is absent when everything typed was deleted', async () => {
    const box = await renderVoiceBox();
    enter(box);
    type(box, 'ab');
    fireEvent.change(box, { target: { value: '' } });
    expect(screen.queryByRole('button', { name: '保存并切换' })).toBeNull();
  });
});

describe('voice box when a voice is committed', () => {
  it('shows the committed voice from that moment on, never the previous one', async () => {
    const box = await renderVoiceBox();
    enter(box);
    type(box, 'Ethan');
    fireEvent.keyDown(box, { key: 'Enter' });
    // Before the save answers, during it, and after the cache refetches.
    expect(box.value).toBe('Ethan');
    await waitFor(() => expect(api.command).toHaveBeenCalledWith(...saved('Ethan')));
    expect(box.value).toBe('Ethan');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    expect(box.value).toBe('Ethan');
  });

  it('saves nothing when the committed name is the saved voice', async () => {
    const box = await renderVoiceBox();
    enter(box);
    type(box, 'Cherry');
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(api.command).not.toHaveBeenCalled();
    expect(box.value).toBe('Cherry');
  });
});
