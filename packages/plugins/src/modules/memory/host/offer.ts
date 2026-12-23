import { readFileSync } from 'node:fs';
import { ASSET_I18N_NAMESPACE, pluginReleaseIcons } from '@keeco/contracts';
import {
  importManifestPackage,
  parseAgentPluginPackage,
  toStandardPackageSupply
} from '@keeco/imports';
import {
  StandardPluginError,
  type StandardActor,
  type StandardPackageSupply,
  type StandardPluginService,
  type StandardRevision
} from '@keeco/plugin-platform';

// keeco.yaml is the only authored manifest of this package. The Agent Plugins
// plugin.json of the distribution is derived from it when the package is assembled.
const root = import.meta.resolve('@keeco/plugins/memory/keeco.yaml');
const assets = ['icon.svg', 'mcp.json', 'skills/linkeemem/SKILL.md'].map((path) => ({
  path,
  content: readFileSync(new URL(path, root))
}));
function readPlugin(files: { path: string; content: Uint8Array }[]) {
  const parsed = parseAgentPluginPackage({
    market: 'agent-plugins',
    files: files.map(({ path, content }) => ({ path, content }))
  });
  if (
    !parsed.ok ||
    !parsed.pkg.skills.some((skill) => skill.name === 'linkeemem') ||
    !parsed.pkg.servers.some((server) => server.name === 'linkeemem')
  )
    throw new StandardPluginError('invalid_package', 'Invalid LinkeeMem plugin or endpoint');
  return toStandardPackageSupply(parsed.pkg);
}

export const linkeeMemOffer = {
  key: 'memory',
  agentPlugin: importManifestPackage([
    ...assets,
    { path: 'keeco.yaml', content: readFileSync(new URL(root)) }
  ]).supply,
  scope: async () => 'user' as const
};

export const shippedLinkeeMemIcon = pluginReleaseIcons(
  linkeeMemOffer.agentPlugin,
  linkeeMemOffer.agentPlugin.files
).root;

// The pre-rename package is still installed under this content digest. Its grants and
// archived assets belong to that exact revision.
export const previousLinkeeMemDigest =
  'sha256:f0e929768835565928868288be494753eed08398fe3c46c94c221e33acfb93ba';

const previousDigests = new Set([
  previousLinkeeMemDigest,
  'sha256:c52e519326313583e9c95f1c426d3079c175fffad818b2b4a787946e3a80d08c',
  // Last release before the root manifest declared the package version.
  'sha256:1f8b0e7ba4a7158304b57e8df3298167831fc90db4684abc517d84e92993ce4b',
  'sha256:7cceb95810cc423e9581819d09fa6a6b1c4a31f9244b8b4d3bd84f0403ee8efa',
  // The Agent Plugins release shipped immediately before the KeeCo manifest.
  'sha256:134d02d215f1cf344bc62aebe6afe74ca16308a570e57a39ff2b9c0b63aa55a0',
  // The KeeCo manifest before it declared project references.
  'sha256:27dfc3432310a7b88d0fe44d126705febf1adf6763f328433f3ac8db4487b49f',
  // The KeeCo manifest before the LinkeeOS catalog tag.
  'sha256:9b832a02384a7b3465ba146b37a6e42e2903ea042b35eb415eab64fd99297831',
  // Installed release before the manifest presentation fields were renamed.
  'sha256:8e353a49359204b97bb0be7321a0e45cf6cc372cbb68e17a15beb063e469817a',
  // Last shipped revision with the previous artwork.
  'sha256:7d694096a2a608a20767ad1c90d4d26426755f33754560350583f3885ff3df11'
]);

export function archivedLinkeeMemCatalogSupply(
  revision: Pick<StandardRevision, 'packageKey' | 'digest'>,
  current: StandardPackageSupply = linkeeMemOffer.agentPlugin
) {
  if (
    revision.packageKey === linkeeMemOffer.agentPlugin.packageKey &&
    revision.packageKey === current.packageKey &&
    previousDigests.has(revision.digest)
  )
    return current;
}

export function isShippedLinkeeMemDigest(digest: string) {
  return digest === linkeeMemOffer.agentPlugin.digest || previousDigests.has(digest);
}

export async function installedPreviousLinkeeMem(
  service: StandardPluginService,
  actor: StandardActor,
  revisions: readonly StandardRevision[],
  installations?: Awaited<ReturnType<StandardPluginService['listInstallations']>>
) {
  if (!revisions.some((revision) => previousDigests.has(revision.digest))) return;
  const rows = installations ?? (await service.listInstallations(actor, 'mcp-server'));
  const owned = new Set(
    rows
      .filter(
        ({ installation, revision }) =>
          installation.scopeKind === 'user' &&
          installation.scopeId === actor.subjectId &&
          installation.observedState !== 'tombstoned' &&
          revision.components.some(({ kind }) => kind === 'mcp-server')
      )
      .map(({ revision }) => revision.digest)
  );
  if (owned.has(linkeeMemOffer.agentPlugin.digest)) return;
  return revisions.find(
    (revision) => previousDigests.has(revision.digest) && owned.has(revision.digest)
  );
}

export async function linkeeMemInstallRevision(
  service: StandardPluginService,
  actor: StandardActor
) {
  const supply = linkeeMemOffer.agentPlugin;
  const revisions = await service.listRevisions(actor);
  const existing =
    (await installedPreviousLinkeeMem(service, actor, revisions)) ??
    revisions.find((revision) => revision.digest === supply.digest);
  if (existing) {
    await service.assertAction(actor, 'import', { packageKey: supply.packageKey });
    return existing;
  }
  const head = revisions.find((revision) => revision.packageKey === supply.packageKey);
  // The import store checks this predecessor atomically. An independently imported
  // package with the same key cannot be overwritten by a builtin installation.
  return service.importPackage(
    actor,
    supply,
    'shipped:' + supply.digest,
    head && previousDigests.has(head.digest) ? head.digest : null,
    undefined,
    { channel: 'builtin' }
  );
}

/** A separately named personal installation keeps the shipped Skill and changes the connection target. */
export function configureLinkeeMemPlugin(packageKey: string, name: string, url: string) {
  // The distribution derived from keeco.yaml, without the manifest that produced it.
  return readPlugin(
    linkeeMemOffer.agentPlugin.files
      .filter((file) => file.path !== 'keeco.yaml')
      .map((file) => {
        if (file.path !== 'plugin.json' && file.path !== 'mcp.json')
          return { path: file.path, content: file.content };
        const document = JSON.parse(new TextDecoder().decode(file.content));
        if (file.path === 'mcp.json') {
          document.mcpServers.linkeemem.url = url;
        } else {
          document.name = packageKey;
          document.description = name;
          const { translations } = document.extensions[ASSET_I18N_NAMESPACE].i18n;
          for (const locale of Object.keys(translations))
            translations[locale] = { ...translations[locale], name };
        }
        return { path: file.path, content: Buffer.from(JSON.stringify(document)) };
      })
  );
}
