import type { WebPluginAdmission } from './web-plugin-admission.js';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { agendaEventMutationSchema } from '@keeco/contracts';
import { pgExecutor, pgTransaction, postgresEngine } from '@keeco/storage';
import type { Context } from '@keeco/cordis';
import { pgProjects, type SessionStore } from '@keeco/session';
import type { ScheduleProvider } from '@keeco/plugins/composition/bindings/schedule.events';
import { CapabilityPermissions } from '@keeco/execution-plane';
import { mountMeetingAgenda, scheduleProvider } from './meeting-agenda.js';

/** Online hosts compose the same agenda service with account-owned PostgreSQL data. */
export async function mountPgMeetingAgenda(options: {
  app: FastifyInstance;
  pool: Pool;
  context: Context;
  plugins: WebPluginAdmission;
  sessions: SessionStore;
  mount: (entry: ReturnType<ScheduleProvider['register']>) => Promise<unknown>;
  workspaceId: string;
}) {
  const schedule = scheduleProvider();
  if (!schedule) return;
  const {
    register: agendaRegistration,
    store: createAgendaStore,
    sessions: createAgendaMeetingPort
  } = schedule;
  const { app, pool, context, sessions, workspaceId } = options;
  const permissions = new CapabilityPermissions(pool);
  const actor = async (accountId: string) => {
    const row = (
      await pgExecutor(pool).query<{ id: string; tenant_id: string }>(
        "SELECT u.id,u.tenant_id FROM identity_accounts a JOIN identity_users u ON u.id=a.owner_user_id WHERE a.id=$1 AND a.status='active' AND u.status='active'",
        [accountId]
      )
    ).rows[0];
    return row ? { accountId, userId: row.id, tenantId: row.tenant_id } : null;
  };
  await options.mount(
    agendaRegistration({
      admission: async (invocation, operation, args, action) => {
        const principal = invocation.principal;
        if (
          invocation.kind !== 'human' ||
          principal.kind !== 'account' ||
          args[0] !== principal.accountId
        )
          throw Object.assign(new Error('日程不属于当前账号。'), { statusCode: 403 });
        const read = [
          'available',
          'snapshot',
          'due',
          'sessionMeeting',
          'parseInvitation',
          'project',
          'join'
        ];
        const write = ['createPersonalEvent', 'saveInvitation', 'dismiss', 'prepareMeeting'];
        const mutation =
          operation === 'mutateEvent' ? agendaEventMutationSchema.safeParse(args[3]) : undefined;
        if (mutation && !mutation.success)
          throw Object.assign(new Error('日程修改参数无效。'), {
            statusCode: 400,
            agendaPublicMessage: '日程修改参数无效。'
          });
        if (!mutation && !read.includes(operation) && !write.includes(operation))
          throw Object.assign(new Error('当前服务尚未配置此日程能力。'), {
            statusCode: 503,
            agendaPublicMessage: '当前服务尚未配置此日程能力。'
          });
        const required: { key: 'agenda' | 'projects' | 'sessions'; capability: string }[] = [
          {
            key: 'agenda',
            capability: mutation?.success
              ? `agenda.events.${mutation.data.kind}`
              : write.includes(operation)
                ? 'agenda.events.create'
                : 'agenda.events.read'
          }
        ];
        if (operation === 'prepareMeeting' || (operation === 'project' && args[1] === true))
          required.push({ key: 'projects', capability: 'projects.create' });
        if (operation === 'prepareMeeting')
          required.push({ key: 'sessions', capability: 'sessions.create' });
        const auth = {
          kind: 'account-session' as const,
          accountId: principal.accountId,
          sessionId: principal.proof.sessionId
        };
        const rules = await Promise.all(
          required.map(async ({ key, capability }) => ({
            capability,
            use: await options.plugins.resolve(auth, key)
          }))
        );
        return pgTransaction(pool, (client) =>
          rules.reduceRight(
            (next, rule) => async () => {
              await options.plugins.check(client, rule.use, true);
              return permissions.withApplicationPolicyOn(auth, rule.capability, client, next, {
                accountId: auth.accountId,
                itemId: rule.use.binding.installationId
              });
            },
            action
          )()
        );
      },
      store: createAgendaStore(postgresEngine(pool)),
      validateAccount: async (accountId) => {
        if (!(await actor(accountId)))
          throw Object.assign(new Error('账号已失效。'), { statusCode: 403 });
      },
      meeting: createAgendaMeetingPort({
        ownerKind: 'account',
        projects: pgProjects(pool),
        sessions,
        actor,
        workspaceId
      })
    })
  );
  mountMeetingAgenda(
    app,
    () => schedule.current(context),
    (request) => request.sessionPrincipal?.accountId,
    (request) => {
      const session = request.sessionPrincipal;
      const auth = session?.accountAuthentication;
      return session && auth
        ? {
            kind: 'human',
            principal: {
              kind: 'account',
              accountId: auth.accountId,
              scope: { tenantId: session.user.tenantId, userId: session.user.id },
              proof: { kind: 'session', sessionId: auth.sessionId }
            }
          }
        : null;
    }
  );
}
