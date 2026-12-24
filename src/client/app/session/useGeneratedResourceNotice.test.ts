import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { initialSessionViewState, type SessionViewState } from './sessionReducer';
import type { SessionItemView } from './types';
import { describeSessionResource } from './sessionApi';
import { useGeneratedResourceNotice } from './useGeneratedResourceNotice';

vi.mock('./sessionApi', () => ({ describeSessionResource: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
const artifact = (resourceId: string, firstSeq: number, versionRef = 'v1'): SessionItemView => ({
  itemId: `${resourceId}:${versionRef}`,
  sessionId: 'session-one',
  kind: 'artifact_version',
  parentItemId: null,
  revision: 1,
  throughCursor: String(firstSeq),
  audience: 'members',
  payload: { resourceId, versionRef, firstSeq: String(firstSeq) }
});
const ready = {
  ...initialSessionViewState,
  status: 'ready',
  session: { id: 'session-one' },
  eventHead: 100
} as SessionViewState;
function setup(state = ready, artifacts: SessionItemView[] = []) {
  const notify = vi.fn().mockResolvedValue(true);
  const isCurrent = vi.fn(() => true);
  const view = renderHook(
    ({ state, artifacts, scope }) =>
      useGeneratedResourceNotice({
        sessionId: 'session-one',
        scope,
        state,
        artifacts,
        onGenerated: notify,
        isCurrent
      }),
    { initialProps: { state, artifacts, scope: 'one' } }
  );
  const update = async (artifacts: SessionItemView[], state = ready, scope = 'one') => {
    await act(async () => view.rerender({ state, artifacts, scope }));
  };
  return { notify, isCurrent, update, ...view };
}

it('does not announce initial history, delayed initial loading, or older pages', async () => {
  const view = setup(initialSessionViewState);
  await view.update([artifact('history', 90)]);
  await view.update([artifact('older', 5), artifact('history', 90)]);
  expect(describeSessionResource).not.toHaveBeenCalled();
  expect(view.notify).not.toHaveBeenCalled();
});

it.each(['docx', 'xlsx', 'pptx'])(
  'notifies about a newly generated %s once and leaves later revisions collapsed',
  async (extension) => {
    vi.mocked(describeSessionResource).mockResolvedValue({
      documentId: 'document',
      name: `report.${extension}`,
      contentLength: 10,
      digest: 'digest'
    });
    const view = setup();
    await view.update([artifact('new', 101)]);
    expect(view.notify).toHaveBeenCalledExactlyOnceWith({
      key: 'office:document',
      title: `report.${extension}`,
      detail: '文档已生成',
      file: { documentId: 'document', name: `report.${extension}` }
    });
    await view.update([artifact('new', 101), artifact('new', 102, 'v2')]);
    expect(view.notify).toHaveBeenCalledTimes(1);
    expect(describeSessionResource).toHaveBeenCalledTimes(1);
  }
);

it.each(['pdf', 'png', 'md', 'html', 'txt'])(
  'does not automatically notify a new %s file',
  async (extension) => {
    vi.mocked(describeSessionResource).mockResolvedValue({
      documentId: 'document',
      name: `report.${extension}`,
      contentLength: 10,
      digest: 'digest'
    });
    const view = setup();
    await view.update([artifact('new', 101)]);
    expect(view.notify).not.toHaveBeenCalled();
  }
);

it.each(['switch', 'revoked', 'unmount'])('ignores delayed metadata after %s', async (reason) => {
  let finish!: (value: Awaited<ReturnType<typeof describeSessionResource>>) => void;
  vi.mocked(describeSessionResource).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  const view = setup();
  await view.update([artifact('new', 101)]);
  if (reason === 'switch') await view.update([], ready, 'two');
  if (reason === 'revoked') await view.update([], { ...ready, connection: 'revoked' });
  if (reason === 'unmount') {
    view.isCurrent.mockReturnValue(false);
    view.unmount();
  }
  await act(async () =>
    finish({ documentId: 'document', name: 'report.docx', contentLength: 10, digest: 'digest' })
  );
  expect(view.notify).not.toHaveBeenCalled();
});
