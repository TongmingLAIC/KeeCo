import { readResourceIdentity, type ServiceAccountAuthority } from '@keeco/identity';
import type {
  GatewayApiKeyView,
  ModelAccessPolicy,
  ModelCatalogStore,
  ModelPrincipal
} from '@keeco/model-gateway';
import { SqlGatewayKeyTransactor, SqlGatewayKeyAuditWriter } from '@keeco/model-gateway';
import { postgresEngine } from '@keeco/storage';
import type { Pool } from 'pg';
import { z } from 'zod';
import { assertGatewayKeyAddress, assertGatewayKeyScope } from './gateway-key-policy.js';

export async function auditKeyCopy(
  pool: Pool,
  actor: { tenantId: string; userId: string },
  id: string,
  serviceAccountId?: string
) {
  const tx = new SqlGatewayKeyTransactor(postgresEngine(pool, { detached: true }));
  await tx.within((t) =>
    new SqlGatewayKeyAuditWriter().record(
      {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        action: serviceAccountId ? 'gateway.tenant_api_key.copy' : 'gateway.personal_api_key.copy',
        resourceType: 'gateway_api_key',
        resourceId: id,
        payload: serviceAccountId ? { service_account_id: serviceAccountId } : {},
        at: new Date().toISOString()
      },
      t
    )
  );
}

export const keyModelIds = z
  .array(z.uuid())
  .min(1)
  .max(128)
  .refine((ids) => new Set(ids).size === ids.length);
export const keyExpiration = z.iso
  .datetime()
  .refine((value) => Date.parse(value) > Date.now())
  .nullable();
export interface KeyModel {
  id: string;
  modelId: string;
  name: string;
  provider: string;
}
export type KeyCatalog = (
  actor: ModelPrincipal,
  enterpriseOnly?: boolean,
  selected?: readonly string[]
) => Promise<KeyModel[]>;

export function validKeyModelScope(ids: readonly string[], available: readonly KeyModel[]) {
  const byId = new Map(available.map((m) => [m.id, m.modelId]));
  const names = ids.map((id) => byId.get(id));
  return !names.includes(undefined) && new Set(names).size === ids.length;
}

export function keyCatalog(
  store: ModelCatalogStore | null,
  policy: ModelAccessPolicy | null
): KeyCatalog {
  return async (actor, enterpriseOnly = false, selected) => {
    if (!store || !policy || selected?.length === 0) return [];
    const tenants = enterpriseOnly
      ? [actor.tenantId]
      : [...new Set(((await policy.subjects?.(actor)) ?? [actor]).map((s) => s.tenantId))];
    const items = await Promise.all(
      tenants.map(async (tenantId) => {
        const single = selected?.length === 1 ? selected[0] : undefined;
        const exact = single ? await store.getModel(tenantId, single) : null;
        if (single && !exact) return [];
        const source = exact ? await store.getProvider(tenantId, exact.providerId) : null;
        const [models, providers] = exact
          ? ([[exact], source ? [source] : []] as const)
          : await Promise.all([
              store.listModels(tenantId, { status: 'enabled' }),
              store.listProviders(tenantId, {})
            ]);
        const byId = new Map(
          providers
            .filter(
              (p) =>
                p.status === 'active' &&
                p.credentialRef &&
                (!enterpriseOnly || p.ownerUserId === null)
            )
            .map((p) => [p.id, p])
        );
        const allowed = await Promise.all(
          models.map(async (m) => {
            const provider = byId.get(m.providerId);
            if (
              (selected && !selected.includes(m.id)) ||
              !provider ||
              m.status !== 'enabled' ||
              (enterpriseOnly ? m.ownerUserId !== null : !(await policy.canUse(actor, m)))
            )
              return null;
            return {
              id: m.id,
              modelId: `${provider.providerKey}/${m.upstreamModelId}`,
              name: m.name?.trim() || m.upstreamModelId,
              provider: provider.name
            };
          })
        );
        return allowed.filter((m) => m !== null);
      })
    );
    return items.flat();
  };
}

export type KeyAccess = (
  key: GatewayApiKeyView,
  peer: string | null,
  protocol?: string,
  model?: string
) => Promise<KeyModel[]>;

export function keyAccess(
  pool: Pool,
  catalog: KeyCatalog,
  accounts: ServiceAccountAuthority | null
): KeyAccess {
  return async (key, peer, protocol, model) => {
    const tenantId = key.tenantId;
    const userId = key.serviceAccountId ?? key.userId;
    const ids = keyModelIds.safeParse(key.scopes.models);
    if (!userId || !ids.success || !key.recoverable) return [];
    let permitted = ids.data;
    if (key.serviceAccountId) {
      const service = await accounts?.read({ tenantId, subjectId: key.serviceAccountId });
      if (
        !service ||
        service.status !== 'active' ||
        service.owner.status !== 'active' ||
        service.workspaceScope.length
      )
        return [];
      permitted = permitted.filter((id) => service.modelScope.includes(id));
      if (service.ipAllowlist.length)
        assertGatewayKeyAddress({ ipAllowlist: service.ipAllowlist }, peer);
      if (protocol && model)
        assertGatewayKeyScope(
          {
            models: service.modelScope,
            ...(service.endpointScope.length ? { endpoints: service.endpointScope } : {})
          },
          protocol,
          model
        );
    } else {
      const identity = await readResourceIdentity(pool, { user: { id: userId, tenantId } });
      if (!identity || identity.accountId !== key.ownerAccountId) return [];
    }
    const rows = await catalog(
      {
        tenantId,
        userId,
        ...(key.serviceAccountId ? { serviceAccountId: key.serviceAccountId } : {})
      },
      false,
      model ? [model] : permitted
    );
    return rows.filter((m) => permitted.includes(m.id));
  };
}
