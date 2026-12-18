import type { Pool } from 'pg';
import type { InstalledSkillCatalog } from '@keeco/contracts';
import {
  allowedEnterpriseResources,
  enterpriseResourceKey,
  ownedResourceInstallations,
  readResourceIdentity,
  type EnterpriseResourceRef
} from '@keeco/identity';
import { builtinCapabilityOwner } from '@keeco/plugins/catalog';
import type { CordisPluginDocument } from '../cordis-plugin-catalog.js';
import type { SessionCatalogActor } from '../session-catalog.js';

type Ref = EnterpriseResourceRef;
const key = enterpriseResourceKey;
const plugin = (id: string): Ref => ({ kind: 'Plugin', id });
const skill = (id: string): Ref => ({ kind: 'Skill', id });

async function access(
  pool: Pool,
  actor: SessionCatalogActor,
  candidates: Ref[],
  installations: Ref[]
) {
  const identity = await readResourceIdentity(pool, {
    user: { id: actor.userId, tenantId: actor.tenantId },
    ...(actor.authentication ? { account: actor.authentication } : {})
  });
  const member = identity?.members.find(
    (m) => m.tenant_id === actor.tenantId && m.id === actor.userId
  );
  if (!identity?.accountId || !member) return null;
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
): Promise<InstalledSkillCatalog> {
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
    return first ? [{ ...entry, skillId: first.skillId, versions }] : [];
  });
  return { ...catalog, data };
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
    if (!operations.length)
      return {
        ...document,
        sessionExecution: undefined,
        context: { ...document.context, admission: 'session_unavailable' as const }
      };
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
