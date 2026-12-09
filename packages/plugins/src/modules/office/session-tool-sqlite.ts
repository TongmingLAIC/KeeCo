import { LocalRunLedger } from '@keeco/plugin-platform/portable';
import { z } from 'zod';
import { sqliteEngine, type SqliteDriverPort as SqliteDatabase } from '@keeco/storage/driver';
import type { BuiltinToolContribution } from '../types.js';
import { authorizeOfficeUse, createOfficeUseTarget } from './session-tool.js';
import { OFFICE_USE_CAPABILITY } from '@keeco/office/task-policy';
import { officeOperationActivities } from './session-activity.js';
import type { ApplicationInvocation, NativeToolDispatchReference } from '@keeco/contracts';

export function createSqliteOfficeUseAuthorizer(
  db: SqliteDatabase
): (input: Parameters<typeof authorizeOfficeUse>[1]) => ReturnType<typeof authorizeOfficeUse> {
  const engine = sqliteEngine(db);
  return (invocation) => authorizeOfficeUse(engine, invocation);
}

/** SQLite reads the same sealed input and live Session membership as PG. */
export function createSqliteOfficeUseTool(
  db: SqliteDatabase,
  invoke: Parameters<typeof createOfficeUseTarget>[0]['invoke'],
  applicationAuthorize?: (
    run: Parameters<BuiltinToolContribution['run']>[1],
    capability: string,
    args: Record<string, unknown>,
    native: NativeToolDispatchReference | undefined
  ) => Promise<Extract<ApplicationInvocation, { kind: 'agent' }>>
): BuiltinToolContribution {
  const committedEdits = (runId: string) =>
    new LocalRunLedger(sqliteEngine(db)).loadCorrelations(runId);
  const target = createOfficeUseTarget({
    invoke,
    committedEdits,
    authorize: createSqliteOfficeUseAuthorizer(db)
  });
  const capability = target.describeCapability!(OFFICE_USE_CAPABILITY)!;
  // Preserve the shared target's operation and argument contract. A generic
  // record hides formats, required fields and examples from native model calls.
  const schema = z.fromJSONSchema(capability.inputSchema!);
  if (!(schema instanceof z.ZodObject)) throw new Error('office_input_schema_invalid');
  return {
    operationActivities: officeOperationActivities,
    id: capability.id,
    sessionDocumentReferences: true,
    description: capability.description!,
    ...(capability.executionTimeoutMs !== undefined
      ? { executionTimeoutMs: capability.executionTimeoutMs }
      : {}),
    schema,
    sideEffect: 'idempotent',
    async run(input, run, signal, dispatch) {
      const p = run.binding?.principal;
      const tool = run.binding?.tools.find((t) => t.capability === OFFICE_USE_CAPABILITY);
      if (!p || p.subject.kind !== 'user' || !tool || !dispatch)
        throw new Error('office_invocation_unsealed');
      // NativeAgentTools has already checked this durable run/binding and live
      // membership. Adapt those trusted facts to the shared Office target.
      const application = await applicationAuthorize?.(
        run,
        OFFICE_USE_CAPABILITY,
        input,
        dispatch.native
      );
      const actualTarget = application
        ? createOfficeUseTarget({
            committedEdits,
            authorize: createSqliteOfficeUseAuthorizer(db),
            invoke: (context, operation, body, key, report) =>
              invoke(
                { ...context, application, applicationArguments: input },
                operation,
                body,
                key,
                report
              )
          })
        : target;
      const result = await actualTarget.execute(
        {
          callId: dispatch.callId,
          attemptId: run.id,
          leaseGeneration: run.leaseGeneration,
          capabilityId: OFFICE_USE_CAPABILITY,
          capabilityVersion: '1.0.0',
          input: {
            ...input,
            invocation: {
              runId: run.id,
              callId: dispatch.callId,
              attemptId: run.id,
              generation: run.leaseGeneration,
              principal: {
                tenantId: p.tenantId,
                workspaceId: run.workspaceId,
                subjectId: p.subject.id,
                subjectKind: p.subject.kind
              },
              tool
            }
          },
          idempotencyKey: `office:${run.id}:${dispatch.callId}`,
          deadlineMs: 30000,
          authorization: {
            tenantId: p.tenantId,
            workspaceId: run.workspaceId,
            subject: p.subject.id,
            grants: []
          },
          target: { id: target.id, kind: target.kind }
        },
        signal ? { signal } : undefined
      );
      if (result.outcome !== 'succeeded')
        throw new Error(result.error?.message ?? 'office_call_failed');
      return result.output as Record<string, unknown>;
    }
  };
}
