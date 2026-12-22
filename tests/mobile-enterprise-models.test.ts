import { mobileFeishuReads } from '@keeco/plugins/feishu/mobile';
import { mobileFeishuRequest } from '@keeco/contracts/mobile-native-bridge';
import { mobileFeishuReply } from './helpers/mobile-feishu.js';
import { nativeBytes } from './helpers/mobile-artifact-native.js';
import { describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { createHash, randomBytes, webcrypto } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import { newEntityId } from '@keeco/ids';
import { receiveMobileTransferredResult } from '@keeco/contracts/mobile-transfer';
import type { TrustedPeerFacility } from '../apps/mobile/src/trusted-peer.js';
import type { TrustedSocketFacility } from '../apps/mobile/src/trusted-socket.js';

import {
  TRUSTED_HOST_ABI,
  adoptTrustedBundle,
  type TrustedBundleGlobal,
  type TrustedEngineHost,
  type TrustedHostTimer
} from '../apps/mobile/host/trusted-engine-host.js';
import type {
  TrustedAsyncEvent,
  TrustedAsyncEventsFacility,
  TrustedHttpFacility,
  TrustedHttpOpenRequest,
  TrustedSecretsFacility,
  TrustedTimerFacility
} from '../apps/mobile/src/trusted-abi.js';
import { mobileTestSecrets } from './helpers/mobile-secrets.js';
import { NodeSqliteBinding } from './helpers/mobile-sqlite-binding.js';

/**
 * Phase 5d ENTERPRISE MODEL VERTICAL verification (2026-10-23): the REAL
 * authorized-model path the shared Android UI drives, inside the closed
 * trusted bundle, with a ROUTED scripted enterprise remote on the realm's own
 * standard fetch surface. The only substituted layer is the native
 * http/timers/async facilities, faked exactly at their ABI contract (the same
 * grammar TrustedQuickJsEngine.kt pushes through `__keecoPumpAsync`).
 *
 * What these assertions pin, end to end — NO blanket mocks, every verdict
 * comes from the real owners (identity authority, DeviceTrustStore +
 * AccountConnections, the shared device-authorization core, the REAL
 * catalog service, the shared LocalConnectedModels registrar, the REAL
 * session execution lane):
 *
 *  - ENTERPRISE-ONLY CATALOG: with NO personal provider key at all, the
 *    device-authorization flow connects a real enterprise, and
 *    `model.catalog` lists its models under the DESKTOP route's exact merge
 *    condition (execution view yes; full+all yes; plain default and
 *    embedding no) with the same ModelView rows the desktop route returns;
 *  - DEFAULT SAVE/RELOAD/CONSUMPTION: `model.default.get` resolves the auto
 *    default to the preferred connected model, `model.default.save` persists
 *    the connected identifier and the RELOADED view answers the SAME
 *    effective identifier, and a real submitted turn DISPATCHES through that
 *    exact identifier (the remote conversation request names the saved
 *    resource, the run settles with the enterprise answer, exactly one
 *    dispatch call);
 *  - RUNTIME-MODE READINESS: `runtime.modes` reports the native driver ready
 *    from the connected model + fetch alone — no personal preference, no
 *    provider credential inference;
 *  - REVOKED TRUTH: after a real revoke the connection is finished durably;
 *    the catalog drops the enterprise rows, the saved connected default reads
 *    available:false with no effective identifier, the runtime modes honestly
 *    lose the model contract, and saving the dead connected identifier is the
 *    registrar's typed refusal (403 model_not_authorized) — never a stale
 *    default the next dispatch cannot honor;
 *  - PERSONAL DEFAULT: a host with a working device key and no remote
 *    connection saves and reloads its personal provider/model/default.
 *    A host without AAD-capable key storage cannot initialize identity.
 */

const BUNDLE_FILE = join(process.cwd(), 'apps/mobile/dist-trusted/trusted-identity.js');
const SETTINGS = { sessionTtlMs: 60_000, rememberMeTtlMs: 600_000 };

const ORIGIN = 'https://cloud.test';
// Compatibility fixture: a legacy external account reference exactly as
// migration 0079 persisted them (acct:…) — the shared schema still accepts
// these from the authenticated remote authority.
const ACCOUNT_ID = 'acct:cloud-owner-1';
const TENANT_ID = 'tenant_alpha1';
const DEVICE_ID = newEntityId();

const USER_TEXT = '企业模型现在可用吗？';
const ANSWER = '可用：本回复经由受信企业设备模型通道生成。';
const TITLE = '企业模型可用性';

/** The remote's one connected resource — the shape the device-model wire owns. */
const CONNECTED_MODEL = {
  id: 'res-glm-53',
  name: 'GLM-5.3 企业版',
  modelId: 'glm-5.3',
  upstreamModelId: 'glm-5.3',
  providerName: '智谱',
  source: { id: TENANT_ID, name: '测试企业', kind: 'organization' },
  preferred: true,
  contextLength: 128_000,
  maxOutputTokens: 8_192,
  modelTypes: ['text']
};

const PROVIDER_BASE_URL = 'https://provider.test/v1';
const PROVIDER_API_KEY = 'sk-test-1234567890abcdef';
const PERSONAL_MODEL_ID = 'glm-personal';

/** UTF-8 bytes as the wire's byte string (code unit i IS byte i). */
const byteString = (text: string): string => Buffer.from(text, 'utf8').toString('latin1');

const futureIso = (): string => new Date(Date.now() + 3_600_000).toISOString();

// -- fake native facilities (contract-faithful, test-scripted) ----------------

/**
 * The async pump facility: captures the realm's ONE sink and delivers event
 * batches the way native does — DEFERRED, never inline inside a facility call
 * (the realm registers waiters after the call returns).
 */
class FakeAsyncEvents implements TrustedAsyncEventsFacility {
  private sink: ((events: readonly TrustedAsyncEvent[]) => void) | null = null;

  setSink(sink: (events: readonly TrustedAsyncEvent[]) => void): void {
    if (typeof sink !== 'function') throw new Error('the async sink must be a function');
    this.sink = sink;
  }

  deliver(events: readonly TrustedAsyncEvent[]): void {
    const sink = this.sink;
    if (sink === null) return;
    setImmediate(() => {
      try {
        sink(events);
      } catch {
        // Contained, like the fixed native pump's delivery guard.
      }
    });
  }
}

/** Native-scheduled timers over Node, firing through the event pump. */
class FakeTimers implements TrustedTimerFacility {
  private nextId = 1;
  private readonly handles = new Map<number, ReturnType<typeof setTimeout | typeof setInterval>>();

  constructor(private readonly events: FakeAsyncEvents) {}

  start(kind: 'timeout' | 'interval', delayMs: number): number {
    const id = this.nextId++;
    const fire = (): void => {
      this.events.deliver([{ kind: 'timer', id }]);
    };
    const handle =
      kind === 'interval'
        ? setInterval(fire, Math.max(0, delayMs))
        : setTimeout(
            () => {
              this.handles.delete(id);
              fire();
            },
            Math.max(0, delayMs)
          );
    handle.unref?.();
    this.handles.set(id, handle);
    return id;
  }

  clear(id: number): void {
    const handle = this.handles.get(id);
    if (handle === undefined) return;
    clearTimeout(handle);
    clearInterval(handle);
    this.handles.delete(id);
  }

  dispose(): void {
    for (const id of [...this.handles.keys()]) this.clear(id);
  }
}

interface RemoteCall {
  pathname: string;
  body: Record<string, unknown>;
  bearer: string | null;
}

interface RemoteAnswer {
  status: number;
  json?: unknown;
}

/**
 * The bounded native https transport, ROUTED per request pathname: every
 * outbound call is answered in-process and logged with its parsed body and
 * bearer. Contract-faithful like the chat slice's FakeHttp: headers arrive as
 * the first deferred event, each `read()` is answered by exactly one chunk
 * (the serialized JSON body) then end, and terminals are end XOR error.
 */
class RoutedHttp implements TrustedHttpFacility {
  readonly calls: RemoteCall[] = [];
  reads = 0;
  private readonly jobs = new Map<
    number,
    { answer: RemoteAnswer; delivered: number; done: boolean }
  >();
  private nextJobId = 1;

  constructor(
    private readonly events: FakeAsyncEvents,
    private readonly route: (request: TrustedHttpOpenRequest) => RemoteAnswer
  ) {}

  open(request: TrustedHttpOpenRequest): { jobId: number } {
    const jobId = this.nextJobId++;
    const url = new URL(request.url);
    const body =
      request.body === null
        ? {}
        : request.headers['content-type'] === 'application/x-www-form-urlencoded'
          ? Object.fromEntries(new URLSearchParams(request.body))
          : (JSON.parse(request.body) as Record<string, unknown>);
    const bearer = request.headers['authorization']?.slice('Bearer '.length) ?? null;
    this.calls.push({ pathname: url.pathname, body, bearer });
    const answer = this.route(request);
    this.jobs.set(jobId, { answer, delivered: 0, done: false });
    this.events.deliver([
      {
        kind: 'http_headers',
        jobId,
        status: answer.status,
        headers: { 'content-type': 'application/json' }
      }
    ]);
    return { jobId };
  }

  read(jobId: number): void {
    const job = this.jobs.get(jobId);
    if (job === undefined || job.done) return;
    this.reads += 1;
    if (job.delivered === 0 && job.answer.json !== undefined) {
      job.delivered = 1;
      this.events.deliver([
        { kind: 'http_chunk', jobId, b: byteString(JSON.stringify(job.answer.json)) }
      ]);
      return;
    }
    job.done = true;
    this.events.deliver([{ kind: 'http_end', jobId }]);
  }

  cancel(jobId: number): void {
    const job = this.jobs.get(jobId);
    if (job === undefined || job.done) return;
    job.done = true;
    this.events.deliver([{ kind: 'http_error', jobId, code: 'cancelled' }]);
  }

  dispose(): void {
    this.jobs.clear();
  }
}

// -- host harness ---------------------------------------------------------------

const cryptoFacility = {
  getRandomValues(bytes: Uint8Array): Uint8Array {
    return webcrypto.getRandomValues(bytes);
  },
  sha256Hex(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex');
  },
  randomUrlSafeToken(): string {
    return randomBytes(32).toString('base64url');
  }
};

const nodeTimer: TrustedHostTimer = {
  setTimeout: (handler, ms) => setTimeout(handler, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)
};

interface Settlement {
  ok: boolean;
  result?: unknown;
  failure?: { code: string; detail?: string };
}

async function ok(
  host: TrustedEngineHost,
  entry: string,
  payload: unknown
): Promise<Record<string, unknown>> {
  const settlement = (await host.invoke(entry, payload)) as Settlement;
  if (!settlement.ok) {
    throw new Error(
      `entry ${entry} failed: ${JSON.stringify(settlement.failure)} (payload ${JSON.stringify(payload)})`
    );
  }
  const result = settlement.result;
  // A typed refusal crossed as the entry's own verdict is a FAILURE of a
  // success-path call — surface its code/status/message instead of letting
  // an undefined field fail an assertion further away from the cause.
  if (
    typeof result === 'object' &&
    result !== null &&
    !Array.isArray(result) &&
    (result as Record<string, unknown>)['ok'] === false
  ) {
    throw new Error(
      `entry ${entry} refused: ${JSON.stringify(result)} (payload ${JSON.stringify(payload)})`
    );
  }
  return result as Record<string, unknown>;
}

async function raw(host: TrustedEngineHost, entry: string, payload: unknown): Promise<unknown> {
  return host.invoke(entry, payload);
}

async function starmapInstallation(host: TrustedEngineHost) {
  const entry = 'plugin.installations.list';
  const listing = await ok(host, entry, null);
  const rows = (await receiveMobileTransferredResult(listing, {
    expectedEntry: entry,
    read: (payload) => ok(host, 'result.read', payload),
    release: (payload) => ok(host, 'result.release', payload)
  })) as {
    installation: { id: string; controlVersion: number };
    revision: { packageKey: string };
  }[];
  const connections = rows.filter((row) =>
    /^@keeco\/plugins\/(?:starmap|device-link|enterprise-link)$/.test(row.revision.packageKey)
  );
  expect(connections.map((row) => row.revision.packageKey)).toEqual(['@keeco/plugins/starmap']);
  return connections[0]!.installation;
}

interface EngineHost {
  host: TrustedEngineHost;
  http: RoutedHttp;
  close: () => Promise<void>;
}

async function freshHost(
  path: string,
  clockMs: number,
  options: {
    aad: boolean;
    now?: () => number;
    platform?: 'android' | 'ios';
    files?: ReturnType<typeof nativeBytes>['facility'];
    peer?: TrustedPeerFacility;
    socket?: TrustedSocketFacility;
    route: (request: TrustedHttpOpenRequest) => RemoteAnswer;
  }
): Promise<EngineHost> {
  const source = await readFile(BUNDLE_FILE, 'utf8');
  const context = createContext(Object.create(null));
  // BARE-VM poverty proof, same rule as the chat harness: the realm has no
  // TextEncoder/TextDecoder/Buffer — everything standard arrives ONLY through
  // the facilities below.
  const missing = runInContext(
    '({ te: typeof TextEncoder, td: typeof TextDecoder, buf: typeof Buffer })',
    context
  ) as { te: string; td: string; buf: string };
  expect(missing).toEqual({ te: 'undefined', td: 'undefined', buf: 'undefined' });
  runInContext('try { delete globalThis.TextEncoder } catch {};', context);
  runInContext('try { delete globalThis.TextDecoder } catch {};', context);
  // Android QuickJS starts without Intl.
  runInContext('delete globalThis.Intl', context);
  runInContext(source, context);
  const bundle = runInContext('keecoTrusted', context) as TrustedBundleGlobal;
  const binding = new NodeSqliteBinding(path, new DatabaseSync(path));
  const events = new FakeAsyncEvents();
  const timers = new FakeTimers(events);
  const http = new RoutedHttp(events, options.route);
  const gcm = mobileTestSecrets(path);
  const secrets: TrustedSecretsFacility = options.aad
    ? gcm
    : {
        seal: (plaintext) => gcm.seal(plaintext),
        open: (ref) => gcm.open(ref)
      };
  const { host } = adoptTrustedBundle(bundle, TRUSTED_HOST_ABI, nodeTimer);
  let closed = false;
  try {
    await host.engine.initialize({
      facilities: {
        crypto: cryptoFacility,
        sqlite: binding,
        clock: { now: options.now ?? (() => clockMs) },
        ...(options.platform ? { platform: options.platform } : {}),
        ...(options.files ? { files: options.files } : {}),
        secrets,
        http,
        ...(options.peer ? { peer: options.peer } : {}),
        ...(options.socket ? { socket: options.socket } : {}),
        timers,
        async: events
      },
      settings: SETTINGS
    });
  } catch (error) {
    timers.dispose();
    http.dispose();
    binding.close();
    throw error;
  }
  return {
    host,
    http,
    close: async () => {
      if (closed) return;
      closed = true;
      try {
        await host.engine.close();
      } finally {
        timers.dispose();
        http.dispose();
        binding.close();
      }
    }
  };
}

async function withFile(work: (path: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-enterprise-models-'));
  const path = join(directory, 'keeco.sqlite3');
  try {
    await work(path);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/**
 * Drive pump passes with the CLIENT RETRY the product itself performs after a
 * lost ack: resubmitting the SAME token replays the accepted input and
 * re-kicks the single-flight loop.
 */
async function kickUntil(
  host: TrustedEngineHost,
  submissionToken: string,
  payload: Record<string, unknown>,
  probe: () => Promise<boolean>,
  label: string,
  timeoutMs = 15_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await probe()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    const settlement = (await raw(host, 'session.input.submit', {
      submissionToken,
      ...payload
    })) as Settlement;
    expect(settlement.ok).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

type PollResult = {
  events: Record<string, unknown>[];
};

async function pollEvents(host: TrustedEngineHost, sessionId: string): Promise<PollResult> {
  return (await ok(host, 'session.events.poll', { sessionId })) as unknown as PollResult;
}

const settledPayloads = (poll: PollResult): Record<string, unknown>[] =>
  poll.events
    .filter((event) => event['type'] === 'run.settled')
    .map((event) => event['payload'] as Record<string, unknown>);

// -- the scenarios --------------------------------------------------------------

describe('trusted enterprise model vertical (phase 5d, full bundle + routed remote)', () => {
  it('gates mobile peers, account links and groups together across Starmap restart and suspension', async () => {
    await withFile(async (path) => {
      let certificate: { deviceId: string; certificate: string; fingerprint: string } | undefined;
      let opened = 0;
      let listening = false;
      const peer: TrustedPeerFacility = {
        call(operation, raw) {
          const input = JSON.parse(raw);
          switch (operation) {
            case 'addresses':
              return JSON.stringify({
                value: [
                  {
                    interfaceName: 'test',
                    address: '192.0.2.1',
                    family: 'IPv4',
                    cidr: '192.0.2.0/24',
                    internal: false,
                    discoveryAvailable: false
                  }
                ]
              });
            case 'certificate-create':
              certificate = {
                deviceId: input.deviceId,
                certificate: 'isolated-certificate',
                fingerprint: 'a'.repeat(64)
              };
              return JSON.stringify({ value: { ...certificate, privateKey: 'isolated-key' } });
            case 'certificate-read':
              if (!certificate || input.certificate !== certificate.certificate)
                throw new Error('Unknown certificate');
              return JSON.stringify({ value: certificate });
            case 'listen':
              listening = true;
              return JSON.stringify({ value: { id: ++opened, port: 42000 } });
            case 'stop':
            case 'close':
              listening = false;
              return '{"value":true}';
            case 'poll':
              return '{"value":[]}';
            default:
              throw new Error('Unexpected peer facility call: ' + operation);
          }
        }
      };
      const boot = () =>
        freshHost(path, Date.now(), { aad: true, peer, route: () => ({ status: 404 }) });
      let engine = await boot();
      const command = (action: string, input: object = {}) =>
        ok(engine.host, 'peer.command', { action, input });
      try {
        const owner = await ok(engine.host, 'owner.bootstrap', null);
        await command('configure', {
          label: 'mobile',
          interfaceName: 'test',
          address: '192.0.2.1',
          port: 0,
          enabled: true
        });
        expect(await command('status')).toMatchObject({ clientOnly: true, listener: 'off' });
        expect(opened).toBe(0);
        const starmap = await starmapInstallation(engine.host);
        const stopped = await ok(engine.host, 'plugin.installations.control', {
          id: starmap.id,
          action: 'disable',
          expectedControlVersion: starmap.controlVersion
        });
        expect(listening).toBe(false);
        await engine.host.engine.suspend();
        await engine.host.engine.resume();
        expect(opened).toBe(0);
        await engine.close();
        engine = await boot();
        await ok(engine.host, 'owner.bootstrap', null);
        for (const [entry, payload] of [
          ['peer.command', { action: 'invite', input: {} }],
          ['account.connection.list', null],
          ['starmap.groups', { action: 'list' }]
        ] as const)
          expect(await raw(engine.host, entry, payload)).toMatchObject({
            ok: true,
            result: { ok: false, status: 503, code: 'plugin_unavailable' }
          });
        expect(opened).toBe(0);
        await ok(engine.host, 'plugin.installations.control', {
          id: starmap.id,
          action: 'enable',
          expectedControlVersion: stopped.controlVersion
        });
        expect(await ok(engine.host, 'account.connection.list', null)).toMatchObject({
          connections: []
        });
        await ok(engine.host, 'starmap.groups', { action: 'list' });
        expect(await command('status')).toMatchObject({
          clientOnly: true,
          listener: 'off',
          device: { deviceId: owner.deviceId }
        });
        expect(opened).toBe(0);
        expect(listening).toBe(false);
      } finally {
        await engine.close();
      }
    });
  }, 60000);

  it('connects, lists, defaults, dispatches and revokes the enterprise model through the real owners', async () => {
    await withFile(async (path) => {
      // The remote state flips to approved BEFORE the status poll below.
      const state = { authorizationState: 'pending' as 'pending' | 'approved' };
      const instanceId = newEntityId();
      const route = (request: TrustedHttpOpenRequest): RemoteAnswer => {
        const url = new URL(request.url);
        switch (url.pathname) {
          case '/api/v1/connection-instance':
            return { status: 200, json: { protocolVersion: 1, instanceId } };
          case '/api/v1/device-access/authorization/start':
            return {
              status: 200,
              json: {
                userCode: 'KEEC-OTES-TAAA-0001',
                secret: 's'.repeat(43),
                expiresAt: futureIso()
              }
            };
          case '/api/v1/device-access/authorization/status':
            return { status: 200, json: { state: state.authorizationState } };
          // The approved state completes IN the status call: the shared core
          // previews the code, then runs the durable consume handshake. The
          // preview facts must agree with the consume answer (accountId/
          // tenantId) exactly as the real service guarantees.
          case '/api/v1/device-access/preview':
            return {
              status: 200,
              json: {
                instanceId,
                accountId: ACCOUNT_ID,
                displayName: '云端用户',
                tenantId: TENANT_ID,
                expiresAt: futureIso()
              }
            };
          case '/api/v1/connectors/devices/pairing/consume':
            return {
              status: 200,
              json: {
                accountId: ACCOUNT_ID,
                tenantId: TENANT_ID,
                deviceId: DEVICE_ID,
                expiresAt: null,
                generation: 1
              }
            };
          case '/api/v1/device-access/identity':
            return {
              status: 200,
              json: {
                instanceId,
                accountId: ACCOUNT_ID,
                deviceId: DEVICE_ID,
                enterprises: [{ id: TENANT_ID, name: '测试企业' }]
              }
            };
          case '/api/v1/device-access/revoke':
            return { status: 200, json: {} };
          case '/api/v1/device-resources/catalog':
            return {
              status: 200,
              json: { accountId: ACCOUNT_ID, models: [CONNECTED_MODEL], agents: [] }
            };
          case '/api/v1/device-resources/model':
            return { status: 200, json: { text: ANSWER, receipts: [] } };
          case '/api/v1/device-resources/conversation':
            return {
              status: 200,
              json: {
                response: {
                  content: request.body?.includes('You name conversations.') ? TITLE : ANSWER,
                  toolCalls: []
                }
              }
            };
          default:
            return { status: 404 };
        }
      };
      const engine = await freshHost(path, Date.now(), {
        aad: true,
        route,
        peer: {
          call(operation) {
            if (operation === 'capabilities') return '{"value":{"relayTls":true}}';
            if (operation === 'poll') return '{"value":[]}';
            if (operation === 'close') return '{"value":true}';
            throw new Error('Unexpected peer operation: ' + operation);
          }
        },
        socket: {
          call(operation) {
            if (operation === 'dispose') return '{"value":true}';
            throw new Error('Unexpected socket operation: ' + operation);
          }
        }
      });
      const services = () =>
        ok(engine.host, 'peer.command', { action: 'remote-services', input: {} });
      try {
        await ok(engine.host, 'owner.bootstrap', { userAgent: 'phase5d-enterprise' });

        // The device-authorization flow itself, over the realm fetch: one
        // start, then an approved status completes the connection.
        await ok(engine.host, 'account.connection.authorization.start', { origin: ORIGIN });
        state.authorizationState = 'approved';
        const status = await ok(engine.host, 'account.connection.authorization.status', null);
        expect(status['state']).toBe('connected');
        const list = await ok(engine.host, 'account.connection.list', null);
        const connectionId = String((list['connections'] as Record<string, unknown>[])[0]!['id']);
        expect(await services()).toMatchObject({
          services: [{ id: connectionId, baseUrl: ORIGIN, instanceId }]
        });
        const catalogCommand = { action: 'catalog', connectionId, input: {} };
        expect(await ok(engine.host, 'account.resources', catalogCommand)).toMatchObject({
          status: 200,
          body: { accountId: ACCOUNT_ID, models: [CONNECTED_MODEL], agents: [] }
        });
        expect(
          await ok(engine.host, 'account.resources', {
            action: 'model',
            connectionId,
            input: {
              tenantId: TENANT_ID,
              resourceId: CONNECTED_MODEL.id,
              messages: [{ role: 'user', text: USER_TEXT }]
            }
          })
        ).toMatchObject({ status: 200, body: { text: ANSWER } });

        // ENTERPRISE-ONLY CATALOG — no personal provider exists anywhere in
        // this database. The desktop merge condition, verbatim:
        const execution = await ok(engine.host, 'model.catalog', { view: 'execution' });
        const executionRows = execution['data'] as Record<string, unknown>[];
        expect(executionRows).toHaveLength(1);
        const connected = executionRows[0]!;
        expect(String(connected['modelId'])).toMatch(/^connected\//u);
        expect(connected['modelSource']).toBe('enterprise');
        expect(connected['name']).toBe('GLM-5.3 企业版');
        expect(connected['providerName']).toBe('智谱');
        const connectedId = String(connected['modelId']);

        // The plain default view (full/language) does NOT merge connected
        // rows; full+all does; embedding never does.
        const plain = await ok(engine.host, 'model.catalog', null);
        expect(plain['data'] as Record<string, unknown>[]).toHaveLength(0);
        const fullAll = await ok(engine.host, 'model.catalog', {
          view: 'full',
          operation: 'all'
        });
        expect(fullAll['data'] as Record<string, unknown>[]).toHaveLength(1);
        const embedding = await ok(engine.host, 'model.catalog', { operation: 'embedding' });
        expect(embedding['data'] as Record<string, unknown>[]).toHaveLength(0);

        // RUNTIME-MODE READINESS from the connected model + fetch alone.
        const modes = await ok(engine.host, 'runtime.modes', null);
        const adaptive = (modes['items'] as Record<string, unknown>[]).find(
          (item) => item['legacyKey'] === 'adaptive'
        );
        expect(adaptive).toMatchObject({ available: true, reasonCode: '' });
        expect(modes['defaultId']).toBe(adaptive!['id']);

        // DEFAULT: auto resolves to the preferred connected model.
        const auto = await ok(engine.host, 'model.default.get', null);
        expect(auto).toMatchObject({
          defaultModelId: 'auto',
          effectiveModelId: connectedId,
          available: true
        });
        expect(auto['displayName']).toBe('GLM-5.3 企业版');

        // SAVE the connected identifier; the reload answers the SAME
        // effective identifier the composer's next read serves.
        expect(
          await ok(engine.host, 'model.settings.save', {
            defaultModelId: connectedId,
            defaultModelName: 'Untrusted label'
          })
        ).toEqual({ defaultModelId: connectedId, defaultModelName: 'GLM-5.3 企业版' });
        const saved = await ok(engine.host, 'model.default.save', {
          defaultModelId: connectedId
        });
        expect(saved).toMatchObject({
          defaultModelId: connectedId,
          effectiveModelId: connectedId,
          available: true
        });
        const reread = await ok(engine.host, 'model.default.get', null);
        expect(reread).toEqual(saved);

        // The native agent row reports the lane ready (same live facts).
        const agents = await ok(engine.host, 'agent.catalog', null);
        expect((agents['agents'] as Record<string, unknown>[])[0]).toMatchObject({
          executionAvailable: true,
          missing: []
        });

        // DISPATCH consumes the SAVED identifier: a real submitted turn runs
        // through the connected model and settles with the enterprise answer.
        const draft = (await ok(engine.host, 'session.draft.create', null))['body'] as Record<
          string,
          unknown
        >;
        const submissionToken = String(draft['submissionToken']);
        const payload = { kind: 'advance' as const, text: USER_TEXT };
        const submitted = await ok(engine.host, 'session.input.submit', {
          submissionToken,
          ...payload
        });
        expect(submitted['ok']).toBe(true);
        const sessionId = String(submitted['sessionId']);
        await kickUntil(
          engine.host,
          submissionToken,
          payload,
          async () => {
            const page = await pollEvents(engine.host, sessionId);
            return (
              settledPayloads(page).length > 0 &&
              page.events.some(
                (event) =>
                  event['type'] === 'session.renamed' &&
                  (event['payload'] as { title: string }).title === TITLE
              )
            );
          },
          'the enterprise run settlement and generated title'
        );
        const settled = settledPayloads(await pollEvents(engine.host, sessionId))[0]!;
        expect(settled['status']).toBe('succeeded');
        expect(settled['outputLength']).toBe(ANSWER.length);

        const conversations = engine.http.calls.filter(
          (call) => call.pathname === '/api/v1/device-resources/conversation'
        );
        expect(conversations).toHaveLength(2);
        expect(
          conversations.filter(({ body }) =>
            JSON.stringify(body['instructions'])?.includes('You name conversations.')
          )
        ).toHaveLength(1);
        for (const { body, bearer } of conversations) {
          expect(body['resourceId']).toBe(CONNECTED_MODEL.id);
          expect(body['tenantId']).toBe(TENANT_ID);
          expect(bearer).toMatch(/^[A-Za-z0-9_-]{43}$/u);
          expect(JSON.stringify(body['transcript'])).toContain(USER_TEXT);
        }

        // REVOKE: the durable truth updates everywhere on the next read.
        const starmap = await starmapInstallation(engine.host);
        const stopped = await ok(engine.host, 'plugin.installations.control', {
          id: starmap.id,
          action: 'disable',
          expectedControlVersion: starmap.controlVersion
        });
        const remoteCalls = engine.http.calls.length;
        expect(
          await raw(engine.host, 'account.connection.authorization.start', { origin: ORIGIN })
        ).toMatchObject({ ok: true, result: { status: 503, code: 'plugin_unavailable' } });
        expect(await raw(engine.host, 'account.resources', catalogCommand)).toMatchObject({
          ok: true,
          result: { status: 503, code: 'plugin_unavailable' }
        });
        expect(engine.http.calls).toHaveLength(remoteCalls);
        await ok(engine.host, 'plugin.installations.control', {
          id: starmap.id,
          action: 'enable',
          expectedControlVersion: stopped.controlVersion
        });
        expect(await ok(engine.host, 'account.connection.list', null)).toMatchObject({
          connections: [{ id: connectionId, state: 'connected', deviceId: DEVICE_ID }]
        });
        const revoked = await ok(engine.host, 'account.connection.revoke', { connectionId });
        expect(revoked).toMatchObject({ state: 'revoked' });
        expect(await services()).toEqual({ services: [] });
        const callsAfterRevoke = engine.http.calls.length;
        expect(await ok(engine.host, 'account.resources', catalogCommand)).toMatchObject({
          status: 403,
          body: { error: { code: 'device_access_revoked' } }
        });
        expect(engine.http.calls).toHaveLength(callsAfterRevoke);

        const afterRevoke = await ok(engine.host, 'model.default.get', null);
        expect(afterRevoke).toMatchObject({
          defaultModelId: connectedId,
          effectiveModelId: null,
          available: false
        });
        const catalogAfter = await ok(engine.host, 'model.catalog', { view: 'execution' });
        expect(
          (catalogAfter['data'] as Record<string, unknown>[]).filter(
            (row) => row['modelSource'] === 'enterprise'
          )
        ).toHaveLength(0);
        const modesAfter = await ok(engine.host, 'runtime.modes', null);
        const adaptiveAfter = (modesAfter['items'] as Record<string, unknown>[]).find(
          (item) => item['legacyKey'] === 'adaptive'
        );
        expect(adaptiveAfter).toMatchObject({
          available: false,
          reasonCode: 'mode_contract_unsatisfied'
        });
        expect(modesAfter['defaultId']).toBe('');

        // Saving the DEAD connected identifier is the registrar's typed
        // refusal, crossed as the entry's own verdict — never a stale
        // default the next dispatch cannot honor.
        const refused = (await raw(engine.host, 'model.default.save', {
          defaultModelId: connectedId
        })) as Settlement;
        const legacy = (await raw(engine.host, 'model.settings.save', {
          defaultModelId: connectedId
        })) as Settlement;
        expect(legacy.ok).toBe(true);
        expect(legacy.result).toEqual(refused.result);
        expect(refused.ok).toBe(true);
        expect(refused.result).toMatchObject({
          ok: false,
          code: 'model_not_authorized',
          status: 403
        });
      } finally {
        await engine.close();
      }
    });
  }, 120_000);

  it('refuses initialization when the device key cannot be bound to its AAD', async () => {
    await withFile(async (path) => {
      await expect(
        freshHost(path, Date.now(), {
          aad: false,
          route: () => ({ status: 404 })
        })
      ).rejects.toMatchObject({ code: 'trusted_facility_invalid' });
    });
  });

  it('saves and reloads a personal default without any remote connection', async () => {
    await withFile(async (path) => {
      const engine = await freshHost(path, Date.now(), {
        aad: true,
        route: () => ({ status: 404 })
      });
      try {
        await ok(engine.host, 'owner.bootstrap', { userAgent: 'phase5d-personal' });
        const links = await ok(engine.host, 'account.connection.list', null);
        expect(links['connections']).toEqual([]);

        // Personal provider + model + preference through the REAL service.
        const provider = await ok(engine.host, 'model.provider.save', {
          providerKey: 'zai',
          name: 'Personal Provider',
          baseUrl: PROVIDER_BASE_URL,
          apiKey: PROVIDER_API_KEY
        });
        await ok(engine.host, 'model.model.save', {
          providerId: (provider['body'] as { data: Record<string, unknown> }).data['id'],
          modelId: PERSONAL_MODEL_ID,
          displayName: 'GLM Personal'
        });
        await ok(engine.host, 'model.settings.save', {
          defaultModelId: PERSONAL_MODEL_ID
        });

        const saved = await ok(engine.host, 'model.default.save', {
          defaultModelId: PERSONAL_MODEL_ID
        });
        expect(saved).toMatchObject({
          defaultModelId: PERSONAL_MODEL_ID,
          effectiveModelId: PERSONAL_MODEL_ID,
          available: true
        });
        const reread = await ok(engine.host, 'model.default.get', null);
        expect(reread).toEqual(saved);

        // The authorized execution catalog lists the personal row.
        const execution = await ok(engine.host, 'model.catalog', { view: 'execution' });
        const rows = execution['data'] as Record<string, unknown>[];
        expect(rows).toHaveLength(1);
        expect(rows[0]!['modelSource']).not.toBe('enterprise');

        // The connection authority rejects an identifier without a live link.
        const refused = (await raw(engine.host, 'model.default.save', {
          defaultModelId: 'connected/conn-1/dev-1/tenant-1/res-1'
        })) as Settlement;
        expect(refused.ok).toBe(true);
        expect(refused.result).toMatchObject({
          ok: false,
          code: 'model_not_authorized',
          status: 403
        });
      } finally {
        await engine.close();
      }
    });
  }, 60_000);
});

it.each(['ios', 'android'] as const)(
  'connects Feishu entirely on %s, recovers after re-entry and checks the plugin on use',
  async (platform) => {
    await withFile(async (path) => {
      let now = Date.now();
      let blockConsent = true;
      let scope = 'offline_access task:task:read';
      const files = nativeBytes().facility;
      const start = () =>
        freshHost(path, now, {
          aad: true,
          now: () => now,
          platform,
          files,
          route: (request) => mobileFeishuReply(request, { scope, blockConsent })
        });
      let engine = await start();
      const invoke = async (payload: unknown) => {
        const result = await ok(engine.host, 'feishu.personal', payload);
        expect(JSON.stringify(result)).not.toContain('private-');
        return result;
      };
      try {
        await ok(engine.host, 'owner.bootstrap', null);
        expect(await invoke({ action: 'status' })).toEqual({ phase: 'idle' });
        const registration = await invoke({ action: 'connect', access: 'tasks' });
        expect(registration).toMatchObject({
          phase: 'waiting',
          stage: 'application',
          userCode: 'USER-42'
        });
        expect(await invoke({ action: 'poll', id: registration.id })).toEqual(registration);
        expect(engine.http.calls).toHaveLength(1);
        now += 1100;
        const pending = { phase: 'registered', id: registration.id };
        expect(await invoke({ action: 'poll', id: registration.id })).toEqual(pending);
        expect(await invoke({ action: 'status' })).toEqual(pending);
        blockConsent = false;
        const consent = await invoke({ action: 'poll', id: registration.id });
        expect(consent).toMatchObject({ phase: 'waiting', stage: 'consent' });
        await engine.close();
        const bytes = await readFile(path);
        expect(bytes.includes('private-device-code')).toBe(false);
        expect(bytes.includes('private-client-secret')).toBe(false);
        engine = await start();
        await ok(engine.host, 'owner.bootstrap', null);
        expect(await invoke({ action: 'status' })).toEqual(consent);
        now += 1100;
        const id = consent.id;
        expect(await invoke({ action: 'poll', id })).toEqual({
          phase: 'connected',
          id,
          access: 'tasks',
          label: '本机用户'
        });
        expect(await invoke({ action: 'calendars', id })).toEqual({
          phase: 'error',
          reason: 'denied'
        });
        expect(await invoke({ action: 'disconnect', id: registration.id })).toEqual({
          phase: 'error',
          reason: 'changed'
        });
        now += 17000;
        for (const result of await Promise.all([
          invoke({ action: 'tasks', id }),
          invoke({ action: 'tasks', id })
        ]))
          expect(result).toMatchObject({
            phase: 'tasks',
            items: [{ title: '核对日程', guid: 'guid' }]
          });
        expect(
          engine.http.calls.filter((call) => call.body['grant_type'] === 'refresh_token')
        ).toHaveLength(1);
        expect(engine.http.calls.at(-1)?.bearer).toBe('rotated-private');
        expect(await invoke({ action: 'disconnect', id })).toEqual({ phase: 'idle' });
        scope = 'calendar:calendar:read calendar:calendar.event:read offline_access';
        const application = await invoke({ action: 'connect', access: 'calendar' });
        now += 1100;
        const calendar = await invoke({ action: 'poll', id: application.id });
        now += 1100;
        const calendarId = calendar.id;
        expect(await invoke({ action: 'poll', id: calendarId })).toMatchObject({
          phase: 'connected',
          access: 'calendar'
        });
        expect(await invoke({ action: 'tasks', id: calendarId })).toEqual({
          phase: 'error',
          reason: 'denied'
        });
        expect(await invoke({ action: 'calendars', id: calendarId })).toMatchObject({
          phase: 'calendars',
          items: [{ calendarId: 'main', title: '日程' }]
        });
        expect(
          await invoke({
            action: 'events',
            id: calendarId,
            calendarId: 'main',
            from: '2026-12-01T00:00:00.000Z',
            to: '2026-12-02T00:00:00.000Z'
          })
        ).toMatchObject({ phase: 'events', items: [{ title: '评审' }] });
        const packages = (await receiveMobileTransferredResult(
          await ok(engine.host, 'plugin.packages.list', null),
          {
            expectedEntry: 'plugin.packages.list',
            read: (payload) => ok(engine.host, 'result.read', payload),
            release: (payload) => ok(engine.host, 'result.release', payload)
          }
        )) as { packages: { packageKey: string; declaredCapabilities: { id: string }[] }[] };
        const feishu = packages.packages.find(
          (item) => item.packageKey === '@keeco/plugins/feishu'
        )!;
        expect(feishu.declaredCapabilities.map((item) => item.id).sort()).toEqual(
          [
            'feishu-calendar.list-calendars',
            'feishu-calendar.read-events',
            'feishu-task.get-my-tasks',
            'feishu-workspace.read-document',
            'feishu-workspace.list-document-blocks',
            'feishu-workspace.get-wiki-node',
            'feishu-workspace.list-wiki-spaces',
            'feishu-workspace.list-wiki-nodes',
            'feishu-drive.list-files',
            'feishu-drive.search-documents',
            'feishu-sheets.list-sheets',
            'feishu-sheets.read-sheet-range',
            'feishu-base.table-list',
            'feishu-base.field-list',
            'feishu-base.read-base-records',
            'feishu-minutes.search',
            'feishu-minutes.detail',
            'feishu-minutes.artifacts'
          ].sort()
        );
        const listing = await ok(engine.host, 'plugin.installations.list', null);
        const rows = (await receiveMobileTransferredResult(listing, {
          expectedEntry: 'plugin.installations.list',
          read: (payload) => ok(engine.host, 'result.read', payload),
          release: (payload) => ok(engine.host, 'result.release', payload)
        })) as {
          installation: { id: string; controlVersion: number };
          revision: { packageKey: string };
        }[];
        const row = rows.find((row) => row.revision.packageKey === '@keeco/plugins/feishu')!;
        await ok(engine.host, 'plugin.installations.control', {
          action: 'disable',
          id: row.installation.id,
          expectedControlVersion: row.installation.controlVersion
        });
        const prior = engine.http.calls.length;
        expect(await invoke({ action: 'calendars', id: calendarId })).toEqual({
          phase: 'error',
          reason: 'unavailable'
        });
        expect(engine.http.calls).toHaveLength(prior);
      } finally {
        await engine.close();
      }
      expect((await readFile(path)).includes('private-refresh-token')).toBe(false);
    });
  },
  60_000
);

it('Feishu public bridge rejects internal queries, missing, unknown or repeated optional grants', () => {
  for (const request of [
    {
      action: 'query',
      tool: 'feishu-mail.get-message',
      args: {},
      id: '019a0245-3b42-7000-8000-000000000001'
    },
    { action: 'connect', access: 'extra' },
    { action: 'connect', access: 'both', groups: ['mail', 'mail'] },
    { action: 'connect', access: 'tasks', groups: ['send-message'] }
  ])
    expect(mobileFeishuRequest.safeParse(request).success).toBe(false);
});

it.each(['ios', 'android'] as const)(
  'Feishu on %s never accepts partially granted message scopes',
  async (platform) => {
    await withFile(async (path) => {
      let now = Date.now();
      const scope = [
        ...new Set([
          'offline_access',
          ...mobileFeishuReads.filter((t) => t.group === 'im').flatMap((t) => t.scopes)
        ])
      ].join(' ');
      const missing = 'im:message.p2p_msg:get_as_user';
      expect(scope).toContain(missing);
      const engine = await freshHost(path, now, {
        aad: true,
        now: () => now,
        platform,
        files: nativeBytes().facility,
        route: (request) => {
          const result = mobileFeishuReply(request, { scope });
          if (request.url.endsWith('/oauth/v3/token'))
            return {
              ...result,
              json: { ...(result.json as object), scope: scope.replace(missing, '') }
            };
          return result;
        }
      });
      try {
        await ok(engine.host, 'owner.bootstrap', null);
        const grant = (payload: unknown) => ok(engine.host, 'feishu.personal', payload);
        const app = await grant({ action: 'connect', access: 'extra', groups: ['im'] });
        now += 1100;
        const consent = await grant({ action: 'poll', id: app.id });
        expect(consent.stage).toBe('consent');
        now += 1100;
        expect(await grant({ action: 'poll', id: consent.id })).toEqual({
          phase: 'error',
          reason: 'denied'
        });
        expect(await grant({ action: 'status' })).toEqual({ phase: 'idle' });
      } finally {
        await engine.close();
      }
    });
  },
  60000
);
