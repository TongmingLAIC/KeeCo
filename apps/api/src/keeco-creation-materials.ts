import { readFileSync } from 'node:fs';
import {
  keecoCreationKinds,
  keecoCreationPlugin,
  parseResourceIcon,
  type KeeCoCreationKind
} from '@keeco/contracts';
import { importManifestPackage, parseAgentSkill } from '@keeco/imports';
import { parseManifest } from '@keeco/imports/manifest';
import {
  StandardPluginError,
  trustedStandardUser,
  type StandardPluginService
} from '@keeco/plugin-platform';
import type { SkillService } from '@keeco/skills';
import { z } from 'zod';

const directory = new URL('../../../packages/plugins/src/modules/authoring/', import.meta.url);
const source = readFileSync(new URL('keeco.yaml', directory));
const manifest = parseManifest(source.toString('utf8'));
const paths = new Set(
  [...manifest.resources.values()].flatMap(({ metadata, spec }) => {
    const icon = parseResourceIcon(metadata.icon);
    return [...(spec.path ? [spec.path] : []), ...(icon && 'path' in icon ? [icon.path] : [])];
  })
);
const files = [
  { path: 'keeco.yaml', content: source },
  ...[...paths].map((path) => ({ path, content: readFileSync(new URL('./' + path, directory)) }))
];
export const creationPackage = importManifestPackage(files).supply;
const { packageKey } = creationPackage;
const modeSchema = z.enum(['create', 'optimize']);
const kindSchema = z.enum(keecoCreationKinds);
const declarations = [...manifest.resources].flatMap(([key, part]) => {
  const kind = part.metadata.labels?.['keeco.dev/creation-kind'];
  const mode = part.metadata.labels?.['keeco.dev/creation-mode'];
  if (kind === undefined && mode === undefined) return [];
  if (part.kind !== 'Skill') throw Error(key + ' must be a creation skill');
  return [[kindSchema.parse(kind) + ':' + modeSchema.parse(mode), part.metadata.name] as const];
});
const roles = new Map(declarations);
if (
  packageKey !== keecoCreationPlugin.packageKey ||
  roles.size !== declarations.length ||
  roles.size !== keecoCreationKinds.length * modeSchema.options.length
)
  throw Error('KeeCo-Creation requires a distinct skill for each resource and operation');

export function creationMaterials(
  service: StandardPluginService,
  skills: SkillService,
  user: { tenantId: string; userId: string }
) {
  const actor = trustedStandardUser(user.tenantId, user.userId);
  const installations = async () =>
    (await service.listInstallations(actor, undefined, packageKey)).filter(
      ({ installation }) =>
        installation.scopeKind === 'user' && installation.scopeId === user.userId
    );
  async function seed(enabled: boolean) {
    if ((await installations()).length) return;
    const head = (await service.listRevisions(actor, packageKey))[0];
    if (head && head.digest !== creationPackage.digest) return;
    const revision =
      head ??
      (await service.importPackage(
        actor,
        creationPackage,
        'shipped:' + creationPackage.digest,
        null,
        undefined,
        { channel: 'builtin' }
      ));
    const installation = await service.install(actor, {
      packageId: revision.packageId,
      scopeKind: 'user',
      scopeId: actor.subjectId,
      idempotencyKey: 'shipped:' + packageKey + ':' + actor.subjectId
    });
    if (enabled && installation.observedState === 'installed_disabled')
      await service.enable(actor, installation.id, installation.controlVersion);
  }

  async function current() {
    const rows = (await installations()).filter(
      ({ installation }) => installation.observedState !== 'tombstoned'
    );
    if (rows.length !== 1) return;
    const { installation, revision, control } = rows[0]!;
    if (
      installation.desiredState !== 'enabled' ||
      installation.observedState !== 'active' ||
      control.phase !== 'idle' ||
      revision.packageKey !== packageKey ||
      revision.components.some((component) => component.kind !== 'agent-skill') ||
      !creationPackage.components.every(({ id, name }) =>
        revision.components.some((component) => component.id === id && component.name === name)
      )
    )
      return;
    try {
      await service.authorizeComponent(
        actor,
        installation.id,
        'skill:keeco-creation',
        installation.controlVersion,
        revision.digest
      );
    } catch (error) {
      if (error instanceof StandardPluginError) return;
      throw error;
    }
    const pin = [installation.id, revision.digest, installation.controlVersion].join(':');
    return { installation, revision, pin };
  }

  async function guidance(input: {
    kind: KeeCoCreationKind;
    packageKind: KeeCoCreationKind;
    mode: z.infer<typeof modeSchema>;
    compact: boolean;
  }) {
    const selected = await current();
    if (!selected) throw Error('创作插件当前不可用。');
    const { installation, revision, pin } = selected;
    const name = roles.get(input.kind + ':' + input.mode)!;
    const instructions = await Promise.all(
      [
        name,
        ...(input.compact ? [] : ['keeco-creation']),
        ...(input.packageKind === 'Plugin' ? ['keeco-package-assembly'] : [])
      ].map(async (slug) => {
        const binding = await service.componentBinding(actor, installation.id, 'skill:' + slug);
        if (
          binding.packageId !== revision.packageId ||
          binding.controlVersion !== installation.controlVersion
        )
          throw Error('创作插件版本已变更。');
        const { text } = await skills.readInstruction(actor.tenantId, binding.resourceId);
        const skill = parseAgentSkill(Buffer.from(text), slug);
        if (
          !skill.body.trim() ||
          !revision.assets.some(
            (asset) =>
              asset.path === 'skills/' + slug + '/SKILL.md' && asset.digest === skill.digest
          )
        )
          throw Error('创作技能正文校验失败。');
        return skill.body;
      })
    );
    return { key: 'Skill/' + name, instructions, pin };
  }
  return {
    seed,
    current,
    guidance,
    listen: (refresh: () => Promise<void>) =>
      service.onInstallationChange(actor.tenantId, packageKey, refresh)
  };
}
