import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import { openSqliteStandardPluginStore, StandardPluginService } from '@keeco/plugin-platform';
import { parseManifest } from '@keeco/imports/manifest';
import { registerStandardPluginRoutes } from '../apps/api/src/standard-plugin-import.js';

it('installs five resource kinds as one revision and preserves the old bindings through upgrade and restart', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'keeco-manifest-install-'));
  const filename = join(temporary, 'test.sqlite');
  const actor = { tenantId: newEntityId(), subjectId: newEntityId(), subjectKind: 'user' as const };
  const owner = { kind: 'local-owner' as const, id: newEntityId() };
  const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore());
  const options = { artifacts, authority: { authorize: async () => true } };
  let db = await SqliteDatabase.open(filename);
  let store = await openSqliteStandardPluginStore(db, async () => owner);
  const service = new StandardPluginService(store, options);
  const app = Fastify();
  registerStandardPluginRoutes(app, { service, resolveActor: () => actor });
  const endpoint = '/api/v1/standard-plugins';
  const post = (path: string, payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: endpoint + path, payload });
  const install = (packageId: string, scopeId = actor.subjectId) =>
    post('/installations', {
      packageId,
      scopeKind: 'user',
      scopeId,
      idempotencyKey: 'install-' + packageId + scopeId
    });
  const archive = async (files: Record<string, string>, expectedHeadDigest?: string) => {
    const reply = await post('/imports', {
      format: 'keeco-manifest',
      idempotencyKey: newEntityId(),
      expectedHeadDigest,
      files: Object.entries(files).map(([path, content]) => ({
        path,
        contentBase64: Buffer.from(content).toString('base64')
      }))
    });
    expect(reply.statusCode, reply.body).toBe(200);
    return reply.json().revision;
  };
  try {
    const base = 'docs/integration/examples/feishu';
    const paths = [
      'keeco.yaml',
      'skills/agenda-brief/SKILL.md',
      'skills/extract-action-items/SKILL.md',
      'mcp.json',
      'agents/calendar-assistant.json',
      'workflows/morning-agenda.json'
    ];
    const files = Object.fromEntries(
      await Promise.all(paths.map(async (p) => [p, await readFile(join(base, p), 'utf8')]))
    );
    const first = await archive(files);
    expect(first.originalVersion).toBe('1.0.0');
    expect(first.manifestIndex.members).toHaveLength(7);
    const missing = await install(first.packageId);
    expect(missing.statusCode).toBe(409);
    expect(missing.json().error).toMatchObject({
      reason: 'manifest_dependency_unresolved',
      message: expect.stringContaining('linkeemem')
    });

    const provider = {
      'keeco.yaml': [
        'apiVersion: keeco.dev/v1alpha1\nkind: Plugin\nmetadata: {name: linkeemem, version: 0.1.1}\nspec: {contains: {skills: [linkeemem], mcps: [linkeemem]}}',
        'apiVersion: keeco.dev/v1alpha1\nkind: Skill\nmetadata: {name: linkeemem}\nspec: {path: skills/linkeemem/SKILL.md}',
        'apiVersion: keeco.dev/v1alpha1\nkind: Mcp\nmetadata: {name: linkeemem}\nspec: {path: mcp.json}'
      ].join('\n---\n'),
      'skills/linkeemem/SKILL.md':
        '---\nname: linkeemem\ndescription: Read shared notes\n---\nRead notes.',
      'mcp.json': JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
        mcpServers: { linkeemem: { type: 'streamable-http', url: 'https://example.org/mcp' } }
      })
    };
    const dependency = await archive(provider);
    await install(dependency.packageId, newEntityId());
    expect((await install(first.packageId)).statusCode).toBe(409);
    const installedDependency = (await install(dependency.packageId)).json();
    const installed = await install(first.packageId);
    expect(installed.statusCode, installed.body).toBe(200);
    const row = installed.json();
    expect((await install(first.packageId)).json().id).toBe(row.id);
    const snapshot = await service.inspect(actor, row.id);
    const binding = snapshot.control.manifestBindings![0]!;
    expect(binding.providers.linkeemem).toMatchObject({
      installationId: installedDependency.id,
      digest: dependency.digest,
      version: '0.1.1'
    });
    expect(binding.uses).toContainEqual({
      member: 'Agent/calendar-assistant',
      alias: 'mcps/linkeemem',
      target: 'Mcp/linkeemem',
      dependency: 'linkeemem'
    });
    expect(binding.uses).toContainEqual({
      member: 'Workflow/morning-agenda',
      alias: 'agents/calendar-assistant',
      target: 'Agent/calendar-assistant',
      dependency: null
    });
    expect(
      first.manifestIndex.members.find(
        (m: { key: string }) => m.key === 'Skill/extract-action-items'
      ).owner
    ).toBe('Plugin/meeting-notes');
    expect(row.observedState).toBe('installed_disabled');
    const secondDependency = await archive(
      { ...provider, 'keeco.yaml': provider['keeco.yaml'].replace('0.1.1', '0.1.2') },
      dependency.digest
    );
    await service.upgrade(
      actor,
      installedDependency.id,
      installedDependency.controlVersion,
      secondDependency.packageId
    );
    const next = await archive(
      {
        ...files,
        'keeco.yaml': files['keeco.yaml']!.replace(
          'version: 1.0.0\n  title: 飞书',
          'version: 1.1.0\n  title: 飞书'
        )
      },
      first.digest
    );
    await service.upgrade(actor, row.id, row.controlVersion, next.packageId);
    await db.close();
    db = await SqliteDatabase.open(filename);
    store = await openSqliteStandardPluginStore(db, async () => owner);
    const restored = new StandardPluginService(store, options);
    const reopened = await restored.inspect(actor, row.id);
    expect(reopened.revision.originalVersion).toBe('1.1.0');
    expect(reopened.control.manifestBindings).toHaveLength(2);
    expect(reopened.control.manifestBindings![0]).toEqual(binding);
    expect(reopened.control.manifestBindings![1]!.providers.linkeemem).toMatchObject({
      digest: secondDependency.digest,
      version: '0.1.2'
    });
    const currentDependency = await restored.inspect(actor, installedDependency.id);
    await restored.revoke(
      actor,
      installedDependency.id,
      currentDependency.installation.controlVersion,
      'removed'
    );
    await expect(
      restored.upgrade(actor, row.id, reopened.installation.controlVersion, first.packageId)
    ).rejects.toMatchObject({ reason: 'manifest_dependency_unresolved' });
    expect((await restored.inspect(actor, row.id)).control.manifestBindings).toEqual(
      reopened.control.manifestBindings
    );
    expect(() =>
      parseManifest(
        files['keeco.yaml']!.replace(
          'name: agenda-brief\n',
          'name: agenda-brief\n  version: 1.2.3\n'
        )
      )
    ).toThrow('root resource');
  } finally {
    await app.close();
    await db.close();
    await rm(temporary, { recursive: true, force: true });
  }
});
