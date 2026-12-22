import {
  isBindingIntact,
  nativeToolPreparationQuery,
  PgRunStore,
  revalidateSessionRun,
  runDeadlineAt,
  toolUserArguments,
  type RunRecord
} from '@keeco/agent-runtime';
import type { NativeToolDispatchReference, NativeToolPreparationReference } from '@keeco/contracts';
import { permissionDigest } from '@keeco/plugin-permissions';
import { workManagementSpecs } from '@keeco/plugins/work-management';
import {
  isDesktopFileTool,
  localFileDefinition,
  projectFileDeclaration,
  workspaceFileDeclaration
} from '@keeco/plugins/workspace-files';
import { sessionAttachmentReader } from '@keeco/plugins/sessions';
import { gitToolDeclaration } from '@keeco/plugins/git';
import { readResourceIdentity } from '@keeco/identity';
import { directorySearchSchema } from '@keeco/plugins/directory/capabilities';
import type { Pool } from 'pg';
import { pgExecutor, pgResourceMutation, requirePgResourceResult } from '@keeco/storage';
import { personalTodoToolSchemas } from '@keeco/plugins/todos';
import { applicationDomain, workspaceProjectPermission } from './application-permission-port.js';

const scopedReaders = new Map<
  string,
  { schema: typeof sessionAttachmentReader.schema; webDomains: readonly string[] }
>([[sessionAttachmentReader.id, sessionAttachmentReader]]);

const isFileWrite = (id: string) => id === 'workspace.files.write' || id === 'project.files.write';
const fileDeclaration = (id: string) => workspaceFileDeclaration(id) ?? projectFileDeclaration(id);

function webToolSchema(capability: string) {
  if (capability === localFileDefinition.id || isDesktopFileTool(capability)) return;
  const file = fileDeclaration(capability);
  // The web mutation adapter currently implements only the fenced single-file write.
  if (file?.resourcePermission === 'projects.files.read' || isFileWrite(capability))
    return file?.schema;
  const git = gitToolDeclaration(capability);
  if (git?.sideEffect === 'none') return git.schema;
  const reader = scopedReaders.get(capability);
  if (reader) return reader.schema;
  if (Object.hasOwn(personalTodoToolSchemas, capability))
    return personalTodoToolSchemas[capability as keyof typeof personalTodoToolSchemas];
  return capability === 'organization.people.search' || capability === 'organization.teams.search'
    ? directorySearchSchema
    : workManagementSpecs.find(
        (operation) => operation.id.startsWith('project.') && operation.id === capability
      )?.schema;
}

export function isWebApplicationTool(capability: string) {
  return webToolSchema(capability) !== undefined;
}

/** Every required host plugin must still be installed for this account. */
export async function webApplicationMode(pool: Pool, run: RunRecord, capability: string) {
  if (!webToolSchema(capability)) return undefined;
  const auth = run.input.principal?.accountAuthentication;
  if (auth?.kind !== 'account-session') return 'deny';
  const domain = applicationDomain(capability);
  if (!domain) return 'deny';
  const domains = new Set(scopedReaders.get(capability)?.webDomains);
  // The host authorizes core file access. Only installed plugins have lifecycle state to check.
  if (domain !== 'files') domains.add(domain);
  if (capability.startsWith('project.')) domains.add('sessions');
  if (workspaceProjectPermission(capability)) domains.add('projects');
  if (Object.hasOwn(personalTodoToolSchemas, capability)) {
    const pin = run.binding?.tools.find((tool) => tool.capability === capability)?.component;
    if (!pin || pin.packageKey !== '@keeco/plugins/todos') return 'deny';
  }
  const rows = await pgExecutor(pool).query<{ available: boolean }>(
    `SELECT NOT EXISTS (
       SELECT 1 FROM unnest($2::text[]) AS domain(name)
       WHERE NOT EXISTS (SELECT 1 FROM plugin_standard_revisions r
         JOIN plugin_installations i ON i.package_id=r.id AND i.tenant_id=r.tenant_id
         WHERE r.record->'owner'->>'kind'='account' AND r.record->'owner'->>'id'=$1
           AND EXISTS (SELECT 1 FROM identity_accounts a JOIN identity_users u ON u.id=a.owner_user_id
             WHERE a.id=$1 AND a.status='active' AND u.status='active' AND i.scope_kind='user'
               AND i.scope_id=u.id AND i.tenant_id=u.tenant_id)
           AND r.record->>'packageKey'='@keeco/plugins/'||domain.name
           AND i.desired_state='enabled' AND i.observed_state IN ('active','partially_active'))
     ) AS available`,
    [auth.accountId, [...domains]]
  );
  return rows.rows[0]?.available ? 'allow' : 'deny';
}

type Check = { run: RunRecord; capability: string; args: Record<string, unknown> } & (
  { preparation: NativeToolPreparationReference } | { callId: string }
);

/** Web project management and enterprise directory operations use the server session
 * ledger. Only its original, live call can provide a declaration for this resource owner. */
export async function webApplicationCall(pool: Pool, check: Check): Promise<boolean> {
  const { run, capability, args } = check;
  const schema = webToolSchema(capability);
  if (!schema) return false;
  const runs = new PgRunStore(pool);
  const live = await runs.getRun(run.id);
  const principal = live?.input.principal;
  const auth = principal?.accountAuthentication;
  const workspace = workspaceProjectPermission(capability) || fileDeclaration(capability);
  if (
    !live?.binding ||
    !isBindingIntact(live.binding) ||
    !principal ||
    auth?.kind !== 'account-session' ||
    principal.subject.kind !== 'user' ||
    principal.delegatedBy ||
    principal.peerAccess ||
    principal.tenantId !== live.tenantId ||
    principal.workspaceId !== live.workspaceId ||
    live.status !== 'running' ||
    (isFileWrite(capability) && live.executionKind !== 'harness') ||
    live.barrier.active ||
    live.leaseGeneration !== run.leaseGeneration ||
    live.binding.closureDigest !== run.binding?.closureDigest ||
    permissionDigest(principal) !== permissionDigest(live.binding.principal) ||
    !((runDeadlineAt(live) ?? Infinity) > Date.now()) ||
    (workspace && !live.input.sessionContext?.sessionId) ||
    !(
      await revalidateSessionRun(
        pool,
        run.id,
        workspace ? live.input.sessionContext?.sessionId : undefined
      )
    ).ok
  )
    return false;
  const pin = live.binding.tools.find((entry) => entry.capability === capability);
  if (!pin || pin.plugin || pin.connector || pin.workflow || pin.capabilityVersion !== '1.0.0')
    return false;

  if (
    !(await readResourceIdentity(pgExecutor(pool), {
      account: auth,
      user: { id: principal.subject.id, tenantId: live.tenantId }
    }))
  )
    return false;
  const mode = await webApplicationMode(pool, live, capability);
  if (mode === 'deny') return false;

  if ('preparation' in check) {
    const ref = check.preparation;
    if (
      ref.kind !== 'native-tool-preparation' ||
      ref.runId !== live.id ||
      ref.bindingDigest !== live.binding.closureDigest ||
      ref.generation !== live.leaseGeneration ||
      !ref.callId.startsWith('tool:') ||
      !schema.safeParse(args).success
    )
      return false;
    const query = nativeToolPreparationQuery(ref, false);
    return (await pgExecutor(pool).query(query.sql, query.params)).rowCount === 1;
  }
  let original: Record<string, unknown>;
  if (live.executionKind === 'harness') {
    const id = check.callId.startsWith('tool:') ? check.callId : 'tool:' + check.callId;
    const mapping = await pgExecutor(pool).query(
      `SELECT m.runtime_session_id,m.writer_fence,c.attempt_id FROM agent_session_mappings m
       JOIN agent_call_correlations c ON c.run_id=m.run_id AND c.writer_fence=m.writer_fence
       WHERE m.run_id=$1 AND c.call_id=$2 AND m.released_at IS NULL`,
      [live.id, id]
    );
    if (mapping.rowCount !== 1) return false;
    const row = mapping.rows[0];
    const receipt = await runs.readNativeToolDispatch({
      kind: 'native-tool',
      runId: live.id,
      callId: id,
      attemptId: row.attempt_id,
      runtimeSessionId: row.runtime_session_id,
      writerFence: row.writer_fence,
      bindingDigest: live.binding.closureDigest,
      generation: live.leaseGeneration
    });
    if (!receipt || receipt.capabilityId !== capability) return false;
    original = receipt.arguments;
  } else {
    const call = await pgExecutor(pool).query(
      `SELECT c.input,a.id FROM agent_calls c JOIN agent_attempts a ON a.call_id=c.id AND a.run_id=c.run_id
       JOIN agent_runs r ON r.id=c.run_id WHERE c.run_id=$1 AND c.id=$2 AND c.kind='tool'
       AND c.capability_id=$3 AND c.capability_version=$4 AND a.target_id='native-agent-tools'
       AND a.status='in-flight' AND keeco_owns_execution(r.execution_scope)`,
      [live.id, check.callId, capability, pin.capabilityVersion]
    );
    if (
      call.rowCount !== 1 ||
      !(await runs.isDispatchCurrent({
        runId: live.id,
        callId: check.callId,
        attemptId: call.rows[0].id,
        generation: live.leaseGeneration,
        bindingDigest: live.binding.closureDigest
      }))
    )
      return false;
    original = toolUserArguments(call.rows[0].input);
  }
  const declared = schema.safeParse(original);
  const actual = schema.safeParse(args);
  return (
    declared.success &&
    actual.success &&
    permissionDigest(declared.data) === permissionDigest(actual.data)
  );
}

/** The resource mutation and these locks share the project store transaction.
 * The supplied fence belongs to the worker that actually entered the tool. */
export async function withWebProjectFileWrite<T>(
  pool: Pool,
  ref: NativeToolDispatchReference,
  actor: { tenantId: string; userId: string },
  sessionId: string,
  args: Record<string, unknown>,
  save: () => Promise<T>
): Promise<T> {
  const runs = new PgRunStore(pool);
  const capability = (await runs.readNativeToolDispatch(ref))?.capabilityId;
  if (!capability || !isFileWrite(capability)) throw new Error('project_write_dispatch_invalid');
  return pgResourceMutation(pool, capability, ref, async (db) => {
    const run = await runs.getRun(ref.runId);
    const auth = run?.input.principal?.accountAuthentication;
    if (
      !run ||
      auth?.kind !== 'account-session' ||
      run.input.principal?.subject.id !== actor.userId ||
      run.tenantId !== actor.tenantId ||
      run.input.sessionContext?.sessionId !== sessionId
    )
      throw new Error('project_write_principal_invalid');
    if (
      !(await readResourceIdentity(
        db,
        { account: auth, user: { id: actor.userId, tenantId: actor.tenantId } },
        true
      ))
    )
      throw new Error('project_write_principal_invalid');
    await db.query(
      `SELECT s.id FROM sessions s JOIN session_memberships m ON m.session_id=s.id
      WHERE s.id=$1 AND s.tenant_id=$2 AND m.principal_type='human' AND m.principal_id=$3
      FOR SHARE OF s,m`,
      [sessionId, actor.tenantId, actor.userId]
    );
    await db.query('SELECT tenant_id FROM plugin_standard_tenants WHERE tenant_id=$1 FOR SHARE', [
      actor.tenantId
    ]);
    const original = await runs.readNativeToolDispatch(ref, true);
    if (
      original?.capabilityId !== capability ||
      permissionDigest(original.arguments) !== permissionDigest(args)
    )
      throw new Error('project_write_dispatch_invalid');
    if (original.resourceCommit === 'pg-atomic-v1') requirePgResourceResult();
    const callId = ref.callId.slice('tool:'.length);
    if (
      !(await webApplicationCall(pool, {
        run,
        capability,
        args,
        callId
      }))
    )
      throw new Error('project_write_authorization_revoked');
    const result = await save();
    if (!(await runs.readNativeToolDispatch(ref)))
      throw new Error('project_write_dispatch_invalid');
    return result;
  });
}
