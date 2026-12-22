import { isDeviceSetupProtocol } from '@keeco/contracts/language-protocol';
import type { ReplyFeedbackInput, SessionItemView } from '@keeco/contracts';
import {
  mobileGatewayKeyImportSchema,
  mobileModelStatusSchema,
  mobileSessionCreateSchema,
  mobileSessionEditSchema,
  mobileSessionFeedbackPayloads,
  mobileSessionHistorySchema,
  mobileSessionListSchema
} from '@keeco/contracts/mobile-native-bridge';
import { hydrateSessionItems } from '@keeco/execution-plane/portable';
import { localRunLedger } from './local-run-ledger.js';
import { RouteError } from '@keeco/contracts/host-route';
import type { CapabilityPermissions } from '@keeco/execution-plane/harness-portable';
import { SecretsError, type SecretsErrorCode } from '@keeco/secrets/portable';
import {
  SqliteRunStore,
  PgMirroringSessionLedgerQueries,
  setDefaultAgentRuntimeHash,
  setDefaultAgentRuntimeDeepEqual
} from '@keeco/agent-runtime/portable';
import { jsonDomainDeepEqual } from '@keeco/contracts/json-domain';
import {
  setDefaultAgentProtocolHash,
  setDefaultAgentProtocolDeepEqual
} from '@keeco/agent-protocol/platform-facilities';
import {
  sessionAccess,
  sameSessionAccess,
  sessionSummary,
  createManagedSession,
  sessionListRoute,
  sessionCreateRoute,
  sessionPatchRoute,
  sessionDeleteRoute,
  SessionEventReader,
  type SessionManagementContext,
  openSqliteSessionStore,
  SqlReplyFeedbackStore,
  visibleFeedbackReply,
  type ReplyFeedbackStore,
  type SqlSessionStore,
  SqlSessionDelegationStore,
  SqlSessionSearch,
  SqlProjects,
  openSqliteProjects,
  LocalSessionAdmission,
  SqlAdmissionRunPort,
  SessionItemProjection,
  setDefaultSessionsHash
} from '@keeco/session/portable';
import { applyReplyFeedbackSchema, applySessionDelegationSchema } from '@keeco/local-schema';
import { sqliteEngine } from '@keeco/storage/driver';
import {
  SqlModelCatalogStore,
  openSqliteModelCatalogStore,
  ModelCatalogService,
  PersonalLocalModelAccessPolicy,
  ProviderCredentialResolver,
  ProviderProbe,
  type CatalogOwnerResolver,
  type SealedCredentialBox,
  type ModelCatalogRouteContext,
  invalidModelCatalogRequest,
  createOwnModelRoute,
  createOwnProviderRoute,
  discoverOwnProviderModelsRoute,
  listModelServicesRoute,
  listOwnModelsRoute,
  listOwnProvidersRoute,
  updateOwnModelRoute,
  updateOwnProviderRoute
} from '@keeco/model-gateway/portable';

import { TrustedEntryFailure, type TrustedEntryHandler } from './trusted-engine-core.js';
import { refused, sameTrustedOwner, trustedRouteEntry } from './trusted-route-entry.js';
import { modelCatalogRouteFailure } from '@keeco/execution-plane/portable';
import type { MobileSqliteDriver } from './sqlite-driver.js';
import type { TrustedLocalOwnerView } from './trusted-entries.js';

/** Facilities the entries need beyond identity's. Sealing is optional-honest. */
export interface TrustedSessionFacilities {
  sha256Hex(text: string): string;
  now(): number;
  /**
   * OS-keystore sealing of a provider API key (write-only): returns the
   * opaque sealed value the catalog row stores in `credentialRef`.
   */
  sealSecret?(plaintext: string, aad?: Uint8Array): string;
  /**
   * Opens a sealed credential reference for the adapter boundary.
   * Returns null ONLY when the ref names nothing stored; corrupt/tag-fail/
   * locked/invalidated outcomes THROW (the dispatch layer's typed errors) —
   * they are never reported as an absence.
   */
  openSecret?(ref: string, aad?: Uint8Array): string | null;
}

export interface TrustedSessionStores {
  readonly admission: LocalSessionAdmission;
  readonly hydrateItems: (
    scope: { tenantId: string },
    items: SessionItemView[]
  ) => Promise<SessionItemView[]>;
  readonly projects: SqlProjects;
  readonly runs: SqliteRunStore;
  readonly sessions: SqlSessionStore;
  readonly feedback: ReplyFeedbackStore;
  readonly catalog: SqlModelCatalogStore;
  /**
   * The credential resolver over the keystore-backed sealed box — the SAME
   * resolver the catalog service uses. The phase 5d execution composition
   * hands this SAME instance to the model target and the submission resolver
   * (rotation between admission and dispatch is absorbed by design, never
   * cached into a binding).
   */
  readonly credentials: ProviderCredentialResolver;
  /**
   * The REAL catalog application service over the same store — the SAME
   * create/update/preference policy the desktop gateway runs, composed with
   * the tenant-scoped access policy and a keystore-backed credential box.
   */
  readonly catalogService: ModelCatalogService;
}

/**
 * Opens the durable stores on the ONE driver, after identity has claimed it.
 * Migration order is the desktop composition's: run schema first (the session
 * binding's ledger queries read `agent_runs`), then the sessions domain, then
 * the model catalog. project admission tables belong to the same
 * sessions migration set.
 */
export async function openTrustedSessionStores(
  driver: MobileSqliteDriver,
  facilities: TrustedSessionFacilities,
  resolveOwnerId: (tenantId: string, userId: string) => Promise<string | null>
): Promise<TrustedSessionStores> {
  setDefaultAgentRuntimeHash({ sha256Hex: (text) => facilities.sha256Hex(text) });
  setDefaultAgentRuntimeDeepEqual({ deepStrictEqual: jsonDomainDeepEqual });
  setDefaultAgentProtocolHash({ sha256Hex: (text) => facilities.sha256Hex(text) });
  setDefaultAgentProtocolDeepEqual({ deepStrictEqual: jsonDomainDeepEqual });
  setDefaultSessionsHash({ sha256Hex: (text) => facilities.sha256Hex(text) });

  // agent-runtime schema first (the sessions binding reads `agent_runs`),
  // exactly as the desktop composition (`run-ledger.ts`) orders it. The
  // PgMirroring session-ledger twin is REQUIRED (phase 5d): a session-bound
  // Run submit fails closed in the store without it — no session admission
  // queries, never a fake accepted Run. Same wiring as the desktop's
  // personal-local composition (plugins/composition/personal-local.ts).
  const runs = await SqliteRunStore.open(driver, {
    sessions: new PgMirroringSessionLedgerQueries(driver)
  });
  const sessions = await openSqliteSessionStore(driver);
  await applyReplyFeedbackSchema(driver);
  const feedback = new SqlReplyFeedbackStore(sqliteEngine(driver));
  const projects = await openSqliteProjects(driver);
  const admission = new LocalSessionAdmission(
    sqliteEngine(driver),
    new SqlAdmissionRunPort(sqliteEngine(driver)),
    projects,
    { ignoreAttachedNotes: true }
  );
  const ledger = localRunLedger(driver);
  await applySessionDelegationSchema(driver);
  const questions = new SqlSessionDelegationStore(sqliteEngine(driver), projects.sessionGate());
  const hydrateItems = (scope: { tenantId: string }, items: SessionItemView[]) =>
    hydrateSessionItems(scope, items, {
      questions,
      runs,
      ledger,
      admission,
      resources: { getSurface: async () => null },
      runBelongsToSession: async (runId, sessionId) => {
        const run = await runs.getRun(runId);
        return (
          run?.tenantId === scope.tenantId && run.sessionId === sessionId && run.runRole !== 'child'
        );
      }
    });
  const accountResolver: CatalogOwnerResolver = {
    resolveOwnerId: (tenantId, userId) => resolveOwnerId(tenantId, userId)
  };
  const catalog = await openSqliteModelCatalogStore(driver, accountResolver);
  // The credential box adapts the native secrets facility to the structural
  // `SealedCredentialBox` port (same seal/open semantics; SecretsBox on Node).
  // Without the facilities the box REFUSES — no plaintext fallback, ever.
  // `open` is wired NOW: the service's describe/resolve (masked credential
  // status for saved providers) needs real opens. Native open failures are
  // re-typed as SecretsError with the domain's code vocabulary (never raw
  // platform text), so ProviderCredentialResolver maps them to
  // `modelhub_credential_unavailable`; a provider row whose ref resolves to
  // nothing is a BROKEN stored credential, not an ordinary absence. The
  // plaintext still never crosses the ABI — only masked/boolean views do.
  const openSecretOrRefuse = (ref: string, aad?: Uint8Array): string => {
    if (typeof facilities.openSecret !== 'function') {
      throw new SecretsError(
        'secret_crypto_missing',
        'this build provides no native secret opening facility'
      );
    }
    let opened: string | null;
    try {
      opened = facilities.openSecret(ref, aad);
    } catch (error) {
      // Dispatch-layer failures carry 'keeco_secret_open_failed: <KIND>: …'
      // with FIXED redacted native text; classify by kind, drop the rest.
      const kind = error instanceof Error ? error.message : String(error);
      const code: SecretsErrorCode = kind.includes('CORRUPT')
        ? 'secret_ciphertext_malformed'
        : kind.includes('INVALIDATED')
          ? 'secret_key_locked'
          : kind.includes('UNAVAILABLE')
            ? 'secret_key_unavailable'
            : 'secret_decrypt_failed';
      throw new SecretsError(code, 'the stored credential could not be opened');
    }
    if (opened === null) {
      // null means ONLY "ref names nothing stored"; a provider that HAS a
      // credentialRef pointing there is broken, never credential-less.
      throw new SecretsError(
        'secret_decrypt_failed',
        'the stored credential reference does not resolve to a stored secret'
      );
    }
    return opened;
  };
  const keystoreBox: SealedCredentialBox = {
    encrypt: (plaintext, aad) => {
      if (typeof facilities.sealSecret !== 'function') {
        throw new TrustedEntryFailure(
          'trusted_entry_failed',
          'this build provides no native secret sealing facility; refusing the api key rather than persisting plaintext'
        );
      }
      return facilities.sealSecret(plaintext, aad);
    },
    decrypt: openSecretOrRefuse
  };
  const credentials = new ProviderCredentialResolver(keystoreBox);
  const probe = new ProviderProbe({
    store: catalog,
    credentials,
    fetchImpl: (input, init) => globalThis.fetch(input, init)
  });
  const policy = new PersonalLocalModelAccessPolicy(catalog);
  const catalogService = new ModelCatalogService(catalog, credentials, probe, policy);
  return {
    runs,
    sessions,
    feedback,
    projects,
    admission,
    hydrateItems,
    catalog,
    credentials,
    catalogService
  };
}

export async function mobileSessionContext(
  stores: {
    sessions: SessionManagementContext['store'];
    admission: SessionManagementContext['admission'];
    projects: NonNullable<SessionManagementContext['projects']>;
  },
  resolve: () => Promise<TrustedLocalOwnerView | null>,
  now: () => number,
  permissions: () => Pick<CapabilityPermissions, 'withApplicationPolicy'> | undefined
): Promise<SessionManagementContext> {
  const owner = await resolve();
  if (!owner?.scope) throw new RouteError(401, 'AUTHENTICATION_REQUIRED', '需要登录后使用会话。');
  const { tenantId, userId } = owner.scope;
  const check = async () => {
    if (!sameTrustedOwner(owner, await resolve()))
      throw new RouteError(403, 'permission_denied', '会话权限已变更。');
  };
  return {
    actor: { type: 'human', id: userId },
    tenantId,
    workspaceId: 'personal',
    localOwnerOnly: true,
    store: stores.sessions,
    admission: stores.admission,
    projects: stores.projects,
    now: () => new Date(now()),
    async withPermission(permission, task) {
      await check();
      const authority = permissions();
      // A storage-only host has no application registry. The live owner and
      // membership gates remain mandatory there as well.
      const result = authority
        ? await authority.withApplicationPolicy(userId, permission, task)
        : await task();
      await check();
      return result;
    }
  };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function failInvalid(detail: string): never {
  throw new TrustedEntryFailure('trusted_payload_invalid', detail);
}

function failEntry(detail: string): never {
  throw new TrustedEntryFailure('trusted_entry_failed', detail);
}

async function redeemGatewayKey(baseUrl: string, ticket: string): Promise<string> {
  const failure = new RouteError(502, 'gateway_key_transfer_failed', '无法从网关导入 API Key。');
  try {
    const response = await fetch(`${baseUrl}/key-transfer/redeem`, {
      method: 'POST',
      credentials: 'omit',
      redirect: 'error',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket }),
      signal: AbortSignal.timeout(20_000)
    });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 410)
        throw new RouteError(410, 'gateway_key_transfer_expired', '二维码已失效，请重新生成。');
      throw failure;
    }
    const body: unknown = await response.json();
    if (
      !isObject(body) ||
      Object.keys(body).length !== 1 ||
      typeof body.token !== 'string' ||
      !/^keeco-sk-[0-9a-f]{48}$/.test(body.token)
    )
      throw failure;
    return body.token;
  } catch (error) {
    if (error instanceof RouteError) throw error;
    throw failure;
  }
}

// -- the entries -------------------------------------------------------------

/**
 * Builds the session/Run/model-setting entry handlers. `stores` is a GETTER:
 * the engine may suspend/close between calls, so each entry re-resolves the
 * live stores (and the engine core refuses calls while not initialized).
 * `resolveOwner` revalidates the live session on EVERY call — the same
 * authority `owner.current` uses; no entry trusts a cached principal.
 */
export function buildTrustedSessionEntries(
  stores: () => TrustedSessionStores,
  resolveOwner: () => Promise<TrustedLocalOwnerView | null>,
  sessionContext: () => Promise<SessionManagementContext>
): Map<string, TrustedEntryHandler> {
  const requireOwner = async () => {
    const localOwner = await resolveOwner();
    if (localOwner === null) {
      throw new TrustedEntryFailure(
        'trusted_entry_failed',
        'no live local owner session; bootstrap first'
      );
    }
    if (localOwner.scope === null) {
      throw new TrustedEntryFailure(
        'trusted_entry_failed',
        'the local owner has no user scope; the conversation slice requires one'
      );
    }
    return localOwner;
  };

  const sessionEntry =
    (
      task: (ctx: SessionManagementContext, payload: unknown) => Promise<unknown>
    ): TrustedEntryHandler =>
    async (payload) => {
      try {
        return await task(await sessionContext(), payload);
      } catch (error) {
        if (error instanceof RouteError) return refused(error);
        throw error;
      }
    };

  const sessionList = sessionEntry(async (ctx, payload) => {
    const parsed = mobileSessionListSchema.safeParse(payload ?? {});
    if (!parsed.success) failInvalid('Invalid session.list query');
    const page = await sessionListRoute.handler(
      {
        ...ctx,
        recentPreviews: (ids) =>
          new SqlSessionSearch(stores().projects, ctx.workspaceId).recentPreviews(
            { tenantId: ctx.tenantId, userId: ctx.actor.id },
            ids
          )
      },
      { params: {}, query: parsed.data, body: undefined }
    );
    return {
      ...page,
      sessions: page.sessions.map(({ id, ...row }) => ({ sessionId: id, ...row }))
    };
  });

  const sessionCreate = sessionEntry(async (ctx, payload) => {
    const parsed = mobileSessionCreateSchema.safeParse(payload ?? {});
    if (!parsed.success) failInvalid('Invalid session.create request');
    const record = await createManagedSession(ctx, parsed.data);
    const { id, ...row } = sessionSummary(record);
    return { sessionId: id, ...row, ownerId: record.ownerId };
  });

  const sessionEdit = sessionEntry(async (ctx, payload) => {
    const parsed = mobileSessionEditSchema.safeParse(payload);
    if (!parsed.success) failInvalid('Invalid session.edit request');
    const input = { params: { sessionId: parsed.data.sessionId }, query: {} };
    if (parsed.data.action === 'delete')
      return sessionDeleteRoute.handler(ctx, {
        ...input,
        body: { expectedRevision: parsed.data.expectedRevision }
      });
    const { sessionId: _sessionId, action: _action, ...body } = parsed.data;
    return sessionPatchRoute.handler(ctx, { ...input, body });
  });

  const sessionHistory = sessionEntry(async (ctx, payload) => {
    const parsed = mobileSessionHistorySchema.safeParse(payload);
    if (!parsed.success) failInvalid('Invalid session.history request');
    const { sessionId, limit } = parsed.data;
    return ctx.withPermission('sessions.read', async () => {
      const owned = await sessionAccess(ctx, sessionId);
      if (!owned.ok) failEntry('session not found for this local owner');
      const { sessions, hydrateItems } = stores();
      await new SessionItemProjection({ store: sessions }).advance(owned.scope, sessionId);
      const page = await new SessionEventReader({ store: sessions }).items(
        owned.scope,
        sessionId,
        owned.access,
        sessions,
        { limit: limit ?? 50 }
      );
      const items = await hydrateItems(owned.scope, page.items);
      const current = await sessionAccess(ctx, sessionId);
      if (!current.ok || !sameSessionAccess(owned, current)) failEntry('session access changed');
      const { id, ...row } = sessionSummary(owned.record);
      return { sessionId: id, ...row, items };
    });
  });

  const sessionFeedback = (operation: keyof typeof mobileSessionFeedbackPayloads) =>
    sessionEntry(async (ctx, payload) => {
      const parsed = mobileSessionFeedbackPayloads[operation].safeParse(payload);
      if (!parsed.success) failInvalid('Invalid reply feedback request');
      const {
        sessionId,
        itemId,
        input
      }: {
        sessionId: string;
        itemId: string;
        input?: ReplyFeedbackInput;
      } = parsed.data;
      return ctx.withPermission('sessions.read', async () => {
        const access = await sessionAccess(ctx, sessionId);
        const { sessions, feedback } = stores();
        const reference = { tenantId: ctx.tenantId, userId: ctx.actor.id, sessionId, itemId };
        if (!access.ok || !(await visibleFeedbackReply(sessions, reference, access.access)))
          throw new RouteError(404, 'reply_not_found', '回复不存在或无权访问。');
        const result = input
          ? await feedback.save(reference, input)
          : await feedback.read(reference);
        const current = await sessionAccess(ctx, sessionId);
        if (!current.ok || !sameSessionAccess(access, current))
          throw new RouteError(403, 'permission_denied', '会话权限已变更。');
        return { feedback: result };
      });
    });

  const catalogMount = {
    invalid: refused(invalidModelCatalogRequest()),
    failure: (error: unknown) => refused(modelCatalogRouteFailure(error)),
    async context(): Promise<ModelCatalogRouteContext & { owner: TrustedLocalOwnerView }> {
      const owner = await requireOwner();
      const { tenantId, userId } = owner.scope;
      return {
        owner,
        actor: { tenantId, userId, admin: false, managementScope: 'own' },
        service: stores().catalogService
      };
    }
  };
  const objectPayload = {
    safeParse: (raw: unknown) =>
      isObject(raw) ? { success: true as const, data: raw } : { success: false as const }
  };
  // No key material, masked or not, crosses the native bridge.
  const withoutKeyPreview =
    (entry: TrustedEntryHandler): TrustedEntryHandler =>
    async (raw) => {
      const result = await entry(raw);
      const answer = isObject(result) && isObject(result['body']) ? result['body'] : result;
      const data = isObject(answer) ? answer['data'] : undefined;
      for (const row of Array.isArray(data) ? data : [data])
        if (isObject(row) && 'apiKeyPreview' in row) row['apiKeyPreview'] = null;
      return result;
    };
  const noPayload = {
    safeParse: (raw: unknown) =>
      raw === null || raw === undefined
        ? { success: true as const, data: {} }
        : { success: false as const }
  };
  const listProviders = withoutKeyPreview(
    trustedRouteEntry(listOwnProvidersRoute, { ...catalogMount, payload: noPayload })
  );
  const listModels = trustedRouteEntry(listOwnModelsRoute, { ...catalogMount, payload: noPayload });
  const listServices = trustedRouteEntry(
    {
      ...listModelServicesRoute,
      async handler(ctx: ModelCatalogRouteContext) {
        const {
          data: { builtin, ...policy }
        } = await listModelServicesRoute.handler(ctx);
        // Both halves ship the same routes. Only the host selects the services and policy.
        const builtinRefs = builtin.map(({ service: { id, digest } }) => ({ id, digest }));
        return { data: { ...policy, builtinRefs } };
      }
    },
    { ...catalogMount, payload: noPayload }
  );
  const modelSettingsGet: TrustedEntryHandler = async (payload) => {
    if (isObject(payload) && payload['view'] === 'services' && Object.keys(payload).length === 1)
      return listServices(null);
    return { providers: await listProviders(payload), models: await listModels(payload) };
  };

  const createProvider = withoutKeyPreview(
    trustedRouteEntry(createOwnProviderRoute, { ...catalogMount, payload: objectPayload })
  );
  const importGatewayProvider = withoutKeyPreview(
    trustedRouteEntry(
      {
        ...createOwnProviderRoute,
        operation: 'model.provider.importGateway',
        async handler(ctx, input) {
          const parsed = mobileGatewayKeyImportSchema.safeParse(input.body);
          if (!parsed.success) throw invalidModelCatalogRequest();
          const { origin, ticket, name, providerKey } = parsed.data;
          const baseUrl = `${origin}/api/llm/v1`;
          const apiKey = await redeemGatewayKey(baseUrl, ticket);
          if (!sameTrustedOwner(ctx.owner, await resolveOwner()))
            throw new RouteError(403, 'permission_denied', '本机账号已变更，请重新扫码。');
          return createOwnProviderRoute.handler(ctx, {
            ...input,
            body: { providerKey, name, baseUrl, apiKey }
          });
        }
      },
      { ...catalogMount, payload: objectPayload }
    )
  );
  const updateProvider = withoutKeyPreview(
    trustedRouteEntry(updateOwnProviderRoute, {
      ...catalogMount,
      payload: objectPayload,
      request: ({ providerId, ...body }) => ({ query: { id: providerId }, body })
    })
  );
  const modelProviderSave: TrustedEntryHandler = (payload) =>
    isObject(payload) && payload['providerId'] != null
      ? updateProvider(payload)
      : createProvider(payload);

  // The bridge carries the device setup fields; the route takes the catalog's own body.
  const modelPayload = {
    safeParse(raw: unknown) {
      if (!isObject(raw)) return { success: false as const };
      if ('status' in raw) return mobileModelStatusSchema.safeParse(raw);
      const { id, displayName, upstreamModelId, protocol = 'openai.chat', ...rest } = raw;
      if (!isDeviceSetupProtocol(protocol)) return { success: false as const };
      return {
        success: true as const,
        data: {
          id,
          ...rest,
          upstreamModelId: upstreamModelId ?? rest['modelId'],
          name: displayName ?? rest['modelId'],
          modelTypes: [protocol === 'dashscope.asr.realtime' ? 'audio' : 'chat'],
          contextLength: rest['contextLength'] ?? null,
          maxOutputTokens: rest['maxOutputTokens'] ?? null,
          modelSource: 'manual',
          status: 'enabled',
          protocol
        }
      };
    }
  };
  const createModel = trustedRouteEntry(createOwnModelRoute, {
    ...catalogMount,
    payload: modelPayload,
    request: ({ id: _absent, ...body }) => ({ body })
  });
  const updateModel = trustedRouteEntry(updateOwnModelRoute, {
    ...catalogMount,
    payload: modelPayload,
    request: ({ id, ...body }) => ({ query: { id }, body })
  });
  const modelModelSave: TrustedEntryHandler = (payload) =>
    isObject(payload) && payload['id'] != null ? updateModel(payload) : createModel(payload);

  // `agent.catalog` and `runtime.modes` moved to `trusted-model-entries.ts`
  // (phase 5d enterprise round): both are the CHAT COMPOSITION's projections —
  // they need the composed execution lane's connected-models registrar and the
  // shared nativeRuntimeModeReadiness rule, which only exist once
  // `openTrustedChatServices` has run. This store-only module keeps the
  // settings/provider/model mutation entries it owns.

  return new Map<string, TrustedEntryHandler>([
    [sessionListRoute.operation, sessionList],
    [sessionCreateRoute.operation, sessionCreate],
    [sessionPatchRoute.operation, sessionEdit],
    ['session.history', sessionHistory],
    ['session.feedback.get', sessionFeedback('session.feedback.get')],
    ['session.feedback.save', sessionFeedback('session.feedback.save')],
    [
      discoverOwnProviderModelsRoute.operation,
      trustedRouteEntry(discoverOwnProviderModelsRoute, {
        ...catalogMount,
        payload: objectPayload
      })
    ],
    ['model.settings.get', modelSettingsGet],
    ['model.provider.save', modelProviderSave],
    ['model.provider.importGateway', importGatewayProvider],
    ['model.model.save', modelModelSave]
  ]);
}
