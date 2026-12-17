import type { Pool } from 'pg';
import type { BoundTool, ExecutionPrincipal } from '@keeco/agent-runtime';
import {
  allowedEnterpriseResources,
  enterpriseResourceKey,
  matchedEnterpriseResourceGrants,
  ownedResourceInstallations,
  readResourceIdentity,
  visibleAgentCardReleaseIds,
  type EnterpriseResourceRef
} from '@keeco/identity';
import { builtinCapabilityOwner, builtinModule } from '@keeco/plugins/catalog';
import type { CapabilityPermissionStorage } from './capability-permissions-core.js';
import type { SystemCapabilitySource } from './system-capability-catalog.js';
import { SESSION_CONVERSATION_TOOLS, SESSION_RESOURCE_TOOLS } from './session-internal-tools.js';

/** An installed tool cannot fall back to a built-in grant, even if its name matches. */
export function toolResource(
  capability: string,
  pin?: BoundTool
): EnterpriseResourceRef | undefined {
  if (pin?.workflow) return { kind: 'Workflow', id: pin.workflow.workflowId };
  if (pin?.plugin) {
    const { installationId, provider } = pin.plugin;
    if (provider?.protocol === 'mcp') {
      if (provider.sourceId !== installationId || !provider.sourceRevisionId) return;
      return { kind: 'Mcp', id: installationId + '/' + provider.sourceRevisionId };
    }
    return { kind: 'Plugin', id: installationId };
  }
  if (pin?.connector) {
    const id = pin.connector.storeBinding?.installationId;
    return id ? { kind: 'Plugin', id } : undefined;
  }
  const installationId =
    pin?.component?.installationId ??
    pin?.application?.installationId ??
    (pin?.sessionPlugin && 'installationId' in pin.sessionPlugin
      ? pin.sessionPlugin.installationId
      : undefined);
  if (installationId) return { kind: 'Plugin', id: installationId };
  if (pin?.cordis) {
    if (
      pin.cordis.sourceNamespace !== 'bundled' ||
      !pin.cordis.selectionOperations.some(
        (op) => op === capability || op.startsWith(capability + '#')
      )
    )
      return;
  } else if (pin?.sessionPlugin || pin?.applicationAgent) return;
  if (SESSION_CONVERSATION_TOOLS.has(capability) || SESSION_RESOURCE_TOOLS.has(capability)) return;
  const id = builtinCapabilityOwner(capability);
  return id ? { kind: 'Plugin', id } : undefined;
}

export function enterpriseToolAccess(
  pool: Pool,
  catalog?: SystemCapabilitySource
): CapabilityPermissionStorage['resourceAccess'] {
  return async (ids, tenants, accountId, run) => {
    if (!ids.length || !tenants.length) return [];
    const definitions = new Map(
      catalog?.(ids.length === 1 ? ids[0] : undefined).map((definition) => [
        definition.id,
        definition
      ])
    );
    const targets = new Map<string, EnterpriseResourceRef>();
    const byResource = new Map<string, EnterpriseResourceRef>();
    for (const id of ids) {
      const definition = definitions.get(id);
      const capability = definition?.capability ?? id;
      const pin = run?.binding?.tools.find(
        (tool) =>
          tool.capability === capability &&
          (!definition?.operation || tool.operations.includes(definition.operation))
      );
      if (
        (definition?.provider?.kind === 'plugin' || definition?.instances) &&
        !pin?.plugin &&
        !pin?.workflow &&
        !pin?.component &&
        !pin?.application &&
        !pin?.connector &&
        !pin?.sessionPlugin
      )
        continue;
      const target = toolResource(capability, pin);
      if (target) {
        targets.set(id, target);
        byResource.set(enterpriseResourceKey(target), target);
      }
    }
    if (!targets.size) return [];
    const rows = [];
    for (const tenantId of tenants) {
      const refs = [...byResource.values()];
      const granted = await matchedEnterpriseResourceGrants(pool, accountId, tenantId, refs);
      const owned = await ownedResourceInstallations(
        pool,
        accountId,
        tenantId,
        refs.filter(
          (ref) =>
            !granted.has(enterpriseResourceKey(ref)) &&
            !(ref.kind === 'Plugin' && builtinModule(ref.id))
        )
      );
      for (const [capability, target] of targets) {
        const grantId = granted.get(enterpriseResourceKey(target));
        if (grantId) rows.push({ capability, tenantId, grantId });
        else if (owned.has(enterpriseResourceKey(target))) rows.push({ capability, tenantId });
      }
    }
    return rows;
  };
}

export async function canUseBoundResources(
  pool: Pool,
  principal: ExecutionPrincipal,
  resources: readonly (EnterpriseResourceRef & {
    releaseId?: string;
    revisionId?: string;
    installationId?: string;
  })[]
) {
  if (!resources.length || principal.subject.kind !== 'user') return true;
  const identity = await readResourceIdentity(pool, {
    user: { id: principal.subject.id, tenantId: principal.tenantId },
    ...(principal.accountAuthentication ? { account: principal.accountAuthentication } : {})
  });
  const member = identity?.members.find(
    (m) => m.tenant_id === principal.tenantId && m.id === principal.subject.id
  );
  if (!identity?.accountId || !member) return false;
  if (member.kind === 'personal') return true;
  if (member.kind === 'organization') {
    const agents = resources.filter((r) => r.kind === 'Agent');
    if (agents.length) {
      const cards = await visibleAgentCardReleaseIds(
        pool,
        { tenantId: member.tenant_id, userId: member.id },
        agents.map((r) => ({ id: r.releaseId ?? '', agentId: r.id }))
      );
      if (!agents.every((r) => r.releaseId && cards.has(r.releaseId))) return false;
    }
  }
  const allowed = await allowedEnterpriseResources(
    pool,
    identity.accountId,
    member.tenant_id,
    resources
  );
  const outstanding = resources.filter((resource) => !allowed.has(enterpriseResourceKey(resource)));
  if (!outstanding.length) return true;
  const owned = await ownedResourceInstallations(
    pool,
    identity.accountId,
    member.tenant_id,
    outstanding
  );
  for (const ref of outstanding) {
    if (owned.has(enterpriseResourceKey(ref))) continue;
    if (ref.kind !== 'Skill' || !ref.revisionId) return false;
    // Exact private installations still pass the skill authority's source and byte checks.
    const result = await pool.query(
      `SELECT FROM standard_skill_owners s
       JOIN enterprise_installation_resources i ON i.tenant_id=s.tenant_id AND i.kind='Plugin' AND i.id=s.installation_id
       JOIN identity_account_memberships m ON m.tenant_id=i.tenant_id AND m.user_id=i.owner_user_id
         AND m.status='linked' AND m.account_id=$2 AND i.created_at>=m.linked_at
       WHERE s.tenant_id=$1 AND s.state='active' AND s.skill_id=$3 AND s.revision_id=$4 AND $5::text IS NULL
       UNION ALL SELECT FROM plugin_resource_installations
       WHERE id=$5 AND owner_kind='account' AND owner_id=$2`,
      [member.tenant_id, identity.accountId, ref.id, ref.revisionId, ref.installationId ?? null]
    );
    if (!result.rowCount) return false;
  }
  return true;
}
