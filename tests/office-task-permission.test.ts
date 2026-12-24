import { DOCUMENT_TASK_OPERATIONS, FORMATS, type OfficeFormat } from '@keeco/office/task-policy';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import type { RunRecord } from '@keeco/agent-runtime';
import {
  CapabilityPermissions,
  NativeAgentTools,
  scopeCovers,
  permissionDigest,
  createRunToolApprovalPolicy,
  createSessionApprovalPolicy,
  type CapabilityPermissionStorage
} from '@keeco/execution-plane';
import {
  OfficeTaskPermissionEvidence,
  PPT_TASK_OPERATIONS,
  WORD_TASK_OPERATIONS
} from '../packages/execution-plane/dist/office-task-permission.js';
import { permissionControl } from './helpers/permission-policy.js';

// No model adapter: these tests exercise authorization over synthetic ledger facts only.
describe.each(Object.keys(FORMATS) as OfficeFormat[])('%s task scope boundaries', (format) => {
  const writeOperation =
    format === 'pptx' ? 'generatepage' : format === 'docx' ? 'compose' : 'transact';
  const firstWriteOperation = format === 'pptx' ? 'startgeneration' : 'transact';
  let db: DatabaseSync;
  let directory: string;
  let mandatory: boolean;
  let accountAllowed: boolean;
  let permissions: CapabilityPermissions;
  let evidence: OfficeTaskPermissionEvidence;
  let runs: Map<string, RunRecord>;
  let root: RunRecord;
  let settings: Map<string, { revision: number; mode: 'deny' | 'unset' }>;
  let valid: boolean;
  let grantId: string;
  let documentId: string;
  let attachmentId: string;
  let catalogue: {
    id: string;
    title: string;
    domain: string;
    capability: string;
    schema: Record<string, unknown>;
    registered: boolean;
    sideEffect: 'idempotent';
  }[];
  const query = async (sql: string, params: unknown[]) => {
    const values: (string | number | null)[] = [];
    const normalized = sql.replace(/\$(\d+)/g, (_, index: string) => {
      values.push(params[Number(index) - 1] as string | number | null);
      return '?';
    });
    return { rows: db.prepare(normalized).all(...values) as Record<string, unknown>[] };
  };
  const source = {
    getRun: async (id: string) => runs.get(id) ?? null,
    revalidateSessionRun: async () =>
      valid ? { ok: true as const } : { ok: false as const, reason: 'revoked', message: 'revoked' }
  };
  const receipt = (
    run: RunRecord,
    callId: string,
    operation: string,
    version: number,
    id = documentId
  ) => {
    db.prepare('INSERT INTO agent_call_correlations VALUES(?,?,?,?,?,?)').run(
      run.id,
      callId,
      'tool',
      'completed',
      JSON.stringify({
        executionPin: { capability: `office.${operation}` },
        arguments: { arguments: { attachmentId } }
      }),
      JSON.stringify({
        outcome: 'succeeded',
        result: { value: { documentId: id, version, digest: `digest${version}`, format } }
      })
    );
  };
  const allows = (run = root, id = documentId, operation = writeOperation) =>
    permissions.officeTaskAllows(run, `office.${operation}`, { arguments: { documentId: id } });
  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'keeco-ppt-scope-'));
    db = new DatabaseSync(join(directory, 'scope.sqlite'));
    mandatory = false;
    db.exec(`CREATE TABLE capability_task_delegations(id TEXT,run_id TEXT,executor_key TEXT,capability TEXT,scope TEXT,policy_revision INT,source_call_id TEXT);
      CREATE TABLE agent_runs(id TEXT,tenant_id TEXT);
      CREATE TABLE agent_call_correlations(run_id TEXT,call_id TEXT,kind TEXT,dispatch_state TEXT,intent TEXT,receipt TEXT);
      CREATE TABLE document_revisions(tenant_id TEXT,owner_user_id TEXT,document_id TEXT,version INT,content_digest TEXT,format TEXT,source_name TEXT);
      CREATE TABLE artifacts(id TEXT,tenant_id TEXT,created_by TEXT,status TEXT,name TEXT,media_type TEXT,digest TEXT);
      CREATE TABLE session_inputs(id TEXT,session_id TEXT,tenant_id TEXT,actor_type TEXT,actor_id TEXT,content TEXT,authority_ceiling TEXT,claim TEXT,input_seq INT);
      CREATE TABLE session_questions(session_id TEXT,tenant_id TEXT,question_id TEXT,asked_by_run TEXT,status TEXT,follow_up_requested INT,source_input_seq INT,follow_up_input_id TEXT);`);
    valid = true;
    settings = new Map();
    documentId = newEntityId();
    attachmentId = newEntityId();
    grantId = newEntityId();
    const user = newEntityId(),
      tenant = newEntityId(),
      session = newEntityId();
    root = {
      id: newEntityId(),
      tenantId: tenant,
      workspaceId: 'default',
      status: 'running',
      barrier: { active: false },
      binding: null,
      approvalPolicy: { mode: 'on_demand', revision: 1 },
      sessionStopEpoch: 0,
      createdAt: new Date(),
      input: {
        principal: {
          tenantId: tenant,
          workspaceId: 'default',
          subject: { kind: 'user', id: user },
          source: 'http-session',
          delegatedBy: null
        },
        sessionContext: { sessionId: session, sourceInputSeq: 1, answeringInputSeq: 1 },
        tools: [],
        prompt: 'create one PPT'
      }
    } as unknown as RunRecord;
    runs = new Map([[root.id, root]]);
    evidence = new OfficeTaskPermissionEvidence(query, source, true);
    catalogue = DOCUMENT_TASK_OPERATIONS.map((op) => ({
      id: `office.${op}`,
      title: op,
      domain: '办公文档',
      capability: `office.${op}`,
      schema: { type: 'object' },
      registered: true,
      sideEffect: 'idempotent'
    }));
    catalogue.push({
      id: 'office.use',
      title: 'Office',
      domain: '办公文档',
      capability: 'office.use',
      schema: { type: 'object' },
      registered: true,
      sideEffect: 'idempotent'
    });
    root.binding = {
      principal: root.input.principal,
      tools: catalogue.map((tool) => ({ capability: tool.capability, operations: [] }))
    } as unknown as RunRecord['binding'];
    accountAllowed = false;
    const storage = {
      officeTasks: evidence,
      getRun: source.getRun,
      identity: async () => ({
        accountId: user,
        contexts: [
          {
            id: user,
            tenantId: tenant,
            kind: mandatory ? 'organization' : 'personal',
            state: 'active',
            name: '个人'
          }
        ]
      }),
      resourceAccess: async (_ids: string[]) =>
        mandatory
          ? _ids.map((capability) => ({
              capability,
              tenantId: tenant,
              requiresConfirmation: true
            }))
          : [],
      settings: async (_account: string, ids: string[]) =>
        ids
          .filter((id) => accountAllowed || settings.has(id))
          .map((id) => ({
            capability: id,
            enabled: accountAllowed,
            revision: 0,
            mode: accountAllowed ? 'allow' : 'unset',
            ...settings.get(id),
            authorization_scope: accountAllowed
              ? { contextIds: [user], definitionDigest: permissionDigest({ type: 'object' }) }
              : null
          })),
      approvedCall: async (_runId: string, callId: string) =>
        callId === 'create-call'
          ? {
              tool: format === 'pdf' ? 'office.open' : 'office.create',
              args: {
                arguments: format === 'pdf' ? { attachmentId } : { format, title: 'Scope test' }
              },
              decidedBy: user
            }
          : callId === 'existing-write'
            ? { tool: 'office.transact', args: { arguments: { documentId } }, decidedBy: user }
            : null,
      taskGrant: async () => null
    } as unknown as CapabilityPermissionStorage;
    permissions = new CapabilityPermissions(storage, () => catalogue);
    db.prepare('INSERT INTO artifacts VALUES(?,?,?,?,?,?,?)').run(
      attachmentId,
      tenant,
      user,
      'available',
      'Scope test' + FORMATS[format].extension,
      FORMATS[format].mediaType,
      'attachment-digest'
    );
    const offer = await permissions.offer(
      root,
      format === 'pdf' ? 'office.open' : 'office.create',
      {
        arguments: format === 'pdf' ? { attachmentId } : { format, title: 'Scope test' }
      }
    );
    expect(offer?.taskScope).toBeDefined();
    db.prepare('INSERT INTO capability_task_delegations VALUES(?,?,?,?,?,?,?)').run(
      grantId,
      root.id,
      offer!.executorKey,
      'office.create',
      JSON.stringify(offer!.scope),
      1,
      'create-call'
    );
    db.prepare('INSERT INTO agent_runs VALUES(?,?)').run(root.id, tenant);
    receipt(root, 'tool:create-call', format === 'pdf' ? 'open' : 'create', 1);
    db.prepare('INSERT INTO document_revisions VALUES(?,?,?,?,?,?,?)').run(
      tenant,
      user,
      documentId,
      1,
      'digest1',
      format,
      'Scope test' + FORMATS[format].extension
    );
  });
  afterEach(() => {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  it('covers only the created document and its uninterrupted write versions', async () => {
    expect(await allows()).toBe(true);
    receipt(root, 'outline', firstWriteOperation, 2);
    receipt(root, 'page', writeOperation, 3);
    db.exec("UPDATE document_revisions SET version=3,content_digest='digest3'");
    expect(await allows()).toBe(true);
    expect(await allows(root, newEntityId())).toBe(false);
    expect(await allows(root, documentId, 'create')).toBe(false);
    expect(await allows(root, documentId, 'open')).toBe(false);
    expect(await allows(root, documentId, 'share')).toBe(false);
    expect(await permissions.officeTaskAllows(root, 'files.write', { documentId })).toBe(false);
    receipt(root, 'later-edit', 'transact', 5);
    db.exec("UPDATE document_revisions SET version=5,content_digest='digest5'");
    expect(await allows()).toBe(false); // version 4 came from outside this grant
  });
  it('keeps legacy PPT grants restricted to their original format and operations', async () => {
    const row = db.prepare('SELECT scope FROM capability_task_delegations').get()!;
    const scope = JSON.parse(String(row.scope));
    scope.officeTask.version = 1;
    delete scope.officeTask.format;
    delete scope.officeTask.entry;
    delete scope.officeTask.attachment;
    scope.officeTask.actions = Object.fromEntries(
      Object.entries(scope.officeTask.actions).filter(
        ([id]) => id === 'office.use' || PPT_TASK_OPERATIONS.some((op) => id === 'office.' + op)
      )
    );
    db.prepare('UPDATE capability_task_delegations SET scope=?').run(JSON.stringify(scope));
    expect(await allows()).toBe(format === 'pptx');
  });
  it('preserves existing Word v1 consent without widening it to other formats', async () => {
    const scope = JSON.parse(
      String(db.prepare('SELECT scope FROM capability_task_delegations').get()!.scope)
    );
    scope.officeTask.version = 1;
    scope.officeTask.format = 'docx';
    delete scope.officeTask.entry;
    delete scope.officeTask.attachment;
    scope.officeTask.actions = Object.fromEntries(
      Object.entries(scope.officeTask.actions).filter(
        ([id]) => id === 'office.use' || WORD_TASK_OPERATIONS.some((op) => id === 'office.' + op)
      )
    );
    db.prepare('UPDATE capability_task_delegations SET scope=?').run(JSON.stringify(scope));
    expect(await allows()).toBe(format === 'docx');
  });
  it('binds imported attachments using the shared format aliases and owner metadata', async () => {
    const filename = format === 'code' ? 'result.ts' : 'source' + FORMATS[format].extension;
    db.prepare('UPDATE artifacts SET name=?').run(filename);
    const offer = await permissions.offer(root, 'office.open', { arguments: { attachmentId } });
    expect(offer?.scope).toMatchObject({
      officeTask: {
        version: 2,
        format,
        entry: 'open',
        attachment: { id: attachmentId, digest: 'attachment-digest' }
      }
    });
    db.prepare('UPDATE artifacts SET created_by=?').run(newEntityId());
    expect(
      (await permissions.offer(root, 'office.open', { arguments: { attachmentId } }))?.taskScope
    ).toBeUndefined();
  });
  it('rejects the original import decision if its attachment changes after approval', async () => {
    if (format !== 'pdf') return;
    accountAllowed = true;
    const args = { arguments: { attachmentId } };
    await expect(
      permissions.assertCall(root, 'office.open', args, 'create-call')
    ).resolves.toBeDefined();
    db.exec("UPDATE artifacts SET digest='changed'");
    await expect(permissions.assertCall(root, 'office.open', args, 'create-call')).rejects.toThrow(
      'capability_permission_denied'
    );
  });
  it('rejects a previously approved existing-document call after an external revision', async () => {
    db.exec('DELETE FROM capability_task_delegations');
    const args = { arguments: { documentId } };
    accountAllowed = true;
    const offer = (await permissions.offer(root, 'office.transact', args))!;
    db.prepare('INSERT INTO capability_task_delegations VALUES(?,?,?,?,?,?,?)').run(
      grantId,
      root.id,
      offer.executorKey,
      'office.create',
      JSON.stringify(offer.scope),
      1,
      'existing-write'
    );
    await expect(
      permissions.assertCall(root, 'office.transact', args, 'existing-write')
    ).resolves.toBeDefined();
    db.exec("UPDATE document_revisions SET version=2,content_digest='external-change'");
    await expect(
      permissions.assertCall(root, 'office.transact', args, 'existing-write')
    ).rejects.toThrow('capability_permission_denied');
  });
  it('keeps separate writes, inspection and export under the same document decision', async () => {
    for (let version = 2; version <= 4; version++) {
      expect(await allows(root, documentId, firstWriteOperation)).toBe(true);
      receipt(root, `section-${version}`, firstWriteOperation, version);
      db.prepare('UPDATE document_revisions SET version=?,content_digest=?').run(
        version,
        `digest${version}`
      );
    }
    for (const operation of ['inspect', 'render', 'export', 'transact', 'undo']) {
      expect(await allows(root, documentId, operation)).toBe(true);
      expect(await allows(root, newEntityId(), operation)).toBe(false);
    }
  });
  it('ignores legacy generation settings for every document scope', async () => {
    settings.set('office.generatepage', { revision: 1, mode: 'deny' });
    const offer = await permissions.offer(root, 'office.create', { arguments: { format } });
    expect(!!offer?.taskScope).toBe(format !== 'pdf');
    expect(await allows()).toBe(true);
  });
  it('offers explicit task consent for an owned document, never grants it silently', async () => {
    db.exec('DELETE FROM capability_task_delegations');
    const args = { arguments: { documentId } };
    const offer = (await permissions.offer(root, 'office.transact', args))!;
    expect(!!offer.taskScope).toBe(true);
    expect(await allows()).toBe(false);
    expect(offer.scope).toMatchObject({
      officeTask: { version: 2, document: { documentId, version: 1, digest: 'digest1' } }
    });
    expect(
      (
        await permissions.offer(root, 'office.transact', {
          arguments: { documentId: newEntityId() }
        })
      )?.taskScope
    ).toBeUndefined();
    db.prepare('INSERT INTO capability_task_delegations VALUES(?,?,?,?,?,?,?)').run(
      grantId,
      root.id,
      offer.executorKey,
      'office.create',
      JSON.stringify(offer.scope),
      1,
      'write-call'
    );
    expect(await allows()).toBe(true);
    db.prepare('INSERT INTO agent_call_correlations VALUES(?,?,?,?,?,?)').run(
      root.id,
      'tool:write-call',
      'tool',
      'in-flight',
      JSON.stringify({ executionPin: { capability: 'office.transact' }, arguments: args }),
      null
    );
    db.exec("UPDATE document_revisions SET version=2,content_digest='digest2'");
    const written = { documentId, format, version: 2, digest: 'digest2' };
    await expect(
      permissions.assertCall(root, 'office.transact', args, 'write-call', written)
    ).resolves.toBeDefined();
    db.prepare(
      "UPDATE agent_call_correlations SET dispatch_state='completed',receipt=? WHERE call_id='tool:write-call'"
    ).run(JSON.stringify({ outcome: 'succeeded', result: { value: written } }));
    expect(await allows()).toBe(true);
    accountAllowed = true;
    await evidence.revoke(grantId, [
      { id: root.input.principal!.subject.id, tenantId: root.tenantId }
    ]);
    await expect(
      permissions.assertCall(root, 'office.transact', args, 'write-call')
    ).rejects.toThrow('capability_permission_denied');
  });
  it('requires fresh explicit consent after external writes and for existing documents', async () => {
    db.exec('DELETE FROM capability_task_delegations');
    expect(await allows()).toBe(false);
    db.exec("UPDATE document_revisions SET version=2,content_digest='digest2'");
    expect(
      (await permissions.offer(root, 'office.transact', { arguments: { documentId } }))?.taskScope
    ).toBeDefined();
    db.exec("UPDATE document_revisions SET version=1,content_digest='digest1'");
    db.exec("UPDATE agent_call_correlations SET receipt=json_set(receipt,'$.outcome','failed')");
    expect(
      (await permissions.offer(root, 'office.transact', { arguments: { documentId } }))?.taskScope
    ).toBeDefined();
  });
  it('uses the same scope for native and registered operation envelopes', async () => {
    expect(
      await permissions.officeTaskAllows(root, 'office.use', {
        operation: writeOperation,
        arguments: { documentId }
      })
    ).toBe(true);
    expect(
      await permissions.officeTaskAllows(root, 'office.use', {
        operation: 'confirm',
        arguments: { documentId }
      })
    ).toBe(false);
    expect(
      await permissions.officeTaskAllows(root, 'office.use', {
        operation: writeOperation,
        arguments: { documentId: newEntityId() }
      })
    ).toBe(false);
    db.prepare('INSERT INTO agent_call_correlations VALUES(?,?,?,?,?,?)').run(
      root.id,
      'tool:legacy-page',
      'tool',
      'completed',
      JSON.stringify({
        executionPin: { capability: 'office.use' },
        arguments: { operation: writeOperation, arguments: { documentId } }
      }),
      JSON.stringify({
        outcome: 'succeeded',
        result: { value: { documentId, version: 2, digest: 'digest2', format } }
      })
    );
    db.exec("UPDATE document_revisions SET version=2,content_digest='digest2'");
    expect(await allows()).toBe(true);
  });
  it.each([false, true])(
    'post-execution checks bridge only the current trusted mutation, revoked=%s',
    async (revokeDuringWrite) => {
      const capability = `office.${firstWriteOperation}`;
      const args = { arguments: { documentId } };
      const result = { documentId, format, version: 2, digest: 'digest2' };
      root.binding = {
        closureDigest: 'sealed-test',
        principal: root.input.principal,
        tools: [{ capability, capabilityVersion: '1.0.0', operations: [] }]
      } as unknown as RunRecord['binding'];
      db.prepare('INSERT INTO agent_call_correlations VALUES(?,?,?,?,?,?)').run(
        root.id,
        'tool:mutating',
        'tool',
        'in-flight',
        JSON.stringify({ executionPin: { capability }, arguments: args }),
        null
      );
      const owner = new NativeAgentTools({
        store: source as unknown as import('@keeco/agent-runtime').RunStore,
        permissions,
        coreToolIds: [],
        contributions: [
          {
            id: capability,
            description: 'Synthetic ledger mutation, no model',
            sideEffect: 'idempotent',
            schema: z.object({ arguments: z.object({ documentId: z.string() }) }),
            async run() {
              db.exec("UPDATE document_revisions SET version=2,content_digest='digest2'");
              if (revokeDuringWrite)
                await evidence.revoke(grantId, [
                  { id: root.input.principal!.subject.id, tenantId: root.tenantId }
                ]);
              return result;
            }
          }
        ]
      });
      const executing = owner.invokeTool(capability, args, root, undefined, { callId: 'mutating' });
      if (revokeDuringWrite) {
        await expect(executing).rejects.toThrow('capability_permission_denied');
        return;
      }
      expect(await executing).toEqual(result);
      expect(await allows()).toBe(false); // an unrelated call cannot borrow the still-unsettled result
      await expect(
        permissions.assertCall(root, capability, args, 'another-call', result)
      ).rejects.toThrow();
      db.prepare(
        "UPDATE agent_call_correlations SET dispatch_state='completed',receipt=? WHERE call_id='tool:mutating'"
      ).run(JSON.stringify({ outcome: 'succeeded', result: { value: result } }));
      expect(await allows()).toBe(true);
    }
  );
  it('does not widen an old tool grant or allow a second create via scopeCovers', async () => {
    const offer = (await permissions.offer(
      root,
      format === 'pdf' ? 'office.open' : 'office.create',
      {
        arguments: format === 'pdf' ? { attachmentId } : { format }
      }
    ))!;
    expect(scopeCovers(offer.scope, offer.scope)).toBe(false);
    db.exec(`UPDATE capability_task_delegations SET scope='{"kind":"resources","contextIds":[]}'`);
    expect(await allows()).toBe(false);
  });

  it('offers one theme-preview task without covering document rendering or template saves', async () => {
    const first = await permissions.offer(root, 'office.render', {
      arguments: { theme: 'briefing', title: 'Preview' }
    });
    const second = await permissions.offer(root, 'office.render', {
      arguments: { theme: 'studio', title: 'Another preview' }
    });
    expect(first?.taskScope?.title).toBe('浏览 Office 主题');
    expect(first?.canRemember).toBe(false);
    expect(scopeCovers(first!.scope, second!.scope)).toBe(true);
    const document = await permissions.offer(root, 'office.render', { arguments: { documentId } });
    expect(scopeCovers(first!.scope, document!.scope)).toBe(false);
    const malformed = await permissions.offer(root, 'office.render', {
      arguments: { theme: 'studio', title: 'Preview', documentId }
    });
    expect(scopeCovers(first!.scope, malformed!.scope)).toBe(false);
    mandatory = true;
    expect(
      (
        await permissions.offer(root, 'office.render', {
          arguments: { theme: 'studio', title: 'Preview' }
        })
      )?.taskScope
    ).toBeUndefined();
  });
  it('revocation blocks the original creation even with an archived account allow', async () => {
    accountAllowed = true;
    const args = {
      arguments: format === 'pdf' ? { attachmentId } : { format, title: 'Scope test' }
    };
    const entry = format === 'pdf' ? 'office.open' : 'office.create';
    await expect(permissions.assertCall(root, entry, args, 'create-call')).resolves.toBeDefined();
    await evidence.revoke(grantId, [
      { id: root.input.principal!.subject.id, tenantId: root.tenantId }
    ]);
    await expect(permissions.assertCall(root, entry, args, 'create-call')).rejects.toThrow(
      'capability_permission_denied'
    );
  });
  it.each([
    'revoked',
    'expired',
    'setting',
    'policy',
    'contract',
    'uninstalled',
    'strict',
    'stop',
    'owner',
    'executor',
    'mandatory',
    'delegated'
  ] as const)('rechecks %s on every dispatch', async (boundary) => {
    expect(await allows()).toBe(true);
    if (boundary === 'revoked')
      await evidence.revoke(grantId, [
        { id: root.input.principal!.subject.id, tenantId: root.tenantId }
      ]);
    if (boundary === 'expired')
      db.exec(
        `UPDATE capability_task_delegations SET scope=json_set(scope,'$.officeTask.expiresAt','2000-01-01T00:00:00.000Z')`
      );
    if (boundary === 'setting')
      settings.set(`office.${writeOperation}`, { revision: 1, mode: 'deny' });
    if (boundary === 'policy') root.approvalPolicy!.revision++;
    if (boundary === 'contract')
      catalogue.find((tool) => tool.id === 'office.transact')!.schema = { type: 'string' };
    if (boundary === 'uninstalled')
      catalogue.find((tool) => tool.id === 'office.transact')!.registered = false;
    if (boundary === 'mandatory') mandatory = true;
    if (boundary === 'delegated')
      root.input.principal = {
        ...root.input.principal!,
        delegatedBy: { source: 'http-session', subject: { kind: 'user', id: newEntityId() } }
      };
    if (boundary === 'strict') root.approvalPolicy!.mode = 'always_ask';
    if (boundary === 'stop') valid = false;
    if (boundary === 'owner')
      root.input.principal = {
        ...root.input.principal!,
        subject: { kind: 'user', id: newEntityId() }
      };
    if (boundary === 'executor')
      root.binding = {
        agent: { agentId: newEntityId(), installationId: newEntityId() }
      } as unknown as RunRecord['binding'];
    // The mode and resource policy are rechecked. A revision bump alone does not revoke the task grant.
    expect(await allows()).toBe(boundary === 'policy' || boundary === 'setting');
  });
  it('requires the original successful creation receipt, not a latest edit/read or copied result', async () => {
    db.exec("UPDATE agent_call_correlations SET receipt=json_set(receipt,'$.outcome','failed')");
    receipt(root, 'edit', 'transact', 1);
    expect(await allows()).toBe(false);
  });
  it('crosses only a sealed answered-question continuation and rejects unrelated messages or canceled ancestry', async () => {
    root.status = 'succeeded';
    const next = structuredClone(root);
    next.id = newEntityId();
    next.status = 'running';
    next.input.sessionContext = {
      ...root.input.sessionContext!,
      continuationRunId: root.id,
      answeringInputSeq: 2
    };
    runs.set(next.id, next);
    expect(await allows(next)).toBe(false);
    const question = newEntityId();
    db.prepare(
      'INSERT INTO session_inputs(id,session_id,tenant_id,actor_type,actor_id,content,authority_ceiling,claim) VALUES(?,?,?,?,?,?,?,?)'
    ).run(
      newEntityId(),
      root.input.sessionContext!.sessionId,
      root.tenantId,
      'service',
      'delegation',
      JSON.stringify({ questionId: question }),
      JSON.stringify({ continuationRunId: root.id }),
      JSON.stringify({ claimedByRun: next.id })
    );
    db.prepare(
      'INSERT INTO session_questions(session_id,tenant_id,question_id,asked_by_run,status,follow_up_requested) VALUES(?,?,?,?,?,?)'
    ).run(root.input.sessionContext!.sessionId, root.tenantId, question, root.id, 'answered', 1);
    expect(await allows(next)).toBe(true);
    // A freshly constructed authority reads the persisted decision/receipts (no cache).
    db.close();
    db = new DatabaseSync(join(directory, 'scope.sqlite'));
    const reopened = new OfficeTaskPermissionEvidence(query, source, true);
    expect(
      await reopened.documentCovered(
        (await reopened.grants(root.id, 'builtin:assistant'))[0]!,
        await reopened.lineage(next),
        documentId
      )
    ).toBe(true);
    const unrelated = structuredClone(next);
    unrelated.id = newEntityId();
    delete unrelated.input.sessionContext!.continuationRunId;
    expect(await allows(unrelated)).toBe(false);
    root.status = 'canceled';
    expect(await allows(next)).toBe(false);
    root.status = 'succeeded';
    await evidence.revoke(grantId, [
      { id: root.input.principal!.subject.id, tenantId: root.tenantId }
    ]);
    expect(await allows(next)).toBe(false);
  });
  it('rejects another owner revoking a grant and records idempotent revocation', async () => {
    await expect(
      evidence.revoke(grantId, [{ id: newEntityId(), tenantId: root.tenantId }])
    ).rejects.toThrow('owner');
    expect(await allows()).toBe(true);
    const owner = [{ id: root.input.principal!.subject.id, tenantId: root.tenantId }];
    await evidence.revoke(grantId, owner);
    await evidence.revoke(grantId, owner);
    expect(
      (await evidence.list(owner, 'builtin:assistant'))[0]!.scope.officeTask!.revokedAt
    ).toBeTruthy();
    expect(await allows()).toBe(false);
  });
  it('recovers the document grant only through host-sealed human retry evidence', async () => {
    root.status = 'failed';
    const next = structuredClone(root);
    next.id = newEntityId();
    next.status = 'running';
    next.input.sessionContext = {
      ...root.input.sessionContext!,
      continuationRunId: root.id,
      answeringInputSeq: 2
    };
    runs.set(next.id, next);
    expect(await allows(next)).toBe(false);
    db.prepare(
      'INSERT INTO session_inputs(id,session_id,tenant_id,actor_type,actor_id,content,authority_ceiling,claim) VALUES(?,?,?,?,?,?,?,?)'
    ).run(
      newEntityId(),
      root.input.sessionContext!.sessionId,
      root.tenantId,
      'human',
      root.input.principal!.subject.id,
      JSON.stringify({ text: 'continue' }),
      JSON.stringify({ continuationRunId: root.id, recoveryRunId: root.id }),
      JSON.stringify({ claimedByRun: next.id })
    );
    expect(await allows(next)).toBe(true);
    expect(await allows(next, newEntityId())).toBe(false);
    db.exec("UPDATE session_inputs SET authority_ceiling='{}'");
    expect(await allows(next)).toBe(false);
  });
  it('creates or opens without asking, and keeps every other write under the task scope', async () => {
    db.exec('DELETE FROM capability_task_delegations; DELETE FROM agent_call_correlations');
    const entry = format === 'pdf' ? 'open' : 'create';
    const policy = createRunToolApprovalPolicy(
      source,
      createSessionApprovalPolicy({}),
      permissions,
      permissionControl
    );
    const decide = (operation: string, args: Record<string, unknown>) =>
      policy({
        runId: root.id,
        tenantId: root.tenantId,
        toolName: `office.${operation}`,
        capabilityId: `office.${operation}`,
        arguments: { arguments: args },
        sideEffect: 'idempotent',
        signal: new AbortController().signal
      });
    const entryArgs = format === 'pdf' ? { attachmentId } : { format, title: 'Scope test' };
    expect(await decide(entry, entryArgs)).toMatchObject({ kind: 'allow' });
    await expect(
      permissions.assertCall(root, `office.${entry}`, { arguments: entryArgs }, 'unasked')
    ).resolves.toBeDefined();
    receipt(root, 'tool:unasked', entry, 1);
    const digest = 'a'.repeat(64);
    db.exec(`UPDATE agent_call_correlations SET receipt=replace(receipt,'digest1','${digest}')`);
    db.prepare('UPDATE document_revisions SET content_digest=?').run(digest);
    const edit = {
      documentId,
      baseVersion: 1,
      baseDigest: digest,
      commands: [{ type: 'replaceAllText', find: 'a', replace: 'b' }]
    };
    // Only a document this Run created is its own draft; an opened upload is still the person's.
    expect(await decide('transact', edit)).toMatchObject({
      kind: format === 'pdf' ? 'ask' : 'allow'
    });
    expect(await decide('export', { documentId })).toMatchObject({ kind: 'ask' });
    expect(await decide('transact', { ...edit, documentId: newEntityId() })).toMatchObject({
      kind: 'ask'
    });
    mandatory = true;
    expect(await decide(entry, entryArgs)).toMatchObject({ kind: 'ask' });
    mandatory = false;
    root.approvalPolicy!.mode = 'always_ask';
    expect(await decide(entry, entryArgs)).toMatchObject({ kind: 'ask' });
  });
  it('merges delegation and operation confirmation while strict mode still asks', async () => {
    const policy = createRunToolApprovalPolicy(
      source,
      createSessionApprovalPolicy({ createdInSession: async () => false }),
      permissions,
      permissionControl
    );
    const input = {
      runId: root.id,
      tenantId: root.tenantId,
      toolName: `office.${writeOperation}`,
      capabilityId: `office.${writeOperation}`,
      arguments: { arguments: { documentId } },
      sideEffect: 'idempotent' as const,
      signal: new AbortController().signal
    };
    expect(await policy(input)).toMatchObject({ kind: 'allow' });
    root.approvalPolicy!.mode = 'always_ask';
    expect(await policy(input)).toMatchObject({ kind: 'ask' });
  });
});
