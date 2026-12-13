import { mobileTestSecrets } from './helpers/mobile-secrets.js';
import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { createHash, randomBytes, webcrypto } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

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
  TrustedTimerFacility
} from '../apps/mobile/src/trusted-abi.js';
import { NodeSqliteBinding } from './helpers/mobile-sqlite-binding.js';

/**
 * Phase 5d FULL CHAT VERTICAL SLICE verification (2026-10-23): a real
 * conversation through the REAL execution stack inside the closed trusted
 * bundle — SessionService admission, ExecutionBindingAuthority,
 * AgentRunService, the personal-local dispatch client over the sealed
 * catalog credential, and the OpenAI-chat protocol adapter — with the ONLY
 * substituted layer being the native https/timers/async facilities, faked
 * HERE exactly at their ABI contract (the same grammar
 * TrustedQuickJsEngine.kt pushes through `__keecoPumpAsync`).
 *
 * What these assertions pin, end to end:
 *
 *  - admission → Run → transport: `session.draft.create` +
 *    `session.input.submit` accept a real message; the pump claims it,
 *    submits a durable Run and dispatches its model-call intent; the realm
 *    `fetch` (installed from the facilities) issues ONE https POST to
 *    `{base}/v1/chat/completions` with the bearer key OPENED from the
 *    keystore-sealed credential — the dispatch chain's per-call
 *    re-resolution, not a stored token;
 *  - incremental output BEFORE settlement: `session.events.poll` serves
 *    live assistant preview frames (byte-string SSE chunks → UTF-8 stream
 *    decode → model deltas → preview tail) while the durable page still has
 *    NO terminal event, then the committed projection lands `run.settled`;
 *  - stop: `session.control` stop on a held-open stream cancels the native
 *    http job (the fake sees cancel, the transport error is `cancelled`)
 *    and the Run settles honestly as canceled — never a fabricated answer;
 *  - credential failure: an HTTP 401 from the provider fails the Run
 *    durably (no preview text, no fake success) and the lane RECOVERS on
 *    the next submission once the provider answers;
 *  - lost-ack idempotency: resubmitting the SAME submissionToken replays
 *    the SAME input (replayed: true, same inputId) instead of duplicating;
 *  - restart recovery: a fresh engine over the same database file lists
 *    the session, reads the durable history (user message + committed
 *    agent item) and the durable event tail, with an honestly EMPTY
 *    preview tail;
 *  - >50 sessions page through `session.list` with the real cursor to
 *    exhaustion;
 *  - lifecycle: `close()` with a live streaming job disconnects it (the
 *    facility sees cancel), clears every native timer and leaves the
 *    engine `closed`.
 *
 * The fake facilities are CONTRACT FAITHFUL, not product fallbacks: every
 * event is deferred (never delivered inline inside a facility call — the
 * realm registers its read waiters only after the call returns, exactly
 * the native pump's ordering), each `read()` is answered by exactly one
 * chunk/end/error, terminals are end XOR error, and cancels surface as
 * `http_error: cancelled`.
 */

const BUNDLE_FILE = join(process.cwd(), 'apps/mobile/dist-trusted/trusted-identity.js');
const SETTINGS = { sessionTtlMs: 60_000, rememberMeTtlMs: 600_000 };

const PROVIDER_BASE_URL = 'https://api.example.com/v1';
const PROVIDER_API_KEY = 'sk-test-1234567890abcdef';
const MODEL_ID = 'glm-5.3';

const USER_TEXT = '请介绍一下 KeeCo 的受信执行域。';
// Each piece clears the service's 64-char inline flush bound, so preview
// frames publish promptly per chunk without waiting on the 40ms coalescer.
const PIECE_1 = `受信执行域第一段流式回复：${'一'.repeat(60)}`;
const PIECE_2 = `受信执行域第二段流式回复：${'二'.repeat(60)}`;
const ANSWER = PIECE_1 + PIECE_2;

const sseData = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`;
const deltaChunk = (text: string): string =>
  sseData({ choices: [{ index: 0, delta: { content: text } }] });
const finishChunk = (): string =>
  sseData({
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    usage: { prompt_tokens: 12, completion_tokens: 34, total_tokens: 46 }
  }) + 'data: [DONE]\n\n';

/** UTF-8 bytes as the wire's byte string (code unit i IS byte i). */
const byteString = (text: string): string => Buffer.from(text, 'utf8').toString('latin1');

// -- fake native facilities (contract-faithful, test-scripted) ----------------

/**
 * The async pump facility: captures the realm's ONE sink and delivers event
 * batches to it the way native does — DEFERRED, never inline inside a
 * facility call (the realm registers waiters after the call returns).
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

  get liveCount(): number {
    return this.handles.size;
  }

  dispose(): void {
    for (const id of [...this.handles.keys()]) this.clear(id);
  }
}

/** One scripted provider response. */
type ScriptedResponse =
  | { kind: 'sse'; mode: 'auto' | 'gated'; chunks: readonly string[] }
  | { kind: 'hold'; firstChunk: string }
  | { kind: 'hold-headers' }
  | { kind: 'status'; status: number };

interface FakeJob {
  readonly response: ScriptedResponse;
  delivered: number;
  done: boolean;
}

/**
 * The bounded native https transport, scripted per job. `gated`/`hold`
 * modes hand chunk release to the TEST (controlled incremental streaming);
 * `auto` streams chunks one per read like a live provider.
 */
class FakeHttp implements TrustedHttpFacility {
  readonly opened: TrustedHttpOpenRequest[] = [];
  readonly cancelled: number[] = [];
  reads = 0;
  private readonly queue: ScriptedResponse[] = [];
  private readonly jobs = new Map<number, FakeJob>();
  private nextJobId = 1;

  constructor(private readonly events: FakeAsyncEvents) {}

  enqueue(response: ScriptedResponse): void {
    this.queue.push(response);
  }

  open(request: TrustedHttpOpenRequest): { jobId: number } {
    const jobId = this.nextJobId++;
    this.opened.push(request);
    const response = this.queue.shift() ?? { kind: 'status', status: 500 };
    this.jobs.set(jobId, { response, delivered: 0, done: false });
    // Headers arrive as the FIRST event, deferred — never a return value
    // (the realm's headers waiter registers after open() returns). A
    // hold-headers job NEVER delivers them until stepped: the headers
    // waiter stays pending, exactly a connect/headers-stall on the wire.
    if (response.kind !== 'hold-headers') {
      this.events.deliver([
        response.kind === 'status'
          ? {
              kind: 'http_headers',
              jobId,
              status: response.status,
              headers: { 'content-type': 'application/json' }
            }
          : {
              kind: 'http_headers',
              jobId,
              status: 200,
              headers: { 'content-type': 'text/event-stream' }
            }
      ]);
    }
    return { jobId };
  }

  read(jobId: number): void {
    const job = this.jobs.get(jobId);
    if (job === undefined || job.done) return;
    this.reads += 1;
    if (job.response.kind === 'sse' && job.response.mode === 'auto') this.step(jobId);
  }

  cancel(jobId: number): void {
    this.cancelled.push(jobId);
    const job = this.jobs.get(jobId);
    if (job === undefined || job.done) return;
    job.done = true;
    this.events.deliver([{ kind: 'http_error', jobId, code: 'cancelled' }]);
  }

  /**
   * Test-controlled release of the NEXT chunk/end for a gated or held job
   * (the stand-in for native bytes arriving on the socket). Returns false
   * when the job will produce nothing more without a cancel.
   */
  step(jobId: number): boolean {
    const job = this.jobs.get(jobId);
    if (job === undefined || job.done) return false;
    if (job.response.kind === 'status') return false;
    if (job.response.kind === 'hold-headers') {
      if (job.delivered > 0) return false; // headers released once, then nothing
      job.delivered = 1;
      this.events.deliver([
        {
          kind: 'http_headers',
          jobId,
          status: 200,
          headers: { 'content-type': 'text/event-stream' }
        }
      ]);
      return true;
    }
    if (job.response.kind === 'hold') {
      if (job.delivered > 0) return false; // held open: nothing until cancel
      job.delivered = 1;
      this.events.deliver([{ kind: 'http_chunk', jobId, b: byteString(job.response.firstChunk) }]);
      return true;
    }
    const chunks = job.response.chunks;
    if (job.delivered < chunks.length) {
      const chunk = chunks[job.delivered]!;
      job.delivered += 1;
      this.events.deliver([{ kind: 'http_chunk', jobId, b: byteString(chunk) }]);
      return true;
    }
    job.done = true;
    this.events.deliver([{ kind: 'http_end', jobId }]);
    return true;
  }

  latestJobId(): number {
    return this.nextJobId - 1;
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
  const result = settlement.result as Record<string, unknown>;
  // A shared route answers `{ ok, status, body }` when its status is not 200.
  return result?.['ok'] === true && typeof result['status'] === 'number' && 'body' in result
    ? (result['body'] as Record<string, unknown>)
    : result;
}

async function raw(host: TrustedEngineHost, entry: string, payload: unknown): Promise<unknown> {
  return host.invoke(entry, payload);
}

interface ChatHost {
  host: TrustedEngineHost;
  binding: NodeSqliteBinding;
  http: FakeHttp;
  timers: FakeTimers;
  /** Direct realm evaluation (the globals the bundle itself runs with). */
  evalInRealm: (code: string) => unknown;
  close: () => Promise<void>;
}

/**
 * A fresh engine over the given file with the FULL phase-5d facility set
 * (crypto/sqlite/clock/secrets/http/timers/async) — the composition the
 * native shell injects since phase 5d, so the realm standard surface
 * (fetch/timers/streams) installs and the execution lane is real.
 */
async function freshChatHost(path: string, clockMs: number): Promise<ChatHost> {
  const source = await readFile(BUNDLE_FILE, 'utf8');
  const context = createContext(Object.create(null));
  // BARE-VM poverty proof, same rule as the phase 5b harness: the realm has
  // no TextEncoder/TextDecoder/Buffer — everything standard arrives ONLY
  // through the facilities below.
  const missing = runInContext(
    '({ te: typeof TextEncoder, td: typeof TextDecoder, buf: typeof Buffer })',
    context
  ) as { te: string; td: string; buf: string };
  expect(missing).toEqual({ te: 'undefined', td: 'undefined', buf: 'undefined' });
  runInContext('try { delete globalThis.TextEncoder } catch {};', context);
  runInContext('try { delete globalThis.TextDecoder } catch {};', context);
  runInContext(source, context);
  const bundle = runInContext('keecoTrusted', context) as TrustedBundleGlobal;
  const binding = new NodeSqliteBinding(path, new DatabaseSync(path));
  const secretsFacility = mobileTestSecrets(path);
  const events = new FakeAsyncEvents();
  const timers = new FakeTimers(events);
  const http = new FakeHttp(events);
  const { host } = adoptTrustedBundle(bundle, TRUSTED_HOST_ABI, nodeTimer);
  let closed = false;
  await host.engine.initialize({
    facilities: {
      crypto: cryptoFacility,
      sqlite: binding,
      clock: { now: () => clockMs },
      secrets: secretsFacility,
      http,
      timers,
      async: events
    },
    settings: SETTINGS
  });
  return {
    host,
    binding,
    http,
    timers,
    // Direct realm evaluation for the standard-surface proofs below (the
    // realm's structuredClone/TextDecoder are the globals the bundle runs
    // with — the ONLY substitution-free way to pin their semantics).
    evalInRealm: (code: string): unknown => runInContext(code, context),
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
  const directory = await mkdtemp(join(tmpdir(), 'keeco-chat-execution-'));
  const path = join(directory, 'keeco.sqlite3');
  try {
    await work(path);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Bounded await-until (5ms probe cadence) — no fixed sleeps. */
async function waitFor(
  probe: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 15_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await probe()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/**
 * Drive pump passes with the CLIENT RETRY the product itself performs after
 * a lost ack: resubmitting the SAME token (same payload digest) replays the
 * accepted input and re-kicks the single-flight loop — which is also the
 * idempotency behavior under test elsewhere in this file.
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

/** Provider + model + default preference through the REAL catalog service. */
async function configureModel(host: TrustedEngineHost): Promise<void> {
  const provider = await ok(host, 'model.provider.save', {
    providerKey: 'zai',
    name: 'Test Provider',
    baseUrl: PROVIDER_BASE_URL,
    apiKey: PROVIDER_API_KEY
  });
  await ok(host, 'model.model.save', {
    providerId: (provider['data'] as Record<string, unknown>)['id'],
    modelId: MODEL_ID,
    displayName: 'GLM Test'
  });
  await ok(host, 'model.settings.save', { defaultModelId: MODEL_ID });
}

type PollResult = {
  events: Record<string, unknown>[];
  cursor: string;
  resyncRequired: boolean;
  policyRevision: number;
  previews: { seq: number; frame: Record<string, unknown> }[];
  nextPreviewSeq: number;
  previewPending: boolean;
  previewsTruncated: boolean;
};

async function pollEvents(
  host: TrustedEngineHost,
  sessionId: string,
  previewSeq?: number
): Promise<PollResult> {
  let page = (await ok(host, 'session.events.poll', {
    sessionId,
    ...(previewSeq !== undefined ? { previewSeq } : {})
  })) as unknown as PollResult & { eventsPending?: boolean; cursor: string };
  const events = [...page.events],
    previews = [...page.previews];
  while (page.eventsPending) {
    page = (await ok(host, 'session.events.poll', {
      sessionId,
      cursor: page.cursor,
      previewSeq: page.nextPreviewSeq
    })) as unknown as typeof page;
    events.push(...page.events);
    previews.push(...page.previews);
  }
  return { ...page, events, previews };
}

const textPreviews = (poll: PollResult): string[] =>
  poll.previews
    .filter(({ frame }) => frame['contentKind'] === 'text')
    .map(({ frame }) => String(frame['delta']));

const settledPayloads = (poll: PollResult): Record<string, unknown>[] =>
  poll.events
    .filter((event) => event['type'] === 'run.settled')
    .map((event) => event['payload'] as Record<string, unknown>);

// -- the scenarios --------------------------------------------------------------

describe('trusted chat execution slice (phase 5d full vertical)', () => {
  it('streams a real conversation end to end and recovers it after restart', async () => {
    await withFile(async (path) => {
      const engine = await freshChatHost(path, Date.now());
      let sessionId: string | undefined;
      try {
        await ok(engine.host, 'owner.bootstrap', { userAgent: 'phase5d-chat' });
        // Computed truth WITH the transport facilities present: only the
        // model configuration gap remains before setup.
        const before = await ok(engine.host, 'agent.catalog', null);
        expect((before['agents'] as Record<string, unknown>[])[0]).toMatchObject({
          executionAvailable: false,
          missing: ['model_configuration']
        });

        await configureModel(engine.host);
        const catalog = await ok(engine.host, 'agent.catalog', null);
        expect((catalog['agents'] as Record<string, unknown>[])[0]).toMatchObject({
          executionAvailable: true,
          missing: []
        });

        // Controlled incremental streaming: the provider releases each SSE
        // chunk only when the test steps it.
        engine.http.enqueue({
          kind: 'sse',
          mode: 'gated',
          chunks: [deltaChunk(PIECE_1), deltaChunk(PIECE_2), finishChunk()]
        });

        const draft = await ok(engine.host, 'session.draft.create', null);
        const submissionToken = String(draft['submissionToken']);
        const payload = { kind: 'advance' as const, text: USER_TEXT };
        const submitted = (await ok(engine.host, 'session.input.submit', {
          submissionToken,
          ...payload
        })) as Record<string, unknown>;
        expect(submitted['ok']).toBe(true);
        sessionId = String(submitted['sessionId']);
        const inputId = String(submitted['inputId']);

        // The transport request: one https POST over the OPENED sealed
        // credential, streaming, to the provider's chat-completions route.
        await waitFor(() => engine.http.opened.length === 1, 'the model https request');
        const owner = engine.binding.execute(
          'SELECT owner_id,device_id,device_name FROM host_owners WHERE singleton=1',
          []
        ).rows[0];
        const sealed = engine.binding.execute(
          'SELECT binding FROM agent_runs WHERE session_id=? AND binding IS NOT NULL',
          [sessionId]
        ).rows[0];
        const acceptedBinding = JSON.parse(String(sealed?.['binding']));
        const boundTools: string[] = acceptedBinding.tools.map(
          (tool: { capability: string }) => tool.capability
        );
        expect(boundTools).toEqual(
          expect.arrayContaining([
            'meeting.transcript.read',
            'meeting.transcript.wait',
            'meeting.notes.update'
          ])
        );
        expect(
          boundTools.filter((id) =>
            /^session[._](?:office|meeting|model|continuation)(?:[._]|$)/.test(id)
          )
        ).toEqual([]);
        const acceptedPrincipal = acceptedBinding.principal;
        expect(acceptedPrincipal).toMatchObject({
          source: 'trusted-local',
          localOwnerAuthentication: {
            kind: 'local-owner',
            ownerId: owner?.['owner_id'],
            deviceId: owner?.['device_id'],
            proof: { kind: 'loopback', channel: 'trusted-host' }
          }
        });
        expect(acceptedPrincipal).not.toHaveProperty('accountAuthentication');
        const request = engine.http.opened[0]!;
        expect(request.url).toBe(`${PROVIDER_BASE_URL}/chat/completions`);
        expect(request.method).toBe('POST');
        expect(request.headers['authorization']).toBe(`Bearer ${PROVIDER_API_KEY}`);
        const wireBody = JSON.parse(request.body ?? '{}') as Record<string, unknown>;
        expect(wireBody['model']).toBe(MODEL_ID);
        expect(wireBody['stream']).toBe(true);
        expect(JSON.stringify(wireBody['messages'])).toContain(USER_TEXT);

        // Chunk 1: preview text arrives BEFORE any terminal event.
        await waitFor(() => engine.http.reads >= 1, 'the first stream read');
        expect(engine.http.step(engine.http.latestJobId())).toBe(true);
        await waitFor(
          async () => (await pollEvents(engine.host, sessionId!)).previews.length > 0,
          'the first preview frame'
        );
        const midStream = await pollEvents(engine.host, sessionId);
        expect(textPreviews(midStream)).toEqual([PIECE_1]);
        const previewItemId = String(midStream.previews[0]!.frame['itemId']);
        expect(previewItemId.startsWith('message:')).toBe(true);
        // The durable page has the accepted input but NO settlement yet.
        expect(midStream.events.some((event) => event['type'] === 'input.accepted')).toBe(true);
        expect(settledPayloads(midStream)).toEqual([]);

        // Chunk 2: the next poll continues at nextPreviewSeq — only NEW
        // frames return (the dedup/replay cursor contract).
        await waitFor(() => engine.http.reads >= 2, 'the second stream read');
        expect(engine.http.step(engine.http.latestJobId())).toBe(true);
        await waitFor(
          async () =>
            (await pollEvents(engine.host, sessionId!, midStream.nextPreviewSeq)).previews.length >
            0,
          'the second preview frame'
        );
        const continued = await pollEvents(engine.host, sessionId, midStream.nextPreviewSeq);
        expect(textPreviews(continued)).toEqual([PIECE_2]);
        expect(continued.previews[0]!.seq).toBeGreaterThan(midStream.nextPreviewSeq);

        // Terminal: [DONE] closes the stream, the Run settles and the
        // committed projection lands durably.
        await waitFor(() => engine.http.reads >= 3, 'the terminal stream read');
        expect(engine.http.step(engine.http.latestJobId())).toBe(true);
        await kickUntil(
          engine.host,
          submissionToken,
          payload,
          async () => settledPayloads(await pollEvents(engine.host, sessionId!)).length > 0,
          'the durable run settlement'
        );
        const settled = settledPayloads(await pollEvents(engine.host, sessionId))[0]!;
        expect(settled['status']).toBe('succeeded');
        expect(settled['outputLength']).toBe(ANSWER.length);

        // The committed history: the user message AND the agent item.
        const history = await ok(engine.host, 'session.history', { sessionId });
        const items = history['items'] as Record<string, unknown>[];
        expect(items.find((item) => item['kind'] === 'user_message')).toMatchObject({
          payload: { senderDevice: { id: owner?.['device_id'], label: owner?.['device_name'] } }
        });
        expect(items.map((item) => item['kind'])).toContain('agent_message');
        expect(
          items.some(
            (item) =>
              item['kind'] === 'agent_message' &&
              (item['payload'] as Record<string, unknown>)['text'] === ANSWER
          )
        ).toBe(true);
        const timeline = await ok(engine.host, 'session.items', { sessionId });
        expect(JSON.stringify(timeline['items'])).toContain(ANSWER);

        // Lost-ack idempotency: the SAME token replays the SAME input.
        const replay = (await ok(engine.host, 'session.input.submit', {
          submissionToken,
          ...payload
        })) as Record<string, unknown>;
        expect(replay['replayed']).toBe(true);
        expect(String(replay['inputId'])).toBe(inputId);

        // A missing session id answers the domain's OWN typed verdict — the
        // desktop readRole parity the transport maps to the shared 404 —
        // not a generic trusted_entry_failed 503. The refusal crosses as a
        // SUCCESSFUL settlement carrying the verdict object.
        const refused = (await raw(engine.host, 'session.events.poll', {
          sessionId: '0199f0b6-0000-7000-8000-000000000000'
        })) as Settlement;
        expect(refused.ok).toBe(true);
        expect(refused.result).toEqual({
          ok: false,
          code: 'session_not_found',
          status: 404,
          message: '会话不存在。'
        });
        // The SAME verdict contract on every owner-read lane.
        const detailRefused = (await raw(engine.host, 'session.detail', {
          sessionId: '0199f0b6-0000-7000-8000-000000000000'
        })) as Settlement;
        expect(detailRefused.result).toMatchObject({
          ok: false,
          code: 'session_not_found',
          status: 404
        });
        const itemsRefused = (await raw(engine.host, 'session.items', {
          sessionId: '0199f0b6-0000-7000-8000-000000000000',
          before: Number.MAX_SAFE_INTEGER,
          limit: 40
        })) as Settlement;
        expect(itemsRefused.result).toMatchObject({
          ok: false,
          code: 'session_not_found',
          status: 404
        });

        // No settlement ever carried the key material or SQL text.
        const corpus = JSON.stringify(engine.host.settlements());
        expect(corpus).not.toContain(PROVIDER_API_KEY);
        expect(corpus).not.toMatch(/SELECT|INSERT|CREATE TABLE/);
      } finally {
        await engine.close();
      }

      // RESTART: fresh engine, same file — the durable conversation and
      // event tail survive; the preview tail is honestly empty.
      const restarted = await freshChatHost(path, Date.now() + 1000);
      try {
        const again = await ok(restarted.host, 'owner.bootstrap', null);
        expect(again['ownerId']).toBeTruthy();
        const sessions = (await ok(restarted.host, 'session.list', null))['sessions'] as Record<
          string,
          unknown
        >[];
        expect(sessions.map((session) => session['sessionId'])).toEqual([sessionId]);

        const history = await ok(restarted.host, 'session.history', { sessionId });
        const items = history['items'] as Record<string, unknown>[];
        expect(items.map((item) => item['kind'])).toContain('user_message');
        expect(items.map((item) => item['kind'])).toContain('agent_message');

        const poll = await pollEvents(restarted.host, sessionId!);
        expect(settledPayloads(poll)[0]).toMatchObject({ status: 'succeeded' });
        expect(poll.previews).toEqual([]);
      } finally {
        await restarted.close();
      }
    });
  }, 120_000);

  it('stops a held-open stream: the native job is cancelled and the Run settles canceled', async () => {
    await withFile(async (path) => {
      const engine = await freshChatHost(path, Date.now());
      try {
        await ok(engine.host, 'owner.bootstrap', null);
        await configureModel(engine.host);
        engine.http.enqueue({ kind: 'hold', firstChunk: deltaChunk(PIECE_1) });

        const draft = await ok(engine.host, 'session.draft.create', null);
        const submissionToken = String(draft['submissionToken']);
        const submitted = await ok(engine.host, 'session.input.submit', {
          submissionToken,
          kind: 'advance',
          text: '请开始一段会被中途停止的回答。'
        });
        const sessionId = String(submitted['sessionId']);
        // The model job opens on the kicked pump pass — capture its id only
        // once the request is on the wire (a pre-open capture is stale).
        await waitFor(() => engine.http.opened.length === 1, 'the held-open https request');
        const jobId = engine.http.latestJobId();

        // First chunk streams, then the provider holds the socket open.
        await waitFor(() => engine.http.reads >= 1, 'the first stream read');
        expect(engine.http.step(jobId)).toBe(true);
        await waitFor(
          async () => (await pollEvents(engine.host, sessionId)).previews.length > 0,
          'the first preview frame before stop'
        );

        // STOP: the product control path must reach the native transport.
        const control = await ok(engine.host, 'session.control', {
          sessionId,
          controlToken: 'stopctrl-0000000001',
          action: 'stop'
        });
        expect(control['ok']).toBe(true);
        await waitFor(
          () => engine.http.cancelled.includes(jobId),
          'the native http cancel for the live job'
        );

        // The Run settles honestly as canceled — the interval-driven pump
        // pass projects it (no further submissions are admitted on a
        // stopped session; the client retry kick cannot be used here).
        await waitFor(
          async () => {
            const poll = await pollEvents(engine.host, sessionId);
            return settledPayloads(poll).length > 0;
          },
          'the canceled settlement',
          20_000
        );
        const settled = settledPayloads(await pollEvents(engine.host, sessionId))[0]!;
        expect(settled['status']).toBe('canceled');
        // No fabricated answer was committed for the stopped turn.
        expect(settled['outputLength']).not.toBe(ANSWER.length);
      } finally {
        await engine.close();
      }
    });
  }, 60_000);

  it('fails durably on a provider 401 and recovers on the next submission', async () => {
    await withFile(async (path) => {
      const engine = await freshChatHost(path, Date.now());
      try {
        await ok(engine.host, 'owner.bootstrap', null);
        await configureModel(engine.host);
        engine.http.enqueue({ kind: 'status', status: 401 });

        const draft = await ok(engine.host, 'session.draft.create', null);
        const submissionToken = String(draft['submissionToken']);
        const payload = { kind: 'advance' as const, text: '这次供应商会拒绝凭据。' };
        const submitted = await ok(engine.host, 'session.input.submit', {
          submissionToken,
          ...payload
        });
        const sessionId = String(submitted['sessionId']);

        await waitFor(() => engine.http.opened.length === 1, 'the refused https request');
        // The failure is durable and honest: no preview text, the Run
        // settles failed — never a typed-unavailable fake answer.
        await kickUntil(
          engine.host,
          submissionToken,
          payload,
          async () => settledPayloads(await pollEvents(engine.host, sessionId!)).length > 0,
          'the failed settlement'
        );
        const failed = settledPayloads(await pollEvents(engine.host, sessionId))[0]!;
        expect(failed['status']).toBe('failed');
        const afterFailure = await pollEvents(engine.host, sessionId);
        expect(textPreviews(afterFailure)).toEqual([]);

        // RECOVERY: the lane is not wedged — the next submission, with the
        // provider answering, completes normally.
        engine.http.enqueue({
          kind: 'sse',
          mode: 'auto',
          chunks: [deltaChunk(PIECE_1), finishChunk()]
        });
        const nextDraft = await ok(engine.host, 'session.draft.create', null);
        const nextToken = String(nextDraft['submissionToken']);
        const nextPayload = {
          sessionId,
          kind: 'advance' as const,
          text: '供应商恢复了，请再回答一次。'
        };
        const next = await ok(engine.host, 'session.input.submit', {
          submissionToken: nextToken,
          ...nextPayload
        });
        expect(String(next['sessionId'])).toBe(sessionId);
        await kickUntil(
          engine.host,
          nextToken,
          nextPayload,
          async () =>
            settledPayloads(await pollEvents(engine.host, sessionId!)).some(
              (payload) => payload['status'] === 'succeeded'
            ),
          'the recovered settlement'
        );
      } finally {
        await engine.close();
      }
    });
  }, 60_000);

  it('pages every session through the real cursor beyond the 50-row bound', async () => {
    await withFile(async (path) => {
      const engine = await freshChatHost(path, Date.now());
      try {
        await ok(engine.host, 'owner.bootstrap', null);
        for (let index = 0; index < 55; index += 1) {
          await ok(engine.host, 'session.create', { title: `chat-${index}` });
        }
        const seen: string[] = [];
        let cursor: string | undefined;
        for (;;) {
          const page = (await ok(
            engine.host,
            'session.list',
            cursor ? { cursor } : null
          )) as Record<string, unknown>;
          const sessions = page['sessions'] as Record<string, unknown>[];
          expect(sessions.length).toBeGreaterThan(0);
          seen.push(...sessions.map((session) => String(session['sessionId'])));
          const next = page['nextCursor'];
          if (next === null || next === undefined || String(next) === '') break;
          cursor = String(next);
        }
        expect(seen).toHaveLength(55);
        expect(new Set(seen).size).toBe(55);
      } finally {
        await engine.close();
      }
    });
  });

  it('closing the engine disconnects a live streaming job and leaves it closed', async () => {
    await withFile(async (path) => {
      const engine = await freshChatHost(path, Date.now());
      try {
        await ok(engine.host, 'owner.bootstrap', null);
        await configureModel(engine.host);
        engine.http.enqueue({ kind: 'hold', firstChunk: deltaChunk(PIECE_1) });

        const draft = await ok(engine.host, 'session.draft.create', null);
        const submitted = await ok(engine.host, 'session.input.submit', {
          submissionToken: String(draft['submissionToken']),
          kind: 'advance',
          text: '关闭引擎时这条流仍在进行。'
        });
        const sessionId = String(submitted['sessionId']);
        // The model job opens on the kicked pump pass — capture its id only
        // once the request is on the wire (a pre-open capture is stale).
        await waitFor(() => engine.http.opened.length === 1, 'the held-open https request');
        const jobId = engine.http.latestJobId();
        await waitFor(() => engine.http.reads >= 1, 'the first stream read');
        expect(engine.http.step(jobId)).toBe(true);
        await waitFor(
          async () => (await pollEvents(engine.host, sessionId)).previews.length > 0,
          'a live preview before close'
        );
        const liveTimers = engine.timers.liveCount;

        // Lifecycle: close with the job still streaming.
        await engine.host.engine.close();
        expect(engine.host.engine.state()).toBe('closed');
        await waitFor(
          () => engine.http.cancelled.includes(jobId),
          'the native cancel for the live job during teardown'
        );
        // Every native-scheduled timer the realm armed was cleared.
        expect(engine.timers.liveCount).toBeLessThan(liveTimers + 1);
        expect(engine.timers.liveCount).toBe(0);
      } finally {
        await engine.close();
      }
    });
  });

  // -- realm standard surface (the globals the bundle itself runs with) -------

  it('clones command graphs faithfully: dates, aliases, cycles, safe keys', async () => {
    await withFile(async (path) => {
      const engine = await freshChatHost(path, Date.now());
      try {
        await ok(engine.host, 'owner.bootstrap', null);
        // Date survives as a Date (the run store's ledger timestamps).
        expect(
          engine.evalInRealm(
            `(() => { const c = structuredClone({ now: new Date(0) });
               return [c.now instanceof Date, c.now.toISOString()]; })()`
          )
        ).toEqual([true, '1970-01-01T00:00:00.000Z']);
        // A repeated reference is the SAME clone (aliasing, never a false
        // cycle) — including repeated Dates.
        expect(
          engine.evalInRealm(
            `(() => { const x = { v: 1 }; const d = new Date(5);
               const c = structuredClone({ a: x, b: x, d1: d, d2: d });
               return [c.a === c.b, c.a !== x, c.d1 === c.d2, c.d1.getTime()]; })()`
          )
        ).toEqual([true, true, true, 5]);
        // A TRUE cycle clones like the platform structuredClone: one memoized
        // clone, the back-edge resolving to the clone itself — bounded by the
        // traversal budget, never a recursion and never a throw.
        expect(
          engine.evalInRealm(
            `(() => { const a = {}; a.self = a;
               const c = structuredClone(a);
               return [c.self === c, c !== a]; })()`
          )
        ).toEqual([true, true]);
        // Arrays clone at every nesting level (the prototype check must never
        // reject Array.prototype), alias like objects, and cycle safely too.
        expect(
          engine.evalInRealm(
            `(() => { const arr = [1, [2, [3, new Date(7)]]];
               const shared = ['s'];
               const c = structuredClone({ a: arr, b: arr, s1: shared, s2: shared });
               const cyc = [1]; cyc.push(cyc);
               const cc = structuredClone(cyc);
               const nested = c.a[1][1][1];
               return [JSON.stringify(c.a), c.a === c.b, c.s1 === c.s2,
                       nested instanceof Date, nested.getTime(),
                       cc[1] === cc]; })()`
          )
        ).toEqual([
          JSON.stringify([1, [2, [3, new Date(7).toISOString()]]]),
          true,
          true,
          true,
          7,
          true
        ]);
        // A `__proto__` key from parsed JSON becomes an OWN data property —
        // never the prototype setter plain assignment would trigger.
        expect(
          engine.evalInRealm(
            `(() => { const v = JSON.parse('{"__proto__":{"x":1}}');
               const c = structuredClone(v);
               return [Object.getPrototypeOf(c) === Object.prototype,
                       Object.keys(c).join(','),
                       c.__proto__ === Object.prototype ? null : c.__proto__.x]; })()`
          )
        ).toEqual([true, '__proto__', 1]);
        // undefined properties survive (real structuredClone semantics).
        expect(
          engine.evalInRealm(
            `(() => { const c = structuredClone({ a: undefined, b: 1 });
               return ['a' in c, c.a, c.b]; })()`
          )
        ).toEqual([true, undefined, 1]);
        // Outside the clonable domain: refused, never silently flattened.
        expect(
          engine.evalInRealm(
            `(() => { try { structuredClone({ f: () => 1 }); return 'no-throw'; }
               catch (error) { return error instanceof TypeError ? 'throws' : 'wrong-error'; } })()`
          )
        ).toBe('throws');
        // A run-store-shaped command clones identically to Node's authority.
        const commandRealm = engine.evalInRealm(
          `JSON.stringify(structuredClone({
             runId: 'run-1', now: new Date(123),
             patch: { status: 'succeeded', driverState: { step: 2 } },
             calls: [{ callId: 'c1', deadlineAt: new Date(456),
                       intent: { arguments: { x: [1, 2, 3], y: null } } }]
           }))`
        );
        const commandHost = JSON.stringify(
          structuredClone({
            runId: 'run-1',
            now: new Date(123),
            patch: { status: 'succeeded', driverState: { step: 2 } },
            calls: [
              {
                callId: 'c1',
                deadlineAt: new Date(456),
                intent: { arguments: { x: [1, 2, 3], y: null } }
              }
            ]
          })
        );
        expect(commandRealm).toBe(commandHost);
      } finally {
        await engine.close();
      }
    });
  });

  it('decodes UTF-8 per the WHATWG contract: fatal errors, split BOM, streams', async () => {
    await withFile(async (path) => {
      const engine = await freshChatHost(path, Date.now());
      try {
        await ok(engine.host, 'owner.bootstrap', null);
        const realm = (code: string): unknown => engine.evalInRealm(code);
        // fatal: ill-formed input is a TypeError (the enterprise device
        // stream parser relies on exactly this), never silent U+FFFD.
        expect(
          realm(
            `(() => { const d = new TextDecoder('utf-8', { fatal: true });
               try { d.decode(new Uint8Array([0xff, 0x41])); return 'no-throw'; }
               catch (error) { return error instanceof TypeError ? 'throws' : 'wrong-error'; } })()`
          )
        ).toBe('throws');
        // A valid sequence split across chunks is NOT an error while
        // streaming — only a foreclosed truncation at finish is.
        expect(
          realm(
            `(() => { const d = new TextDecoder('utf-8', { fatal: true });
               const a = d.decode(new Uint8Array([0xe4, 0xb8]), { stream: true });
               const b = d.decode(new Uint8Array([0xad]), { stream: true });
               return a + b; })()`
          )
        ).toBe('中');
        expect(
          realm(
            `(() => { const d = new TextDecoder('utf-8', { fatal: true });
               d.decode(new Uint8Array([0xe4]), { stream: true });
               try { d.decode(); return 'no-throw'; }
               catch (error) { return error instanceof TypeError ? 'throws' : 'wrong-error'; } })()`
          )
        ).toBe('throws');
        // Replacement mode (default) keeps maximal-subpart U+FFFD parity
        // with the host's TextDecoder on malformed input.
        expect(realm(`new TextDecoder().decode(new Uint8Array([0xef, 0x41, 0xff]))`)).toBe(
          new TextDecoder().decode(Buffer.from([0xef, 0x41, 0xff]))
        );
        // The BOM is stripped from the START of the STREAM, including when
        // it is split across chunks or the first chunk is empty.
        expect(
          realm(
            `(() => { const d = new TextDecoder();
               const a = d.decode(new Uint8Array([0xef]), { stream: true });
               const b = d.decode(new Uint8Array([0xbb]), { stream: true });
               const c = d.decode(new Uint8Array([0xbf, 0x41]), { stream: true });
               return JSON.stringify([a, b, c]); })()`
          )
        ).toBe(JSON.stringify(['', '', 'A']));
        expect(
          realm(
            `(() => { const d = new TextDecoder();
               const a = d.decode(new Uint8Array(0), { stream: true });
               const b = d.decode(new Uint8Array([0xef, 0xbb, 0xbf, 0x41]), { stream: true });
               return JSON.stringify([a, b]); })()`
          )
        ).toBe(JSON.stringify(['', 'A']));
        expect(realm(`new TextDecoder().decode(new Uint8Array([0xef, 0xbb, 0xbf, 0x41]))`)).toBe(
          'A'
        );
        // ignoreBOM keeps the mark as content, per the standard.
        expect(
          realm(
            `new TextDecoder('utf-8', { ignoreBOM: true }).decode(new Uint8Array([0xef, 0xbb, 0xbf, 0x41]))`
          )
        ).toBe('﻿A');
        // A non-BOM prefix is released the moment it cannot be a BOM.
        expect(
          realm(
            `(() => { const d = new TextDecoder();
               return d.decode(new Uint8Array([0xef, 0x41]), { stream: true }); })()`
          )
        ).toBe(new TextDecoder().decode(Buffer.from([0xef, 0x41]), { stream: true }));
        // FATAL RECOVERY: after the TypeError the decoder keeps working with
        // the requested semantics — text decoded before the malformed byte in
        // the FAILED call never resurfaces in a later one.
        expect(
          realm(
            `(() => { const d = new TextDecoder('utf-8', { fatal: true });
               let threw = false;
               try { d.decode(new Uint8Array([0x41, 0xff])); } catch { threw = true; }
               return [threw, d.decode(new Uint8Array([0x41]))]; })()`
          )
        ).toEqual([true, 'A']);
        // Repeated NON-stream calls are independent streams: a truncation is
        // flushed per call (never held to join a later buffer), and each
        // parity case runs against the host's own TextDecoder.
        expect(
          realm(
            `(() => { const d = new TextDecoder();
               const a = d.decode(new Uint8Array([0xe4]));
               const b = d.decode(new Uint8Array([0xb8, 0xad]));
               return JSON.stringify([a, b]); })()`
          )
        ).toBe(
          JSON.stringify([
            new TextDecoder().decode(Buffer.from([0xe4])),
            new TextDecoder().decode(Buffer.from([0xb8, 0xad]))
          ])
        );
        // Each final decode is an INDEPENDENT stream: the host TextDecoder
        // re-arms BOM sniffing for the next final call, and so does the realm.
        expect(
          realm(
            `(() => { const d = new TextDecoder();
               d.decode(new Uint8Array([0x41]));
               return d.decode(new Uint8Array([0xef, 0xbb, 0xbf, 0x41])); })()`
          )
        ).toBe(
          (() => {
            const host = new TextDecoder();
            host.decode(Buffer.from([0x41]));
            return host.decode(Buffer.from([0xef, 0xbb, 0xbf, 0x41]));
          })()
        );
      } finally {
        await engine.close();
      }
    });
  });

  it('delivers preview frames oldest-first in bounded batches without skips', async () => {
    await withFile(async (path) => {
      const engine = await freshChatHost(path, Date.now());
      try {
        await ok(engine.host, 'owner.bootstrap', null);
        await configureModel(engine.host);
        // 30 inline-flushed deltas (each clears the 64-char bound) then the
        // terminator: the poll contract must hand them over ORDERED.
        const pieces = Array.from({ length: 30 }, (_, index) => `第${index}段：${'流'.repeat(70)}`);
        engine.http.enqueue({
          kind: 'sse',
          mode: 'gated',
          chunks: [...pieces.map((piece) => deltaChunk(piece)), finishChunk()]
        });

        const draft = await ok(engine.host, 'session.draft.create', null);
        const submitted = await ok(engine.host, 'session.input.submit', {
          submissionToken: String(draft['submissionToken']),
          kind: 'advance',
          text: '请分三十段流式回答。'
        });
        const sessionId = String(submitted['sessionId']);
        await waitFor(() => engine.http.opened.length === 1, 'the model https request');
        for (let index = 0; index < pieces.length; index += 1) {
          await waitFor(
            () => engine.http.reads >= index + 1,
            `stream read ${index + 1}/${pieces.length}`
          );
          expect(engine.http.step(engine.http.latestJobId())).toBe(true);
        }
        // The last delta's frame is published asynchronously after its read
        // resolves — wait for frame 30 to EXIST before asserting batches.
        await waitFor(
          async () => (await pollEvents(engine.host, sessionId, 29)).previews.length === 1,
          'the last preview frame'
        );
        // FIRST poll: the OLDEST 24 frames, in order, with an explicit
        // pending marker — never a newest-only slice that skips early text.
        let poll = await pollEvents(engine.host, sessionId);
        expect(poll.previews).toHaveLength(24);
        expect(textPreviews(poll)).toEqual(pieces.slice(0, 24));
        expect(poll.previewPending).toBe(true);
        expect(poll.previewsTruncated).toBe(false);
        const firstBatchEnd = poll.nextPreviewSeq;
        // SECOND poll from the delivered cursor: the remaining six, done.
        poll = await pollEvents(engine.host, sessionId, firstBatchEnd);
        expect(textPreviews(poll)).toEqual(pieces.slice(24));
        expect(poll.previewPending).toBe(false);
        expect(poll.previews[0]!.seq).toBe(firstBatchEnd + 1);
        // An already-drained cursor is honestly empty.
        poll = await pollEvents(engine.host, sessionId, poll.nextPreviewSeq);
        expect(poll.previews).toEqual([]);
        expect(poll.previewPending).toBe(false);
      } finally {
        await engine.close();
      }
    });
  });

  it('reports ring overflow past the poll cursor as an explicit resync signal', async () => {
    await withFile(async (path) => {
      const engine = await freshChatHost(path, Date.now());
      try {
        await ok(engine.host, 'owner.bootstrap', null);
        await configureModel(engine.host);
        // 516 frames: the 512-entry ring evicts the first four before ANY
        // poll reads them — the client must be TOLD, not handed a hole.
        const total = 516;
        const pieces = Array.from(
          { length: total },
          (_, index) => `第${index}段：${'溢'.repeat(70)}`
        );
        engine.http.enqueue({
          kind: 'sse',
          mode: 'gated',
          chunks: [...pieces.map((piece) => deltaChunk(piece)), finishChunk()]
        });

        const draft = await ok(engine.host, 'session.draft.create', null);
        const submitted = await ok(engine.host, 'session.input.submit', {
          submissionToken: String(draft['submissionToken']),
          kind: 'advance',
          text: '请分段流式回答。'
        });
        const sessionId = String(submitted['sessionId']);
        await waitFor(() => engine.http.opened.length === 1, 'the model https request');
        for (let index = 0; index < total; index += 1) {
          await waitFor(() => engine.http.reads >= index + 1, `stream read ${index + 1}/${total}`);
          expect(engine.http.step(engine.http.latestJobId())).toBe(true);
        }
        // Ring eviction is only complete once every frame is recorded — the
        // FULL ring starts at seq total-511 (the first four evicted). The
        // probe polls WITHOUT a cursor, so nothing is consumed.
        await waitFor(async () => {
          const probe = await pollEvents(engine.host, sessionId, 0);
          return probe.previewsTruncated === true && probe.previews[0]?.seq === total - 511;
        }, 'the ring to overflow past the cursor');
        const poll = await pollEvents(engine.host, sessionId);
        expect(poll.previewsTruncated).toBe(true);
        // The delivered batch is CONTIGUOUS ring content (the newest 512's
        // first 24), and the cursor covers only what was delivered.
        expect(textPreviews(poll)).toEqual(pieces.slice(4, 28));
        expect(poll.previewPending).toBe(true);
      } finally {
        await engine.close();
      }
    });
  });

  it(
    'closes stalled native requests and recovers the same unfinished input after restart',
    { timeout: 60_000 },
    async () => {
      await withFile(async (path) => {
        // (a) The provider never answers headers: close must cancel the live
        // socket and settle the pending waiter without hanging.
        const stalled = await freshChatHost(path, Date.now());
        try {
          await ok(stalled.host, 'owner.bootstrap', null);
          await configureModel(stalled.host);
          stalled.http.enqueue({ kind: 'hold-headers' });
          const draft = await ok(stalled.host, 'session.draft.create', null);
          await ok(stalled.host, 'session.input.submit', {
            submissionToken: String(draft['submissionToken']),
            kind: 'advance',
            text: '这次连接迟迟不返回响应头。'
          });
          await waitFor(() => stalled.http.opened.length === 1, 'the stalled request');
          const jobId = stalled.http.latestJobId();
          await stalled.host.engine.close();
          expect(stalled.host.engine.state()).toBe('closed');
          await waitFor(
            () => stalled.http.cancelled.includes(jobId),
            'the native cancel for the stalled job'
          );
          expect(stalled.timers.liveCount).toBe(0);
        } finally {
          await stalled.close();
        }
      });

      // (b) Close an unfinished native request before a receipt is committed.
      // Its own database isolates shutdown/recovery from part (a).
      await withFile(async (path) => {
        const engine = await freshChatHost(path, Date.now());
        try {
          await ok(engine.host, 'owner.bootstrap', null);
          await configureModel(engine.host);
          engine.http.enqueue({ kind: 'hold-headers' });
          const draft = await ok(engine.host, 'session.draft.create', null);
          const submitted = await ok(engine.host, 'session.input.submit', {
            submissionToken: String(draft['submissionToken']),
            kind: 'advance',
            text: '这次连接未完成，随后关闭引擎。'
          });
          const sessionId = String(submitted['sessionId']);
          const inputSeq = Number(submitted['inputSeq']);
          await waitFor(() => engine.http.opened.length === 1, 'the unfinished native request');
          await engine.host.engine.close();
          expect(engine.host.engine.state()).toBe('closed');
          expect(engine.timers.liveCount).toBe(0);
          // Every later invocation is an honest typed refusal — no lane writes.
          const afterClose = (await raw(engine.host, 'session.list', null)) as Settlement;
          expect(afterClose.ok).toBe(false);

          // (c) The shutdown fence suppressed the receipt and RELEASED the
          // dispatch lease for recovery — no Run is marked canceled (the
          // shared AgentRunService quiesce contract). The next engine over the
          // SAME durable file recovers the SAME unfinished input: its model
          // call re-dispatches, streams from the (now working) provider and
          // settles SUCCEEDED. The conversation then CONTINUES in the SAME
          // session — an interruption must never force a new conversation.
          const reopened = await freshChatHost(path, Date.now());
          try {
            // The working provider response is queued BEFORE bootstrap so the
            // recovered dispatch cannot race queue delivery — the empty fake
            // queue would answer every open with a provider failure.
            reopened.http.enqueue({
              kind: 'sse',
              mode: 'auto',
              chunks: [deltaChunk('恢复完成。'), finishChunk()]
            });
            await ok(reopened.host, 'owner.bootstrap', null);
            // Recovery is driven by the ACTUAL interval pump armed at
            // bootstrap — read-only polling, no new admission, no minted
            // conversation, no client retry kick.
            await waitFor(
              async () => settledPayloads(await pollEvents(reopened.host, sessionId)).length > 0,
              'the recovered settlement',
              20_000
            );
            const recovered = settledPayloads(await pollEvents(reopened.host, sessionId))[0]!;
            expect(recovered['status']).toBe('succeeded');
            // The SAME original input was answered — no duplicate input or
            // session was admitted by recovery (a mainline run's
            // sourceInputSeq is the reader's history position; the input it
            // ANSWERS is answeringInputSeq).
            expect(recovered['answeringInputSeq']).toBe(inputSeq);
            const sessions = (await ok(reopened.host, 'session.list', null))['sessions'] as Record<
              string,
              unknown
            >[];
            expect(sessions.map((session) => session['sessionId'])).toEqual([sessionId]);
            // The SAME session accepts the next message and answers again.
            // The response is queued BEFORE the submission for the same
            // deterministic-fixture reason as above.
            reopened.http.enqueue({
              kind: 'sse',
              mode: 'auto',
              chunks: [deltaChunk('继续对话。'), finishChunk()]
            });
            const retryDraft = await ok(reopened.host, 'session.draft.create', null);
            const resubmitted = await ok(reopened.host, 'session.input.submit', {
              submissionToken: String(retryDraft['submissionToken']),
              sessionId,
              kind: 'advance',
              text: '重启后再试一次。'
            });
            expect(String(resubmitted['sessionId'])).toBe(sessionId);
            expect(Number(resubmitted['inputSeq'])).toBe(inputSeq + 1);
            await waitFor(
              async () =>
                settledPayloads(await pollEvents(reopened.host, sessionId)).some(
                  (payload) => payload['answeringInputSeq'] === inputSeq + 1
                ),
              'the same-session follow-up settlement',
              20_000
            );
            const settledAgain = settledPayloads(await pollEvents(reopened.host, sessionId)).find(
              (payload) => payload['answeringInputSeq'] === inputSeq + 1
            )!;
            expect(settledAgain['status']).toBe('succeeded');
          } finally {
            await reopened.close();
          }
        } finally {
          await engine.close();
        }
      });
    }
  );

  // Suspension fences active native work; resume rebuilds the lane and
  // recovers the same durable input without admitting work while suspended.
  it('keeps the in-flight execution lane honest across suspend and resume', async () => {
    await withFile(async (path) => {
      const engine = await freshChatHost(path, Date.now());
      try {
        await ok(engine.host, 'owner.bootstrap', null);
        await configureModel(engine.host);
        engine.http.enqueue({
          kind: 'sse',
          mode: 'gated',
          chunks: [deltaChunk('暂停期间完成。'), finishChunk()]
        });
        const draft = await ok(engine.host, 'session.draft.create', null);
        const submitted = await ok(engine.host, 'session.input.submit', {
          submissionToken: String(draft['submissionToken']),
          kind: 'advance',
          text: '请在暂停后完成回答。'
        });
        const sessionId = String(submitted['sessionId']);
        await waitFor(() => engine.http.opened.length === 1, 'the model https request');
        await engine.host.engine.suspend();
        expect(engine.host.engine.state()).toBe('suspended');
        // Admission is refused WHILE suspended — typed, no execution leak.
        const during = (await raw(engine.host, 'session.list', null)) as Settlement;
        expect(during.ok).toBe(false);
        expect(engine.http.cancelled).toContain(1);
        engine.http.enqueue({
          kind: 'sse',
          mode: 'auto',
          chunks: [deltaChunk('恢复后完成。'), finishChunk()]
        });
        await engine.host.engine.resume();
        // 'ready' is the initialized + admissible state (there is no
        // separate 'open'); the resumed lane proves itself by admitting
        // entries again below.
        expect(engine.host.engine.state()).toBe('ready');
        await kickUntil(
          engine.host,
          String(draft['submissionToken']),
          { kind: 'advance', text: '请在暂停后完成回答。' },
          async () => settledPayloads(await pollEvents(engine.host, sessionId)).length > 0,
          'the post-resume settlement'
        );
        const settled = settledPayloads(await pollEvents(engine.host, sessionId))[0]!;
        expect(settled['status']).toBe('succeeded');
      } finally {
        await engine.close();
      }
    });
  });
});

describe('shared Harness mobile controls', () => {
  it('refuses to check a personal model, which this host cannot govern', async () => {
    await withFile(async (path) => {
      const engine = await freshChatHost(path, Date.now());
      try {
        await ok(engine.host, 'owner.bootstrap', null);
        await configureModel(engine.host);
        expect(await ok(engine.host, 'model.check', {})).toMatchObject({
          ok: false,
          status: 503,
          code: 'model_check_unavailable'
        });
        expect(engine.http.opened).toHaveLength(0);
      } finally {
        await engine.close();
      }
    });
  });
  it('retires completion/recovery preferences and finishes without creating a loop decision', async () => {
    await withFile(async (path) => {
      let engine = await freshChatHost(path, Date.now());
      let sessionId = '';
      try {
        await ok(engine.host, 'owner.bootstrap', null);
        await configureModel(engine.host);
        expect(
          await raw(engine.host, 'decision.account.preferences.set', {
            completion: 'human',
            recovery: 'automatic',
            revision: 0
          })
        ).toMatchObject({ ok: false });
        engine.http.enqueue({
          kind: 'sse',
          mode: 'auto',
          chunks: [deltaChunk('Protocol completion without loop review.'), finishChunk()]
        });
        const draft = await ok(engine.host, 'session.draft.create', null);
        const submitted = await ok(engine.host, 'session.input.submit', {
          submissionToken: draft['submissionToken'],
          kind: 'advance',
          text: 'Complete this ordinary response.'
        });
        sessionId = String(submitted['sessionId']);
        await waitFor(
          async () =>
            settledPayloads(await pollEvents(engine.host, sessionId)).some(
              (row) => row['status'] === 'succeeded'
            ),
          'ordinary completion settlement'
        );
        const page = await pollEvents(engine.host, sessionId);
        expect(page.events.some((event) => event['type'] === 'decision.requested')).toBe(false);
        const completed = await ok(engine.host, 'decision.list', { sessionId });
        expect(completed['items']).toEqual([]);
        expect(completed['automatic']).toEqual([]);
        expect(engine.http.opened).toHaveLength(1);
        await engine.close();
        engine = await freshChatHost(path, Date.now());
        await ok(engine.host, 'owner.bootstrap', null);
        const restored = await ok(engine.host, 'decision.list', { sessionId });
        expect(restored['items']).toEqual([]);
        expect(restored['automatic']).toEqual([]);
        expect(engine.http.opened).toHaveLength(0);
      } finally {
        await engine.close();
      }
    });
  }, 60_000);

  it('keeps concurrent sessions isolated when one is canceled and late output arrives', async () => {
    await withFile(async (path) => {
      const engine = await freshChatHost(path, Date.now());
      try {
        await ok(engine.host, 'owner.bootstrap', null);
        await configureModel(engine.host);
        engine.http.enqueue({ kind: 'hold', firstChunk: deltaChunk('first-session-partial') });
        engine.http.enqueue({
          kind: 'sse',
          mode: 'gated',
          chunks: [deltaChunk('second-session-complete'), finishChunk()]
        });
        const submit = async (text: string) => {
          const draft = await ok(engine.host, 'session.draft.create', null);
          return ok(engine.host, 'session.input.submit', {
            submissionToken: draft['submissionToken'],
            kind: 'advance',
            text
          });
        };
        const first = await submit('First isolated run.');
        await waitFor(() => engine.http.opened.length === 1, 'first request');
        const firstJob = engine.http.latestJobId();
        const second = await submit('Second isolated run.');
        await waitFor(() => engine.http.opened.length === 2, 'second concurrent request');
        const secondJob = engine.http.latestJobId();
        expect(engine.http.opened[0]!.body).toContain('First isolated run.');
        expect(engine.http.opened[1]!.body).toContain('Second isolated run.');
        expect(engine.http.opened[1]!.body).not.toContain('First isolated run.');
        await ok(engine.host, 'session.control', {
          sessionId: first['sessionId'],
          controlToken: 'cancel-first-only',
          action: 'stop'
        });
        expect(engine.http.cancelled).toContain(firstJob);
        expect(engine.http.step(firstJob)).toBe(false);
        expect(engine.http.cancelled).not.toContain(secondJob);
        await waitFor(() => engine.http.step(secondJob), 'second text');
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(engine.http.step(secondJob)).toBe(true);
        await waitFor(
          async () =>
            settledPayloads(await pollEvents(engine.host, String(second['sessionId']))).some(
              (row) => row['status'] === 'succeeded'
            ),
          'second completion'
        );
        await waitFor(
          async () =>
            settledPayloads(await pollEvents(engine.host, String(first['sessionId']))).some(
              (row) => row['status'] === 'canceled'
            ),
          'first cancel'
        );
        expect(
          JSON.stringify(
            (await ok(engine.host, 'session.history', { sessionId: first['sessionId'] }))['items']
          )
        ).not.toContain('second-session-complete');
        expect(
          JSON.stringify(
            (await ok(engine.host, 'session.history', { sessionId: second['sessionId'] }))['items']
          )
        ).toContain('second-session-complete');
      } finally {
        await engine.close();
      }
    });
  }, 60_000);
});

it('captures the native detail event watermark before execution facts and clears the settled live run', async () => {
  await withFile(async (path) => {
    const engine = await freshChatHost(path, Date.now());
    try {
      await ok(engine.host, 'owner.bootstrap', null);
      await configureModel(engine.host);
      engine.http.enqueue({
        kind: 'sse',
        mode: 'gated',
        chunks: [deltaChunk('Controlled snapshot race regression.'), finishChunk()]
      });
      const draft = await ok(engine.host, 'session.draft.create', null);
      const submitted = await ok(engine.host, 'session.input.submit', {
        submissionToken: draft['submissionToken'],
        kind: 'advance',
        text: 'Controlled detail watermark regression.'
      });
      const sessionId = String(submitted['sessionId']);
      await waitFor(() => engine.http.opened.length === 1, 'running model');
      const queries = vi.spyOn(engine.binding, 'execute');
      const running = await ok(engine.host, 'session.detail', { sessionId });
      expect(running['liveRun']).toMatchObject({ status: 'running' });
      const sql = queries.mock.calls.map(([query]) => query);
      const head = sql.findIndex((query) =>
        query.startsWith('SELECT next_event_seq FROM sessions')
      );
      const facts = sql.findIndex((query) => query.includes('SELECT id, status FROM agent_runs'));
      expect(head).toBeGreaterThanOrEqual(0);
      expect(facts).toBeGreaterThan(head);
      queries.mockRestore();
      const activePage = await ok(engine.host, 'session.list', { runningOnly: true });
      expect(activePage['sessions']).toEqual([
        expect.objectContaining({ sessionId, liveRun: running['liveRun'] })
      ]);
      engine.http.step(1);
      await new Promise((resolve) => setTimeout(resolve, 10));
      engine.http.step(1);
      await waitFor(
        async () =>
          settledPayloads(await pollEvents(engine.host, sessionId)).some(
            (row) => row['status'] === 'succeeded'
          ),
        'settlement'
      );
      const settled = await ok(engine.host, 'session.detail', { sessionId });
      expect(settled['liveRun']).toBeNull();
      expect((await ok(engine.host, 'session.list', { runningOnly: true }))['sessions']).toEqual(
        []
      );
      expect(Number(settled['eventHead'])).toBeGreaterThan(Number(running['eventHead']));
    } finally {
      await engine.close();
    }
  });
}, 60_000);

it.each(['approved', 'rejected'] as const)(
  'retires native allow and deny settings and resumes one exact always-ask approval after restart (%s)',
  async (decision) => {
    await withFile(async (path) => {
      let engine = await freshChatHost(path, Date.now());
      try {
        await ok(engine.host, 'owner.bootstrap', null);
        await configureModel(engine.host);
        const snapshot = await ok(engine.host, 'permission.activity.list', {});
        const capability = (snapshot['capabilities'] as Record<string, unknown>[]).find(
          (row) => row['id'] === 'memory.read'
        )!;
        expect(capability).toMatchObject({ configured: false, defaultAllowed: false });
        const setting = {
          capability: capability['id'],
          definitionDigest: capability['definitionDigest'],
          revision: capability['settingsRevision']
        };
        expect(
          await ok(engine.host, 'capability.mode.set', { ...setting, mode: 'allow' })
        ).toMatchObject({ ok: false, status: 410, code: 'capability_settings_retired' });
        expect(
          await ok(engine.host, 'capability.mode.set', { ...setting, mode: 'deny' })
        ).toMatchObject({ ok: false, status: 410, code: 'capability_settings_retired' });
        engine.http.enqueue({
          kind: 'sse',
          mode: 'auto',
          chunks: [
            sseData({
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'discover-memory',
                        type: 'function',
                        function: {
                          name: 'tools_load',
                          arguments: '{"names":["memory.read"]}'
                        }
                      }
                    ]
                  }
                }
              ]
            }),
            sseData({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }) +
              'data: [DONE]\n\n'
          ]
        });
        engine.http.enqueue({
          kind: 'sse',
          mode: 'auto',
          chunks: [
            sseData({
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'memory-once',
                        type: 'function',
                        function: { name: 'memory_read', arguments: '{}' }
                      }
                    ]
                  }
                }
              ]
            }),
            sseData({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }) +
              'data: [DONE]\n\n'
          ]
        });
        const draft = await ok(engine.host, 'session.draft.create', null);
        const submitted = await ok(engine.host, 'session.input.submit', {
          submissionToken: draft['submissionToken'],
          kind: 'advance',
          text: 'Controlled exact approval regression.',
          executionOptions: { approvalMode: 'always_ask' }
        });
        const sessionId = String(submitted['sessionId']);
        let runId = '';
        let pending: Record<string, unknown> = {};
        await waitFor(async () => {
          const detail = await ok(engine.host, 'session.detail', { sessionId });
          runId = String(
            (detail['liveRun'] as Record<string, unknown> | undefined)?.['runId'] ?? ''
          );
          if (!runId) {
            const settled = settledPayloads(await pollEvents(engine.host, sessionId));
            if (settled.length)
              throw new Error(`Run settled before approval: ${JSON.stringify(settled)}`);
            return false;
          }
          const approvals = await ok(engine.host, 'run.approvals', { runId });
          pending =
            (approvals['approvals'] as Record<string, unknown>[]).find(
              (row) => row['status'] === 'pending'
            ) ?? {};
          return typeof pending['callId'] === 'string';
        }, 'exact tool approval pending');
        expect(pending['capabilityId']).toBe('memory.read');
        await engine.close();
        engine = await freshChatHost(path, Date.now());
        engine.http.enqueue({
          kind: 'sse',
          mode: 'auto',
          chunks: [deltaChunk('The memory operation decision was consumed.'), finishChunk()]
        });
        await ok(engine.host, 'owner.bootstrap', null);
        const restored = await ok(engine.host, 'permission.activity.list', {});
        expect(
          (restored['capabilities'] as Record<string, unknown>[]).find(
            (row) => row['id'] === 'memory.read'
          )
        ).toMatchObject({ mode: 'unset', settingsRevision: 0, canAuthorize: false });
        expect(
          await ok(engine.host, 'run.approval.decide', {
            runId,
            callId: pending['callId'],
            requestDigest: 'f'.repeat(64),
            decision: 'approved'
          })
        ).toMatchObject({ ok: false, status: 409 });
        expect(
          await ok(engine.host, 'run.approval.decide', {
            runId,
            callId: pending['callId'],
            requestDigest: pending['requestDigest'],
            decision
          })
        ).not.toMatchObject({ ok: false });
        await waitFor(async () => {
          const settled = settledPayloads(await pollEvents(engine.host, sessionId));
          if (settled.some((row) => row['status'] === 'failed'))
            throw new Error(`Approval resume failed: ${JSON.stringify(settled)}`);
          return settled.some((row) => row['status'] === 'succeeded');
        }, 'approved call resumes');
        const approvals = await ok(engine.host, 'run.approvals', { runId });
        expect(
          (approvals['approvals'] as Record<string, unknown>[]).filter(
            (row) => row['callId'] === pending['callId']
          )
        ).toHaveLength(1);
        expect(
          (approvals['approvals'] as Record<string, unknown>[]).find(
            (row) => row['callId'] === pending['callId']
          )
        ).toMatchObject({ status: decision });
        expect(
          await ok(engine.host, 'capability.mode.set', { ...setting, mode: 'deny' })
        ).toMatchObject({ ok: false, status: 410, code: 'capability_settings_retired' });
      } finally {
        await engine.close();
      }
    });
  },
  60_000
);

it('carries the queue controls and their anchor through the trusted chat entry', async () => {
  await withFile(async (path) => {
    const engine = await freshChatHost(path, Date.now());
    try {
      await ok(engine.host, 'owner.bootstrap', { userAgent: 'phase5d-queue-controls' });
      const control = {
        sessionId: '0199f0b6-0000-7000-8000-000000000000',
        controlToken: 'queue-control-00000001',
        inputId: 'queued-input',
        expectedControlRevision: 0
      };
      // Validation lets each control through to the domain, which answers for
      // the session that does not exist.
      for (const payload of [
        { ...control, action: 'send_queued' },
        { ...control, action: 'reorder_queued', beforeInputId: null },
        { ...control, action: 'reorder_queued', beforeInputId: 'later-input' }
      ]) {
        const settlement = (await raw(engine.host, 'session.control', payload)) as Settlement;
        expect(settlement, JSON.stringify(payload)).toMatchObject({ ok: true });
        expect(settlement.result).toMatchObject({ ok: false, code: 'session_not_found' });
      }
      // A field outside the control contract never reaches the domain.
      const foreign = (await raw(engine.host, 'session.control', {
        ...control,
        action: 'reorder_queued',
        beforeInputId: null,
        position: 1
      })) as Settlement;
      expect(foreign.result).toMatchObject({ ok: false, status: 400, code: 'invalid_request' });
    } finally {
      await engine.close();
    }
  });
});
