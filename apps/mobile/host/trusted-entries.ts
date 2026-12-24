// Install pure language and URL standards before shared modules validate plugin manifests.
import './shared-utf8.js';
import './realm-url.js';
import 'core-js/modules/es.uint8-array.from-base64.js';
import 'core-js/modules/es.uint8-array.to-base64.js';
import '@formatjs/intl-getcanonicallocales/polyfill.js';
import { meetingTools } from '@keeco/plugins/meeting/portable';
import { starmapPath } from '@keeco/plugins/starmap';
import { decodeUtf8Bytes } from '@keeco/contracts/utf8';
import { createPortableRuntimeAsyncContext } from '@keeco/harness/platform-portable';
import { registerDeviceBundles, type DeviceBundleAdmission } from './trusted-device-bundles.js';
import { mobileAccountTodoSchema } from '@keeco/contracts';
import { requestAccountTodos } from '@keeco/plugins/todos/remote';
import { openTrustedTodoReminders } from './trusted-todo-reminders.js';
import { openTrustedPersonalApplications } from './trusted-personal-entries.js';
import { openTrustedPluginRegistry } from './trusted-plugin-registry.js';
import { readDeviceOperations } from './device-operations.js';
import { DeviceScopeStore, deviceScopesTable } from './device-scopes.js';
import {
  DeviceSignalStore,
  deviceSignalCursorsTable,
  deviceSignalsTable
} from './device-signals.js';
import { DeviceAccessLog, deviceAccessLogTable } from './device-access-log.js';
import { applyDeviceDataSchema } from '@keeco/local-schema';
import { NotificationService, SqlNotificationStore } from '@keeco/plugins/notifications/portable';
import { sqliteEngine } from '@keeco/storage/driver';
import { feishuChatTools } from './feishu-chat-tools.js';
import { openTrustedFeishu } from './trusted-feishu-entries.js';
import { openTrustedTodos } from './trusted-todo-entries.js';
import { openTrustedOffice } from './trusted-office-entries.js';
import { buildTrustedFilesEntries } from './trusted-files-entries.js';
import { DocumentContentStore, SqliteDocumentStore } from '@keeco/document/portable';
import { installMobileOfficeFacilities } from './office-platform.js';
import { cloneRealmValue } from './realm-clone.js';
import { openTrustedDevice } from './trusted-device-entries.js';
import { openTrustedDeviceExecution } from './trusted-device-execution-entries.js';
import { createTrustedResultTransfers } from './trusted-result-transfers.js';
import { Context } from '@keeco/cordis';
import { openSqliteAuthorityCeilingSource } from '@keeco/identity/portable';
import {
  openComposition,
  mobileProfile,
  readHostBundle,
  supportsHostPlatform,
  createUIPluginStateReader,
  uiPluginStateRoute,
  type Composition,
  type UIPluginStateRouteContext
} from '@keeco/plugins/composition/portable';
import { openTrustedMemory } from './trusted-memory-entries.js';
import { RouteError } from '@keeco/contracts/host-route';
import { z } from 'zod';
import { refused, trustedRouteEntry } from './trusted-route-entry.js';
import { dialSpeechRelay } from '@keeco/asr/portable';
import { mobileSocketDialer } from './socket-platform.js';
import { openTrustedSpeech } from './trusted-speech-entries.js';
import { openTrustedAttachments } from './trusted-attachment-entries.js';
import { openTrustedPeers } from './trusted-peer-entries.js';
import { registerTrustedMeetings } from './trusted-meeting-entries.js';
/**
 * Trusted-bundle entry point (phase 3, 2026-10-22; ABI pinned in
 * apps/mobile/TRUSTED-ABI.md). Bundled CLOSED by
 * `apps/mobile/scripts/build-trusted.mjs` into
 * `apps/mobile/dist-trusted/trusted-identity.js`. The bundle has NO module
 * exports: evaluating the IIFE assigns exactly one global,
 * `globalThis.keecoTrusted`, whose value is the bundle object below — that
 * is the ABI's global shape, produced by the build, not by host-side
 * unwrapping. It is host-side code, never re-exported from the
 * browser-safe barrel, and the UI build never copies it.
 *
 * What this bundle does and nothing more:
 *
 * - installs the shared UTF-8 encoder first (bare JSC has no TextEncoder),
 *   so the portable SQLite driver and identity hashing see conforming UTF-8
 *   from the first byte;
 * - publishes `keecoTrusted.install(host)` returning the versioned engine
 *   (mechanics in `trusted-engine-core.ts`);
 * - on initialize it builds the REAL local identity authority over the
 *   injected native facilities: `MobileSqliteDriver` around the exclusive
 *   SQLite binding, the native crypto facility as `IdentityCryptoPort`, the
 *   native clock as identity's `now`, then `openMobileLocalIdentity`. The
 *   facility CSPRNG is also installed as the realm's `crypto.getRandomValues`
 *   (only when the realm has none) so `uuid`'s id minting uses NATIVE random
 *   — the bundle contains no other entropy source. No second identity store,
 *   no new schema, no new token authority;
 * - initialization takes over resources fail-closed: if anything fails,
 *   everything acquired is released before the error crosses the ABI — and
 *   if the RELEASE itself fails, the handle is KEPT so the engine's close
 *   retry can still release it (the failure never swallows the handle);
 * - business entries: `owner.bootstrap` (ONCE per engine instance — the
 *   first call creates the host owner session, CONCURRENT
 *   calls join that single in-flight bootstrap instead of racing it, and
 *   later calls only revalidate: a revoked or expired session never
 *   silently re-authenticates because the caller retries) and
 *   `owner.current` (a SANITIZED view revalidated through
 *   `identity.resolve`). Payloads are validated exactly — garbage refuses
 *   typed, never coerced. The session token lives ONLY in this closure — it
 *   is never returned across the ABI.
 * - phase 5b durable conversation entries (2026-10-23, repaired round):
 *   `session.list` / `session.create` / `session.history`,
 *   `model.settings.get` / `model.settings.save`,
 *   `model.provider.save` / `model.model.save` —
 *   registered during initialize by `trusted-session-entries.ts` over the
 *   REAL SqliteRunStore / session store / SqlModelCatalogStore on
 *   the SAME driver (one owner file, per-domain schema versions). Every
 *   call revalidates the live owner through `resolveCurrent`; no entry
 *   accepts a caller-supplied tenant/user/account. Provider API keys are
 *   WRITE-ONLY: sealed through the optional native secrets facility (OS
 *   keystore) inside model.provider.save, never read back across the ABI and
 *   refused typed when the facility is absent.
 * - phase 5d authorized-model entries (enterprise round, 2026-10-23):
 *   `model.catalog` / `model.default.get` / `model.default.save` plus
 *   `runtime.modes` / `agent.catalog`, registered by
 *   `trusted-model-entries.ts` over the SAME chat stores and the SAME
 *   connected-models registrar the execution lane composed — desktop
 *   route semantics, computed availability, no second model authority.
 *
 * Shared identity, sessions, Harness controls, meetings, speech and artifact
 * owners use bounded native facilities. Artifact files stay in the private
 * native store; the renderer receives no filesystem paths or UUID
 * generator (`@keeco/ids` v7 ids are minted here, inside the trusted context,
 * with the native CSPRNG only). Networking and timers exist ONLY as the
 * standard realm surface built over the host's bounded native facilities
 * (phase 5d): a host that omits them gets a realm with no fetch and no
 * timers — model execution is then honestly reported unavailable, never
 * polyfilled.
 */
import {
  installRealmTextDecoder,
  installRealmStandardFacilities,
  type RealmStandardHandle
} from './realm-standard.js';
import type { TrustedInitializePayload } from '../src/trusted-abi.js';
import { encodeUtf8 } from './shared-utf8.js';
import {
  TrustedEntryFailure,
  createTrustedEngineCore,
  type TrustedEntryHandler,
  type TrustedEngineInstance
} from './trusted-engine-core.js';
import { MobileSqliteDriver, MobileSqliteOpenError } from './sqlite-driver.js';
import { openMobileLocalIdentity, mobileLocalOwnerMetadata } from './local-identity.js';
import type { LocalOwner, LocalOwnerStore } from '@keeco/identity/portable';
import {
  buildTrustedSessionEntries,
  mobileSessionContext,
  openTrustedSessionStores,
  type TrustedSessionStores
} from './trusted-session-entries.js';
import {
  buildTrustedChatEntries,
  openTrustedChatServices,
  type TrustedChatServices
} from './trusted-chat-entries.js';
import { buildTrustedModelEntries } from './trusted-model-entries.js';
import { openTrustedStarmapGroups } from './trusted-starmap-groups.js';
import { buildTrustedNavigationEntries } from './trusted-navigation-entries.js';
import {
  buildTrustedAccountConnectionEntries,
  MobileSecretsOutboundSealer,
  hasAadSecretsFace,
  openTrustedAccountConnections,
  type TrustedAccountConnectionServices
} from './trusted-account-connection-entries.js';

/** Sanitized installation identity. Tokens and device secrets stay in the host. */
export interface TrustedLocalOwnerView {
  kind: 'local-owner';
  ownerId: string;
  deviceId: string;
  deviceName: string;
  accountLinks?: readonly import('@keeco/contracts').AccountLinkView[];
  scope: { userId: string; tenantId: string; status: 'active' };
}

type TrustedOwnerDisplay = Required<TrustedLocalOwnerView>;

/** Bundle global shape (pinned in TRUSTED-ABI.md). */
export interface KeeCoTrustedBundle {
  readonly abiVersion: string;
  install(host: unknown): TrustedEngineInstance;
  /** Facility-free UTF-8 probe for encoding-boundary verification. */
  readonly utf8: { encode(text: string): number[] };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Validates a bootstrap payload EXACTLY; garbage is refused, never coerced. */
function readBootstrapPayload(payload: unknown): { userAgent: string | null } | null {
  if (payload === null || payload === undefined) return { userAgent: null };
  if (!isObject(payload)) return null;
  for (const key of Object.keys(payload)) {
    if (key !== 'userAgent') return null;
  }
  const userAgent = payload['userAgent'];
  if (userAgent === undefined) return { userAgent: null };
  if (typeof userAgent !== 'string') return null;
  return { userAgent: userAgent.slice(0, 256) };
}

function buildInstall(): KeeCoTrustedBundle['install'] {
  return (host: unknown): TrustedEngineInstance => {
    // Trusted closure state — the session token NEVER leaves it.
    let peers: Awaited<ReturnType<typeof openTrustedPeers>> | undefined;
    let openPeers: (() => Promise<NonNullable<typeof peers>>) | undefined;
    let peerEnabled = false;
    let peerForeground = true;
    let releasePeerAuthorization: (() => void) | undefined;
    let peerTransition = Promise.resolve();
    const reconcilePeers = (): Promise<void> => {
      const apply = async () => {
        if (peerEnabled && peerForeground && openPeers) {
          peers ??= await openPeers();
          releasePeerAuthorization = peers.releaseAuthorization;
        } else {
          if (peers) await peers.close({ preserveAuthorization: peerEnabled });
          peers = undefined;
          if (!peerEnabled) {
            releasePeerAuthorization?.();
            releasePeerAuthorization = undefined;
          }
        }
      };
      peerTransition = peerTransition.then(apply, apply);
      return peerTransition;
    };
    let driver: MobileSqliteDriver | undefined;
    let realmStandard: RealmStandardHandle | undefined;
    let owners: LocalOwnerStore | undefined;
    let sessionStores: TrustedSessionStores | undefined;
    let chatServices: TrustedChatServices | undefined;
    let resultTransfers: ReturnType<typeof createTrustedResultTransfers> | undefined;
    let businessComposition: Composition | undefined;
    let deviceBundleAdmission: DeviceBundleAdmission | undefined;
    let pluginComponents: import('@keeco/agent-runtime/portable').ExecutionBindingAuthorityDeps['components'];
    let pluginRegistry: Awaited<ReturnType<typeof openTrustedPluginRegistry>> | undefined;
    let businessContext: Context | undefined;
    let todoReminders: ReturnType<typeof openTrustedTodoReminders> | undefined;
    let deviceExecution: Awaited<ReturnType<typeof openTrustedDeviceExecution>> | undefined;
    let office: Awaited<ReturnType<typeof openTrustedOffice>> | undefined;
    let memory: Awaited<ReturnType<typeof openTrustedMemory>> | undefined;
    let meetings: Awaited<ReturnType<typeof registerTrustedMeetings>> | undefined;
    let speech: Awaited<ReturnType<typeof openTrustedSpeech>> | undefined;
    let device: ReturnType<typeof openTrustedDevice> | undefined;
    let attachments: Awaited<ReturnType<typeof openTrustedAttachments>> | undefined;
    let sockets: ReturnType<typeof mobileSocketDialer> | undefined;
    let connectionServices: TrustedAccountConnectionServices | undefined;
    let enterpriseFlow: TrustedAccountConnectionServices['flow'] | undefined;
    let sessionToken: string | null = null;
    let bootstrapped = false;
    let bootstrapInFlight: Promise<TrustedOwnerDisplay> | null = null;

    const releaseHostedServices = async (): Promise<void> => {
      device?.bindOwnerSession();
      await todoReminders?.close();
      todoReminders = undefined;
      // Abort admission first; the shared Harness still needs timers and I/O
      // while its effects drain. Never release a tool's owner under that drain.
      resultTransfers?.dispose();
      resultTransfers = undefined;
      chatServices?.fence();
      await chatServices?.quiesce();
      peerEnabled = false;
      await reconcilePeers();
      openPeers = undefined;
      await office?.close();
      office = undefined;
      await deviceExecution?.close();
      deviceExecution = undefined;
      await businessComposition?.dispose();
      businessComposition = undefined;
      deviceBundleAdmission = undefined;
      pluginComponents = undefined;
      pluginRegistry = undefined;
      memory = undefined;
      meetings = undefined;
      await speech?.dispose();
      speech = undefined;
      sockets?.close();
      sockets = undefined;
      device?.close();
      device = undefined;
      await attachments?.dispose();
      attachments = undefined;
      realmStandard?.dispose();
      realmStandard = undefined;
    };

    const requireOwners = (): LocalOwnerStore => {
      if (!owners) {
        throw new TrustedEntryFailure(
          'trusted_not_initialized',
          'the trusted identity authority is not initialized'
        );
      }
      return owners;
    };

    const ownerScope = (owner: LocalOwner): TrustedLocalOwnerView['scope'] => ({
      userId: owner.userId,
      tenantId: owner.tenantId,
      status: 'active'
    });

    const ownerDisplay = async (owner: LocalOwner): Promise<TrustedOwnerDisplay> => ({
      ...(await requireOwners().view(owner)),
      scope: ownerScope(owner)
    });

    const resolveOwner = async (): Promise<LocalOwner | null> => {
      const token = sessionToken;
      let principal: Awaited<ReturnType<LocalOwnerStore['resolve']>> = null;
      try {
        if (token) principal = await requireOwners().resolve(token);
      } finally {
        // The system picker can read while the UI is suspended. Bind its lease
        // to the trusted session expiry and revoke immediately on failed lookup.
        if (token && token === sessionToken)
          device?.bindOwnerSession(principal?.owner.ownerId, principal?.session.expiresAt);
      }
      if (token !== sessionToken) return null;
      // Keep the prior token in the trusted realm for the foreground renewal proof.
      return principal?.owner ?? null;
    };

    const resolveCurrent = async (): Promise<TrustedLocalOwnerView | null> => {
      const owner = await resolveOwner();
      if (!owner) return null;
      const { kind, ownerId, deviceId, deviceName } = owner;
      return { kind, ownerId, deviceId, deviceName, scope: ownerScope(owner) };
    };

    const resumeOwnerServices = async () => {
      peerForeground = true;
      try {
        await reconcilePeers();
        await deviceExecution?.resume();
        office?.resume();
        chatServices?.resume();
      } catch (error) {
        peerForeground = false;
        await reconcilePeers();
        throw error;
      }
    };

    const bootstrap: TrustedEntryHandler = async (payload) => {
      const accepted = readBootstrapPayload(payload);
      if (accepted === null) {
        throw new TrustedEntryFailure(
          'trusted_payload_invalid',
          'the entry payload does not match its allowed shape'
        );
      }
      if (bootstrapInFlight !== null) {
        // Concurrent bootstrap: JOIN the one in-flight attempt — a second
        // bootstrap would race the singleton and mint two sessions.
        return bootstrapInFlight;
      }
      if (bootstrapped) {
        // Once per engine instance: revalidate, never silently re-login.
        const current = await resolveOwner();
        if (current === null) {
          throw new TrustedEntryFailure(
            'trusted_entry_failed',
            'the local host session is no longer active on this engine instance'
          );
        }
        return ownerDisplay(current);
      }
      const attempt = (async (): Promise<TrustedOwnerDisplay> => {
        try {
          const login = await requireOwners().bootstrap(
            mobileLocalOwnerMetadata(
              accepted.userAgent === null ? {} : { userAgent: accepted.userAgent }
            )
          );
          sessionToken = login.token; // stays in the trusted closure
          await pluginRegistry?.initialize('starmap').catch(() => {});
          await pluginRegistry?.initialize('system-one').catch(() => {});
          await device?.restorePersonalSessions();
          const view = await ownerDisplay(login.owner);
          // A cold launch may have suspended and resumed before it had an
          // owner. Only this successful login can reopen those services.
          if (!peerForeground) await resumeOwnerServices();
          return view;
        } catch {
          sessionToken = null;
          device?.bindOwnerSession();
          throw new TrustedEntryFailure('trusted_entry_failed', 'the local owner bootstrap failed');
        }
      })();
      bootstrapInFlight = attempt;
      try {
        const view = await attempt;
        bootstrapped = true;
        // A live owner exists: arm the execution lane's interval/first kick
        // NOW (restart reconciliation starts with the session, never before).
        chatServices?.begin();
        void todoReminders?.start();
        return view;
      } finally {
        bootstrapInFlight = null;
      }
    };

    const current: TrustedEntryHandler = async (payload) => {
      if (payload !== null && payload !== undefined) {
        throw new TrustedEntryFailure(
          'trusted_payload_invalid',
          'the entry payload does not match its allowed shape'
        );
      }
      const owner = await resolveOwner();
      return owner ? ownerDisplay(owner) : null;
    };

    const entries = new Map<string, TrustedEntryHandler>([
      ['owner.bootstrap', bootstrap],
      ['owner.current', current]
    ]);

    return createTrustedEngineCore({
      host,
      entries,
      resultTransport: {
        begin: async (entry, payload, callId) => {
          await resultTransfers?.transport.begin(entry, payload, callId);
        },
        prepare: async (callId, result) =>
          resultTransfers ? resultTransfers.transport.prepare(callId, result) : result,
        releaseCall: (callId) => {
          resultTransfers?.transport.releaseCall(callId);
        },
        finishCall: (callId) => {
          resultTransfers?.transport.finishCall(callId);
        },
        invalidate: () => {
          resultTransfers?.transport.invalidate();
        }
      },
      hooks: {
        async onInitialize(payload: TrustedInitializePayload): Promise<void> {
          const facilities = payload.facilities;
          // Native CSPRNG for uuid's id minting: install the facility-backed
          // getRandomValues as the realm crypto ONLY when the realm has none
          // (a native-provided crypto is never clobbered). uuid resolves
          // `crypto.getRandomValues` lazily on first use, i.e. after this.
          const realm = globalThis as {
            crypto?: { getRandomValues?: unknown };
          };
          if (realm.crypto === undefined || typeof realm.crypto.getRandomValues !== 'function') {
            realm.crypto = {
              getRandomValues: (bytes: Uint8Array): Uint8Array =>
                facilities.crypto.getRandomValues(bytes)
            };
          }
          // Pure value semantics require no network/timer authority. Offline
          // account/session reads use the same bounded faithful clone as full hosts.
          if (typeof structuredClone !== 'function') globalThis.structuredClone = cloneRealmValue;
          installRealmTextDecoder();
          // Phase 5d realm standards: when the host injects the async event
          // pump with the http/timers facilities, the standard surface
          // (fetch/Response streams, AbortController, FormData,
          // structuredClone, the timer family) is installed over them BEFORE
          // any store or service opens — the execution lane composes against
          // a realm whose globals already exist or honestly never will.
          if (facilities.http && facilities.timers && facilities.async) {
            realmStandard = installRealmStandardFacilities({
              http: facilities.http,
              timers: facilities.timers,
              async: facilities.async
            });
          }
          // Fail-closed takeover: everything acquired here is released on
          // any failure. The raw binding's lifecycle is OURS until the
          // driver has successfully taken it over: an open failure is
          // redacted here too, and if the driver could not release the
          // binding either, the native release is retried once before the
          // redacted error crosses. If the RELEASE itself fails after a
          // successful open, the driver reference is kept so the engine's
          // close retry can release it — a failed cleanup never swallows
          // the handle.
          let opened: MobileSqliteDriver;
          try {
            opened = MobileSqliteDriver.open(facilities.sqlite, {
              sha256Hex: (text) => facilities.crypto.sha256Hex(text),
              createAsyncContext: createPortableRuntimeAsyncContext
            });
          } catch (openError) {
            let released = openError instanceof MobileSqliteOpenError && !openError.bindingRetained;
            if (!released) {
              try {
                facilities.sqlite.close();
                released = true;
              } catch {
                released = false;
              }
            }
            // Redacted: the raw native error never crosses the ABI — only
            // this fixed outcome does, with the honest release disposition.
            throw new TrustedEntryFailure(
              'trusted_facility_invalid',
              released
                ? 'initialization failed and every acquired resource was released'
                : 'initialization failed; resource release failed and the native binding is retained for the host to retry'
            );
          }
          let initializeStep = 'identity';
          try {
            if (!facilities.secrets || !hasAadSecretsFace(facilities.secrets))
              throw new TrustedEntryFailure(
                'trusted_facility_invalid',
                'device key storage is unavailable'
              );
            owners = await openMobileLocalIdentity(opened, {
              sealer: new MobileSecretsOutboundSealer(facilities.secrets),
              openLegacyProviderSecret: (reference) => facilities.secrets!.open(reference),
              deviceName: 'KeeCo mobile',
              sessionTtlMs: payload.settings.sessionTtlMs,
              rememberMeTtlMs: payload.settings.rememberMeTtlMs,
              crypto: {
                sha256Hex: (text) => facilities.crypto.sha256Hex(text),
                randomUrlSafeToken: () => facilities.crypto.randomUrlSafeToken()
              },
              // The native clock drives identity's expiry decisions.
              now: () => new Date(facilities.clock.now())
            });
            driver = opened;
            // Phase 5b durable slice: the conversation stores open on the
            // SAME driver, after identity has claimed it. Any failure here
            // takes the same fail-closed path as identity's own open — the
            // stores' Node seams are installed from the SAME native crypto
            // facility identity uses.
            sessionStores = await openTrustedSessionStores(
              opened,
              {
                sha256Hex: (text) => facilities.crypto.sha256Hex(text),
                now: () => facilities.clock.now(),
                // Provider-key sealing AND opening (absent on hosts without
                // the facility: model.provider.save then refuses keys typed,
                // and saved credentials read 'unavailable'). open returns
                // null ONLY for a ref that names nothing stored; native
                // corrupt/tag-fail/locked failures throw typed errors.
                ...(facilities.secrets
                  ? {
                      sealSecret: (plaintext: string, aad?: Uint8Array) => {
                        if (!aad) return facilities.secrets!.seal(plaintext);
                        if (!facilities.secrets!.sealAad)
                          throw new Error('Bound credential storage unavailable');
                        return facilities.secrets!.sealAad(plaintext, decodeUtf8Bytes(aad));
                      },
                      openSecret: (ref: string, aad?: Uint8Array) => {
                        if (!aad) return facilities.secrets!.open(ref);
                        if (!facilities.secrets!.openAad)
                          throw new Error('Bound credential storage unavailable');
                        return facilities.secrets!.openAad(ref, decodeUtf8Bytes(aad));
                      }
                    }
                  : {})
              },
              async (tenantId, userId) => {
                // Only the LIVE account's owner may resolve to its
                // ownerId — the identity authority decides, never a
                // caller-supplied pair.
                const live = await resolveCurrent();
                if (
                  live !== null &&
                  live.scope !== null &&
                  live.scope.tenantId === tenantId &&
                  live.scope.userId === userId
                ) {
                  return live.ownerId;
                }
                return null;
              }
            );
            const requireSessionStores = (): TrustedSessionStores => {
              if (!sessionStores) {
                throw new TrustedEntryFailure(
                  'trusted_not_initialized',
                  'the trusted session stores are not initialized'
                );
              }
              return sessionStores;
            };
            const sessionContext = () =>
              mobileSessionContext(
                requireSessionStores(),
                resolveCurrent,
                () => facilities.clock.now(),
                () => (pluginRegistry ? chatServices?.permissions : undefined)
              );
            for (const [name, handler] of buildTrustedSessionEntries(
              requireSessionStores,
              resolveCurrent,
              sessionContext
            )) {
              entries.set(name, handler);
            }
            // Phase 5d enterprise connection lane: the SAME account-connection
            // owners the desktop composes (DeviceTrustStore +
            // AccountConnections + the shared device-authorization flow)
            // on the SAME driver, with the AAD secrets face adapting to the
            // OutboundCredentialSealer contract. Opened BEFORE the chat
            // services: the execution lane's enterprise model federation is
            // composed over these SAME links/credentials (LocalConnectedModels
            // in trusted-chat-entries), so a host that opened them must hand
            // the live owners to the chat composition, not a later null.
            // Opened ONLY when the host injected that face — without it there
            // is no honest enterprise credential path, and both the connection
            // entries and the enterprise model lane stay absent (the transport
            // answers its typed unavailability) instead of degrading to a
            // binding-less seal. Pending handoffs live in the flow's memory
            // and die with this engine instance (a restart abandons them
            // safely); nothing here holds a resource the driver close does not
            // already release.
            if (facilities.secrets && hasAadSecretsFace(facilities.secrets)) {
              connectionServices = await openTrustedAccountConnections(opened, facilities.secrets, {
                deviceName: 'KeeCo 移动应用',
                userAgent: 'KeeCo Mobile',
                newDeviceKey: () => facilities.crypto.randomUrlSafeToken(),
                crypto: {
                  sha256Hex: (text) => facilities.crypto.sha256Hex(text),
                  randomUrlSafeToken: () => facilities.crypto.randomUrlSafeToken()
                },
                now: () => new Date(facilities.clock.now())
              });
            }
            // Phase 5d chat execution slice: the REAL SessionService +
            // LocalSessionAdmission AND the personal-local execution lane
            // (model target over the catalog credentials, binding authority,
            // AgentRunService, session execution port, single-flight session
            // loop, preview hub) on the same driver/stores, after the
            // sessions domain and agent_runs schema exist (the same order the
            // desktop personal-local composition uses). The run service
            // composes lazily over the LIVE owner — see trusted-chat-entries —
            // and the enterprise connection owners (when the lane above
            // opened) ride the SAME composition: connected models federate
            // through the SAME links/credentials with NO personal provider
            // key, while a host without the lane composes personal-local only.
            entries.set('account.todos', async (raw) => {
              if (!connectionServices)
                return {
                  ok: false,
                  status: 503,
                  code: 'account_todo_unavailable',
                  message: '账号连接暂不可用。'
                };
              if (!mobileAccountTodoSchema.safeParse(raw).success)
                return { ok: false, status: 400, code: 'todo_invalid', message: '待办请求无效。' };
              return requestAccountTodos(
                {
                  ...connectionServices,
                  owner: async () => (await resolveCurrent())?.ownerId ?? null
                },
                raw
              );
            });
            const enterpriseConnections = connectionServices
              ? {
                  links: connectionServices.links,
                  credentials: connectionServices.credentials
                }
              : null;
            if (facilities.socket) sockets = mobileSocketDialer(facilities.socket);
            let documents: SqliteDocumentStore | undefined;
            let fileDirectory: ReturnType<typeof buildTrustedFilesEntries> | undefined;
            if (facilities.files) {
              const understand = async (
                actor: import('@keeco/document/portable').DocumentActor,
                id: string
              ) => {
                const reader = office;
                if (!reader || !pluginRegistry) throw new Error('office_unavailable');
                const use = await pluginRegistry.retain('documents');
                return use.run(() => reader.understandAttachment(actor, id));
              };
              attachments = await openTrustedAttachments(
                opened,
                facilities.files,
                resolveCurrent,
                () => facilities.clock.now(),
                understand
              );
              for (const [name, handler] of attachments.entries) entries.set(name, handler);
              documents = new SqliteDocumentStore(
                opened,
                new DocumentContentStore(attachments.documentObjects)
              );
              fileDirectory = buildTrustedFilesEntries(
                opened,
                documents,
                requireSessionStores().projects,
                resolveCurrent,
                () => (pluginRegistry ? chatServices?.permissions : undefined)
              );
              for (const [name, handler] of fileDirectory.entries) entries.set(name, handler);
            }
            const deviceOperations = readDeviceOperations(facilities.platform);
            if (facilities.device && attachments) {
              await applyDeviceDataSchema(opened, {
                scopes: deviceScopesTable,
                signals: deviceSignalsTable,
                cursors: deviceSignalCursorsTable,
                accesses: deviceAccessLogTable
              });
              device = openTrustedDevice(
                facilities.device,
                attachments,
                resolveCurrent,
                () => facilities.clock.now(),
                async (run, tool, input, callId) => {
                  if (
                    !chatServices ||
                    !(await requireSessionStores().runs.revalidateSessionRun(run.id)).ok
                  )
                    throw new Error('session_authorization_revoked');
                  await chatServices.permissions.assertCall(run, tool, input, callId);
                  return (
                    !!callId &&
                    (await chatServices.permissions.approvedByPerson(run, tool, input, callId))
                  );
                },
                (action, expected) => {
                  if (!deviceBundleAdmission) throw new Error('device_plugin_unavailable');
                  return deviceBundleAdmission(action, expected);
                },
                deviceOperations,
                async (run, access) => {
                  await requireSessionStores().runs.appendEvent(
                    run.id,
                    { type: 'device.access', payload: access },
                    new Date(facilities.clock.now())
                  );
                },
                {
                  scopes: new DeviceScopeStore(sqliteEngine(opened)),
                  signals: new DeviceSignalStore(sqliteEngine(opened)),
                  accesses: new DeviceAccessLog(sqliteEngine(opened)),
                  ...(facilities.platform ? { platform: facilities.platform } : {}),
                  async uiAvailability() {
                    if (!pluginRegistry) throw new Error('device_plugin_unavailable');
                    return pluginRegistry.uiAvailability();
                  },
                  async recordOperation(runId, operation, at) {
                    await requireSessionStores().runs.appendEvent(
                      runId,
                      { type: 'device.operation', payload: operation },
                      at
                    );
                  },
                  async arrived(owner, count) {
                    await new NotificationService(
                      new SqlNotificationStore(sqliteEngine(opened))
                    ).create({
                      tenantId: owner.tenantId,
                      userId: owner.userId,
                      title: '手机上有新内容',
                      body: `你订阅的短信、来电或通知新到了 ${count} 条，可以在会话里让智能体查看。`,
                      level: 'info',
                      actionLabel: '打开会话',
                      actionRoute: '/',
                      sourceKey: `device-signals:${facilities.clock.now()}`
                    });
                  }
                }
              );
              for (const [name, handler] of device.entries) entries.set(name, handler);
            }
            // Identity-only hosts may omit the standard runtime facilities. Keep
            // account/session data usable, but never create unmanaged business owners.
            if (
              typeof structuredClone === 'function' &&
              typeof setTimeout === 'function' &&
              typeof clearTimeout === 'function'
            ) {
              businessContext = new Context();
              businessComposition = openComposition(businessContext, mobileProfile);
              if (
                attachments &&
                documents &&
                supportsHostPlatform(
                  await readHostBundle('documents', { deferFileDecoding: true }),
                  facilities.platform ?? 'mobile'
                )
              ) {
                installMobileOfficeFacilities(facilities.device);
                office = await openTrustedOffice({
                  context: businessContext,
                  composition: businessComposition,
                  driver: opened,
                  attachments,
                  documents,
                  resolve: resolveCurrent
                });
                for (const [name, handler] of office.entries) entries.set(name, handler);
              }
              memory = await openTrustedMemory({
                composition: businessComposition,
                driver: opened,
                stores: requireSessionStores(),
                resolveCurrent,
                permissions: () => chatServices?.permissions ?? null,
                calls: () => chatServices?.memoryCalls,
                selection: () => chatServices?.memorySelection
              });
              for (const [name, handler] of memory.entries) entries.set(name, handler);
            }
            const uiSnapshot = createUIPluginStateReader(
              facilities.crypto.randomUrlSafeToken(),
              () => businessComposition?.snapshot() ?? []
            );
            entries.set(
              'runtime.ui.snapshot',
              trustedRouteEntry<UIPluginStateRouteContext>(uiPluginStateRoute, {
                payload: z
                  .null()
                  .optional()
                  .transform(() => ({})),
                invalid: refused(new RouteError(400, 'invalid_request', 'Invalid request.')),
                failure(error) {
                  throw error;
                },
                async context() {
                  if (!(await resolveCurrent()))
                    throw new RouteError(
                      401,
                      'authentication_required',
                      'Authentication required.'
                    );
                  return {
                    snapshot: uiSnapshot,
                    async host(bindings) {
                      if (bindings.length > 0) {
                        if (!pluginRegistry) throw new Error('plugin_registry_unavailable');
                        await pluginRegistry.filterUI(bindings);
                      }
                      return undefined;
                    }
                  };
                }
              })
            );

            let feishu: Awaited<ReturnType<typeof openTrustedFeishu>> | undefined;
            const feishuSecrets =
              realmStandard && facilities.secrets && hasAadSecretsFace(facilities.secrets)
                ? facilities.secrets
                : undefined;
            chatServices = await openTrustedChatServices(
              opened,
              requireSessionStores(),
              resolveCurrent,
              () => facilities.clock.now(),
              enterpriseConnections,
              () => meetings?.service ?? null,
              sockets ? (url, key) => dialSpeechRelay(sockets!.dial, url, key) : undefined,
              {
                ...(memory ? { memory: memory.provider } : {}),
                ...(facilities.sessionChanged
                  ? { sessionChanged: (preview: boolean) => facilities.sessionChanged!(preview) }
                  : {}),
                sessionContext,
                async withSessions(task) {
                  if (!pluginRegistry) return task();
                  return (await pluginRegistry.retain('sessions')).run(task);
                },
                components: {
                  resolveAll: (principal, tools) => {
                    if (!pluginComponents?.resolveAll) throw new Error('plugin_host_unavailable');
                    return pluginComponents.resolveAll(principal, tools);
                  },
                  resolve: (principal, tool) => {
                    if (!pluginComponents) throw new Error('plugin_host_unavailable');
                    return pluginComponents.resolve(principal, tool);
                  },
                  revalidate: (principal, tool) => {
                    if (!pluginComponents) throw new Error('plugin_host_unavailable');
                    return pluginComponents.revalidate(principal, tool);
                  },
                  withCommitGuard: (principal, tools, task) => {
                    if (!pluginComponents) throw new Error('plugin_host_unavailable');
                    return pluginComponents.withCommitGuard(principal, tools, task);
                  }
                },
                ...(attachments
                  ? {
                      readMedia: attachments.readMedia,
                      sessionAttachments: attachments.attachments,
                      ...(office ? { understandAttachment: attachments.understand } : {})
                    }
                  : {}),
                deviceTools: [
                  ...(device?.tools ?? []),
                  ...(office?.tools ?? []),
                  ...(businessComposition && feishuSecrets && attachments
                    ? feishuChatTools(
                        async (command) => {
                          if (!feishu) throw new Error('feishu_unavailable');
                          return feishu.invoke(command);
                        },
                        () => facilities.clock.now(),
                        async (command) => {
                          if (!feishu) throw new Error('feishu_unavailable');
                          return feishu.query(command);
                        }
                      )
                    : [])
                ],
                ...(device ? { assertDeviceReadback: device.assertReadback } : {}),
                ...(facilities.async?.fail
                  ? { onUnhandledRejection: () => facilities.async!.fail!('unhandled_rejection') }
                  : {})
              }
            );
            const localOwner = await requireOwners().ensure();
            if (businessComposition) {
              const plugins = await openTrustedPluginRegistry({
                ...(facilities.platform ? { platform: facilities.platform } : {}),
                driver: opened,
                runs: requireSessionStores().runs,
                permissions: chatServices.permissions,
                ...(fileDirectory ? { filesOwnerId: localOwner.ownerId } : {}),
                resolve: resolveCurrent,
                composition: businessComposition,
                ...(businessContext ? { context: businessContext } : {}),
                ...(attachments ? { artifacts: attachments.artifacts } : {})
              });
              pluginComponents = plugins.components;
              pluginRegistry = plugins;
              for (const domain of ['sessions', 'projects'] as const) {
                await plugins.register(domain, {
                  destination: '本机会话与项目',
                  active: () => Boolean(sessionStores && businessContext),
                  async probe() {
                    if (!sessionStores) throw new Error('session_storage_unavailable');
                  }
                });
              }
              if (office)
                await plugins.register('documents', {
                  mounted: true,
                  capabilities: office.tools.map((tool) => tool.id),
                  destination: '本机文档',
                  active: () => Boolean(office && businessContext),
                  async probe() {
                    if (!businessContext?.get('office')) throw new Error('office_host_unavailable');
                  }
                });
              for (const [name, handler] of plugins.entries) entries.set(name, handler);
              if (facilities.device && device)
                deviceBundleAdmission = await registerDeviceBundles(
                  plugins,
                  facilities.device,
                  () => Boolean(device && businessContext),
                  deviceOperations,
                  () => device?.bindProviderSession(),
                  () => device?.revokeDownloads(),
                  (kind, enabled) => device?.setPersonalSession(kind, enabled),
                  () => device?.revokeFolders(),
                  (source) => device?.revokeSignals(source),
                  (domain, enabled) => device?.setHandoffSession(domain, enabled)
                );
              if (feishuSecrets && plugins.supports('feishu')) {
                feishu = await openTrustedFeishu({
                  driver: opened,
                  plugins,
                  secrets: feishuSecrets,
                  now: () => facilities.clock.now(),
                  active: () => Boolean(businessContext && realmStandard)
                });
                entries.set('feishu.personal', feishu.invoke);
              }
              const todos = await openTrustedTodos({
                driver: opened,
                resolve: resolveCurrent,
                permissions: chatServices.permissions,
                plugins,
                active: () => Boolean(businessContext)
              });
              for (const [name, handler] of todos.entries) entries.set(name, handler);
              const personal = await openTrustedPersonalApplications({
                driver: opened,
                resolve: resolveCurrent,
                permissions: chatServices.permissions,
                plugins,
                active: () => Boolean(businessContext)
              });
              for (const [name, handler] of personal.entries) entries.set(name, handler);
              todoReminders = openTrustedTodoReminders(todos, facilities.reminders);
              const reminders = todoReminders;
              entries.set('todo.capabilities', async () => reminders.capabilities());
              entries.set('todo.reminders.request', async () => reminders.request());
              entries.set('todo.reminders.open', async () => reminders.opened());
              for (const name of ['todo.create', 'todo.update', 'todo.delete']) {
                const handler = entries.get(name)!;
                entries.set(name, async (raw) => {
                  const result = await handler(raw);
                  await reminders.tick();
                  return result;
                });
              }
              if (facilities.deviceExecution && businessContext && plugins.supports('computer')) {
                // Identity creation remains with the original trusted owner authority.
                await requireOwners().ensure();
                let active = true;
                deviceExecution = await openTrustedDeviceExecution({
                  driver: opened,
                  plugins,
                  resolve: resolveCurrent,
                  facility: facilities.deviceExecution,
                  registerDeviceCapabilities: chatServices.registerDeviceCapabilities,
                  randomToken: () => facilities.crypto.randomUrlSafeToken(),
                  active: () => active,
                  publishFrame: (owner, frame, source, authorize) => {
                    if (!attachments) throw new Error('device_attachment_owner_unavailable');
                    return attachments.publishDeviceFrame(owner.ownerId, frame, source, authorize);
                  },
                  validateObservation: async (owner, observation) => {
                    if (!attachments) throw new Error('device_attachment_owner_unavailable');
                    for (const part of observation.parts) {
                      if (part.mode !== 'image') throw new Error('device_observation_unsupported');
                      const metadata = await attachments.attachments.metadata(
                        { tenantId: owner.scope.tenantId, userId: owner.scope.userId },
                        part.attachmentRef
                      );
                      if (
                        metadata.sizeBytes !== part.byteSize ||
                        metadata.mediaType !== part.mimeType
                      )
                        throw new Error('device_attachment_mismatch');
                    }
                  }
                });
                const owned = deviceExecution;
                businessContext.plugin({
                  name: 'keeco-device-execution',
                  apply(ctx) {
                    ctx.effect(
                      () => () => {
                        active = false;
                        return owned.close().then(() => undefined);
                      },
                      'keeco-device-execution'
                    );
                  }
                });
                for (const [name, handler] of owned.entries) entries.set(name, handler);
              }
            }
            resultTransfers = createTrustedResultTransfers({
              now: () => facilities.clock.now(),
              authorize: async (entry, payload) => {
                const authorize =
                  (await chatServices?.authorizeResultTransfer(entry, payload)) ??
                  (await memory?.authorizeResultTransfer(entry, payload)) ??
                  (await office?.authorizeResultTransfer(entry, payload)) ??
                  (await pluginRegistry?.authorizeResultTransfer(entry, payload)) ??
                  null;
                if (!authorize) return null;
                const domain =
                  entry.startsWith('session.') || entry === 'run.approvals'
                    ? 'sessions'
                    : entry === 'office.read'
                      ? 'documents'
                      : null;
                const retained =
                  domain && pluginRegistry ? await pluginRegistry.retain(domain) : null;
                return async () => {
                  await retained?.check();
                  await authorize();
                };
              }
            });
            for (const [name, handler] of resultTransfers.entries) entries.set(name, handler);
            if (businessComposition && pluginRegistry?.supports('meeting')) {
              meetings = await registerTrustedMeetings(
                businessComposition,
                opened,
                requireSessionStores(),
                chatServices,
                resolveCurrent,
                attachments?.attachments
              );
              await pluginRegistry!.register('meeting', {
                mounted: true,
                capabilities: Object.values(meetingTools),
                destination: '本机会议',
                active: () => Boolean(meetings && businessContext),
                async probe() {
                  if (!meetings?.service.available) throw new Error('meeting_host_unavailable');
                }
              });
            }
            if (sockets && facilities.secrets && hasAadSecretsFace(facilities.secrets)) {
              speech = await openTrustedSpeech({
                driver: opened,
                resolveCurrent,
                secrets: facilities.secrets,
                nativeDial: sockets.dial,
                ...(chatServices.connectedModels
                  ? { connectedModels: chatServices.connectedModels }
                  : {})
              });
              for (const [name, handler] of speech.entries) entries.set(name, handler);
            }
            for (const [name, handler] of meetings?.entries ?? []) entries.set(name, handler);
            const requireChatServices = (): TrustedChatServices => {
              if (!chatServices) {
                throw new TrustedEntryFailure(
                  'trusted_not_initialized',
                  'the trusted chat services are not initialized'
                );
              }
              return chatServices;
            };
            for (const [name, handler] of buildTrustedNavigationEntries(
              requireSessionStores,
              resolveCurrent,
              pluginRegistry,
              fileDirectory?.search,
              office ? fileDirectory?.listProjectMaterials : undefined,
              pluginRegistry ? chatServices.permissions : undefined
            )) {
              entries.set(name, handler);
            }
            const ownerAuthority = await openSqliteAuthorityCeilingSource(opened, {
              now: () => new Date(facilities.clock.now())
            });
            for (const [name, handler] of buildTrustedChatEntries(
              requireChatServices,
              resolveCurrent,
              'personal',
              pluginRegistry,
              async () => {
                const owner = await resolveCurrent();
                if (!owner)
                  throw new TrustedEntryFailure('trusted_entry_failed', 'local owner unavailable');
                const result = await ownerAuthority.ceiling({
                  subject: { kind: 'local-owner', ownerId: owner.ownerId },
                  workspaceId: 'personal'
                });
                if (!result.ok)
                  throw new TrustedEntryFailure('trusted_entry_failed', result.message);
                return result.facts;
              }
            )) {
              entries.set(name, handler);
            }
            // Phase 5d authorized-model round: `model.catalog` /
            // `model.default.get` / `model.default.save` plus the moved
            // `runtime.modes` / `agent.catalog`, over the SAME chat stores and
            // the SAME connected-models registrar the execution lane above
            // composed (no second model owner). Registered AFTER the chat
            // entries: these handlers read the composition, so a service-less
            // realm can never answer a model question.
            for (const [name, handler] of buildTrustedModelEntries(
              requireChatServices,
              resolveCurrent
            )) {
              entries.set(name, handler);
            }
            if (
              pluginRegistry &&
              facilities.peer &&
              facilities.http &&
              facilities.timers &&
              facilities.async &&
              facilities.secrets &&
              hasAadSecretsFace(facilities.secrets)
            ) {
              const peerFacilities = { ...facilities, peer: facilities.peer };
              const peerSecrets = facilities.secrets;
              const peerChat = chatServices;
              openPeers = () =>
                openTrustedPeers({
                  db: opened,
                  facilities: peerFacilities,
                  secrets: peerSecrets,
                  chat: peerChat,
                  resolve: resolveCurrent,
                  token: () => sessionToken,
                  ...(connectionServices ? { connections: connectionServices } : {}),
                  ...(facilities.socket ? { sockets: facilities.socket } : {})
                });
              initializeStep = 'account-connection';
              entries.set('peer.command', (payload) =>
                peers
                  ? peers.command(payload)
                  : Promise.resolve({
                      ok: false,
                      status: 503,
                      code: 'peer_service_unavailable',
                      message: '设备连接不可用'
                    })
              );
            }
            if (connectionServices && pluginRegistry) {
              for (const [name, handler] of buildTrustedAccountConnectionEntries(
                opened,
                () => {
                  if (!connectionServices || !enterpriseFlow) {
                    throw new TrustedEntryFailure(
                      'trusted_not_initialized',
                      'the account connection lane is not initialized'
                    );
                  }
                  return {
                    links: connectionServices.links,
                    credentials: connectionServices.credentials,
                    flow: enterpriseFlow
                  };
                },
                resolveCurrent
              )) {
                entries.set(name, handler);
              }
            }
            // Human operations and Agent tools enter the same installation owner.
            // Existing repositories continue to enforce content membership and policy.
            if (pluginRegistry) {
              const plugins = pluginRegistry;
              await plugins.register('system-one', {
                destination: '本机会话',
                active: () => Boolean(chatServices && businessContext),
                async probe() {
                  requireChatServices();
                },
                activate: () =>
                  requireChatServices().activateSystemOne(async () => {
                    await plugins.retain('system-one');
                    return true;
                  })
              });
              await plugins.register('starmap', {
                active: () => Boolean(businessContext),
                probe: async () => {},
                activate: async (ctx) => {
                  const controller = new AbortController();
                  const release = async () => {
                    controller.abort();
                    enterpriseFlow = undefined;
                    peerEnabled = false;
                    await reconcilePeers();
                  };
                  try {
                    if (connectionServices) {
                      enterpriseFlow = connectionServices.createFlow(controller.signal);
                      ctx.provide('enterpriseLink', enterpriseFlow);
                    }
                    peerEnabled = !!openPeers;
                    await reconcilePeers();
                    return release;
                  } catch (error) {
                    await release();
                    throw error;
                  }
                },
                destination: starmapPath
              });
              entries.set('starmap.groups', await openTrustedStarmapGroups(opened, resolveCurrent));
              for (const [name, handler] of entries) {
                // Search and input submission retain their plugins through background delivery.
                if (name === 'session.search' || name === 'session.input.submit') continue;
                const domain =
                  name.startsWith('account.connection.') ||
                  name === 'account.resources' ||
                  name === 'starmap.groups' ||
                  name === 'peer.command'
                    ? 'starmap'
                    : name.startsWith('session.') || name.startsWith('workspace.files.')
                      ? 'sessions'
                      : name.startsWith('project.')
                        ? 'projects'
                        : name.startsWith('meeting.')
                          ? 'meeting'
                          : name === 'office.read'
                            ? 'documents'
                            : null;
                if (!domain) continue;
                entries.set(name, plugins.guardEntry(domain, handler));
              }
            }
          } catch (error) {
            driver ??= opened;
            let released = false;
            try {
              await releaseHostedServices();
              await opened.close();
              if (driver === opened) driver = undefined;
              owners = undefined;
              sessionStores = undefined;
              chatServices = undefined;
              connectionServices = undefined;
              released = true;
            } catch {
              // Keep every unreleased owner reachable for onClose to retry.
            }
            if (
              released &&
              error instanceof Error &&
              error.message === 'local_owner_legacy_key_unverified'
            )
              throw new TrustedEntryFailure(
                'trusted_facility_invalid',
                'local_owner_legacy_key_unverified: unlock or restore the original device keyring and retry'
              );
            throw new TrustedEntryFailure(
              'trusted_facility_invalid',
              released
                ? `initialization failed at ${initializeStep} and every acquired resource was released`
                : 'initialization failed; resource release failed and the handle is retained for the close retry'
            );
          }
        },
        async onDeviceWindow(): Promise<void> {
          todoReminders?.suspend();
          office?.suspend();
          await chatServices?.suspend();
          peerForeground = false;
          await reconcilePeers();
        },
        async onSuspend(): Promise<void> {
          todoReminders?.suspend();
          await deviceExecution?.suspend();
          office?.suspend();
          await chatServices?.suspend();
          peerForeground = false;
          await reconcilePeers();
        },
        async onResume(): Promise<void> {
          if (sessionToken === null || !owners) return;
          try {
            const principal = await resolveOwner();
            if (!principal) {
              const renewed = await owners.renewExpiredSession(sessionToken);
              sessionToken = renewed?.token ?? null;
              if (!renewed) return;
              device?.bindOwnerSession(renewed.owner.ownerId, renewed.session.expiresAt);
            }
            await resumeOwnerServices();
            await todoReminders?.start();
          } catch {
            throw new TrustedEntryFailure(
              'trusted_entry_failed',
              'the session could not be revalidated on resume'
            );
          }
        },
        async onClose(): Promise<void> {
          try {
            if (bootstrapped && sessionToken) device?.detachPersonalSessions();
            await releaseHostedServices();
          } catch {
            throw new TrustedEntryFailure(
              'trusted_facility_invalid',
              'execution or resource release failed during close; remaining owners are retained and close may be retried'
            );
          }
          // Only drop identity and persistence ownership after all effects drain.
          owners = undefined;
          sessionStores = undefined;
          chatServices = undefined;
          connectionServices = undefined;
          sessionToken = null;
          if (driver) {
            const closing = driver;
            try {
              await closing.close();
            } catch {
              // Redacted: the raw native release error never crosses the
              // ABI; the handle is kept so an explicit close can retry it.
              throw new TrustedEntryFailure(
                'trusted_facility_invalid',
                'the native resource release failed; the handle is retained and close may be retried'
              );
            }
            if (driver === closing) driver = undefined;
          }
        }
      }
    });
  };
}

/**
 * The bundle's single value. Evaluating the bundle assigns it to
 * `globalThis.keecoTrusted` (the ONLY global it writes) — the IIFE build
 * keeps this side effect verbatim, so the evaluated global IS this object
 * (`abiVersion` / `install` / `utf8`), never a namespace wrapper.
 */
const keecoTrusted: KeeCoTrustedBundle = {
  abiVersion: '1.0',
  install: buildInstall(),
  // Facility-free UTF-8 probe (byte values, not Uint8Array, so hosts without
  // typed-array bridging can still verify the encoding boundary).
  utf8: {
    encode: (text: string): number[] => [...encodeUtf8(text)]
  }
};

(globalThis as { keecoTrusted?: KeeCoTrustedBundle }).keecoTrusted = keecoTrusted;
