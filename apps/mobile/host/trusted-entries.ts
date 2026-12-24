// Install pure language and URL standards before shared modules validate plugin manifests.
import './shared-utf8.js';
import './realm-url.js';
import 'core-js/modules/es.uint8-array.from-base64.js';
import 'core-js/modules/es.uint8-array.to-base64.js';
import '@formatjs/intl-getcanonicallocales/polyfill.js';
import { localRunLedger } from './local-run-ledger.js';
import { decodeUtf8Bytes } from '@keeco/contracts/utf8';
import { createPortableRuntimeAsyncContext } from '@keeco/harness/platform-portable';
import { registerDeviceBundles, type DeviceBundleAdmission } from './trusted-device-bundles.js';
import type {
  MobileDocumentReader,
  MobileBackground,
  MobileEntries,
  MobileNotifier
} from '@keeco/plugins/composition/bindings/mobile.host';
import { openTrustedBuiltin } from './trusted-builtin-plugin.js';
import {
  mobileEntryOwner,
  mobileFeature,
  mobileProfiles,
  openTrustedPluginRegistry,
  sessionStorageDomains
} from './trusted-plugin-registry.js';
import { readDeviceOperations } from './device-operations.js';
import { DeviceScopeStore, deviceScopesTable } from './device-scopes.js';
import {
  DeviceSignalStore,
  deviceSignalCursorsTable,
  deviceSignalsTable
} from './device-signals.js';
import { DeviceAccessLog, deviceAccessLogTable } from './device-access-log.js';
import { applyDeviceDataSchema } from '@keeco/local-schema';
import { sqliteEngine } from '@keeco/storage/driver';
import { prepareTrustedConnections } from './trusted-connections.js';
import { buildTrustedFilesEntries } from './trusted-files-entries.js';
import { DocumentContentStore, SqliteDocumentStore } from '@keeco/document/portable';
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
import { KernelHost } from '@keeco/plugin-platform/kernel';
import { serveKernelEntries } from './trusted-kernel.js';
import { openRuntimeServices } from './trusted-runtime.js';
import { RouteError } from '@keeco/contracts/host-route';
import { z } from 'zod';
import { refused, trustedRouteEntry } from './trusted-route-entry.js';
import { dialSpeechRelay } from '@keeco/asr/portable';
import { mobileSocketDialer } from './socket-platform.js';
import { openTrustedSpeech } from './trusted-speech-entries.js';
import { openTrustedAttachments } from './trusted-attachment-entries.js';
import { attachMobileWorkspaces } from './mobile-workspaces.js';
import { mobileOriginalAccess } from './mobile-originals.js';
import { openTrustedPeers } from './trusted-peer-entries.js';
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
import { buildTrustedModelEntries, trustedBuiltInAgent } from './trusted-model-entries.js';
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
    let bindWorkspaces: ReturnType<typeof attachMobileWorkspaces>;
    let chatServices: TrustedChatServices | undefined;
    let resultTransfers: ReturnType<typeof createTrustedResultTransfers> | undefined;
    let businessComposition: Composition | undefined;
    let deviceBundleAdmission: DeviceBundleAdmission | undefined;
    let pluginComponents: import('@keeco/agent-runtime/portable').ExecutionBindingAuthorityDeps['components'];
    let pluginRegistry: Awaited<ReturnType<typeof openTrustedPluginRegistry>> | undefined;
    let businessContext: Context | undefined;
    const background = new Set<MobileBackground>();
    let deviceExecution: Awaited<ReturnType<typeof openTrustedDeviceExecution>> | undefined;
    let documentReader: MobileDocumentReader | undefined;
    let runtimeServices: Awaited<ReturnType<typeof openRuntimeServices>> = [];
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
      for (const task of background) {
        await task.close();
        background.delete(task);
      }
      // Abort admission first; the shared Harness still needs timers and I/O
      // while its effects drain. Never release a tool's owner under that drain.
      resultTransfers?.dispose();
      resultTransfers = undefined;
      chatServices?.fence();
      await chatServices?.quiesce();
      peerEnabled = false;
      await reconcilePeers();
      openPeers = undefined;
      await documentReader?.close();
      documentReader = undefined;
      await deviceExecution?.close();
      deviceExecution = undefined;
      await businessComposition?.dispose();
      businessComposition = undefined;
      deviceBundleAdmission = undefined;
      pluginComponents = undefined;
      pluginRegistry = undefined;
      runtimeServices = [];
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
        documentReader?.resume();
        chatServices?.resume();
      } catch (error) {
        peerForeground = false;
        await reconcilePeers();
        throw error;
      }
    };

    const sessionProvider = mobileFeature('sessionStorage');
    const projectProvider = mobileFeature('projectStorage');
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
          await pluginRegistry?.bootstrap();
          await device?.restorePersonalSessions();
          if (pluginRegistry && chatServices && bindWorkspaces && projectProvider) {
            const bind = bindWorkspaces,
              permissions = chatServices.permissions;
            await pluginRegistry
              .retain(projectProvider.domain)
              .then((use) => use.run(() => bind(permissions)))
              .catch(() => {});
          }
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
        for (const task of background) void task.start();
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

    const contribute = (handlers: MobileEntries) => {
      for (const [name, handler] of handlers) {
        if (entries.has(name)) throw new Error('Duplicate mobile entry ' + name);
        entries.set(name, handler);
      }
    };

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
            if (facilities.files)
              bindWorkspaces = attachMobileWorkspaces(
                sessionStores.projects,
                facilities.files,
                resolveCurrent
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
            if (sessionProvider)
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
            const enterpriseConnections = connectionServices
              ? {
                  links: connectionServices.links,
                  credentials: connectionServices.credentials
                }
              : null;
            const accounts = enterpriseConnections && {
              ...enterpriseConnections,
              owner: async () => (await resolveCurrent())?.ownerId ?? null
            };
            let notify: MobileNotifier | undefined;
            for (const profile of mobileProfiles.values())
              if (profile.accountEntries) contribute(profile.accountEntries(accounts));
            if (facilities.socket) sockets = mobileSocketDialer(facilities.socket);
            const documentProvider = mobileFeature('documentReader');
            let documents: SqliteDocumentStore | undefined;
            let fileDirectory: ReturnType<typeof buildTrustedFilesEntries> | undefined;
            if (facilities.files) {
              const understand = async (
                actor: import('@keeco/document/portable').DocumentActor,
                id: string
              ) => {
                const reader = documentReader;
                if (!reader || !pluginRegistry || !documentProvider)
                  throw new Error('document_reader_unavailable');
                const use = await pluginRegistry.retain(documentProvider.domain);
                return use.run(() => reader.understandAttachment(actor, id));
              };
              attachments = await openTrustedAttachments(
                opened,
                facilities.files,
                resolveCurrent,
                () => facilities.clock.now(),
                understand,
                facilities.device
                  ? mobileOriginalAccess(
                      facilities.device,
                      resolveCurrent,
                      (action) => {
                        if (!deviceBundleAdmission) throw new Error('device_plugin_unavailable');
                        return deviceBundleAdmission(action);
                      },
                      () => {
                        const token = sessionToken;
                        return () => !!token && token === sessionToken;
                      }
                    )
                  : undefined,
                documentProvider?.feature.accepts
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
                    await notify?.(opened, {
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
            const kernel = new KernelHost(['tools', 'routes', 'notifications']);
            serveKernelEntries(kernel.routes, entries, resolveCurrent, () =>
              facilities.clock.now()
            );
            // Identity-only hosts may omit the standard runtime facilities. Keep
            // account/session data usable, but never create unmanaged business owners.
            if (
              typeof structuredClone === 'function' &&
              typeof setTimeout === 'function' &&
              typeof clearTimeout === 'function'
            ) {
              businessContext = new Context();
              businessComposition = openComposition(
                businessContext,
                mobileProfile,
                undefined,
                kernel.ports
              );
              if (
                attachments &&
                documents &&
                documentProvider &&
                supportsHostPlatform(
                  await readHostBundle(documentProvider.domain, { deferFileDecoding: true }),
                  facilities.platform ?? 'mobile'
                )
              ) {
                const device = facilities.device;
                documentReader = await documentProvider.feature.open({
                  ...(device ? { inspectImage: (json) => device.call('inspect-image', json) } : {}),
                  invalidPayload: (detail) =>
                    new TrustedEntryFailure('trusted_payload_invalid', detail),
                  context: businessContext,
                  composition: businessComposition,
                  driver: opened,
                  attachments,
                  documents,
                  resolve: resolveCurrent
                });
                contribute(documentReader.entries);
              }
              runtimeServices = await openRuntimeServices({
                composition: businessComposition,
                driver: opened,
                stores: requireSessionStores(),
                resolveCurrent,
                createAsyncContext: createPortableRuntimeAsyncContext,
                permissions: () => chatServices?.permissions ?? null,
                calls: () => chatServices?.memoryCalls,
                selection: () => chatServices?.memorySelection
              });
              for (const service of runtimeServices) contribute(service.entries);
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
                      if (!bindings.length) return undefined;
                      if (!pluginRegistry) throw new Error('plugin_registry_unavailable');
                      await pluginRegistry.filterUI(bindings);
                      return undefined;
                    }
                  };
                }
              })
            );

            const connections =
              businessComposition &&
              realmStandard &&
              facilities.secrets &&
              hasAadSecretsFace(facilities.secrets)
                ? await prepareTrustedConnections({
                    driver: opened,
                    secrets: facilities.secrets,
                    now: () => facilities.clock.now(),
                    active: () => Boolean(businessContext && realmStandard),
                    platform: facilities.platform ?? 'mobile',
                    artifacts: !!attachments
                  })
                : [];
            const extensions = [];
            for (const [domain, profile] of mobileProfiles) {
              if (
                !businessComposition ||
                !profile.sessionExtension ||
                (profile.requiresArtifacts && !attachments)
              )
                continue;
              const bundle = await readHostBundle(domain, { deferFileDecoding: true });
              if (!supportsHostPlatform(bundle, facilities.platform ?? 'mobile')) continue;
              extensions.push({ domain, extension: profile.sessionExtension() });
            }
            chatServices = await openTrustedChatServices(
              opened,
              requireSessionStores(),
              resolveCurrent,
              () => facilities.clock.now(),
              enterpriseConnections,
              extensions.map((item) => item.extension),
              sockets ? (url, key) => dialSpeechRelay(sockets!.dial, url, key) : undefined,
              {
                kernelTools: kernel.tools,
                services: runtimeServices,
                ...(facilities.sessionChanged
                  ? { sessionChanged: (preview: boolean) => facilities.sessionChanged!(preview) }
                  : {}),
                sessionContext,
                async withSessions(task) {
                  if (!sessionProvider) throw new Error('session_storage_unavailable');
                  if (!pluginRegistry) return task();
                  return (await pluginRegistry.retain(sessionProvider.domain)).run(task);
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
                      ...(documentReader ? { understandAttachment: attachments.understand } : {})
                    }
                  : {}),
                connectionInstructions: connections.flatMap(({ instructions }) =>
                  instructions ? [instructions] : []
                ),
                deviceTools: [
                  ...(device?.tools ?? []),
                  ...(documentReader?.tools ?? []),
                  ...connections.flatMap((connection) => connection.tools)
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
              for (const domain of sessionStorageDomains) {
                await plugins.register(domain, {
                  destination: '本机会话与项目',
                  active: () => Boolean(sessionStores && businessContext),
                  async probe() {
                    if (!sessionStores) throw new Error('session_storage_unavailable');
                  }
                });
              }
              if (documentReader && documentProvider)
                await plugins.register(documentProvider.domain, {
                  mounted: true,
                  capabilities: documentReader.tools.map((tool) => tool.id),
                  destination: documentProvider.feature.destination,
                  active: () => Boolean(documentReader && businessContext),
                  probe: documentReader.probe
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
              for (const connection of connections) contribute(await connection.mount(plugins));
              for (const [domain, profile] of mobileProfiles) {
                if (!profile.notify || !plugins.supports(domain)) continue;
                if (notify) throw new Error('Duplicate mobile notification provider');
                notify = profile.notify;
              }
              if (notify) {
                const deliver = notify;
                kernel.notifications.connect({ create: (message) => deliver(opened, message) });
              }
              for (const [domain, { local }] of mobileProfiles) {
                if (!local || !plugins.supports(domain)) continue;
                const { admit } = await openTrustedBuiltin({
                  driver: opened,
                  plugins,
                  domain,
                  application: local,
                  active: () => Boolean(businessContext)
                });
                const application = local.open({
                  admit,
                  ...(notify ? { notify } : {}),
                  ...(facilities.reminders ? { reminders: facilities.reminders } : {})
                });
                if (application.background) background.add(application.background);
                contribute(application.entries);
              }
              const execution = mobileFeature('deviceExecution');
              if (
                execution &&
                facilities.deviceExecution &&
                businessContext &&
                plugins.supports(execution.domain)
              ) {
                const deviceExecutionOwner = execution.feature.owner;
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
                  name: deviceExecutionOwner,
                  apply(ctx) {
                    ctx.effect(
                      () => () => {
                        active = false;
                        return owned.close().then(() => undefined);
                      },
                      deviceExecutionOwner
                    );
                  }
                });
                for (const [name, handler] of owned.entries) entries.set(name, handler);
              }
            }
            resultTransfers = createTrustedResultTransfers({
              now: () => facilities.clock.now(),
              authorize: async (entry, payload) => {
                let authorize = await chatServices?.authorizeResultTransfer(entry, payload);
                for (const service of runtimeServices)
                  authorize ??= await service.authorizeResultTransfer?.(entry, payload);
                authorize ??=
                  (await documentReader?.authorizeResultTransfer(entry, payload)) ??
                  (await pluginRegistry?.authorizeResultTransfer(entry, payload)) ??
                  null;
                if (!authorize) return null;
                const domain = mobileEntryOwner(entry, 'transfer');
                const retained =
                  domain && pluginRegistry ? await pluginRegistry.retain(domain) : null;
                return async () => {
                  await retained?.check();
                  await authorize();
                };
              }
            });
            for (const [name, handler] of resultTransfers.entries) entries.set(name, handler);
            if (businessComposition && pluginRegistry) {
              const stores = requireSessionStores();
              const files = attachments?.attachments;
              for (const { domain, extension } of extensions) {
                if (!pluginRegistry.supports(domain)) continue;
                const { entries: handlers, ...host } = await extension.open({
                  composition: businessComposition,
                  driver: opened,
                  sessions: stores.sessions,
                  projects: stores.projects,
                  admission: stores.admission,
                  runs: stores.runs,
                  service: chatServices.service,
                  ledger: () => localRunLedger(opened),
                  resolve: resolveCurrent,
                  ...(files ? { metadata: (actor, id) => files.metadata(actor, id) } : {})
                });
                await pluginRegistry.register(domain, {
                  ...host,
                  mounted: true,
                  active: () => Boolean(businessContext)
                });
                contribute(handlers);
              }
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
              documentReader ? fileDirectory?.listProjectMaterials : undefined,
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
            const directory = mobileFeature('accountDirectory');
            const supportsAccounts = directory && pluginRegistry?.supports(directory.domain);
            if (
              supportsAccounts &&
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
            if (supportsAccounts && connectionServices && pluginRegistry) {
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
              const decisions = mobileFeature('decisionSupport');
              if (decisions && plugins.supports(decisions.domain))
                await plugins.register(decisions.domain, {
                  requiresInstallation: true,
                  destination: decisions.feature.destination,
                  active: () => Boolean(chatServices && businessContext),
                  async probe() {
                    requireChatServices();
                  },
                  activate: () =>
                    requireChatServices().activateSystemOne(async () => {
                      await plugins.retain(decisions.domain);
                      return true;
                    })
                });
              if (directory && supportsAccounts) {
                await plugins.register(directory.domain, {
                  view: directory.feature.view,
                  requiresInstallation: true,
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
                  destination: directory.feature.destination
                });
                contribute(
                  await directory.feature.entries(opened, resolveCurrent, trustedBuiltInAgent)
                );
              }
              for (const [name, handler] of entries) {
                const domain = mobileEntryOwner(name, 'entry');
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
          for (const task of background) task.suspend();
          documentReader?.suspend();
          await chatServices?.suspend();
          peerForeground = false;
          await reconcilePeers();
        },
        async onSuspend(): Promise<void> {
          for (const task of background) task.suspend();
          await deviceExecution?.suspend();
          documentReader?.suspend();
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
            for (const task of background) await task.start();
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
