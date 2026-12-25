import type { CalendarAuthOptions } from '../../../libraries/calendar/authorization.js';
export type { CalendarAuthOptions } from '../../../libraries/calendar/authorization.js';
import { webChallenge, type CalendarWebAuthorization } from './web-auth.js';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { newEntityId } from '@keeco/ids';
import { credentialKey } from '@keeco/credentials';
import { ConnectionError, ConnectorInvokeError } from '@keeco/connections';
import { systemCalendarEvent } from '@keeco/contracts';
export interface CalendarOAuthProvider {
  web?: CalendarWebAuthorization;
  id: 'feishu';
  label: string;
  appSchema: z.ZodType<Record<string, unknown>>;
  credentialSchema: z.ZodType<Record<string, unknown>>;
  authorizationEndpoint: string;
  authorizationParameters?: Record<string, string>;
  /** Explicit protocol differences; never infer support from ignored query parameters. */
  pkce?: boolean;
  codeParameter?: 'code' | 'authCode';
  scopes: string[];
  now: () => number;
  token: (
    app: Record<string, unknown>,
    grant: Record<string, string>
  ) => Promise<Record<string, unknown>>;
}
type Actor = { tenantId: string; userId: string; ownerId: string };
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

/** Account-bound OAuth state and PKCE secrets live only in the shared encrypted store. */
export function createCalendarAuth(options: CalendarAuthOptions, provider: CalendarOAuthProvider) {
  const api = provider;
  const productApp =
    options.productApp === undefined ? undefined : provider.appSchema.parse(options.productApp);
  const connectorId = `${provider.id}-calendar`;
  const failure = () =>
    Object.assign(new Error(`${provider.label}授权未完成，请重新连接`), { statusCode: 409 });
  // Preserve the existing encrypted record address; ownership now belongs to this connector.
  const keyFor = (ownerId: string) => credentialKey(`meeting-agenda-${provider.id}`, ownerId);
  const attemptSchema = z.object({
    stateHash: z.string(),
    verifier: z.string(),
    expiresAt: z.number(),
    connectionId: z.string().uuid(),
    phase: z.enum(['pending', 'exchanging', 'exchanged', 'complete', 'failed', 'configured']),
    credential: provider.credentialSchema.optional(),
    renew: z.boolean().optional(),
    web: webChallenge.optional()
  });
  const recordSchema = z.object({
    app: provider.appSchema.optional(),
    attempt: attemptSchema.optional()
  });
  type Attempt = z.infer<typeof attemptSchema>;

  const origin = new URL(options.localOrigin);
  if (
    !['http:', 'https:'].includes(origin.protocol) ||
    origin.username ||
    origin.password ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname)
  )
    throw new Error(`${provider.label}回调需要受信本机地址`);
  const redirectUri = new URL(
    `/integrations/meeting-agenda/${provider.id}/callback`,
    origin.origin
  ).toString();
  const flights = new Set<string>();
  let closed = false;
  async function actorFor(ownerId: string) {
    const actor = await options.actor();
    if (closed || !actor || actor.ownerId !== ownerId) throw failure();
    return actor;
  }
  async function connections(actor: Actor) {
    return (await options.connections.listServices(actor.tenantId, actor.userId)).filter(
      (item) =>
        item.connectorId === connectorId &&
        item.ownerId === actor.ownerId &&
        item.status !== 'revoked'
    );
  }
  async function revokeAttempt(actor: Actor, attempt?: Attempt) {
    if (
      attempt &&
      !attempt.renew &&
      attempt.phase !== 'complete' &&
      (await connections(actor)).some((item) => item.connectionId === attempt.connectionId)
    )
      await options.connections.disconnect(actor.tenantId, actor.userId, attempt.connectionId);
  }
  async function finish(actor: Actor, expectedHash?: string) {
    return options.store.modifyRecord(actor.tenantId, keyFor(actor.ownerId), async (raw) => {
      const record = recordSchema.parse(raw);
      const attempt = record.attempt;
      if (!attempt || (expectedHash && attempt.stateHash !== expectedHash)) throw failure();
      if (attempt.phase === 'complete') return undefined;
      if (attempt.phase !== 'exchanged' || !attempt.credential) throw failure();
      await actorFor(actor.ownerId);
      // Reservation was persisted before exchange; a crash cannot create duplicate grants.
      if (attempt.renew)
        await options.connections.updateCredential(
          actor.tenantId,
          actor.userId,
          attempt.connectionId,
          attempt.credential,
          'oauth'
        );
      else
        await options.connections.connect({
          ...actor,
          connectorId: connectorId,
          visibility: 'personal',
          reservedConnectionId: attempt.connectionId,
          authorizationMethod: 'oauth',
          account: attempt.credential
        });
      await actorFor(actor.ownerId);
      return {
        app: record.app,
        attempt: {
          ...attempt,
          phase: 'complete',
          verifier: '',
          credential: undefined,
          web: undefined
        }
      };
    });
  }
  async function progressWeb(actor: Actor) {
    if (!provider.web) return;
    await options.store.modifyRecord(actor.tenantId, keyFor(actor.ownerId), async (raw) => {
      if (!raw) return undefined;
      const record = recordSchema.parse(raw),
        attempt = record.attempt;
      if (!attempt?.web || attempt.phase !== 'pending') return undefined;
      await actorFor(actor.ownerId);
      if (attempt.expiresAt <= api.now())
        return { ...record, attempt: { ...attempt, phase: 'failed', web: undefined } };
      if (attempt.web.nextPollAt > api.now()) return undefined;
      try {
        const result = await provider.web!.poll(attempt.web, record.app);
        await actorFor(actor.ownerId);
        if (attempt.expiresAt <= api.now()) throw failure();
        if (result.kind === 'pending') {
          const interval = attempt.web.interval + (result.slowDown ? 5000 : 0);
          return {
            ...record,
            attempt: {
              ...attempt,
              web: {
                ...attempt.web,
                interval,
                nextPollAt: api.now() + interval
              }
            }
          };
        }
        if (result.kind === 'configured')
          return {
            app: provider.appSchema.parse(result.app),
            attempt: {
              ...attempt,
              phase: 'configured',
              web: undefined
            }
          };
        return {
          ...record,
          attempt: {
            ...attempt,
            phase: 'exchanged',
            web: undefined,
            credential: provider.credentialSchema.parse(result.credential)
          }
        };
      } catch {
        // Never return provider payloads, device codes or parse errors to the client.
        return { ...record, attempt: { ...attempt, phase: 'failed', web: undefined } };
      }
    });
  }
  return {
    async beginWeb(ownerId: string, connectionId?: string, requestedScopes?: string[]) {
      if (!provider.web) throw failure();
      const actor = await actorFor(ownerId);
      if (
        connectionId &&
        !(await connections(actor)).some((item) => item.connectionId === connectionId)
      )
        throw failure();
      // A renewal retains scopes already granted to this owner's original account.
      let scopes = requestedScopes;
      if (connectionId) {
        const record = z
          .object({ credential: z.object({ scopes: z.array(z.string()) }) })
          .safeParse(
            await options.store.readRecord(
              actor.tenantId,
              credentialKey('connection', connectionId)
            )
          );
        if (!record.success) throw failure();
        scopes = [...new Set([...record.data.credential.scopes, ...(requestedScopes ?? [])])];
      }
      const saved = recordSchema.parse(
        await options.store.modifyRecord(actor.tenantId, keyFor(ownerId), async (raw) => {
          await actorFor(ownerId);
          const record = raw === undefined ? undefined : recordSchema.parse(raw);
          await revokeAttempt(actor, record?.attempt);
          const app = productApp ?? record?.app;
          const web = await provider.web!.begin(app, scopes).catch(() => {
            throw failure();
          });
          await actorFor(ownerId);
          return {
            app,
            attempt: {
              stateHash: digest(randomBytes(32).toString('base64url')),
              verifier: '',
              connectionId: connectionId ?? newEntityId(),
              renew: !!connectionId,
              phase: 'pending',
              expiresAt: web.expiresAt,
              web
            }
          };
        })
      );
      return { authorizeUrl: saved.attempt!.web!.authorizeUrl };
    },
    async status(ownerId: string) {
      const actor = await actorFor(ownerId);
      await progressWeb(actor);
      const stored = await options.store.readRecord(actor.tenantId, keyFor(ownerId));
      let record = stored === undefined ? undefined : recordSchema.parse(stored);
      let recoveryFailed = false;
      if (record?.attempt?.phase === 'exchanged') {
        try {
          await finish(actor);
        } catch {
          recoveryFailed = true;
        }
        record = recordSchema.parse(
          await options.store.readRecord(actor.tenantId, keyFor(ownerId))
        );
      }
      const attempt = record?.attempt;
      const phase = recoveryFailed
        ? 'failed'
        : !attempt
          ? 'idle'
          : attempt.phase === 'complete' || attempt.phase === 'configured'
            ? attempt.phase
            : attempt.expiresAt <= api.now() ||
                (attempt.phase === 'exchanging' && !flights.has(attempt.stateHash))
              ? 'failed'
              : attempt.phase;
      const available = await connections(actor);
      await actorFor(ownerId);
      return {
        configured: !!productApp || !!record?.app,
        ...(phase === 'complete' ? { completedConnectionId: attempt?.connectionId } : {}),
        ...(phase === 'pending' && attempt?.web
          ? {
              authorizeUrl: attempt.web.authorizeUrl,
              authorizationStage: attempt.web.stage,
              userCode: attempt.web.userCode
            }
          : {}),
        application: {
          clientId: String((productApp ?? record?.app)?.['clientId'] ?? ''),
          managed: !!productApp
        },
        redirectUri,
        phase,
        connections: available.map((item) => ({
          id: item.connectionId,
          label: item.accountLabel,
          status: item.status
        }))
      };
    },
    async configure(ownerId: string, input: unknown) {
      await actorFor(ownerId);
      if (productApp) throw Object.assign(new Error('此连接由 KeeCo 管理'), { statusCode: 403 });
      const parsed = provider.appSchema.safeParse(input);
      if (!parsed.success)
        throw Object.assign(new Error(`请检查${provider.label}应用配置`), { statusCode: 400 });
      const actor = await actorFor(ownerId);
      await options.store.modifyRecord(actor.tenantId, keyFor(ownerId), async (raw) => {
        await actorFor(ownerId);
        await revokeAttempt(actor, raw === undefined ? undefined : recordSchema.parse(raw).attempt);
        return { app: parsed.data };
      });
    },
    async begin(ownerId: string, connectionId?: string) {
      const actor = await actorFor(ownerId);
      if (
        connectionId &&
        !(await connections(actor)).some((item) => item.connectionId === connectionId)
      )
        throw failure();
      // Protocol nonces are cryptographic random values, not entity identities.
      const state = randomBytes(32).toString('base64url');
      const verifier = provider.pkce === false ? '' : randomBytes(32).toString('base64url');
      const saved = recordSchema.parse(
        await options.store.modifyRecord(actor.tenantId, keyFor(ownerId), async (raw) => {
          await actorFor(ownerId);
          const record = raw === undefined ? undefined : recordSchema.parse(raw);
          const app = productApp ?? record?.app;
          if (!app) throw failure();
          await revokeAttempt(actor, record?.attempt);
          return {
            app,
            attempt: {
              stateHash: digest(state),
              verifier,
              expiresAt: api.now() + 600_000,
              connectionId: connectionId ?? newEntityId(),
              renew: !!connectionId,
              phase: 'pending'
            }
          };
        })
      );
      const url = new URL(provider.authorizationEndpoint);
      url.search = new URLSearchParams({
        client_id: String(saved.app!['clientId']),
        response_type: 'code',
        redirect_uri: redirectUri,
        scope: provider.scopes.join(' '),
        state,
        ...(provider.pkce === false
          ? {}
          : {
              code_challenge: createHash('sha256').update(verifier).digest('base64url'),
              code_challenge_method: 'S256'
            }),
        prompt: 'consent',
        ...provider.authorizationParameters
      }).toString();
      return { authorizeUrl: url.toString() };
    },
    async cancel(ownerId: string) {
      const actor = await actorFor(ownerId);
      await options.store.modifyRecord(actor.tenantId, keyFor(ownerId), async (raw) => {
        await actorFor(ownerId);
        if (!raw) return undefined;
        const record = recordSchema.parse(raw);
        await revokeAttempt(actor, record.attempt);
        return { app: record.app };
      });
    },
    async complete(input: unknown) {
      const callback = z
        .object({
          state: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
          code: z.string().min(1).max(4096).optional(),
          authCode: z.string().min(1).max(4096).optional(),
          error: z.string().max(1024).optional()
        })
        .refine((value) =>
          provider.codeParameter === 'authCode'
            ? value.code === undefined
            : value.authCode === undefined
        )
        .safeParse(input);
      if (!callback.success) throw failure();
      const actor = await options.actor();
      if (!actor) throw failure();
      await actorFor(actor.ownerId);
      const stateHash = digest(callback.data.state);
      const claimed = recordSchema.parse(
        await options.store.modifyRecord(actor.tenantId, keyFor(actor.ownerId), async (raw) => {
          await actorFor(actor.ownerId);
          if (!raw) throw failure();
          const record = recordSchema.parse(raw);
          const attempt = record.attempt;
          if (
            !attempt ||
            attempt.phase !== 'pending' ||
            attempt.web !== undefined ||
            attempt.expiresAt <= api.now() ||
            !timingSafeEqual(Buffer.from(attempt.stateHash, 'hex'), Buffer.from(stateHash, 'hex'))
          )
            throw failure();
          flights.add(stateHash);
          return { ...record, attempt: { ...attempt, phase: 'exchanging' } };
        })
      );
      try {
        const code =
          provider.codeParameter === 'authCode' ? callback.data.authCode : callback.data.code;
        if (callback.data.error || !code) throw failure();
        const credential = await api.token(claimed.app!, {
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
          ...(provider.pkce === false ? {} : { code_verifier: claimed.attempt!.verifier })
        });
        await options.store.modifyRecord(actor.tenantId, keyFor(actor.ownerId), async (raw) => {
          await actorFor(actor.ownerId);
          const latest = recordSchema.parse(raw);
          if (
            latest.attempt?.stateHash !== stateHash ||
            latest.attempt.phase !== 'exchanging' ||
            latest.attempt.expiresAt <= api.now()
          )
            throw failure();
          return {
            ...latest,
            attempt: { ...latest.attempt, phase: 'exchanged', verifier: '', credential }
          };
        });
        await finish(actor, stateHash);
      } catch (cause) {
        await options.store
          .modifyRecord(actor.tenantId, keyFor(actor.ownerId), async (raw) => {
            if (!raw) return undefined;
            const latest = recordSchema.parse(raw);
            if (latest.attempt?.stateHash !== stateHash) return undefined;
            // Preserve an exchanged credential/reservation for safe storage retry, never reuse an OAuth code.
            if (
              latest.attempt.phase === 'exchanged' &&
              !(cause instanceof ConnectorInvokeError) &&
              !(cause instanceof ConnectionError)
            )
              return undefined;
            return {
              ...latest,
              attempt: { ...latest.attempt, phase: 'failed', verifier: '', credential: undefined }
            };
          })
          .catch(() => {});
        throw failure();
      } finally {
        flights.delete(stateHash);
      }
    },
    async calendars(ownerId: string, connectionId: string) {
      const actor = await actorFor(ownerId);
      const result = await options.connections.invoke(
        actor.tenantId,
        actor.userId,
        { connectorId: connectorId, connectionId, operations: ['list-calendars'] },
        'list-calendars',
        {}
      );
      await actorFor(ownerId);
      return z
        .object({ calendars: z.array(z.object({ id: z.string(), title: z.string() })) })
        .parse(result);
    },
    async read(
      ownerId: string,
      connectionId: string,
      calendarId: string,
      from: string,
      to: string
    ) {
      const actor = await actorFor(ownerId);
      const result = await options.connections.invoke(
        actor.tenantId,
        actor.userId,
        { connectorId: connectorId, connectionId, operations: ['read-events'] },
        'read-events',
        { calendarId, from, to }
      );
      await actorFor(ownerId);
      return z
        .object({
          events: z.array(systemCalendarEvent).max(5000),
          cancelledIds: z.array(z.string().min(1).max(1024)).max(5000).default([])
        })
        .parse(result);
    },
    async assertConnection(ownerId: string, connectionId: string) {
      const actor = await actorFor(ownerId);
      const item = (await connections(actor)).find((entry) => entry.connectionId === connectionId);
      if (!item || item.status !== 'active' || !item.grantedOperations.includes('read-events'))
        throw failure();
      await actorFor(ownerId);
    },
    async disconnect(ownerId: string, connectionId: string) {
      const actor = await actorFor(ownerId);
      if (!(await connections(actor)).some((item) => item.connectionId === connectionId))
        throw failure();
      await options.connections.disconnect(actor.tenantId, actor.userId, connectionId);
    },
    dispose() {
      closed = true;
    }
  };
}
export type CalendarAuth = ReturnType<typeof createCalendarAuth>;
