import { isDeepStrictEqual } from 'node:util';
import type { WorkingRunIdentity } from '@keeco/agent-runtime';
import {
  StorageEngineError,
  type CommitFence,
  type EngineValue,
  type GuardStatement,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage';

/** The last use of each resource by the calls of one Run, newest first. */
export interface WorkingResources {
  /** How many there are; `resources` holds no more than the query asked for. */
  totalResources: number;
  resources: {
    callId: string;
    operation: string;
    id: string;
    version: string | null;
    digest: string | null;
    recordedAt: string;
  }[];
}

/** Which of the recorded uses an owner works with. */
export interface WorkingResourceQuery {
  readonly kind: string;
  readonly operations: readonly string[];
  readonly limit: number;
  /** Whether a Run that holds this tool can have used one of them. */
  bound(tool: string): boolean;
}

export interface WorkingResourcePorts {
  /** The owner's permission decision: null refuses, and a selection grant narrows the Run. */
  readonly authorize: (invocation: {
    runId: string;
    principal: { tenantId: string; workspaceId: string; subjectId: string; subjectKind: 'user' };
  }) => Promise<readonly unknown[] | null>;
  /** The host's read authority over a non-empty projection and its transaction. */
  readonly access?: <T>(
    owner: { tenantId: string; userId: string },
    operation: 'read',
    validate: () => Promise<void>,
    action: () => Promise<T>
  ) => Promise<T>;
  /** Keeps the projection's guards on everything the host's read interval commits afterwards. */
  readonly fence?: CommitFence;
  /** The host's read interval; it fails unless the guards enrolled in it still hold at its end. */
  readonly consume?: <T>(task: () => Promise<T>) => Promise<T>;
}

const denied = () => new Error('working_resources_access_denied');

const parsed = (value: EngineValue | undefined): unknown =>
  typeof value === 'string' ? (JSON.parse(value) as unknown) : null;

const property = (value: unknown, key: string): unknown =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key]
    : undefined;

async function hold(tx: StorageTransaction, guards: readonly GuardStatement[]) {
  try {
    return await tx.guard(guards);
  } catch (error) {
    if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
      throw denied();
    throw error;
  }
}

/** Reads references only: what a call was asked and what it returned never cross this port. */
export function workingResourceSource(
  engine: StorageEngine,
  query: WorkingResourceQuery,
  ports: WorkingResourcePorts
) {
  const consume = ports.consume ?? (<T>(task: () => Promise<T>) => task());
  const recorded = `SELECT call_id, operation, resource_id, version, digest, recorded_at,
      count(*) OVER () AS total
    FROM (SELECT call_id, operation, resource_id, version, digest, recorded_at,
        row_number() OVER (PARTITION BY resource_id ORDER BY recorded_at DESC, call_id DESC)
          AS position
      FROM agent_call_resources WHERE run_id = ? AND kind = ?
        AND operation IN (${query.operations.map(() => '?').join(', ')})) ranked
    WHERE position = 1 ORDER BY recorded_at DESC, call_id DESC LIMIT ?`;
  return {
    /** null means unsupported or unbound, not an assertion that the task has no resources. */
    async read(run: WorkingRunIdentity, signal?: AbortSignal): Promise<WorkingResources | null> {
      signal?.throwIfAborted();
      const expected = structuredClone(run);
      const principal = expected.input.principal;
      const sessionId = expected.input.sessionContext?.sessionId;
      if (principal?.subject.kind !== 'user' || !sessionId) return null;
      if (!isDeepStrictEqual(principal, run.binding?.principal)) throw denied();
      const stored = (
        await engine.query(
          'SELECT binding FROM agent_runs WHERE id = ? AND tenant_id = ? AND workspace_id = ?',
          [run.id, run.tenantId, run.workspaceId]
        )
      ).rows[0];
      if (!stored) return null;
      const binding = parsed(stored['binding']);
      const tools = property(binding, 'tools');
      if (
        !Array.isArray(tools) ||
        !tools.some((tool) => query.bound(String(property(tool, 'capability'))))
      )
        return null;
      const invocation = {
        runId: run.id,
        principal: {
          tenantId: run.tenantId,
          workspaceId: run.workspaceId,
          subjectId: principal.subject.id,
          subjectKind: 'user' as const
        }
      };
      const scopes = await ports.authorize(invocation);
      if (!scopes) throw denied();
      // A selection grant does not authorize exposing whole-resource metadata.
      if (scopes.length) return null;
      const validate = async () => {
        signal?.throwIfAborted();
        if (
          !isDeepStrictEqual(run, expected) ||
          !isDeepStrictEqual(await ports.authorize(invocation), scopes)
        )
          throw denied();
        signal?.throwIfAborted();
      };
      // The Run row is held as read, binding included, so the JSON checks below
      // stay true until the projection's transaction ends.
      const guards: GuardStatement[] = [
        {
          sql: `SELECT id FROM agent_runs WHERE id = ? AND tenant_id = ?
            AND workspace_id = ? AND status = 'running' AND session_id = ? AND binding = ?`,
          params: [run.id, run.tenantId, run.workspaceId, sessionId, stored['binding']!],
          expectRows: 1
        },
        {
          sql: `SELECT id FROM session_memberships WHERE tenant_id = ? AND session_id = ?
            AND principal_type = 'human' AND principal_id = ? AND status = 'active'`,
          params: [run.tenantId, sessionId, principal.subject.id],
          expectRows: 1
        }
      ];
      const projection = () =>
        engine.transact(async (tx): Promise<WorkingResources> => {
          await hold(tx, guards);
          if (!isDeepStrictEqual(property(binding, 'principal'), principal)) throw denied();
          const { rows } = await tx.query(recorded, [
            run.id,
            query.kind,
            ...query.operations,
            query.limit
          ]);
          return {
            totalResources: Number(rows[0]?.['total'] ?? 0),
            resources: rows.map((item) => ({
              callId: String(item['call_id']),
              operation: String(item['operation']),
              id: String(item['resource_id']),
              version: item['version'] == null ? null : String(item['version']),
              digest: item['digest'] == null ? null : String(item['digest']),
              recordedAt: new Date(String(item['recorded_at'])).toISOString()
            }))
          };
        });
      const project = async () => {
        await validate();
        const facts = await (ports.fence ? ports.fence(guards, projection) : projection());
        await validate();
        return facts;
      };
      const facts = await consume(async () => {
        const facts = await project();
        return facts.resources.length && ports.access
          ? ports.access(
              { tenantId: run.tenantId, userId: principal.subject.id },
              'read',
              validate,
              project
            )
          : facts;
      });
      signal?.throwIfAborted();
      if (!isDeepStrictEqual(run, expected)) throw denied();
      return facts;
    }
  };
}
