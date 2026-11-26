import { pluginPackageTags } from './standard-plugin-catalog-entry.js';
import {
  documentAssetLocalization,
  pluginDeclarationDisplay,
  pluginReleaseIcons,
  releasePluginReferences
} from '@keeco/contracts';
import type { StandardRevision } from '@keeco/plugin-platform';
import { archivedLinkeeMemCatalogSupply } from '@keeco/plugins/memory/host/offer';
import { projectPluginDisplay } from './plugin-display.js';
import { sha256Hex } from './plugin-http.js';
import { shippedSessionCommand } from './session-command-plugins.js';

/** The same immutable release identity serves the current catalog head and an
 * exact historical package detail. A newer import never rewrites these bytes. */
export function standardPluginDisplay(revision: StandardRevision): {
  releaseId: string;
  releaseDigest: string;
  release: Record<string, unknown>;
  display: Record<string, unknown>;
} {
  const command = shippedSessionCommand(revision.packageKey, revision.digest);
  const manifest = revision.originalManifest;
  const tags = pluginPackageTags(manifest);
  const bundle = revision.components.some((component) => component.kind === 'bundle-host');
  const sourceNamespace =
    revision.format === 'keeco-manifest' ? 'keeco-manifest' : bundle ? 'bundle' : 'agent-plugins';
  const name = typeof manifest['name'] === 'string' ? manifest['name'] : revision.packageKey;
  const summary = typeof manifest['description'] === 'string' ? manifest['description'] : '';
  const releaseId = `standard:${revision.packageId}`;
  const references = releasePluginReferences(revision).root;
  const release: Record<string, unknown> = {
    schemaVersion: 'tlaic.plugin.release/v1',
    releaseId,
    ...(revision.originalVersion ? { version: revision.originalVersion } : {}),
    standardSequence: revision.sequence,
    product: {
      sourceNamespace,
      packageKey: revision.packageKey,
      name,
      summary,
      ...documentAssetLocalization(manifest),
      ...(references ? { references } : {}),
      ...(bundle ? pluginDeclarationDisplay(revision) : {}),
      publisher: command
        ? 'KeeCo'
        : revision.format === 'keeco-manifest'
          ? 'KeeCo manifest'
          : bundle
            ? 'Bundle package'
            : 'Agent Plugins package',
      publisherOrigin: command ? 'first-party' : 'third-party',
      sceneTags: command
        ? ['指令', 'Cordis']
        : tags.length
          ? tags
          : [...new Set(revision.components.map((component) => component.kind))],
      contracts: [...new Set(revision.components.map((component) => component.kind))]
    },
    standardPackage: { packageId: revision.packageId, digest: revision.digest }
  };
  const releaseDigest = `sha256:${sha256Hex(JSON.stringify(release))}`;
  const display = projectPluginDisplay(
    sourceNamespace,
    revision.packageKey,
    release,
    releaseId,
    releaseDigest,
    revision.createdAt
  );
  // Older shipped commands predate packaged artwork. Their host supplies the same local icon.
  const resourceIcon = pluginReleaseIcons(revision).root ?? command?.icon;
  if (resourceIcon && !/^https?:/i.test(resourceIcon)) {
    display['product'] = { ...(display['product'] as object), icon: resourceIcon };
  }
  const archivedMemory = !references && archivedLinkeeMemCatalogSupply(revision);
  const archivedReferences = archivedMemory && releasePluginReferences(archivedMemory).root;
  if (archivedReferences) {
    display['product'] = { ...(display['product'] as object), references: archivedReferences };
  }
  if (command) {
    display['product'] = {
      ...(display['product'] as object),
      distributionSource: 'bundled',
      delivery: 'builtin-static',
      documentation: `## 使用方式\n\n${summary}。\n\n启用后，会话输入框的 / 和 + 菜单会同步显示此指令。停用后两个入口同时移除，重新启用即可恢复。\n\n指令不会扩大模型、工具或资源的访问权限；执行仍受当前账号和会话授权约束。`
    };
    display['release'] = {
      ...(display['release'] as object),
      protocol: 'builtin',
      delivery: 'builtin-static',
      catalogOnly: true
    };
    display['context'] = { kind: 'public', installation: 'not-installed', health: 'unavailable' };
    display['actions'] = [];
  }
  return { releaseId, releaseDigest, release, display };
}
