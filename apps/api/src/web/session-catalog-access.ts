import type { Pool } from 'pg';
import type { InstalledSkillCatalog, SessionCatalogItem } from '@keeco/contracts';
import {
  allowedEnterpriseResources,
  enterpriseResourceKey,
  ownedResourceInstallations,
  readResourceIdentity,
  type SqlRoleDirectoryStore
} from '@keeco/identity';
import { builtinCapabilityOwner } from '@keeco/plugins/catalog';
import type { SessionSkillCatalog } from '@keeco/plugins/composition/libraries/catalog/skill-providers';
import type { CordisPluginDocument } from '../cordis-plugin-catalog.js';
import {
  sessionGrantTargets,
  type SessionCatalogActor,
  type SessionGrantRef as Ref
} from '../session-catalog.js';
import { skillSearchItem } from '../session-skill-search.js';

const key = enterpriseResourceKey;
const plugin = (id: string): Ref => ({ kind: 'Plugin', id });
const skill = (id: string): Ref => ({ kind: 'Skill', id });

async function catalogMember(pool: Pool, actor: SessionCatalogActor) {
  const identity = await readResourceIdentity(pool, {
    user: { id: actor.userId, tenantId: actor.tenantId },
    ...(actor.authentication ? { account: actor.authentication } : {})
  });
  const member = identity?.members.find(
    (m) => m.tenant_id === actor.tenantId && m.id === actor.userId
  );
  if (!identity?.accountId || !member) return null;
  return { accountId: identity.accountId, member };
}

// A use credential cannot perform management operations. The live role only
// determines whether to advertise the separately authenticated review page.
export async function canReviewResourceRequests(
  pool: Pool | null,
  directory: Pick<SqlRoleDirectoryStore, 'effectivePermissions'> | null,
  actor: SessionCatalogActor
) {
  if (!pool || !directory || !actor.authentication?.accountId) return false;
  const current = await catalogMember(pool, actor);
  if (
    current?.accountId !== actor.authentication.accountId ||
    (current.member.kind !== 'organization' && current.member.kind !== 'team')
  )
    return false;
  return (await directory.effectivePermissions(actor.tenantId, actor.userId)).includes(
    'capability.policy.manage'
  );
}

async function access(
  pool: Pool,
  actor: SessionCatalogActor,
  candidates: Ref[],
  installations: Ref[]
) {
  const identity = await catalogMember(pool, actor);
  if (!identity) return null;
  const { member } = identity;
  if (member.kind === 'personal') return 'personal';
  if (member.kind !== 'organization' && member.kind !== 'team') return null;
  const [grants, owned] = await Promise.all([
    allowedEnterpriseResources(pool, identity.accountId, actor.tenantId, candidates),
    ownedResourceInstallations(pool, identity.accountId, actor.tenantId, installations)
  ]);
  return { grants, owned };
}

export async function sessionSkillAccess(
  pool: Pool,
  actor: SessionCatalogActor,
  catalog: InstalledSkillCatalog
): Promise<SessionSkillCatalog> {
  if (!catalog.data.length) return catalog;
  const skills = new Map<string, Ref>();
  const installations = new Map<string, Ref>();
  for (const { source, versions } of catalog.data) {
    if (source.kind === 'standard')
      installations.set(source.installationId, plugin(source.installationId));
    if (source.kind === 'published' && !source.enterprise) continue;
    for (const version of versions)
      for (const pin of version.selections) skills.set(pin.skillId, skill(pin.skillId));
  }
  const allowed = await access(pool, actor, [...skills.values()], [...installations.values()]);
  if (allowed === 'personal') return catalog;
  if (!allowed) return { ...catalog, data: [] };
  const unavailableItems: SessionCatalogItem[] = [];
  const data = catalog.data.flatMap((entry) => {
    const { source } = entry;
    if (
      (source.kind === 'published' && !source.enterprise) ||
      (source.kind === 'standard' && allowed.owned.has(key(plugin(source.installationId))))
    )
      return [entry];
    // A composed version must keep every pin or it would invoke a different skill.
    const versions = entry.versions.filter(
      (version) =>
        version.selections.length > 0 &&
        version.selections.every((pin) => allowed.grants.has(key(skill(pin.skillId))))
    );
    const first = versions[0]?.selections[0];
    if (first) return [{ ...entry, skillId: first.skillId, versions }];
    // This catalog already passed the actor's market visibility checks. Only
    // descriptive rows may survive here, never the denied revision selections.
    const item = skillSearchItem(entry, true);
    if (item.status === 'unauthorized')
      actor[sessionGrantTargets]?.set(
        item,
        entry.versions[0]!.selections.map((pin) => skill(pin.skillId)).filter(
          (ref) => !allowed.grants.has(key(ref))
        )
      );
    unavailableItems.push(item);
    return [];
  });
  return { ...catalog, data, unavailableItems };
}

function operationResource(document: CordisPluginDocument, operation: string): Ref | undefined {
  const selection = document.sessionExecution?.selection;
  if (!selection) return;
  const installed = document.sessionInstallation?.id ?? document.native?.installationId;
  const hash = operation.indexOf('#');
  if ('installationId' in selection) {
    const id = selection.installationId;
    if (!id || (installed && installed !== id)) return;
    if (document.catalogKind !== 'mcp') return plugin(id);
    if (hash < 1 || hash === operation.length - 1) return;
    return { kind: 'Mcp', id: id + '/' + operation.slice(0, hash) };
  }
  if (
    installed ||
    document.catalogKind === 'mcp' ||
    document.product.sourceNamespace !== 'bundled' ||
    selection.cordis.sourceNamespace !== document.product.sourceNamespace ||
    selection.cordis.packageKey !== document.product.packageKey
  )
    return;
  const capability = hash < 0 ? operation : operation.slice(0, hash);
  if (!document.sessionModule?.capabilities.includes(capability)) return;
  const owner = builtinCapabilityOwner(capability);
  if (owner) return plugin(owner);
}

export async function sessionPluginAccess(
  pool: Pool,
  actor: SessionCatalogActor,
  documents: CordisPluginDocument[]
): Promise<CordisPluginDocument[]> {
  const candidates = new Map<string, Ref>();
  const installations = new Map<string, Ref>();
  const rows = documents.map((document) => {
    const selection = document.sessionExecution?.selection;
    if (!selection) return;
    // Installed session facets can be selected without exposing tool operations.
    const operations = selection.operations.length ? selection.operations : [''];
    return operations.map((operation) => {
      const ref = operationResource(document, operation);
      if (!ref) return;
      if (document.sessionInstallation?.scopeKind !== 'user') candidates.set(key(ref), ref);
      if ('installationId' in selection) installations.set(key(ref), ref);
      return key(ref);
    });
  });
  if (!rows.some(Boolean)) return documents;
  const allowed = await access(pool, actor, [...candidates.values()], [...installations.values()]);
  if (allowed === 'personal') return documents;
  return documents.map((document, index) => {
    const execution = document.sessionExecution;
    const refs = rows[index];
    if (!execution || !refs) return document;
    const { selection } = execution;
    const permits = (id: string | undefined) =>
      !!id &&
      !!allowed &&
      ((document.sessionInstallation?.scopeKind !== 'user' && allowed.grants.has(id)) ||
        ('installationId' in selection && allowed.owned.has(id)));
    if (refs.every(permits)) return document;
    const operations = selection.operations.filter((_, i) => permits(refs[i]));
    if (!operations.length) {
      const resources = refs.flatMap((id) => (id ? (candidates.get(id) ?? []) : []));
      const needsGrant =
        allowed &&
        document.context.admission === 'session_available' &&
        document.context.health === 'available' &&
        document.context.installation === 'installed' &&
        document.context.configuration !== 'required' &&
        document.sessionInstallation?.scopeKind !== 'user' &&
        (!('installationId' in selection) || document.sessionInstallation || document.native) &&
        resources.length === refs.length;
      const blocked: CordisPluginDocument = {
        ...document,
        sessionExecution: undefined,
        context: {
          ...document.context,
          admission: 'session_unavailable' as const,
          ...(needsGrant && { admissionReason: 'enterprise_grant_required' as const })
        }
      };
      if (needsGrant) actor[sessionGrantTargets]?.set(blocked, resources);
      return blocked;
    }
    return {
      ...document,
      sessionExecution: { ...execution, selection: { ...selection, operations } },
      ...(document.sessionModule
        ? {
            sessionModule: {
              ...document.sessionModule,
              capabilities: document.sessionModule.capabilities.filter((id) =>
                operations.some((op) => op === id || op.startsWith(id + '#'))
              )
            }
          }
        : {})
    };
  });
}
