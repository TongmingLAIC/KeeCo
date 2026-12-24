import { coreFilePermissions } from './core-file-permissions.js';
import { shippedPermissionDefinitions } from '@keeco/plugins/composition';
import type { WebPluginAdmission, WebPluginUse } from './web-plugin-admission.js';
import type { FastifyInstance } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { readResourceIdentity, type ResourceAuthentication } from '@keeco/identity';
import { CapabilityPermissions } from '@keeco/execution-plane';
import { pgExecutor, pgTransaction } from '@keeco/storage';
import { withSessionCommitPolicy } from '@keeco/session';
import { sameOrigin } from './management-credentials.js';
import { type SessionApplicationGuard } from './session-application-policy.js';
import { registerApplicationSettingsRoutes } from './application-permissions.js';

const definitions = shippedPermissionDefinitions('web');
const webFileCapabilities = coreFilePermissions('web').map((permission) => permission.id);
type Domain = string;
type PolicyDomain = Domain;

export function webPluginPolicy(pool: Pool, plugins: WebPluginAdmission) {
  const policyFor = async (
    proof: ResourceAuthentication | undefined,
    domain: PolicyDomain,
    required: readonly string[],
    user?: { id: string; tenantId: string },
    session?: { binding?: WebPluginUse }
  ) => {
    if (!proof)
      throw Object.assign(new Error('application_credential_required'), {
        statusCode: 403,
        applicationPublicMessage: '当前凭据无权访问此应用。'
      });
    const declared =
      domain === 'files' ? webFileCapabilities : definitions[domain]?.map((p) => p.id);
    if (!required.every((id) => (declared as readonly string[] | undefined)?.includes(id)))
      throw Object.assign(new Error('undeclared_application_permission'), { statusCode: 403 });
    const prepared = session && pgExecutor(pool) !== pool ? session.binding : undefined;
    const use = domain === 'files' ? null : (prepared ?? (await plugins.resolve(proof, domain)));
    if (session && use) session.binding = use;
    return async (db: Pool | PoolClient, lock: boolean) => {
      if (use) await plugins.check(db, use, lock);
      const identity = await readResourceIdentity(
        db,
        { account: proof, ...(user ? { user } : {}) },
        lock
      );
      if (!identity)
        throw Object.assign(new Error('application_credential_revoked'), {
          statusCode: 403,
          applicationPublicMessage: '当前凭据已失效。'
        });
    };
  };
  const forSession = (proof?: ResourceAuthentication): SessionApplicationGuard => {
    // Project creation must resolve the binding before entering the project transaction.
    // Its nested Session calls still check this exact binding and actor on every commit.
    const session = proof?.kind === 'device-resource' ? {} : undefined;
    return {
      async withPermissions(actor, required, task) {
        const user = { id: actor.userId, tenantId: actor.tenantId };
        const check = await policyFor(proof, 'sessions', required, user, session);
        await check(pgExecutor(pool), false);
        return withSessionCommitPolicy(pool, (client) => check(client, true), task);
      }
    };
  };
  const discloseSession = async (
    proof: ResourceAuthentication | undefined,
    actor: { tenantId: string; userId: string },
    publish: () => void
  ) => {
    const check = await policyFor(proof, 'sessions', ['sessions.read'], {
      id: actor.userId,
      tenantId: actor.tenantId
    });
    await pgTransaction(pool, async (client) => {
      await check(client, true);
      publish();
    });
  };
  // The source and destination checks share the transaction of a confirmed copy.
  const withMeetingRead = async <T>(
    proof: ResourceAuthentication | undefined,
    action: () => Promise<T>
  ) => {
    const check = await policyFor(proof, 'meeting', ['meeting.read']);
    return pgTransaction(pool, async (client) => {
      await check(client, true);
      const result = await action();
      await check(client, true);
      return result;
    });
  };
  const withTodos = async <T>(
    proof: ResourceAuthentication | undefined,
    required: readonly string[],
    action: () => Promise<T>
  ) => {
    const todos = required.filter((capability) => capability.startsWith('todos.'));
    const notices = required.filter((capability) => capability.startsWith('notifications.'));
    if (!todos.length || todos.length + notices.length !== required.length)
      throw new Error('invalid_todo_policy');
    if (!proof)
      throw Object.assign(new Error('todos_invocation_required'), {
        statusCode: 403,
        todoPublicMessage: '待办调用缺少受信主体。'
      });
    const checks = [await policyFor(proof, 'todos', todos)];
    if (notices.length) checks.push(await policyFor(proof, 'notifications', notices));
    return pgTransaction(pool, async (client) => {
      for (const check of checks) await check(client, true);
      const result = await action();
      for (const check of checks) await check(client, true);
      return result;
    });
  };
  const withNotifications = async <T>(
    proof: ResourceAuthentication | undefined,
    capability: string,
    action: () => Promise<T>
  ) => {
    const check = await policyFor(proof, 'notifications', [capability]);
    return pgTransaction(pool, async (client) => {
      await check(client, true);
      const result = await action();
      await check(client, true);
      return result;
    });
  };
  const withResourceAccess = async <T>(
    proof: ResourceAuthentication | undefined,
    actor: { tenantId: string; userId: string },
    domain: 'files' | 'projects' | 'documents',
    required: readonly string[],
    read: () => Promise<T>,
    commitsWrite = false
  ): Promise<T> => {
    const check = await policyFor(proof, domain, required, {
      id: actor.userId,
      tenantId: actor.tenantId
    });
    // File and project mutations inherit this transaction and its permission locks.
    if (commitsWrite)
      return pgTransaction(pool, async (client) => {
        await check(client, true);
        return read();
      });
    // Content and project providers may await external I/O. Release the policy
    // connection during the read, then revalidate before disclosing its result.
    await pgTransaction(pool, (client) => check(client, true));
    const result = await read();
    await pgTransaction(pool, (client) => check(client, true));
    return result;
  };
  const registerSettings = (app: FastifyInstance) =>
    registerApplicationSettingsRoutes(
      app,
      async (request, itemId) => {
        const proof = request.accountPrincipal?.authentication;
        if (!proof) throw Object.assign(new Error('authentication_required'), { statusCode: 401 });
        if (request.method !== 'GET' && !sameOrigin(request))
          throw Object.assign(new Error('app_store_forbidden'), { statusCode: 403 });
        const domain = await plugins.domain(proof, itemId);
        if (!Object.hasOwn(definitions, domain))
          throw Object.assign(new Error('plugin_permission_out_of_scope'), { statusCode: 403 });
        const policyItemId = itemId;
        const key = 'application:' + policyItemId;
        const catalog = definitions[domain as Domain]!;
        const policy = { key, capabilities: catalog.map((d) => d.id) };
        const settings = new CapabilityPermissions(pool, () => catalog);
        settings.attachApplicationSettings({
          policyFor: (owner, item) =>
            owner === proof.accountId && item === policyItemId ? policy : null,
          policyKey: (capability) => (policy.capabilities.includes(capability) ? key : undefined)
        });
        return { permissions: settings, source: proof, policy };
      },
      '/api/v1/plugins/installations/:id/permissions'
    );
  return {
    forSession,
    discloseSession,
    withTodos,
    withNotifications,
    withMeetingRead,
    withResourceAccess,
    registerSettings
  };
}
