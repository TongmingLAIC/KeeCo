import type { LocalActor } from './app-core.js';
import {
  assetLocalization,
  isStandaloneSkillRevision,
  isUserInvocableSkill,
  type InstalledSkillEntry,
  type InstalledSkillCatalog
} from '@keeco/contracts';
import {
  standardInstallationInScope,
  StandardPluginError,
  type StandardPluginService
} from '@keeco/plugin-platform';
import { SkillError, type SkillService, type SkillHubAcquisitionService } from '@keeco/skills';
import type { AppStoreManagementService } from '@keeco/plugin-platform/resources';
import { storeItemOrigin } from '@keeco/plugin-platform/resources';
import type { PluginResourceRequestPrincipal } from './plugin-resources.js';
import { catalogDetails, standardPluginCatalogEntry } from './standard-plugin-catalog-entry.js';
import type { StandardPluginRoutesOptions } from './standard-plugin-import.js';
import { installedSkillGuide, type SkillGuideHost } from './installed-skill-guide.js';
import { bundledSkillProvider, installedSkillProviders, skillGuides } from './skill-providers.js';
import { shippedSkillInvocation } from '@keeco/plugins/composition/skill-offers';

export interface InstalledCatalogOptions {
  /** Host-authenticated discovery only; skill use keeps its live installation checks. */
  metadataOnly?: boolean;
  standard?: StandardPluginService | null;
  workspaceId?: string;
  service: SkillService | null;
  guideHost?: SkillGuideHost;
  builtinSkills?: (actor: Actor) => Promise<InstalledSkillEntry[]>;
  standardSkillPublication?: (tenantId: string, acquisitionKey: string) => Promise<string | null>;
  hostBundles?: StandardPluginRoutesOptions['hostBundles'];
  skillOrigins?: (
    actor: LocalActor
  ) => ReturnType<NonNullable<StandardPluginRoutesOptions['skillOrigins']>>;
  acquisitionsFor?: (tenantId: string) => SkillHubAcquisitionService | null;
  resourceManagement?: () => AppStoreManagementService | undefined;
}
type Actor = { tenantId: string; userId: string };
type Version = InstalledSkillEntry['versions'][number];
function single(skillId: string, revisionId: string, label: string): Version {
  return { label, selections: [{ skillId, revisionId }] };
}
function packageText(text: string | Record<string, string | undefined> | undefined) {
  return typeof text === 'string' ? text : { zh: text?.['zh-CN'], en: text?.en };
}
async function standardEntries(
  options: InstalledCatalogOptions,
  actor: Actor,
  principalOwner: PluginResourceRequestPrincipal | null,
  guides: readonly InstalledSkillEntry[]
) {
  if (!options.standard || !options.service) return [];
  const service = options.service;
  const principal = {
    tenantId: actor.tenantId,
    subjectId: actor.userId,
    subjectKind: 'user' as const
  };
  const rows = await options.standard[
    options.metadataOnly ? 'installationContext' : 'listInstallations'
  ](principal).catch((error: unknown) => {
    if (error instanceof StandardPluginError && error.code === 'unauthorized') return [];
    throw error;
  });
  const origins =
    principalOwner?.owner.kind === 'local-owner'
      ? await options.skillOrigins?.({ ...actor, ownerId: principalOwner.owner.id })
      : undefined;
  const entries: InstalledSkillEntry[] = [];
  const pending: Array<() => Promise<void>> = [];
  for (const { installation, control, revision } of rows) {
    if (
      installation.observedState === 'tombstoned' ||
      !standardInstallationInScope(installation, principal, options.workspaceId)
    )
      continue;
    const pkg = standardPluginCatalogEntry(revision, options.hostBundles ?? []);
    const declared = pkg.contents?.skills ?? [];
    const members = [
      ...declared.map((d) => ({
        ...d,
        slug: 'slug' in d ? String(d.slug) : d.key,
        component: revision.components.find(
          (c) => c.kind === 'agent-skill' && (c.name === d.key || c.id === d.linkComponent)
        )
      })),
      ...pkg.components
        .filter(
          (c) =>
            c.kind === 'agent-skill' &&
            !declared.some((d) => d.key === c.id || d.key === c.name || d.linkComponent === c.id)
        )
        .map((c) => ({
          key: c.id,
          slug: c.name,
          icon: 'icon' in c ? c.icon : undefined,
          name: 'displayName' in c ? c.displayName : c.name,
          summary: 'summary' in c ? c.summary : '',
          component: revision.components.find((part) => part.id === c.id)
        }))
    ];
    const enabled =
      installation.desiredState === 'enabled' &&
      ['active', 'partially_active'].includes(installation.observedState) &&
      control.phase === 'idle';
    for (const member of members) {
      if (
        guides.some(
          ({ source }) =>
            source.kind === 'builtin' &&
            revision.packageKey === source.packageKey &&
            member.component?.id === source.memberKey
        ) &&
        catalogDetails(revision.packageKey)?.shipped?.(revision.digest)
      )
        continue;
      const text = assetLocalization({
        name: packageText(member.name),
        description: packageText(member.summary)
      });
      const framework = origins?.find(
        (o) => o.installationId === installation.id && o.packageId === revision.packageId
      )?.label;
      const icon = ('icon' in member && typeof member.icon === 'string' && member.icon) || pkg.icon;
      const entry: InstalledSkillEntry = {
        ...text,
        ...(icon ? { icon } : {}),
        name: text.name || member.slug,
        skillId: null,
        state: installation.observedState,
        versions: [],
        // A framework import always belongs to the host's user, whatever package name it carries.
        origin: framework ? 'user' : pkg.origin,
        source: {
          kind: 'standard',
          installationId: installation.id,
          packageKey: revision.packageKey,
          standalone: isStandaloneSkillRevision(revision),
          packageId: revision.packageId,
          memberKey: member.key,
          slug: member.slug,
          publisher: assetLocalization({ name: packageText(pkg.name) }),
          ...(framework ? { framework } : {})
        }
      };
      entries.push(entry);
      if (!enabled) continue;
      pending.push(async () => {
        const binding = control.acquisitions.find(
          (a) =>
            a.componentId === member.component?.id &&
            a.packageId === revision.packageId &&
            !a.released &&
            a.resourceId
        );
        if (binding?.resourceId) {
          const version = await service.getRevision(actor.tenantId, binding.resourceId);
          const skill = await service.getSkill(actor.tenantId, { id: version.skillId });
          entry.skillId = skill.id;
          if (
            skill.status === 'active' &&
            version.status === 'ready' &&
            !version.revoked &&
            (await options.standardSkillPublication?.(actor.tenantId, binding.key))
          ) {
            if (entry.origin === 'builtin' && installation.scopeKind === 'user')
              Object.assign(
                entry,
                shippedSkillInvocation(revision, binding.componentId, version.sourceDigest)
              );
            entry.versions.push(
              single(
                skill.id,
                version.id,
                revision.originalVersion ?? String(version.revisionNumber)
              )
            );
          }
        } else if (pkg.hostKey && !member.component) {
          const source = bundledSkillProvider(revision.packageKey)?.source;
          if (!source || source.bundle !== pkg.hostKey) return;
          const skill = await service
            .getSkill(actor.tenantId, { key: member.key })
            .catch((error: unknown) => {
              if (error instanceof SkillError && error.code === 'skill_not_found') return null;
              throw error;
            });
          if (
            skill?.createdBy === source.actor &&
            skill.status === 'active' &&
            skill.latestRevisionId &&
            skill.latestRevisionStatus === 'ready' &&
            !skill.latestRevisionRevoked
          ) {
            entry.skillId = skill.id;
            entry.versions.push(
              single(skill.id, skill.latestRevisionId, String(skill.latestRevisionNumber))
            );
          }
        }
      });
    }
  }
  const concurrency = Math.min(8, pending.length);
  let next = 0;
  let failed = false;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (!failed && next < pending.length) {
        const index = next++;
        try {
          await pending[index]!();
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    })
  );
  return entries;
}

async function publishedEntries(
  options: InstalledCatalogOptions,
  principal: PluginResourceRequestPrincipal | null
) {
  const service = options.resourceManagement?.();
  if (!principal) return [];
  if (!service && options.resourceManagement)
    throw new Error('Skill installation service unavailable');
  if (!service) return [];
  const owner = await service.resolveOwner(principal);
  const entries: InstalledSkillEntry[] = [];
  for (const listed of await service.listInstallations(owner, 'skill')) {
    if (listed.realizationState === 'uninstalled') continue;
    const detail = await service.installation(owner, listed.id, 8);
    const row = detail.installation;
    if (row.realizationState === 'uninstalled') continue;
    const resource = detail.resource ?? (await service.detail(owner, row.itemId));
    if (row.id !== listed.id || resource.item.kind !== 'skill' || resource.item.id !== row.itemId)
      throw new Error('Skill installation changed');
    const entry: InstalledSkillEntry = {
      name: resource.item.name,
      description: resource.item.summary,
      skillId: null,
      state:
        row.realizationState === 'ready'
          ? row.admissionOpen && row.desiredState === 'enabled'
            ? 'active'
            : 'unavailable'
          : row.realizationState,
      origin: storeItemOrigin(resource.item, owner, undefined),
      source: {
        kind: 'published',
        installationId: row.id,
        itemId: row.itemId,
        publisher: resource.item.publisherName,
        enterprise: row.owner.kind === 'enterprise'
      },
      versions: []
    };
    if (entry.state === 'active' && detail.actions.useInSessionAvailable) {
      const { skills } = await service.sessionSelection(owner, row.id, 8);
      if (!skills.length || skills.some((s) => s.storeInstallationId !== row.id))
        throw new Error('Skill installation changed');
      entry.skillId = skills[0]!.skillId;
      entry.versions.push({
        label: detail.effective?.version?.label ?? resource.version.label,
        selections: skills
      });
    }
    entries.push(entry);
  }
  return entries;
}

async function communityEntries(options: InstalledCatalogOptions, actor: Actor) {
  const entries = new Map<string, InstalledSkillEntry>();
  const hub = options.acquisitionsFor?.(actor.tenantId);
  for (const { record, skill, revision } of hub ? await hub.listInstalled(actor.tenantId) : []) {
    if (skill?.status !== 'active') continue;
    const text = assetLocalization(skill);
    const entry: InstalledSkillEntry = entries.get(skill.id) ?? {
      ...text,
      name: text.name || skill.key,
      skillId: skill.id,
      state: 'installed',
      origin: 'community',
      source: {
        kind: 'community',
        sourceKey: record.sourceKey,
        remoteAssetId: record.remoteAssetId
      },
      versions: []
    };
    entries.set(skill.id, entry);
    if (
      !revision ||
      revision.status !== 'ready' ||
      revision.revoked ||
      revision.id !== record.localRevisionId ||
      !record.publicationDigest ||
      entry.versions.some((v) => v.selections[0]?.revisionId === revision.id)
    )
      continue;
    const version = {
      ...single(skill.id, revision.id, record.actualVersion ?? revision.id),
      acquisitionId: record.id
    };
    if (revision.id === skill.latestRevisionId) entry.versions.unshift(version);
    else entry.versions.push(version);
  }
  return [...entries.values()];
}

// Legacy direct imports have immutable importedSource evidence, independent of any marketplace grant.
async function importedEntries(
  options: InstalledCatalogOptions,
  actor: Actor,
  skills: Awaited<ReturnType<SkillService['listSkills']>>
) {
  const service = options.service;
  if (!service) return [];
  const entries: InstalledSkillEntry[] = [];
  for (const skill of skills) {
    if (
      skill.status !== 'active' ||
      skill.createdBy !== actor.userId ||
      !skill.key.startsWith('github.')
    )
      continue;
    const revisions = (await service.listRevisions(actor.tenantId, skill.id))
      .filter((r) => r.importedSource && !r.externalSource)
      .sort((a, b) => b.revisionNumber - a.revisionNumber);
    const first = revisions[0];
    if (!first?.importedSource) continue;
    const text = assetLocalization(skill);
    entries.push({
      ...text,
      name: text.name || skill.key,
      skillId: skill.id,
      state: 'installed',
      origin: 'community',
      source: { kind: 'imported', remoteAssetId: first.importedSource.sourceUrl },
      versions: revisions
        .filter((r) => r.status === 'ready' && !r.revoked)
        .map((r) => single(skill.id, r.id, String(r.revisionNumber)))
    });
  }
  return entries;
}

export async function installedSkillCatalog(
  options: InstalledCatalogOptions,
  actor: Actor,
  principal: PluginResourceRequestPrincipal | null,
  canReadPlugins: boolean
): Promise<InstalledSkillCatalog> {
  const { service, guideHost } = options;
  const guides =
    canReadPlugins && service && guideHost
      ? skillGuides.map((guide) =>
          installedSkillGuide(guide, guideHost, actor, service).then((entry) =>
            entry ? [entry] : []
          )
        )
      : [];
  const skills = service?.listSkills(actor.tenantId) ?? Promise.resolve([]);
  const sources = [
    [
      'standard',
      canReadPlugins
        ? Promise.all(guides.map((guide) => guide.catch(() => []))).then((entries) =>
            standardEntries(options, actor, principal, entries.flat())
          )
        : []
    ],
    ['published', publishedEntries(options, principal)],
    ['community', communityEntries(options, actor)],
    ['imported', skills.then((rows) => importedEntries(options, actor, rows))],
    ...guides.map((guide) => ['builtin', guide] as const),
    ['builtin', options.builtinSkills?.(actor) ?? []],
    ...installedSkillProviders.map(
      (installed) =>
        [
          'builtin',
          canReadPlugins ? skills.then((rows) => installed(actor.tenantId, rows)) : []
        ] as const
    )
  ] as const;
  const results = await Promise.allSettled(sources.map(([, entries]) => entries));
  const catalog: InstalledSkillCatalog = { data: [], unavailable: [] };
  for (const [index, result] of results.entries()) {
    const [source] = sources[index]!;
    if (result.status === 'fulfilled') {
      for (const entry of result.value) {
        catalog.data.push(
          isUserInvocableSkill(entry)
            ? entry
            : { ...entry, invocation: { model: entry.invocation?.model ?? true, user: false } }
        );
      }
    } else if (!catalog.unavailable.includes(source)) catalog.unavailable.push(source);
  }
  if (
    !catalog.data.length &&
    sources.every(([source]) => source === 'builtin' || catalog.unavailable.includes(source))
  )
    throw new SkillError('skill_unavailable', 'Installed skill catalog unavailable.');
  return catalog;
}
