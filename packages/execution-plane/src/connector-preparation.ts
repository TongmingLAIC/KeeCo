import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  ConnectionRequestDismissed,
  runDeadlineAt,
  executionValueDigest,
  type RunStore,
  type RunConnectionRequestRecord
} from '@keeco/agent-runtime';
import type { OperationManifest, Principal } from '@keeco/contracts';
import { ConnectionInvokeError, type ConnectionInvocationService } from '@keeco/connections';
import type { BridgeToolPreparation } from './harness/runs.js';
import { nativeToolParameters } from './harness/tool-parameters.js';
import { parseConnectorCapability } from './connector-target.js';
import { connectorAccount, matchesAccountScopes } from './connector-account.js';

export interface ConnectorToolPreparationOptions {
  readonly store: RunStore;
  readonly invocation: () => ConnectionInvocationService | null;
  readonly principalOf: (runId: string) => Promise<Principal | null>;
  readonly pollIntervalMs?: number;
  readonly timeoutMs?: number;
}

type Input = Parameters<BridgeToolPreparation['prepare']>[0];
type Result = Awaited<ReturnType<BridgeToolPreparation['prepare']>>;
const denied = (reason: string): Result => ({ kind: 'deny', reason });

/** Waits before native dispatch. RunStore owns requests and the original writer;
 * this service owns neither permission grants nor an alternate execution loop. */
export class ConnectorToolPreparation implements BridgeToolPreparation {
  private readonly pollMs: number;
  private readonly timeoutMs: number;
  constructor(private readonly options: ConnectorToolPreparationOptions) {
    this.pollMs = options.pollIntervalMs ?? 250;
    this.timeoutMs = options.timeoutMs ?? 10 * 60_000;
    if (
      !Number.isSafeInteger(this.pollMs) ||
      this.pollMs < 1 ||
      this.pollMs > 2147483647 ||
      !Number.isSafeInteger(this.timeoutMs) ||
      this.timeoutMs < 1 ||
      this.timeoutMs > 2147483647
    )
      throw new Error('Invalid connection wait timing');
  }

  async prepare(input: Input): Promise<Result> {
    const parsed = parseConnectorCapability(input.capabilityId);
    if (!parsed) return { kind: 'allow' };
    let deadline = Date.now() + this.timeoutMs;
    const expiresAt = new Date(deadline).toISOString();
    let signal = AbortSignal.any([input.signal, AbortSignal.timeout(this.timeoutMs)]);
    const argumentsDigest = executionValueDigest(input.arguments);
    const schemaDigest = `sha256:${createHash('sha256').update(JSON.stringify(input.schema)).digest('hex')}`;
    const read = <T>(operation: () => Promise<T>) => cancellable(signal, operation);
    try {
      for (;;) {
        signal.throwIfAborted();
        const observed = await read(() =>
          this.options.store.readPreparedConnectionRequest(input.reference)
        );
        if (!observed) return { kind: 'cancel' };
        const run = await read(() => this.options.store.getRun(input.reference.runId));
        const tool = run?.binding?.tools.find((entry) => entry.capability === input.capabilityId);
        if (
          !run ||
          !tool?.connector ||
          (tool.connector.connectionId !== null && !tool.connector.storeBinding) ||
          run.binding?.closureDigest !== input.reference.bindingDigest
        )
          return denied('连接器执行绑定不可用');
        const runDeadline = runDeadlineAt(run);
        if (runDeadline !== null && runDeadline < deadline) {
          deadline = runDeadline;
          signal = AbortSignal.any([
            signal,
            AbortSignal.timeout(Math.max(1, deadline - Date.now()))
          ]);
        }
        const invocation = this.options.invocation();
        const operation = invocation?.operationOf(parsed.connectorId, parsed.operationId);
        if (
          !invocation ||
          !operation ||
          operation.version !== tool.capabilityVersion ||
          operation.effect !== input.sideEffect ||
          !isDeepStrictEqual(nativeToolParameters(operation.inputSchema, tool), input.schema)
        )
          return denied('连接器或操作已更新，请重新发起');
        const installedConnectionId = tool.connector.storeBinding
          ? tool.connector.connectionId
          : null;
        const request = observed.kind === 'request' ? observed.request : null;
        if (tool.connector.storeBinding && (!installedConnectionId || request))
          return denied('封存安装连接不能通过新的连接选择替换');
        if (request?.status === 'dismissed' && request.response?.kind === 'dismissed')
          return {
            kind: 'cancel',
            reason: '用户已取消这次账号授权，操作未执行。请勿在本次任务中重试此操作。'
          };
        if (
          observed.kind === 'request' &&
          (observed.expired || ['dismissed', 'cancelled', 'expired'].includes(request!.status))
        )
          return { kind: 'cancel' };
        if (request && Date.parse(request.expiresAt) < deadline) {
          deadline = Date.parse(request.expiresAt);
          signal = AbortSignal.any([
            signal,
            AbortSignal.timeout(Math.max(1, deadline - Date.now()))
          ]);
        }
        if (request && !this.matches(input, request, argumentsDigest, schemaDigest, operation))
          return denied('连接请求与当前操作不一致');
        const principal = await read(() => this.options.principalOf(run.id));
        if (!principal || principal.kind !== 'agent-run' || principal.runId !== run.id)
          return denied('运行身份或授权已失效');
        const account = await read(() =>
          connectorAccount(this.options.store, invocation, run.id, parsed.connectorId)
        );
        const { pinned } = account;
        if (request && request.requirement.providerId !== account.scope.providerId)
          return denied('连接器提供方已变化，请重新发起');
        const selected =
          request?.status === 'selected' && request.response?.kind === 'selected'
            ? request.response.selection
            : null;
        if (request?.status === 'selected' && !selected) return denied('连接请求答复不可用');
        if (pinned && selected && !isDeepStrictEqual(pinned, selected))
          return denied('所选连接与运行已固定的连接不一致');
        const choice = selected ?? pinned;
        if (
          installedConnectionId &&
          choice &&
          (choice.kind !== 'local' || choice.connectionId !== installedConnectionId)
        )
          return denied('运行连接与封存安装连接不一致');
        const prepared = await read(() =>
          invocation.prepare({
            principal,
            connectorId: parsed.connectorId,
            operationId: parsed.operationId,
            operationVersion: tool.capabilityVersion,
            ...(run.input.sessionContext?.sessionId
              ? { sessionRef: run.input.sessionContext.sessionId }
              : {}),
            ...(installedConnectionId
              ? { connectionId: installedConnectionId }
              : choice
                ? { resolveBinding: async () => choice }
                : {})
          })
        );
        if (
          installedConnectionId &&
          (prepared.kind !== 'ready' ||
            prepared.selection.kind !== 'local' ||
            prepared.selection.connectionId !== installedConnectionId)
        )
          return denied('封存安装连接当前不可用');
        // A newly available default must not answer an existing human request.
        if (prepared.kind === 'ready' && (!request || selected)) {
          const latest = await read(() =>
            this.options.store.readPreparedConnectionRequest(input.reference)
          );
          if (!request && latest?.kind === 'request') continue;
          if (
            !latest ||
            (latest.kind === 'request' && (latest.expired || latest.request.status !== 'selected'))
          )
            return { kind: 'cancel' };
          if (
            request &&
            (latest.kind !== 'request' ||
              latest.request.id !== request.id ||
              !isDeepStrictEqual(latest.request.response, request.response))
          )
            return denied('连接请求已变化');
          const { selection, subject } = prepared;
          if (
            selection.kind !== 'local' ||
            !(await read(() =>
              this.options.store.pinPreparedConnection(
                input.reference,
                parsed.connectorId,
                selection.connectionId,
                account.verify(subject)
              )
            ))
          )
            return denied('本次运行的连接选择已变化，请重新发起');
          return { kind: 'allow' };
        }
        if (!request && prepared.kind === 'required') {
          const created = await read(() =>
            this.options.store.recordConnectionRequest({
              reference: input.reference,
              capabilityId: input.capabilityId,
              argumentsDigest,
              schemaDigest,
              sideEffect: input.sideEffect,
              requirement: prepared.requirement,
              expiresAt
            })
          );
          if (!created) return { kind: 'cancel' };
        }
        await pause(this.pollMs, signal);
      }
    } catch (error) {
      if (signal.aborted) return { kind: 'cancel' };
      if (error instanceof ConnectionRequestDismissed)
        return { kind: 'cancel', reason: '用户已在本次任务中取消此账号操作，请勿再次请求授权。' };
      return denied(
        error instanceof ConnectionInvokeError ? error.message : '连接准备失败，请重试'
      );
    }
  }

  private matches(
    input: Input,
    request: RunConnectionRequestRecord,
    argumentsDigest: string,
    schemaDigest: string,
    operation: OperationManifest
  ): boolean {
    return (
      request.capabilityId === input.capabilityId &&
      request.argumentsDigest === argumentsDigest &&
      request.schemaDigest === schemaDigest &&
      request.sideEffect === input.sideEffect &&
      matchesAccountScopes(operation, request.requirement.requestedScopes)
    );
  }
}

async function cancellable<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    const value = await Promise.race([operation(), cancelled]);
    signal.throwIfAborted();
    return value;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}
function pause(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}
