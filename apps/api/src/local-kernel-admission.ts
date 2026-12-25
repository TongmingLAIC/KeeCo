import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import type { ApplicationInvocation, LocalOwnerExecutionProof } from '@keeco/contracts';
import { KernelRefusal, type CallSource } from '@keeco/harness/kernel';
import type { AuthorizationPortService, ResourceEvaluator } from '@keeco/identity';
import { newEntityId } from '@keeco/ids';

import { StandardPluginError } from '@keeco/plugin-platform';
import type { AdmissionRequest, KernelAdmission, KernelOwner } from '@keeco/plugin-platform/kernel';
import { SqliteOwnerError } from '@keeco/storage';
import type { LocalPluginAuthority } from './local-plugin-authority.js';

type AgentInvocation = Extract<ApplicationInvocation, { kind: 'agent' }>;
/** What the run ledger of this device sealed for an agent's call. */
export type LocalCallEvidence = Pick<AgentInvocation, 'context' | 'withCommitGuard'>;

const refusal = (code: KernelRefusal['code'], statusCode: number, message: string) =>
  Object.assign(new KernelRefusal(code, message), {
    statusCode,
    applicationPublicMessage: message
  });
const changed = () => refusal('withdrawn', 409, '应用状态已变更，请在插件中心查看状态后重试。');
const stopped = () => refusal('withdrawn', 409, '应用暂不可用，请在插件中心查看状态或重试。');
/** What the installation refuses reads the same whichever step found it. */
const refused = (error: unknown) =>
  (error instanceof StandardPluginError &&
    ['conflict', 'owner_unavailable', 'unauthorized'].includes(error.code)) ||
  (error instanceof SqliteOwnerError && error.code === 'sqlite_compare_and_swap_failed')
    ? changed()
    : error;
/** `@keeco/plugins/todos` answers for resources of type `todos`. */
export const kernelResourceType = (plugin: string) => plugin.slice(plugin.lastIndexOf('/') + 1);

/** How a device decides for every kernel plugin: its one owner, the installation, then the policy. */
export function localKernelAdmission(options: {
  plugin(
    packageKey: string
  ): Pick<LocalPluginAuthority, 'context' | 'resolve' | 'assert' | 'withCommit'>;
  authorization: Pick<AuthorizationPortService, 'authorize'>;
  owner(): Promise<{
    ownerId: string;
    deviceId: string;
    userId: string;
    tenantId: string;
  } | null>;
  proof(owner: { tenantId: string; userId: string }): Promise<LocalOwnerExecutionProof>;
  policy<T>(ownerId: string, permission: string, action: () => Promise<T>): Promise<T>;
}): KernelAdmission & { evaluator(plugin: string): ResourceEvaluator } {
  const actorOf = (owner: { tenantId: string; userId: string }) => ({
    tenantId: owner.tenantId,
    subjectId: owner.userId,
    subjectKind: 'user' as const
  });
  // Whatever commits inside an admission is held to its guards, so the same call is not decided twice.
  const inside = new AsyncLocalStorage<AdmissionRequest & { owner: KernelOwner; live: boolean }>();
  return {
    evaluator: (plugin) => ({
      authority: 'device',
      async evaluate({ principal, action, resource }) {
        const owner = await options.owner();
        const allowed =
          owner &&
          principal.kind === 'local-owner' &&
          principal.ownerId === owner.ownerId &&
          principal.deviceId === owner.deviceId &&
          principal.scope.userId === owner.userId &&
          principal.scope.tenantId === owner.tenantId &&
          action === 'application.invoke' &&
          resource.type === kernelResourceType(plugin) &&
          resource.id === owner.ownerId;
        return allowed
          ? {
              effect: 'allow',
              decisionId: newEntityId(),
              policyVersion: `${kernelResourceType(plugin)}-local-owner-v1`,
              expiresAt: null,
              obligations: [{ kind: 'audit' }]
            }
          : {
              effect: 'deny',
              decisionId: newEntityId(),
              reason: `${kernelResourceType(plugin)}_owner_required`
            };
      }
    }),

    async admit({ plugin, source }, work) {
      const outer = inside.getStore();
      if (outer?.live && outer.source === source && outer.plugin === plugin)
        return work(outer.owner);
      const { origin, permission } = source;
      const principal = structuredClone(source.principal);
      const evidence = source.evidence as LocalCallEvidence | undefined;
      const context = structuredClone(evidence?.context);
      const commit = evidence?.withCommitGuard;
      const assertUnchanged = () => {
        if (
          !isDeepStrictEqual(principal, source.principal) ||
          !isDeepStrictEqual(context, evidence?.context) ||
          commit !== evidence?.withCommitGuard
        )
          throw refusal('denied', 403, '调用主体已变化，请重试。');
      };
      const checked = async <T>(task: () => Promise<T>): Promise<T> => {
        assertUnchanged();
        const result = await task();
        assertUnchanged();
        return result;
      };
      try {
        const owner = await checked(() => options.owner());
        if (!owner || !('scope' in principal))
          throw refusal('denied', 403, '当前设备无权使用此应用。');
        if (
          origin === 'agent'
            ? principal.kind !== 'agent-run' ||
              typeof commit !== 'function' ||
              (permission !== undefined && context?.capabilityId !== permission)
            : principal.kind !== 'local-owner'
        )
          throw refusal('denied', 403, '应用调用缺少受信主体。');
        if (context?.application)
          throw refusal('withdrawn', 409, '应用调用方式已移除，请重新发起任务。');
        const actor = actorOf(owner);
        const authority = options.plugin(plugin);
        const binding =
          origin === 'agent'
            ? context?.pluginComponent
            : await checked(() => authority.resolve(actor));
        if (!binding) throw stopped();
        await checked(() => authority.assert(actor, binding));
        const decision = await checked(() =>
          options.authorization.authorize({
            principal,
            action: 'application.invoke',
            resource: {
              type: kernelResourceType(plugin),
              id: owner.ownerId,
              scope: principal.scope
            },
            context: context ??
              // One audit row stands for the repeated runs of a job.
              {
                operation: permission ?? plugin,
                ...(origin === 'job' ? { backgroundScan: true as const } : {})
              }
          })
        );
        if (decision.effect !== 'allow') throw refusal('denied', 403, '应用访问未获授权。');
        const act = () =>
          checked(async () => {
            const person = { id: owner.ownerId, tenantId: owner.tenantId, userId: owner.userId };
            const scope = { plugin, source, owner: person, live: true };
            try {
              return await inside.run(scope, () => work(person));
            } finally {
              scope.live = false;
            }
          });
        const committed = () =>
          checked(() => (commit && evidence ? commit.call(evidence, act) : act()));
        return (await checked(() =>
          authority.withCommit(actor, binding, () =>
            checked(() =>
              permission ? options.policy(owner.ownerId, permission, committed) : committed()
            )
          )
        )) as Awaited<ReturnType<typeof work>>;
      } catch (error) {
        throw refused(error);
      }
    },

    async prepare(plugin) {
      const owner = await options.owner();
      if (!owner) throw stopped();
      let binding;
      try {
        binding = await options.plugin(plugin).resolve(actorOf(owner));
      } catch (error) {
        throw refused(error);
      }
      if (!binding) throw stopped();
    },

    async restore(plugin, stored): Promise<CallSource | null> {
      const owner = await options.owner();
      if (
        !owner ||
        owner.ownerId !== stored.id ||
        owner.tenantId !== stored.tenantId ||
        owner.userId !== stored.userId ||
        !(await options.plugin(plugin).context(actorOf(owner)))
      )
        return null;
      const { kind, ownerId, deviceId, proof } = await options.proof(owner);
      return {
        origin: 'job',
        principal: {
          kind,
          ownerId,
          deviceId,
          proof,
          scope: { tenantId: owner.tenantId, userId: owner.userId }
        }
      };
    },

    async unplanned(plugin) {
      const owner = await options.owner();
      return owner && (await options.plugin(plugin).context(actorOf(owner)))
        ? [{ id: owner.ownerId, tenantId: owner.tenantId, userId: owner.userId }]
        : [];
    }
  };
}
