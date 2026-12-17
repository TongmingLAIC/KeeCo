import { extendEvidencePageSchema } from '@keeco/plugins/sessions';
import { nativeToolParameters } from './tool-parameters.js';
import { parseInvocation } from '@keeco/office/portable';
import { isOfficeMetadataDiscovery } from '../session-internal-tools.js';
import { operationRisk } from '@keeco/plugins/permission-control';
import {
  APPROVAL_POLICY_UNAVAILABLE,
  effectiveApprovalMode,
  executionValueDigest,
  withoutPermissionPolicy,
  type CallDecisionPolicy
} from '@keeco/agent-runtime/portable';
import type { RunStore, ToolApprovalPolicy } from '@keeco/agent-runtime';
import type {
  PreToolDecision,
  ToolDecisionFacts,
  ToolDecisionPolicy,
  ToolDecisionRule
} from '@keeco/harness/runtime/tools';
import type { CapabilityPermissions, capabilityDefinition } from '../capability-permissions.js';
import { permissionSource, permissionDigest } from '@keeco/plugin-permissions';

export type RunToolApprovalPolicy = (input: {
  review?: (input: {
    facts: Record<string, unknown>;
    authorityDigest: string;
    approvalRevision: number;
  }) => Promise<{ choice: 'allow' | 'ask' | 'deny'; reason: string }>;
  mandatoryReason?: string | undefined;
  preparation?: import('@keeco/contracts').NativeToolPreparationReference;
  runId: string;
  tenantId: string;
  callId?: string;
  capabilityId?: string;
  toolName?: string;
  toolArguments?: Record<string, unknown>;
  toolOperation?: string;
  toolSchema?: unknown;
  arguments: Record<string, unknown>;
  sideEffect: 'none' | 'idempotent' | 'external-unknown';
  signal: AbortSignal;
}) => Promise<PreToolDecision>;

/**
 * The run loop's approval source. It is the same run policy the harness dispatcher
 * consults, so a call is answered the same way whichever loop executes it.
 */
export function callDecisionFrom(policy: RunToolApprovalPolicy): CallDecisionPolicy {
  return {
    async decide(input) {
      const decision = await policy({
        runId: input.runId,
        tenantId: input.tenantId,
        capabilityId: input.capabilityId,
        arguments: input.arguments,
        sideEffect: input.sideEffect,
        signal: input.signal ?? new AbortController().signal
      });
      if (decision.kind === 'allow') return { kind: 'allow' };
      if (decision.kind === 'ask')
        return {
          kind: 'ask',
          reason: decision.approvalReason ?? 'operation-confirmation',
          ...(decision.requiresAuthorization ? { requiresAuthorization: true } : {})
        };
      if (decision.kind === 'cancel')
        return { kind: 'deny', code: 'CANCELLED', reason: 'cancelled' };
      return {
        kind: 'deny',
        reason: decision.reason,
        code: decision.info?.code ?? decision.reason
      };
    }
  };
}

/** Read the persisted Run policy, never an unacknowledged UI choice or model arguments.
 * Every process (including recovery) resolves policy through this same port.
 * The host gathers facts; the composed permission policy alone turns them into a verdict. */
export function createRunToolApprovalPolicyCore(
  store: Pick<RunStore, 'getRun' | 'revalidateSessionRun'>,
  waivers: ToolApprovalPolicy,
  permissions?: Pick<CapabilityPermissions, 'offer' | 'allows'> &
    Partial<
      Pick<
        CapabilityPermissions,
        | 'declareApplicationCall'
        | 'definition'
        | 'refreshAvailability'
        | 'recordToolDecision'
        | 'recordDelegation'
        | 'denialReason'
        | 'taskCoversOperation'
      >
    >,
  definitionFor?: typeof capabilityDefinition,
  policy?: ToolDecisionPolicy
): RunToolApprovalPolicy {
  const evaluate: RunToolApprovalPolicy = async (input) => {
    input.signal.throwIfAborted();
    const run = await store.getRun(input.runId);
    if (!run || run.tenantId !== input.tenantId || run.status !== 'running' || run.barrier.active)
      return { kind: 'deny', reason: 'approval_run_unavailable' };
    const toolName = input.toolName ?? input.capabilityId ?? '';
    const recordDecision = async (
      decision: PreToolDecision,
      rule: ToolDecisionRule,
      authority: unknown
    ) => {
      if (input.callId && toolName && decision.kind !== 'cancel') {
        await permissions?.recordToolDecision?.(
          run,
          input.callId,
          toolName,
          rule,
          decision.kind,
          permissionDigest([authority, input.toolArguments ?? input.arguments])
        );
      }
      return decision;
    };
    const denyAuthority = (decision: Extract<PreToolDecision, { kind: 'deny' }>) =>
      recordDecision(decision, 'authority', decision.info ?? decision.reason);
    if (run.input.sessionContext && !(await store.revalidateSessionRun?.(run.id))?.ok)
      return denyAuthority({
        kind: 'deny',
        reason: 'session_authorization_revoked',
        info: {
          name: 'CapabilityPolicyError',
          code: 'SESSION_AUTHORIZATION_REVOKED',
          denialBoundary: permissionDigest([
            'session',
            run.input.sessionContext.sessionId,
            run.input.sessionContext.policyRevision
          ])
        }
      });
    const operation = run.binding?.goalOperation;
    const chosenOperation =
      operation && (input.toolName ?? input.capabilityId) === operation.capability;
    if (
      chosenOperation &&
      executionValueDigest(input.toolArguments ?? input.arguments) !== operation.argumentsDigest
    )
      return { kind: 'deny', reason: '改期参数与用户选择不符。请核对原指令中的完整参数。' };
    await permissions?.refreshAvailability?.([input.toolName ?? input.capabilityId ?? '']);
    input.signal.throwIfAborted();
    const mode = effectiveApprovalMode(run) ?? 'on_demand';
    const definition = permissions?.definition
      ? permissions.definition(input.toolName ?? input.capabilityId ?? '', run)
      : input.capabilityId
        ? definitionFor?.(input.capabilityId)
        : undefined;
    const sideEffect =
      definition && 'sideEffect' in definition ? definition.sideEffect : input.sideEffect;
    const risk = operationRisk({
      id: input.toolName ?? input.capabilityId ?? '',
      ...(definition && 'operation' in definition && definition.operation
        ? { operation: definition.operation }
        : {}),
      sideEffect
    });
    if (permissions?.definition && input.toolName && input.capabilityId && !definition)
      return { kind: 'deny', reason: 'capability_unavailable' };
    // Session Bundle tools expose only the operations sealed for this Run. Compare
    // the registered definition through the same projection used to register that tool.
    const bundleTool = run.binding?.tools.find(
      (tool) =>
        tool.plugin &&
        tool.sessionPlugin &&
        !('cordis' in tool.sessionPlugin) &&
        tool.capability === `plugin.native-${tool.plugin.installationId}` &&
        tool.capability === input.toolName &&
        tool.capability === input.capabilityId
    );
    if (
      definition &&
      input.toolSchema !== undefined &&
      (('schema' in definition &&
        permissionDigest(
          bundleTool
            ? nativeToolParameters(definition.schema, bundleTool)
            : run.binding?.sessionContinuityVersion === 1 &&
                run.input.sessionContext &&
                input.capabilityId === toolName
              ? extendEvidencePageSchema(toolName, definition.schema)
              : definition.schema
        ) !== permissionDigest(input.toolSchema)) ||
        ('operation' in definition ? definition.operation : undefined) !== input.toolOperation ||
        ('sideEffect' in definition && definition.sideEffect !== input.sideEffect))
    )
      return { kind: 'deny', reason: 'capability_registration_changed' };
    if (definition && 'capability' in definition && definition.capability !== input.capabilityId)
      return { kind: 'deny', reason: 'capability_registration_changed' };
    if (definition && 'registered' in definition && !definition.registered)
      return {
        kind: 'deny',
        reason: `capability_unavailable${'unavailableReason' in definition && definition.unavailableReason ? `: ${definition.unavailableReason}` : ''}`
      };
    // The JSON schema covers structure; run the same domain parser BEFORE
    // creating a declaration or asking a person about an impossible request.
    if (toolName.startsWith('office.') || toolName === 'office.use') {
      const args = input.toolArguments ?? input.arguments;
      const operation = toolName === 'office.use' ? args.operation : toolName.slice(7);
      try {
        if (typeof operation !== 'string') throw new Error('office: operation is required');
        parseInvocation(operation, JSON.stringify(args.arguments));
      } catch (error) {
        return {
          kind: 'deny',
          reason: error instanceof Error ? error.message : 'office: invalid arguments',
          info: { name: 'ToolArgsError', code: 'INVALID_ARGS' }
        };
      }
    }
    let waiver: Awaited<ReturnType<ToolApprovalPolicy['waiver']>> = null;
    try {
      if (input.capabilityId)
        waiver = await waivers.waiver({
          runId: run.id,
          tenantId: run.tenantId,
          mode,
          capabilityId: input.capabilityId,
          arguments: input.arguments
        });
    } catch {
      input.signal.throwIfAborted();
      return denyAuthority({
        kind: 'deny',
        reason: 'tool_authorization_unavailable',
        info: { name: 'CapabilityPolicyError', code: 'AUTHORIZATION_UNAVAILABLE' }
      });
    }
    if (waiver === 'authorization-denied')
      return denyAuthority({
        kind: 'deny',
        reason: 'capability_permission_denied',
        info: { name: 'CapabilityPolicyError', code: 'CAPABILITY_POLICY_DENIED' }
      });
    let mandatory = !!chosenOperation || waiver === 'confirmation-required';
    let authorization: ToolDecisionFacts['authorization'] = { kind: 'granted' };
    let taskCovered = false;
    let reviewOffer: Awaited<ReturnType<CapabilityPermissions['offer']>> = null;
    if (permissions && definition && run.input.principal) {
      const offer = await permissions.offer(
        run,
        definition.id,
        input.toolArguments ?? input.arguments
      );
      if (!offer) {
        // The offer may refresh host readiness again after the first check.
        // An environment disappearing is not an account/enterprise refusal.
        const current = permissions.definition?.(definition.id, run);
        if (current && !current.registered)
          return {
            kind: 'deny',
            reason: `capability_unavailable${'unavailableReason' in current && current.unavailableReason ? `: ${current.unavailableReason}` : ''}`
          };
        const denial = await permissions.denialReason?.(
          run,
          definition.id,
          input.toolArguments ?? input.arguments
        );
        return denyAuthority({
          kind: 'deny',
          reason: denial?.message ?? '当前授权或资源策略不允许此操作。',
          info: {
            name: 'CapabilityPolicyError',
            code: denial?.code ?? 'CAPABILITY_POLICY_DENIED',
            ...(denial && 'boundary' in denial && typeof denial.boundary === 'string'
              ? { denialBoundary: denial.boundary }
              : {})
          }
        });
      }
      try {
        await permissions.declareApplicationCall?.(
          input.preparation,
          run,
          definition.id,
          input.toolArguments ?? input.arguments,
          offer
        );
      } catch {
        input.signal.throwIfAborted();
        return {
          kind: 'deny',
          reason: 'application_call_declaration_required',
          info: {
            name: 'CapabilityPolicyError',
            code: 'APPLICATION_CALL_DECLARATION_REQUIRED',
            denialBoundary: permissionDigest([offer.executorKey, offer.capability, offer.scope])
          }
        };
      }
      mandatory ||= offer.requiresConfirmation === true;
      reviewOffer = offer;
      if (
        !(await permissions.allows(
          permissionSource(run.input.principal),
          offer,
          run,
          input.toolArguments ?? input.arguments,
          undefined,
          input.callId
        ))
      ) {
        authorization =
          offer.scope.kind === 'resources' && offer.scope.recipient
            ? { kind: 'missing', reason: '请确认将本次任务内容交给所选智能体或技能。' }
            : { kind: 'denied', reason: '当前任务缺少使用此资源的权限。' };
      }

      taskCovered =
        authorization.kind === 'granted' &&
        !mandatory &&
        (await permissions.taskCoversOperation?.(
          run,
          offer,
          input.toolArguments ?? input.arguments
        )) === true;
      if (authorization.kind === 'granted' && input.callId && !offer.providerEnabled)
        await permissions.recordDelegation?.(
          run,
          offer,
          input.callId,
          input.toolArguments ?? input.arguments
        );
    }
    input.signal.throwIfAborted();
    if (waiver === 'authorization-required' && !reviewOffer)
      authorization = { kind: 'missing', reason: '此操作需要获得当前资源的授权。' };
    // Without a composed permission policy nobody can confirm anything, so nothing may ask.
    // The host's own limits above still apply; only a read that needs no confirmation proceeds.
    if (!policy) {
      const refused = (reason: string, code: string): PreToolDecision => ({
        kind: 'deny',
        reason,
        info: { name: 'CapabilityPolicyError', code }
      });
      if (authorization.kind === 'denied')
        return refused(authorization.reason, 'CAPABILITY_POLICY_DENIED');
      if (authorization.kind === 'missing')
        return refused(
          `${authorization.reason}未启用权限许可插件，无法请求授权。`,
          APPROVAL_POLICY_UNAVAILABLE
        );
      if (mandatory || input.mandatoryReason)
        return refused(
          '此操作必须由你逐次确认，但未启用权限许可插件。',
          APPROVAL_POLICY_UNAVAILABLE
        );
      const verdict = withoutPermissionPolicy(sideEffect);
      return verdict.kind === 'allow'
        ? verdict
        : refused(verdict.reason, verdict.code ?? APPROVAL_POLICY_UNAVAILABLE);
    }
    const approvalRevision = run.approvalPolicy?.revision ?? 0;
    let reviewInvalidated = false;
    const verdict = await policy.decide({
      mode,
      revision: approvalRevision,
      tool:
        input.toolName === undefined || input.toolName === input.capabilityId
          ? input.capabilityId
          : undefined,
      sideEffect,
      risk,
      authorization,
      ...(reviewOffer && authorization.kind === 'missing'
        ? {
            delegationKey: permissionDigest([
              reviewOffer.executorKey,
              reviewOffer.scope.kind === 'resources' && reviewOffer.scope.taskRead
                ? reviewOffer.scope.taskRead.authorityDigest
                : [reviewOffer.capability, reviewOffer.scope]
            ])
          }
        : {}),
      mandatoryReason:
        input.mandatoryReason ?? (mandatory ? '此操作必须由你逐次确认。' : undefined),
      sessionOwned:
        waiver === 'session-owned' ||
        isOfficeMetadataDiscovery(input.capabilityId ?? '', input.toolArguments ?? input.arguments),
      taskCoversOperation: taskCovered,
      review: async () => {
        if (!input.review) return undefined;
        const authorityDigest = permissionDigest(
          reviewOffer ?? {
            capability: input.capabilityId,
            schema: input.toolSchema
          }
        );
        const review = await input.review({
          approvalRevision,
          authorityDigest,
          facts: {
            task: run.input.prompt,
            tool: toolName,
            arguments: input.toolArguments ?? input.arguments,
            declaration: definition ?? null,
            authorization: {
              status: authorization.kind,
              executor: reviewOffer?.executorKey ?? null,
              scope: reviewOffer?.scope ?? null,
              scopeLabel: reviewOffer?.scopeLabel ?? null
            },
            // These are declarations, not observations of the command's actual effects.
            unavailableEvidence: ['No dry-run or filesystem diff was collected by this gate.']
          }
        });
        input.signal.throwIfAborted();
        const current = await store.getRun(run.id);
        const args = input.toolArguments ?? input.arguments;
        if (
          !current ||
          current.status !== 'running' ||
          current.barrier.active ||
          effectiveApprovalMode(current) !== mode ||
          (current.approvalPolicy?.revision ?? 0) !== approvalRevision ||
          (current.input.sessionContext && !(await store.revalidateSessionRun?.(current.id))?.ok) ||
          (reviewOffer &&
            permissions &&
            (permissionDigest(await permissions.offer(current, definition!.id, args)) !==
              authorityDigest ||
              !current.input.principal ||
              !(await permissions.allows(
                permissionSource(current.input.principal),
                reviewOffer,
                current,
                args,
                undefined,
                input.callId
              ))))
        ) {
          reviewInvalidated = true;
          return undefined;
        }
        return review;
      }
    });
    if (!reviewInvalidated)
      return recordDecision(
        verdict.decision,
        verdict.rule,
        reviewOffer ?? [toolName, input.toolSchema]
      );
    // Re-evaluate live facts once. Replaying the old model review here could
    // trust a withdrawn grant or create an endless review loop.
    const { review: _obsolete, ...currentInput } = input;
    return evaluate(currentInput);
  };
  return evaluate;
}
