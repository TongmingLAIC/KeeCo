import { describe, expect, it } from 'vitest';
import { pgPluginOwner, type PluginOwnerReader } from '@keeco/identity';
import {
  parsePluginPackageMetadata,
  pluginOwnerKey,
  pluginOwnerSchema
} from '../packages/contracts/src/plugin-definition.js';

describe('Bundle/Profile package contracts', () => {
  it('normalizes equivalent metadata and preserves patch order and publisher version', () => {
    const parsed = parsePluginPackageMetadata({
      name: '@example/research',
      version: 'release autumn',
      keeco: { runtime: { schemaVersion: 1, bundle: { patch: ['./base.yml', 'tools.yml'] } } },
      dsh: { bundle: { patch: ['base.yml', 'tools.yml'], listedByDefault: true } }
    });
    expect(parsed.format).toBe('keeco');
    expect(parsed.version).toBe('release autumn');
    expect(parsed.runtime?.bundle?.patch).toEqual(['base.yml', 'tools.yml']);
  });

  it('rejects conflicting assembly declarations instead of choosing a different runtime', () => {
    expect(() =>
      parsePluginPackageMetadata({
        keeco: { runtime: { schemaVersion: 1, bundle: { patch: 'one.yml' } } },
        dsh: { bundle: { patch: 'two.yml' } }
      })
    ).toThrow('keeco.runtime.bundle 与 dsh.bundle 冲突');
  });

  it.each(['../outside.yml', '/absolute.yml', 'a/../outside.yml', 'a\\b.yml', ''])(
    'rejects invalid package path %j',
    (patch) => {
      expect(() => parsePluginPackageMetadata({ dsh: { bundle: { patch } } })).toThrow();
    }
  );

  it('rejects unknown native contracts and duplicate selections', () => {
    expect(() =>
      parsePluginPackageMetadata({
        keeco: { runtime: { schemaVersion: 2, profile: { bundles: [] } } }
      })
    ).toThrow();
    expect(() =>
      parsePluginPackageMetadata({ dsh: { profile: { bundles: ['example', 'example'] } } })
    ).toThrow();
    expect(() =>
      parsePluginPackageMetadata({
        keeco: { runtime: { schemaVersion: 1, profile: { bundles: [] }, executable: true } }
      })
    ).toThrow();
  });

  it('does not interpret unrelated package metadata as an installed plugin', () => {
    expect(parsePluginPackageMetadata({ name: 'ordinary-package', license: 'MIT' })).toEqual({
      name: 'ordinary-package',
      format: 'package'
    });
  });

  it('keeps local and enterprise ownership separate without synthetic tenants', () => {
    const id = '019c6c58-ef00-7000-8000-000000000001';
    expect(pluginOwnerKey({ kind: 'local-owner', id })).not.toBe(
      pluginOwnerKey({ kind: 'enterprise', id })
    );
    expect(pluginOwnerSchema.safeParse({ kind: 'local-owner', id: 'acct:remote' }).success).toBe(
      false
    );
    expect(pluginOwnerSchema.safeParse({ kind: 'account', id: 'acct:remote' }).success).toBe(true);
  });

  it('resolves the reserved bootstrap tenant as the enterprise plugin owner', async () => {
    // Fresh web installs provision their bootstrap account into the reserved
    // config-default tenant (runtime.tenantId, literal 'local'); this is the
    // only sanctioned non-UUID owner id.
    const reader: PluginOwnerReader = {
      async query(sql, values) {
        if (sql.includes('FROM identity_tenants') && values[0] === 'local')
          return { rows: [{ kind: 'organization' }] };
        return { rows: [] };
      }
    };
    expect(await pgPluginOwner(reader, 'local')).toEqual({ kind: 'enterprise', id: 'local' });
    expect(pluginOwnerKey({ kind: 'enterprise', id: 'local' })).toBe('enterprise:local');
  });

  it('keeps the reserved literal out of every other owner kind', () => {
    for (const kind of ['local-owner', 'team', 'platform', 'account'] as const) {
      expect(() => pluginOwnerSchema.parse({ kind, id: 'local' })).toThrow();
    }
    for (const id of ['localhost', 'LOCAL', 'tenant-x', '00000000-0000-4000-8000-000000000000']) {
      expect(() => pluginOwnerSchema.parse({ kind: 'enterprise', id })).toThrow();
    }
  });
});
