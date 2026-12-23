import {
  localizedAssetField,
  type ExternalAgentAvailability,
  type SessionCatalogItem
} from '@keeco/contracts';
import { AgentPlatformError, type AgentReleaseRecord, type AgentSpec } from '@keeco/agent-platform';
import { definitionDetail, labels, storeDetail } from './details.js';
import { sessionGrantTargets } from '../session-catalog.js';
import type {
  CatalogRow,
  CatalogSources,
  SessionCatalogActor,
  SessionCatalogStore
} from '../session-catalog.js';

export async function agentItems(
  sources: CatalogSources,
  actor: SessionCatalogActor,
  id?: string,
  searching = false
): Promise<CatalogRow[]> {
  const agents = sources.agents();
  if (!agents) throw new Error('agent_catalog_unavailable');
  const rows = await agents.lifecycle.listInstallations(actor.tenantId);
  const candidates: { release: AgentReleaseRecord; item: CatalogRow; spec?: AgentSpec }[] = [];
  for (const row of rows) {
    const { tenantId, agentId } = row;
    if (id && agentId !== id) continue;
    if (tenantId !== actor.tenantId || (row.status !== 'installed' && row.status !== 'uninstalled'))
      continue;
    try {
      const installed = row.status === 'installed';
      const { release, canonicalSpec } = installed
        ? await agents.lifecycle.resolveInstalledConfig({
            tenantId,
            agentId,
            personalUseBy: actor.userId
          })
        : await agents.lifecycle.resolveReleaseConfig({
            tenantId,
            agentId,
            releaseId: row.releaseId
          });
      // An uninstalled pin still needs a live release and the same audience as an installed one.
      if (release.audience === 'personal' && release.createdBy !== actor.userId) continue;
      const { metadata } = canonicalSpec;
      candidates.push({
        release,
        ...(id || (searching && installed) ? { spec: canonicalSpec } : {}),
        item: {
          kind: 'agent',
          id: agentId,
          keywords: [
            ...(metadata.tags ?? []),
            metadata.key,
            localizedAssetField(metadata, 'name', 'en'),
            localizedAssetField(metadata, 'description', 'en')
          ],
          name: localizedAssetField(metadata, 'name'),
          description: localizedAssetField(metadata, 'description'),
          status: installed ? 'ready' : 'not-installed',
          url: '/market/agents'
        }
      });
    } catch (error) {
      if (!(error instanceof AgentPlatformError)) throw error;
    }
  }
  if (!candidates.length) return [];
  const granted = await agents.grantedReleases?.(
    actor,
    candidates.map(({ release }) => release)
  );
  const denied: { release: AgentReleaseRecord; item: CatalogRow }[] = [];
  const items: CatalogRow[] = [];
  for (const { release, item, spec } of candidates) {
    if (granted && !granted.has(release.id)) {
      if (item.status === 'ready' && release.audience === 'store') denied.push({ release, item });
      continue;
    }
    if (item.status === 'ready') item.revision = release.id;
    if (spec) {
      const declaration = {
        ...definitionDetail(spec),
        definition: item.status === 'ready' ? 'installed' : 'release',
        ...('capabilityPolicy' in spec && spec.capabilityPolicy
          ? { capabilityPolicy: spec.capabilityPolicy }
          : {}),
        capabilities: labels([
          ...spec.experience.surfaces.map((surface) => surface.kind),
          ...(spec.protocolPolicy?.a2a ? ['a2a'] : [])
        ])
      } as const;
      if (id) item.detail = declaration;
      else if (searching && item.status === 'ready') {
        const network = spec.executionRequirements.networkPolicy;
        item.contracts = [
          {
            volatile: true,
            objects: declaration.tags ?? [],
            inputs: declaration.inputs ?? [],
            outputs: declaration.outputs ?? [],
            constraints: labels([
              network === 'isolated' || network === 'denied' ? 'network denied' : network,
              ...(declaration.deploymentTarget ? [declaration.deploymentTarget] : []),
              ...(declaration.triggers ?? []),
              ...declaration.capabilities
            ])
          }
        ];
      }
    }
    items.push(item);
  }
  if (denied.length && agents.ungrantedCards) {
    const visible = await agents.ungrantedCards(
      actor,
      denied.map(({ release }) => release)
    );
    for (const { release, item } of denied) {
      if (!visible.has(release.id) || release.agentId !== item.id) continue;
      item.status = 'unauthorized';
      item.admissionReason = 'enterprise_grant_required';
      actor[sessionGrantTargets]?.set(item, [{ kind: 'Agent', id: release.agentId }]);
      items.push(item);
    }
  }
  return items;
}

function externalAgentStatus(row: ExternalAgentAvailability): SessionCatalogItem['status'] {
  switch (row.state) {
    case 'not-installed':
    case 'disabled':
      return row.state;
    case 'authorization-required':
      return 'unauthorized';
    case 'unsupported':
      return 'unavailable';
    case 'available':
      return row.installed && row.available ? 'ready' : 'unavailable';
    default:
      return 'setup-required';
  }
}

export async function publishedAgentItems(
  store: NonNullable<Awaited<ReturnType<SessionCatalogStore>>>,
  onPartial: () => void,
  id?: string,
  searching = false
): Promise<CatalogRow[]> {
  const rows = await store.service.listInstallations(store.owner, 'agent');
  const results = await Promise.allSettled(
    rows
      .filter((row) => !id || row.id === id)
      .map(async (row): Promise<CatalogRow> => {
        const detail = await store.service.installation(store.owner, row.id, 8, true);
        const { installation } = detail;
        const uninstalled = installation.realizationState === 'uninstalled';
        // A retained installation record does not establish current catalog visibility.
        const resource =
          !uninstalled && detail.resource
            ? detail.resource
            : await store.service.detail(store.owner, row.itemId);
        if (
          installation.id !== row.id ||
          resource.item.kind !== 'agent' ||
          resource.item.id !== installation.itemId
        )
          throw new Error('agent_installation_selection_mismatch');
        const { desiredState, realizationState } = installation;
        let status: SessionCatalogItem['status'] = 'unavailable';
        if (uninstalled) status = 'not-installed';
        else if (desiredState === 'disabled' || realizationState === 'disabled')
          status = 'disabled';
        else if (desiredState === 'enabled') {
          if (realizationState === 'pending') status = 'setup-required';
          if (
            realizationState === 'ready' &&
            installation.admissionOpen &&
            detail.actions.useInSessionAvailable
          )
            status = 'ready';
        }
        const declared =
          searching &&
          status === 'ready' &&
          resource.version &&
          detail.effective?.version?.id === resource.version.id
            ? labels(resource.version.manifest.capabilities.map((capability) => capability.name))
            : [];
        return {
          kind: 'agent',
          id: installation.id,
          name: resource.item.name,
          description: resource.item.summary,
          ...(declared.length
            ? { contracts: declared.map((operation) => ({ operation, volatile: true })) }
            : {}),
          ...(id && resource.version
            ? { detail: storeDetail(resource.item, resource.version) }
            : {}),
          ...(!uninstalled && installation.effectiveRevisionId
            ? { revision: installation.effectiveRevisionId }
            : {}),
          status,
          url:
            '/market/agents?' +
            new URLSearchParams({
              plugin: 'resource:' + resource.item.id,
              ...(!uninstalled ? { installation: installation.id } : {})
            })
        };
      })
  );
  if (results.some((result) => result.status === 'rejected')) onPartial();
  return results.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
}

export function externalAgentItems(
  actor: SessionCatalogActor,
  rows: readonly ExternalAgentAvailability[],
  authorized: CatalogSources['externalAgentAuthorized'],
  id?: string,
  searching = false
) {
  return Promise.all(
    rows
      .filter((row) => !id || row.provider === id)
      .map(async (row): Promise<CatalogRow> => {
        let status = externalAgentStatus(row);
        let description = row.message;
        if (status === 'ready') {
          const allowed = await authorized?.(actor, row.provider).catch(() => undefined);
          if (allowed !== true) {
            status = allowed === false ? 'unauthorized' : 'unavailable';
            description =
              allowed === false ? '请在智能体设置中启用此智能体' : '暂时无法确认此智能体的授权状态';
          }
        }
        const protocols =
          (id || searching) && status === 'ready'
            ? labels(
                row.supportedProtocols ?? (row.connectionProtocol ? [row.connectionProtocol] : [])
              )
            : [];
        return {
          kind: 'agent',
          id: row.provider,
          name: row.name,
          description,
          status,
          ...(searching && status === 'ready' && protocols.length
            ? { contracts: [{ constraints: protocols, volatile: true }] }
            : {}),
          ...(id && status === 'ready'
            ? {
                detail: {
                  distribution: 'external',
                  capabilities: protocols
                }
              }
            : {}),
          url: '/market/agents?external=' + encodeURIComponent(row.provider)
        };
      })
  );
}
