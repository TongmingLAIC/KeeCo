import { goalOperationGuards } from './goal-operation-guard.js';
import { applicationLaneGuards } from './application-lane-guards.js';
import { withAgentBindingUse, type AgentBindingUseGuard } from './agent-binding-use.js';
import { createHash } from 'node:crypto';
import { executionValueDigest, type RunRecord, type RunStore } from '@keeco/agent-runtime';
import type {
  AuthorizationRequest,
  NativeToolDispatchReference,
  PlanReadDispatchReference,
  Principal
} from '@keeco/contracts';
import { sqliteEngine, type StorageEngine } from '@keeco/storage/driver';
import type { SqliteDatabase } from '@keeco/storage';
import type { CapabilityPermissions } from './capability-permissions-core.js';
import { applicationDomain, isApplicationPermission } from './application-permission-port.js';
import { observePlanRead } from './session-plan-read.js';
import {
  driverCommitFences,
  type CommitGuard,
  type GuardCommitFence
} from './application-commit-fence.js';

type InvocationRuns = Pick<
  RunStore,
  'getRun' | 'isDispatchCurrent' | 'listCalls' | 'readNativeToolDispatch' | 'revalidateSessionRun'
> & {
  nativeUseGuards(
    reference: NativeToolDispatchReference,
    subjectPolicy?: (run: RunRecord) => Promise<readonly CommitGuard[] | null>
  ): Promise<CommitGuard[]>;
};

/** Existing Run/delegation and CapabilityPermissions authorities, composed at native dispatch. */
export class ApplicationInvocation {
  constructor(
    private readonly engine: StorageEngine,
    private readonly fence: GuardCommitFence | undefined,
    private readonly runs: InvocationRuns,
    private readonly permissions: CapabilityPermissions,
    private readonly principalOf: (runId: string) => Promise<Principal | null>,
    private readonly withBindingCommitGuard?: AgentBindingUseGuard,
    private readonly withGoalOperation?: <T>(run: RunRecord, action: () => Promise<T>) => Promise<T>
  ) {}
  /** What the ledger shows this request's call to be: a native dispatch, or a read of a session plan. */
  private async observe(request: AuthorizationRequest, run: RunRecord) {
    const { nativeTool, capabilityId, callId, attemptId, generation } = request.context ?? {};
    if (nativeTool)
      return nativeTool.runId === run.id &&
        nativeTool.callId === callId &&
        nativeTool.attemptId === attemptId
        ? this.runs.readNativeToolDispatch(nativeTool)
        : null;
    if (!capabilityId || !callId || !attemptId || generation === undefined || !run.binding)
      return null;
    return observePlanRead(this.runs, run, capabilityId, {
      kind: 'plan-read',
      runId: run.id,
      callId,
      attemptId,
      generation,
      bindingDigest: run.binding.closureDigest
    });
  }
  async evaluate(request: AuthorizationRequest, run: RunRecord): Promise<boolean> {
    const context = request.context;
    if (
      request.action !== 'application.invoke' ||
      request.resource.type !== applicationDomain(context?.capabilityId ?? '') ||
      !context?.capabilityId ||
      !isApplicationPermission(context.capabilityId) ||
      !context.callId ||
      context.generation !== run.leaseGeneration ||
      request.resource.id !== run.input.principal?.localOwnerAuthentication?.ownerId
    )
      return false;
    if (context.application) return false;
    const dispatchCapability = context.capabilityId;
    const operation = run.binding?.goalOperation;
    if (
      operation &&
      (dispatchCapability !== operation.capability ||
        context.argumentsDigest !== operation.argumentsDigest)
    )
      return false;
    const observed = await this.observe(request, run);
    const definition = this.permissions.definition(dispatchCapability, run);
    const pin = run.binding?.tools.find((tool) => tool.capability === dispatchCapability);
    if (
      executionValueDigest(context.pluginComponent ?? null) !==
      executionValueDigest(pin?.component ?? null)
    )
      return false;
    if (pin?.application) return false;
    if (
      !observed ||
      !definition ||
      !('schema' in definition) ||
      !definition.registered ||
      !pin ||
      context.operationVersion !== pin.capabilityVersion ||
      context.operation !== context.capabilityId ||
      observed.capabilityId !== dispatchCapability ||
      observed.capabilityVersion !== pin.capabilityVersion ||
      !('sideEffect' in definition) ||
      observed.sideEffect !== definition.sideEffect ||
      ('schemaDigest' in observed &&
        observed.schemaDigest !==
          `sha256:${createHash('sha256').update(JSON.stringify(definition.schema)).digest('hex')}`) ||
      context.argumentsDigest !== executionValueDigest(observed.arguments)
    )
      return false;
    await this.permissions.assertCall(
      run,
      dispatchCapability,
      observed.arguments,
      context.callId.slice(5)
    );
    return true;
  }
  async invocation(
    run: RunRecord,
    capability: string,
    args: Record<string, unknown>,
    reference: NativeToolDispatchReference | PlanReadDispatchReference | undefined
  ) {
    if (!reference || !isApplicationPermission(capability))
      throw new Error('application_native_dispatch_required');
    const dispatchCapability = capability;
    const principal = await this.principalOf(run.id);
    const pin = run.binding?.tools.find((tool) => tool.capability === dispatchCapability);
    if (principal?.kind !== 'agent-run' || principal.initiator.kind !== 'local-owner' || !pin)
      throw new Error('application_run_authority_required');
    const context = {
      capabilityId: capability,
      operation: capability,
      operationVersion: pin.capabilityVersion,
      callId: reference.callId,
      attemptId: reference.attemptId,
      generation: reference.generation,
      ...(reference.kind === 'native-tool' ? { nativeTool: reference } : {}),
      ...(pin.component ? { pluginComponent: structuredClone(pin.component) } : {}),
      argumentsDigest: executionValueDigest(args)
    };
    const request: AuthorizationRequest = {
      principal,
      action: 'application.invoke',
      resource: {
        type: applicationDomain(capability)!,
        id: principal.initiator.ownerId,
        scope: principal.scope
      },
      context
    };
    if (!(await this.evaluate(request, run))) throw new Error('application_dispatch_invalid');
    const ownerId = principal.initiator.ownerId;
    return {
      ownerId,
      invocation: {
        kind: 'agent' as const,
        principal,
        context,
        withCommitGuard: async <T>(action: () => Promise<T>) => {
          if (reference.kind === 'plan-read') {
            // Nothing is committed, so the read is checked on both sides instead of fenced.
            const check = async () => {
              const live = await this.runs.getRun(run.id);
              if (!live || !(await this.evaluate(request, live)))
                throw new Error('application_dispatch_invalid');
              return live;
            };
            const result = await withAgentBindingUse(
              (await check()).binding,
              this.withBindingCommitGuard,
              action,
              'none',
              capability
            );
            await check();
            return result;
          }
          const fence = this.fence;
          if (!fence) throw new Error('application_commit_fence_unavailable');
          const guards: CommitGuard[] = await this.runs.nativeUseGuards(reference, (live) =>
            applicationLaneGuards(this.engine, live, capability)
          );
          guards.push(
            ...goalOperationGuards(
              run,
              dispatchCapability,
              context.argumentsDigest,
              reference.callId.slice(5)
            )
          );
          return fence(guards, async () => {
            const live = await this.runs.getRun(run.id);
            if (!live || !(await this.evaluate(request, live)))
              throw new Error('application_dispatch_invalid');
            const definition = this.permissions.definition(dispatchCapability, live);
            const execute = () =>
              withAgentBindingUse(
                live.binding,
                this.withBindingCommitGuard,
                action,
                definition && 'sideEffect' in definition
                  ? definition.sideEffect
                  : 'external-unknown',
                dispatchCapability
              );
            if (!live.binding?.goalOperation) return execute();
            if (!this.withGoalOperation) throw new Error('goal_operation_not_authorized');
            return this.withGoalOperation(live, execute);
          });
        }
      }
    };
  }
}

/** The desktop host's invocation authority, fenced by its SQLite driver. */
export class SqliteApplicationInvocation extends ApplicationInvocation {
  constructor(
    db: SqliteDatabase,
    runs: InvocationRuns,
    permissions: CapabilityPermissions,
    principalOf: (runId: string) => Promise<Principal | null>,
    withBindingCommitGuard?: AgentBindingUseGuard,
    withGoalOperation?: <T>(run: RunRecord, action: () => Promise<T>) => Promise<T>
  ) {
    super(
      sqliteEngine(db),
      driverCommitFences(db).guards,
      runs,
      permissions,
      principalOf,
      withBindingCommitGuard,
      withGoalOperation
    );
  }
}
