import { spawn, type ChildProcess } from 'node:child_process';

/**
 * Transport plumbing for ACP v1 stdio: a node↔web stream
 * bridge for the official SDK's `ndJsonStream` (ROOT entry only — the
 * experimental node adapter is out of bounds), byte/line bounds, and the
 * FIRST-PARTY TRUSTED child host used by tests. This is NOT an isolation
 * boundary: production untrusted peers must go through the P07-backed host
 * port (see client.ts — production connections are refused without it).
 */

/** Default transport bounds (each overridable via config). */
export const ACP_TRANSPORT_DEFAULTS = {
  /** Max bytes of ONE ndjson line; larger frames fail the stream. */
  maxLineBytes: 4 * 1024 * 1024,
  /** Max buffered outbound messages before push() starts awaiting (backpressure). */
  updateQueueCapacity: 256,
  /** Handshake deadline for `initialize`. */
  initializeTimeoutMs: 15_000,
  /** Per-request deadline for client-role turns (unknown-outcome boundary). */
  requestTimeoutMs: 120_000,
  /** Grace after $/cancel_request before a hang is declared unknown. */
  cancelGraceMs: 2_000,
  pollIntervalMs: 50
} as const;

/**
 * Pull-based ReadableStream over a node readable. The node side is resumed
 * only while the SDK reader pulls, so a slow protocol reader applies real
 * backpressure all the way to the peer's stdout.
 */
export function webReadableFromNode(
  source: NodeJS.ReadableStream & { [Symbol.asyncIterator](): AsyncIterator<Uint8Array> }
): ReadableStream<Uint8Array> {
  const iterator = source[Symbol.asyncIterator]();
  let done = false;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (done) {
          controller.close();
          return;
        }
        try {
          const next = await iterator.next();
          if (next.done) {
            done = true;
            controller.close();
            return;
          }
          // stdout is never given an encoding, so chunks are bytes
          // (Buffer is a Uint8Array); the cast only narrows @types/node's
          // string|Buffer async-iterator union.
          controller.enqueue(next.value as unknown as Uint8Array);
        } catch (error) {
          done = true;
          controller.error(error);
        }
      },
      cancel() {
        done = true;
        void iterator.return?.().catch(() => undefined);
      }
    },
    { highWaterMark: 1 }
  );
}

type NodeByteWritableEvent = 'drain' | 'close' | 'error';

/** Minimal byte-writable surface this bridge needs from a node stream. */
export interface NodeByteWritable {
  write(chunk: Uint8Array, callback?: (error: Error | null | undefined) => void): boolean;
  end(callback?: () => void): void;
  once(event: NodeByteWritableEvent, listener: (...args: unknown[]) => void): unknown;
  off?(event: NodeByteWritableEvent, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: NodeByteWritableEvent, listener: (...args: unknown[]) => void): unknown;
  readonly destroyed?: boolean;
  destroy?(error?: Error): void;
}

function detachListener(
  target: NodeByteWritable,
  event: NodeByteWritableEvent,
  listener: (...args: unknown[]) => void
): void {
  if (target.off) {
    target.off(event, listener);
  } else {
    target.removeListener?.(event, listener);
  }
}

function toStreamError(value: unknown, fallback: string): Error {
  return value instanceof Error ? value : new Error(typeof value === 'string' ? value : fallback);
}

/**
 * WritableStream over a node writable with real backpressure: writes await
 * 'drain' when the pipe buffer is full instead of buffering unboundedly.
 */
export function webWritableFromNode(target: NodeByteWritable): WritableStream<Uint8Array> {
  return new WritableStream<Uint8Array>({
    write(chunk) {
      return new Promise<void>((resolve, reject) => {
        let settled = false;
        let writeReturned = false;
        let ok = false;
        let callbackDone = false;
        let attached = false;
        const onDrain = () => finish();
        const onError = (error: unknown) => finish(toStreamError(error, 'stream write error'));
        const onClose = () => finish(new Error('stream closed before drain'));
        const detach = () => {
          if (!attached) return;
          attached = false;
          detachListener(target, 'drain', onDrain);
          detachListener(target, 'error', onError);
          detachListener(target, 'close', onClose);
        };
        const finish = (error?: Error | null) => {
          if (settled) return;
          settled = true;
          detach();
          if (error) reject(error);
          else resolve();
        };
        ok = target.write(chunk, (error) => {
          if (error) {
            finish(error);
            return;
          }
          callbackDone = true;
          if (writeReturned && ok) finish();
        });
        writeReturned = true;
        if (settled) return;
        if (ok) {
          if (callbackDone) finish();
        } else {
          if (target.destroyed) {
            finish(new Error('stream closed before drain'));
            return;
          }
          attached = true;
          target.once('drain', onDrain);
          target.once('error', onError);
          target.once('close', onClose);
        }
      });
    },
    close() {
      if (target.destroyed) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        let settled = false;
        const onError = (error: unknown) => finish(toStreamError(error, 'stream close error'));
        const onClose = () => finish();
        const finish = (error?: Error | null) => {
          if (settled) return;
          settled = true;
          detachListener(target, 'error', onError);
          detachListener(target, 'close', onClose);
          if (error) reject(error);
          else resolve();
        };
        target.once('error', onError);
        target.once('close', onClose);
        target.end(() => finish());
      });
    },
    abort(reason) {
      target.destroy?.(
        reason instanceof Error
          ? reason
          : typeof reason === 'string'
            ? new Error(reason)
            : undefined
      );
    }
  });
}

/**
 * Line-bound enforcement over the RAW byte stream feeding ndJsonStream: a
 * single ndjson frame longer than maxLineBytes errors the stream instead of
 * being buffered without bound. (The SDK LineBuffer splits lines but does
 * not bound their length.)
 */
export function boundedLineLength(
  source: ReadableStream<Uint8Array>,
  maxLineBytes: number
): ReadableStream<Uint8Array> {
  if (!Number.isSafeInteger(maxLineBytes) || maxLineBytes < 1)
    throw new RangeError(
      `acp boundedLineLength: maxLineBytes must be a positive safe integer, got ${maxLineBytes}`
    );
  let lineBytes = 0;
  return source.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        // Measure EVERY completed frame in this chunk (plus any pending tail
        // from earlier chunks), not just the open remainder — a frame that
        // arrives complete in one write is bounded the same way.
        let start = 0;
        for (;;) {
          const newline = chunk.indexOf(0x0a, start);
          if (newline < 0) break;
          const frameBytes = lineBytes + (newline - start + 1);
          if (frameBytes > maxLineBytes) {
            controller.error(
              new Error(`acp frame exceeds maxLineBytes=${maxLineBytes} (${frameBytes} bytes)`)
            );
            return;
          }
          lineBytes = 0;
          start = newline + 1;
        }
        lineBytes += chunk.length - start;
        if (lineBytes > maxLineBytes) {
          controller.error(
            new Error(`acp frame exceeds maxLineBytes=${maxLineBytes} (no newline within bound)`)
          );
          return;
        }
        controller.enqueue(chunk);
      }
    })
  );
}

/** Child process handle the client role drives; the HOST owns the process. */
export interface AcpChildProcess {
  readonly stdin: NodeJS.WritableStream;
  readonly stdout: NodeJS.ReadableStream & { [Symbol.asyncIterator](): AsyncIterator<Uint8Array> };
  readonly stderr: NodeJS.ReadableStream;
  readonly pid: number | null;
  /** Resolves exactly once when the process (tree) has fully exited. */
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** Kills the whole process tree; resolves once exit is confirmed. */
  killTree(): Promise<void>;
}

/**
 * Validates an explicit child environment (spawn would reject these shapes
 * later with a less precise error). The point is not the checks themselves
 * but that the environment is a CLOSED, caller-provided object.
 */
function validatedEnv(env: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (key.length === 0 || key.includes('=') || key.includes('\0'))
      throw new Error(`acp first-party host: invalid env key ${JSON.stringify(key)}`);
    if (typeof value !== 'string' || value.includes('\0'))
      throw new Error(`acp first-party host: invalid env value for ${JSON.stringify(key)}`);
    out[key] = value;
  }
  return out;
}

/**
 * First-party TRUSTED direct-spawn host. Used by tests and by deployments
 * where the peer is our own software running locally. This deliberately has
 * NO isolation claims: cleared env / same-user subprocesses are not a
 * security boundary. Untrusted production peers require the P07 OS-isolation
 * host port (client.ts refuses them here).
 *
 * The child environment is the EXPLICIT `env` argument and nothing else:
 * this service never reads, inherits or augments the operator environment
 * (check-boundaries yaml-config rule) — whatever a first-party peer needs
 * (PATH for scripts, test knobs) is provided explicitly by the caller, and
 * the P07 OS-isolated host (agent-runtime process-host) injects credentials
 * through its own named-resolver channel.
 */
export function spawnFirstPartyTrustedChild(input: {
  command: string;
  args: readonly string[];
  /** REQUIRED closed environment; there is no inheritance path. */
  env: Readonly<Record<string, string>>;
  cwd?: string;
  onStderr?: (chunk: string) => void;
}): AcpChildProcess {
  const child: ChildProcess = spawn(input.command, [...input.args], {
    cwd: input.cwd,
    env: validatedEnv(input.env),
    stdio: ['pipe', 'pipe', 'pipe'],
    // Own process group on POSIX so killTree() reaches descendants.
    detached: process.platform !== 'win32'
  });
  const stdout = child.stdout!;
  const stderr = child.stderr!;
  const stdin = child.stdin!;
  let settled = false;
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      resolve({ code, signal });
    };
    child.once('exit', (code, signal) => finish(code, signal));
    // Spawn failures (e.g. ENOENT/EACCES) emit 'error' without 'exit'; settle
    // cleanly instead of crashing the host with an uncaught 'error' event or
    // hanging exit/killTree forever.
    child.once('error', () => finish(null, null));
  });
  if (input.onStderr && !stderr.readableEnded) {
    let buffer = '';
    stderr.setEncoding('utf8');
    stderr.on('data', (chunk: string) => {
      buffer = (buffer + chunk).slice(-8_192);
      const newline = buffer.lastIndexOf('\n');
      if (newline >= 0) {
        const emit = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        input.onStderr?.(emit);
      }
    });
    stderr.on('end', () => {
      if (buffer.length > 0) input.onStderr?.(buffer);
    });
  }
  return {
    stdin,
    stdout,
    stderr,
    pid: child.pid ?? null,
    exit,
    killTree() {
      if (settled || child.exitCode !== null || child.signalCode !== null)
        return exit.then(() => undefined);
      if (child.pid !== null && child.pid !== undefined) {
        try {
          // Negative pid = the whole detached process group.
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          try {
            child.kill('SIGKILL');
          } catch {
            /* already gone */
          }
        }
      }
      return exit.then(() => undefined);
    }
  };
}
