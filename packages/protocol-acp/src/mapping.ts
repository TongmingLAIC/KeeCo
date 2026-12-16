import { createHash } from 'node:crypto';
import type { ContentBlock, StopReason } from '@agentclientprotocol/sdk';
import type { RunRecord } from '@keeco/agent-runtime';
import type { AcpStopReason } from './types.js';

/** Shared pure mapping helpers (no I/O) for both ACP roles. */

export const ACP_PROMPT_CHAR_LIMIT = 20_000;
export const ACP_OUTPUT_CHUNK_CHARS = 2_000;

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'));
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function stableDigest(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

/**
 * Deterministic run-submission key for an agent-role turn. Two replicas (or a
 * crash-window recovery) re-deriving the key for the same claimed turn land
 * on the SAME run-ledger idempotency key: the run store is the dedup arbiter.
 */
export function agentTurnSubmitKey(sessionKey: string, turnSeq: number): string {
  return `acp-turn:${sessionKey}:${turnSeq}`;
}

/**
 * Digest of the accepted prompt content for an agent-role turn (audit fact on
 * the protocol record). The RUN identity digest is the ledger's own domain —
 * it covers prompt, tools, principal AND the accepted-history digest,
 * and it is what makes same-key-different-history a conflict there.
 */
export function agentTurnDigest(input: {
  agentKey: string;
  promptText: string;
  tools: readonly string[];
}): string {
  return stableDigest({ agentKey: input.agentKey, prompt: input.promptText, tools: input.tools });
}

/** Digest for a client-role outbound intent (caller turnKey is the identity). */
export function outboundTurnDigest(input: {
  peerId: string;
  promptText: string;
  cwd: string;
}): string {
  return stableDigest({ peerId: input.peerId, prompt: input.promptText, cwd: input.cwd });
}

/**
 * Extracts the text of a prompt. The adapter advertises no non-text prompt
 * capabilities, so non-text blocks are an explicit, bounded refusal — never
 * silently dropped and never stringified into the model prompt.
 */
export function promptTextOf(
  prompt: readonly ContentBlock[]
): { ok: true; text: string } | { ok: false; reason: string } {
  if (prompt.length === 0) return { ok: false, reason: 'empty prompt' };
  const texts: string[] = [];
  for (const block of prompt) {
    if (block.type !== 'text')
      return { ok: false, reason: `unsupported prompt block type "${block.type}"` };
    texts.push(block.text);
  }
  const text = texts.join('\n');
  if (text.length > ACP_PROMPT_CHAR_LIMIT)
    return { ok: false, reason: `prompt exceeds ${ACP_PROMPT_CHAR_LIMIT} characters` };
  return { ok: true, text };
}

export function isTerminalRunStatus(status: RunRecord['status']): boolean {
  return status === 'succeeded' || status === 'failed' || status === 'canceled';
}

/** StopReason mapping: run failure reports refusal-class semantics honestly. */
export function stopReasonOfRun(run: RunRecord): AcpStopReason {
  switch (run.status) {
    case 'succeeded':
      return 'end_turn';
    case 'canceled':
      return 'cancelled';
    default:
      return 'refusal';
  }
}

/** Protocol union literal from the adapter's neutral stop reason. */
export function wireStopReason(reason: AcpStopReason): StopReason {
  return reason;
}

export function chunkOutput(text: string, chunkChars = ACP_OUTPUT_CHUNK_CHARS): string[] {
  if (!Number.isSafeInteger(chunkChars) || chunkChars < 1)
    throw new RangeError(
      `chunkOutput: chunkChars must be a positive safe integer, got ${chunkChars}`
    );
  if (text.length === 0) return [];
  const chunks: string[] = [];
  for (let offset = 0; offset < text.length; offset += chunkChars)
    chunks.push(text.slice(offset, offset + chunkChars));
  return chunks;
}

export function isAbsolutePath(path: string): boolean {
  return path.startsWith('/');
}

export function externalId(prefix: string, seed: string, entropy: string): string {
  const digest = createHash('sha256').update(`${prefix}\n${seed}\n${entropy}`).digest('hex');
  return `${prefix}_${digest.slice(0, 20)}`;
}

/**
 * Bounded single-consumer queue with real backpressure: push() awaits when
 * the queue is full, so a slow consumer slows the producer instead of losing
 * or duplicating events. close() releases waiting producers and ends the
 * consumer; fail() ends it with an error.
 */
export class BoundedQueue<T> {
  private readonly items: T[] = [];
  private readonly waiters: Array<{
    resolve: (value: IteratorResult<T>) => void;
    reject: (error: unknown) => void;
  }> = [];
  private readonly pushWaiters: Array<() => void> = [];
  private closed = false;
  private failed = false;
  private failure: unknown = null;

  constructor(readonly capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 1)
      throw new Error(`BoundedQueue capacity must be a positive integer, got ${capacity}`);
  }

  get size(): number {
    return this.items.length;
  }

  async push(item: T): Promise<void> {
    if (this.closed) throw (this.failed ? this.failure : new Error('queue closed'));
    if (this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      waiter?.resolve({ value: item, done: false });
      return;
    }
    while (this.items.length >= this.capacity && !this.closed) {
      await new Promise<void>((resolve) => this.pushWaiters.push(resolve));
    }
    if (this.closed) throw (this.failed ? this.failure : new Error('queue closed'));
    this.items.push(item);
  }

  next(): Promise<IteratorResult<T>> {
    const item = this.items.shift();
    if (item !== undefined) {
      this.releasePushers();
      return Promise.resolve({ value: item, done: false });
    }
    if (this.closed) {
      if (this.failed) return Promise.reject(this.failure);
      return Promise.resolve({ value: undefined, done: true } as IteratorResult<T>);
    }
    return new Promise<IteratorResult<T>>((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  private releasePushers(): void {
    while (this.pushWaiters.length > 0) this.pushWaiters.shift()?.();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.waiters)
      waiter.resolve({ value: undefined, done: true } as IteratorResult<T>);
    this.waiters.length = 0;
    this.releasePushers();
  }

  fail(error: unknown): void {
    if (this.closed) return;
    this.failed = true;
    this.failure = error;
    for (const waiter of this.waiters) waiter.reject(error);
    this.waiters.length = 0;
    this.close();
  }
}
