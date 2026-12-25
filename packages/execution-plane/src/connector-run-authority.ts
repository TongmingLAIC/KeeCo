import { pluginPermissionConnectorId } from '@keeco/contracts';
import { nativeToolParameters } from './harness/tool-parameters.js';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Plugin } from '@keeco/cordis';
import type { ConnectionInvocationService } from '@keeco/connections';
import {
  executionValueDigest,
  runDeadlineAt,
  type ExecutionPrincipal,
  type RunStore
} from '@keeco/agent-runtime';
import type { Decision, OperationManifest, Principal, ResourceAuthority } from '@keeco/contracts';
import { DELEGATION_RESOURCE_TYPE, type ResourceEvaluator } from '@keeco/identity';
import { newEntityId } from '@keeco/ids';
import { parseConnectorCapability } from './connector-target.js';
import { runIdentitySource, type RunIdentityReaderOptions } from './run-principal.js';

export { createRunPrincipalReader } from './run-principal.js';

/** Restores the accepted execution binding; no independent delegation or permission database. */
export function createConnectorRunAuthority(
  options: RunIdentityReaderOptions & {
    application?: (
      request: import('@keeco/contracts').AuthorizationRequest,
      run: import('@keeco/agent-runtime').RunRecord
    ) => Promise<boolean>;
    operationOf: (connectorId: string, operationId: string) => OperationManifest | null;
  }
): { principalOf: (runId: string) => Promise<Principal | null>; evaluator: ResourceEvaluator } {
  const now = options.now ?? (() => new Date());
  const { restore, principalOf } = runIdentitySource(options);
  const evaluator: ResourceEvaluator = {
    authority: options.hostAuthority,
    async evaluate(request): Promise<Decision> {
      const decisionId = newEntityId();
      const deny = (): Decision => ({
        effect: 'deny',
        decisionId,
        reason: 'run_delegation_invalid'
      });
      try {
        if (
          request.principal.kind !== 'agent-run' ||
          !['connector.invoke', 'application.invoke'].includes(request.action)
        )
          return deny();
        const restored = await restore(request.principal.runId);
        if (!restored) return deny();
        const { run, sealed } = restored;
        if (
          !isDeepStrictEqual(request.principal, { kind: 'agent-run', ...sealed }) ||
          !isDeepStrictEqual(request.resource.scope, sealed.scope) ||
          !request.resource.id
        )
          return deny();
        if (request.action === 'application.invoke') {
          if (!options.application || !(await options.application(request, run))) return deny();
          const latest = await restore(run.id);
          if (
            !latest ||
            latest.run.leaseGeneration !== run.leaseGeneration ||
            !isDeepStrictEqual(latest.sealed, sealed)
          )
            return deny();
          return {
            effect: 'allow',
            decisionId,
            policyVersion: 'application-run-binding/v1',
            expiresAt: null,
            obligations: [{ kind: 'audit' }]
          };
        }
        const context = request.context;
        if (
          !context?.capabilityId ||
          !context.callId ||
          !context.attemptId ||
          context.generation !== run.leaseGeneration
        )
          return deny();
        const parsed = parseConnectorCapability(context.capabilityId);
        if (context.bundlePermission) {
          const proof = context.bundlePermission,
            binding = context.pluginComponent;
          if (
            !binding ||
            context.operation !== 'use' ||
            binding.componentId !== 'host' ||
            !parsed ||
            parsed.operationId !== 'use' ||
            parsed.connectorId !==
              pluginPermissionConnectorId(
                binding.installationId,
                binding.packageDigest,
                proof.operation,
                proof.index
              ) ||
            request.resource.type !== parsed.connectorId
          )
            return deny();
          const operation = options.operationOf(parsed.connectorId, 'use');
          if (
            !operation ||
            operation.version !== context.operationVersion ||
            operation.resourceType !== request.resource.type
          )
            return deny();
          const bound = run.binding!.tools.find(
            (t) =>
              t.capability === 'plugin.native-' + binding.installationId &&
              t.plugin?.installationId === binding.installationId &&
              t.operations.includes(proof.operation) &&
              t.plugin.packageKey === binding.packageKey &&
              t.plugin.packageDigest === binding.packageDigest &&
              t.plugin.installationControlVersion === binding.controlVersion
          );
          if (!bound) return deny();
          const selected = await options.store.getRunConnection(run.id, parsed.connectorId);
          if (selected?.kind !== 'local' || selected.connectionId !== request.resource.id)
            return deny();
          const calls = await options.store.listCalls(run.id, ['dispatched']);
          const call = calls.find(
            (c) =>
              c.id === context.callId &&
              c.kind === 'tool' &&
              c.capabilityId === bound.capability &&
              c.capabilityVersion === bound.capabilityVersion &&
              c.input.operation === proof.operation &&
              executionValueDigest(c.input.arguments) === proof.argumentsDigest
          );
          const attempt = await options.store.getAttempt(context.attemptId);
          if (
            !call ||
            !attempt ||
            attempt.callId !== call.id ||
            attempt.runId !== run.id ||
            attempt.status !== 'in-flight' ||
            attempt.generation !== run.leaseGeneration ||
            !(await options.store.isDispatchCurrent({
              runId: run.id,
              callId: call.id,
              attemptId: attempt.id,
              generation: run.leaseGeneration,
              bindingDigest: run.binding!.closureDigest
            }))
          )
            return deny();
          const latest = await restore(run.id);
          if (
            !latest ||
            latest.run.leaseGeneration !== run.leaseGeneration ||
            !isDeepStrictEqual(latest.sealed, sealed) ||
            !(await options.store.isDispatchCurrent({
              runId: run.id,
              callId: call.id,
              attemptId: attempt.id,
              generation: run.leaseGeneration,
              bindingDigest: run.binding!.closureDigest
            }))
          )
            return deny();
          const expiry = Math.min(
            call.deadlineAt?.getTime() ?? Infinity,
            attempt.leaseExpiresAt.getTime(),
            runDeadlineAt(run) ?? Infinity
          );
          if (expiry <= now().getTime()) return deny();
          return {
            effect: 'allow',
            decisionId,
            policyVersion: 'bundle-permission/v1',
            expiresAt: new Date(expiry).toISOString(),
            obligations: [{ kind: 'audit' }]
          };
        }
        const tool = run.binding!.tools.find((entry) => entry.capability === context.capabilityId);
        if (
          !parsed ||
          !tool?.connector ||
          tool.connector.connectorId !== parsed.connectorId ||
          context.operation !== parsed.operationId ||
          !tool.operations.includes(parsed.operationId) ||
          !tool.connector.grantedOperations.includes(parsed.operationId) ||
          tool.capabilityVersion !== context.operationVersion ||
          (tool.connector.connectionId !== null &&
            tool.connector.connectionId !== request.resource.id)
        )
          return deny();
        if (tool.connector.connectionId === null) {
          const selected = await options.store.getRunConnection(run.id, parsed.connectorId);
          if (
            !selected ||
            selected.kind !== 'local' ||
            selected.connectionId !== request.resource.id
          )
            return deny();
        }
        const operation = options.operationOf(parsed.connectorId, parsed.operationId);
        if (
          !operation ||
          operation.resourceType !== request.resource.type ||
          operation.version !== tool.capabilityVersion
        )
          return deny();
        let dispatchExpires: number;
        const readNative = async () => {
          const reference = context.nativeTool;
          if (
            !reference ||
            reference.runId !== run.id ||
            reference.callId !== context.callId ||
            reference.attemptId !== context.attemptId ||
            reference.generation !== run.leaseGeneration ||
            reference.bindingDigest !== run.binding!.closureDigest ||
            !context.argumentsDigest
          )
            return null;
          const choice = await options.store.readNativeConnectionChoice(reference);
          if (
            !choice ||
            (choice.kind === 'selected' && choice.selection.connectionId !== request.resource.id)
          )
            return null;
          const observed = await options.store.readNativeToolDispatch(reference);
          if (
            !observed ||
            observed.capabilityId !== tool.capability ||
            observed.capabilityVersion !== tool.capabilityVersion ||
            observed.sideEffect !== operation.effect ||
            observed.schemaDigest !==
              `sha256:${createHash('sha256')
                .update(JSON.stringify(nativeToolParameters(operation.inputSchema, tool)))
                .digest('hex')}` ||
            context.argumentsDigest !== executionValueDigest(observed.arguments)
          )
            return null;
          return choice.kind === 'selected'
            ? {
                ...observed,
                expiresAt: new Date(
                  Math.min(Date.parse(observed.expiresAt), Date.parse(choice.expiresAt))
                ).toISOString()
              }
            : observed;
        };
        if (context.nativeTool) {
          const observed = await readNative();
          if (!observed) return deny();
          dispatchExpires = Date.parse(observed.expiresAt);
        } else {
          const calls = await options.store.listCalls(run.id, ['dispatched']);
          const call = calls.find((entry) => entry.id === context.callId);
          const attempt = await options.store.getAttempt(context.attemptId);
          if (
            !call ||
            call.runId !== run.id ||
            call.kind !== 'tool' ||
            call.capabilityId !== tool.capability ||
            call.capabilityVersion !== tool.capabilityVersion ||
            call.generation !== run.leaseGeneration ||
            call.sideEffect !== operation.effect ||
            !attempt ||
            attempt.runId !== run.id ||
            attempt.callId !== call.id ||
            attempt.generation !== run.leaseGeneration ||
            attempt.status !== 'in-flight'
          )
            return deny();
          dispatchExpires = Math.min(
            call.deadlineAt?.getTime() ?? Infinity,
            attempt.leaseExpiresAt.getTime()
          );
        }
        // Cancellation/rewind can retain the call and attempt rows. Their presence alone is not authority.
        const latest = await restore(run.id);
        if (
          !latest ||
          latest.run.leaseGeneration !== run.leaseGeneration ||
          !isDeepStrictEqual(latest.sealed, sealed)
        )
          return deny();
        if (context.nativeTool) {
          const observed = await readNative();
          if (!observed) return deny();
          dispatchExpires = Math.min(dispatchExpires, Date.parse(observed.expiresAt));
        } else if (
          !(await options.store.isDispatchCurrent({
            runId: run.id,
            callId: context.callId,
            attemptId: context.attemptId,
            generation: run.leaseGeneration,
            bindingDigest: run.binding!.closureDigest
          }))
        )
          return deny();
        const expires = Math.min(runDeadlineAt(latest.run) ?? Infinity, dispatchExpires);
        if (!(expires > now().getTime())) return deny();
        return {
          effect: 'allow',
          decisionId,
          policyVersion: 'connector-run-binding/v1',
          expiresAt: new Date(expires).toISOString(),
          obligations: [{ kind: 'audit' }]
        };
      } catch {
        return { effect: 'unavailable', decisionId, reason: 'authority_offline' };
      }
    }
  };
  return { principalOf, evaluator };
}

/** Cordis owns the evaluator and the execution bridge's lifetime in both hosts. */
export function createConnectorRunAuthorityPlugin(options: {
  store: RunStore;
  hostAuthority: ResourceAuthority;
  proofActive: (principal: ExecutionPrincipal) => Promise<boolean>;
  application?: (
    request: import('@keeco/contracts').AuthorizationRequest,
    run: import('@keeco/agent-runtime').RunRecord
  ) => Promise<boolean>;
}): {
  plugin: Plugin.Object;
  principalOf: (runId: string) => Promise<Principal | null>;
  invocationOf: () => ConnectionInvocationService | null;
} {
  let active: ReturnType<typeof createConnectorRunAuthority> | null = null;
  let invocation: ConnectionInvocationService | null = null;
  return {
    plugin: {
      name: 'keeco-connector-run-authority',
      inject: ['authorization', 'connections'],
      apply(ctx) {
        const authority = createConnectorRunAuthority({
          ...options,
          operationOf: (connectorId, operationId) =>
            ctx.connections.invocation?.operationOf(connectorId, operationId) ?? null
        });
        ctx.effect(() => {
          const unregister = ctx.authorization.evaluator(
            DELEGATION_RESOURCE_TYPE,
            authority.evaluator
          );
          active = authority;
          invocation = ctx.connections.invocation ?? null;
          return () => {
            active = null;
            invocation = null;
            unregister();
          };
        });
      }
    },
    async principalOf(runId) {
      const current = active;
      const principal = (await current?.principalOf(runId)) ?? null;
      return current === active ? principal : null;
    },
    invocationOf: () => invocation
  };
}
