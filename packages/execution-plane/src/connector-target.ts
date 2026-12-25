import { nativeToolParameters } from './harness/tool-parameters.js';
import { createHash } from 'node:crypto';
import type { NativeToolInvoker } from './harness/native-tool-bridge.js';
import { isDeepStrictEqual } from 'node:util';
import { connectorAccount } from './connector-account.js';
import { parseConnectorCapability } from '@keeco/contracts';
import type {
  ExecutionCommand,
  NativeToolDispatchReference,
  ExecutionReceipt,
  HostFacts,
  Principal,
  SessionConnectorSelection
} from '@keeco/contracts';
import type {
  BoundConnectorTool,
  BoundTool,
  ExecutionPrincipal,
  ExecutionRuntimeContext,
  ExecutionTarget,
  InvocationContext,
  RunStore,
  RunRecord,
  ToolCapability
} from '@keeco/agent-runtime';
import {
  invocationOf,
  toolUserArguments,
  executionValueDigest,
  RunConnectionOperationConflict,
  priorOperationReceipt
} from '@keeco/agent-runtime';
import {
  CONNECTOR_OPERATION_DEFAULT_VERSION,
  ConnectionError,
  ConnectionInvokeError,
  ConnectorInvokeError,
  ConnectorEffectUnknownError,
  connectorToolCapabilities,
  type ConnectionInvocationService,
  type ConnectionInvocationAuthorityContext,
  type ConnectorDefinition,
  type ConnectorAttachments,
  type ConnectorRegistry,
  type ConnectionOperations,
  type ConnectorOperation
} from '@keeco/connections';

/**
 * T6 连接器授权执行目标: the execution target behind every
 * `connector.<connectorId>.<operationId>` capability.
 *
 * The binding seals ONLY the authorization reference (BoundConnectorTool —
 * account choice, visibility, granted operations); the credential material
 * stays in the credential seam for the whole run. Every dispatch re-validates
 * the authorization LIVE (`authorizeUse`), so a revoked account, an expired
 * token that cannot refresh, a personal authorization used by another member,
 * or an operation outside the consent set refuses AT DISPATCH TIME with the
 * same vocabulary admission used (撤销传播) — a previously sealed binding can
 * never keep calling a removed account.
 *
 * Token refresh: exactly ONE refresh-and-retry per dispatch, and only when
 * the adapter reports a refreshable token expiry. The rotation happens under
 * the credential seam's record lock; a refresh that answers 'expired' ends
 * the authorization's usable life and the call settles honestly as failed.
 *
 * The adapter is first-party operator-composed code (§6.4), so this target is
 * local-trusted like the workflow lane — but its EFFECT classification comes
 * from the adapter's operation catalog, so approval gates still see external
 * side effects for what they are.
 */

export const CONNECTOR_TARGET_ID = 'connector-target';
export { CONNECTOR_CAPABILITY_PREFIX, parseConnectorCapability } from '@keeco/contracts';

/** Typed guard failure — the code lands verbatim in the call's error record. */
class ConnectorToolError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'ConnectorToolError';
  }
}

export interface ConnectorToolTargetOptions {
  store: RunStore;
  attachmentsFor?(
    run: RunRecord,
    connectorId: string,
    operationId: string,
    args: unknown,
    key: string,
    signal?: AbortSignal
  ): (ConnectorAttachments & { revalidate(): Promise<void> }) | undefined;
  /**
   * The credential seam's authorization service, resolved LAZILY: both
   * entrypoints compose the target before (or independently of) the credential
   * composition, and absence must fail closed, never guess.
   */
  connections: () => ConnectionOperations | null;
  /**
   * 新模型调用面（2026-10-30 设计 §4.4/§7.4）：未绑定引脚经统一授权
   * 端口逐次解析并调用；缺席时未绑定引脚如实拒绝（fail closed）。
   */
  connectionInvocation?: () => ConnectionInvocationService | null;
  /**
   * 从封存运行事实恢复发起人主体（§4.1）：会话运行以发起人权限调用；
   * 返回 null 表示无法如实恢复，调用拒绝。
   */
  connectionPrincipalOf?: (facts: {
    runId: string;
    tenantId: string;
    userId: string;
    sessionId: string | null;
  }) => Promise<Principal | null>;
  /** Trusted installation veto over the original sealed Run/tool; never supplied by tool arguments. */
  validateInstalledBinding?: (context: {
    run: RunRecord;
    tool: BoundTool;
    authority: ConnectionInvocationAuthorityContext;
  }) => Promise<void>;
  /** Wall-clock bound for one adapter invocation. */
  invokeTimeoutMs?: number;
}

function connectorFailure(error: unknown): { code: string; message: string } {
  if (error instanceof ConnectionError) return { code: error.code, message: error.message };
  if (error instanceof ConnectionInvokeError) return { code: error.code, message: error.message };
  if (error instanceof ConnectorInvokeError || error instanceof ConnectorToolError)
    return { code: error.code, message: error.message };
  return {
    code: 'connector_invocation_failed',
    message: 'External service request failed'
  };
}

export class ConnectorToolTarget implements ExecutionTarget {
  readonly id = CONNECTOR_TARGET_ID;
  readonly kind = 'local-trusted' as const;
  readonly trusted = true;
  private closed = false;
  private readonly controllers = new Set<AbortController>();
  private readonly jobs = new Set<Promise<ExecutionReceipt>>();

  constructor(private readonly options: ConnectorToolTargetOptions) {}

  canExecute(capabilityId: string): boolean {
    if (this.closed) return false;
    const parsed = parseConnectorCapability(capabilityId);
    if (!parsed) return false;
    return this.describeCapability(capabilityId) !== null;
  }

  describeCapability(capabilityId: string): ToolCapability | null {
    const parsed = parseConnectorCapability(capabilityId);
    if (!parsed) return null;
    const native = this.options
      .connectionInvocation?.()
      ?.operationOf(parsed.connectorId, parsed.operationId);
    const adapter = this.options.connections()?.personalConnectorOf(parsed.connectorId);
    const operation = adapter?.operations.find((entry) => entry.id === parsed.operationId);
    // A shared capability id must have one approval/schema meaning in both lanes.
    if (
      native &&
      operation &&
      (native.version !== (operation.version ?? CONNECTOR_OPERATION_DEFAULT_VERSION) ||
        native.effect !== operation.effect ||
        !isDeepStrictEqual(native.businessOperation, operation.businessOperation) ||
        !isDeepStrictEqual(native.inputSchema, operation.inputSchema ?? {}))
    )
      return null;
    if (native)
      return {
        id: capabilityId,
        version: native.version,
        sideEffect: native.effect,
        ...(native.businessOperation ? { businessOperation: native.businessOperation } : {}),
        title: native.title,
        description: native.description ?? native.title,
        ...(native.activity ? { activity: native.activity } : {}),
        // Fixed-operation native tools must register the same sealed schema
        // that preparation and dispatch verify, without inventing input fields.
        inputSchema: nativeToolParameters(native.inputSchema, {
          capability: capabilityId,
          operations: [parsed.operationId]
        }),
        ...(native.outputSchema ? { outputSchema: native.outputSchema } : {}),
        async run() {
          throw new Error('Connector operations require sealed dispatch');
        }
      };
    return adapter && operation ? describePersonalCapability(adapter, operation) : null;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const controller of this.controllers)
      controller.abort(new Error('Connector execution target closed'));
    await Promise.allSettled([...this.jobs]);
  }

  readonly invokeTool: NativeToolInvoker = async (id, args, run, signal, dispatch) => {
    const native = dispatch?.native;
    if (!native || native.runId !== run.id || native.callId !== `tool:${dispatch.callId}`)
      throw new ConnectorToolError('connector_call_invalid', 'native dispatch reference required');
    const tool = run.binding?.tools.find((entry) => entry.capability === id);
    if (!tool)
      throw new ConnectorToolError('connector_unsealed', 'connector capability is not sealed');
    const invocation = invocationOf(
      { run, call: { id: native.callId }, command: { capabilityId: id } },
      { id: native.attemptId, generation: native.generation }
    );
    const receipt = await this.executeTracked(
      {
        callId: native.callId,
        attemptId: native.attemptId,
        leaseGeneration: native.generation,
        capabilityId: id,
        capabilityVersion: tool.capabilityVersion,
        input: { ...args, invocation },
        idempotencyKey: `${run.id}:${native.callId}`,
        deadlineMs: 30_000,
        authorization: {
          tenantId: run.tenantId,
          workspaceId: run.workspaceId,
          subject: `${invocation.principal.subjectKind}:${invocation.principal.subjectId}`,
          grants: [...tool.operations]
        },
        target: { id: this.id, kind: this.kind }
      },
      signal ? { signal } : {},
      native
    );
    if (receipt.outcome !== 'succeeded')
      // ToolRuntime retains a plain Error's message, but not its ad-hoc code.
      // Preserve the native bridge's unknown-effect signal through that boundary.
      throw Object.assign(
        new Error(
          receipt.outcome === 'external-unknown'
            ? 'external side effect state unknown'
            : (receipt.error?.message ?? 'connector invocation failed')
        ),
        {
          code:
            receipt.outcome === 'external-unknown'
              ? 'EXTERNAL_UNKNOWN'
              : (receipt.error?.code ?? 'connector_invocation_failed')
        }
      );
    return receipt.output ?? {};
  };

  execute(command: ExecutionCommand, runtime?: ExecutionRuntimeContext): Promise<ExecutionReceipt> {
    return this.executeTracked(command, runtime);
  }

  private executeTracked(
    command: ExecutionCommand,
    runtime?: ExecutionRuntimeContext,
    native?: NativeToolDispatchReference
  ): Promise<ExecutionReceipt> {
    const controller = new AbortController();
    this.controllers.add(controller);
    const signal = runtime?.signal
      ? AbortSignal.any([runtime.signal, controller.signal])
      : controller.signal;
    const job = this.executeCommand(command, { ...runtime, signal }, native).finally(() => {
      this.controllers.delete(controller);
      this.jobs.delete(job);
    });
    this.jobs.add(job);
    return job;
  }

  private async executeCommand(
    command: ExecutionCommand,
    runtime?: ExecutionRuntimeContext,
    native?: NativeToolDispatchReference
  ): Promise<ExecutionReceipt> {
    const base = { attemptId: command.attemptId, leaseGeneration: command.leaseGeneration };
    let writeReturned = false;
    // Pre-abort settles canceled with NO effect claim — the adapter was never
    // entered (§151: late responses for abandoned calls must not guess).
    if (runtime?.signal?.aborted) {
      runtime.notDispatched?.();
      return {
        ...base,
        outcome: 'canceled',
        error: {
          code: 'connector_canceled',
          message: 'connector call was canceled before dispatch'
        },
        effectReport: { sideEffect: 'none', completed: false }
      };
    }
    try {
      if (this.closed)
        throw new ConnectorToolError('connector_unavailable', 'Connector target is closed');
      const parsed = parseConnectorCapability(command.capabilityId);
      if (!parsed)
        throw new ConnectorToolError(
          'connector_unavailable',
          'capability is not a connector operation'
        );
      const invocation = command.input['invocation'] as InvocationContext | undefined;
      if (
        !invocation ||
        invocation.callId !== command.callId ||
        invocation.attemptId !== command.attemptId ||
        invocation.generation !== command.leaseGeneration
      )
        throw new ConnectorToolError(
          'connector_invocation_invalid',
          'dispatch envelope does not match the claimed call'
        );
      const run = await this.options.store.getRun(invocation.runId);
      if (
        !run?.binding ||
        run.status !== 'running' ||
        run.leaseGeneration !== command.leaseGeneration ||
        run.binding.closureDigest !== invocation.bindingDigest ||
        run.tenantId !== invocation.principal.tenantId ||
        run.workspaceId !== invocation.principal.workspaceId ||
        run.input.principal?.subject.id !== invocation.principal.subjectId ||
        run.input.principal?.subject.kind !== invocation.principal.subjectKind ||
        !run.binding.tools.some(
          (entry) =>
            entry.capability === command.capabilityId &&
            entry.capabilityVersion === command.capabilityVersion
        )
      )
        throw new ConnectorToolError(
          'connector_binding_invalid',
          'run no longer matches the sealed binding backing this dispatch'
        );
      if (
        run.input.sessionContext &&
        !(await this.options.store.revalidateSessionRun?.(run.id))?.ok
      )
        throw new ConnectorToolError(
          'session_authorization_revoked',
          'the session no longer authorizes this run'
        );
      const nativeDispatch = native
        ? await this.options.store.readNativeToolDispatch(native)
        : null;
      const call = native
        ? null
        : (await this.options.store.listCalls(run.id, ['dispatched'])).find(
            (entry) =>
              entry.id === command.callId &&
              entry.capabilityId === command.capabilityId &&
              entry.capabilityVersion === command.capabilityVersion &&
              entry.generation === command.leaseGeneration
          );
      if (
        native
          ? !nativeDispatch ||
            nativeDispatch.capabilityId !== command.capabilityId ||
            nativeDispatch.capabilityVersion !== command.capabilityVersion ||
            !isDeepStrictEqual(nativeDispatch.arguments, toolUserArguments(command.input))
          : !call
      )
        throw new ConnectorToolError(
          'connector_call_invalid',
          'dispatched call not found or changed'
        );
      const arguments_ = nativeDispatch
        ? structuredClone(nativeDispatch.arguments)
        : toolUserArguments(call!.input);
      const sideEffect = nativeDispatch?.sideEffect ?? call!.sideEffect;
      const sealed = run.binding.tools.find((entry) => entry.capability === command.capabilityId);
      if (!sealed?.connector)
        throw new ConnectorToolError(
          'connector_unsealed',
          'the connector capability requires its sealed authorization pin'
        );
      if (
        sealed.connector.connectorId !== parsed.connectorId ||
        !sealed.connector.grantedOperations.includes(parsed.operationId)
      )
        throw new ConnectorToolError(
          'connector_unsealed',
          'sealed authorization pin does not cover this operation'
        );
      const current = this.describeCapability(command.capabilityId);
      if (
        !current ||
        current.version !== sealed.capabilityVersion ||
        current.sideEffect !== sideEffect ||
        (nativeDispatch &&
          nativeDispatch.schemaDigest !==
            `sha256:${createHash('sha256')
              .update(JSON.stringify(nativeToolParameters(current.inputSchema, sealed)))
              .digest('hex')}`)
      )
        throw new ConnectorToolError('connector_operation_updated', '操作已更新，请重新发起');
      const principal = run.input.principal;
      if (!principal || principal.subject.kind !== 'user')
        throw new ConnectorToolError(
          'connector_user_required',
          'connector calls require a user-subject run (the authorizing account)'
        );
      // 新模型未绑定引脚（§7.4）：连接在派发时经 resolve 顺序解析；
      // 无连接/需选择/范围不足以 connection_required 落到交互面。
      const installedBinding = sealed.connector.storeBinding;
      const validateInstalledBinding = this.options.validateInstalledBinding;
      if (installedBinding && (!validateInstalledBinding || sealed.connector.connectionId === null))
        throw new ConnectorToolError(
          'connector_unavailable',
          'installed connector authority unavailable'
        );
      if (sealed.connector.connectionId === null || installedBinding) {
        const connectionLane = this.options.connectionInvocation?.() ?? null;
        const principalOf = this.options.connectionPrincipalOf;
        if (!connectionLane || !principalOf)
          throw new ConnectorToolError(
            'connector_unavailable',
            'connection invocation lane unavailable; call refused (fail closed)'
          );
        const sessionContext = run.input.sessionContext ?? null;
        const initiator = await principalOf({
          runId: run.id,
          tenantId: run.tenantId,
          userId: principal.subject.id,
          sessionId: sessionContext?.sessionId ?? null
        });
        if (!initiator)
          throw new ConnectorToolError(
            'connector_user_required',
            'the run principal cannot be restored for connection invocation'
          );
        const effect =
          connectionLane.operationEffectOf(parsed.connectorId, parsed.operationId) ??
          'external-unknown';
        let effectStarted = false;
        try {
          const idempotencyKey = native ? command.idempotencyKey : call!.idempotencyKey;
          const attachments = this.options.attachmentsFor?.(
            run,
            parsed.connectorId,
            parsed.operationId,
            arguments_,
            idempotencyKey,
            runtime?.signal
          );
          const result = await connectionLane.invoke({
            ...(attachments ? { attachments } : {}),
            resolveBinding: async (resolve, subjectOf) => {
              const choice = native
                ? await this.options.store.readNativeConnectionChoice(native)
                : { kind: 'absent' as const };
              if (!choice)
                throw new ConnectionInvokeError(
                  'authorization_refused',
                  '连接请求已失效或尚未完成'
                );
              const account = await connectorAccount(
                this.options.store,
                connectionLane,
                run.id,
                parsed.connectorId
              );
              const { pinned } = account;
              if (
                pinned &&
                choice.kind === 'selected' &&
                !isDeepStrictEqual(pinned, choice.selection)
              )
                throw new ConnectionInvokeError(
                  'authorization_refused',
                  '所选连接与本次运行已固定的连接不一致'
                );
              if (
                installedBinding &&
                [pinned, choice.kind === 'selected' ? choice.selection : null].some(
                  (selection) =>
                    selection &&
                    (selection.kind !== 'local' ||
                      selection.connectionId !== sealed.connector!.connectionId)
                )
              )
                throw new ConnectionInvokeError(
                  'authorization_refused',
                  '运行连接与封存安装连接不一致'
                );
              const selected = installedBinding
                ? await resolve()
                : (pinned ?? (choice.kind === 'selected' ? choice.selection : await resolve()));
              if (selected.kind === 'required') return selected;
              if (selected.kind === 'remote')
                throw new ConnectionInvokeError(
                  'authorization_offline',
                  '远端连接尚未接入运行委托和固定链路，不能执行此运行'
                );
              if (installedBinding && selected.connectionId !== sealed.connector!.connectionId)
                throw new ConnectionInvokeError(
                  'authorization_refused',
                  '连接与封存安装连接不一致'
                );
              const winner = await this.options.store.bindRunConnection({
                runId: run.id,
                callId: command.callId,
                attemptId: command.attemptId,
                generation: command.leaseGeneration,
                bindingDigest: run.binding!.closureDigest,
                connectorId: parsed.connectorId,
                selection: selected,
                account: account.verify(await subjectOf(selected.connectionId)),
                ...(current.businessOperation
                  ? { businessOperation: current.businessOperation }
                  : {}),
                ...(native ? { native } : {})
              });
              if (
                !winner ||
                (installedBinding &&
                  (winner.kind !== 'local' ||
                    winner.connectionId !== sealed.connector!.connectionId)) ||
                (choice.kind === 'selected' && !isDeepStrictEqual(winner, choice.selection))
              )
                throw new ConnectionInvokeError(
                  'authorization_refused',
                  '运行连接绑定不可用，请重新发起'
                );
              return winner;
            },
            ...(installedBinding ? { connectionId: sealed.connector.connectionId! } : {}),
            ...(installedBinding || attachments
              ? {
                  validateResourceAuthority: async (
                    authority: ConnectionInvocationAuthorityContext
                  ) => {
                    await attachments?.revalidate();
                    if (installedBinding)
                      await validateInstalledBinding!({ run, tool: sealed, authority });
                  }
                }
              : {}),
            scope: { tenantId: run.tenantId, userId: principal.subject.id },
            connectorId: parsed.connectorId,
            operationId: parsed.operationId,
            input: arguments_,
            principal: initiator,
            call: {
              runId: run.id,
              callId: command.callId,
              attemptId: command.attemptId,
              generation: command.leaseGeneration,
              operationVersion: sealed.capabilityVersion,
              idempotencyKey,
              ...(native
                ? {
                    nativeTool: native,
                    argumentsDigest: executionValueDigest(arguments_)
                  }
                : {})
            },
            ...(sessionContext?.sessionId ? { sessionRef: sessionContext.sessionId } : {}),
            ...(runtime?.signal ? { signal: runtime.signal } : {}),
            markEffectStarted: () => {
              effectStarted = true;
            }
          });
          return {
            ...base,
            outcome: 'succeeded',
            output: result.output as Record<string, unknown> | undefined,
            effectReport: { sideEffect: effect, completed: true }
          };
        } catch (error) {
          // 结果不明的写边界（effect 已开始但调用失败）如实外报。
          if (effectStarted && effect !== 'none')
            return {
              ...base,
              outcome: 'external-unknown',
              error: connectorFailure(error),
              effectReport: { sideEffect: effect, completed: false }
            };
          runtime?.notDispatched?.();
          if (error instanceof RunConnectionOperationConflict)
            return priorOperationReceipt(command, error.state);
          if (
            runtime?.signal?.aborted ||
            (error instanceof ConnectionInvokeError && error.code === 'connector_canceled')
          )
            return {
              ...base,
              outcome: 'canceled',
              error: connectorFailure(error),
              effectReport: { sideEffect: effect, completed: false }
            };
          return {
            ...base,
            outcome: 'failed',
            error: connectorFailure(error),
            effectReport: { sideEffect: effect, completed: false }
          };
        }
      }
      if (native)
        throw new ConnectorToolError(
          'connector_unavailable',
          'Legacy bound connector requires migration to the governed invocation lane'
        );
      const connections = this.options.connections();
      if (!connections)
        throw new ConnectorToolError(
          'connector_unavailable',
          'Connector authorization service unavailable'
        );
      const adapter = connections.personalConnectorOf(parsed.connectorId);
      if (!adapter)
        throw new ConnectorToolError(
          'connector_unknown',
          'Connector is not composed on this runtime'
        );
      // The connections plugin owns final permission validation, credential use and refresh.
      const pin = sealed.connector;
      if (
        pin.connectionId === null ||
        (pin.ownerId !== undefined
          ? !pin.ownerId || pin.ownerAccountId !== null
          : !pin.ownerAccountId) ||
        pin.accountLabel === null
      )
        throw new ConnectorToolError(
          'connector_unsealed',
          'the connector capability requires a bound connection pin'
        );
      const output = await connections.invoke(
        run.tenantId,
        principal.subject.id,
        {
          connectorId: pin.connectorId,
          connectionId: pin.connectionId,
          operations: pin.grantedOperations,
          expectedOwner: pin.ownerId ? { ownerId: pin.ownerId } : { accountId: pin.ownerAccountId! }
        },
        parsed.operationId,
        arguments_,
        {
          operationVersion: sealed.capabilityVersion,
          ...(runtime?.signal ? { signal: runtime.signal } : {})
        },
        this.options.invokeTimeoutMs
      );
      writeReturned = sideEffect === 'external-unknown';
      const operation = adapter.operations.find((entry) => entry.id === parsed.operationId)!;
      const resultFailure = adapter.resultFailure?.(parsed.operationId, output);
      if (resultFailure)
        return {
          ...base,
          outcome: resultFailure.outcome ?? 'failed',
          output,
          error: { code: resultFailure.code, message: resultFailure.message },
          ...(resultFailure.outcome === 'external-unknown'
            ? {}
            : { effectReport: { sideEffect: operation.effect, completed: false } })
        };
      return {
        ...base,
        outcome: 'succeeded',
        output,
        effectReport: { sideEffect: operation.effect, completed: true }
      };
    } catch (error) {
      const failure = connectorFailure(error);
      if (error instanceof ConnectorEffectUnknownError || writeReturned)
        return { ...base, outcome: 'external-unknown', error: failure };
      runtime?.notDispatched?.();
      // A cancel that reached the adapter settles canceled, effect honestly
      // unknown when the operation could have performed one.
      const operation = parseConnectorCapability(command.capabilityId);
      const adapter = operation
        ? (this.options.connections()?.personalConnectorOf(operation.connectorId) ?? null)
        : null;
      const effect =
        adapter && operation
          ? (adapter.operations.find((entry) => entry.id === operation.operationId)?.effect ??
            'external-unknown')
          : 'none';
      if (runtime?.signal?.aborted)
        return {
          ...base,
          outcome: 'canceled',
          error: { code: 'connector_canceled', message: failure.message },
          effectReport: { sideEffect: effect, completed: false }
        };
      return {
        ...base,
        outcome: 'failed',
        error: failure,
        effectReport: { sideEffect: effect, completed: false }
      };
    }
  }
}

function describePersonalCapability(
  adapter: ConnectorDefinition,
  operation: ConnectorOperation
): ToolCapability {
  return {
    id: `connector.${adapter.id}.${operation.id}`,
    version: operation.version ?? CONNECTOR_OPERATION_DEFAULT_VERSION,
    sideEffect: operation.effect,
    ...(operation.businessOperation ? { businessOperation: operation.businessOperation } : {}),
    ...(operation.description ? { description: operation.description } : {}),
    ...(operation.activity ? { activity: operation.activity } : {}),
    ...(operation.inputSchema ? { inputSchema: operation.inputSchema } : {}),
    async run() {
      throw new Error('Connector operations require sealed dispatch');
    }
  };
}

/**
 * The session admission resolver behind ExecutionBindingAuthority's
 * `sessionConnectors` dep (both entrypoints compose the same function).
 * Re-validates every selection LIVE against the credential seam and returns
 * sealed BoundTool pins — one per selected operation. Any refusal (unknown
 * connector, missing/revoked/expired authorization, cross-account personal
 * use, operation outside the consent set, non-user principal) throws, and the
 * authority answers `connector_unauthorized` at admission.
 */
export async function resolveSessionConnectors(
  connections: () => ConnectionOperations | null,
  principal: ExecutionPrincipal,
  selections: readonly SessionConnectorSelection[]
): Promise<readonly BoundTool[]> {
  if (principal.subject.kind !== 'user')
    throw new ConnectionError(
      'connector_unauthorized',
      'connector connections are usable only by user principals'
    );
  if (selections.some((selection) => selection.storeInstallationId !== undefined))
    throw new ConnectionError(
      'connector_unauthorized',
      'store installation selection requires its installed binding resolver'
    );
  const service = connections();
  if (!service)
    throw new ConnectionError(
      'connector_unauthorized',
      'connector authorization service unavailable'
    );
  const tools: BoundTool[] = [];
  const selectedAccounts = new Map<string, string>();
  for (const selection of selections) {
    const facts = await service.authorizeUse(principal.tenantId, principal.subject.id, selection);
    const adapter = service.personalConnectorOf(facts.connectorId);
    if (!adapter)
      throw new ConnectionError(
        'connector_unknown',
        `connector ${facts.connectorId} is not composed on this runtime`
      );
    const selected = selectedAccounts.get(adapter.provider);
    if (selected && selected !== facts.connectionId)
      throw new ConnectionError('connector_unauthorized', '同一提供方只能选择一个账号。');
    selectedAccounts.set(adapter.provider, facts.connectionId);
    for (const operation of selection.operations) {
      const entry = adapter.operations.find((candidate) => candidate.id === operation);
      if (!entry)
        throw new ConnectionError(
          'connector_unknown',
          `connector ${facts.connectorId} does not expose operation ${operation}`
        );
      const pin: BoundConnectorTool = {
        connectorId: facts.connectorId,
        connectionId: facts.connectionId,
        ownerAccountId: facts.ownerAccountId ?? null,
        ...(facts.ownerId ? { ownerId: facts.ownerId } : {}),
        visibility: facts.visibility,
        accountLabel: facts.accountLabel,
        grantedOperations: [...facts.grantedOperations]
      };
      tools.push({
        capability: `connector.${facts.connectorId}.${operation}`,
        capabilityVersion: entry.version ?? CONNECTOR_OPERATION_DEFAULT_VERSION,
        ...(entry.activity ? { activity: entry.activity } : {}),
        plugin: null,
        operations: [operation],
        connector: pin
      });
    }
  }
  return tools;
}

/**
 * 新模型连接器工具面（2026-10-30 设计 §7.1.6/§7.4.1）：把注册表里
 * 满足宿主要求的连接器操作封存为“未绑定”引脚——目录里可见，连接在
 * 派发时经 resolve 顺序解析；无连接时以 `connection_required` 落到
 * 交互面。提供方未注册的连接器不进目录（provider_missing）。
 */
export function connectionToolPins(
  registry: Pick<ConnectorRegistry, 'connectorsAll' | 'providerOf'> | null,
  host: HostFacts | null
): readonly BoundTool[] {
  if (!registry || !host) return [];
  return connectorToolCapabilities(registry, host).map((tool) => ({
    capability: tool.id,
    capabilityVersion: tool.version,
    ...(tool.activity ? { activity: tool.activity } : {}),
    plugin: null,
    operations: [tool.operationId],
    connector: {
      connectorId: tool.connectorId,
      connectionId: null,
      ownerAccountId: null,
      visibility: 'personal',
      accountLabel: null,
      grantedOperations: [tool.operationId],
      unbound: true
    }
  }));
}
