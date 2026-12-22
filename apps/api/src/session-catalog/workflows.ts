import { localizedAssetField, type SessionCatalogDetail } from '@keeco/contracts';
import { personalDataOwnerId } from '@keeco/identity/portable';
import {
  AgentPlatformError,
  type WorkflowAuthoringService,
  type WorkflowInstallationActor,
  type WorkflowInstallationRecord,
  type WorkflowInstallationService,
  type WorkflowLifecycleService,
  type WorkflowRecord
} from '@keeco/plugins/agents';
import type { CatalogRow, SessionCatalogActor } from '../session-catalog.js';
import { workflowPublication } from '../workflow-catalog.js';
import { definitionDetail, labels, type CatalogRead } from './details.js';

export interface CatalogWorkflows {
  service: WorkflowAuthoringService;
  lifecycle: WorkflowLifecycleService;
  installations: WorkflowInstallationService;
  owner: WorkflowInstallationActor;
  canManage: boolean;
  granted?(ids: string[]): Promise<ReadonlySet<string>>;
}

type WorkflowInterface = { inputs: string[]; outputs: string[]; constraints: string[] };
export type WorkflowInterfaces = Map<string, WorkflowInterface>;

function verifiedPin(
  owner: WorkflowInstallationActor,
  row: WorkflowRecord,
  listed: WorkflowInstallationRecord,
  selected: WorkflowInstallationRecord
) {
  if (
    row.tenantId !== owner.tenantId ||
    selected.tenantId !== owner.tenantId ||
    selected.workflowId !== row.id ||
    selected.ownerId !== owner.ownerId ||
    selected.accountId !== owner.accountId ||
    listed.ownerId !== owner.ownerId ||
    listed.accountId !== owner.accountId ||
    selected.status !== 'installed' ||
    selected.id !== listed.id ||
    selected.version !== listed.version ||
    selected.releaseId !== listed.releaseId ||
    selected.runtimeRevisionId !== listed.runtimeRevisionId ||
    selected.runtimeRevisionDigest !== listed.runtimeRevisionDigest
  )
    throw new AgentPlatformError('agent_binding_drift', 'Installed workflow pin changed');
}

// Only an exact installed read may populate this cache. The caller must first
// reauthorize and verify the complete pin, including on a cache hit.
function workflowInterface(
  cache: WorkflowInterfaces,
  owner: WorkflowInstallationActor,
  pin: WorkflowInstallationRecord,
  detail?: SessionCatalogDetail
) {
  if ((!detail && !cache.size) || !/^sha256:[a-f0-9]{64}$/.test(pin.runtimeRevisionDigest)) return;
  const key = JSON.stringify([
    owner.ownerId,
    owner.accountId,
    owner.subjectId,
    owner.tenantId,
    pin.workflowId,
    pin.id,
    pin.version,
    pin.releaseId,
    pin.runtimeRevisionId,
    pin.runtimeRevisionDigest
  ]);
  const value = detail
    ? {
        inputs: labels(detail.inputs ?? []),
        outputs: labels(detail.outputs ?? []),
        constraints: labels([
          ...(detail.networkPolicy
            ? [
                detail.networkPolicy === 'denied' || detail.networkPolicy === 'isolated'
                  ? 'network denied'
                  : detail.networkPolicy
              ]
            : []),
          ...(detail.deploymentTarget ? [detail.deploymentTarget] : [])
        ])
      }
    : cache.get(key);
  if (!value) return;
  cache.delete(key);
  if (cache.size >= 32) cache.delete(cache.keys().next().value!);
  cache.set(key, value);
  return value;
}

async function installationsFor(source: CatalogWorkflows, id?: string) {
  const installed = new Map<string, WorkflowInstallationRecord>();
  const ownerId = personalDataOwnerId(source.owner);
  let beforeId: string | undefined;
  do {
    const rows = await source.installations.list(ownerId, {
      limit: 100,
      ...(beforeId ? { beforeId } : {})
    });
    for (const row of rows)
      if (
        row.tenantId === source.owner.tenantId &&
        row.status === 'installed' &&
        (!id || row.workflowId === id)
      )
        installed.set(row.workflowId, row);
    if (id && installed.has(id)) break;
    beforeId = rows.length === 100 ? rows.at(-1)?.id : undefined;
  } while (beforeId);
  return installed;
}

async function workflowItem(
  source: CatalogWorkflows,
  row: WorkflowRecord,
  installation: WorkflowInstallationRecord | undefined,
  granted: boolean,
  exact?: CatalogRead,
  interfaces?: WorkflowInterfaces
): Promise<CatalogRow> {
  const { releaseStatus, latestRelease } = await workflowPublication(source.lifecycle, row);
  const own = row.createdBy === source.owner.subjectId;
  const installable = own && latestRelease !== null;
  let status: CatalogRow['status'] =
    installation || releaseStatus === 'revoked'
      ? 'unavailable'
      : installable
        ? 'not-installed'
        : 'listed';
  let revision = latestRelease?.id;
  let detail: CatalogRow['detail'];
  let io: WorkflowInterface | undefined;
  if (installation) {
    // A newer published revision must never silently replace the owner's selected release.
    revision = installation.releaseId;
    if (own && granted) {
      try {
        if (exact) {
          const pinned = await source.installations.runContract(
            source.owner,
            installation.id,
            installation.version
          );
          verifiedPin(source.owner, row, installation, pinned.installation);
          detail = {
            ...definitionDetail(pinned.spec),
            ...exact.graph(pinned.spec, pinned.installation.runtimeRevisionDigest),
            definition: 'installed'
          };
          if (interfaces) workflowInterface(interfaces, source.owner, installation, detail);
        } else {
          const { installation: selected, runtime } = await source.installations.resolve(
            source.owner,
            installation.id,
            installation.version
          );
          verifiedPin(source.owner, row, installation, selected);
          if (
            !runtime ||
            runtime.id !== selected.runtimeRevisionId ||
            runtime.tenantId !== selected.tenantId ||
            runtime.workflowId !== selected.workflowId ||
            runtime.releaseId !== selected.releaseId ||
            runtime.runtimeRevisionDigest !== selected.runtimeRevisionDigest
          )
            throw new AgentPlatformError(
              'agent_binding_drift',
              'Installed workflow runtime changed'
            );
          if (interfaces) io = workflowInterface(interfaces, source.owner, installation);
        }
        status = 'ready';
      } catch (error) {
        if (!(error instanceof AgentPlatformError)) throw error;
      }
    }
  } else if (exact && own && granted) {
    if (latestRelease) {
      const runtime = await source.lifecycle.getRuntimeRevisionForRelease(
        row.tenantId,
        latestRelease.id
      );
      if (!runtime || runtime.workflowId !== row.id || runtime.releaseId !== latestRelease.id)
        throw new Error('workflow_catalog_release_changed');
      const pinned = await source.service.getRevision(row.tenantId, runtime.revisionId);
      if (
        pinned.workflowId !== row.id ||
        pinned.revisionDigest !== runtime.revisionDigest ||
        (await source.lifecycle.getRevocationForRelease(row.tenantId, latestRelease.id))
      )
        throw new Error('workflow_catalog_release_changed');
      detail = {
        ...definitionDetail(pinned.canonicalSpec),
        ...exact.graph(pinned.canonicalSpec, pinned.revisionDigest),
        definition: 'release'
      };
    } else if (releaseStatus === 'not_released') {
      const draft = await source.service.getDraft(row.tenantId, row.id);
      if (draft.workflowId !== row.id || draft.tenantId !== row.tenantId)
        throw new Error('workflow_catalog_draft_changed');
      detail = {
        ...definitionDetail(draft.spec),
        ...exact.graph(draft.spec, draft.digest),
        definition: 'draft'
      };
    }
  }
  const name = localizedAssetField(row, 'name');
  return {
    kind: 'workflow',
    id: row.id,
    name,
    description: localizedAssetField(row, 'description'),
    workflow: { tags: row.tags, releaseStatus, installed: !!installation },
    ...(interfaces && !exact && status === 'ready'
      ? {
          contracts: [
            {
              objects: labels(row.tags),
              ...(io ? { ...io, volatile: true } : {}),
              ...(latestRelease?.id === revision
                ? { constraints: [releaseStatus, ...(io?.constraints ?? [])] }
                : {})
            }
          ]
        }
      : {}),
    keywords: [
      ...row.tags,
      releaseStatus,
      localizedAssetField(row, 'name', 'en'),
      localizedAssetField(row, 'description', 'en')
    ],
    status,
    ...(detail ? { detail } : {}),
    ...(revision ? { revision } : {}),
    url:
      '/market/workflows?' +
      new URLSearchParams(
        installation
          ? { detail: 'installed:' + installation.id }
          : installable
            ? { detail: row.id }
            : { q: name }
      )
  };
}

export async function workflowItems(
  source: CatalogWorkflows | null,
  actor: SessionCatalogActor,
  unavailable: (name: string) => void,
  exact?: CatalogRead,
  interfaces?: WorkflowInterfaces
): Promise<CatalogRow[]> {
  if (
    !source ||
    actor.tenantId !== source.owner.tenantId ||
    actor.userId !== source.owner.subjectId
  )
    throw new Error('workflow_catalog_unavailable');
  if (exact) {
    let row: WorkflowRecord;
    try {
      row = await source.service.getWorkflow(actor.tenantId, exact.id);
    } catch (error) {
      if (error instanceof AgentPlatformError && error.code === 'workflow_not_found') return [];
      throw error;
    }
    if (
      row.id !== exact.id ||
      row.tenantId !== actor.tenantId ||
      (!source.canManage && row.createdBy !== actor.userId)
    )
      return [];
    const [installed, granted] = await Promise.all([
      installationsFor(source, row.id),
      source.granted?.([row.id])
    ]);
    return [
      await workflowItem(
        source,
        row,
        installed.get(row.id),
        !granted || granted.has(row.id),
        exact,
        interfaces
      )
    ];
  }
  const installed = await installationsFor(source);
  const granted =
    installed.size && source.granted ? await source.granted([...installed.keys()]) : undefined;
  const results: CatalogRow[] = [];
  let beforeId: string | undefined;
  do {
    const page = await source.service.listWorkflows(actor.tenantId, {
      order: 'id',
      limit: 32,
      ...(beforeId ? { beforeId } : {}),
      ...(!source.canManage ? { createdBy: actor.userId } : {})
    });
    const rows = await Promise.allSettled(
      page.map((row) =>
        workflowItem(
          source,
          row,
          installed.get(row.id),
          !granted || granted.has(row.id),
          undefined,
          interfaces
        )
      )
    );
    for (const result of rows) {
      if (result.status === 'fulfilled') results.push(result.value);
      else unavailable('workflows');
    }
    beforeId = page.length === 32 ? page.at(-1)?.id : undefined;
  } while (beforeId);
  return results;
}
