import type { StandardActor, StandardPluginService } from '@keeco/plugin-platform';
import { documentAssetLocalization, localizedAssetField } from '@keeco/contracts';
import {
  hostedMemoryDeclaration,
  isLinkeeMemRegistration,
  linkeeMemConnection,
  type LibraryAccess,
  type MemoryLibraryRegistration,
  type MemoryServerStatus
} from '../public.js';
import type { SkillCatalogSession } from '../../../composition/slots/skill.provider.js';
import { libraryAccess } from './library-access.js';
import { isShippedLinkeeMemDigest } from './offer.js';

export function ownedMemoryLibraryComponent(
  actor: StandardActor,
  {
    installation,
    revision
  }: Pick<Awaited<ReturnType<StandardPluginService['inspect']>>, 'installation' | 'revision'>
) {
  if (
    actor.subjectKind === 'user' &&
    installation.scopeKind === 'user' &&
    installation.scopeId === actor.subjectId &&
    installation.observedState !== 'tombstoned'
  )
    return revision.components.find(
      (c) => c.kind === 'mcp-server' && isLinkeeMemRegistration(revision.packageKey, c.id)
    );
}

export interface MemoryLibraryBinding {
  packageDigest: string;
  controlVersion: number;
  toolCount: number;
  access: LibraryAccess;
}

export type BrowsableMemoryLibraries = (
  actor: StandardActor
) => Promise<ReadonlyMap<string, MemoryLibraryBinding>>;

/** Read owner admission metadata only. Opening the materials catalog never connects to a library. */
export async function browsableMemoryLibraries(
  session: SkillCatalogSession | null | undefined,
  actor: StandardActor,
  source: 'http-session' | 'trusted-local'
) {
  const available = new Map<string, MemoryLibraryBinding>();
  if (!session || actor.subjectKind !== 'user') return available;
  const ready = await session.owner.availableComponents({
    ...actor,
    workspaceId: session.workspaceId,
    source
  });
  for (const component of ready) {
    if (!isLinkeeMemRegistration(component.packageKey, component.componentId)) continue;
    const tools = new Set(component.tools.map((tool) => tool.name));
    available.set(component.installationId, {
      packageDigest: component.packageDigest,
      controlVersion: component.controlVersion,
      toolCount: tools.size,
      access: libraryAccess(tools)
    });
  }
  return available;
}

export async function readyMemoryLibraries(
  session: SkillCatalogSession,
  actor: StandardActor,
  source: 'http-session' | 'trusted-local'
) {
  const installations = await session.service.installationContext(actor, 'mcp-server');
  const owned = installations.filter(
    (row) =>
      ['active', 'partially_active'].includes(row.installation.observedState) &&
      ownedMemoryLibraryComponent(actor, row)
  );
  if (!owned.length) return [];
  const live = await browsableMemoryLibraries(session, actor, source);
  return owned.flatMap((row) => {
    const binding = live.get(row.installation.id);
    return binding?.toolCount &&
      binding.packageDigest === row.revision.digest &&
      binding.controlVersion === row.installation.controlVersion
      ? [[row.installation.id, binding] as const]
      : [];
  });
}

export async function memoryLibraryRegistrations(
  actor: StandardActor,
  rows: Awaited<ReturnType<StandardPluginService['listInstallations']>>,
  coreState?: MemoryServerStatus,
  browsable?: BrowsableMemoryLibraries
) {
  const local = coreState?.localServer ?? coreState;
  const owned = rows.flatMap(({ installation, revision }) => {
    if (isShippedLinkeeMemDigest(revision.digest) && coreState?.installationId !== installation.id)
      return [];
    const component = ownedMemoryLibraryComponent(actor, { installation, revision });
    const config = component?.descriptor.config;
    if (
      config &&
      typeof config === 'object' &&
      'url' in config &&
      config.url === hostedMemoryDeclaration &&
      local?.libraryId !== installation.id
    )
      return [];
    return component ? [{ installation, revision, component }] : [];
  });
  const isEnabled = (status: string) => ['active', 'partially_active'].includes(status);
  const ready = owned.some(({ installation }) => isEnabled(installation.observedState))
    ? await browsable?.(actor)
    : undefined;
  const connections = owned.map(
    ({ installation, revision, component }): MemoryLibraryRegistration => {
      const candidate = ready?.get(installation.id);
      const binding =
        isEnabled(installation.observedState) &&
        candidate?.packageDigest === revision.digest &&
        candidate.controlVersion === installation.controlVersion
          ? candidate
          : undefined;
      const config = component.descriptor.config;
      const url =
        config && typeof config === 'object' && 'url' in config && typeof config.url === 'string'
          ? URL.parse(config.url)
          : null;
      const access = binding?.access ?? {
        sections: [],
        createExperience: false,
        saveSkill: false
      };
      return {
        installationId: installation.id,
        packageId: revision.packageId,
        packageKey: revision.packageKey,
        ...(local?.libraryId === installation.id ? { hostedMemory: true as const } : {}),
        ...(coreState?.installationId === installation.id
          ? { coreMemoryClient: true as const }
          : {}),
        name:
          coreState?.installationId === installation.id
            ? 'LinkeeMem'
            : revision.packageKey === linkeeMemConnection.serverName
              ? localizedAssetField(documentAssetLocalization(revision.originalManifest), 'name')
              : String(revision.originalManifest.description ?? 'LinkeeMem'),
        status: installation.observedState,
        ...(url && ['https:', 'http:'].includes(url.protocol)
          ? {
              serverOrigin:
                local?.libraryId === installation.id && local.engineOrigin
                  ? local.engineOrigin
                  : coreState?.installationId === installation.id && coreState.endpoint
                    ? new URL(coreState.endpoint).origin
                    : url.origin
            }
          : {}),
        ...(binding ? { availableToolCount: binding.toolCount } : {}),
        access,
        canBrowse: access.sections.length > 0
      };
    }
  );
  return { connections, ...(local?.state === 'starting' ? { hostedStarting: true } : {}) };
}
