import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { FeishuPermissionReport, HostNetworkResolver } from '@keeco/contracts';
import {
  ConnectionInvokeError,
  EgressError,
  createPublicHttpsTransport,
  type AuthorizedFetch,
  type ConnectorDefinition
} from '@keeco/connections';
import { compileCatalog } from '../catalog/compile.js';
import { catalogDigest, catalogRevisions } from '../catalog/operations.generated.js';
import { buildCatalog, bundledCatalog, type CatalogSnapshot } from './catalog.js';

const baseUrl = 'https://raw.githubusercontent.com/larksuite/cli/main/internal/registry/catalog/';
const shardLimit = 4 * 1024 * 1024;
const manifest = z.strictObject({
  schema_version: z.literal(1),
  services: z
    .array(
      z.strictObject({
        name: z
          .string()
          .max(80)
          .regex(/^[a-z][a-z0-9_-]*$/),
        file: z.string().max(100),
        revision: z.int().nonnegative(),
        size: z.int().positive().max(shardLimit),
        sha256: z.string().regex(/^[a-f0-9]{64}$/)
      })
    )
    .min(1)
    .max(128)
});
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const parse = (bytes: Uint8Array): unknown =>
  JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes));

export function publicCatalogSource(resolve?: HostNetworkResolver) {
  return {
    baseUrl,
    transport: createPublicHttpsTransport({
      maxResponseBytes: shardLimit,
      timeoutMs: 8000,
      ...(resolve ? { systemProxy: { origins: [new URL(baseUrl).origin], resolve } } : {})
    })
  };
}

async function read(fetch: AuthorizedFetch, file: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const response = await fetch(baseUrl + file, { method: 'GET', redirect: 'manual', signal });
  if (response.status !== 200 || response.redirected) {
    await response.body?.cancel();
    throw Error('Feishu catalog unavailable');
  }
  const data = new Uint8Array(await response.arrayBuffer());
  signal.throwIfAborted();
  if (data.length > (file === 'manifest.json' ? 128 * 1024 : shardLimit))
    throw Error('Catalog too large');
  return data;
}

type Status = NonNullable<FeishuPermissionReport['mcpCatalogStatus']>;
type State = {
  digest: string;
  catalog: CatalogSnapshot;
  revisions: Record<string, number>;
  shards: Map<string, unknown>;
};

// Only public metadata is shared across accounts. Never cache a filtered list, grant, or client.
export function createCatalogSync() {
  let state: State = {
    digest: catalogDigest,
    catalog: bundledCatalog,
    revisions: catalogRevisions,
    shards: new Map()
  };
  let status: Status = { source: 'builtin' };
  let nextCheck = 0;
  let inflight: Promise<void> | undefined;

  async function update(fetch: AuthorizedFetch, signal: AbortSignal): Promise<State> {
    const raw = await read(fetch, 'manifest.json', signal);
    const digest = hash(raw);
    if (digest === state.digest) return state;
    const { services } = manifest.parse(parse(raw));
    const names = new Set<string>();
    let size = 0;
    const revisions = { ...state.revisions };
    for (const s of services) {
      size += s.size;
      if (
        names.has(s.name) ||
        s.file !== 'services/' + s.name + '.json' ||
        size > 24 * 1024 * 1024 ||
        s.revision < (revisions[s.name] ?? 0)
      )
        throw Error('Invalid Feishu catalog revision');
      names.add(s.name);
      revisions[s.name] = s.revision;
    }
    const shards = new Map<string, unknown>();
    for (let i = 0; i < services.length; i += 4) {
      const batch = services.slice(i, i + 4);
      const results = await Promise.allSettled(
        batch.map(async (s) => {
          const cached = state.shards.get(s.sha256);
          if (cached) return cached;
          const bytes = await read(fetch, s.file, signal);
          if (bytes.length !== s.size || hash(bytes) !== s.sha256)
            throw Error('Feishu catalog checksum mismatch');
          return parse(bytes);
        })
      );
      for (const [j, res] of results.entries()) {
        if (res.status === 'rejected') throw res.reason;
        const s = batch[j]!;
        const value = res.value;
        if (!value || typeof value !== 'object' || !('name' in value) || value.name !== s.name)
          throw Error('Feishu catalog service mismatch');
        shards.set(s.sha256, value);
      }
    }
    signal.throwIfAborted();
    const compiled = compileCatalog([...shards.values()]);
    const catalog = buildCatalog(compiled.operations, compiled.services, bundledCatalog);
    return { catalog, digest, revisions, shards };
  }
  async function refresh(fetch: AuthorizedFetch, signal: AbortSignal) {
    try {
      const lifetime = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
      const next = await update(fetch, lifetime);
      lifetime.throwIfAborted();
      state = next;
      status = { source: 'online', checkedAt: new Date().toISOString() };
      nextCheck = Date.now() + 60 * 60_000;
    } catch (error) {
      signal.throwIfAborted();
      if (
        error instanceof ConnectionInvokeError ||
        (error instanceof EgressError && error.code !== 'egress_request_failed')
      )
        throw error;
      if (status.checkedAt) status = { source: 'cached', checkedAt: status.checkedAt };
      nextCheck = Date.now() + 5 * 60_000;
    }
  }
  return async (fetch?: AuthorizedFetch, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    if (fetch && signal && Date.now() >= nextCheck) {
      inflight ??= refresh(fetch, signal).finally(() => {
        inflight = undefined;
      });
      await inflight;
      signal.throwIfAborted();
    }
    return { catalog: state.catalog, status };
  };
}

export function catalogSyncOf(connector: ConnectorDefinition | null) {
  if (
    connector?.id !== 'feishu-mcp' ||
    !connector.publicCatalog ||
    !('feishuCatalog' in connector) ||
    typeof connector.feishuCatalog !== 'function'
  )
    return undefined;
  return connector.feishuCatalog as ReturnType<typeof createCatalogSync>;
}
