import {
  localizedAsset,
  pluginPackagePathSchema,
  releasePluginDeclaration
} from '@keeco/contracts';
import type { ProjectFile } from '@keeco/developer';
import { agentPluginToManifest } from '@keeco/imports';
import { parseAgentSkill } from '@keeco/imports/agent-skill';
import { ProjectError, type ProjectActor } from '@keeco/session';
import { stringify } from 'yaml';
import { z } from 'zod';
import {
  captureAuthoredPlugin,
  captureAuthoredSkill,
  CreatorReviewError,
  creatorReviewWorkId,
  parseReviewPlugin,
  reviewPluginFiles,
  reviewSkillFiles,
  type ReviewAssets
} from './enterprise-creator-review-assets.js';

export const capabilitySource = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('skill'),
    id: creatorReviewWorkId,
    revisionId: creatorReviewWorkId.optional()
  }),
  z.strictObject({ kind: z.literal('plugin'), id: creatorReviewWorkId })
]);
type Source = z.infer<typeof capabilitySource>;
export type CapabilityAssets = Omit<ReviewAssets, 'agents'>;
type Owner = ProjectActor & { ownerId: string };
const denied = () => new ProjectError('project_denied', '请选择自己创建的本机作品。');
const changed = () => new ProjectError('project_conflict', '作品版本或文件已更改，请刷新后重试。');
const textFile = (path: string, text: string) => ({ path, content: Buffer.from(text) });
const apiVersion = 'keeco.dev/v1alpha1';
const root = (name: string, title: string) => ({
  apiVersion,
  kind: 'Plugin',
  metadata: { name, version: '0.1.0', title }
});

async function skillFiles(
  { skills, artifacts }: CapabilityAssets,
  actor: Owner,
  source: Extract<Source, { kind: 'skill' }>,
  name: string
) {
  const load = () =>
    captureAuthoredSkill(skills, actor, source.id, {
      ownerId: actor.ownerId,
      revisionId: source.revisionId
    });
  const { skill, revision, manifest } = await load();
  const bytes = await reviewSkillFiles({ skills, artifacts }, actor.tenantId, manifest);
  const original = (manifest.assets ?? []).map((asset) => {
    const content = bytes.get(asset.contentDigest);
    if (
      !content ||
      content.byteLength !== asset.sizeBytes ||
      pluginPackagePathSchema.parse(asset.path) !== asset.path
    )
      throw changed();
    return { path: asset.path, content };
  });
  const profile = localizedAsset(skill, 'zh-CN');
  const title = profile.name.trim() || name;
  const description = (profile.description.trim() || title).slice(0, 1024);
  const entry =
    original.find((file) => file.path === manifest.entry) ??
    textFile('SKILL.md', manifest.instructionTemplate ?? '');
  let directory = name;
  try {
    directory = parseAgentSkill(entry.content).name;
  } catch {
    if (!new TextDecoder('utf-8', { fatal: true }).decode(entry.content).trim()) throw changed();
    entry.content = Buffer.concat([
      Buffer.from('---\n' + stringify({ name, description }, { lineWidth: 0 }) + '---\n'),
      entry.content
    ]);
  }
  const path = 'skills/' + directory + '/';
  const files: ProjectFile[] = [
    textFile(
      'keeco.yaml',
      stringify({ ...root(name, title), spec: { contains: { skills: [name] } } }) +
        '---\n' +
        stringify({
          apiVersion,
          kind: 'Skill',
          metadata: { name, title, description },
          spec: {
            path: path + 'SKILL.md',
            ...(directory === name ? {} : { sourceName: directory })
          }
        })
    ),
    { path: path + 'SKILL.md', content: entry.content },
    ...original
      .filter((file) => file.path !== entry.path)
      .map((file) => ({ ...file, path: path + file.path }))
  ];
  for (const [kind, hash] of [
    ['input', manifest.inputSchemaDigest],
    ['output', manifest.outputSchemaDigest]
  ] as const)
    if (bytes.has(hash))
      files.push({ path: 'schemas/' + kind + '.json', content: bytes.get(hash)! });
  const current = await load();
  if (
    current.revision.id !== revision.id ||
    current.revision.manifestDigest !== revision.manifestDigest
  )
    throw changed();
  return files;
}

function bundleManifest(supply: ReturnType<typeof parseReviewPlugin>, name: string) {
  const declaration = releasePluginDeclaration(supply);
  if (!declaration) return root(name, supply.packageKey);
  const current = declaration.specVersion === '1.1' ? declaration : undefined;
  return {
    apiVersion,
    kind: 'Plugin',
    metadata: {
      name,
      title: declaration.displayName,
      description: declaration.summary,
      version: supply.originalVersion ?? '0.1.0',
      purpose: declaration.purpose,
      developer: current?.developer,
      source: current?.source,
      section: current?.section
    },
    spec: {
      platforms: current?.platforms,
      requires: current?.requires,
      connections:
        current?.connections &&
        Object.fromEntries(current.connections.map(({ id, ...row }) => [id, row])),
      permissions:
        current?.permissions &&
        Object.fromEntries(
          current.permissions.map(({ id, ...row }, order) => [id, { ...row, order }])
        ),
      operations: Object.fromEntries(
        declaration.capabilities.map(({ id, permissions, ...operation }) => [
          id,
          {
            ...operation,
            permissions: Object.fromEntries(
              permissions.map(({ scopeAlternatives, ...permission }, i) => [
                i,
                {
                  ...permission,
                  scopeAlternatives:
                    scopeAlternatives && Object.fromEntries(scopeAlternatives.entries())
                }
              ])
            )
          }
        ])
      )
    }
  };
}

async function pluginFiles(
  { plugins, artifacts }: CapabilityAssets,
  actor: Owner,
  id: string,
  name: string
) {
  if (!artifacts || !plugins) throw changed();
  const revision = async () =>
    (await captureAuthoredPlugin(plugins, actor, id, { kind: 'local-owner', id: actor.ownerId }))
      .snapshot.revision;
  const item = await revision();
  if (item.tenantId !== actor.tenantId) throw denied();
  const files = await reviewPluginFiles(artifacts, item);
  const supply = parseReviewPlugin(item, files);
  if (!files.some((file) => file.path === 'keeco.yaml')) {
    if (item.format === 'bundle')
      files.push(textFile('keeco.yaml', stringify(bundleManifest(supply, name))));
    else {
      const converted = agentPluginToManifest({
        market: 'agent-plugins',
        files,
        directories: item.directories
      });
      files.push(converted.files.find((file) => file.path === 'keeco.yaml')!);
    }
  }
  if ((await revision()).digest !== item.digest) throw changed();
  return files;
}

export async function capabilitySourceFiles(
  assets: CapabilityAssets,
  actor: Owner,
  source: Source,
  name: string
) {
  try {
    const files =
      source.kind === 'skill'
        ? await skillFiles(assets, actor, source, name)
        : await pluginFiles(assets, actor, source.id, name);
    const paths = new Set<string>();
    for (const file of files) {
      const path = pluginPackagePathSchema.parse(file.path);
      const key = path.normalize('NFC').toLowerCase();
      if (path !== file.path || key.split('/').includes('.git') || paths.has(key)) throw changed();
      paths.add(key);
    }
    const directories = new Set<string>();
    for (const path of paths) {
      const parts = path.split('/');
      while (parts.length > 1) {
        parts.pop();
        const directory = parts.join('/');
        if (paths.has(directory)) throw changed();
        directories.add(directory);
      }
    }
    if (
      files.length + directories.size > 4000 ||
      files.reduce((size, file) => size + file.content.byteLength, 0) > 32 * 1024 * 1024
    )
      throw new ProjectError('project_file_quota', '作品超过能力项目文件数量或大小限制。');
    return files;
  } catch (error) {
    if (error instanceof ProjectError) throw error;
    if (error instanceof CreatorReviewError && error.status === 404) throw denied();
    throw changed();
  }
}
