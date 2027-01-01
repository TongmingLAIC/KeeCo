import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AgentRunService,
  InMemoryRunStore,
  LocalTrustedTarget,
  builtinTestCapabilities,
  type ModelClient
} from '@keeco/agent-runtime';
import {
  ACP_ERROR,
  AcpAgentRole,
  InMemoryAcpProtocolStore,
  executionPrincipalFromTransport,
  webReadableFromNode,
  webWritableFromNode,
  type AcpAuthorizationPort,
  type AcpObservationEvent,
  type AcpObservationSink,
  type AcpTransportPrincipal
} from '@keeco/protocol-acp';

/**
 * P25c item 9 transport lifecycle: the agent role serves REAL node byte
 * streams (PassThrough pipes standing in for a stdio child) and the test
 * drives a RAW JSON-RPC line client — no SDK on the peer side — to prove the
 * byte-level contract: line bounds, pollution detection, slow-consumer
 * backpressure without loss/duplication, and honest close semantics
 * (admission stops, active turns settle as unknown, runs are NOT canceled,
 * repeated close is idempotent).
 */

const ALICE: AcpTransportPrincipal = {
  kind: 'user',
  id: 'user-alice',
  tenantId: 'tenant-a',
  workspaceId: 'ws-1'
};

const CWD = '/tmp/keeco-acp-test';

/** Deterministic delayed model — real timer, no provider, clearly labeled. */
function delayedModel(ms: number, content: string): ModelClient {
  return {
    id: `delayed-test-model(${ms}ms)`,
    async generate() {
      await new Promise((resolve) => setTimeout(resolve, ms));
      return { content, toolCalls: [] };
    }
  };
}

/** Fixed-reply model (prompt-independent). */
function staticModel(content: string): ModelClient {
  return {
    id: 'static-test-model',
    async generate() {
      return { content, toolCalls: [] };
    }
  };
}

interface Harness {
  readonly runService: AgentRunService;
  readonly runStore: InMemoryRunStore;
  readonly protocolStore: InMemoryAcpProtocolStore;
  readonly role: AcpAgentRole;
  readonly observations: AcpObservationEvent[];
}

function makeHarness(options: { model?: ModelClient; maxLineBytes?: number }): Harness {
  const runStore = new InMemoryRunStore();
  const runService = new AgentRunService({
    store: runStore,
    targets: [
      new LocalTrustedTarget(
        options.model ?? staticModel('lifecycle-reply'),
        builtinTestCapabilities()
      )
    ],
    authority: 'acp-lifecycle-test',
    scope: { tenantId: 'tenant-a', workspaceId: 'ws-1' },
    workerId: 'w1',
    leaseTtlMs: 60_000
  });
  const protocolStore = new InMemoryAcpProtocolStore();
  const observations: AcpObservationEvent[] = [];
  const observe: AcpObservationSink = { observe: (event) => observations.push(event) };
  const role = new AcpAgentRole({
    authorization: {
      async authenticate({ metadata }) {
        return metadata['token'] === 'alice' ? ALICE : null;
      },
      async authorize() {
        return { allowed: true };
      },
      executionPrincipalOf: executionPrincipalFromTransport
    } satisfies AcpAuthorizationPort,
    runService,
    runStore,
    protocolStore,
    observe,
    config: {
      agentInfo: { name: 'keeco-acp-test', version: '0.0.0' },
      profile: { agentKey: 'acp-test', tools: ['test.echo'], agent: null },
      ...(options.maxLineBytes !== undefined ? { maxLineBytes: options.maxLineBytes } : {}),
      pollIntervalMs: 10,
      kickExecution: () => void runService.drain(50)
    }
  });
  return { runService, runStore, protocolStore, role, observations };
}

interface RawResponseLine {
  id?: number;
  result?: unknown;
  error?: { code?: number; message?: string };
}

interface RawConnection {
  readonly toAgent: PassThrough;
  readonly fromAgent: PassThrough;
  request(method: string, params: unknown, timeoutMs?: number): Promise<unknown>;
  /** Request that also exposes its JSON-RPC id (for manual line readers). */
  requestWithId(
    method: string,
    params: unknown,
    timeoutMs?: number
  ): { id: number; promise: Promise<unknown> };
  /** Routes one response line into the pending map (manual reader mode). */
  dispatchLine(line: string): void;
  notify(method: string, params: unknown): void;
  sendRaw(line: string): void;
  /** JSON-RPC error responses the peer sent with a null id (parse errors). */
  readonly nullIdErrors: Array<{ code?: number }>;
  /** Every protocol line received so far (in delivery order). */
  readonly lines: string[];
}

/**
 * Serves one connection over real byte pipes and returns a raw line client
 * whose pending requests reject when the stream ends (close semantics must
 * fail pending work, never leave it hanging).
 */
async function serveRaw(
  harness: Harness,
  options: { lineDelayMs?: number } = {}
): Promise<RawConnection> {
  const agentConnection = await harness.role.openConnection({
    transport: 'stdio:test-pipe',
    metadata: { token: 'alice' }
  });
  const toAgent = new PassThrough();
  const fromAgent = new PassThrough();
  agentConnection.serveStdio({
    output: webWritableFromNode(fromAgent),
    input: webReadableFromNode(toAgent)
  });

  let nextId = 1;
  interface Waiter {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }
  const pending = new Map<number, Waiter>();
  const settle = (id: number, run: (waiter: Waiter) => void) => {
    const waiter = pending.get(id);
    if (!waiter) return;
    pending.delete(id);
    clearTimeout(waiter.timer);
    run(waiter);
  };
  const failAll = (reason: string) => {
    for (const waiter of pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`agent stream closed: ${reason}`));
    }
    pending.clear();
  };
  const dispatch = (message: RawResponseLine) => {
    if (typeof message.id !== 'number') return;
    settle(message.id, (waiter) => {
      if (message.error)
        waiter.reject(
          Object.assign(new Error(message.error.message ?? 'rpc error'), {
            code: message.error.code
          })
        );
      else waiter.resolve(message.result);
    });
  };
  const nullIdErrors: Array<{ code?: number }> = [];
  const lines: string[] = [];
  const onLine = (line: string) => {
    lines.push(line);
    if (line.trim().length === 0) return;
    try {
      const message = JSON.parse(line) as RawResponseLine;
      if (message.id === null && message.error)
        nullIdErrors.push({
          ...(message.error.code !== undefined ? { code: message.error.code } : {})
        });
      dispatch(message);
    } catch {
      /* unparseable lines never reach here: the SDK answers them itself */
    }
  };
  fromAgent.setEncoding('utf8');
  let buffer = '';
  // Slow-consumer pacing: the flowing handler pauses the stream, drains its
  // lines at a paced rate, then resumes — while paused the pipe fills and the
  // agent-side writer awaits drain, which IS the backpressure under test.
  let draining = false;
  fromAgent.on('data', (chunk: string) => {
    buffer += chunk;
    if (draining) return;
    draining = true;
    fromAgent.pause();
    void (async () => {
      for (;;) {
        const newline = buffer.indexOf('\n');
        if (newline < 0) break;
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        onLine(line);
        if ((options.lineDelayMs ?? 0) > 0)
          await new Promise((r) => setTimeout(r, options.lineDelayMs));
      }
      draining = false;
      fromAgent.resume();
    })();
  });
  fromAgent.on('end', () => failAll('end'));
  fromAgent.on('error', (error: Error) => failAll(error.message));

  const send = (payload: unknown) => {
    toAgent.write(`${JSON.stringify(payload)}\n`);
  };
  const requestWithId = (method: string, params: unknown, timeoutMs = 8_000) => {
    const id = nextId++;
    const promise = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`raw rpc timeout: ${method}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      if (fromAgent.readableEnded) {
        pending.delete(id);
        clearTimeout(timer);
        reject(new Error('agent stream closed: already ended'));
      }
    });
    send({ jsonrpc: '2.0', id, method, params });
    return { id, promise };
  };
  return {
    toAgent,
    fromAgent,
    nullIdErrors,
    lines,
    requestWithId,
    request: (method, params, timeoutMs) => requestWithId(method, params, timeoutMs).promise,
    dispatchLine: (line) => onLine(line),
    notify: (method, params) => send({ jsonrpc: '2.0', method, params }),
    sendRaw: (line) => toAgent.write(line)
  };
}

const initialize = (raw: RawConnection) =>
  raw.request('initialize', {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: 'raw-test-client', version: '0.0.0' }
  });

async function until(assertion: () => boolean | Promise<boolean>, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await assertion()) return;
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('ACP agent role host lifecycle over real byte streams (P25c item 9)', () => {
  const closers: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
  });

  it('answers a polluted protocol line with a parse error and stays functional', async () => {
    const harness = makeHarness({});
    closers.push(() => harness.role.close());

    const polluted = await serveRaw(harness);
    const handshake = (await initialize(polluted)) as { protocolVersion: number };
    expect(handshake.protocolVersion).toBe(1);

    // Garbage on the protocol channel: the official SDK answers with a
    // JSON-RPC parse error (id null) and keeps serving — a v1-conformant
    // error response, neither a crash nor a silent drop.
    polluted.sendRaw('### GARBAGE NOT JSON ###\n');
    await until(() => polluted.nullIdErrors.length > 0);
    expect(polluted.nullIdErrors[0]!.code).toBe(-32700);
    expect(harness.observations.some((event) => event.kind === 'connection-close')).toBe(false);

    const session = (await polluted.request('session/new', { cwd: CWD, mcpServers: [] })) as {
      sessionId: string;
    };
    const reply = (await polluted.request('session/prompt', {
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'after-pollution' }]
    })) as { stopReason: string };
    expect(reply.stopReason).toBe('end_turn');
  });

  it('fails the connection on a frame exceeding maxLineBytes, then serves a fresh one', async () => {
    const harness = makeHarness({ maxLineBytes: 8 * 1024 });
    closers.push(() => harness.role.close());

    const bounded = await serveRaw(harness);
    await initialize(bounded);
    // One frame larger than the configured bound with NO newline inside: the
    // adapter's own line bound must error the stream (bounded buffers, item 9).
    bounded.sendRaw(`X`.repeat(16 * 1024) + '\n');
    await until(() => harness.observations.some((event) => event.kind === 'connection-close'));
    // The SDK does not necessarily end its writable on an input error, so
    // the assertion is the closed admission, not stream EOF.
    const inFlightAfterClose = bounded.request('session/new', { cwd: CWD, mcpServers: [] }, 500);
    await expect(inFlightAfterClose).rejects.toThrow(/closed|已关闭/);

    // A NEW connection on the SAME role works end to end — one bad peer
    // never wedges the host.
    const fresh = await serveRaw(harness);
    await initialize(fresh);
    const session = (await fresh.request('session/new', { cwd: CWD, mcpServers: [] })) as {
      sessionId: string;
    };
    const reply = (await fresh.request('session/prompt', {
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'after-frame-bound' }]
    })) as { stopReason: string };
    expect(reply.stopReason).toBe('end_turn');
  });

  it('delivers a long chunked reply to a slow consumer with no loss or duplication', async () => {
    // 100 labeled segments chunked into many session/update frames push the
    // agent-side writer into real backpressure against a consumer that paces
    // one line every 2ms (the flowing handler pauses the pipe while paced).
    const segments = Array.from(
      { length: 100 },
      (_, index) => `seg${String(index).padStart(4, '0')};`
    );
    const reply = segments.join('');
    const harness = makeHarness({ model: staticModel(reply) });
    closers.push(() => harness.role.close());

    const raw = await serveRaw(harness, { lineDelayMs: 2 });
    await initialize(raw);
    const session = (await raw.request('session/new', { cwd: CWD, mcpServers: [] })) as {
      sessionId: string;
    };
    const response = (await raw.request('session/prompt', {
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'chunked-question' }]
    })) as { stopReason: string };
    expect(response.stopReason).toBe('end_turn');
    // Let the paced drainer finish any tail still in the pipe.
    await until(() => {
      const last = raw.lines[raw.lines.length - 1];
      return last !== undefined && last.includes('"result"') && last.includes('stopReason');
    }, 2_000);

    // Reassemble the agent text from session/update frames.
    const agentChunks: string[] = [];
    const userChunks: string[] = [];
    for (const line of raw.lines) {
      const message = JSON.parse(line) as {
        method?: string;
        params?: {
          update?: { sessionUpdate?: string; content?: { type?: string; text?: string } };
        };
      };
      if (message.method !== 'session/update') continue;
      const update = message.params?.update;
      if (!update || update.content?.type !== 'text') continue;
      if (update.sessionUpdate === 'agent_message_chunk')
        agentChunks.push(update.content.text ?? '');
      if (update.sessionUpdate === 'user_message_chunk') userChunks.push(update.content.text ?? '');
    }
    expect(userChunks.join('')).toBe('chunked-question');
    const joined = agentChunks.join('');
    expect(joined).toBe(reply); // no loss
    const indices = joined
      .split(';')
      .filter((part) => part.length > 0)
      .map((part) => Number(part.slice(3)));
    expect(new Set(indices).size).toBe(indices.length); // no duplication
    expect(indices).toEqual([...indices].sort((a, b) => a - b)); // in order
  });

  it('close() settles the active turn as unknown while the run keeps going in the ledger', async () => {
    const harness = makeHarness({ model: delayedModel(500, 'close-during-turn') });
    closers.push(() => harness.role.close());

    const raw = await serveRaw(harness);
    await initialize(raw);
    const session = (await raw.request('session/new', { cwd: CWD, mcpServers: [] })) as {
      sessionId: string;
    };
    const inFlight = raw.request('session/prompt', {
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'slow-question' }]
    });
    // Attach BEFORE close: the unknown-outcome response can land while
    // close() is still flushing, and an unattached rejection would be an
    // unhandled rejection, not a test observation.
    const outcomePromise = inFlight.then(
      () => 'unexpected-success' as const,
      (error: Error & { code?: number }) =>
        error.code === ACP_ERROR.UNKNOWN_OUTCOME ? 'unknown-outcome' : 'stream-closed'
    );
    await new Promise((resolve) => setTimeout(resolve, 80));

    await harness.role.close();
    // The prompt settles as an explicit failure — either the honest
    // UNKNOWN_OUTCOME response or the stream close. A fake success (or a
    // hang) is what would be wrong.
    const outcome = await outcomePromise;
    expect(['unknown-outcome', 'stream-closed']).toContain(outcome);

    // The run was NOT canceled by dispose: it finishes on its own.
    await until(async () => {
      const runs = await harness.runStore.listRuns(
        { tenantId: 'tenant-a', workspaceId: 'ws-1' },
        { limit: 10 }
      );
      return runs.length === 1 && runs[0]!.status === 'succeeded';
    });
    // The turn is still open in the store (recovery owns settling it) and
    // the session fact survives for resume.
    const turns = await harness.protocolStore.listTurns(`a:${session.sessionId}`);
    expect(turns).toHaveLength(1);
    expect(['pending', 'running']).toContain(turns[0]!.state);
    const persisted = await harness.protocolStore.getSession(`a:${session.sessionId}`);
    expect(persisted?.state).toBe('active');
    // Admission is closed for new peers.
    await expect(
      harness.role.openConnection({ transport: 'stdio:test-pipe', metadata: { token: 'alice' } })
    ).rejects.toThrow(/准入已关闭|已关闭/);
  });

  it('is idempotent: repeated close() resolves once and emits exactly one close fact', async () => {
    const harness = makeHarness({});
    const raw = await serveRaw(harness);
    await initialize(raw);
    await Promise.all([harness.role.close(), harness.role.close(), harness.role.close()]);
    await harness.role.close();
    const closedFacts = harness.observations.filter((event) => event.kind === 'connection-close');
    expect(closedFacts).toHaveLength(1);
  });
});
