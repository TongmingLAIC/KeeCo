import { importManifestPackage } from '@keeco/imports';
import { readHostBundle } from '@keeco/plugins/composition';
import { stringify } from 'yaml';
import { releasePluginDeclaration } from '@keeco/contracts';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { create as tar } from 'tar';
import { expect, it, vi } from 'vitest';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import {
  BundleHostOwner,
  InMemoryPluginPlatformStore,
  StandardPluginService
} from '@keeco/plugin-platform';
import { PackageStore } from '@keeco/harness';
import { HarnessBootstrap } from '@keeco/execution-plane';
import { SafeWebTransport } from '@keeco/websearch';
import { PluginMarketAcquisition } from '../apps/api/src/plugin-market.js';
import { BundleSession } from '../apps/api/src/bundle-session.js';
import { governedNativeExecutorResolver } from '../apps/api/src/cordis-native-executor.js';
import { nativeHostServices } from '../apps/api/src/cordis-native-services.js';
import type { PluginOperationContext } from '@keeco/agent-runtime';

it.each(['dsh', 'keeco'])(
  'imports a %s Bundle through a market index and activates its declared tool after registry shutdown',
  async (format) => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-market-test-'));
    let origin = '';
    const declaration = {
      specVersion: '1.1',
      purpose: 'content',
      displayName: 'Market answer',
      summary: 'Answer tool',
      capabilities: [
        {
          kind: 'tool',
          id: 'market_answer',
          entry: 'fixture',
          version: '1.0.0',
          title: 'Answer',
          description: 'Answer',
          input: { type: 'object', properties: {} },
          output: { type: 'number' },
          effect: 'external-unknown',
          permissions: []
        }
      ]
    };
    const manifests = [
      {
        name: 'fixture-dsh-bundle',
        version: '1.0.0',
        type: 'module',
        exports: './index.js',
        dependencies: {
          ...(format === 'dsh'
            ? { '@deepseek-ai/cordis': '4.1.0', '@deepseek-ai/dsh-tools': '0.2.2-rc.3' }
            : {}),
          'fixture-helper': '^2.0.0'
        },
        scripts: { install: 'exit 99' },
        ...(format === 'dsh'
          ? { dsh: { bundle: { patch: './patch.yml' } } }
          : {
              keeco: {
                runtime: { schemaVersion: 1, bundle: { patch: './patch.yml' } }
              },
              peerDependencies: { '@keeco/harness': '0.1.0' }
            })
      },
      { name: 'fixture-helper', version: '2.1.0', type: 'module', exports: './index.js' }
    ];
    const archives = new Map<string, Buffer>();
    for (const manifest of manifests) {
      const directory = join(root, manifest.name);
      await mkdir(join(directory, 'package'), { recursive: true });
      await writeFile(join(directory, 'package/package.json'), JSON.stringify(manifest));
      await writeFile(
        join(directory, 'package/index.js'),
        manifest.name === 'fixture-helper'
          ? 'export const result = 42;'
          : format === 'keeco'
            ? `import { result } from 'fixture-helper';
              export const inject = ['tools'];
              export function apply(ctx) { ctx.tools.bind('market_answer', () => result); }`
            : `import { defineTool } from '@deepseek-ai/dsh-tools'; import { result } from 'fixture-helper';
      export const inject=['tools']; export function apply(ctx) { ctx.tools.register(defineTool({name:'market_answer',description:'Answer',parameters:{},
      output:{schema:{type:'number'},render:(_,value)=>[{type:'text',text:String(value)}]},execute:async()=>result})); }`
      );
      if (manifest.name === 'fixture-dsh-bundle')
        await writeFile(
          join(directory, 'package/patch.yml'),
          (format === 'keeco' ? '- keeco: ' + JSON.stringify(declaration) + '\n' : '') +
            '- insert:\n    - id: fixture\n      name: fixture-dsh-bundle\n'
        );
      const chunks: Buffer[] = [];
      for await (const chunk of tar({ gzip: true, cwd: directory }, ['package']))
        chunks.push(Buffer.from(chunk));
      archives.set(manifest.name, Buffer.concat(chunks));
    }
    const requests: string[] = [];
    const server = createServer((request, response) => {
      requests.push(request.url!);
      if (request.url === '/index.json')
        return response.end(
          JSON.stringify({
            format: 1,
            title: 'Fixture market',
            plugins: [
              {
                name: 'fixture-dsh-bundle',
                versions: [
                  {
                    version: '1.0.0',
                    publishTimestamp: 1,
                    source: { type: 'npm', registry: origin + '/' }
                  }
                ]
              }
            ]
          })
        );
      const name = decodeURIComponent(request.url!.slice(1).replace('.tgz', ''));
      const manifest = manifests.find((row) => row.name === name);
      if (!manifest) return response.writeHead(404).end();
      const bytes = archives.get(name)!;
      return response.end(
        request.url!.endsWith('.tgz')
          ? bytes
          : JSON.stringify({
              versions: {
                [manifest.version]: {
                  ...manifest,
                  dist: {
                    tarball: `${origin}/${name}.tgz`,
                    integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`
                  }
                }
              }
            })
      );
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing registry port');
    origin = `http://127.0.0.1:${address.port}`;
    const transport = new SafeWebTransport({
      exceptions: { allow: async (input) => input.origin === origin }
    });
    const host = new HarnessBootstrap({ role: 'api', ownerId: 'fixture-host' });
    const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore());
    const store = new InMemoryPluginPlatformStore();
    const actor = {
      tenantId: 'fixture-owner',
      subjectId: 'operator',
      subjectKind: 'user' as const
    };
    const hostPeers = ['cordis', 'harness'].map((name) => ({
      name: '@keeco/' + name,
      version: '0.1.0',
      directory: resolve('packages', name)
    }));
    const owner: BundleHostOwner = new BundleHostOwner({
      host,
      hostPeers,
      store: new PackageStore(join(root, 'runtime-content')),
      runtimeRoot: join(root, 'runtime'),
      services: (context, request) =>
        nativeHostServices(request, context.actor.tenantId, () => null),
      service: () => service,
      read: async (context, id) => {
        const { stream } = await artifacts.open(context.actor.tenantId, id);
        const chunks: Buffer[] = [];
        for await (const chunk of stream) chunks.push(Buffer.from(chunk));
        return Buffer.concat(chunks);
      }
    });
    const service: StandardPluginService = new StandardPluginService(store, {
      artifacts,
      authority: { authorize: async (subject) => subject.subjectId === actor.subjectId },
      owners: { 'bundle-host': owner }
    });
    try {
      const market = new PluginMarketAcquisition({
        service,
        hostPeers,
        transport,
        policy: async () => ({ internetBlacklist: [], internalWhitelist: ['127.0.0.1'] })
      });
      const result = await market.import(actor, {
        indexUrl: origin + '/index.json',
        name: 'fixture-dsh-bundle',
        version: '1.0.0',
        idempotencyKey: 'market-import'
      });
      expect(result.status).toBe('imported');
      if (result.status !== 'imported') throw new Error(JSON.stringify(result.findings));
      expect(result.revision.acquisition).toEqual({
        channel: 'market',
        source: origin + '/index.json'
      });
      expect(releasePluginDeclaration(result.revision)).toMatchObject(
        format === 'keeco'
          ? declaration
          : {
              specVersion: '1.1',
              capabilities: [{ ...declaration.capabilities[0], title: 'market_answer' }]
            }
      );
      if (format === 'keeco')
        expect(result.revision.originalManifest.keeco).not.toHaveProperty('plugin');
      if (format === 'keeco') expect(result.revision.packageKey).toBe('fixture-dsh-bundle');
      expect(
        result.revision.assets.some((asset) => asset.path.startsWith('.keeco-packages/'))
      ).toBe(true);
      expect(requests.some((url) => url.includes('deepseek'))).toBe(false);
      await new Promise<void>((done, fail) =>
        server.close((error) => (error ? fail(error) : done()))
      );
      const installed = await service.install(actor, {
        packageId: result.revision.packageId,
        idempotencyKey: 'install'
      });
      await service.setCodeApproval(actor, result.revision.packageId, result.revision.digest, true);
      const active = await service.enable(actor, installed.id, installed.controlVersion);
      expect(active.observedState).toBe('active');
      expect(
        host.installationGeneration(active.id)?.internalContext().tools.get('market_answer')
      ).toBeDefined();
      const sessions = new BundleSession({
        service,
        store,
        bootstrap: host,
        ready: (id) => owner.isReady(id)
      });
      const principal = {
        tenantId: actor.tenantId,
        workspaceId: 'fixture-workspace',
        subject: { id: actor.subjectId, kind: 'user' as const },
        source: 'trusted-local' as const,
        delegatedBy: null
      };
      const selection = {
        installationId: active.id,
        controlVersion: active.controlVersion,
        operations: ['market_answer']
      };
      const authorize = vi.spyOn(service, 'authorizeComponent');
      const importModule = vi.spyOn(
        host.installationGeneration(active.id)!.spec.moduleResolver,
        'import'
      );
      const described = await sessions.compose(principal, selection, true);
      await sessions.catalog({ tenantId: actor.tenantId, userId: actor.subjectId }, true);
      expect(authorize).not.toHaveBeenCalled();
      expect(importModule).not.toHaveBeenCalled();
      importModule.mockRestore();
      const projected = await sessions.compose(principal, selection);
      expect(described).toEqual(projected);
      expect(authorize).toHaveBeenCalled();
      authorize.mockRestore();
      expect(projected.tools).toHaveLength(1);
      expect(
        (await sessions.catalog({ tenantId: actor.tenantId, userId: actor.subjectId }))[0]
          ?.sessionExecution?.selection
      ).toMatchObject(selection);
      expect(await sessions.owned({ ...actor, subjectId: 'other-user' }, active.id)).toBeNull();
      const resolver = governedNativeExecutorResolver({
        bootstrap: host,
        owned: (subject, id) => sessions.owned(subject, id)
      });
      const executor = resolver.resolve(`native-${active.id}`)!;
      const tool = projected.tools[0]!;
      const context: PluginOperationContext = {
        operation: 'market_answer',
        input: { arguments: {} },
        installation: tool.plugin,
        signal: new AbortController().signal,
        attempt: { attemptId: 'attempt', leaseGeneration: 1 },
        invocation: {
          runId: 'fixture-run',
          callId: 'fixture-call',
          attemptId: 'attempt',
          generation: 1,
          bindingDigest: 'fixture-binding',
          principal: {
            tenantId: actor.tenantId,
            workspaceId: principal.workspaceId,
            subjectId: actor.subjectId,
            subjectKind: 'user',
            source: 'trusted-local'
          },
          modelIdentifier: null,
          modelCatalogId: null,
          modelSemanticDigest: null,
          agentReleaseId: null,
          tool
        }
      };
      expect(await executor.operations[0]!.handler(context)).toMatchObject({ value: 42 });
      const disabled = await service.disable(actor, active.id, active.controlVersion);
      expect(host.installationGeneration(active.id)).toBeUndefined();
      await expect(executor.operations[0]!.handler(context)).rejects.toThrow(
        'native_plugin_binding_changed'
      );
      const revoked = await service.revoke(
        actor,
        disabled.id,
        disabled.controlVersion,
        'remove market fixture'
      );
      expect(revoked.desiredState).toBe('uninstalled');
    } finally {
      server.close();
      await transport.close();
      await owner.close();
      await host.closeAndConfirm();
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000
);

it('matches and installs the immutable release behind an HTTPS manifest reference', async () => {
  const { supply } = await readHostBundle('codex');
  const origin = 'https://plugins.example';
  const source = origin + '/releases/codex/keeco.yaml';
  const requested: string[] = [];
  const request: SafeWebTransport['request'] = async (input) => {
    requested.push(input.url);
    input.authorizeUrl?.(input.url);
    const file = supply.files.find((item) => new URL(item.path, source).href === input.url);
    if (!file) throw Error('Unexpected file ' + input.url);
    return {
      statusCode: 200,
      body: Buffer.from(file.content),
      finalUrl: input.url,
      contentType: file.mediaType,
      truncated: false,
      revalidate: async () => {}
    };
  };
  const service = new StandardPluginService(new InMemoryPluginPlatformStore(), {
    artifacts: new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore()),
    authority: { authorize: async () => true },
    owners: {}
  });
  const market = new PluginMarketAcquisition({ service, hostPeers: [], transport: { request } });
  const actor = { tenantId: 'fixture', subjectId: 'operator', subjectKind: 'user' as const };
  const input = (digest: string, member = 'codex', namespace?: string) => ({
    parentManifest: stringify({
      apiVersion: 'keeco.dev/v1alpha1',
      kind: 'Agent',
      metadata: { name: 'office' },
      spec: {
        dependencies: {
          coding: { manifest: source, package: supply.packageKey, version: '^0.1.0', digest }
        },
        uses: {
          agents: {
            implementation: {
              dependency: 'coding',
              name: member,
              ...(namespace ? { namespace } : {})
            }
          }
        }
      }
    }),
    alias: 'coding',
    source,
    idempotencyKey: 'remote-codex'
  });
  await expect(
    market.installManifestDependency(actor, input('sha256:' + '0'.repeat(64)))
  ).rejects.toThrow('匹配的发行版本');
  await expect(
    market.installManifestDependency(actor, input(supply.digest, 'missing'))
  ).rejects.toThrow('Agent/keeco/missing');
  await expect(
    market.installManifestDependency(actor, input(supply.digest, 'codex', 'other'))
  ).rejects.toThrow('Agent/other/codex');
  expect(await service.listRevisions(actor)).toHaveLength(0);
  const match = await market.installManifestDependency(actor, input(supply.digest));
  expect(match).toMatchObject({
    root: 'Agent/keeco/codex',
    namespace: 'keeco',
    members: ['Agent/keeco/codex'],
    revisionDigest: supply.digest
  });
  expect((await service.inspect(actor, match.installationId)).installation.observedState).toBe(
    'installed_disabled'
  );
  requested.length = 0;
  const pinned = await market.installManifestDependency(actor, input(supply.digest));
  expect(pinned).toEqual(match);
  const parent = importManifestPackage([
    { path: 'keeco.yaml', content: Buffer.from(input(supply.digest).parentManifest) }
  ]);
  const revision = await service.importPackage(actor, parent.supply, 'family');
  const install = await service.install(actor, {
    packageId: revision.packageId,
    idempotencyKey: 'install-family',
    scopeKind: 'user',
    scopeId: actor.subjectId
  });
  const { control } = await service.inspect(actor, install.id);
  expect(control.manifestBindings?.[0]?.uses).toEqual([
    {
      member: 'Agent/office',
      alias: 'agents/implementation',
      target: 'Agent/keeco/codex',
      dependency: 'coding'
    }
  ]);
  expect(control.manifestBindings?.[0]?.providers.coding?.installationId).toBe(
    match.installationId
  );
  expect(requested).toEqual([source]);
});
