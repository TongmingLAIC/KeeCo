import { EgressError, runWithAuthorizedFetch } from './egress.js';
import { trustedProductApp } from './app-ownership.js';
import { setTimeout as delay } from 'node:timers/promises';
import { newEntityId } from '@keeco/ids';
import { credentialKey, type CredentialStore } from '@keeco/credentials';
import type { OperationManifest } from '@keeco/contracts';
import type { RefreshCommit } from './refresh-commit.js';
import type { ConnectionCoreStore } from './connection-core-store.js';
import type { ConnectorRegistry } from './registry.js';
import type { EgressService, EgressRefreshCoordinator, RefreshRequest } from './egress.js';

const REFRESH_OPERATION: OperationManifest = {
  id: 'refresh',
  title: '更新连接授权',
  version: '1.0.0',
  effect: 'external-unknown',
  requiredScopes: [],
  dataClasses: [],
  resourceType: 'connections.refresh',
  inputSchema: {},
  timeoutMs: 15_000
};

/** Shared durable lease protects rotating refresh grants across host processes. */
export class ConnectionRefreshService implements EgressRefreshCoordinator {
  private readonly closing = new AbortController();
  private readonly jobs = new Map<string, Promise<unknown | null>>();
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
    await Promise.allSettled([...this.jobs.values()]);
  }

  async refresh(input: RefreshRequest): Promise<unknown | null> {
    input.signal?.throwIfAborted();
    if (this.closing.signal.aborted || input.expectedRevision === undefined) return null;
    const key = JSON.stringify([input.tenantId, input.connectionId, input.expectedRevision]);
    let job = this.jobs.get(key);
    if (!job) {
      job = this.run(input, input.expectedRevision);
      this.jobs.set(key, job);
      void job.finally(() => this.jobs.delete(key)).catch(() => {});
    }
    // A cancelled caller must not abort another caller's shared refresh.
    return input.signal ? abortable(job, input.signal) : job;
  }

  private async run(input: RefreshRequest, revision: number): Promise<unknown | null> {
    const { store, credentials, registry, egress } = this.options;
    const { connectionId, tenantId } = input;
    const key = credentialKey('connection', connectionId);
    const owner = newEntityId();
    const signal = AbortSignal.any([
      this.closing.signal,
      AbortSignal.timeout(REFRESH_OPERATION.timeoutMs)
    ]);
    let claimed = false;
    try {
      for (;;) {
        signal.throwIfAborted();
        const current = await store.connectionOf(connectionId);
        if (
          !current ||
          current.tenantId !== tenantId ||
          current.status !== 'active' ||
          current.credentialRevision < revision
        )
          return null;
        if (current.credentialRevision > revision) {
          const payload = await credentials.readRecord(tenantId, key);
          const after = await store.connectionOf(connectionId);
          return after?.status === 'active' &&
            after.tenantId === tenantId &&
            after.credentialRevision === current.credentialRevision
            ? (payload ?? null)
            : null;
        }
        const provider = registry.providerOf(current.providerId);
        if (!provider?.hooks.refresh) return null;
        const lease = await store.claimRefresh(
          connectionId,
          tenantId,
          revision,
          owner,
          new Date(Date.now() + 60_000).toISOString()
        );
        if (!lease) {
          // Recheck the revision even if the winner finished between the claim and lease read.
          if (await store.refreshInProgress(connectionId, tenantId, revision)) {
            await delay(40, undefined, { signal });
            continue;
          }
          const after = await store.connectionOf(connectionId);
          if (after?.credentialRevision !== revision) continue;
          return null;
        }
        claimed = true;
        const validate = async () => {
          signal.throwIfAborted();
          const row = await store.connectionOf(connectionId);
          if (
            row?.status !== 'active' ||
            row.tenantId !== tenantId ||
            row.providerId !== current.providerId ||
            row.providerAppId !== current.providerAppId ||
            row.externalAccountId !== current.externalAccountId ||
            row.credentialRevision !== revision ||
            registry.providerOf(current.providerId) !== provider
          )
            throw new Error('refresh_authority_changed');
        };
        await validate();
        const credential = await credentials.readRecord(tenantId, key);
        if (credential === undefined) throw new Error('refresh_credential_missing');
        let appSnapshot: RefreshCommit['app'] = null;
        let app: { clientId: string; clientSecret: string | null } | null = null;
        if (current.providerAppId) {
          const record = await store.appOf(current.providerAppId);
          if (
            !record ||
            record.status !== 'active' ||
            record.providerId !== provider.id ||
            (record.appType === 'product' && !trustedProductApp(provider, record))
          )
            throw new Error('refresh_app_missing');
          const payload =
            record.clientType === 'confidential'
              ? await credentials.readRecord(
                  record.tenantId ?? tenantId,
                  credentialKey('provider-app', record.appId)
                )
              : null;
          const secret =
            payload && typeof payload === 'object'
              ? (payload as Record<string, unknown>)['clientSecret']
              : null;
          appSnapshot = {
            id: record.appId,
            clientId: record.clientId,
            providerId: record.providerId
          };
          app = {
            clientId: record.clientId,
            clientSecret: typeof secret === 'string' ? secret : null
          };
        }
        await validate();
        const fetch = egress.bind({
          activity: 'refresh',
          tenantId,
          connectionId,
          provider,
          operation: REFRESH_OPERATION,
          call: { runId: 'connections-refresh', callId: owner },
          obligations: [],
          signal,
          refresh: false,
          credential: {
            read: async () => {
              await validate();
              return null;
            }
          }
        });
        const result = await runWithAuthorizedFetch(fetch, () =>
          abortable(
            provider.hooks.refresh!({
              signal,
              authMethod: current.authMethod,
              connectionId: current.connectionId,
              providerAppId: current.providerAppId,
              subjectOf: async () => {
                if (!current.externalAccountId) return;
                const external = await store.externalAccountOf(current.externalAccountId);
                await validate();
                if (
                  external?.providerId === current.providerId &&
                  external.providerAppId === current.providerAppId
                )
                  return external.subject;
              },
              credential,
              app,
              grantedScopes: current.grantedScopes,
              fetch
            }),
            signal
          )
        );
        await validate();
        if (result.kind !== 'refreshed') {
          await store.failRefresh(connectionId, owner, revision, result.kind === 'expired');
          return null;
        }
        const sealed = await credentials.prepareRecord(tenantId, key, result.credential);
        await validate();
        await store.commitRefresh({
          connectionId,
          tenantId,
          owner,
          expectedRevision: revision,
          credential: sealed,
          app: appSnapshot,
          grantedScopes: result.grantedScopes,
          expiresAt: result.expiresAt
        });
        return result.credential;
      }
    } catch (error) {
      if (claimed) await store.failRefresh(connectionId, owner, revision, false);
      if (error instanceof EgressError && error.code === 'egress_audit_failed') throw error;
      return null;
    }
  }
}

async function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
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
