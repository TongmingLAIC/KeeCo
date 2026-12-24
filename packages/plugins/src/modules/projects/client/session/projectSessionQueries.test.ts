import { expect, it, vi } from 'vitest';
import { createProjectSessionReader } from './projectSessionQueries';
import type { ProjectSessionPage, ProjectSessionQuery } from '@keeco/contracts';

it('coalesces expanded groups and keeps pages, cursors, and denial attached to their original request', async () => {
  const cursor = { id: 'last', updatedAt: '2026-10-29T01:00:00.123456Z' };
  const send = vi.fn(
    async (queries: ProjectSessionQuery[]): Promise<{ pages: ProjectSessionPage[] }> => ({
      pages: queries.map((query) =>
        query.projectIds.includes('denied')
          ? { ok: false, error: { code: 'project_denied', message: '不可访问' } }
          : { ok: true, sessions: [], nextCursor: cursor }
      )
    })
  );
  const read = createProjectSessionReader(send);
  const results = await Promise.allSettled([
    read({ projectIds: ['one', 'same-folder'] }),
    read({ projectIds: ['denied'] }),
    read({ projectIds: ['three'], before: cursor })
  ]);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]![0]).toEqual([
    { projectIds: ['one', 'same-folder'] },
    { projectIds: ['denied'] },
    { projectIds: ['three'], before: cursor }
  ]);
  expect(results[0]).toEqual({
    status: 'fulfilled',
    value: { ok: true, sessions: [], nextCursor: cursor }
  });
  expect(results[1].status).toBe('rejected');
  expect(results[2].status).toBe('fulfilled');
  await read({ projectIds: ['one'] });
  expect(send).toHaveBeenCalledTimes(2); // No cached data survives an identity/permission change.
});
it('bounds each batch by query and project counts and settles all callers on transport failure', async () => {
  const send = vi.fn(async (queries: ProjectSessionQuery[]) => ({
    pages: queries.map(() => ({ ok: true as const, sessions: [] }))
  }));
  const read = createProjectSessionReader(send);
  await Promise.all(
    Array.from({ length: 70 }, (_, index) => read({ projectIds: [`project-${index}`] }))
  );
  expect(send.mock.calls.map(([queries]) => queries.length)).toEqual([32, 32, 6]);
  send.mockClear();
  await Promise.all([
    read({ projectIds: Array.from({ length: 150 }, (_, i) => String(i)) }),
    read({ projectIds: Array.from({ length: 60 }, (_, i) => String(i)) })
  ]);
  expect(send).toHaveBeenCalledTimes(2);
  const fail = createProjectSessionReader(async () => {
    throw new Error('offline');
  });
  const failed = await Promise.allSettled([
    fail({ projectIds: ['one'] }),
    fail({ projectIds: ['two'] })
  ]);
  expect(failed.map((result) => result.status)).toEqual(['rejected', 'rejected']);
});
