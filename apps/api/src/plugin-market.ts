import providers, { type MarketSource } from '@keeco/plugins/composition/bindings/market.source';
import {
  registerCommunityPluginCatalog,
  type ResolveCommunity
} from './community-plugin-catalog.js';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  PackageStore,
  acquirePluginPackage,
  fetchPackageBytes,
  portablePackageFiles,
  readInstalledPackage,
  readPackageTar,
  type PackageAcquisitionOptions,
  type RuntimeHostPeer
} from '@keeco/harness';
import {
  matchManifestDependency,
  importManifestPackage,
  toBundlePackageSupply
} from '@keeco/imports';
import { parseManifest } from '@keeco/imports/manifest';
import {
  pluginPackagePathSchema,
  pluginPackageNameSchema,
  UnsupportedManifestPluginDeclaration
} from '@keeco/contracts';
import { SafeWebTransport, type ACLPolicy } from '@keeco/websearch';
import {
  StandardPluginError,
  type StandardActor,
  type StandardPackageSupply,
  type StandardRevision,
  type StandardPluginService
} from '@keeco/plugin-platform';

const sources: readonly MarketSource[] = providers;
if (
  sources.filter((source) => source.default).length > 1 ||
  new Set(sources.map((source) => source.id)).size !== sources.length ||
  sources.some((source) => !/^[a-z][a-z0-9-]*$/.test(source.id))
)
  throw new Error('Invalid plugin market registration');
function defaultSource() {
  const source = sources.find((source) => source.default);
  if (!source) throw new StandardPluginError('not_found', 'Default plugin market unavailable');
  return source;
}

const sourceUrl = z
  .string()
  .url()
  .max(4096)
  .refine((value) => {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password;
  });
const indexInput = z.strictObject({ indexUrl: sourceUrl });
const installInput = indexInput.extend({
  name: pluginPackageNameSchema,
  version: z.string().min(1).max(128),
  idempotencyKey: z.string().min(1).max(160),
  expectedHeadDigest: z
    .string()
    .regex(/^sha256:[a-f0-9]{64}$/)
    .nullable()
    .default(null),
  allowedOrigins: z.array(sourceUrl).max(16).default([])
});

const dependencyInput = z.strictObject({
  parentManifest: z.string().max(2 * 1024 * 1024),
  alias: z.string().min(1).max(253),
  source: z.string().min(1).max(4096),
  idempotencyKey: z.string().min(1).max(170)
});

/** Public indexes are data. Every byte request uses the existing DNS-pinned host egress transport. */
export class PluginMarketAcquisition {
  constructor(
    private readonly options: {
      service: StandardPluginService;
      hostBundles?: readonly { supply: StandardPackageSupply }[] | undefined;
      hostPeers: readonly Pick<RuntimeHostPeer, 'name' | 'version'>[];
      transport: Pick<SafeWebTransport, 'request'>;
      policy?(actor: StandardActor): Promise<ACLPolicy>;
    }
  ) {}

  private optionsFor(
    actor: StandardActor,
    root: string,
    allowed: Set<string>
  ): PackageAcquisitionOptions {
    const authorizeUrl = (url: URL) => allowed.has(url.origin);
    const options: PackageAcquisitionOptions = {
      store: new PackageStore(join(root, 'content')),
      temporaryRoot: join(root, 'tmp'),
      approval: {
        kind: 'approved-archive',
        approvedBy: actor.subjectId,
        approvedAt: new Date().toISOString()
      },
      hostPeers: Object.fromEntries(
        this.options.hostPeers.map((peer) => [peer.name, peer.version])
      ),
      authorizeUrl,
      maxTotalBytes: 64 * 1024 * 1024,
      maxArchiveBytes: 32 * 1024 * 1024,
      request: async ({ url, maxBytes, signal }) => {
        const response = await this.options.transport.request({
          url: url.href,
          tenantId: actor.tenantId,
          signal,
          limit: maxBytes,
          purpose: 'fetch',
          allowTruncation: false,
          manualRedirects: true,
          authorizeUrl: (value) => {
            if (!authorizeUrl(new URL(value))) throw new Error('Package origin is not approved');
          },
          policy: () =>
            this.options.policy?.(actor) ??
            Promise.resolve({ internetBlacklist: [], internalWhitelist: [] })
        });
        await response.revalidate();
        await this.options.service.assertAction(actor, 'import');
        return {
          status: response.statusCode,
          ...(response.location !== undefined ? { location: response.location } : {}),
          bytes: response.body
        };
      }
    };
    return {
      ...options,
      gitEntries: async (source) => {
        // The archive API preserves the exact Git commit while retaining the same pinned egress path.
        const url = new URL(source.url);
        const match = /^\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url.pathname);
        if (url.hostname !== 'github.com' || !match)
          throw new Error('This Git host needs an archive transport adapter');
        const archiveUrl = new URL(
          `https://codeload.github.com/${match[1]}/${match[2]}/tar.gz/${source.commit}`
        );
        const entries = await readPackageTar(
          await fetchPackageBytes(archiveUrl, options, 32 * 1024 * 1024),
          false,
          64 * 1024 * 1024
        );
        const roots = new Set(entries.map((entry) => entry.path.split('/')[0]));
        if (roots.size !== 1) throw new Error('Git archive has multiple roots');
        const prefix = `${[...roots][0]}/${source.path ? `${source.path}/` : ''}`;
        return entries
          .filter((entry) => entry.path.startsWith(prefix) && entry.path.length > prefix.length)
          .map((entry) => ({ ...entry, path: entry.path.slice(prefix.length) }));
      }
    };
  }

  /** Materialize a published directory without running its code or resolving npm dependencies. */
  private async remoteManifest(actor: StandardActor, url: URL, pin?: string) {
    const root = await mkdtemp(join(tmpdir(), 'keeco-manifest-'));
    try {
      const options = {
        ...this.optionsFor(actor, root, new Set([url.origin])),
        signal: AbortSignal.timeout(60_000)
      };
      let remaining = 64 * 1024 * 1024;
      const file = async (path: string, limit: number) => {
        const location = new URL(path.split('/').map(encodeURIComponent).join('/'), url);
        const content = await fetchPackageBytes(location, options, Math.min(remaining, limit));
        remaining -= content.length;
        return { path, content };
      };
      const manifest = await file('keeco.yaml', 2 * 1024 * 1024);
      const child = parseManifest(
        new TextDecoder('utf-8', { fatal: true }).decode(manifest.content)
      );
      if (pin) {
        const digest = 'sha256:' + createHash('sha256').update(manifest.content).digest('hex');
        const node = child.resources.get(child.root)!;
        const assetPath =
          node.kind === 'Skill' && node.spec.path === 'SKILL.md'
            ? 'skills/' + (node.spec.sourceName ?? node.metadata.name) + '/keeco.yaml'
            : 'keeco.yaml';
        const match = (await this.options.service.listInstallations(actor)).find(
          ({ revision, installation }) =>
            installation.scopeKind === 'user' &&
            installation.scopeId === actor.subjectId &&
            installation.observedState !== 'tombstoned' &&
            revision.digest === pin &&
            revision.assets.some((asset) => asset.path === assetPath && asset.digest === digest)
        );
        if (match) return { child, release: match.revision };
      }
      const pkg = await file('package.json', 1024 * 1024);
      const inventory = z
        .object({
          files: z.array(pluginPackagePathSchema).min(1).max(4095)
        })
        .parse(JSON.parse(pkg.content.toString('utf8'))).files;
      if (
        !inventory.includes('keeco.yaml') ||
        new Set(inventory).size !== inventory.length ||
        inventory.some((path) => /[*?[\]{}]/.test(path) || path.split('/').includes('node_modules'))
      )
        throw Error('Expected explicit release files in package.json');
      const files = [manifest, pkg];
      for (const path of inventory)
        if (path !== 'keeco.yaml' && path !== 'package.json')
          files.push(await file(path, 8 * 1024 * 1024));
      return { child, release: importManifestPackage(files).supply };
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  async installManifestDependency(actor: StandardActor, value: z.input<typeof dependencyInput>) {
    const input = dependencyInput.parse(value);
    const parent = parseManifest(input.parentManifest);
    const declared = parent.resources.get(parent.root)!.spec.dependencies;
    if (
      !declared ||
      !Object.hasOwn(declared, input.alias) ||
      declared[input.alias]?.manifest !== input.source
    )
      throw new StandardPluginError(
        'invalid_package',
        'Dependency source differs from the declaration'
      );
    await this.options.service.assertAction(actor, 'import');
    const url = new URL(input.source);
    let child: ReturnType<typeof parseManifest>;
    let release: StandardPackageSupply | StandardRevision;
    if (url.protocol === 'keeco:') {
      const key = '@keeco/plugins/' + url.pathname.split('/')[1];
      const bundle = this.options.hostBundles?.find(({ supply }) => supply.packageKey === key);
      if (!bundle) throw new StandardPluginError('not_found', 'Plugin is unavailable on this host');
      release = bundle.supply;
      const file = release.files.find((item) => item.path === 'keeco.yaml');
      if (!file) throw new StandardPluginError('invalid_package', 'Missing published manifest');
      child = parseManifest(new TextDecoder('utf-8', { fatal: true }).decode(file.content));
    } else {
      ({ child, release } = await this.remoteManifest(actor, url, declared[input.alias]!.digest));
    }
    const namespace = child.resources.get(child.root)!.metadata.namespace;
    const members = matchManifestDependency(parent, input.alias, {
      ...(namespace ? { namespace } : {}),
      manifest: input.source,
      packageKey: release.packageKey,
      version: release.originalVersion,
      revisionDigest: release.digest,
      members: [...child.resources.keys()]
    });
    await this.options.service.assertAction(actor, 'install', {
      packageKey: release.packageKey,
      scopeKind: 'user',
      scopeId: actor.subjectId
    });
    const revision =
      'packageId' in release
        ? release
        : await this.options.service.importPackage(
            actor,
            release,
            input.idempotencyKey + ':import',
            null,
            undefined,
            { channel: 'manifest', source: input.source }
          );
    const installation = await this.options.service.install(
      actor,
      {
        packageId: revision.packageId,
        scopeKind: 'user',
        scopeId: actor.subjectId,
        idempotencyKey: input.idempotencyKey + ':install'
      },
      {
        url: input.source,
        root: child.root,
        members: [...child.resources.keys()],
        ...(namespace ? { namespace } : {})
      }
    );
    return {
      root: child.root,
      ...(namespace ? { namespace } : {}),
      members,
      manifest: input.source,
      alias: input.alias,
      packageKey: revision.packageKey,
      version: revision.originalVersion,
      revisionDigest: revision.digest,
      installationId: installation.id
    };
  }

  async index(actor: StandardActor, indexUrl: string, source = defaultSource()) {
    return (await this.readIndex(actor, indexUrl, source)).index;
  }

  private async readIndex(actor: StandardActor, indexUrl: string, source: MarketSource) {
    await this.options.service.assertAction(actor, 'import');
    sourceUrl.parse(indexUrl);
    const root = await mkdtemp(join(tmpdir(), 'keeco-market-index-'));
    try {
      const options = this.optionsFor(actor, root, new Set([new URL(indexUrl).origin]));
      return source.parse(
        JSON.parse(
          (await fetchPackageBytes(new URL(indexUrl), options, 4 * 1024 * 1024)).toString('utf8')
        ),
        indexUrl
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  async import(
    actor: StandardActor,
    value: z.input<typeof installInput>,
    provider = defaultSource()
  ) {
    const input = installInput.parse(value);
    const index = await this.readIndex(actor, input.indexUrl, provider);
    const source = index.select(input.name, input.version);
    if (!source) throw new StandardPluginError('not_found', 'Market plugin was not found');
    const root = await mkdtemp(join(tmpdir(), 'keeco-market-acquisition-'));
    try {
      const origins = new Set([
        new URL(input.indexUrl).origin,
        ...input.allowedOrigins.map((url) => new URL(url).origin)
      ]);
      if (source.source.type === 'npm')
        origins.add(new URL(source.source.registry ?? 'https://registry.npmjs.org/').origin);
      else {
        origins.add(new URL(source.source.url).origin);
        if (new URL(source.source.url).hostname === 'github.com')
          origins.add('https://codeload.github.com');
      }
      const options = this.optionsFor(actor, root, origins);
      // Acquire source only. The market adapter validates its identity before dependency resolution.
      const raw = await acquirePluginPackage(source, { ...options, sourceOnly: true });
      const rawFiles = await readInstalledPackage(raw.root);
      const target = await provider.adapt(source, rawFiles);
      const { name } = target;
      if (!target.targetDigest)
        return {
          status: 'unsupported' as const,
          source,
          findings: target.findings,
          sourceDigest: target.sourceDigest
        };
      const acquired = await acquirePluginPackage(
        { ...source, name },
        {
          ...options,
          rootEntries: target.files.map((file) => ({
            path: file.path,
            bytes: file.content,
            size: file.content.byteLength,
            kind: 'file' as const
          }))
        }
      );
      const supply = toBundlePackageSupply(await portablePackageFiles(acquired));
      const revision = await this.options.service.importPackage(
        actor,
        supply,
        input.idempotencyKey,
        input.expectedHeadDigest,
        undefined,
        { channel: 'market', source: input.indexUrl }
      );
      return {
        status: 'imported' as const,
        revision,
        source,
        sourceDigest: target.sourceDigest,
        targetDigest: target.targetDigest,
        findings: target.findings,
        buildScripts: raw.buildScripts,
        skippedOptional: acquired.skippedOptional,
        executable: false
      };
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}

export function registerPluginMarketRoutes(
  app: FastifyInstance,
  options: {
    community?: ResolveCommunity | undefined;
    hostBundles?: readonly { supply: StandardPackageSupply }[] | undefined;
    service: StandardPluginService;
    resolveActor(request: FastifyRequest): Promise<StandardActor | null> | StandardActor | null;
    hostPeers: readonly Pick<RuntimeHostPeer, 'name' | 'version'>[];
  }
) {
  const transport = new SafeWebTransport();
  registerCommunityPluginCatalog(app, options.community ?? (async () => null));
  const market = new PluginMarketAcquisition({ ...options, transport });
  app.addHook('onClose', () => transport.close());
  app.post(
    '/api/v1/standard-plugins/manifest-dependencies/installations',
    { bodyLimit: 4 * 1024 * 1024 },
    async (request, reply) => {
      const actor = await options.resolveActor(request);
      if (!actor) return reply.code(401).send({ error: { code: 'unauthenticated' } });
      try {
        return await market.installManifestDependency(actor, dependencyInput.parse(request.body));
      } catch (cause) {
        if (cause instanceof StandardPluginError) {
          const status = { unauthorized: 403, not_found: 404, invalid_package: 400 } as const;
          return reply
            .code(status[cause.code as keyof typeof status] ?? 409)
            .send({ error: { code: cause.code } });
        }
        return reply.code(400).send({ error: { code: 'manifest_dependency_unresolved' } });
      }
    }
  );
  for (const source of sources)
    for (const action of ['index', 'imports'] as const)
      app.post(`/api/v1/plugins/markets/${source.id}/${action}`, async (request, reply) => {
        const actor = await options.resolveActor(request);
        if (!actor) return reply.code(401).send({ error: { code: 'unauthenticated' } });
        try {
          if (action === 'index')
            return await market.index(actor, indexInput.parse(request.body).indexUrl, source);
          return await market.import(actor, installInput.parse(request.body), source);
        } catch (cause) {
          if (
            cause instanceof UnsupportedManifestPluginDeclaration ||
            (cause instanceof StandardPluginError &&
              (cause.reason === 'manifest_plugin_declaration_unsupported' ||
                cause.reason === 'bundle_contract_required'))
          )
            return reply
              .code(400)
              .send({ error: { code: 'invalid_package', reason: cause.reason } });
          if (cause instanceof StandardPluginError)
            return reply
              .code(cause.code === 'unauthorized' ? 403 : 409)
              .send({ error: { code: cause.code } });
          return reply.code(400).send({
            error: {
              code: cause instanceof z.ZodError ? 'invalid_request' : 'market_acquisition_failed'
            }
          });
        }
      });
  return market;
}
