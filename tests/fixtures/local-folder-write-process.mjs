import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { runFolderBridge } from './local-folder-bridge.mjs';
import { newEntityId } from '@keeco/ids';
import { configSchema } from '@keeco/config';
import { openSqliteAuthorityCeilingSource } from '@keeco/identity';
import { buildExecutionBinding } from '@keeco/agent-runtime';
import { CapabilityPermissions, NativeAgentTools } from '@keeco/execution-plane';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';
import { LocalFolderRunLedger } from '../../apps/api/dist/local-folder-write-recovery.js';

const [root, action] = process.argv.slice(2);
const folder = join(root, 'repository');
const path = 'source.txt';
const target = join(folder, path);
const state = join(root, 'original.json');
const key = fs.readFileSync(join(root, 'key'));
const captured = {};
const register = NativeAgentTools.prototype.registerCapabilities;
NativeAgentTools.prototype.registerCapabilities = function (...args) {
  captured.native = this;
  return register.apply(this, args);
};
const attach = CapabilityPermissions.prototype.attachApplications;
CapabilityPermissions.prototype.attachApplications = function (...args) {
  captured.permissions = this;
  return attach.apply(this, args);
};
const host = await startPersonalLocal(
  configSchema.parse({
    identity: {
      mode: 'local-default',
      localOrigin: 'http://127.0.0.1',
      cookieName: 'isolated_folder_write'
    },
    personal: { dataRoot: join(root, 'data') },
    artifacts: { directory: join(root, 'attachments') },
    runtime: { workspaceId: 'personal' },
    logging: { level: 'silent' }
  }),
  {
    admissionRuns: true,
    userTerminalHome: join(root, 'home'),
    hostKey: {
      id: 'isolated',
      state: async () => 'available',
      current: async () => ({ keyId: 'isolated', key }),
      historical: async () => null,
      close: async () => {},
      chooseProjectDirectory: async () => folder
    }
  }
);
NativeAgentTools.prototype.registerCapabilities = register;
CapabilityPermissions.prototype.attachApplications = attach;
try {
  const { native, permissions } = captured;
  const ctx = host.runtime.context;
  const db = ctx.sqliteDatabase;
  const store = ctx.personalLocalRuns.store;
  const ledger = new LocalFolderRunLedger(db, store);
  const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
  const owner = boot.owner;
  const actor = { tenantId: owner.tenantId, subjectKind: 'user', subjectId: owner.userId };
  for (const domain of ['projects', 'sessions'])
    await host.pluginPlatform.prepareLocalBundle(actor, '@keeco/plugins/' + domain);
  const headers = {
    host: '127.0.0.1',
    origin: 'http://127.0.0.1',
    cookie: 'isolated_folder_write=' + boot.token
  };
  const request = async (url, payload, status = 200) => {
    const response = await host.app.inject({
      url,
      headers,
      ...(payload ? { method: 'POST', payload } : {})
    });
    assert.equal(response.statusCode, status, response.body);
    return response.json();
  };
  const switchProjects = async (enabled) => {
    const installations = await request('/api/v1/standard-plugins/installations');
    const projects = installations.find(
      (row) => row.revision.packageKey === '@keeco/plugins/projects'
    );
    assert.ok(projects);
    const installation = projects.installation;
    if ((installation.desiredState === 'enabled') !== enabled)
      await request(
        `/api/v1/standard-plugins/installations/${installation.id}/${enabled ? 'enable' : 'disable'}`,
        {
          expectedControlVersion: installation.controlVersion
        }
      );
  };
  const saved = fs.existsSync(state) ? JSON.parse(fs.readFileSync(state)) : undefined;
  const replaceAll = action.endsWith('-replaceAll');
  const args = saved?.args ?? {
    path,
    ...(action.startsWith('edit-') || replaceAll
      ? { oldString: 'original text', newString: 'committed $&' }
      : { content: 'committed text' }),
    ...(action === 'edit-before' || replaceAll ? { replaceAll } : {}),
    expectedVersion: action.startsWith('create-') ? 0 : 1
  };
  const capability = 'oldString' in args ? 'workspace.files.edit' : 'workspace.files.write';
  const call = async (ref) => {
    const run = await store.getRun(ref.runId);
    return native.invokeTool(capability, args, run, undefined, {
      callId: ref.callId.slice(5),
      native: ref
    });
  };
  const partialRead = action.startsWith('partial-');
  const standalone = partialRead || action.startsWith('selected-');
  const atReceipt = action.endsWith('-receipt');
  if (standalone || atReceipt || action.endsWith('before') || action.endsWith('after')) {
    await switchProjects(!standalone);
    const provider = await host.pluginPlatform.store.resolveUserComponent(
      owner.tenantId,
      owner.userId,
      '@keeco/plugins/sessions',
      'host'
    );
    assert.ok(provider?.binding);
    let rootId, revision, sessionId;
    if (standalone) {
      sessionId = (
        await request(
          '/api/v1/sessions',
          {
            title: 'Isolated coding folder',
            commandKey: newEntityId()
          },
          201
        )
      ).sessionId;
      const chosen = await request('/api/v1/session-folders/choose', {});
      rootId = (
        await request('/api/v1/sessions/' + sessionId + '/coding-folder', {
          selectionToken: chosen.selection.token
        })
      ).folder.id;
      revision = 1;
    } else {
      const chosen = await request('/api/v1/projects/local-folder/choose', {});
      const project = (
        await request('/api/v1/projects/local-folder/create', {
          name: 'Isolated repository',
          commandKey: newEntityId(),
          selectionToken: chosen.selection.token
        })
      ).project;
      rootId = project.id;
      revision = project.folderRevision;
    }
    const sessions = ctx.personalLocalSessions;
    const draft = await sessions.admission.createDraft(
      owner.tenantId,
      owner.userId,
      60000,
      new Date()
    );
    const accepted = await sessions.admission.accept({
      tenantId: owner.tenantId,
      workspaceId: 'personal',
      ...(standalone ? { sessionId } : { projectId: rootId }),
      actor: { type: 'human', id: owner.userId },
      submissionToken: draft.submissionToken,
      payloadDigest: draft.submissionToken,
      kind: 'queue',
      content: { text: 'Update source.txt' },
      now: new Date()
    });
    assert.equal(accepted.outcome, 'accepted');
    const auth = await (
      await openSqliteAuthorityCeilingSource(db)
    ).ceiling({
      subject: { kind: 'local-owner', ownerId: owner.ownerId },
      workspaceId: 'personal'
    });
    const principal = {
      tenantId: owner.tenantId,
      workspaceId: 'personal',
      subject: { kind: 'user', id: owner.userId },
      source: 'trusted-local',
      delegatedBy: null,
      localOwnerAuthentication: auth.facts.localOwnerAuthentication
    };
    const budget = { maxCalls: 10, maxAttemptsPerCall: 3, runDeadlineMs: 300000 };
    const tools = args.expectedVersion === 0 ? [capability] : ['workspace.files.read', capability];
    const binding = buildExecutionBinding({
      principal,
      agent: null,
      model: null,
      skills: [],
      budget,
      tools: tools.map((name) => ({
        capability: name,
        capabilityVersion: '1.0.0',
        plugin: null,
        component: provider.binding,
        operations: []
      })),
      targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
      compilerVersion: 'execution-binding-compiler/v1'
    });
    const runId = newEntityId();
    await store.submitRun({
      runId,
      taskId: newEntityId(),
      tenantId: owner.tenantId,
      workspaceId: 'personal',
      authority: 'isolated',
      idempotencyKey: runId,
      idempotencyDigest: runId,
      prompt: '',
      tools,
      budget,
      binding,
      principal,
      history: null,
      executionKind: 'harness',
      approvalMode: 'full_access',
      now: new Date(),
      sessionAdmission: {
        sessionId: accepted.sessionId,
        inputId: accepted.inputId,
        stopEpoch: 0,
        role: 'root'
      },
      sessionContext: {
        sessionId: accepted.sessionId,
        sourceInputSeq: 1,
        answeringInputSeq: accepted.inputSeq,
        policyRevision: 0,
        digest: 'folder-write',
        sections: []
      }
    });
    const mapping = {
      runId,
      runtimeSessionId: newEntityId(),
      tenantId: owner.tenantId,
      workspaceId: 'personal',
      conversationId: accepted.sessionId,
      publicationId: 'isolated',
      generationId: 'isolated',
      createdAt: new Date().toISOString()
    };
    const callId = newEntityId();
    const operation = action.startsWith('create-') ? 'linkSync' : 'renameSync';
    const publish = fs[operation];
    const ready = () => {
      fs.writeSync(3, 'ready\n');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    };
    fs[operation] = (source, dest) => {
      if (dest === target && action.endsWith('before')) ready();
      publish(source, dest);
      if (dest === target && action.endsWith('after')) ready();
    };
    syncBuiltinESMExports();
    if (atReceipt) {
      const save = ledger.recordReceipt.bind(ledger);
      ledger.recordReceipt = async (record, receipt) => {
        if (record.callId !== 'tool:' + callId) return save(record, receipt);
        const committed = action.endsWith('-after-receipt');
        if (committed) await save(record, receipt);
        const { rows } = await db.query(
          `SELECT file_result, receipt FROM local_folder_write_evidence
             JOIN agent_call_correlations USING (run_id,call_id)
            WHERE run_id=? AND call_id=?`,
          [runId, record.callId]
        );
        assert.deepEqual(JSON.parse(rows[0].file_result), receipt.result.value.file);
        assert.equal(rows[0].receipt !== null, committed);
        ready();
      };
    }
    const receipt = await runFolderBridge({
      db,
      store,
      ledger,
      mapping,
      permissions,
      native,
      capability,
      args,
      callId,
      inputId: accepted.inputId,
      resume: false,
      partialRead,
      async onDispatch(ref, run) {
        if (capability === 'workspace.files.edit' && !replaceAll) {
          const original = await store.readNativeToolDispatch(ref);
          assert.deepEqual(original.arguments, args);
          const other = { ...args };
          if ('replaceAll' in other) delete other.replaceAll;
          else other.replaceAll = false;
          await assert.rejects(
            permissions.assertCall(run, capability, other, ref.callId.slice(5)),
            /application_call_declaration_required/
          );
        }
        if (standalone) {
          for (const workspace of [
            { rootId: newEntityId(), revision },
            { rootId, revision: revision + 1 }
          ]) {
            await assert.rejects(
              permissions.assertCall(
                run,
                capability,
                args,
                ref.callId.slice(5),
                undefined,
                workspace
              ),
              /application_call_declaration_required/
            );
          }
        }
        fs.writeFileSync(
          state,
          JSON.stringify({ mapping, ref, projectId: rootId, inputId: accepted.inputId, args })
        );
      }
    });
    if (!standalone) throw Error('missed file publication');
    const journal = (
      await db.query(
        'SELECT evidence FROM local_folder_write_evidence WHERE run_id=? AND call_id=?',
        [runId, 'tool:' + callId]
      )
    ).rows[0];
    if (partialRead) {
      assert.equal(journal, undefined);
      const observed = await db.query(
        'SELECT version FROM local_code_files WHERE project_id=? AND path=?',
        [rootId, path]
      );
      assert.equal(observed.rows[0].version, args.expectedVersion);
    } else assert.equal(JSON.parse(JSON.parse(journal.evidence).scope)[3], rootId);
    fs.writeSync(3, JSON.stringify({ receipt: receipt.receipt }) + '\n');
  } else {
    const { mapping, ref, projectId, inputId } = saved;
    const stage = fs.readdirSync(folder).find((name) => name.startsWith('.keeco-write-'));
    if (stage) {
      const privatePath = stage + '/content';
      const url =
        '/api/v1/projects/' + projectId + '/files/entry?path=' + encodeURIComponent(privatePath);
      // Opening the isolated host can refresh the built-in application's revision.
      // Retry that documented transient response, then assert the path-specific denial.
      let hidden = await host.app.inject({ url, headers });
      const deadline = Date.now() + 5000;
      while (
        hidden.statusCode === 409 &&
        hidden.json().error?.code === 'project_application_changed' &&
        Date.now() < deadline
      ) {
        await delay(50);
        hidden = await host.app.inject({ url, headers });
      }
      assert.equal(hidden.statusCode, 400, hidden.body);
      assert.equal(hidden.json().error.code, 'project_file_invalid_path');
      await assert.rejects(
        ctx.workspaceFiles.exportTree(
          {
            tenantId: owner.tenantId,
            userId: owner.userId
          },
          projectId,
          { path: stage, expectedRevision: 'unknown' }
        ),
        { code: 'project_file_invalid_path' }
      );
    }
    if (action === 'revoke') await switchProjects(false);
    const live = (
      await db.query('SELECT lease_expires_at FROM agent_session_mappings WHERE run_id=?', [
        ref.runId
      ])
    ).rows[0];
    await new Promise((resolve) =>
      setTimeout(resolve, Math.max(0, Date.parse(live.lease_expires_at) - Date.now() + 5))
    );
    const generation = (await store.getRun(ref.runId)).leaseGeneration;
    if (action === 'correction')
      await ledger.recordRunInput({
        runId: ref.runId,
        inputId: newEntityId(),
        role: 'user',
        content: 'Stop before writing.'
      });
    let error;
    try {
      await runFolderBridge({
        db,
        store,
        ledger,
        mapping,
        permissions,
        native,
        capability,
        args,
        callId: ref.callId.slice(5),
        inputId,
        resume: true,
        cancelled: action === 'cancelled' || action === 'edit-retry',
        retryEdit: action === 'edit-retry'
      });
    } catch (cause) {
      error = String(cause);
    }
    assert.equal((await store.getRun(ref.runId)).leaseGeneration, generation + 1);
    assert.notEqual(
      (await ledger.resolveRunForSession(mapping.runtimeSessionId)).writerFence,
      ref.writerFence
    );
    await assert.rejects(call(ref));
    const calls = await ledger.loadCorrelations(ref.runId);
    const record = calls.find((c) => c.callId === ref.callId);
    if (action === 'recover') {
      assert.equal((await store.getRun(ref.runId)).usage.attemptsCreated, calls.length);
      assert.deepEqual(
        calls
          .filter((c) => c.providerOrTool === capability)
          .map((c) => [c.callId, c.attemptId, c.receipt?.outcome]),
        [[ref.callId, ref.attemptId, 'succeeded']]
      );
    }
    const observed = (
      await db.query('SELECT version FROM local_code_files WHERE project_id=? AND path=?', [
        projectId,
        path
      ])
    ).rows[0];
    fs.writeSync(
      3,
      JSON.stringify({ error, receipt: record.receipt ?? null, version: observed.version }) + '\n'
    );
  }
} finally {
  await host.close();
}
