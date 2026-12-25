import { createHash } from 'node:crypto';
import type { RunStatus } from '@keeco/contracts';
import type { Message, Part, Task, TaskState } from '@a2a-js/sdk';
import { Role, TaskState as TaskStateEnum } from '@a2a-js/sdk';
import type { RunRecord } from '@keeco/agent-runtime';
import type { A2AWireTaskState } from './types.js';
import { isTerminalA2ATaskState } from './types.js';

/**
 * Wire mapping: local Run facts → A2A 1.0 wire shapes, digests and stable
 * keys. Pure functions only — no I/O, no clock, no store access.
 */

export function taskStateEnumOf(wire: A2AWireTaskState): TaskState {
  return TaskStateEnum[wire];
}

export function wireStateOfRun(status: RunStatus): A2AWireTaskState {
  switch (status) {
    case 'pending':
      return 'TASK_STATE_SUBMITTED';
    case 'running':
    case 'canceling':
      // No wire state for "cancel in progress": the task is still WORKING
      // until the ledger actually lands in canceled.
      return 'TASK_STATE_WORKING';
    case 'succeeded':
      return 'TASK_STATE_COMPLETED';
    case 'failed':
      return 'TASK_STATE_FAILED';
    case 'canceled':
      return 'TASK_STATE_CANCELED';
  }
}

export function isTerminalRunStatus(status: RunStatus): boolean {
  return isTerminalA2ATaskState(wireStateOfRun(status));
}

export interface TextPartExtraction {
  readonly ok: true;
  readonly text: string;
}

export interface UnsupportedPartExtraction {
  readonly ok: false;
  readonly reason: 'empty' | 'non-text';
  readonly detail: string;
}

export type PartExtraction = TextPartExtraction | UnsupportedPartExtraction;

/** Only text parts are accepted this round; anything else is a real refusal, not a coercion. */
export function textOfParts(parts: readonly Part[]): PartExtraction {
  if (parts.length === 0) return { ok: false, reason: 'empty', detail: 'message has no parts' };
  const texts: string[] = [];
  for (const part of parts) {
    if (!part.content || part.content.$case !== 'text') {
      return {
        ok: false,
        reason: 'non-text',
        detail: 'only text parts are supported in this migration round'
      };
    }
    texts.push(part.content.value);
  }
  const text = texts.join('\n');
  if (text.length === 0) return { ok: false, reason: 'empty', detail: 'text parts are empty' };
  return { ok: true, text };
}

/** Stable JSON stringify: object keys sorted, no undefined emission. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`);
  return `{${entries.join(',')}}`;
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/**
 * Digest over the request semantics this adapter actually acts on: the whole
 * message (id, ids, parts, metadata), the addressed AGENT (an agent endpoint is
 * part of the request semantics — the same messageId sent to another agent is a
 * different request), the accepted-output/history/return configuration and the
 * request metadata. Same message id with a different digest is a conflict, not
 * a duplicate.
 */
export function inboundRequestDigest(input: {
  readonly agentKey: string;
  readonly message: unknown;
  readonly configuration: unknown;
  readonly metadata: unknown;
}): string {
  return sha256Hex(
    canonicalJson({
      v: 2,
      agentKey: input.agentKey,
      message: input.message,
      configuration: input.configuration ?? null,
      metadata: input.metadata ?? null
    })
  );
}

/**
 * Digest over the outbound request semantics INCLUDING the local scope that
 * owns the send: two different local principals sending the same text with the
 * same messageId are two independent intents, and their digests must differ
 * exactly like their unique keys do.
 */
export function outboundRequestDigest(input: {
  readonly scopeKey: string;
  readonly message: unknown;
  readonly configuration: unknown;
}): string {
  return sha256Hex(
    canonicalJson({
      v: 2,
      scopeKey: input.scopeKey,
      message: input.message,
      configuration: input.configuration ?? null
    })
  );
}

const ID_SAFE = /^[A-Za-z0-9_-]+$/;

/**
 * Stable local submit key from the business idempotency identity
 * (peer, messageId). Deterministic across restarts so crash-window recovery
 * can safely re-submit: the run ledger answers 'duplicate' with the same run.
 */
export function stableSubmitKey(prefix: string, peerKey: string, messageId: string): string {
  if (!ID_SAFE.test(messageId))
    throw new Error(`message id contains characters outside [A-Za-z0-9_-]: ${messageId}`);
  return `${prefix}_${sha256Hex(`${peerKey}\n${messageId}`).slice(0, 40)}`;
}

export function peerKeyOf(principal: {
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly subject: { readonly kind: string; readonly id: string };
}): string {
  return scopeKeyOf({
    tenantId: principal.tenantId,
    workspaceId: principal.workspaceId,
    kind: principal.subject.kind,
    id: principal.subject.id
  });
}

/**
 * Flat-principal variant of peerKeyOf (A2ATransportPrincipal shape).
 *
 * Each segment is percent-encoded before joining, so the encoding is
 * injective: (tenant='t/a', ws='b') and (tenant='t', ws='a/b') can never
 * produce the same key. The wire format stays readable for the common
 * all-safe-identifier case (encode leaves [A-Za-z0-9-_.!~*'()] untouched);
 * any '/', '%' or non-ASCII inside a segment is escaped deterministically.
 * The same function backs BOTH the inbound peer key and the outbound scope
 * key, so both identity spaces share the guarantee. This is an internal
 * encoding, not a contract on identifier character sets — identifier
 * validity is enforced at the authentication authority / public entry,
 * not here.
 */
export function scopeKeyOf(principal: {
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly kind: string;
  readonly id: string;
}): string {
  return [principal.tenantId, principal.workspaceId, principal.kind, principal.id]
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

/**
 * Text part constructor: the SDK Part interface requires metadata/filename/
 * mediaType keys to be present (they are `| undefined` or string in the
 * .d.ts even where the proto marks them optional).
 */
export function textPart(value: string): Part {
  return {
    content: { $case: 'text', value },
    metadata: undefined,
    filename: '',
    mediaType: 'text/plain'
  };
}

/** SDK Message for a local run's final output. No fabrication: output or failure text only. */
export function agentMessageOfRun(
  run: RunRecord,
  ids: { readonly messageId: string; readonly taskId: string; readonly contextId: string }
): Message {
  const text =
    run.status === 'succeeded'
      ? (run.output ?? '')
      : run.failure !== null
        ? `run failed (${run.failure.code}): ${run.failure.message}`
        : '';
  return {
    messageId: ids.messageId,
    contextId: ids.contextId,
    taskId: ids.taskId,
    role: Role.ROLE_AGENT,
    parts: [textPart(text)],
    metadata: {},
    extensions: [],
    referenceTaskIds: []
  };
}

/** SDK Task snapshot of a local run. Artifacts stay empty this round (reference-only policy). */
export function taskOfRun(
  run: RunRecord,
  ids: { readonly externalTaskId: string; readonly externalContextId: string },
  history: readonly Message[]
): Task {
  const state = wireStateOfRun(run.status);
  const finalMessage = isTerminalRunStatus(run.status)
    ? agentMessageOfRun(run, {
        messageId: `a2amsg_${sha256Hex(`${run.id}\nfinal`).slice(0, 24)}`,
        taskId: ids.externalTaskId,
        contextId: ids.externalContextId
      })
    : null;
  return {
    id: ids.externalTaskId,
    contextId: ids.externalContextId,
    status: {
      state: taskStateEnumOf(state),
      message: finalMessage === null ? undefined : finalMessage,
      timestamp: run.updatedAt.toISOString()
    },
    artifacts: [],
    metadata: {},
    history: [...history]
  };
}

/** historyLength semantics: undefined = all, 0 = none, N = last N. */
export function sliceHistory(
  history: readonly Message[],
  historyLength: number | undefined
): Message[] {
  if (historyLength === undefined) return [...history];
  if (historyLength <= 0) return [];
  return history.slice(-historyLength);
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('aborted'));
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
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
