import { createHash } from 'node:crypto';
import {
  executionValueDigest,
  nativeToolDispatchQuery,
  PgRunStore,
  type ExecutionPrincipal
} from '@keeco/agent-runtime';
import { readResourceIdentity } from '@keeco/identity';
import { pgExecutor, pgTransaction } from '@keeco/storage';
import { readHostBundle } from '@keeco/plugins/composition';
import { webPluginComponents } from './web-plugin-components.js';
import taskProviders, {
  type TaskProvider
} from '@keeco/plugins/composition/bindings/personal.tasks';
import { optionalProvider } from '@keeco/plugins/composition/libraries/provider';
import type { PersonalTasks as PersonalTodos } from '@keeco/plugins/composition/libraries/tasks';
import type { ApplicationInvocation } from '@keeco/contracts';
import type { Pool } from 'pg';
import { CapabilityPermissions } from './capability-permissions.js';
import type { SystemCapabilitySource } from './system-capability-catalog.js';
import { createRunPrincipalReader } from './connector-run-authority.js';

type AgentUse = Extract<ApplicationInvocation, { kind: 'agent' }>;

/** The Web API and its worker mount the same account-owned repository and restore
 * authority from the original Run, native call and installed implementation. */
export async function webTodoRuntime(
  pool: Pool,
  catalog: SystemCapabilitySource | undefined,
  current: () => PersonalTodos | undefined
) {
  const provider = optionalProvider<TaskProvider>(taskProviders, 'personal.tasks');
  if (!provider) return null;
  const runs = new PgRunStore(pool);
  const owner = async (principal: ExecutionPrincipal, lock: boolean) => {
    const proof = principal.accountAuthentication;
    if (
      principal.subject.kind !== 'user' ||
      proof?.kind !== 'account-session' ||
      principal.delegatedBy ||
      principal.localOwnerAuthentication ||
      principal.peerAccess ||
      !(await readResourceIdentity(
        pgExecutor(pool),
        { account: proof, user: { id: principal.subject.id, tenantId: principal.tenantId } },
        lock
      ))
    )
      throw new Error('todo_account_required');
    return { kind: 'account' as const, id: proof.accountId };
  };
  const principalOf = createRunPrincipalReader({
    store: runs,
    hostAuthority: 'account',
    proofActive: async (p) => Boolean(await owner(p, false))
  });
  const bundle = await readHostBundle('todos');
  const components = webPluginComponents({
    pool,
    bundles: [
      {
        packageKey: bundle.supply.packageKey,
        digest: bundle.supply.digest,
        capabilities: ['todos.read', 'todos.create', 'todos.update', 'todos.delete'],
        current
      }
    ]
  });
  const issued = new WeakSet<AgentUse>();
  const service = provider.web(pool, async (invocation, accountId, capability, action) => {
    if (
      current() !== service ||
      invocation.kind !== 'agent' ||
      !issued.has(invocation) ||
      invocation.principal.initiator.kind !== 'account' ||
      invocation.principal.initiator.accountId !== accountId ||
      invocation.context.capabilityId !== capability
    )
      throw new Error('application_run_authority_required');
    return invocation.withCommitGuard(action);
  });
  const tools = provider.tools(
    current,
    async (run, capability, args, native) => {
      const principal = await principalOf(run.id);
      const binding = run.binding;
      const tool = binding?.tools.find((entry) => entry.capability === capability);
      const account = run.input.principal?.accountAuthentication;
      if (
        native?.kind !== 'native-tool' ||
        native.runId !== run.id ||
        !binding ||
        !tool ||
        !tool.component ||
        principal?.kind !== 'agent-run' ||
        principal.initiator.kind !== 'account' ||
        account?.kind !== 'account-session' ||
        principal.initiator.accountId !== account.accountId ||
        native.bindingDigest !== binding.closureDigest ||
        native.generation !== run.leaseGeneration ||
        current() !== service
      )
        throw new Error('application_native_dispatch_required');
      const ref = structuredClone(native),
        original = structuredClone(args);
      const itemId = tool.component!.installationId;
      const context = Object.freeze({
        capabilityId: capability,
        operation: capability,
        operationVersion: tool.capabilityVersion,
        callId: ref.callId,
        attemptId: ref.attemptId,
        generation: ref.generation,
        nativeTool: ref,
        pluginComponent: structuredClone(tool.component!),
        argumentsDigest: executionValueDigest(original)
      });
      const withCommitGuard = async <T>(action: () => Promise<T>) =>
        components.withCommitGuard(binding.principal, [tool], () =>
          pgTransaction(pool, async (client) => {
            const permissions = new CapabilityPermissions(client as unknown as Pool, catalog);
            const verify = async () => {
              const query = nativeToolDispatchQuery(ref, false);
              if (
                (await client.query(query.sql + ' FOR SHARE OF r,m,c', query.params)).rowCount !== 1
              )
                throw new Error('application_dispatch_invalid');
              const observed = await runs.readNativeToolDispatch(ref);
              const definition = permissions.definition(capability, run);
              if (
                current() !== service ||
                !observed ||
                !definition ||
                !('schema' in definition) ||
                !definition.registered ||
                observed.capabilityId !== capability ||
                observed.capabilityVersion !== tool.capabilityVersion ||
                observed.sideEffect !== definition.sideEffect ||
                observed.schemaDigest !==
                  'sha256:' +
                    createHash('sha256').update(JSON.stringify(definition.schema)).digest('hex') ||
                executionValueDigest(observed.arguments) !== context.argumentsDigest
              )
                throw new Error('application_dispatch_invalid');
              await permissions.assertCall(run, capability, original, ref.callId.slice(5));
            };
            // A membership revocation must await this exact domain transaction.
            if (run.input.sessionContext) {
              const membership = await client.query(
                `SELECT 1 FROM sessions s JOIN session_memberships m ON m.session_id=s.id
            AND m.tenant_id=s.tenant_id WHERE s.id=$1 AND s.tenant_id=$2 AND m.principal_type='human'
            AND m.principal_id=$3 AND m.status='active' AND m.role IN ('owner','editor') FOR SHARE OF s,m`,
                [run.input.sessionContext.sessionId, run.tenantId, binding.principal.subject.id]
              );
              if (!membership.rowCount) throw new Error('session_authorization_revoked');
            }
            return permissions.withApplicationPolicyOn(
              account,
              capability,
              client,
              async () => {
                await verify();
                const result = await action();
                await verify();
                return result;
              },
              { accountId: account.accountId, itemId }
            );
          })
        );
      const invocation: AgentUse = Object.freeze({
        kind: 'agent',
        principal,
        context,
        withCommitGuard
      });
      issued.add(invocation);
      // Also recheck reads when the native tool is about to return their contents.
      await withCommitGuard(async () => {});
      return { ownerId: account.accountId, invocation };
    },
    '账号个人待办'
  );
  return { service, tools, components, provider };
}
