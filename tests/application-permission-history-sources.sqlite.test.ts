import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { historicalFixture } from './helpers/application-permission-dependencies.js';

it.each(['static-file', 'static-metadata'] as const)(
  'authenticates the original complete %s declaration without inventing a dynamic source digest',
  async (mode) => {
    let consumed = false;
    const f = await historicalFixture(
      async () => ({
        declarationBasis: 'static' as const,
        dependencies:
          mode === 'static-file'
            ? [{ capability: 'workspace.files.read', arguments: { path: 'reports/input.csv' } }]
            : [],
        sourceDigest: createHash('sha256').update(mode).digest('hex'),
        withRead: async (task) => task()
      }),
      true,
      mode
    );
    try {
      const [original] = await f.declarations.list(f.owner.ownerId, 'builtin:assistant');
      expect(original?.dependencySourceDigest).toBeUndefined();
      const reader = f.readerFor(async (_run, entries, _signal, _ancestry, scope) => {
        await f.permissions.withApplicationCallDependencies(
          f.accessRun,
          f.parent(entries[0]!, scope!),
          async () => {
            consumed = true;
          }
        );
        return [true];
      });
      await expect(reader.read(f.accessRun, f.source.reference, f.source.digest)).resolves.toEqual(
        f.source
      );
      expect(consumed).toBe(true);
      expect(await f.declarations.list(f.owner.ownerId, 'builtin:assistant')).toEqual([original]);
    } finally {
      await f.close();
    }
  },
  60000
);

it.each(['legacy-dynamic', 'missing-static', 'dynamic'] as const)(
  'does not reinterpret %s declarations as a complete static proof',
  async (mode) => {
    let consumed = false;
    const f = await historicalFixture(
      async () => ({
        ...(mode !== 'legacy-dynamic' ? { declarationBasis: 'static' as const } : {}),
        dependencies:
          mode === 'missing-static'
            ? [{ capability: 'workspace.files.read', arguments: { path: 'reports/input.csv' } }]
            : [],
        sourceDigest: 'retained source',
        withRead: async (task) => task()
      }),
      true,
      mode
    );
    try {
      const reader = f.readerFor(async (_run, entries, _signal, _ancestry, scope) => {
        await f.permissions.withApplicationCallDependencies(
          f.accessRun,
          f.parent(entries[0]!, scope!),
          async () => {
            consumed = true;
          }
        );
        return [true];
      });
      await expect(reader.read(f.accessRun, f.source.reference, f.source.digest)).rejects.toThrow(
        'application_dependency_declaration_required'
      );
      expect(consumed).toBe(false);
    } finally {
      await f.close();
    }
  },
  60000
);

it.each(['omit', 'replace', 'extend'] as const)(
  'refuses a static historical selector that tries to %s the original path',
  async (change) => {
    const f = await historicalFixture(
      async () => ({
        declarationBasis: 'static' as const,
        dependencies:
          change === 'omit'
            ? []
            : [
                {
                  capability: 'workspace.files.read',
                  arguments: {
                    path: change === 'replace' ? 'reports/other.csv' : 'reports/input.csv'
                  }
                },
                ...(change === 'extend'
                  ? [
                      {
                        capability: 'workspace.files.read',
                        arguments: { path: 'reports/other.csv' }
                      }
                    ]
                  : [])
              ],
        sourceDigest: 'retained source',
        withRead: async (task) => task()
      }),
      true,
      'static-file'
    );
    let consumed = false;
    try {
      const reader = f.readerFor(async (_run, entries, _signal, _ancestry, scope) => {
        await f.permissions.withApplicationCallDependencies(
          f.accessRun,
          f.parent(entries[0]!, scope!),
          async () => {
            consumed = true;
          }
        );
        return [true];
      });
      await expect(reader.read(f.accessRun, f.source.reference, f.source.digest)).rejects.toThrow(
        'application_dependency_declaration_required'
      );
      expect(consumed).toBe(false);
    } finally {
      await f.close();
    }
  },
  60000
);

it('passes only the authenticated original declaration source shape to the historical selector', async () => {
  let selected: unknown;
  const f = await historicalFixture(async (...args) => {
    selected = (args as unknown[])[6];
    return {
      dependencies: [
        { capability: 'workspace.files.read', arguments: { path: 'reports/input.csv' } }
      ],
      sourceDigest: 'retained source',
      withRead: async (task) => task()
    };
  });
  try {
    const [original] = await f.declarations.list(f.owner.ownerId, 'builtin:assistant');
    const reader = f.readerFor(async (_run, entries, _signal, _ancestry, scope) => {
      await f.permissions.withApplicationCallDependencies(
        f.accessRun,
        f.parent(entries[0]!, scope!),
        async () => {}
      );
      return [true];
    });
    await reader.read(f.accessRun, f.source.reference, f.source.digest);
    expect(selected).toEqual({ dependencySourceDigest: original!.dependencySourceDigest });
    expect(Object.isFrozen(selected)).toBe(true);
  } finally {
    await f.close();
  }
}, 60000);
