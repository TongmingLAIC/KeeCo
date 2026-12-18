import {
  type AssetI18n,
  type PluginCatalogTags,
  type PluginDeclaration,
  parseResourceIcon,
  packageIconSource,
  componentAssetLocalization,
  storedBuiltinPackageName,
  documentAssetLocalization,
  releasePluginDirectoryMetadata,
  pluginClientMembers,
  pluginPublicActions,
  releasePluginDeclaration,
  UnsupportedManifestPluginDeclaration
} from '@keeco/contracts';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { standardPluginFailure } from '../plugins/catalog/standardFailure';

type Format = 'agent-plugins' | 'bundle' | 'skill' | 'keeco-manifest';
type Member = {
  key?: string;
  icon?: string;
  name: string;
  description?: string;
  markdown?: string;
  dependency?: { alias: string; source: string };
  i18n?: AssetI18n;
};
export type PreviewGroup = { label: string; members: Member[] };
type PackageView = Member & {
  revision?: { packageKey: string; digest: string };
  name: string;
  description: string;
  publisher?: string;
  localizedTags?: PluginCatalogTags;
  version: string | null;
  groups: PreviewGroup[];
  warnings: string[];
  websiteHosts?: string[];
  assemblyOnly?: boolean;
  standaloneSkill?: boolean;
  /** The kind of the root resource in a keeco.yaml package. */
  rootKind?: string;
};
export type LocalPluginEntry = { path: string; content: Uint8Array };
type Entry = LocalPluginEntry;

function declaredWebsites(declaration?: PluginDeclaration) {
  if (declaration?.specVersion !== '1.1') return [];
  // Use only validated HTTPS origins. Never display authentication URLs or query parameters.
  const origins = (declaration.connections ?? []).flatMap((connection) =>
    'endpoints' in connection ? connection.endpoints.origins : []
  );
  for (const capability of declaration.capabilities) {
    for (const permission of capability.permissions) {
      if (permission.request) origins.push(permission.request.origin);
    }
  }
  return [...new Set(origins.map((origin) => new URL(origin).host))];
}

function publisher(manifest: Record<string, unknown>) {
  const author = manifest.author;
  if (typeof author === 'string') return author;
  if (author && typeof author === 'object' && 'name' in author && typeof author.name === 'string')
    return author.name;
  return undefined;
}

async function inspect(format: Format, files: Entry[]): Promise<PackageView> {
  const parsers = await import('@keeco/imports/local-preview');
  const groups: PreviewGroup[] = [];
  if (format === 'keeco-manifest') {
    const assembly = parsers.assembleManifestPackage(files);
    const { resource } = assembly;
    const iconSource = packageIconSource(files);
    function previewDisplay({ display }: NonNullable<ReturnType<typeof assembly.parts.get>>) {
      const { icon: reference, ...text } = display;
      const icon = parseResourceIcon(reference);
      const src = icon && iconSource(icon);
      return src ? { ...text, icon: src } : text;
    }
    const rootDisplay = previewDisplay(assembly.parts.get(assembly.root)!);
    const labels = {
      Plugin: '插件',
      Agent: '智能体',
      Workflow: '工作流',
      Skill: '技能',
      Mcp: 'MCP 服务'
    };
    for (const [kind, label] of Object.entries(labels)) {
      const members = [...assembly.parts]
        .filter(([, p]) => p.resource.kind === kind && p.owner !== null)
        .map(([key, p]) => ({
          ...previewDisplay(p),
          key
        }));
      if (members.length) groups.push({ label, members });
    }
    const deps = Object.entries(resource.spec.dependencies ?? {}).map(([alias, d]) => ({
      key: alias,
      name: d.package ?? alias,
      description: [d.manifest, d.version].filter(Boolean).join(' · '),
      ...(d.manifest ? { dependency: { alias, source: d.manifest } } : {})
    }));
    if (deps.length) groups.push({ label: '依赖插件', members: deps });
    const operations = [...assembly.parts.values()].flatMap((part) =>
      'contract' in part.asset && part.asset.contract
        ? part.asset.contract.capabilities
            .filter((operation) => operation.kind === 'tool')
            .map((operation) => ({
              name: String(operation.title),
              description: String(operation.description)
            }))
        : []
    );
    if (operations.length) groups.push({ label: '功能', members: operations });
    try {
      const supply = parsers.manifestPackageSupply(files, assembly);
      return {
        ...rootDisplay,
        websiteHosts: declaredWebsites(releasePluginDeclaration(supply)),
        revision: { packageKey: supply.packageKey, digest: supply.digest },
        version: supply.originalVersion,
        groups,
        warnings: [],
        standaloneSkill: resource.kind === 'Skill' && supply.format !== 'keeco-manifest',
        rootKind: resource.kind
      };
    } catch (cause) {
      if (!(cause instanceof parsers.UnsupportedManifestTarget)) throw cause;
      return {
        ...rootDisplay,
        version: null,
        groups,
        assemblyOnly: true,
        warnings: [cause.message]
      };
    }
  }
  if (format === 'bundle') {
    const supply = parsers.toBundlePackageSupply(files);
    const currentName = storedBuiltinPackageName(supply.packageKey);
    if (currentName !== supply.packageKey)
      throw new Error(copy('此插件包已停用，请导入 {{name}}。', { name: currentName }));
    const manifest = supply.originalManifest;
    const declaration = releasePluginDeclaration(supply);
    const latest = declaration?.specVersion === '1.1' ? declaration : undefined;
    const display = documentAssetLocalization(manifest);
    const translations = latest?.translations;
    if (declaration) {
      const actions = pluginPublicActions(declaration.capabilities, latest?.publicActions);
      groups.push({
        label: '功能',
        members: actions.map((c) => ({
          name: c.title,
          description: c.description
        }))
      });
    }
    const views = latest ? pluginClientMembers(latest) : [];
    for (const kind of ['agent', 'workflow'] as const) {
      const members = views.filter((member) => member.kind === kind);
      if (members.length)
        groups.push({
          label: kind === 'agent' ? '智能体' : '工作流',
          members: members.map((member) => ({
            name: member.title,
            description: member.description
          }))
        });
    }
    for (const kind of ['agent-skill', 'mcp-server'] as const) {
      const members = supply.components.filter((component) => component.kind === kind);
      if (members.length)
        groups.push({
          label: kind === 'agent-skill' ? '技能' : 'MCP 服务',
          members: members.map((component) => {
            const display = documentAssetLocalization(component.descriptor.display);
            return { ...display, name: display.name || component.name };
          })
        });
    }
    if (latest?.connections?.length)
      groups.push({
        label: '连接',
        members: latest.connections.map((c) => ({ name: 'title' in c ? c.title : c.providerRef }))
      });
    if (latest?.permissions?.length)
      groups.push({ label: '权限', members: latest.permissions.map((p) => ({ name: p.title })) });
    return {
      ...(declaration
        ? {
            ...releasePluginDirectoryMetadata(supply, declaration),
            ...(translations
              ? {
                  i18n: {
                    defaultLocale: 'und',
                    translations: Object.fromEntries(
                      Object.entries(translations).map(([locale, fields]) => [
                        locale,
                        { name: fields.displayName, description: fields.summary }
                      ])
                    )
                  }
                }
              : {})
          }
        : display),
      websiteHosts: declaredWebsites(declaration),
      name: declaration?.displayName ?? (display.name || supply.packageKey),
      revision: { packageKey: supply.packageKey, digest: supply.digest },
      description: declaration?.summary ?? display.description ?? '',
      publisher: publisher(manifest),
      version: supply.originalVersion,
      groups,
      warnings: []
    };
  }

  let pkg;
  if (format === 'skill') pkg = parsers.parseStandaloneSkillPackage(files);
  else {
    const result = parsers.parseAgentPluginPackage({ market: 'agent-plugins', files });
    if (!result.ok) throw new Error(result.error);
    pkg = result.pkg;
  }
  const manifest = pkg.originalManifest;
  const skills = pkg.skills.map((skill) => {
    const display = componentAssetLocalization(manifest, 'skills', skill.name, skill.metadata);
    return { ...display, name: display.name || skill.name, markdown: skill.body };
  });
  groups.push({ label: '技能', members: skills });
  groups.push({
    label: 'MCP 服务',
    members: pkg.servers.map((server) => {
      const display = componentAssetLocalization(manifest, 'servers', server.name, {
        name: server.name
      });
      return { ...display, name: display.name || server.name };
    })
  });
  groups.push({
    label: '服务',
    members: parsers.trustedServiceComponent(pkg).map((c) => ({ name: c.name }))
  });
  const display = format === 'skill' ? skills[0]! : documentAssetLocalization(manifest);
  return {
    ...display,
    revision: { packageKey: pkg.name, digest: pkg.sourceDigest },
    name: display.name || pkg.name,
    description: display.description ?? '',
    publisher: publisher(manifest),
    version: pkg.originalVersion,
    groups,
    warnings: pkg.diagnostics.filter((d) => d.path).map((d) => d.path + ' · ' + d.message)
  };
}

function readBytes(file: File): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(copy('无法读取所选文件，请重新选择。')));
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.readAsArrayBuffer(file);
  });
}

/** The bytes of a picked directory, each named by its path inside the package. */
export async function readLocalEntries(files: File[], signal: AbortSignal) {
  if (
    files.length > 4096 ||
    files.some((f) => f.size > 8 * 1024 * 1024) ||
    files.reduce((sum, f) => sum + f.size, 0) > 64 * 1024 * 1024
  )
    throw new Error(copy('最多选择 4096 个文件，每个不超过 8 MiB，总大小不超过 64 MiB。'));
  const paths = files.map((f) =>
    f.webkitRelativePath ? f.webkitRelativePath.split('/').slice(1).join('/') : f.name
  );
  const entries: Entry[] = [];
  for (const [index, file] of files.entries()) {
    signal.throwIfAborted();
    entries.push({ path: paths[index]!, content: await readBytes(file) });
  }
  return entries;
}

/** Read a package of already loaded bytes, as an editor does after every change to its manifest. */
export async function inspectLocalEntries(format: Format, entries: Entry[]) {
  try {
    const view = await inspect(format, entries);
    const readme = entries.find((file) => /^readme\.md$/i.test(file.path));
    return {
      format,
      files: entries,
      view,
      readme: readme && new TextDecoder().decode(readme.content)
    };
  } catch (cause) {
    if (cause instanceof UnsupportedManifestPluginDeclaration)
      throw new Error(standardPluginFailure(cause.reason), { cause });
    throw new Error(
      copy('无法解析安装包：{{reason}}', {
        reason: cause instanceof Error ? cause.message : String(cause)
      }),
      { cause }
    );
  }
}

export async function readLocalPlugin(files: File[], skillOnly: boolean, signal: AbortSignal) {
  const entries = await readLocalEntries(files, signal);
  const paths = entries.map((entry) => entry.path);
  const format: Format | null =
    !skillOnly && paths.includes('keeco.yaml')
      ? 'keeco-manifest'
      : !skillOnly && paths.includes('plugin.json')
        ? 'agent-plugins'
        : !skillOnly && paths.includes('package.json')
          ? 'bundle'
          : paths.includes('SKILL.md')
            ? 'skill'
            : null;
  if (!format)
    throw new Error(
      copy(
        skillOnly
          ? '请选择 SKILL.md 文件或包含它的技能目录。'
          : '请选择包含 keeco.yaml、plugin.json、package.json 或 SKILL.md 的目录。'
      )
    );
  return inspectLocalEntries(format, entries);
}

export type LocalPluginPreview = Awaited<ReturnType<typeof readLocalPlugin>>;
