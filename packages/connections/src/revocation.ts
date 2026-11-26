import { runWithAuthorizedFetch } from './egress.js';
import { newEntityId } from '@keeco/ids';
import { credentialKey, type CredentialStore } from '@keeco/credentials';
import type { OperationManifest } from '@keeco/contracts';
import type { ConnectionCoreStore, ConnectionIndexRecord } from './connection-core-store.js';
import type { ConnectorRegistry } from './registry.js';
import type { EgressService } from './egress.js';

export const REVOKE_OPERATION: OperationManifest = {
  id: 'revoke',
  title: '断开撤销',
  version: '1.0.0',
  effect: 'idempotent',
  requiredScopes: [],
  dataClasses: [],
  resourceType: 'connections.disconnect',
  inputSchema: {},
  timeoutMs: 15_000
};
const LEASE_MS = 60_000;
const RETRY_MS = 30_000;

/** The persisted revoke_pending row is the work queue. No credentials live here. */
export class ConnectionRevocationService {
  private readonly closing = new AbortController();
  private readonly jobs = new Set<Promise<unknown>>();

  constructor(
    private readonly options: {
      store: ConnectionCoreStore;
      credentials: CredentialStore;
      registry: ConnectorRegistry;
      egress: EgressService;
    }
  ) {}

  async close(): Promise<void> {
    this.closing.abort();
    await Promise.allSettled([...this.jobs]);
  }

  async recoverPending(): Promise<void> {
    if (this.closing.signal.aborted) return;
    for (const row of await this.options.store.pendingRevocations(new Date().toISOString())) {
      if (this.closing.signal.aborted) return;
      await this.process(row.connectionId);
    }
  }

  process(connectionId: string): Promise<ConnectionIndexRecord | null> {
    const job = this.run(connectionId);
    this.jobs.add(job);
    void job.finally(() => this.jobs.delete(job)).catch(() => {});
    return job;
  }

  private async run(connectionId: string): Promise<ConnectionIndexRecord | null> {
    const { store, credentials, registry, egress } = this.options;
    if (this.closing.signal.aborted) return store.connectionOf(connectionId);
    const owner = newEntityId();
    const now = new Date();
    const lease = await store.claimRevocation(
      connectionId,
      owner,
      now.toISOString(),
      new Date(now.getTime() + LEASE_MS).toISOString()
    );
    if (!lease) return store.connectionOf(connectionId);
    const { connection } = lease;
    const key = credentialKey('connection', connectionId);
    const signal = AbortSignal.any([
      this.closing.signal,
      AbortSignal.timeout(REVOKE_OPERATION.timeoutMs)
    ]);
    try {
      signal.throwIfAborted();
      if (!lease.providerRevoked) {
        const provider = registry.providerOf(connection.providerId);
        if (!provider) throw new Error('provider_missing');
        if (provider.hooks.revoke) {
          const fetch = egress.bind({
            activity: 'revocation',
            refresh: false,
            tenantId: connection.tenantId,
            connectionId,
            provider,
            operation: REVOKE_OPERATION,
            call: { runId: 'connections-disconnect', callId: connectionId },
            obligations: [],
            signal,
            credential: {
              read: async () => {
                signal.throwIfAborted();
                if (registry.providerOf(connection.providerId) !== provider)
                  throw new Error('provider_binding_changed');
                const current = await store.connectionOf(connectionId);
                if (
                  current?.status !== 'revoke_pending' ||
                  current.credentialRevision !== connection.credentialRevision
                )
                  throw new Error('revocation_binding_changed');
                const payload = await credentials.readRecord(connection.tenantId, key);
                if (payload === undefined) throw new Error('revocation_credential_missing');
                return payload;
              }
            }
          });
          await runWithAuthorizedFetch(fetch, () =>
            abortable(provider.hooks.revoke!(fetch), signal)
          );
        }
        signal.throwIfAborted();
        if (!(await store.acknowledgeRevocation(connectionId, owner, new Date().toISOString())))
          return store.connectionOf(connectionId);
      }
      signal.throwIfAborted();
      // After the durable provider receipt, a crash/cleanup failure retries only
      // local cleanup; the already-revoked token need not authenticate again.
      const deleted = await credentials.deleteRecordIf(connection.tenantId, key, () =>
        store.acknowledgeRevocation(connectionId, owner, new Date().toISOString())
      );
      if (!deleted) return store.connectionOf(connectionId);
      await store.finishRevocation(connectionId, owner, new Date().toISOString());
    } catch {
      // The intent and credential remain in their existing encrypted authority.
      // No raw provider errors or secrets are persisted as retry diagnostics.
    } finally {
      await store.releaseRevocation(
        connectionId,
        owner,
        new Date(Date.now() + RETRY_MS).toISOString()
      );
    }
    return store.connectionOf(connectionId);
  }
}

async function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  // A hook may synchronously trigger shutdown before returning its promise.
  // Attach a rejection handler even in that case so its work cannot go unobserved.
  if (signal.aborted) {
    void work.catch(() => {});
    throw signal.reason;
  }
  let onAbort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}
