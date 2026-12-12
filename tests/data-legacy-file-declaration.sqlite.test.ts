import { expect, it, vi } from 'vitest';
import { historicalFixture } from './helpers/application-permission-dependencies.js';

it.each(['project-file-static', 'project-file-dynamic'] as const)(
  'requires a new Data read for a %s receipt sealed to the project-file capability',
  async (mode) => {
    const f = await historicalFixture(
      async () => ({
        ...(mode === 'project-file-static' ? { declarationBasis: 'static' as const } : {}),
        dependencies: [
          { capability: 'workspace.files.read', arguments: { path: 'reports/input.csv' } }
        ],
        sourceDigest: 'retained source',
        withRead: async (task) => task()
      }),
      true,
      mode
    );
    try {
      const consume = vi.fn(async () => undefined);
      const reader = f.readerFor(async (_run, entries, _signal, _ancestry, scope) => {
        await f.permissions.withApplicationCallDependencies(
          f.accessRun,
          f.parent(entries[0]!, scope!),
          consume
        );
        return [true];
      });
      const read = () => reader.read(f.accessRun, f.source.reference, f.source.digest);
      const records = await f.declarations.list(f.owner.ownerId, 'builtin:assistant');
      const original = records.find((row) => row.callId === f.evidence.callId);
      expect(original?.dependencies?.map((dep) => dep.capability)).toEqual(['project.files.read']);
      await expect(read()).rejects.toThrow('application_dependency_declaration_required');
      expect(consume).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  },
  180_000
);
