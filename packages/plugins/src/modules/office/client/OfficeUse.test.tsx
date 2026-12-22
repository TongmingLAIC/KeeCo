import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useState, useSyncExternalStore } from 'react';
import { SlotSignalContext } from '@keeco/client-ui';
import { apiRequest } from '@keeco/shared/api/client';
import { composeSessionUI } from '@keeco/shared/pluginUI/session';
import {
  ContributionContext,
  SessionContributions
} from '@keeco/shared/pluginUI/sessionExtensions';
import { PluginWorkspaceSurface, type PluginWorkspaceTab } from '@keeco/shared/pluginUI/workspace';
import { OfficeUse } from './OfficeUse';
import { invokeOffice } from './api/office';

vi.mock('@keeco/shared/api/client', () => ({ apiRequest: vi.fn() }));
vi.mock('./api/office', () => ({ invokeOffice: vi.fn() }));
vi.mock('./OfficePreview', () => ({
  useOfficePreview: () => ({ officeWorkspaceAvailable: true })
}));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.useRealTimers();
});

it('opens once for the first saved revision, then refreshes content and style in place', async () => {
  vi.useFakeTimers({ toFake: ['performance', 'requestAnimationFrame', 'cancelAnimationFrame'] });
  const owner = { scopeKey: 'scope', sessionId: 'session' };
  const bus = new SessionContributions(owner);
  const attach = vi.fn();
  const signal = new AbortController().signal;
  const write = { documentId: 'doc', runId: 'run', startedAt: Date.now(), name: '验收.docx' };
  let head = { ...write, status: 'writing', version: 2 };
  const documents = { other: undefined as typeof head | undefined };
  let showNext!: () => void;
  const nextRevision = new Promise<void>((resolve) => {
    showNext = resolve;
  });
  vi.mocked(apiRequest).mockImplementation(async () => ({
    writes: documents.other ? [documents.other, head] : [head]
  }));
  vi.mocked(invokeOffice).mockImplementation(async (_operation, input) => {
    const version = Number(input.targetVersion);
    if (version === 3) await nextRevision;
    const text = version === 2 ? '完成' : '完成第一轮验收';
    const format = version === 2 ? {} : { bold: true };
    return {
      documentId: 'doc',
      version,
      digest: `digest-${version}`,
      format: 'docx',
      result: {
        inspect: {
          kind: 'docx',
          blocks: [{ blockId: 'p1', type: 'paragraph', text, format, runs: [{ text, format }] }]
        }
      }
    };
  });
  function Fixture({ activity }: { activity: string }) {
    const [tab, setTab] = useState<PluginWorkspaceTab>();
    const contributions = useSyncExternalStore(bus.subscribe, bus.snapshot);
    return (
      <>
        <SlotSignalContext.Provider value={signal}>
          <ContributionContext.Provider value={bus}>
            <OfficeUse
              {...owner}
              toolActivity={() => activity}
              workspace={{
                active: tab?.key ?? null,
                open: setTab,
                attach: (next, presentation) => {
                  attach(next, presentation);
                  if (presentation === 'foreground') setTab(next);
                },
                hideIfActive() {}
              }}
            />
          </ContributionContext.Provider>
        </SlotSignalContext.Provider>
        {tab && (
          <PluginWorkspaceSurface
            tab={tab}
            contributions={composeSessionUI(contributions).workspace}
          />
        )}
      </>
    );
  }
  const view = render(<Fixture activity="first" />);
  const initial = await screen.findByText('完成');
  expect(screen.getByRole('status').textContent).toContain('智能体接管中');
  expect(screen.getByRole('status').textContent).toContain('正在写入 · 只读');
  expect(screen.queryByRole('button', { name: '打开当前文档' })).toBeNull();
  const viewer = screen.getByRole('region', { name: write.name });
  expect(viewer.hasAttribute('data-writing')).toBe(true);
  const caret = initial.closest('p')?.querySelector('.office-use-caret');
  expect(caret?.getAttribute('aria-hidden')).toBe('true');
  const reader = viewer.querySelector<HTMLDivElement>('.office-snapshot-word')!;
  const readerRect = vi
    .spyOn(reader, 'getBoundingClientRect')
    .mockReturnValue(new DOMRect(0, 0, 500, 400));
  const caretRect = vi
    .spyOn(caret!, 'getBoundingClientRect')
    .mockReturnValue(new DOMRect(0, 800, 4, 16));
  reader.scrollTop = 20;
  fireEvent.scroll(reader);
  fireEvent.click(screen.getByRole('button', { name: '回到写入位置' }));
  expect(reader.scrollTop).toBeGreaterThan(20);
  expect(screen.getByRole('button', { name: '暂停跟随' })).toBeTruthy();
  readerRect.mockRestore();
  caretRect.mockRestore();
  head = { ...head, version: 3 };
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'inspect',
      { documentId: 'doc', targetVersion: 3 },
      undefined,
      expect.anything()
    )
  );
  expect(screen.getByText('完成')).toBeTruthy();
  showNext();
  expect(await screen.findByText('完成第')).toBeTruthy();
  act(() => {
    vi.advanceTimersByTime(250);
  });
  const after = screen.getByText('完成第一轮验收');
  expect(window.getComputedStyle(after).fontWeight).toBe('700');
  expect(screen.getByRole('region', { name: write.name })).toBe(viewer);
  expect(attach).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ title: write.name }),
    'foreground'
  );
  head = { ...head, status: 'finished' };
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('写入完成'));
  expect(viewer.hasAttribute('data-writing')).toBe(false);
  expect(viewer.querySelector('.office-use-caret')).toBeNull();
  expect(screen.getByRole('button', { name: '打开当前文档' })).toBeTruthy();
  documents.other = {
    ...head,
    documentId: 'other',
    name: '成本.xlsx',
    version: 1,
    status: 'writing'
  };
  view.rerender(<Fixture activity="second" />);
  await waitFor(
    () =>
      expect(attach).toHaveBeenLastCalledWith(
        expect.objectContaining({ title: documents.other?.name }),
        'background'
      ),
    { timeout: 2000 }
  );
  expect(screen.getByRole('region', { name: write.name })).toBe(viewer);
});

it('stays dormant until a write, stops on settlement and refreshes only for new activity', async () => {
  vi.useFakeTimers();
  const owner = { scopeKey: 'scope', sessionId: 'session' };
  const write = { documentId: 'doc', runId: 'run', startedAt: 0, name: 'a.docx', version: 1 };
  vi.mocked(apiRequest)
    .mockResolvedValueOnce({ writes: [{ ...write, status: 'writing' }] })
    .mockResolvedValueOnce({ writes: [{ ...write, status: 'finished' }] })
    .mockResolvedValue({ writes: [] });
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  const view = render(<OfficeUse {...owner} />);
  await advance(30_000);
  expect(apiRequest).not.toHaveBeenCalled();

  const active = <OfficeUse {...owner} toolActivity={() => 'write'} />;
  view.rerender(active);
  await advance(199);
  expect(apiRequest).toHaveBeenCalledOnce();
  await advance(1);
  expect(apiRequest).toHaveBeenCalledTimes(2);
  fireEvent(document, new Event('visibilitychange'));
  await advance(30_000);
  expect(apiRequest).toHaveBeenCalledTimes(2);
  view.rerender(<OfficeUse {...owner} toolActivity={() => 'next'} />);
  await advance(30_000);
  expect(apiRequest).toHaveBeenCalledTimes(3);
});

it('recovers an interrupted write after backoff and stays idle after completion', async () => {
  vi.useFakeTimers();
  const write = { documentId: 'doc', runId: 'run', startedAt: 0, name: 'a.docx', version: 1 };
  const read = vi.mocked(apiRequest);
  read.mockResolvedValueOnce({ writes: [{ ...write, status: 'writing' }] });
  read.mockRejectedValue(new Error('offline'));
  render(<OfficeUse scopeKey="scope" sessionId="session" toolActivity={() => 'write'} />);
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  const attempts = read.mock.calls.length;
  await act(() => vi.advanceTimersByTimeAsync(30_000));
  expect(read).toHaveBeenCalledTimes(attempts + 1);
  read.mockResolvedValue({ writes: [{ ...write, status: 'finished' }] });
  fireEvent(window, new Event('online'));
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  fireEvent(window, new Event('online'));
  expect(read).toHaveBeenCalledTimes(attempts + 2);
});
