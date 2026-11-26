import { isDeviceSetupProtocol, isSetupLanguageProtocol } from '@keeco/contracts/language-protocol';
import { assetLocalization, compatibleTextSchema, type SessionItemView } from '@keeco/contracts';
import { mobileSessionCreateSchema } from '@keeco/contracts/mobile-native-bridge';
import { hydrateSessionItems } from '@keeco/execution-plane/portable';
import { SqliteRunLedgerPort } from '@keeco/plugin-platform/portable';
/**
 * Trusted-bundle session/Run/model-settings entries (phase 5b, 2026-10-23;
 * repaired round 2026-10-23 after the in-progress review).
 *
 * SAME OWNERS, no second authority: the durable conversation slice runs the
 * desktop personal-local composition's exact store classes inside the trusted
 * bundle —
 *  - `SqliteRunStore` (`@keeco/agent-runtime/portable`) — the Run ledger
 *    (`agent_runs` migrations by its own owner);
 *  - `SqliteSessionStore` + `SqliteRunBindingPort` (`@keeco/session/portable`)
 *    — sessions/memberships/inputs/events/items/goals owner
 *    (constructor `(database, runs)`, `initialize()` applies its migrations);
 *  - `SqliteModelCatalogStore`
 *    (`@keeco/model-gateway/portable`) — providers/models/routes and the
 *    owner-keyed default-model preference owner — and, OVER that store,
 *    the SAME `ModelCatalogService` the desktop gateway runs: every provider/
 *    model/preference write below goes through the service's own
 *    create/update/preference methods (actor scoping, field rules, conflict
 *    verdicts, no-dead-defaults, the auto-managed catalog_default route).
 *    The service's former Node couplings were PORTED, not duplicated: its
 *    protocol lookup is the pure `@keeco/model-adapters/providers/catalog`
 *    registry, its resolution core lives in the Node-free `resolver-core`,
 *    and its credential boundary is the structural `SealedCredentialBox`
 *    port (SecretsBox on Node; here a Keystore-backed adapter over the
 *    native secrets facility). The entries add NO catalog policy of their
 *    own — only ABI shape validation and CatalogError → typed-entry mapping.
 *
 * All of them share the ONE `MobileSqliteDriver` the identity authority
 * already owns (one SQLite file, per-domain schema versions — every store
 * migrates under its own domain key, exactly as on the desktop composition).
 * Their Node hashing/deep-equal seams are installed from the SAME native
 * crypto facility identity uses; the deep-equal seam gets
 * `@keeco/contracts/json-domain`'s VALIDATED comparator — it equals
 * `util.isDeepStrictEqual` inside the JSON domain these packages actually
 * compare and THROWS outside it instead of approximating Node semantics.
 *
 * Authorization is by construction: every entry first revalidates the live
 * session token through the identity authority and derives the actor
 * (tenantId / owner userId / ownerId) from that resolution — the entries
 * accept NO caller-supplied tenant/user/owner. A session not owned by the
 * resolved principal is `not_found`, never leaked. Provider/model rows are
 * created with `ownerUserId = actor.userId` (the personal/MaaS scope) and
 * every update/delete passes that owner to the store so foreign rows read as
 * missing — ownership is VALIDATED by the store, never granted by the caller.
 *
 * Provider API keys are WRITE-ONLY: when the payload carries `apiKey`, the
 * entry seals it through the native secrets facility (OS keystore) and only
 * the opaque sealed reference reaches the store's `credentialRef`. The
 * plaintext never crosses the ABI back to the UI and no entry reads it back.
 * Without the facility the payload is REFUSED typed.
 *
 * Honest boundaries of THIS slice: no execution yet. Runs created here stay
 * pending in the ledger until the execution milestone drives them; message
 * history reads back exactly what is durably persisted (and may be empty);
 * the agent catalog reports the one built-in agent WITHOUT claiming
 * execution availability.
 */
import { newEntityId } from '@keeco/ids';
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
  SqliteSessionStore,
  SqliteSessionDelegationStore,
  SqliteProjects,
  SqliteSessionAdmission,
  SqliteAdmissionRunPort,
  SqliteRunBindingPort,
  SessionItemProjection,
  setDefaultSessionsHash,
  type SessionRunBindingPort
} from '@keeco/session/portable';
import {
  SqliteModelCatalogStore,
  ModelCatalogService,
  PersonalLocalModelAccessPolicy,
  ProviderCredentialResolver,
  ProviderProbe,
  type CatalogOwnerResolver,
  type SealedCredentialBox,
  type CatalogActor,
  type ProviderInput,
  type ProviderUpdateInput,
  type ModelInput,
  CatalogError
} from '@keeco/model-gateway/portable';

import { TrustedEntryFailure, type TrustedEntryHandler } from './trusted-engine-core.js';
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
  readonly admission: SqliteSessionAdmission;
  readonly hydrateItems: (
    scope: { tenantId: string },
    items: SessionItemView[]
  ) => Promise<SessionItemView[]>;
  readonly projects: SqliteProjects;
  readonly runs: SqliteRunStore;
  readonly sessions: SqliteSessionStore;
  readonly catalog: SqliteModelCatalogStore;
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
 * the model catalog. `SqliteProjects` admission tables belong to the same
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
  const runBinding: SessionRunBindingPort = new SqliteRunBindingPort(driver);
  const sessions = new SqliteSessionStore(driver, runBinding);
  await sessions.initialize();
  const projects = await SqliteProjects.open(driver);
  const admission = new SqliteSessionAdmission(
    driver,
    new SqliteAdmissionRunPort(driver),
    projects
  );
  const ledger = new SqliteRunLedgerPort(driver);
  const questions = new SqliteSessionDelegationStore(driver);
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
  const catalog = new SqliteModelCatalogStore(driver, accountResolver);
  await catalog.initialize();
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
    projects,
    admission,
    hydrateItems,
    catalog,
    credentials,
    catalogService
  };
}

// -- view sanitation ---------------------------------------------------------

export interface TrustedSessionListItem {
  projectId?: string | null;
  sessionId: string;
  title: string;
  lifecycle: string;
  /** Optimistic-concurrency revision for product edits (rename/archive). */
  revision: number;
  mainRunId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TrustedSessionDetail extends TrustedSessionListItem {
  ownerId: string;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function failInvalid(detail: string): never {
  throw new TrustedEntryFailure('trusted_payload_invalid', detail);
}

function failEntry(detail: string): never {
  throw new TrustedEntryFailure('trusted_entry_failed', detail);
}

/**
 * Runs a catalog-service call, mapping the service's OWN verdicts (scope
 * violations, conflicts, dead defaults, unavailable probes) to typed entry
 * failures. Anything the service did not classify propagates unchanged —
 * the entry never invents catalog policy.
 */
async function throughCatalog<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof CatalogError) {
      failEntry(error.message);
    }
    throw error;
  }
}

const PROVIDER_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
const HTTPS_URL_PATTERN = /^https?:\/\/[^\s]{1,500}$/u;
const MODEL_ID_MAX = 255;
const API_KEY_MIN = 8;
const API_KEY_MAX = 4096;

/** null and absent mean the same thing for every optional field (3-layer rule). */
function optionalString(payload: Record<string, unknown>, key: string): string | undefined {
  const value = payload[key];
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'string') failInvalid(`${key} must be a string when present`);
  return value;
}

/** Required non-empty string field, optionally shape-checked (protocol bounds). */
function requireField(
  payload: Record<string, unknown>,
  key: string,
  pattern?: RegExp,
  shapeLabel?: string
): string {
  const value = optionalString(payload, key);
  if (value === undefined || value.length === 0) {
    failInvalid(`model save requires a non-empty ${key}`);
  }
  if (pattern !== undefined && !pattern.test(value)) {
    failInvalid(`${key} must be ${shapeLabel ?? 'a valid value'}`);
  }
  return value;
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
  facilities: TrustedSessionFacilities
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
    return {
      ownerId: localOwner.ownerId,
      tenantId: localOwner.scope.tenantId,
      userId: localOwner.scope.userId
    };
  };

  // The SAME principal the catalog service scopes by on the desktop gateway:
  // the live session's tenant/user, never admin (the mobile slice is the
  // personal/MaaS 'own' scope only).
  const requireCatalogActor = async (): Promise<{
    base: { ownerId: string; tenantId: string; userId: string };
    actor: CatalogActor;
  }> => {
    const base = await requireOwner();
    return { base, actor: { tenantId: base.tenantId, userId: base.userId, admin: false } };
  };

  const sessionList: TrustedEntryHandler = async (payload) => {
    // Optional paging payload: null/absent = first page of 50 (the shared
    // UI's default); {cursor, limit} continues — the SAME cursor vocabulary
    // the store mints (validated there; a garbage cursor reads as a fresh
    // first page, never a typed leak).
    let cursor: string | undefined;
    let limit = 50;
    if (payload !== null && payload !== undefined) {
      if (!isObject(payload)) failInvalid('session.list takes no payload or {cursor?, limit?}');
      for (const key of Object.keys(payload)) {
        if (key !== 'cursor' && key !== 'limit') {
          failInvalid('session.list accepts only cursor and limit');
        }
      }
      cursor = optionalString(payload, 'cursor');
      if (cursor !== undefined && (cursor.length === 0 || cursor.length > 512)) {
        failInvalid('session.list cursor must be a bounded non-empty string');
      }
      const rawLimit = payload['limit'];
      if (rawLimit !== undefined && rawLimit !== null) {
        if (
          !Number.isSafeInteger(rawLimit) ||
          (rawLimit as number) < 1 ||
          (rawLimit as number) > 100
        ) {
          failInvalid('session.list limit must be an integer between 1 and 100');
        }
        limit = rawLimit as number;
      }
    }
    const actor = await requireOwner();
    const page = await stores().sessions.listSessions(
      { tenantId: actor.tenantId, workspaceId: 'personal' },
      actor.userId,
      { limit, ...(cursor !== undefined ? { cursor } : {}) }
    );
    const projectIds = await stores().projects.sessionProjects(
      actor,
      page.sessions.map((session) => session.id)
    );
    const sessions: TrustedSessionListItem[] = page.sessions.map((session) => ({
      sessionId: session.id,
      projectId: projectIds[session.id] ?? null,
      title: session.title,
      lifecycle: session.lifecycle,
      revision: session.revision,
      mainRunId: session.mainRunId,
      createdAt: new Date(session.createdAt).toISOString(),
      updatedAt: new Date(session.updatedAt).toISOString()
    }));
    return { sessions, nextCursor: page.nextCursor };
  };

  const sessionCreate: TrustedEntryHandler = async (payload) => {
    const parsed = mobileSessionCreateSchema.safeParse(payload ?? {});
    if (!parsed.success) failInvalid('Invalid session.create request');
    const input = parsed.data;
    const actor = await requireOwner();
    let record;
    try {
      record = await stores().sessions.createSession({
        sessionId: newEntityId(), // UUID v7 minted by the trusted owner only
        tenantId: actor.tenantId,
        workspaceId: 'personal',
        ownerType: 'human',
        ownerId: actor.userId,
        title: input.commandKey ? input.title!.trim() : (input.title ?? ''),
        now: new Date(facilities.now()),
        ...(input.commandKey
          ? {
              management: {
                commandKey: `http:${input.commandKey}`,
                ...(input.projectId ? { projectId: input.projectId } : {})
              }
            }
          : {})
      });
    } catch (cause) {
      const code = cause instanceof Error ? cause.message : '';
      if (code === 'session_creation_conflict')
        return { ok: false, status: 409, code, message: '会话创建请求已变化，请重新打开。' };
      if (
        [
          'permission_denied',
          'session_not_accessible',
          'project_not_found',
          'project_not_accessible',
          'session_management_identity_denied'
        ].includes(code)
      )
        return { ok: false, status: 403, code, message: '无权在该位置创建会话。' };
      throw cause;
    }
    const detail: TrustedSessionDetail = {
      sessionId: record.id,
      title: record.title,
      lifecycle: record.lifecycle,
      revision: record.revision,
      mainRunId: record.mainRunId ?? null,
      createdAt: new Date(record.createdAt).toISOString(),
      updatedAt: new Date(record.updatedAt).toISOString(),
      ownerId: record.ownerId
    };
    return detail;
  };

  const sessionHistory: TrustedEntryHandler = async (payload) => {
    if (!isObject(payload) || typeof payload['sessionId'] !== 'string') {
      failInvalid('session.history requires { sessionId }');
    }
    const keys = Object.keys(payload);
    if (keys.some((key) => key !== 'sessionId' && key !== 'limit')) {
      failInvalid('session.history accepts at most { sessionId, limit }');
    }
    // null limit = absent (agreed with the protocol and native validators).
    const rawLimit = payload['limit'];
    if (
      rawLimit !== null &&
      rawLimit !== undefined &&
      (!Number.isSafeInteger(rawLimit) || (rawLimit as number) < 1 || (rawLimit as number) > 200)
    ) {
      failInvalid('session.history limit must be an integer between 1 and 200');
    }
    const limit =
      rawLimit === null || rawLimit === undefined
        ? 50
        : Math.min(Math.max(rawLimit as number, 1), 200);
    const actor = await requireOwner();
    const record = await stores().sessions.getSession(
      { tenantId: actor.tenantId },
      String(payload['sessionId'])
    );
    if (record === null || record.ownerId !== actor.userId) {
      // Foreign or missing session: one honest verdict, no existence leak.
      failEntry('session not found for this local owner');
    }
    // Durable transcript CONTENT: the items the projection folded, with their
    // payloads — the actual persisted material the shared UI renders. The
    // fold runs HERE exactly as every shared read path does (the run port and
    // work-management's message read both `SessionItemProjection.advance`
    // before listing), so a settled run's agent_message item is visible to
    // the FIRST reader after settlement, not only after a scheduler pass —
    // never fabricated metadata-only rows.
    await new SessionItemProjection({ store: stores().sessions }).advance(
      { tenantId: actor.tenantId },
      record.id
    );
    const items = await stores().sessions.listItems({ tenantId: actor.tenantId }, record.id, {
      limit
    });
    return {
      sessionId: record.id,
      title: record.title,
      lifecycle: record.lifecycle,
      revision: record.revision,
      mainRunId: record.mainRunId ?? null,
      createdAt: new Date(record.createdAt).toISOString(),
      updatedAt: new Date(record.updatedAt).toISOString(),
      items: await stores().hydrateItems(
        { tenantId: actor.tenantId },
        items.map((item) => ({
          itemId: item.itemId,
          sessionId: item.sessionId,
          kind: item.kind,
          parentItemId: item.parentItemId,
          revision: item.revision,
          throughCursor: item.throughCursor,
          audience: item.audience,
          payload: item.payload
        }))
      )
    };
  };

  const modelSettingsGet: TrustedEntryHandler = async (payload) => {
    if (payload !== null && payload !== undefined) {
      failInvalid('model.settings.get takes no payload');
    }
    const { actor } = await requireCatalogActor();
    const service = stores().catalogService;
    const preference = await throughCatalog(() => service.getPreference(actor, 'personal'));
    const providers = await throughCatalog(() => service.listProviders(actor, 'own'));
    const models = await throughCatalog(() => service.listModels(actor, 'own'));
    return {
      defaultModelId: preference?.defaultModelId ?? null,
      defaultModelName: preference?.defaultModelName ?? null,
      // The service's OWN JSON-facing views. Providers drop only
      // `apiKeyPreview` (no masked plaintext crosses the ABI in this slice —
      // `hasCredential`/`credentialStatus` carry the whole truth); models are
      // the service's ModelView verbatim — the SAME wire shape the desktop
      // catalog routes return.
      providers: providers.map(({ apiKeyPreview: _drop, ...provider }) => provider),
      models
    };
  };

  const modelSettingsSave: TrustedEntryHandler = async (payload) => {
    if (!isObject(payload)) failInvalid('model.settings.save requires an object payload');
    for (const key of Object.keys(payload)) {
      if (key !== 'defaultModelId' && key !== 'defaultModelName') {
        // Keys belong to model.provider.save (sealed through the native
        // secrets facility), never to the preference row.
        if (key === 'apiKey') {
          failInvalid(
            'api keys are saved through model.provider.save, not the default-model preference'
          );
        }
        failInvalid('model.settings.save accepts only defaultModelId/defaultModelName');
      }
    }
    if (typeof payload['defaultModelId'] !== 'string' || payload['defaultModelId'] === '') {
      failInvalid('model.settings.save requires a non-empty defaultModelId');
    }
    // null defaultModelName = absent (agreed with the protocol and native
    // validators); the display name is derived by the SERVICE from the
    // resolved model, exactly as on desktop.
    const requestedName = optionalString(payload, 'defaultModelName');
    if (requestedName !== undefined && requestedName.length > 200) {
      failInvalid('model.settings.save defaultModelName must be at most 200 characters');
    }
    const { actor } = await requireCatalogActor();
    // The service's own no-dead-defaults policy decides: a preferred model
    // that does not resolve for this principal is a typed refusal, 'auto'
    // clears the row — the entry adds nothing to that rule.
    const preference = await throughCatalog(() =>
      stores().catalogService.savePreference(actor, {
        modelScope: 'personal',
        defaultModelId: payload['defaultModelId'] as string,
        defaultModelName: requestedName ?? null
      })
    );
    return {
      defaultModelId: preference.defaultModelId,
      defaultModelName: preference.defaultModelName
    };
  };

  /**
   * Provider CRUD through the REAL catalog application service — the SAME
   * createProvider/updateProvider the desktop gateway runs, with the actor
   * scoping, field rules and conflict verdicts that live in the service, not
   * here. `apiKey` is write-only: the service seals it through the injected
   * credential box (the native secrets facility underneath); only the opaque
   * reference is stored and only `hasCredential` comes back across the ABI.
   */
  const modelProviderSave: TrustedEntryHandler = async (payload) => {
    if (!isObject(payload)) failInvalid('model.provider.save requires an object payload');
    const allowed = ['providerId', 'providerKey', 'name', 'alias', 'baseUrl', 'apiKey', 'status'];
    for (const key of Object.keys(payload)) {
      if (!allowed.includes(key)) {
        failInvalid(
          'model.provider.save accepts only providerId/providerKey/name/alias/baseUrl/apiKey/status'
        );
      }
    }
    const apiKey = optionalString(payload, 'apiKey');
    if (apiKey !== undefined && (apiKey.length < API_KEY_MIN || apiKey.length > API_KEY_MAX)) {
      failInvalid('model.provider.save apiKey must be 8..4096 characters');
    }
    const alias = optionalString(payload, 'alias')?.trim();
    if (alias !== undefined && (!alias || alias.length > 256))
      failInvalid('model.provider.save alias must be 1..256 characters');
    const name = optionalString(payload, 'name');
    if (name !== undefined && (name.length === 0 || name.length > 100))
      failInvalid('model.provider.save name must be 1..100 characters');
    const baseUrl = optionalString(payload, 'baseUrl');
    if (baseUrl !== undefined && !HTTPS_URL_PATTERN.test(baseUrl)) {
      failInvalid('model.provider.save baseUrl must be an http(s) URL');
    }
    const status = optionalString(payload, 'status');
    if (status !== undefined && status !== 'active' && status !== 'disabled') {
      failInvalid('model.provider.save status must be active or disabled');
    }
    const { actor } = await requireCatalogActor();
    const service = stores().catalogService;

    const providerId = optionalString(payload, 'providerId');
    if (providerId !== undefined && optionalString(payload, 'providerKey') !== undefined) {
      // providerKey is immutable and addresses creation only (protocol rule,
      // mirrored by the contracts and native validators).
      failInvalid('model.provider.save cannot change providerKey; providerId addresses the row');
    }
    const view = await throughCatalog(() =>
      providerId === undefined
        ? service.createProvider(actor, {
            providerKey: requireField(
              payload,
              'providerKey',
              PROVIDER_KEY_PATTERN,
              'a lowercase slug'
            ),
            name: name ?? requireField(payload, 'name'),
            ...(alias !== undefined ? { alias } : {}),
            baseUrl: requireField(payload, 'baseUrl', HTTPS_URL_PATTERN, 'an http(s) URL'),
            apiKey: apiKey ?? null,
            status: status ?? 'active'
          } satisfies ProviderInput)
        : service.updateProvider(actor, providerId, {
            ...(name !== undefined ? { name } : {}),
            ...(alias !== undefined ? { alias } : {}),
            ...(baseUrl !== undefined ? { baseUrl } : {}),
            ...(status !== undefined ? { status } : {}),
            ...(apiKey !== undefined ? { apiKey } : {})
          } satisfies ProviderUpdateInput)
    );
    // The service's ProviderView minus the masked-preview field (same rule
    // as settings.get): the create/update wire shape matches the desktop
    // catalog routes.
    const { apiKeyPreview: _drop, ...providerView } = view;
    return { provider: providerView };
  };

  /**
   * Manual model registration through the REAL service's createModel —
   * provider scope check, conflict verdict and the auto-managed
   * catalog_default route all belong to the service. Preserve the selected
   * upstream identifier and protocol on creation and retry updates.
   */
  const modelModelSave: TrustedEntryHandler = async (payload) => {
    if (!isObject(payload)) failInvalid('model.model.save requires an object payload');
    const allowed = [
      'id',
      'providerId',
      'modelId',
      'upstreamModelId',
      'protocol',
      'displayName',
      'contextLength',
      'maxOutputTokens'
    ];
    for (const key of Object.keys(payload)) {
      if (!allowed.includes(key)) {
        failInvalid(
          'model.model.save accepts only providerId/modelId/displayName/contextLength/maxOutputTokens'
        );
      }
    }
    const providerId = requireField(payload, 'providerId');
    const modelId = requireField(payload, 'modelId');
    const upstreamModelId = optionalString(payload, 'upstreamModelId') ?? modelId;
    const protocol = optionalString(payload, 'protocol') ?? 'openai.chat';
    if (!upstreamModelId.trim() || upstreamModelId.length > 255 || !isDeviceSetupProtocol(protocol))
      failInvalid('Invalid model identifier or protocol');
    const id = optionalString(payload, 'id');
    if (modelId.length > MODEL_ID_MAX) {
      failInvalid('model.model.save modelId must be at most 255 characters');
    }
    const parsedName = compatibleTextSchema(200).safeParse(payload['displayName'] ?? modelId);
    if (!parsedName.success) failInvalid('model.model.save displayName is invalid');
    const displayName = parsedName.data;
    const boundedNumber = (value: unknown, label: string): number | null => {
      if (value === null || value === undefined) return null;
      if (
        !Number.isSafeInteger(value) ||
        (value as number) <= 0 ||
        (value as number) > 10_000_000
      ) {
        failInvalid(`model.model.save ${label} must be a positive integer when present`);
      }
      return value as number;
    };
    const contextLength = boundedNumber(payload['contextLength'], 'contextLength');
    const maxOutputTokens = boundedNumber(payload['maxOutputTokens'], 'maxOutputTokens');

    const { actor } = await requireCatalogActor();
    const input: ModelInput = {
      providerId,
      modelId,
      upstreamModelId,
      ...assetLocalization({ name: displayName }),
      modelTypes: [protocol === 'dashscope.asr.realtime' ? 'audio' : 'chat'],
      contextLength,
      maxOutputTokens,
      modelSource: 'manual',
      status: 'enabled',
      protocol
    };
    const view = await throughCatalog(() =>
      id
        ? stores().catalogService.updateModel(actor, id, input)
        : stores().catalogService.createModel(actor, input)
    );
    // The service's ModelView verbatim.
    return { model: view };
  };

  // `agent.catalog` and `runtime.modes` moved to `trusted-model-entries.ts`
  // (phase 5d enterprise round): both are the CHAT COMPOSITION's projections —
  // they need the composed execution lane's connected-models registrar and the
  // shared nativeRuntimeModeReadiness rule, which only exist once
  // `openTrustedChatServices` has run. This store-only module keeps the
  // settings/provider/model mutation entries it owns.

  return new Map<string, TrustedEntryHandler>([
    ['session.list', sessionList],
    ['session.create', sessionCreate],
    ['session.history', sessionHistory],
    [
      'model.provider.discover',
      async (payload) => {
        if (
          !isObject(payload) ||
          Object.keys(payload).some((key) => key !== 'providerId' && key !== 'protocol')
        )
          failInvalid('Invalid discovery request');
        const providerId = requireField(payload, 'providerId');
        const protocol = optionalString(payload, 'protocol');
        if (protocol !== undefined && !isSetupLanguageProtocol(protocol))
          failInvalid('Invalid discovery protocol');
        const { actor } = await requireCatalogActor();
        const models = await throughCatalog(() =>
          stores().catalogService.discoverModels(actor, providerId, protocol)
        );
        return {
          data: models.map((model) => ({
            id: model.upstreamModelId,
            displayName: null,
            ownedBy: model.ownedBy,
            contextLength: model.contextLength ?? null,
            ...(model.maxOutputTokens === undefined
              ? {}
              : { maxOutputTokens: model.maxOutputTokens }),
            ...(model.vision ? { vision: true } : {}),
            ...(model.reasoning ? { reasoning: true } : {}),
            createdAt: null
          }))
        };
      }
    ],
    ['model.settings.get', modelSettingsGet],
    ['model.settings.save', modelSettingsSave],
    ['model.provider.save', modelProviderSave],
    ['model.model.save', modelModelSave]
  ]);
}
