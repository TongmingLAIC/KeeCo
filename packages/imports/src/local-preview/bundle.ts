import {
  assetTagLists,
  documentPluginDocumentDeclarations,
  documentResourceIcons,
  documentPluginReferences,
  ASSET_I18N_NAMESPACE,
  assetI18nSchema,
  parsePluginPackageMetadata,
  pluginClientMembers,
  pluginPackagePathSchema,
  type PluginDeclaration
} from '@keeco/contracts';
import { readBundleDeclaration } from '@keeco/harness/bundle-patch';
import { assertPluginRequirementRanges } from '@keeco/imports/manifest';
import { contentDigest, iconMediaTypes, packageInventoryDigest } from './formats/bytes.js';
import { parseAgentSkill, STANDARD_SKILL_NAME_PATTERN } from './standard/skill.js';
import { parseAgentPluginMcp, unavailableMcpPath } from './standard/mcp.js';
import { standardMemberComponents } from './standard/supply.js';

export function bundleStandardMembers(
  declaration: Extract<PluginDeclaration, { specVersion: '1.1' }>,
  manifest: Record<string, unknown>,
  files: ReadonlyMap<string, Uint8Array>,
  directories: ReadonlySet<string>
) {
  const skills = (declaration.skills ?? []).map((name) => {
    const path = `skills/${name}/SKILL.md`;
    const bytes = files.get(path);
    if (!bytes || !STANDARD_SKILL_NAME_PATTERN.test(name))
      throw new Error('Missing or invalid declared skill: ' + name);
    return parseAgentSkill(bytes, name, path);
  });
  const config = files.get('mcp.json');
  const parsed = declaration.mcps?.length && config ? parseAgentPluginMcp(config) : undefined;
  const servers = (declaration.mcps ?? []).map((name) => {
    const server = parsed?.servers.find((s) => s.name === name);
    if (!server) throw new Error('Missing or invalid declared MCP server: ' + name);
    if (unavailableMcpPath(server, files, directories))
      throw new Error('Declared MCP command or working directory is missing: ' + name);
    return server;
  });
  return standardMemberComponents(
    manifest,
    skills,
    servers,
    [...files.keys()].sort(),
    [...directories].sort()
  );
}

/** Native and adapted DSH packages use the same durable contribution inventory as Agent Plugins. */
export function toBundlePackageSupply(
  input: readonly { path: string; content: Uint8Array }[],
  memberCatalog?: Record<string, unknown>
) {
  const files = input.map((file) => ({ ...file, content: Uint8Array.from(file.content) }));
  const paths = new Set<string>();
  const directories = new Set<string>();
  let total = 0;
  for (const file of files) {
    if (
      pluginPackagePathSchema.parse(file.path) !== file.path ||
      paths.has(file.path) ||
      file.path.startsWith('node_modules/')
    )
      throw new Error('Invalid Bundle file inventory');
    total += file.content.byteLength;
    if (
      file.content.byteLength > 8 * 1024 * 1024 ||
      total > 64 * 1024 * 1024 ||
      files.length > 4096
    )
      throw new Error('Bundle exceeds acquisition limits');
    paths.add(file.path);
    const segments = file.path.split('/');
    while (segments.length > 1) {
      segments.pop();
      directories.add(segments.join('/'));
    }
  }
  if ([...directories].some((path) => paths.has(path))) throw new Error('File is also a directory');
  const bytes = files.find((file) => file.path === 'package.json')?.content;
  if (!bytes) throw new Error('Bundle package.json is missing');
  const manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  const metadata = parsePluginPackageMetadata(manifest);
  if (!metadata.packageKey || !metadata.version || !metadata.runtime)
    throw new Error('Named and versioned Bundle/Profile metadata is required');
  if (metadata.format === 'dsh')
    throw new Error('Build and review a KeeCo target before installation');
  const declaration = readBundleDeclaration(
    metadata,
    (path) => files.find((file) => file.path === path)?.content
  );
  const bundle = metadata.runtime.bundle;
  if (bundle?.browserReads && bundle.browserPages) throw Error('Select a single browser contract');
  const browserReads = bundle?.browserReads ?? bundle?.browserPages;
  if (browserReads && !paths.has(browserReads))
    throw Error('Bundle browser read catalog is missing');
  const components: {
    id: string;
    kind: 'bundle-host' | 'client-module' | 'agent-skill' | 'mcp-server';
    name: string;
    assetPaths: string[];
    descriptor: Record<string, unknown>;
  }[] = [];
  const client = metadata.runtime.client;
  assertPluginRequirementRanges(declaration, client);
  const current = declaration?.specVersion === '1.1' ? declaration : undefined;
  const members = current ? pluginClientMembers(current) : [];
  if (members.length && (!client || manifest.keecoTarget?.clientFormat === 'dsh-client-v1'))
    throw new Error('Plugin members require a native web client');
  if (client) {
    if (client.platform !== 'web') throw new Error('Unsupported Client platform');
    const entry = pluginPackagePathSchema.parse(manifest.exports?.['./client']);
    if (!paths.has(entry) || !/\.[cm]?js$/.test(entry))
      throw new Error('Client export is missing or needs a build');
    const clientPaths = files
      .filter(
        (file) =>
          file.path === entry ||
          file.path.startsWith(entry.replace(/\.[cm]?js$/, '.')) ||
          !/\.[cm]?js$/.test(file.path)
      )
      .map((file) => file.path)
      .filter(
        (path) =>
          path !== 'package.json' &&
          path !== 'keeco.lock.json' &&
          !(current?.mcps && path === 'mcp.json') &&
          !path.startsWith('.keeco-packages/') &&
          !metadata.runtime!.bundle?.patch.includes(path)
      );
    components.push({
      id: 'client',
      kind: 'client-module',
      name: metadata.packageKey,
      assetPaths: clientPaths,
      descriptor: {
        moduleId: metadata.packageKey,
        ...(members.length ? { members: members.map(({ id, kind }) => ({ id, kind })) } : {}),
        version: metadata.version,
        format:
          manifest.keecoTarget?.clientFormat === 'dsh-client-v1'
            ? 'dsh-client-v1'
            : 'keeco-client-v1',
        entry,
        dependencies: client.inject ?? [],
        ...(client.requires ? { requires: client.requires } : {}),
        ...(client.immediately === undefined ? {} : { immediately: client.immediately }),
        external: client.external ?? []
      }
    });
  }
  const catalog = memberCatalog ?? manifest;
  const icons = documentResourceIcons(catalog);
  const references = documentPluginReferences(catalog);
  const documents = documentPluginDocumentDeclarations(catalog);
  const catalogI18n = catalog.extensions?.[ASSET_I18N_NAMESPACE]?.i18n;
  const tagLists =
    catalogI18n === undefined
      ? undefined
      : assetTagLists(assetI18nSchema.safeParse(catalogI18n).data);
  components.push({
    id: 'host',
    kind: 'bundle-host',
    name: metadata.packageKey,
    assetPaths: [...paths],
    descriptor: {
      format: 'bundle',
      ...(tagLists ? { tagLists } : {}),
      ...(icons ? { icons } : {}),
      ...(references ? { references } : {}),
      ...(documents ? { documentation: documents } : {}),
      metadata: metadata.runtime,
      ...(declaration ? { declaration } : {})
    }
  });
  if (current?.skills || current?.mcps)
    components.push(
      ...bundleStandardMembers(
        current,
        memberCatalog ?? manifest,
        new Map(files.map((f) => [f.path, f.content])),
        directories
      )
    );
  const mediaTypes = iconMediaTypes(catalog);
  const assets = files.map((file) => ({
    ...file,
    digest: contentDigest(file.content),
    mediaType:
      mediaTypes.get(file.path) ??
      (file.path.endsWith('.json')
        ? 'application/json'
        : /\.[cm]?js$/.test(file.path)
          ? 'text/javascript'
          : 'application/octet-stream')
  }));
  return {
    format: 'bundle' as const,
    packageKey: metadata.packageKey,
    originalVersion: metadata.version,
    originalManifest: manifest,
    digest: packageInventoryDigest(assets, directories),
    components,
    files: assets,
    directories: [...directories].sort(),
    diagnostics: []
  };
}
