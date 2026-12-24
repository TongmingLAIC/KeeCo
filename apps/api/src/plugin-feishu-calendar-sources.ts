import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import {
  AppStoreError,
  type AppStoreInstallations,
  type AppStoreManagementService
} from '@keeco/plugin-platform/resources';
import { ConnectionInvokeError } from '@keeco/connections';
import {
  appStoreCommitInputSchema,
  appStoreConfigurationGraphInputSchema,
  appStoreControlInputSchema,
  appStoreCredentialIssueSchema,
  appStoreCredentialOptionsQuerySchema,
  appStoreCredentialOptionsSchema,
  appStoreCredentialReferenceSchema,
  appStoreEmptyInputSchema,
  appStoreFeishuAuthorizationQuerySchema,
  appStoreFeishuCalendarsSchema,
  appStorePlanInputSchema,
  systemCalendarEvent,
  type AppStoreOwner,
  type Principal
} from '@keeco/contracts';
import type { LocalPluginCredentialAuthority } from './plugin-credential-authority.js';
import type {
  installedFeishuCalendarAuthorization,
  installedFeishuCalendarReads
} from './feishu-installed-calendars.js';
import type { installedFeishuPlatform } from './feishu-installed-platform.js';
import type { LocalPluginAuthority } from './local-plugin-authority.js';

const range = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('list-calendars') }),
  z
    .strictObject({
      operation: z.literal('read-events'),
      calendarId: z.string().min(1).max(1024),
      from: z.iso.datetime(),
      to: z.iso.datetime()
    })
    .refine(
      (v) =>
        Date.parse(v.to) > Date.parse(v.from) &&
        Date.parse(v.to) - Date.parse(v.from) <= 31 * 86400000
    )
]);
const absent = () => new AppStoreError('app_store_not_found');
type Local = Extract<Principal, { kind: 'local-owner' }>;
type SourceRequest = {
  principal: Local;
  owner: AppStoreOwner;
  id: string;
  request: FastifyRequest;
};

/** Source IDs address the owner's existing data. Only the active Feishu host Bundle
 * can use those IDs. Its component guard spans credential and source mutations. */
export function registerFeishuCalendarSources(
  app: FastifyInstance,
  options: {
    plugin: LocalPluginAuthority;
    itemId: string;
    installations: AppStoreInstallations;
    management: AppStoreManagementService;
    credentials: LocalPluginCredentialAuthority;
    owner: { ownerId: string; deviceId: string; tenantId: string; userId: string };
    principalOf(request: FastifyRequest): Principal | null;
    read: ReturnType<typeof installedFeishuCalendarReads>;
    authorization: ReturnType<typeof installedFeishuCalendarAuthorization>;
    platform: ReturnType<typeof installedFeishuPlatform>;
  }
) {
  const { management, credentials, installations, itemId } = options;
  const route = (
    method: 'GET' | 'POST',
    path: string,
    run: (input: SourceRequest) => Promise<unknown>,
    customQuery = false
  ) => {
    app.route({
      method,
      url: '/api/v1/plugins/installations/:pluginId/feishu-calendar' + path,
      handler: async (request, reply) => {
        try {
          const principal = options.principalOf(request);
          if (!principal || principal.kind !== 'local-owner')
            throw new AppStoreError('app_store_unauthenticated');
          if (
            principal.ownerId !== options.owner.ownerId ||
            principal.deviceId !== options.owner.deviceId ||
            principal.scope.tenantId !== options.owner.tenantId ||
            principal.scope.userId !== options.owner.userId
          )
            throw new AppStoreError('app_store_forbidden');
          const actor = {
            tenantId: principal.scope.tenantId,
            subjectKind: 'user' as const,
            subjectId: principal.scope.userId
          };
          const { pluginId, id } = z
            .strictObject({ pluginId: z.uuidv7(), id: z.uuidv7().optional() })
            .parse(request.params);
          if (!customQuery) appStoreEmptyInputSchema.parse(request.query);
          const binding = await options.plugin.resolve(actor, pluginId);
          if (!binding) throw absent();
          reply.header('Cache-Control', 'private, no-store');
          return await options.plugin.withCommit(actor, binding, () =>
            run({
              request,
              principal,
              owner: { kind: 'local-owner', id: principal.ownerId },
              id: id ?? ''
            })
          );
        } catch (cause) {
          const forbidden =
            cause instanceof ConnectionInvokeError &&
            [
              'authorization_refused',
              'connection_forbidden',
              'connection_reauth',
              'connection_scope',
              'connection_expired'
            ].includes(cause.code);
          const code =
            cause instanceof ZodError
              ? 'app_store_invalid'
              : cause instanceof AppStoreError
                ? cause.code
                : forbidden ||
                    (cause instanceof Error && 'statusCode' in cause && cause.statusCode === 403)
                  ? 'app_store_forbidden'
                  : 'app_store_host_unavailable';
          const status =
            code === 'app_store_invalid'
              ? 400
              : code === 'app_store_unauthenticated'
                ? 401
                : ['app_store_forbidden', 'app_store_admission_denied'].includes(code)
                  ? 403
                  : code === 'app_store_not_found'
                    ? 404
                    : code.endsWith('unavailable')
                      ? 503
                      : 409;
          return reply.code(status).send({ error: { code } });
        }
      }
    });
  };
  const item = (id: string) => {
    if (id !== itemId) throw absent();
  };
  const source = async (owner: AppStoreOwner, id: string) => {
    const row = await installations.get(owner, id);
    if (!row || row.itemId !== itemId) throw absent();
  };
  const plan = async (owner: AppStoreOwner, id: string) => {
    const value = await installations.getPlan(owner, id);
    if (
      !value ||
      value.itemId !== itemId ||
      value.graph.length !== 1 ||
      value.graph[0]?.itemId !== itemId
    )
      throw absent();
  };
  route('GET', '/items/:id', async ({ owner, id }) => {
    item(id);
    return management.detail(owner, id);
  });
  route('GET', '/installations', async ({ owner }) =>
    (await installations.list(owner)).filter((row) => row.itemId === itemId)
  );
  route('GET', '/installations/:id', async ({ owner, id }) => {
    await source(owner, id);
    return management.installation(owner, id);
  });
  route('GET', '/installations/:id/uninstall-impact', async ({ owner, id }) => {
    await source(owner, id);
    return management.uninstallImpact(owner, id);
  });
  route('POST', '/configuration-graph', async ({ owner, request }) => {
    const input = appStoreConfigurationGraphInputSchema.parse(request.body);
    item(input.itemId);
    if (input.installationId) await source(owner, input.installationId);
    return management.configurationGraph(owner, input);
  });
  route('POST', '/plans', async ({ owner, request }) => {
    const input = appStorePlanInputSchema.parse(request.body);
    item(input.itemId);
    for (const entry of input.configuration) item(entry.itemId);
    if (input.installationId) await source(owner, input.installationId);
    return management.createPlan(owner, input);
  });
  route('POST', '/plans/:id/commit', async ({ owner, id, request }) => {
    await plan(owner, id);
    return management.commit(
      owner,
      id,
      appStoreCommitInputSchema.parse(request.body).idempotencyKey
    );
  });
  route('POST', '/operations/:id/retry', async ({ owner, id, request }) => {
    appStoreEmptyInputSchema.parse(request.body ?? {});
    const op = await installations.getOperation(owner, id);
    if (!op) throw absent();
    await source(owner, op.installationId);
    return management.retry(owner, id);
  });
  route('POST', '/installations/:id/control', async ({ owner, id, request }) => {
    await source(owner, id);
    return management.control(owner, id, appStoreControlInputSchema.parse(request.body));
  });
  route(
    'GET',
    '/items/:id/credential-options',
    async ({ id, principal, request }) => {
      item(id);
      const input = appStoreCredentialOptionsQuerySchema.parse(request.query);
      return appStoreCredentialOptionsSchema.parse(
        await credentials.optionsFor(principal, id, input.configurationKey, input.secretRef)
      );
    },
    true
  );
  route('POST', '/items/:id/credential-references', async ({ id, principal, request }) => {
    item(id);
    const input = appStoreCredentialIssueSchema.parse(request.body);
    return appStoreCredentialReferenceSchema.parse(
      await credentials.issue(principal, id, input.externalAuthorizationId, input.configurationKey)
    );
  });
  route('POST', '/credential-references/:id/revoke', async ({ id, principal, request }) => {
    appStoreEmptyInputSchema.parse(request.body);
    await credentials.revoke(principal, id, itemId);
    return { revoked: true };
  });
  route(
    'GET',
    '/installations/:id/feishu-authorization',
    async ({ owner, id, principal, request }) => {
      await source(owner, id);
      const { operation } = appStoreFeishuAuthorizationQuerySchema.parse(request.query);
      return options.authorization(principal, id, operation);
    },
    true
  );
  route('GET', '/installations/:id/feishu-platform', async ({ owner, id, principal }) => {
    await source(owner, id);
    return options.platform(principal, id);
  });
  route(
    'POST',
    '/installations/:id/feishu-calendars',
    async ({ owner, id, principal, request }) => {
      await source(owner, id);
      const input = range.parse(request.body);
      const result = await options.read({ principal, installationId: id, request: input });
      const parsed = (
        input.operation === 'list-calendars'
          ? appStoreFeishuCalendarsSchema.strip()
          : z.object({ events: z.array(systemCalendarEvent).max(5000) })
      ).safeParse(result);
      if (!parsed.success) throw new AppStoreError('app_store_host_unavailable');
      return parsed.data;
    }
  );
}
