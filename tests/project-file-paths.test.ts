import { expect, it, vi } from 'vitest';
import { listProjectFilePaths } from '../packages/session/src/project-file-paths.js';
import type { ProjectFileStore } from '@keeco/plugins/sessions';
const actor = { tenantId: 'tenant', userId: 'user' };
const file = (name: string) => ({ name, kind: 'file' as const, version: null, sizeBytes: null });
const folder = (name: string) => ({ ...file(name), kind: 'directory' as const });
it('indexes unopened nested directories using only authorized listings, then rechecks access', async () => {
  const list = vi.fn<ProjectFileStore['list']>(async (_actor, _project, prefix = '') => ({
    prefix,
    entries:
      prefix === ''
        ? [folder('src'), file('报告.xlsx'), file('../invalid')]
        : prefix === 'src'
          ? [folder('components')]
          : [file('App.tsx')],
    truncated: false
  }));
  const result = await listProjectFilePaths({ list }, actor, 'project');
  expect(result.paths).toEqual(expect.arrayContaining(['报告.xlsx', 'src/components/App.tsx']));
  expect(result.paths).toHaveLength(2);
  expect(result.truncated).toBe(false);
  expect(list.mock.calls.map((call) => call[2])).toEqual(['', 'src', 'src/components', '']);
});
it('does not publish names after access is revoked or a descendant listing fails', async () => {
  const list = vi
    .fn<ProjectFileStore['list']>()
    .mockResolvedValueOnce({ prefix: '', entries: [file('private.ts')], truncated: false })
    .mockRejectedValueOnce(new Error('access revoked'));
  await expect(listProjectFilePaths({ list }, actor, 'project')).rejects.toThrow('access revoked');
});
it('stops canceled scans before listing descendants', async () => {
  const controller = new AbortController();
  const list = vi.fn<ProjectFileStore['list']>(async () => {
    controller.abort();
    return { prefix: '', entries: [folder('src')], truncated: false };
  });
  await expect(
    listProjectFilePaths({ list }, actor, 'project', controller.signal)
  ).rejects.toThrow();
  expect(list).toHaveBeenCalledTimes(1);
});
it('reports directory and traversal bounds instead of claiming a complete index', async () => {
  const list = vi.fn<ProjectFileStore['list']>(async (_actor, _project, prefix = '') => ({
    prefix,
    entries: prefix
      ? [file('one.ts')]
      : Array.from({ length: 2001 }, (_, index) => folder(`dir${index}`)),
    truncated: true
  }));
  const result = await listProjectFilePaths({ list }, actor, 'project');
  expect(result.truncated).toBe(true);
  expect(result.paths.length).toBeLessThanOrEqual(1999);
  expect(list.mock.calls.length).toBeLessThanOrEqual(2001);
});

it('matches file names at any depth and prunes unrelated directories for rooted patterns', async () => {
  const tree = new Map([
    ['', [folder('routes'), folder('test'), file('employees.js')]],
    ['routes', [folder('admin'), file('employees.js')]],
    ['routes/admin', [file('employees.ts')]],
    ['test', [file('acceptance.js'), file('smoke.js')]]
  ]);
  const list = vi.fn<ProjectFileStore['list']>(async (_actor, _project, prefix = '') => ({
    prefix,
    entries: tree.get(prefix)!,
    truncated: false
  }));
  const glob = (pattern: string, limit?: number) =>
    listProjectFilePaths({ list }, actor, 'project', undefined, { pattern, limit });
  expect(await glob('routes/**/employee?.{js,ts}')).toEqual({
    paths: ['routes/admin/employees.ts', 'routes/employees.js'],
    truncated: false
  });
  expect(list.mock.calls.map((call) => call[2])).toEqual(['', 'routes', 'routes/admin', '']);
  expect(await glob('*employee*')).toEqual({
    paths: ['employees.js', 'routes/admin/employees.ts', 'routes/employees.js'],
    truncated: false
  });
  expect(await glob('test/[a-z]*.js', 2)).toEqual({
    paths: ['test/acceptance.js', 'test/smoke.js'],
    truncated: false
  });
  expect(await glob('test/*.js', 1)).toEqual({ paths: ['test/acceptance.js'], truncated: true });
  expect(await glob('absent/**/*.js')).toEqual({ paths: [], truncated: false });
  list.mockClear();
  for (const pattern of ['../*', '/tmp/*', 'C:/tmp/*', 'a\\b', '{a,b}'.repeat(7)]) {
    await expect(glob(pattern)).rejects.toThrow();
  }
  expect(list).not.toHaveBeenCalled();
});
