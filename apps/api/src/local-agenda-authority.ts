import { agendaEventMutationSchema } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { StandardPluginError } from '@keeco/plugin-platform';
import type { LocalPluginAdmission } from './local-plugin-authority.js';
import type {
  AgendaInvocation,
  AgendaServiceOptions,
  AgendaStore
} from '@keeco/plugins/composition/libraries/calendar/agenda';
import type { Principal } from '@keeco/contracts';
import type { AuthorizationPortService, ResourceEvaluator } from '@keeco/identity';
import { SqliteOwnerError, type SqliteDatabase } from '@keeco/storage';

const failure = (statusCode: number, message: string, code: string) =>
  Object.assign(new Error(message), { statusCode, agendaPublicMessage: message, code });
/** Actual desktop owner composition; no HTTP/agent context can be reconstructed from a subject ID. */
export async function localAgendaAuthority(options: {
  policy?<T>(ownerId: string, capability: string, task: () => Promise<T>): Promise<T>;
  /** Same installed-source authority used by externalCalendars. Holds the
   * original invocation's installation/calendar scope through the sync commit.
   * This is not a legacy source mapper or permission inferred from a source ID. */
  withInstalledSource?<T>(
    invocation: AgendaInvocation,
    ownerId: string,
    sourceId: string,
    task: () => Promise<T>
  ): Promise<T>;
  database: SqliteDatabase;
  store: AgendaStore;
  plugin(): LocalPluginAdmission;
  authorization: Pick<AuthorizationPortService, 'authorize'>;
  owner: () => Promise<{
    ownerId: string;
    deviceId: string;
    tenantId: string;
    userId: string;
  } | null>;
}): Promise<Pick<AgendaServiceOptions, 'admission'> & { evaluator: ResourceEvaluator }> {
  const owner = await options.owner();
  if (!owner) throw new Error('local_owner_required');
  const matches = async (principal: Principal) => {
    const current = await options.owner();
    return (
      principal.kind === 'local-owner' &&
      current &&
      principal.ownerId === owner.ownerId &&
      current.ownerId === owner.ownerId &&
      principal.deviceId === current.deviceId &&
      principal.scope.tenantId === current.tenantId &&
      principal.scope.userId === current.userId
    );
  };
  return {
    evaluator: {
      authority: 'device',
      async evaluate(request) {
        const decisionId = newEntityId();
        if (
          request.resource.type !== 'agenda' ||
          request.resource.id !== owner.ownerId ||
          request.action !== 'application.invoke' ||
          !(await matches(request.principal))
        )
          return { effect: 'deny', decisionId, reason: 'agenda_owner_required' };
        return {
          effect: 'allow',
          decisionId,
          policyVersion: 'agenda-local-owner-v1',
          expiresAt: null,
          obligations: [{ kind: 'audit' }]
        };
      }
    },
    async admission(invocation, operation, args, action) {
      try {
        const principal = invocation.principal;
        if (args[0] !== owner.ownerId)
          throw failure(403, '当前设备无权访问此日程。', 'agenda_owner_required');
        const resourceScope =
          principal.kind === 'agent-run'
            ? principal.scope
            : 'scope' in principal
              ? principal.scope
              : null;
        if (!resourceScope) throw failure(403, '日程调用缺少受信主体。', 'agenda_owner_required');
        const decision = await options.authorization.authorize({
          principal,
          action: 'application.invoke',
          resource: { type: 'agenda', id: owner.ownerId, scope: resourceScope },
          // The reminder/calendar pumps scan every 15-60s. Mark a background
          // operation so the port coalesces repeated allows instead of growing
          // the audit table; a human or agent call stays a first-class row.
          context:
            invocation.kind === 'agent'
              ? invocation.context
              : invocation.kind === 'background'
                ? { operation, backgroundScan: true }
                : { operation }
        });
        if (decision.effect !== 'allow')
          throw failure(403, '日程访问未获授权。', 'agenda_permission_denied');
        const mutation =
          operation === 'mutateEvent' ? agendaEventMutationSchema.safeParse(args[3]) : null;
        if (mutation && !mutation.success)
          throw failure(400, '日程修改参数无效。', 'agenda_input_invalid');
        const writeCapability = mutation?.success
          ? `agenda.events.${mutation.data.kind}`
          : undefined;
        const personalWrite =
          mutation?.success &&
          typeof args[1] === 'string' &&
          (await options.store.sources(owner.ownerId)).some(
            (source) => source.id === args[1] && source.provider === 'keeco'
          );
        const actor = {
          tenantId: owner.tenantId,
          subjectId: owner.userId,
          subjectKind: 'user' as const
        };
        const admitted =
          invocation.kind === 'agent'
            ? invocation.context.pluginComponent
            : await options.plugin().resolve(actor);
        if (admitted) await options.plugin().assert(actor, admitted);
        if (admitted) {
          const installedSync =
            operation === 'syncCalendar' &&
            options.policy &&
            options.withInstalledSource &&
            typeof args[1] === 'string' &&
            !(await options.store.sources(owner.ownerId)).some((source) => source.id === args[1]);
          // This only admits enumeration. The service routes every selected
          // calendar back through syncCalendar and its exact source guard.
          const installedBatch =
            operation === 'syncCalendars' && options.policy && options.withInstalledSource;
          const installedWrite =
            operation === 'mutateEvent' &&
            invocation.kind === 'agent' &&
            ['agenda.events.update', 'agenda.events.delete'].includes(
              invocation.context.capabilityId ?? ''
            ) &&
            options.policy &&
            options.withInstalledSource &&
            typeof args[1] === 'string' &&
            !(await options.store.sources(owner.ownerId)).some((source) => source.id === args[1]);
          if (
            ![
              'snapshot',
              'sessionMeeting',
              'personalEventPair',
              'observeEvent',
              'prepareEvent',
              'readBackEvent',
              'available',
              'project',
              'createPersonalEvent',
              'dismiss',
              'due',
              'syncReminders',
              'parseInvitation',
              'saveInvitation'
            ].includes(operation) &&
            !installedSync &&
            !installedBatch &&
            !installedWrite &&
            !personalWrite
          )
            throw failure(503, '此日程能力尚未接通插件授权。', 'agenda_operation_unavailable');
          return (await options.plugin().withCommit(actor, admitted, async () => {
            const execute = () => {
              const consume = () =>
                invocation.kind === 'agent' ? invocation.withCommitGuard(action) : action();
              return installedSync || installedWrite
                ? options.withInstalledSource!(
                    invocation,
                    owner.ownerId,
                    args[1] as string,
                    consume
                  )
                : consume();
            };
            const permission = personalWrite
              ? writeCapability!
              : installedWrite && invocation.kind === 'agent'
                ? invocation.context.capabilityId!
                : ['createPersonalEvent', 'dismiss', 'saveInvitation'].includes(operation)
                  ? 'agenda.events.create'
                  : 'agenda.events.read';
            return options.policy ? options.policy(owner.ownerId, permission, execute) : execute();
          })) as ReturnType<typeof action>;
        }
        throw failure(
          409,
          '日程暂不可用，请在插件中心查看状态或重试。',
          'agenda_installation_required'
        );
      } catch (error) {
        if (
          (error instanceof SqliteOwnerError && error.code === 'sqlite_compare_and_swap_failed') ||
          (error instanceof StandardPluginError &&
            ['conflict', 'owner_unavailable', 'unauthorized'].includes(error.code))
        )
          throw failure(
            409,
            '日程状态或权限已变更，请重新打开后重试。',
            'agenda_admission_changed'
          );
        throw error;
      }
    }
  };
}
