/**
 * Trusted-bundle account-connection entries (phase 5d enterprise,
 * 2026-10-23).
 *
 * SAME OWNERS as the desktop local host, no second connection authority: the
 * bundle runs the REAL `AccountConnections` link owner and the REAL
 * `DeviceTrustStore` outbound-credential owner from
 * `@keeco/identity/portable` over the ONE `MobileSqliteDriver` the identity
 * authority already claimed (the account_connections and
 * identity_outbound_target_credentials tables ship in the identity schema the
 * mobile store applies), and drives them through the SAME shared
 * device-authorization core the desktop Fastify registrar delegates to
 * (`createDeviceAuthorizationFlow` — origin admission, preview/consume, the
 * durable cancellation proof before consume, the revoke ladder).
 *
 * Sealing parity, not a second key hierarchy: the outbound credential rows
 * bind each ciphertext to its row with AUTHENTICATED additional data over the
 * native AAD secrets facility (`sealAad`/`openAad`/`activeKeyId`/
 * `sealedByActiveKey` — the AndroidKeyStore v2 envelope). The adapter below
 * only re-encodes the contract's `Uint8Array` aad (always the identity
 * owners' `TextEncoder` output) back into the UTF-8 string the native seam
 * takes, using the narrow pure decode port — a binding-LESS seal is refused,
 * never fallen back to the v1 envelope. Key material never crosses the ABI;
 * `activeKeyId` is a stable slot identifier reported only once the slot
 * proves usable.
 *
 * Serialization is REAL, not assumed: the desktop registrar wraps every
 * mutating action in its `coordinate` helper; here the SAME driver's
 * `coordinate('account-connection', …)` in-process mutex orders start /
 * status / cancel / preview / connect / revoke strictly, so two entries can
 * never interleave a pending-authorization cancel with a consume handshake.
 * The engine core admits entries concurrently by design — this module, like
 * the desktop HTTP layer, owns the ordering.
 *
 * Honest boundaries: pending handoffs live in the flow's in-memory map and
 * die with the engine instance (a restart abandons them safely; no device is
 * created until the durable consume path). The flow's fetch runs on the realm
 * standard surface only when the host injected the async event pump. Entries
 * exist ONLY when the AAD secrets face exists — a host without it reports the
 * connection lane honestly unavailable, never a plaintext credential path.
 */
import { decodeUtf8Bytes } from '@keeco/contracts/utf8';
import {
  accountResourceRoute,
  requestAccountResource,
  type AccountResourceRouteContext
} from '@keeco/plugins/enterprise-link/flow';
import {
  AccountConnections,
  openSqliteAccountConnections,
  DeviceTrustStore,
  openSqliteDeviceTrustStore,
  type IdentityCryptoPort,
  type OutboundCredentialSealer
} from '@keeco/identity/portable';
import {
  accountConnectionRoutes,
  accountConnectionUnauthenticated,
  createDeviceAuthorizationFlow,
  deviceAuthorizationInputSchema,
  type AccountConnectionRouteContext,
  type DeviceAuthorizationFlow
} from '@keeco/execution-plane/portable';
import { RouteError } from '@keeco/contracts/host-route';
import { refused, trustedRouteEntry, type TrustedRouteMount } from './trusted-route-entry.js';

import type { TrustedEntryHandler } from './trusted-engine-core.js';
import type { MobileSqliteDriver } from './sqlite-driver.js';
import type { TrustedLocalOwnerView } from './trusted-entries.js';
import type { TrustedSecretsFacility } from '../src/trusted-abi.js';

/** The native AAD face the enterprise credential owners require. */
export interface TrustedAadSecretsFacility {
  sealAad(plaintext: string, aad: string): string;
  openAad(ref: string, aad: string): string;
  activeKeyId(): string;
  sealedByActiveKey(ref: string, aad: string): boolean;
}

/** Structural gate: does the host's secrets facility carry the AAD face? */
export function hasAadSecretsFace(
  secrets: TrustedSecretsFacility
): secrets is TrustedSecretsFacility & TrustedAadSecretsFacility {
  return (
    typeof secrets.sealAad === 'function' &&
    typeof secrets.openAad === 'function' &&
    typeof secrets.activeKeyId === 'function' &&
    typeof secrets.sealedByActiveKey === 'function'
  );
}

/**
 * The trusted domain's typed connection refusal — desktop route parity. Like
 * the session-read verdicts, it crosses as the entry's OWN result (never a
 * generic `trusted_entry_failed` throw) so the transport answers the SAME
 * status and code the desktop account-connection routes do.
 */
export interface TrustedConnectionRefusal {
  ok: false;
  code: string;
  status: number;
  message: string;
}

/** The one serialization key every mutating connection action shares. */
const COORDINATION_KEY = 'account-connection';

/**
 * Adapter from the native AAD secrets facility to the identity owners'
 * `OutboundCredentialSealer` contract — the mobile twin of the desktop
 * `SecretsAccessOutboundSealer`. Every member forwards; typed native
 * failures (corrupt envelope / tag mismatch / invalidated / unavailable)
 * bubble so the identity stores map them to their own typed
 * OUTBOUND_* codes, exactly as the desktop `SecretsError` does.
 */
export class MobileSecretsOutboundSealer implements OutboundCredentialSealer {
  constructor(private readonly secrets: TrustedAadSecretsFacility) {}

  async activeKeyId(): Promise<string> {
    // Honest readiness: the native id is reported only after the slot proved
    // usable; a typed keystore failure crosses so `ready()`/`requireReady`
    // treat the keyring as NOT ready, never a silent identifier.
    return this.secrets.activeKeyId();
  }

  async seal(plaintext: string, aad?: Uint8Array): Promise<string> {
    return this.secrets.sealAad(plaintext, aadText(aad));
  }

  async unseal(ciphertext: string, aad?: Uint8Array): Promise<string> {
    return this.secrets.openAad(ciphertext, aadText(aad));
  }

  async sealedByActiveKey(ciphertext: string, aad?: Uint8Array): Promise<boolean> {
    // The AUTHENTICATED gate: the native side verifies the GCM tag over
    // ciphertext + aad under the active slot before answering true, so a
    // wrong-row aad or tampered blob counts as not-already-active and the
    // owner re-seals it.
    return this.secrets.sealedByActiveKey(ciphertext, aadText(aad));
  }
}

/**
 * The contract's aad is the identity owner's `TextEncoder` output (the
 * targetScope row binding / the connection id). The native seam takes the
 * UTF-8 STRING; the narrow pure decode port reproduces exactly those bytes.
 * A MISSING aad is refused: an enterprise credential row is always
 * row-bound, and a binding-less seal must not exist on this path.
 */
function aadText(aad?: Uint8Array): string {
  if (!(aad instanceof Uint8Array) || aad.length === 0) {
    const error = new Error('enterprise credential sealing requires its row aad');
    (error as { code?: string }).code = 'secret_sealer_aad_required';
    throw error;
  }
  return decodeUtf8Bytes(aad);
}

/** The enterprise connection lane opened on the shared driver. */
export interface TrustedAccountConnectionServices {
  readonly links: AccountConnections;
  readonly credentials: DeviceTrustStore;
  readonly flow: DeviceAuthorizationFlow;
  createFlow(signal?: AbortSignal): DeviceAuthorizationFlow;
}

export interface TrustedAccountConnectionOptions {
  /** Honest device identity for the remote's device records/Web UI. */
  readonly deviceName: string;
  readonly userAgent: string;
  /** 32 random bytes as unpadded base64url — the presented device-key proof. */
  readonly newDeviceKey: () => string;
  /**
   * The native crypto facility as `IdentityCryptoPort` — the same
   * synchronous sha256Hex/randomUrlSafeToken bridge every other identity
   * owner on this host consumes. There is no process default inside the
   * trusted realm, so this is required, never optional.
   */
  readonly crypto: IdentityCryptoPort;
  /** The native clock drives identity's expiry decisions. */
  readonly now?: () => Date;
  /**
   * The remote seam. Unset in production: the flow then resolves the realm
   * standard's `fetch`, which the trusted composition installs (with its
   * native-timer `AbortSignal`) BEFORE these services open. An ISOLATED test
   * injects a scripted remote here — the only caller that may.
   */
  readonly fetchImpl?: typeof fetch;
}

/**
 * Opens the SAME owners the desktop composes on ONE driver. The stores apply
 * the identity migrations the mobile identity authority already ran (same
 * schema, per-domain versioning), so opening is idempotent over an existing
 * file and never invents a second account authority. The AAD face is a hard
 * precondition — without it there is no honest enterprise credential path,
 * only a typed refusal.
 */
export async function openTrustedAccountConnections(
  database: MobileSqliteDriver,
  secrets: TrustedAadSecretsFacility,
  options: TrustedAccountConnectionOptions
): Promise<TrustedAccountConnectionServices> {
  const sealer = new MobileSecretsOutboundSealer(secrets);
  const credentials = await openSqliteDeviceTrustStore(database, {
    outboundSealer: sealer,
    crypto: options.crypto,
    ...(options.now !== undefined ? { now: options.now } : {})
  });
  const links = openSqliteAccountConnections(database, sealer);
  const createFlow = (signal?: AbortSignal) =>
    createDeviceAuthorizationFlow({
      ...(signal ? { signal } : {}),
      links,
      credentials,
      newDeviceKey: options.newDeviceKey,
      deviceName: options.deviceName,
      userAgent: options.userAgent,
      ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {})
    });
  let flow: DeviceAuthorizationFlow | undefined;
  return {
    links,
    credentials,
    get flow() {
      return (flow ??= createFlow());
    },
    createFlow
  };
}

// -- payload validation (finite, exact — garbage refuses, never coerces) ----

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function readOriginPayload(payload: unknown): string | null {
  if (!isObject(payload)) return null;
  const keys = Object.keys(payload);
  if (keys.length !== 1 || keys[0] !== 'origin') return null;
  const origin = payload['origin'];
  if (typeof origin !== 'string' || origin.length === 0 || origin.length > 2048) return null;
  return origin;
}

/**
 * The connect lane's BUSINESS validation is the shared core's own
 * `deviceAuthorizationInputSchema` — the same schema the desktop route
 * parses with, never a second hand-maintained validator. Notably its
 * `confirmAccountId` is an ACCOUNT REFERENCE, so the flow's INTERNAL
 * sentinel `web-approved` is refused here: only `authorizationStatus` may
 * supply it, after the remote answers the approved state. The wire's finite
 * transport guards (length bounds) still run at the bridge; this is the
 * authority that decides.
 */
function readAuthorizationCodePayload(
  payload: unknown
): { authorizationCode: string; confirmAccountId?: string | undefined } | null {
  if (!isObject(payload)) return null;
  for (const key of Object.keys(payload)) {
    if (key !== 'authorizationCode' && key !== 'confirmAccountId') return null;
  }
  const parsed = deviceAuthorizationInputSchema.safeParse(payload);
  if (!parsed.success) return null;
  return parsed.data;
}

function readConnectionIdPayload(payload: unknown): string | null {
  if (!isObject(payload)) return null;
  const keys = Object.keys(payload);
  if (keys.length !== 1 || keys[0] !== 'connectionId') return null;
  const connectionId = payload['connectionId'];
  if (typeof connectionId !== 'string' || connectionId.length === 0 || connectionId.length > 128) {
    return null;
  }
  return connectionId;
}

/**
 * Builds the trusted entries for the account-connection lane. Every entry
 * revalidates the live host owner through `resolveCurrent` — the identity
 * authority decides the local owner id, never a caller-supplied one.
 */
export function buildTrustedAccountConnectionEntries(
  database: MobileSqliteDriver,
  requireServices: () => Pick<TrustedAccountConnectionServices, 'links' | 'credentials' | 'flow'>,
  resolveCurrent: () => Promise<TrustedLocalOwnerView | null>
): Map<string, TrustedEntryHandler> {
  const accepted = (data: Record<string, unknown> | null) =>
    data ? ({ success: true, data } as const) : ({ success: false } as const);
  const empty = {
    safeParse: (raw: unknown) => accepted(raw === null || raw === undefined ? {} : null)
  };
  const incomplete = refused(
    new RouteError(409, 'device_authorization_not_completed', '授权响应无效，请重新发起。')
  );
  const invalidCode = refused(new RouteError(400, 'invalid_authorization', '授权码格式无效。'));
  const mounts: Record<
    (typeof accountConnectionRoutes)[number]['operation'],
    Pick<TrustedRouteMount<AccountConnectionRouteContext>, 'payload' | 'invalid'>
  > = {
    'account.connection.list': {
      payload: empty,
      invalid: refused(new RouteError(400, 'invalid_request', '请求参数不合法。'))
    },
    'account.connection.authorization.start': {
      payload: {
        safeParse(raw) {
          const origin = readOriginPayload(raw);
          return accepted(origin === null ? null : { origin });
        }
      },
      invalid: incomplete
    },
    'account.connection.authorization.status': { payload: empty, invalid: incomplete },
    'account.connection.authorization.cancel': { payload: empty, invalid: incomplete },
    'account.connection.preview': {
      payload: { safeParse: (raw) => accepted(readAuthorizationCodePayload(raw)) },
      invalid: invalidCode
    },
    'account.connection.connect': {
      payload: { safeParse: (raw) => accepted(readAuthorizationCodePayload(raw)) },
      invalid: invalidCode
    },
    'account.connection.revoke': {
      payload: {
        safeParse(raw) {
          const id = readConnectionIdPayload(raw);
          return accepted(id === null ? null : { id });
        }
      },
      invalid: refused(new RouteError(404, 'not_found', '连接不存在。'))
    }
  };
  const connectionEntries = accountConnectionRoutes.map(
    (route) =>
      [
        route.operation,
        trustedRouteEntry<AccountConnectionRouteContext>(route, {
          ...mounts[route.operation],
          failure: (error) =>
            refused(
              new RouteError(
                409,
                'connection_not_completed',
                error instanceof Error ? error.message : '连接未完成。'
              )
            ),
          // The identity authority decides the local owner on every call.
          async context() {
            const current = await resolveCurrent();
            if (!current) throw accountConnectionUnauthenticated();
            return {
              ownerId: current.ownerId,
              flow: () => requireServices().flow,
              coordinate: (work) => database.coordinate(COORDINATION_KEY, work)
            };
          }
        })
      ] as const
  );

  return new Map<string, TrustedEntryHandler>([
    ...connectionEntries,
    [
      accountResourceRoute.operation,
      trustedRouteEntry<AccountResourceRouteContext>(accountResourceRoute, {
        payload: {
          safeParse: (raw) =>
            raw && typeof raw === 'object' && !Array.isArray(raw)
              ? { success: true, data: raw as Record<string, unknown> }
              : { success: false }
        },
        invalid: refused(new RouteError(400, 'invalid_resource_request', '资源请求格式无效。')),
        failure(error) {
          throw error;
        },
        async context() {
          if (!(await resolveCurrent())) throw accountConnectionUnauthenticated();
          return {
            request: (command) =>
              requestAccountResource(
                {
                  ...requireServices(),
                  owner: async () => (await resolveCurrent())?.ownerId ?? null
                },
                command
              )
          };
        }
      })
    ]
  ]);
}
