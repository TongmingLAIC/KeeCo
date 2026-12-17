import {
  localizedAssetField,
  PEER_SESSION_COMPOSER_MAX_MODELS,
  PEER_SESSION_DIRECTORY_MAX_BYTES,
  peerSessionComposerSchema,
  type PeerSessionComposer
} from '@keeco/contracts';
import type { CatalogActor, ModelCatalogService, ModelView } from '@keeco/model-gateway';
import type { SessionApplicationGuard } from './session-application-policy.js';

type Actor = { tenantId: string; userId: string };

export interface PeerSessionCatalog {
  service: Pick<ModelCatalogService, 'listModelsForUser' | 'defaultPreferenceView'>;
  connected?: {
    list(actor: Actor): Promise<ModelView[]>;
    defaultView(
      actor: CatalogActor
    ): Promise<{ available: boolean; effectiveModelId: string | null }>;
  };
}

export async function peerSessionComposer(
  directory: object,
  application: SessionApplicationGuard,
  principal: Actor & Pick<CatalogActor, 'accountAuthentication'>,
  catalog: PeerSessionCatalog | undefined,
  capabilities: { attachments: boolean; projectCreation: boolean }
): Promise<{ composer?: PeerSessionComposer }> {
  const { tenantId, userId, accountAuthentication } = principal;
  const actor: CatalogActor = {
    tenantId,
    userId,
    admin: false,
    ...(accountAuthentication ? { accountAuthentication } : {})
  };
  const fallback = capabilities.projectCreation
    ? { composer: { models: [], projectCreation: true } }
    : {};
  try {
    const result = await application.withPermissions(
      { tenantId, userId },
      ['sessions.send'],
      async () => {
        const composer: PeerSessionComposer = { ...capabilities, models: [] };
        let bytes = Buffer.byteLength(JSON.stringify({ ...directory, composer }));
        if (bytes > PEER_SESSION_DIRECTORY_MAX_BYTES) return {};
        if (!catalog) return { composer };
        const { service, connected } = catalog;
        const [local, remote, preference] = await Promise.all([
          service.listModelsForUser(actor, 'execution', 'language'),
          connected?.list({ tenantId, userId }) ?? [],
          (connected ? connected.defaultView(actor) : service.defaultPreferenceView(actor)).catch(
            () => null
          )
        ]);
        const preferred = preference?.available ? preference.effectiveModelId : null;
        const rows = [
          ...local.map((row) => ({ row, id: row.id })),
          ...remote.map((row) => ({ row, id: row.modelId }))
        ];
        if (preferred) rows.sort((a, b) => Number(b.id === preferred) - Number(a.id === preferred));
        const seen = new Set<string>();
        for (const { row, id } of rows) {
          if (row.status !== 'enabled' || seen.has(id)) continue;
          const parsed = peerSessionComposerSchema.shape.models.element.safeParse({
            modelId: row.modelId,
            ...(id === row.id ? { modelCatalogId: row.id } : {}),
            displayName: localizedAssetField(row, 'name').slice(0, 200),
            ...(row.providerName ? { providerName: row.providerName.slice(0, 200) } : {}),
            providerId: row.providerId,
            modelTypes: row.modelTypes.slice(0, 32),
            modelFeatures: row.modelFeatures.slice(0, 32),
            contextLength: row.contextLength
          });
          if (!parsed.success) continue;
          bytes += Buffer.byteLength(JSON.stringify(parsed.data)) + (seen.size ? 1 : 0);
          if (id === preferred) bytes += Buffer.byteLength(JSON.stringify({ defaultModelId: id }));
          if (bytes > PEER_SESSION_DIRECTORY_MAX_BYTES) break;
          if (id === preferred) composer.defaultModelId = id;
          composer.models.push(parsed.data);
          seen.add(id);
          if (seen.size === PEER_SESSION_COMPOSER_MAX_MODELS) break;
        }
        return { composer };
      }
    );
    await application.withPermissions(
      { tenantId, userId },
      ['sessions.read', 'sessions.send'],
      async () => undefined
    );
    return result;
  } catch {
    // A missing send grant or unavailable catalog must not block authorized history reads.
    return fallback;
  }
}
