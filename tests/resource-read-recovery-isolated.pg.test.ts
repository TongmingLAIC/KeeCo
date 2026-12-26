import { expect, it, vi } from 'vitest';
import { probeResourceProcess, killResourceWriter } from './helpers/probe-resource-process.js';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import { officeRegistration } from '@keeco/plugins/composition/bindings/office.registration';
import { PgSessionAdmission, pgSessionStore } from '@keeco/session';
import { pgExecutor } from '@keeco/storage';
import { PgRunStore } from '@keeco/agent-runtime';
import {
  composeExecutionWorker,
  type NativeAgentTools,
  PgCoreMemoryProvider
} from '@keeco/execution-plane';
import { DocxFormatEngine } from '../packages/office/src/docx-format.js';
import { cloudCredentialWorld } from './helpers/cloud-credentials.js';
import { bindResourceRun } from './helpers/bound-resource-run.js';

it('rechecks original file, project and memory access across a Web host restart', async () => {
  const w = await cloudCredentialWorld({ executionAuthority: 'isolated-resource-recovery' });
  let worker: Awaited<ReturnType<typeof composeExecutionWorker>> | undefined;
  let workerTarget: NativeAgentTools | undefined;
  try {
    const credentials = {
      email: 'read@recovery.example.test',
      password: 'Isolated-read-recovery-2026'
    };
    const signup = await w.app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: credentials
    });
    expect(signup.statusCode, signup.body).toBe(201);
    const headers = { cookie: w.cookieOf(signup), host: 'localhost', origin: 'http://localhost' };
    const get = (url: string) => w.app.inject({ url, headers });
    const post = (url: string, payload: object) =>
      w.app.inject({ url, method: 'POST', headers, payload });
    const row = (
      await w.pool.query(
        'SELECT a.id,a.owner_user_id,u.tenant_id,s.id AS auth FROM identity_accounts a JOIN identity_users u ON u.id=a.owner_user_id JOIN identity_account_sessions s ON s.account_id=a.id JOIN identity_account_credentials c ON c.account_id=a.id WHERE c.email=$1',
        [credentials.email]
      )
    ).rows[0]!;
    const actor = { tenantId: row.tenant_id, userId: row.owner_user_id };
    const account = { kind: 'account-session' as const, accountId: row.id, sessionId: row.auth };
    const switchPlugin = async (
      domain: 'projects' | 'sessions' | 'documents',
      mode: 'deny' | 'allow'
    ) => {
      const installations = await get('/api/v1/standard-plugins/installations');
      expect(installations.statusCode, installations.body).toBe(200);
      const installed = installations
        .json()
        .find(
          (entry: { revision: { packageKey: string } }) =>
            entry.revision.packageKey === `@keeco/plugins/${domain}`
        );
      expect(installed, domain).toBeDefined();
      const enabled = mode === 'allow';
      if ((installed.installation.desiredState === 'enabled') === enabled) return;
      const op = enabled ? 'enable' : 'disable';
      const saved = await post(
        `/api/v1/standard-plugins/installations/${installed.installation.id}/${op}`,
        {
          expectedControlVersion: installed.installation.controlVersion
        }
      );
      expect(saved.statusCode, saved.body).toBe(200);
    };
    const body = 'Original attachment body';
    const bytes = new DocxFormatEngine().create(body, '').document;
    const form = new FormData();
    form.set(
      'file',
      new Blob([new Uint8Array(bytes)], {
        type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      }),
      'original.docx'
    );
    const encoded = new Response(form);
    const upload = await w.app.inject({
      url: '/api/v1/agent-attachments',
      method: 'POST',
      headers: { ...headers, 'content-type': encoded.headers.get('content-type')! },
      payload: Buffer.from(await encoded.arrayBuffer())
    });
    expect(upload.statusCode, upload.body).toBe(201);
    const file = upload.json();
    const raw = await w.app.inject({
      method: 'POST',
      url: '/api/v1/artifacts',
      headers: {
        ...headers,
        'content-type': 'application/octet-stream',
        'x-artifact-name': 'original.txt'
      },
      payload: Buffer.from(body)
    });
    expect(raw.statusCode, raw.body).toBe(201);
    const rawUrl = '/api/v1/artifacts/' + raw.json().artifactId;
    const attachmentText = '/api/v1/agent-attachments/text?attachmentId=' + file.id;
    const fileUrls = [
      rawUrl,
      rawUrl + '/content',
      '/api/v1/files',
      '/api/v1/artifacts',
      '/api/v1/files/entry?kind=attachment&id=' + file.id,
      '/api/self/v1/agent-attachments/detail?attachmentId=' + file.id,
      '/api/v1/agent-attachments/download?attachmentId=' + file.id
    ];
    const created = await post('/api/v1/projects', {
      name: 'Original project',
      commandKey: 'create'
    });
    expect(created.statusCode, created.body).toBe(200);
    const projectId = created.json().project.id;
    const projectUrl = '/api/v1/projects/' + projectId;
    const projectFile = await post(projectUrl + '/files/write', {
      path: 'original.txt',
      content: body,
      expectedVersion: 0
    });
    expect(projectFile.statusCode, projectFile.body).toBe(200);
    const {
      accepted,
      sessionId,
      runId,
      run,
      digest,
      dispatch,
      ledger,
      runtimeSessionId,
      ownership
    } = await bindResourceRun(
      w,
      actor,
      account,
      projectId,
      [
        'project.read',
        'session.attachment.read',
        'memory.read',
        'workspace.files.read',
        'workspace.files.write',
        'memory.write'
      ],
      12
    );
    const calls = [
      await dispatch('session.attachment.read', {
        attachmentId: file.id,
        digest: file.contentDigest,
        mode: 'structure'
      }),
      await dispatch('project.read', { projectId }),
      await dispatch('memory.read', {}),
      await dispatch('workspace.files.read', { path: 'original.txt' })
    ];
    const readRun = async (index: number, target: NativeAgentTools) => {
      const current = await w.runStore!.getRun(run.id);
      expect(current?.binding?.closureDigest).toBe(digest);
      const call = calls[index]!;
      return target.invokeTool(call.capability, call.args, current!, undefined, {
        callId: call.callId,
        native: call.native
      });
    };
    const memoryText = 'Private original memory';
    const memScope = { kind: 'personal' as const, id: row.id };
    let revision = 0;
    const editMemory = async (enabled: boolean) => {
      const r = await post('/api/v1/memory/document', {
        scope: memScope,
        expectedRevision: revision,
        commandId: newEntityId(),
        memory: { text: memoryText },
        enabled,
        private: true
      });
      expect(r.statusCode, r.body).toBe(200);
      revision = r.json().revision;
    };
    const memoryRead = async () =>
      new PgCoreMemoryProvider(w.pool).readMaterials({ ...actor, runId: run.id, sessionId });
    const sessions = await get('/api/v1/sessions');
    expect(sessions.statusCode, sessions.body).toBe(200);
    const extraction = await get(attachmentText);
    expect(extraction.statusCode, extraction.body).toBe(200);
    await editMemory(true);
    const check = async (documents: boolean, projects: boolean, memory: boolean) => {
      // The host authorizes original bytes directly; parsing also requires Documents.
      for (const url of fileUrls) {
        const r = await get(url);
        expect(r.statusCode, url + ' ' + r.body.slice(0, 120)).toBe(200);
        if (url === rawUrl + '/content') expect(r.body).toBe(body);
      }
      const extraction = await get(attachmentText);
      expect(extraction.statusCode, extraction.body).toBe(documents ? 200 : 422);
      if (documents) expect(extraction.json().content).toContain(body);
      const project = await get(projectUrl);
      expect(project.statusCode, project.body).toBe(projects ? 200 : 503);
      const projectBytes = await get(projectUrl + '/files/entry?path=original.txt');
      expect(projectBytes.statusCode, projectBytes.body).toBe(projects ? 200 : 503);
      if (projects) expect(projectBytes.body).toContain(body);
      for (const target of [
        w.runtime.context.nativeAgentTools.target,
        ...(workerTarget ? [workerTarget] : [])
      ]) {
        for (const [i, allowed, expected] of [
          [0, documents, body],
          [1, projects, 'Original project'],
          [3, projects, body]
        ] as const) {
          if (allowed)
            await expect(
              readRun(i, target).then((result) => JSON.stringify(result)),
              calls[i]!.capability
            ).resolves.toContain(expected);
          else await expect(readRun(i, target)).rejects.toThrow();
        }
        const result = await readRun(2, target);
        expect(result).toHaveProperty('text', expect.any(String));
        expect(String(result.text).includes(memoryText)).toBe(memory);
      }
      const preview = await post('/api/v1/memory/recall-preview', {
        query: 'original',
        scopes: [memScope]
      });
      expect(preview.statusCode, preview.body).toBe(200);
      expect(preview.body.includes(memoryText)).toBe(memory);
      const materials = await memoryRead();
      expect(materials.materials.some((m) => m.text.includes(memoryText))).toBe(memory);
    };
    await check(true, true, true);
    for (const call of calls)
      await expect(
        w.runtime.context.nativeAgentTools.target.invokeTool(
          call.capability,
          call.args,
          run,
          undefined,
          {
            callId: call.callId,
            native: { ...call.native, writerFence: newEntityId() }
          }
        )
      ).rejects.toThrow();
    const otherSession = newEntityId();
    await pgSessionStore(w.pool).createSession({
      ...actor,
      sessionId: otherSession,
      workspaceId: 'default',
      ownerType: 'human',
      ownerId: actor.userId,
      title: 'Other private session',
      now: new Date()
    });
    await expect(
      new PgCoreMemoryProvider(w.pool).readMaterials({
        ...actor,
        runId: run.id,
        sessionId: otherSession
      })
    ).rejects.toThrow();
    // Delay publication of the real parser result; revoke via a separate
    // HTTP request while bytes from the approved call are still in flight.
    const office = w.runtime.context.office;
    const parse = office.understandAttachment.bind(office);
    let markParsed!: () => void, resume!: () => void;
    const parsed = new Promise<void>((resolve) => {
      markParsed = resolve;
    });
    const release = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const intercept = vi
      .spyOn(office, 'understandAttachment')
      .mockImplementationOnce(async (...args) => {
        const result = await parse(...args);
        markParsed();
        await release;
        return result;
      });
    try {
      const pending = readRun(0, w.runtime.context.nativeAgentTools.target);
      await Promise.race([
        parsed,
        pending.then(() => {
          throw Error('tool returned before parser barrier');
        })
      ]);
      await switchPlugin('documents', 'deny');
      resume();
      await expect(pending).rejects.toThrow();
    } finally {
      resume();
      intercept.mockRestore();
    }
    await check(false, true, true);
    await switchPlugin('projects', 'deny');
    await check(false, false, true);
    await editMemory(false);
    await check(false, false, false);
    const probe = async (allowed: boolean) => {
      const result = await probeResourceProcess({
        config: w.config,
        runId,
        headers,
        urls: [rawUrl + '/content', attachmentText, projectUrl],
        calls
      });
      expect(result.pid).not.toBe(process.pid);
      expect(result.digest).toBe(digest);
      expect(result.statuses).toEqual(allowed ? [200, 200, 200] : [200, 422, 503]);
      expect(result.reads.map((r) => r.ok)).toEqual([allowed, allowed, true, allowed]);
      expect(result.reads[2]?.text?.includes(memoryText)).toBe(allowed);
      if (allowed) {
        expect(result.reads[0]?.text).toContain(body);
        expect(result.reads[1]?.text).toContain('Original project');
        expect(result.reads[3]?.text).toContain(body);
      }
    };
    await w.restart(() => probe(false));
    const workerRoot = new Context();
    worker = await composeExecutionWorker({
      context: workerRoot,
      pool: w.pool,
      mountOffice: async (options) => {
        const scope = workerRoot.isolate('office');
        const fiber = scope.plugin(officeRegistration(options).plugin);
        await fiber;
        return {
          host: scope.office,
          release: async () => {
            await fiber.dispose();
          }
        };
      },
      config: w.config,
      capabilityCatalog: (...args) => w.runtime.harness.capabilityCatalog.list(...args),
      mountCapability: async (scope, registration) => {
        const fiber = scope.plugin(registration.plugin, registration.config);
        await fiber;
        if (registration.name === '@keeco/execution-plane/native-tools')
          workerTarget = scope.nativeAgentTools.target;
        return fiber;
      }
    });
    expect(workerTarget).toBeDefined();
    await check(false, false, false);
    await switchPlugin('documents', 'allow');
    await switchPlugin('projects', 'allow');
    await editMemory(true);
    await check(true, true, true);
    await w.restart(() => probe(true));
    const writeArgs = {
      path: 'original.txt',
      content: 'One committed replacement',
      expectedVersion: 1
    };
    const writeCall = await dispatch('workspace.files.write', writeArgs);
    const write = () =>
      workerTarget!.invokeTool(writeCall.capability, writeArgs, run, undefined, writeCall);
    const fileState = async () =>
      (
        await w.pool.query(
          "SELECT version,convert_from(content,'utf8') AS content FROM project_files WHERE project_id=$1 AND path=$2",
          [projectId, writeArgs.path]
        )
      ).rows.map((row) => [Number(row.version), row.content]);
    // Pause after the native call was admitted and the resource transaction
    // entered, before the resource owner takes its permission locks.
    let entered!: () => void, resumeWrite!: () => void;
    const entering = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const wait = new Promise<void>((resolve) => {
      resumeWrite = resolve;
    });
    const loadRun = PgRunStore.prototype.getRun;
    const enter = vi.spyOn(PgRunStore.prototype, 'getRun').mockImplementation(async function (
      this: PgRunStore,
      id
    ) {
      const result = await loadRun.call(this, id);
      if (id === runId && pgExecutor(w.pool) !== w.pool) {
        entered();
        await wait;
      }
      return result;
    });
    try {
      await switchPlugin('projects', 'allow');
      const inFlight = write();
      await Promise.race([
        entering,
        inFlight.then(() => {
          throw Error('missed resource entry');
        })
      ]);
      await switchPlugin('projects', 'deny');
      resumeWrite();
      await expect(inFlight).rejects.toThrow();
    } finally {
      resumeWrite();
      enter.mockRestore();
    }
    expect((await post(projectUrl + '/files/write', writeArgs)).statusCode).toBe(503);
    await expect(write()).rejects.toThrow();
    expect(await fileState()).toEqual([[1, body]]);
    await switchPlugin('projects', 'allow');
    const provisional = await killResourceWriter({
      world: w,
      call: writeCall,
      point: 'before-commit'
    });
    expect(provisional.file).toMatchObject({ version: 2 });
    expect(await fileState()).toEqual([[1, body]]);
    expect(
      (await ledger.loadCorrelations(runId, [writeCall.native.callId]))[0]?.receipt
    ).toBeFalsy();
    const committed = await killResourceWriter({
      world: w,
      call: writeCall,
      point: 'after-commit'
    });
    const [original] = await ledger.loadCorrelations(runId, [writeCall.native.callId]);
    expect(original?.receipt?.result).toMatchObject({ isError: false, value: committed });
    expect(await fileState()).toEqual([[2, writeArgs.content]]);
    const memoryArgs = { scope: 'personal', text: 'One committed memory update' };
    const disabledCall = await dispatch('memory.write', memoryArgs);
    const memoryState = async () =>
      (
        await w.pool.query(
          "SELECT revision,body,enabled FROM memory_records WHERE scope_kind='personal' AND scope_id=$1",
          [row.id]
        )
      ).rows[0];
    await editMemory(false);
    const disabled = await memoryState();
    await expect(
      workerTarget!.invokeTool(disabledCall.capability, memoryArgs, run, undefined, {
        ...disabledCall,
        ownerSnapshot: disabledCall.snapshot!.policy
      })
    ).rejects.toThrow('memory_document_disabled');
    expect(await memoryState()).toEqual(disabled);
    await editMemory(true);
    const memoryCall = await dispatch('memory.write', memoryArgs);
    const priorMemory = await memoryState();
    await killResourceWriter({ world: w, call: memoryCall, point: 'before-commit' });
    expect(await memoryState()).toEqual(priorMemory);
    const savedMemory = await killResourceWriter({
      world: w,
      call: memoryCall,
      point: 'after-commit'
    });
    expect(await memoryState()).toMatchObject({
      revision: Number(priorMemory.revision) + 1,
      body: memoryArgs.text
    });
    const [memoryRecord] = await ledger.loadCorrelations(runId, [memoryCall.native.callId]);
    expect(memoryRecord?.receipt?.result).toMatchObject({ value: savedMemory });

    const folderCommand = {
      commandId: newEntityId(),
      expectedVersion: (await get('/api/v1/files/version')).json().version,
      operation: { action: 'create-folder', name: 'One committed folder', parentId: null }
    };
    const folderPath = '/api/v1/files/commands';
    const request = { headers, method: 'POST' as const, url: folderPath, payload: folderCommand };
    // Revoke a second login while keeping the original Run owner's credential live.
    const login = await w.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: credentials
    });
    expect(login.statusCode, login.body).toBe(200);
    const revokedHeaders = { ...headers, cookie: w.cookieOf(login) };
    expect(revokedHeaders.cookie).not.toBe(headers.cookie);
    const logout = await w.app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: revokedHeaders
    });
    expect(logout.statusCode, logout.body).toBe(200);
    expect((await w.app.inject({ ...request, headers: revokedHeaders })).statusCode).toBe(401);
    await killResourceWriter({ world: w, request, point: 'before-commit' });
    expect((await get('/api/v1/files/version')).json().version).toBe(folderCommand.expectedVersion);
    expect(
      (
        await w.pool.query('SELECT id FROM file_directories WHERE name=$1', [
          folderCommand.operation.name
        ])
      ).rowCount
    ).toBe(0);
    const savedFolder = await killResourceWriter({
      world: w,
      request,
      point: 'after-commit'
    });
    const receiptUrl = folderPath + '/' + folderCommand.commandId;
    expect((await get(receiptUrl)).json()).toEqual(savedFolder);
    const retry = await post(folderPath, folderCommand);
    expect(retry.statusCode, retry.body).toBe(200);
    expect(retry.json()).toEqual(savedFolder);
    expect(
      (
        await post(folderPath, {
          ...folderCommand,
          operation: { ...folderCommand.operation, name: 'another' }
        })
      ).statusCode
    ).toBe(409);
    expect(
      (
        await w.pool.query('SELECT id FROM file_directories WHERE name=$1', [
          folderCommand.operation.name
        ])
      ).rows
    ).toEqual([{ id: savedFolder.id }]);
    expect((await w.app.inject({ url: receiptUrl, headers: revokedHeaders })).statusCode).toBe(401);
    // This unfinished call still has the correct resource version. Only
    // the execution generation and writer fence should invalidate it.
    const lateCall = await dispatch('workspace.files.write', {
      path: writeArgs.path,
      content: 'Late obsolete writer',
      expectedVersion: 2
    });
    const [lateRecord] = await ledger.loadCorrelations(runId, [lateCall.native.callId]);
    await expect(
      ledger.commitResourceResult(
        { ...original!, writerFence: ownership.writerFence },
        async () => {
          await workerTarget!.invokeTool(
            lateCall.capability,
            lateCall.args,
            run,
            undefined,
            lateCall
          );
          throw Error('Mismatched dispatch entered the write');
        }
      )
    ).rejects.toThrow('resource_transaction_mismatch');
    expect(await fileState()).toEqual([[2, writeArgs.content]]);
    expect(lateRecord?.receipt).toBeFalsy();
    expect(await ledger.renewWriter(ownership, 100)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const recovery = await probeResourceProcess({
      config: w.config,
      runId,
      urls: [],
      calls: [],
      ownership,
      recoverCalls: [writeCall.native.callId, memoryCall.native.callId]
    });
    expect(recovery.pid).not.toBe(process.pid);
    expect(recovery.digest).toBe(digest);
    expect(recovery.recovered).toEqual([original!.receipt, memoryRecord!.receipt]);
    const replacement = (await ledger.resolveRunForSession(runtimeSessionId))!;
    expect(replacement.writerFence).not.toBe(ownership.writerFence);
    expect((await w.runStore!.getRun(runId))!.leaseGeneration).toBe(run.leaseGeneration + 1);
    await expect(
      workerTarget!.invokeTool(memoryCall.capability, memoryArgs, run, undefined, memoryCall)
    ).rejects.toThrow();
    await expect(
      workerTarget!.invokeTool(
        lateCall.capability,
        lateCall.args,
        (await w.runStore!.getRun(runId))!,
        undefined,
        lateCall
      )
    ).rejects.toThrow('native_write_dispatch_invalid');
    await expect(write()).rejects.toThrow();
    await expect(
      ledger.recordReceipt(
        { ...original!, writerFence: ownership.writerFence },
        { outcome: 'failed' }
      )
    ).rejects.toThrow();
    expect(await fileState()).toEqual([[2, writeArgs.content]]);
    const legacy = {
      ownership: replacement,
      callId: lateRecord!.callId,
      attemptId: lateRecord!.attemptId,
      providerOrTool: lateRecord!.providerOrTool,
      kind: 'tool' as const,
      intent: lateRecord!.intent!
    };
    expect((await ledger.beginDispatch(legacy)).state).toBe('external-unknown');
    const upgradedIntent = { ...legacy.intent, resourceCommit: 'pg-atomic-v1' as const };
    expect((await ledger.beginDispatch({ ...legacy, intent: upgradedIntent })).state).toBe(
      'refused'
    );
    const crashBeforeTakeover = async (call: Awaited<ReturnType<typeof dispatch>>) => {
      const crashed = await killResourceWriter({
        world: w,
        call,
        point: 'before-commit',
        expiringLeaseMs: 1500
      });
      const [pending] = await ledger.loadCorrelations(runId, [call.native.callId]);
      expect(pending).toMatchObject({
        writerFence: call.native.writerFence,
        dispatchState: 'in-flight'
      });
      expect(pending?.receipt).toBeUndefined();
      // PostgreSQL determines lease expiry. Do not release the old writer
      // or modify its timestamps to make the replacement claim succeed.
      const remaining = await w.pool.query<{ milliseconds: number }>(
        `SELECT GREATEST(0, EXTRACT(EPOCH FROM lease_expires_at - clock_timestamp()) * 1000)::int AS milliseconds
         FROM agent_session_mappings WHERE run_id=$1 AND writer_fence=$2`,
        [runId, call.native.writerFence]
      );
      expect(remaining.rows).toHaveLength(1);
      await new Promise((resolve) => setTimeout(resolve, remaining.rows[0]!.milliseconds + 30));
      return crashed;
    };
    const afterTakeover = async (call: Awaited<ReturnType<typeof dispatch>>, oldPid: unknown) => {
      const recovered = await killResourceWriter({
        world: w,
        call,
        takeover: true,
        point: 'after-commit'
      });
      expect(recovered.pid).not.toBe(oldPid);
      expect(recovered.fence).not.toBe(call.native.writerFence);
      expect(recovered.generation).toBe(call.native.generation + 1);
      const [stored] = await ledger.loadCorrelations(runId, [call.native.callId]);
      expect(stored).toMatchObject({
        attemptId: call.native.attemptId,
        writerFence: recovered.fence,
        receipt: recovered.receipt
      });
      await expect(
        workerTarget!.invokeTool(call.capability, call.args, run, undefined, call)
      ).rejects.toThrow('native_write_dispatch_invalid');
      return stored!.receipt!;
    };
    const siblingArgs = { path: 'sibling.txt', expectedVersion: 0, content: 'Concurrent writer' };
    const sibling = await dispatch('workspace.files.write', siblingArgs, true);
    const reader = await w.pool.connect();
    try {
      await reader.query('BEGIN');
      const locked = await reader.query(
        'SELECT run_id FROM agent_session_mappings WHERE run_id=$1 AND writer_fence=$2 FOR SHARE',
        [runId, sibling.native.writerFence]
      );
      expect(locked.rowCount).toBe(1);
      // A sibling operation checks the same live writer. Its shared lock
      // must survive until the resource transaction has committed the receipt.
      const result = await killResourceWriter({
        world: w,
        call: sibling,
        point: 'after-commit'
      });
      expect(result.file).toMatchObject({ path: siblingArgs.path, version: 1 });
      const [stored] = await ledger.loadCorrelations(runId, [sibling.native.callId]);
      expect(stored?.receipt).toMatchObject({ outcome: 'succeeded', result: { value: result } });
      const actual = await reader.query(
        "SELECT version,convert_from(content,'utf8') AS content FROM project_files WHERE project_id=$1 AND path=$2",
        [projectId, siblingArgs.path]
      );
      expect(actual.rows.map((row) => [Number(row.version), row.content])).toEqual([
        [1, siblingArgs.content]
      ]);
    } finally {
      try {
        await reader.query('ROLLBACK');
      } finally {
        reader.release();
      }
    }
    const retryArgs = { ...writeArgs, expectedVersion: 2, content: 'Recovered once' };
    const retryCall = await dispatch('workspace.files.write', retryArgs, true);
    const beforeRetry = await crashBeforeTakeover(retryCall);
    expect(beforeRetry.result).toMatchObject({ file: { version: 3 } });
    expect(await fileState()).toEqual([[2, writeArgs.content]]);
    const recoveredWrite = await afterTakeover(retryCall, beforeRetry.pid);
    expect(recoveredWrite).toMatchObject({
      outcome: 'succeeded',
      result: { isError: false, value: { file: { path: retryArgs.path, version: 3 } } }
    });
    expect(await fileState()).toEqual([[3, retryArgs.content]]);
    const revokedArgs = { ...writeArgs, expectedVersion: 3, content: 'Revoked project edit' };
    const revokedCall = await dispatch('workspace.files.write', revokedArgs, true);
    await expect(
      workerTarget!.invokeTool(revokedCall.capability, revokedArgs, run, undefined, revokedCall)
    ).rejects.toThrow('resource_transaction_required');
    const provisionalEdit = await crashBeforeTakeover(revokedCall);
    expect(provisionalEdit.result).toMatchObject({ file: { version: 4 } });
    expect(await fileState()).toEqual([[3, retryArgs.content]]);
    await switchPlugin('projects', 'deny');
    const refusedEdit = await afterTakeover(revokedCall, provisionalEdit.pid);
    expect(refusedEdit).toMatchObject({ outcome: 'failed', result: { isError: true } });
    expect(JSON.stringify(refusedEdit.result)).toMatch(
      /denied|forbidden|permission|authorization_revoked/i
    );
    expect(await fileState()).toEqual([[3, retryArgs.content]]);
    const deniedArgs = { scope: 'personal', text: 'Discarded when disabled' };
    const deniedCall = await dispatch('memory.write', deniedArgs, true);
    const beforeDenied = await memoryState();
    const abandonedMemory = await crashBeforeTakeover(deniedCall);
    expect(await memoryState()).toEqual(beforeDenied);
    revision = Number(beforeDenied.revision);
    await editMemory(false);
    const revokedState = await memoryState();
    const deniedReceipt = await afterTakeover(deniedCall, abandonedMemory.pid);
    expect(deniedReceipt).toMatchObject({ outcome: 'failed', result: { isError: true } });
    expect(JSON.stringify(deniedReceipt.result)).toMatch(
      /memory_document_disabled|memory_write_destination_denied/
    );
    expect(await memoryState()).toEqual(revokedState);
    const stopped = await new PgSessionAdmission(w.pool).applyControl({
      controlToken: newEntityId(),
      sessionId,
      tenantId: actor.tenantId,
      actorType: 'human',
      actorId: actor.userId,
      action: 'stop',
      scope: 'session',
      inputId: null,
      expectedControlRevision: accepted.controlRevision,
      now: new Date()
    });
    expect(stopped.dispatchPaused).toBe(true);
    await expect(memoryRead()).rejects.toThrow('memory_run_denied');
    await expect(readRun(2, workerTarget!)).rejects.toThrow();
  } finally {
    try {
      await worker?.close();
    } finally {
      await w.close();
    }
  }
  // The full crash/recovery scenario launches 16 independently bounded child
  // processes and restarts the Web host twice before its final fence checks.
  // Each child still has its own 45 second timeout in probe-resource-process.
}, 480_000);
