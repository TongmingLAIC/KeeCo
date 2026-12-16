import { z } from 'zod';
import {
  protocolIds,
  supportsEmbeddingTranslation,
  supportsVideoTranslation,
  supportsProtocolTranslation,
  translateProtocolRequest,
  ProviderHttpError
} from '@keeco/model-adapters';
import type { NativeModelRequest } from '@keeco/agent-protocol';
import type { ModelCatalogStore } from './catalog/port.js';
import { CatalogError } from './catalog/types.js';
import {
  compatibleNativeProtocol,
  protocolAllowsProvider,
  type AuthorizedModelBinding
} from './resolver-core.js';
import type { AuthorizedNativeBinding } from './native-binding.js';

const protocol = z.string().refine((value) => protocolIds().includes(value));
export const protocolRouteGraphSchema = z
  .object({
    modelId: z.string().min(1),
    protocols: z.array(protocol).min(1).max(32),
    edges: z
      .array(
        z.object({
          ingressProtocol: protocol,
          upstreamProtocol: protocol,
          strategy: z.enum(['native', 'pass', 'reject'])
        })
      )
      .max(1024),
    routing: z
      .object({
        version: z.literal(1),
        strategy: z.enum(['priority', 'weighted']).default('priority'),
        maxAttempts: z.number().int().min(1).max(8).default(1),
        // Only explicit rejection responses are retryable. Network/timeout ambiguity is terminal.
        retryStatuses: z
          .array(z.union([z.literal(429), z.literal(503)]))
          .max(2)
          .default([429, 503]),
        requiredTags: z.array(z.string().min(1).max(128)).max(32).default([]),
        cooldownMs: z.number().int().min(0).max(300_000).default(30_000)
      })
      .optional()
  })
  .refine(({ protocols, edges }) => {
    const declared = new Set(protocols),
      pairs = new Set<string>();
    return (
      declared.size === protocols.length &&
      edges.length === declared.size ** 2 &&
      edges.every((edge) => {
        const pair = `${edge.ingressProtocol}/${edge.upstreamProtocol}`;
        if (
          !declared.has(edge.ingressProtocol) ||
          !declared.has(edge.upstreamProtocol) ||
          pairs.has(pair)
        )
          return false;
        pairs.add(pair);
        return (
          edge.strategy === 'reject' ||
          (edge.strategy === 'native'
            ? compatibleNativeProtocol(edge.ingressProtocol, edge.upstreamProtocol)
            : supportsProtocolTranslation(edge.ingressProtocol, edge.upstreamProtocol))
        );
      })
    );
  });

export type ProtocolRouteGraph = z.infer<typeof protocolRouteGraphSchema>;
export interface ProtocolRouteGraphReader {
  get(tenantId: string, modelId: string): Promise<{ graph: unknown } | null>;
}
export interface NativeAttemptContext {
  readonly logicalRequestId: string;
  readonly attemptId: string;
  readonly attempt: number;
  readonly ingressProtocol: string;
  readonly routingStrategy: 'priority' | 'weighted';
}

export async function readProtocolRouteGraph(
  reader: ProtocolRouteGraphReader | undefined,
  binding: AuthorizedNativeBinding
): Promise<ProtocolRouteGraph | null> {
  if (!reader || !binding.model.id) return null;
  const row = await reader.get(binding.model.tenantId, binding.model.id);
  if (!row?.graph) return null;
  // Historical graphs were display-only and allowed edges with no runtime codec.
  // Do not activate or reject those records until an administrator saves a policy.
  if (typeof row.graph === 'object' && !Array.isArray(row.graph) && !('routing' in row.graph))
    return null;
  const parsed = protocolRouteGraphSchema.safeParse(row.graph);
  if (!parsed.success || parsed.data.modelId !== binding.model.id)
    throw new CatalogError('model_route_unavailable', 503, 'Model routing policy is invalid');
  // Previously the graph was display-only. Saving a version 1 policy activates routing.
  if (!parsed.data.routing) return null;
  return parsed.data;
}

export function graphAllows(
  graph: ProtocolRouteGraph | null,
  ingress: string,
  upstream: string
): boolean {
  if (!graph)
    return (
      compatibleNativeProtocol(ingress, upstream) ||
      supportsEmbeddingTranslation(ingress, upstream) ||
      supportsVideoTranslation(ingress, upstream)
    );
  return graph.edges.some(
    (edge) =>
      edge.ingressProtocol === ingress &&
      edge.upstreamProtocol === upstream &&
      edge.strategy !== 'reject'
  );
}

/** Request-local candidates stay within the authorized catalog identity and resource owner. */
export async function nativeRouteCandidates(
  store: ModelCatalogStore,
  binding: AuthorizedNativeBinding,
  request: NativeModelRequest,
  graph: ProtocolRouteGraph | null
): Promise<AuthorizedNativeBinding[]> {
  if ('kind' in binding) return [binding];
  const candidates: AuthorizedModelBinding[] = [];
  const inspected = new Map<string, ProviderHttpError | null>();
  let unsupported: ProviderHttpError | undefined;
  for (const route of await store.listRoutes(binding.model.tenantId, binding.model.id)) {
    if (
      route.status !== 'enabled' ||
      !graphAllows(graph, request.protocol, route.protocol) ||
      graph?.routing?.requiredTags.some((tag) => !route.complianceTags.includes(tag))
    )
      continue;
    const provider = await store.getProvider(binding.model.tenantId, route.providerId);
    if (
      !provider ||
      provider.status !== 'active' ||
      !provider.credentialRef ||
      !protocolAllowsProvider(route.protocol, provider) ||
      provider.tenantId !== binding.model.tenantId ||
      provider.ownerUserId !== binding.model.ownerUserId
    )
      continue;
    try {
      if (!inspected.has(route.protocol)) {
        translateProtocolRequest(request, route.protocol, route.upstreamModelId);
        inspected.set(route.protocol, null);
      }
      const rejected = inspected.get(route.protocol);
      if (rejected) throw rejected;
    } catch (error) {
      if (error instanceof ProviderHttpError && error.code === 'provider_native_required') {
        unsupported = error;
        inspected.set(route.protocol, error);
        continue;
      }
      throw error;
    }
    candidates.push({ ...binding, route, provider });
  }
  if (!candidates.length) {
    if (unsupported) throw unsupported;
    if (!graph)
      throw new CatalogError(
        'model_protocol_mismatch',
        400,
        'No native route supports the requested protocol'
      );
    throw new CatalogError(
      'model_route_unavailable',
      503,
      'No authorized route supports this request'
    );
  }
  return candidates;
}

/** Per-host health is only a scheduling hint. No credential, user content or global application state. */
export class NativeRouteScheduler {
  private readonly cooldown = new Map<string, number>();
  private key(binding: AuthorizedNativeBinding): string {
    return `${binding.model.tenantId}/${binding.route.id ?? binding.provider.id}`;
  }
  readyAt(binding: AuthorizedNativeBinding): number {
    return this.cooldown.get(this.key(binding)) ?? 0;
  }
  order(
    candidates: AuthorizedNativeBinding[],
    graph: ProtocolRouteGraph | null,
    options?: { includeCooling: boolean }
  ): AuthorizedNativeBinding[] {
    const now = Date.now();
    for (const [key, until] of this.cooldown) if (until <= now) this.cooldown.delete(key);
    const healthy = candidates.filter(
      (binding) =>
        (options?.includeCooling || !this.cooldown.has(this.key(binding))) &&
        (graph?.routing?.strategy !== 'weighted' || 'kind' in binding || binding.route.weight > 0)
    );
    if (!healthy.length)
      throw new CatalogError('model_route_unavailable', 503, 'No eligible model route is ready');
    const scored = healthy.map((binding) => ({
      binding,
      score:
        graph?.routing?.strategy === 'weighted' && !('kind' in binding)
          ? -Math.log(Math.max(Number.EPSILON, Math.random())) / Math.max(1, binding.route.weight)
          : 0
    }));
    return scored
      .sort(
        (a, b) =>
          ('priority' in b.binding.route ? b.binding.route.priority : 0) -
            ('priority' in a.binding.route ? a.binding.route.priority : 0) || a.score - b.score
      )
      .map((row) => row.binding);
  }
  reject(binding: AuthorizedNativeBinding, cooldownMs: number): void {
    if (cooldownMs === 0) return;
    if (this.cooldown.size >= 10_000) this.cooldown.delete(this.cooldown.keys().next().value!);
    this.cooldown.set(this.key(binding), Date.now() + cooldownMs);
  }
}
