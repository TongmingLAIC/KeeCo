import { basename } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { SqliteDatabase } from '@keeco/storage';
import type { ArtifactService } from '@keeco/artifacts';
import { reservedPluginDirectories } from '@keeco/contracts';
import entries, {
  type StandardLifecycle
} from '@keeco/plugins/composition/bindings/standard.lifecycle';
import { sha256Hex, sha256BytesHex } from '@keeco/contracts/sha256';
import {
  importManifestPackage,
  parseAgentPluginPackage,
  toBundlePackageSupply,
  toStandardPackageSupply
} from '@keeco/imports';
import {
  trustedStandardUser,
  type StandardPluginService,
  type StandardPackageSupply
} from '@keeco/plugin-platform';
import type { LocalActor } from './app-core.js';
import {
  mountResourceDirectory,
  resourceFileName,
  type ResourceFile
} from './local-resource-directory.js';

const manifestNames = ['keeco.yaml', 'plugin.json', 'package.json'];

function packageSupply(files: ResourceFile[]): StandardPackageSupply {
  if (files.some((file) => file.path === 'keeco.yaml')) return importManifestPackage(files).supply;
  if (files.some((file) => file.path === 'plugin.json')) {
    const parsed = parseAgentPluginPackage({ market: 'agent-plugins', files });
    if (!parsed.ok) throw new Error(parsed.error);
    return toStandardPackageSupply(parsed.pkg);
  }
  return toBundlePackageSupply(files);
}

export function mountLocalPluginDirectory(options: {
  app: FastifyInstance;
  db: SqliteDatabase;
  root: string;
  service: StandardPluginService;
  artifacts: ArtifactService;
  owner(): Promise<LocalActor | null>;
  shipped: ReadonlyMap<string, string>;
}) {
  const { app, db, root, service, artifacts, owner, shipped } = options;
  const providers: readonly StandardLifecycle[] = entries;
  const reserved = new Set([
    'packages',
    'runtime',
    ...reservedPluginDirectories,
    ...providers.flatMap((provider) => provider.privateDirectories ?? [])
  ]);
  const revisions = (actor: LocalActor, packageKey?: string) =>
    service.listRevisions(trustedStandardUser(actor.tenantId, actor.userId), packageKey);
  return mountResourceDirectory(
    app,
    db,
    {
      kind: 'plugins',
      root,
      marker: (path) => path.includes('/') && manifestNames.includes(basename(path)),
      include: (parts) =>
        !reserved.has(parts[0]!) &&
        !parts.some(
          (part) =>
            part === '.git' ||
            part === 'node_modules' ||
            part === '.env' ||
            part.startsWith('.env.')
        ),
      async sources(actor) {
        return (await revisions(actor)).flatMap((revision) => {
          if (
            revision.acquisition?.channel === 'builtin' ||
            shipped.get(revision.packageKey) === revision.digest ||
            providers.some(
              (provider) =>
                revision.packageKey === provider.packageKey && provider.matches(revision.digest)
            ) ||
            revision.owner.kind !== 'local-owner' ||
            revision.owner.id !== actor.ownerId
          )
            return [];
          const marker = manifestNames.find((name) =>
            revision.assets.some((file) => file.path === name)
          );
          if (!marker) return [];
          const path = `${resourceFileName(revision.packageKey.replace(/^@/u, '').replaceAll('/', '-'), revision.packageId)}/${revision.digest.slice(7, 19)}/${marker}`;
          return [
            {
              id: revision.packageId,
              version: revision.digest,
              path: path,
              files: async () => {
                const total = revision.assets.reduce((sum, asset) => sum + asset.sizeBytes, 0);
                if (total > 64 * 1024 * 1024 || revision.assets.length > 4096)
                  throw new Error('local_plugin_package_limit');
                const files: ResourceFile[] = [];
                for (const asset of revision.assets) {
                  const { stream } = await artifacts.open(actor.tenantId, asset.artifactId);
                  const chunks: Uint8Array[] = [];
                  let size = 0;
                  for await (const chunk of stream) {
                    size += chunk.length;
                    if (size > asset.sizeBytes) throw new Error('local_plugin_asset_changed');
                    chunks.push(chunk);
                  }
                  const content = Buffer.concat(chunks);
                  if (
                    content.length !== asset.sizeBytes ||
                    `sha256:${sha256BytesHex(content)}` !== asset.digest
                  )
                    throw new Error('local_plugin_asset_changed');
                  files.push({ path: asset.path, content });
                }
                return files;
              }
            }
          ];
        });
      },
      async adopt(actor, _path, files, prior) {
        const supply = packageSupply(files);
        if (shipped.get(supply.packageKey) === supply.digest)
          throw new Error('local_plugin_shipped_package');
        const saved = await revisions(actor, supply.packageKey);
        const priorRevision = prior && saved.find((row) => row.packageId === prior.id);
        if (prior && !priorRevision) throw new Error('local_plugin_identity_changed');
        const same = saved.find((item) => item.digest === supply.digest);
        if (same?.acquisition?.channel === 'builtin')
          throw new Error('local_plugin_shipped_package');
        if (same) return { id: same.packageId, version: same.digest };
        const current = saved[0];
        const head =
          priorRevision?.digest ??
          (current &&
          (current.acquisition?.channel === 'builtin' ||
            current.digest === shipped.get(supply.packageKey))
            ? current.digest
            : null);
        if (saved.length && saved[0]?.digest !== head)
          throw new Error('local_plugin_release_changed');
        if ((await owner())?.ownerId !== actor.ownerId) throw new Error('local_owner_changed');
        const revision = await service.importPackage(
          trustedStandardUser(actor.tenantId, actor.userId),
          supply,
          `disk:${sha256Hex(JSON.stringify([supply.packageKey, supply.digest, head]))}`,
          head,
          { kind: 'local-owner', id: actor.ownerId },
          { channel: 'local' }
        );
        return { id: revision.packageId, version: revision.digest };
      }
    },
    owner
  );
}
