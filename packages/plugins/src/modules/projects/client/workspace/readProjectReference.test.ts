import { afterEach, expect, it, vi } from 'vitest';
import { listProjectMaterials } from '@keeco/plugins/projects/client/projectApi';
import { invokeOffice } from '@keeco/plugins/documents/client/api/office';
import { readProjectReference } from './readProjectReference';
vi.mock('@keeco/plugins/projects/client/projectApi', () => ({
  listProjectMaterials: vi.fn()
}));
vi.mock('@keeco/plugins/documents/client/api/office', () => ({ invokeOffice: vi.fn() }));
afterEach(() => vi.resetAllMocks());
const material = {
  id: 'reference',
  projectId: 'project',
  kind: 'document' as const,
  documentId: 'document',
  title: '需求.md',
  format: 'markdown',
  pinnedVersion: 2,
  pinnedDigest: `sha256:${'a'.repeat(64)}`,
  lifecycle: 'active' as const,
  source: 'revised' as const,
  currentVersion: 3,
  addedAt: '',
  removedAt: null
};
it('reads the pinned revision through document authorization, including subsequent render targets', async () => {
  vi.mocked(listProjectMaterials).mockResolvedValue({ materials: [material] });
  vi.mocked(invokeOffice).mockResolvedValue({
    documentId: 'document',
    version: 2,
    digest: 'a'.repeat(64)
  });
  await readProjectReference('project', 'reference', 'inspect');
  expect(invokeOffice).toHaveBeenLastCalledWith(
    'inspect',
    {
      documentId: 'document',
      targetVersion: 2
    },
    undefined,
    undefined
  );
  await readProjectReference('project', 'reference', 'render', { slideId: 's1' });
  expect(invokeOffice).toHaveBeenLastCalledWith(
    'render',
    {
      documentId: 'document',
      targetVersion: 2,
      slideId: 's1'
    },
    undefined,
    undefined
  );
  expect(listProjectMaterials).toHaveBeenCalledTimes(2);
});
it.each(['removed', 'missing', 'denied'] as const)(
  'does not read a document when the reference is %s',
  async (failure) => {
    if (failure === 'denied')
      vi.mocked(listProjectMaterials).mockRejectedValue(new Error('无权访问项目'));
    else
      vi.mocked(listProjectMaterials).mockResolvedValue({
        materials: [
          {
            ...material,
            ...(failure === 'removed'
              ? { lifecycle: 'removed' as const }
              : { source: 'missing' as const })
          }
        ]
      });
    await expect(readProjectReference('project', 'reference', 'inspect')).rejects.toThrow();
    expect(invokeOffice).not.toHaveBeenCalled();
  }
);
it.each([{ version: 3 }, { digest: 'b'.repeat(64) }, { documentId: 'other' }])(
  'rejects an unexpected snapshot %o',
  async (mismatch) => {
    vi.mocked(listProjectMaterials).mockResolvedValue({ materials: [material] });
    vi.mocked(invokeOffice).mockResolvedValue({
      documentId: 'document',
      version: 2,
      digest: 'a'.repeat(64),
      ...mismatch
    });
    await expect(readProjectReference('project', 'reference', 'inspect')).rejects.toThrow(
      '版本校验失败'
    );
  }
);

it('cancels the authorized snapshot request when its reference view closes', async () => {
  const controller = new AbortController();
  vi.mocked(listProjectMaterials).mockResolvedValue({ materials: [material] });
  vi.mocked(invokeOffice).mockImplementation(async (_operation, _input, _key, signal) => {
    expect(signal).toBe(controller.signal);
    controller.abort();
    signal?.throwIfAborted();
    throw new Error('expected the request to abort');
  });
  await expect(
    readProjectReference('project', 'reference', 'render', undefined, controller.signal)
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(listProjectMaterials).toHaveBeenCalledWith('project', controller.signal);
});

it('rejects a resolved snapshot when aborted while invokeOffice is in flight', async () => {
  const controller = new AbortController();
  vi.mocked(listProjectMaterials).mockResolvedValue({ materials: [material] });
  vi.mocked(invokeOffice).mockImplementation(async () => {
    controller.abort();
    return {
      documentId: 'document',
      version: 2,
      digest: 'a'.repeat(64)
    };
  });
  await expect(
    readProjectReference('project', 'reference', 'render', undefined, controller.signal)
  ).rejects.toMatchObject({ name: 'AbortError' });
});

it('aborts immediately without calling listProjectMaterials for a pre-aborted signal', async () => {
  await expect(
    readProjectReference('project', 'reference', 'inspect', undefined, AbortSignal.abort())
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(listProjectMaterials).not.toHaveBeenCalled();
  expect(invokeOffice).not.toHaveBeenCalled();
});

it('stops before invokeOffice when aborted while listing project materials', async () => {
  const controller = new AbortController();
  vi.mocked(listProjectMaterials).mockImplementation(async () => {
    controller.abort();
    return { materials: [material] };
  });
  await expect(
    readProjectReference('project', 'reference', 'inspect', undefined, controller.signal)
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(invokeOffice).not.toHaveBeenCalled();
});
