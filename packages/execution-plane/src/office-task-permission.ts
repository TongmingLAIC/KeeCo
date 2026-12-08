import {
  DOCUMENT_TASK_OPERATIONS,
  documentTaskOperations,
  FORMATS,
  formatForDocumentName,
  isOfficeFormat,
  OFFICE_USE_CAPABILITY,
  officeToolOperation,
  type OfficeFormat
} from '@keeco/office/task-policy';
import { z } from 'zod';
import type { TaskDraftProof } from '@keeco/contracts';
import { readSessionTaskLineage, type TaskEvidenceQuery } from './session-task-lineage.js';
import type { RunRecord, RunStore } from '@keeco/agent-runtime/portable';

/** These are native Office owner operations. Export publishes a private attachment;
 * filesystem writes, sharing and permission changes are not in this scope. */
export const PPT_TASK_OPERATIONS = [
  'create',
  'startgeneration',
  'updateoutline',
  'generatepage',
  'inspect',
  'render',
  'export',
  'transact',
  'compose',
  'undo',
  'redo'
] as const;
export const WORD_TASK_OPERATIONS = [
  'create',
  'inspect',
  'render',
  'export',
  'transact',
  'compose',
  'undo',
  'redo'
] as const;
export type OfficeTaskFormat = OfficeFormat;
export { FORMATS, isOfficeFormat };
export function officeTaskOperations(format: OfficeTaskFormat, version = 2): readonly string[] {
  if (version === 2) return documentTaskOperations(format);
  return format === 'docx' ? WORD_TASK_OPERATIONS : PPT_TASK_OPERATIONS;
}
export const officeTaskScopeSchema = z.strictObject({
  version: z.union([z.literal(1), z.literal(2)]),
  // Absent on existing grants: these retain their original PPT-only scope.
  format: z
    .custom<OfficeFormat>((value) => typeof value === 'string' && isOfficeFormat(value))
    .optional(),
  entry: z.enum(['create', 'open']).optional(),
  attachment: z.strictObject({ id: z.string(), digest: z.string() }).optional(),
  document: z
    .strictObject({
      documentId: z.string(),
      version: z.number().int().positive(),
      digest: z.string()
    })
    .optional(),
  existingDraft: z.strictObject({ documentId: z.string(), creationCallId: z.string() }).optional(),
  title: z.string(),
  expiresAt: z.string(),
  revokedAt: z.string().nullable(),
  actions: z.record(
    z.string(),
    z.strictObject({
      settingsRevision: z.number(),
      scopeDigest: z.string(),
      policyDigest: z.string()
    })
  )
});
export type OfficeTaskScope = z.infer<typeof officeTaskScopeSchema>;
export function officeArguments(args: Record<string, unknown>): Record<string, unknown> {
  const value = args.arguments;
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : args;
}
export const OFFICE_TASK_ENVELOPES = [
  OFFICE_USE_CAPABILITY,
  'collaboration.office',
  'plugin.keeco-office'
] as const;
export function officeTaskOperation(capability: string, args: Record<string, unknown> = {}) {
  const operation = OFFICE_TASK_ENVELOPES.some((id) => id === capability)
    ? args.operation
    : officeToolOperation(capability, args);
  return DOCUMENT_TASK_OPERATIONS.find((entry) => entry === operation);
}
/** Only the trusted tool owner supplies this after execution, before ledger settlement. */
export interface OfficeTaskCompletion {
  runId: string;
  callId: string;
  capability: string;
  result: Record<string, unknown>;
}
export interface OfficeTaskGrant {
  id: string;
  runId: string;
  executorKey: string;
  scope: { officeTask?: OfficeTaskScope };
  policyRevision: number;
  callId: string;
}
type Runs = Pick<RunStore, 'getRun' | 'revalidateSessionRun'>;
const object = (value: unknown): Record<string, unknown> => {
  if (typeof value === 'string') {
    try {
      return object(JSON.parse(value));
    } catch {
      return {};
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
};

/** Adapter over existing permission decisions, sealed Session admission and receipts.
 * No task registry or in-memory authorization state. */
export class OfficeTaskPermissionEvidence {
  constructor(
    private readonly query: TaskEvidenceQuery,
    private readonly runs: Runs,
    private readonly sqlite = false
  ) {}
  private decode(row: Record<string, unknown>): OfficeTaskGrant {
    return {
      id: String(row.id),
      runId: String(row.run_id),
      executorKey: String(row.executor_key),
      scope: object(row.scope),
      policyRevision: Number(row.policy_revision),
      callId: String(row.source_call_id)
    };
  }
  async grants(runId: string, executorKey: string) {
    return (
      await this.query(
        `SELECT * FROM capability_task_delegations
      WHERE run_id=$1 AND executor_key=$2 AND capability='office.create'`,
        [runId, executorKey]
      )
    ).rows.map((row) => this.decode(row));
  }
  async list(owners: { id: string; tenantId: string }[], executorKey: string | null) {
    const result: OfficeTaskGrant[] = [];
    for (const owner of owners) {
      const rows = (
        await this.query(
          `SELECT d.* FROM capability_task_delegations d JOIN agent_runs r ON r.id=d.run_id
        WHERE r.tenant_id=$1 AND (CAST($2 AS TEXT) IS NULL OR d.executor_key=$2) AND d.capability='office.create'`,
          [owner.tenantId, executorKey]
        )
      ).rows;
      for (const row of rows) {
        const grant = this.decode(row);
        const run = await this.runs.getRun(grant.runId);
        if (grant.scope.officeTask && run?.input.principal?.subject.id === owner.id)
          result.push(grant);
      }
    }
    return result;
  }
  async revoke(id: string, owners: { id: string; tenantId: string }[]) {
    const row = (await this.query('SELECT * FROM capability_task_delegations WHERE id=$1', [id]))
      .rows[0];
    if (!row) throw new Error('authorization_not_found');
    const grant = this.decode(row),
      run = await this.runs.getRun(grant.runId);
    if (
      !grant.scope.officeTask ||
      !run ||
      !owners.some(
        (owner) => owner.tenantId === run.tenantId && owner.id === run.input.principal?.subject.id
      )
    )
      throw new Error('authorization_owner_required');
    if (grant.scope.officeTask.revokedAt) return;
    const scope = {
      ...grant.scope,
      officeTask: { ...grant.scope.officeTask, revokedAt: new Date().toISOString() }
    };
    // Compare the complete original scope: revocation cannot overwrite a concurrent new approval.
    const result = await this.query(
      `UPDATE capability_task_delegations SET scope=$2 WHERE id=$1 AND scope=$3 RETURNING id`,
      [id, JSON.stringify(scope), this.sqlite ? JSON.stringify(grant.scope) : grant.scope]
    );
    if (!result.rows.length) throw new Error('authorization_changed');
  }
  lineage(destination: RunRecord) {
    return readSessionTaskLineage(destination, this.runs, this.query, this.sqlite);
  }
  async importedDocument(grant: OfficeTaskGrant, run: RunRecord, attachmentId: unknown) {
    const scope = grant.scope.officeTask;
    if (
      typeof attachmentId !== 'string' ||
      scope?.version !== 2 ||
      scope.entry !== 'open' ||
      scope.attachment?.id !== attachmentId ||
      (await this.attachment(run, attachmentId))?.digest !== scope.attachment.digest
    )
      return null;
    const rows = (
      await this.query(
        `SELECT intent,receipt FROM agent_call_correlations
      WHERE run_id=$1 AND call_id IN ($2,$3) AND kind='tool' AND dispatch_state='completed'`,
        [grant.runId, grant.callId, `tool:${grant.callId}`]
      )
    ).rows;
    if (rows.length !== 1) return null;
    const intent = object(rows[0]!.intent),
      pin = object(intent.executionPin),
      receipt = object(rows[0]!.receipt);
    const arguments_ = {
      ...object(intent.arguments),
      ...(typeof pin.operation === 'string' ? { operation: pin.operation } : {})
    };
    const wrapped = object(receipt.result),
      result = object(wrapped.value ?? wrapped);
    return officeTaskOperation(String(pin.capability ?? ''), arguments_) === 'open' &&
      officeArguments(arguments_).attachmentId === attachmentId &&
      receipt.outcome === 'succeeded' &&
      result.format === scope.format &&
      typeof result.documentId === 'string'
      ? result.documentId
      : null;
  }

  /** Facts for the global permission policy, limited to private direct edits.
   * The resource owner verifies successful creation, identity and the live head. */
  async draftProof(
    run: RunRecord,
    capability: string,
    args: Record<string, unknown>,
    completion?: OfficeTaskCompletion
  ): Promise<TaskDraftProof | null> {
    if (!['transact', 'compose'].includes(officeTaskOperation(capability, args) ?? '')) return null;
    const controls = officeArguments(args);
    if (
      typeof controls.documentId !== 'string' ||
      typeof controls.baseDigest !== 'string' ||
      !Number.isSafeInteger(controls.baseVersion)
    )
      return null;
    const lineage = await this.lineage(run);
    // Automatic draft ownership belongs to this exact task execution.
    if (!lineage.length) return null;
    const head = await this.documentHead(run, controls.documentId);
    if (!head) return null;
    const rows = (
      await this.query(
        `SELECT call_id,intent,receipt,dispatch_state FROM agent_call_correlations
       WHERE run_id=$1 AND kind='tool'`,
        [run.id]
      )
    ).rows;
    let created: TaskDraftProof['created'] | undefined;
    const changes: TaskDraftProof['changes'] = [];
    let completed: TaskDraftProof['completion'];
    for (const row of rows) {
      const intent = object(row.intent),
        pin = object(intent.executionPin);
      const source = String(pin.capability ?? '');
      if (
        intent.notDispatched ||
        (source !== capability &&
          !(source.startsWith('office.') && capability.startsWith('office.')))
      )
        continue;
      const outer = {
        ...object(intent.arguments),
        ...(typeof pin.operation === 'string' ? { operation: pin.operation } : {})
      };
      const operation = officeTaskOperation(source, outer);
      const input = officeArguments(outer);
      const receipt = object(row.receipt);
      const inFlight =
        completion &&
        completion.runId === run.id &&
        completion.capability === capability &&
        row.dispatch_state === 'in-flight' &&
        (row.call_id === completion.callId || row.call_id === `tool:${completion.callId}`);
      if (!inFlight && (row.dispatch_state !== 'completed' || receipt.outcome !== 'succeeded'))
        continue;
      const wrapped = object(inFlight ? completion.result : receipt.result);
      const result = object(wrapped.value ?? wrapped);
      if (
        wrapped.isError === true ||
        result.documentId !== head.documentId ||
        result.format !== head.format ||
        typeof result.digest !== 'string' ||
        !Number.isSafeInteger(result.version)
      )
        continue;
      const revision = {
        version: Number(result.version),
        digest: result.digest.replace(/^sha256:/, '')
      };
      if (operation === 'create' && !inFlight && revision.version === 1) {
        if (created && created.digest !== revision.digest) return null;
        created = revision;
      } else if (
        ['transact', 'compose'].includes(operation ?? '') &&
        input.documentId === head.documentId &&
        typeof input.baseDigest === 'string' &&
        Number.isSafeInteger(input.baseVersion)
      ) {
        const change = {
          base: { version: Number(input.baseVersion), digest: input.baseDigest },
          result: revision
        };
        if (inFlight) completed = change;
        else changes.push(change);
      }
    }
    if (!created || (completion && !completed)) return null;
    return {
      resourceId: head.documentId,
      created,
      changes,
      current: { version: head.version, digest: head.digest },
      requested: { version: Number(controls.baseVersion), digest: controls.baseDigest },
      ...(completed ? { completion: completed } : {})
    };
  }

  async documentCovered(
    grant: Pick<OfficeTaskGrant, 'runId' | 'scope' | 'callId'>,
    lineage: RunRecord[],
    documentId: string,
    completion?: OfficeTaskCompletion
  ): Promise<boolean> {
    const origin = lineage.find((run) => run.id === grant.runId);
    if (!origin) return false;
    const draft = grant.scope.officeTask?.existingDraft;
    if (draft && draft.documentId !== documentId) return false;
    const format = grant.scope.officeTask?.format ?? 'pptx';
    const operations: readonly string[] = officeTaskOperations(
      format,
      grant.scope.officeTask?.version ?? 1
    );
    const scope = grant.scope.officeTask;
    const anchor = scope?.document;
    if (anchor && anchor.documentId !== documentId) return false;
    const versions = new Map<number, string>();
    if (anchor) versions.set(anchor.version, anchor.digest.replace(/^sha256:/, ''));
    let startVersion = anchor?.version ?? 1;
    let created = !!anchor;
    for (const run of lineage) {
      const rows = (
        await this.query(
          `SELECT call_id,intent,receipt FROM agent_call_correlations
        WHERE run_id=$1 AND kind='tool' AND dispatch_state='completed'`,
          [run.id]
        )
      ).rows;
      for (const row of rows) {
        const intent = object(row.intent),
          pin = object(intent.executionPin),
          receipt = object(row.receipt);
        const operation = officeTaskOperation(String(pin.capability ?? ''), {
          ...object(intent.arguments),
          ...(typeof pin.operation === 'string' ? { operation: pin.operation } : {})
        });
        if (!operation || !operations.includes(operation) || receipt.outcome !== 'succeeded')
          continue;
        const wrapped = object(receipt.result),
          result = object(wrapped.value ?? wrapped);
        if (result.documentId !== documentId || result.format !== format) continue;
        if (operation === (scope?.entry ?? 'create')) {
          if (anchor) continue;
          if (
            run.id !== grant.runId ||
            (row.call_id !== (draft?.creationCallId ?? grant.callId) &&
              row.call_id !== `tool:${draft?.creationCallId ?? grant.callId}`) ||
            (!scope?.attachment && result.version !== 1) ||
            !Number.isSafeInteger(result.version) ||
            Number(result.version) < 1
          )
            continue;
          if (
            scope?.attachment &&
            officeArguments(object(intent.arguments)).attachmentId !== scope.attachment.id
          )
            continue;
          startVersion = Number(result.version);
          created = true;
        } else if (
          ![
            'startgeneration',
            'updateoutline',
            'generatepage',
            'transact',
            'compose',
            'undo',
            'redo'
          ].includes(operation)
        )
          continue;
        if (Number(result.version) < startVersion) continue;
        if (Number.isSafeInteger(result.version) && typeof result.digest === 'string')
          versions.set(Number(result.version), result.digest.replace(/^sha256:/, ''));
      }
    }
    if (!created) return false;
    if (completion) {
      // The returned result can bridge only this in-flight mutation, never an
      // arbitrary gap or copied tool result. The durable receipt is still written
      // by the normal ledger after this post-execution authorization succeeds.
      const current = lineage[0];
      if (!current || completion.runId !== current.id) return false;
      const pending = (
        await this.query(
          `SELECT intent FROM agent_call_correlations
        WHERE run_id=$1 AND call_id IN ($2,$3) AND kind='tool' AND dispatch_state='in-flight'`,
          [current.id, completion.callId, `tool:${completion.callId}`]
        )
      ).rows;
      if (pending.length !== 1) return false;
      const intent = object(pending[0]!.intent),
        pin = object(intent.executionPin);
      const operation = officeTaskOperation(completion.capability, object(intent.arguments));
      const result = object(completion.result.value ?? completion.result);
      if (
        pin.capability !== completion.capability ||
        !operation ||
        !operations.includes(operation) ||
        ![
          'startgeneration',
          'updateoutline',
          'generatepage',
          'transact',
          'compose',
          'undo',
          'redo'
        ].includes(operation) ||
        officeArguments(object(intent.arguments)).documentId !== documentId ||
        result.documentId !== documentId ||
        result.format !== format ||
        !Number.isSafeInteger(result.version) ||
        typeof result.digest !== 'string' ||
        completion.result.isError === true
      )
        return false;
      versions.set(Number(result.version), result.digest.replace(/^sha256:/, ''));
    }
    const principal = origin.input.principal!;
    const head = (
      await this.query(
        'SELECT version,content_digest FROM document_revisions WHERE tenant_id=$1 AND owner_user_id=$2 AND document_id=$3 ORDER BY version DESC LIMIT 1',
        [origin.tenantId, principal.subject.id, documentId]
      )
    ).rows[0];
    if (!head || !Number.isSafeInteger(Number(head.version)) || Number(head.version) < 1)
      return false;
    if (Number(head.version) < startVersion) return false;
    // Any external write leaves a hole, even if a later authorized edit is the latest receipt.
    for (let version = startVersion; version <= Number(head.version); version++)
      if (!versions.has(version)) return false;
    return versions.get(Number(head.version)) === head.content_digest;
  }

  async documentHead(run: RunRecord, documentId: string) {
    if (!(await this.lineage(run)).length) return null;
    const row = (
      await this.query(
        'SELECT version,content_digest,format,source_name FROM document_revisions WHERE tenant_id=$1 AND owner_user_id=$2 AND document_id=$3 ORDER BY version DESC LIMIT 1',
        [run.tenantId, run.input.principal!.subject.id, documentId]
      )
    ).rows[0];
    if (
      !row ||
      !isOfficeFormat(String(row.format)) ||
      !Number.isSafeInteger(Number(row.version)) ||
      Number(row.version) < 1 ||
      typeof row.content_digest !== 'string'
    )
      return null;
    return {
      documentId,
      format: String(row.format) as OfficeFormat,
      version: Number(row.version),
      digest: row.content_digest,
      title: String(row.source_name || '文档')
    };
  }
  async attachment(run: RunRecord, attachmentId: string) {
    if (!run.input.principal) return null;
    const row = (
      await this.query(
        "SELECT id,name,media_type,digest FROM artifacts WHERE tenant_id=$1 AND created_by=$2 AND id=$3 AND status='available'",
        [run.tenantId, run.input.principal.subject.id, attachmentId]
      )
    ).rows[0];
    if (!row || typeof row.digest !== 'string') return null;
    const name = String(row.name);
    const format =
      formatForDocumentName(name) ??
      Object.values(FORMATS).find((f) => f.available && f.mediaType === row.media_type)?.name;
    if (!format) return null;
    return { id: attachmentId, digest: row.digest, title: name, format };
  }
}

export function officeTaskResourceKey(
  scope: { officeTask?: OfficeTaskScope | undefined },
  callId: string
) {
  const task = scope.officeTask;
  return task?.version === 2
    ? task.document
      ? 'document:' + task.document.documentId
      : 'call:' + callId
    : '';
}
