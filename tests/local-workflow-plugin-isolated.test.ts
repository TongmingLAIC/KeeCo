import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { openSqliteInstalledMcpStore } from '@keeco/protocol-mcp';
import { newEntityId } from '@keeco/ids';
import { MCP_SCHEMA, PLUGIN_SCHEMA } from '@keeco/imports';
import {
  WorkflowAuthoringService,
  WorkflowDebugService,
  WorkflowLifecycleService,
  openSqliteAgentPlatformStore
} from '@keeco/plugins/agents';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import {
  baseNode,
  definition,
  edge,
  start,
  end,
  literal
} from './helpers/graph-driver-fixtures.js';
import { fileDigestMcp } from './helpers/file-digest-mcp.js';
import { fileDigestStdioPackage } from './helpers/file-digest-stdio.js';
import { workflowDigest } from '../packages/execution-plane/src/harness/workflow-interactions.js';

// Full host, real installed HTTP or stdio MCP tool, actual workflow/Run/session pumps.
// No model node or provider: file_digest reads fresh bytes from the isolated directory.
it.each(['streamable-http', 'stdio'] as const)(
  'runs installed %s MCP workflow pins through local admission and revalidates after restart',
  async (transport) => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-workflow-plugin-host-'));
    const failures: unknown[] = [];
    const cleanup: Array<() => Promise<unknown>> = [
      () => rm(root, { recursive: true, force: true })
    ];
    let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
    try {
      const bytes = randomBytes(2059);
      await writeFile(join(root, 'material.bin'), bytes);
      const peer = transport === 'streamable-http' ? await fileDigestMcp(root) : undefined;
      if (peer) cleanup.push(peer.close);
      const stdio = transport === 'stdio' ? await fileDigestStdioPackage(root, bytes) : undefined;
      const calls = async () => (peer ? peer.received : stdio!.calls());
      const approval = stdio?.approval ?? {
        url: peer!.url,
        addresses: ['127.0.0.1'],
        allowPrivateNetwork: true,
        headers: {}
      };
      const socket = createServer();
      await new Promise<void>((done) => socket.listen(0, '127.0.0.1', done));
      const port = (socket.address() as { port: number }).port;
      await new Promise<void>((done, reject) =>
        socket.close((error) => (error ? reject(error) : done()))
      );
      const origin = `http://127.0.0.1:${port}`,
        cookieName = `workflow_plugin_${process.pid}`,
        key = randomBytes(32);
      const config = configSchema.parse({
        server: { port },
        personal: { dataRoot: join(root, 'data') },
        artifacts: { directory: join(root, 'attachments') },
        identity: { mode: 'local-default', localOrigin: origin, cookieName },
        logging: { level: 'silent' }
      });
      const launch = () =>
        startPersonalLocal(config, {
          admissionRuns: true,
          hostKey: {
            id: 'workflow-plugin',
            state: async () => 'available',
            current: async () => ({ keyId: 'workflow-plugin', key }),
            historical: async () => null,
            close: async () => {}
          }
        });
      host = await launch();
      cleanup.push(async () => {
        await host?.close();
      });
      const boot = await host.owners.bootstrap({
        ip: '127.0.0.1',
        userAgent: 'isolated-workflow-plugin'
      });
      const headers = {
        host: `127.0.0.1:${port}`,
        origin,
        cookie: `${cookieName}=${boot.token}`
      };
      const api = async (url: string, payload?: Record<string, unknown>, expected?: number) => {
        const response = await host!.app.inject({
          method: payload ? 'POST' : 'GET',
          url,
          headers,
          ...(payload ? { payload } : {})
        });
        if (expected !== undefined) expect(response.statusCode, response.body).toBe(expected);
        else {
          if (
            response.statusCode >= 300 &&
            url.includes('/standard-plugins/installations/') &&
            url.endsWith('/enable')
          ) {
            const inspection = await host!.app.inject({
              method: 'GET',
              url: url.replace(/\/enable$/, ''),
              headers
            });
            const store = await openSqliteInstalledMcpStore(host!.runtime.context.sqliteDatabase);
            const bindingFailures = await store.transact(
              String(inspection.json().installation.tenantId),
              (state) => state.bindings.map(({ state, failure }) => ({ state, failure }))
            );
            throw new Error(
              `${response.body}: ${JSON.stringify(bindingFailures)}: ${inspection.body}`
            );
          }
          expect(response.statusCode, response.body).toBeLessThan(300);
        }
        return response.json();
      };
      const until = async <T>(read: () => Promise<T>, accept: (row: T) => boolean) => {
        const deadline = Date.now() + 30000;
        let row: T;
        do {
          row = await read();
          if (accept(row)) return row;
          await delay(100);
        } while (Date.now() < deadline);
        throw new Error('Workflow plugin did not settle: ' + JSON.stringify(row));
      };
      const actor = { tenantId: boot.owner.tenantId, actor: boot.owner.userId };
      const imported = await api('/api/v1/standard-plugins/imports', {
        idempotencyKey: 'digest-import',
        files: [
          {
            path: 'plugin.json',
            contentBase64: Buffer.from(
              JSON.stringify({
                $schema: PLUGIN_SCHEMA,
                name: 'workflow-file-digest',
                version: '1.0.0'
              })
            ).toString('base64')
          },
          {
            path: 'mcp.json',
            contentBase64: Buffer.from(
              JSON.stringify({
                $schema: MCP_SCHEMA,
                mcpServers: { files: stdio?.config ?? { type: 'streamable-http', url: peer!.url } }
              })
            ).toString('base64')
          },
          ...(stdio?.files ?? [])
        ]
      });
      const installed = await api('/api/v1/standard-plugins/installations', {
        packageId: imported.revision.packageId,
        idempotencyKey: 'digest-install',
        scopeKind: 'user',
        scopeId: actor.actor
      });
      await api('/api/v1/mcp/approvals', {
        installationId: installed.id,
        componentId: 'mcp:files',
        packageDigest: imported.revision.digest,
        expectedRevision: null,
        ...approval,
        tools: ['file_digest'],
        headers: {}
      });
      const active = await api(`/api/v1/standard-plugins/installations/${installed.id}/enable`, {
        expectedControlVersion: installed.controlVersion
      });
      const other = await api('/api/v1/standard-plugins/installations', {
        packageId: imported.revision.packageId,
        idempotencyKey: 'digest-install-other',
        scopeKind: 'tenant'
      });
      await api('/api/v1/mcp/approvals', {
        installationId: other.id,
        componentId: 'mcp:files',
        packageDigest: imported.revision.digest,
        expectedRevision: null,
        ...approval,
        tools: ['file_digest'],
        headers: {}
      });
      await api(`/api/v1/standard-plugins/installations/${other.id}/enable`, {
        expectedControlVersion: other.controlVersion
      });
      const { data: tools } = await api('/api/v1/agents/mcp-tools?scope=own');
      expect(tools).toHaveLength(2);
      const plugin = tools.find(
        (tool: { installationHandle: string }) => tool.installationHandle === installed.id
      );
      const alternative = tools.find(
        (tool: { installationHandle: string }) => tool.installationHandle === other.id
      );
      expect(plugin.installationHandle).toBe(installed.id);
      const platform = await openSqliteAgentPlatformStore(host.runtime.context.sqliteDatabase);
      const authoring = new WorkflowAuthoringService(platform),
        debug = new WorkflowDebugService(platform),
        lifecycle = new WorkflowLifecycleService(platform);
      const spec = definition(
        [
          start(),
          {
            ...baseNode('approval'),
            kind: 'HumanApproval',
            config: {
              humanApproval: {
                policyRef: 'named',
                approverUserIds: [actor.actor],
                approvalMode: 'all',
                timeoutSeconds: 300
              }
            }
          },
          {
            ...baseNode('digest'),
            kind: 'PluginCall',
            config: { pluginCall: { pluginBindingId: 'files', operation: 'file_digest' } },
            inputs: [
              { name: 'name', schemaRef: '#/schemas/text', expression: literal('material.bin') },
              { name: 'operation', schemaRef: '#/schemas/text', expression: literal('sha256') }
            ]
          },
          end(),
          { ...end(), id: 'timeout-end' }
        ],
        [
          edge('start', 'approval'),
          edge('approval', 'digest'),
          edge('approval', 'timeout-end', 'timeout'),
          edge('digest', 'end')
        ]
      );
      spec.dependencyRequirements = [
        { id: plugin.pluginKey, kind: 'plugin', revisionDigest: plugin.definitionRevisionDigest }
      ];
      spec.pluginBindings = [
        {
          id: 'files',
          pluginDependencyId: plugin.pluginKey,
          operations: ['file_digest'],
          packageSource: {
            installationHandle: installed.id,
            componentKey: plugin.componentKey
          }
        }
      ];
      const { workflow } = await authoring.createWorkflow({
        ...actor,
        name: 'Installed file digest',
        spec
      });
      const target = { ...actor, workflowId: workflow.id };
      const { candidate } = await lifecycle.createCandidate(target);
      const query = `workflowId=${workflow.id}&candidateId=${candidate.id}`;
      const selections = [
        {
          bindingId: 'files',
          package: {
            installationHandle: plugin.installationHandle,
            projectionDigest: plugin.projectionDigest,
            componentKey: plugin.componentKey,
            definitionRevisionDigest: plugin.definitionRevisionDigest
          }
        }
      ];
      const wrongSource = await api(
        `/api/v1/workflows/candidates/plugin-resolutions?${query}`,
        {
          selections: [
            {
              bindingId: 'files',
              package: {
                installationHandle: alternative.installationHandle,
                componentKey: alternative.componentKey,
                projectionDigest: alternative.projectionDigest,
                definitionRevisionDigest: alternative.definitionRevisionDigest
              }
            }
          ]
        },
        409
      );
      expect(JSON.stringify(wrongSource)).toContain('plugin_resolution_binding_conflict');
      const resolutions = await api(
        `/api/v1/workflows/candidates/plugin-resolutions?${query}`,
        { selections },
        201
      );
      expect(
        (
          await host.app.inject({
            method: 'GET',
            url: '/api/v1/agents/mcp-tools?scope=own',
            headers: { host: headers.host, origin }
          })
        ).statusCode
      ).toBe(401);
      expect(
        (
          await host.app.inject({
            method: 'GET',
            headers: { host: headers.host, origin },
            url: `/api/v1/workflows/candidates/plugin-resolutions?${query}`
          })
        ).statusCode
      ).toBe(401);
      expect(resolutions[0].sourceId).toBe(installed.id);
      expect(resolutions[0].mcp.transport).toBe(transport);
      if (transport === 'stdio') {
        expect(resolutions[0].mcp.endpoint).toBeUndefined();
        expect(resolutions[0].mcp.executableId).toBeTruthy();
        expect(JSON.stringify(resolutions)).not.toContain(root);
        expect(JSON.stringify(resolutions)).not.toContain('WORKFLOW_DIGEST_LOG');
      }
      expect(await api(`/api/v1/workflows/candidates/plugin-resolutions?${query}`)).toEqual(
        resolutions
      );
      const stranger = await authoring.createWorkflow({
        tenantId: actor.tenantId,
        actor: newEntityId(),
        name: 'Other owner',
        spec
      });
      const foreign = await lifecycle.createCandidate({
        tenantId: actor.tenantId,
        actor: stranger.workflow.createdBy,
        workflowId: stranger.workflow.id
      });
      await api(
        `/api/v1/workflows/candidates/plugin-resolutions?workflowId=${stranger.workflow.id}&candidateId=${foreign.candidate.id}`,
        { selections },
        403
      );
      await api(
        `/api/v1/workflows/candidates/plugin-resolutions?candidateId=${foreign.candidate.id}`,
        undefined,
        403
      );
      const { snapshot } = await debug.createDebugSnapshot(target);
      const { revision } = await debug.compileDebugRuntimeRevision({
        ...target,
        snapshotId: snapshot.id,
        candidateId: candidate.id
      });
      const debugExecution = await api(
        `/api/v1/workflows/debug-runtime-revisions/executions?workflowId=${workflow.id}&workflowDebugRuntimeRevisionId=${revision.id}`,
        { payload: 'digest', deliveryKey: 'debug-digest' }
      );
      await lifecycle.recordValidation({ ...target, candidateId: candidate.id });
      const admitted = await lifecycle.admitCandidate({ ...target, candidateId: candidate.id });
      expect(admitted.revision).toBeTruthy();
      const published = await lifecycle.publishRelease({
        ...target,
        revisionId: admitted.revision!.id,
        channel: 'stable',
        environmentId: newEntityId()
      });
      const installationUrl = '/api/self/v1/workflow-installations';
      const installBody = { workflowId: workflow.id, releaseId: published.release.id };
      await api(installationUrl, { ...installBody, accountId: newEntityId() }, 400);
      await api(installationUrl, { ...installBody, workflowId: stranger.workflow.id }, 403);
      expect(
        (
          await host.app.inject({
            method: 'GET',
            url: installationUrl,
            headers: { host: headers.host, origin }
          })
        ).statusCode
      ).toBe(401);
      let installation = await api(installationUrl, installBody, 201);
      expect(installation.ownerId).toBe(boot.owner.ownerId);
      expect(installation.runtimeRevisionId).toBe(published.runtimeRevision.id);
      await api(installationUrl, installBody, 409);
      expect((await api(installationUrl)).data).toEqual([installation]);
      await api(
        '/api/runtime/v1/executions',
        {
          installationId: installation.id,
          installationVersion: 1,
          runtimeRevisionId: published.runtimeRevision.id,
          payload: 'digest'
        },
        400
      );
      await api(
        '/api/runtime/v1/executions',
        {
          installationId: installation.id,
          payload: 'digest'
        },
        400
      );
      const submit = (deliveryKey: string) =>
        api('/api/runtime/v1/executions', {
          installationId: installation.id,
          installationVersion: installation.version,
          payload: 'digest',
          deliveryKey
        });
      const production = await submit('production-digest');
      const observe = (id: string) =>
        api(`/api/runtime/v1/executions/observation?executionID=${id}`);
      const waitForApproval = (id: string) =>
        until(
          () => observe(id),
          (row) => row.humanTasks.length > 0 || row.execution.status === 'failed'
        );
      const approve = async (id: string) => {
        const pending = await waitForApproval(id);
        expect(pending.execution.status, JSON.stringify(pending)).toBe('running');
        const task = pending.humanTasks[0];
        await api(`/api/runtime/v1/human-tasks/decisions?humanTaskID=${task.id}`, {
          expectedVersion: task.version,
          approved: true,
          decisionKey: `approve:${id}`,
          decisionDigest: workflowDigest({ approved: true })
        });
      };
      const settle = async (id: string) => {
        const detail = await api(`/api/runtime/v1/executions/detail?executionID=${id}`);
        const session = await host!.runtime.context.personalLocalSessions.store.getSession(
          { tenantId: actor.tenantId },
          detail.sessionId
        );
        expect(session?.mainRunId).toBeTruthy();
        return until(
          async () => {
            const calls = await host!.runs!.store.listCalls(session!.mainRunId!);
            for (const call of calls)
              if (call.approval?.status === 'pending') {
                expect(call.capabilityId).toBe(`plugin.${plugin.pluginKey}`);
                expect(call.input).toMatchObject({
                  operation: 'file_digest',
                  arguments: { name: 'material.bin', operation: 'sha256' }
                });
                await api(`/api/v1/runs/${session!.mainRunId}/approvals/${call.id}`, {
                  requestDigest: call.approval.requestDigest,
                  decision: 'approved'
                });
              }
            return observe(id);
          },
          (row) => ['succeeded', 'failed', 'cancelled'].includes(row.execution.status)
        );
      };
      for (const id of [debugExecution.executionId, production.id]) {
        if (id === production.id) {
          await waitForApproval(id);
          installation = await api(`${installationUrl}/${installation.id}/remove`, {
            expectedVersion: installation.version
          });
          const refused = await api(
            '/api/runtime/v1/executions',
            {
              installationId: installation.id,
              installationVersion: installation.version,
              payload: 'digest',
              deliveryKey: 'removed-installation'
            },
            409
          );
          expect(refused.error.code).toBe('workflow_installation_removed');
          expect((await api(installationUrl)).data).toEqual([]);
        }
        await approve(id);
        const finished = await settle(id);
        expect(finished.execution.status, JSON.stringify(finished)).toBe('succeeded');
        const detail = await api(`/api/runtime/v1/executions/detail?executionID=${id}`);
        expect(detail.sessionId).toBeTruthy();
        const session = await host.runtime.context.personalLocalSessions.store.getSession(
          { tenantId: actor.tenantId },
          detail.sessionId
        );
        const calls = await host.runs!.store.listCalls(session!.mainRunId!);
        expect(calls.filter((call) => call.kind === 'model')).toHaveLength(0);
        const tools = calls.filter((call) => call.kind === 'tool');
        expect(tools).toHaveLength(1);
        expect(tools[0]!.status).toBe('succeeded');
        expect(JSON.stringify(tools[0]!.result)).toContain(
          createHash('sha256').update(bytes).digest('hex')
        );
        await until(
          () => api(`/api/v1/sessions/${detail.sessionId}/items`),
          (row) =>
            row.items.some(
              (item: { kind: string; payload: unknown }) =>
                item.kind === 'agent_message' && JSON.stringify(item.payload).includes('done')
            )
        );
      }
      const removedId = installation.id;
      installation = await api(`${installationUrl}/${installation.id}/update`, {
        expectedVersion: installation.version,
        releaseId: published.release.id
      });
      expect(installation.id).toBe(removedId);
      expect(installation.version).toBe(3);
      await api(
        '/api/runtime/v1/executions',
        {
          installationId: installation.id,
          installationVersion: 1,
          payload: 'digest',
          deliveryKey: 'stale-installation'
        },
        409
      );
      expect(await calls()).toHaveLength(2);
      const pending = await submit('production-revoke');
      const before = await waitForApproval(pending.id);
      expect(before.humanTasks).toHaveLength(1);
      const priorPids = stdio ? (await stdio.calls()).map(({ pid }) => pid) : [];
      await host.close();
      for (const pid of new Set(priorPids))
        expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
      host = undefined;
      host = await launch();
      expect(await api(`${installationUrl}/${installation.id}`)).toEqual(installation);
      expect((await waitForApproval(pending.id)).humanTasks[0].id).toBe(before.humanTasks[0].id);
      expect(
        (await api('/api/v1/agents/mcp-tools?scope=own')).data.find(
          (item: { installationHandle: string }) => item.installationHandle === installed.id
        ).projectionDigest
      ).toBe(plugin.projectionDigest);
      const disabled = await api(`/api/v1/standard-plugins/installations/${installed.id}/disable`, {
        expectedControlVersion: active.controlVersion
      });
      await approve(pending.id);
      const refused = await settle(pending.id);
      expect(refused.execution.status).toBe('failed');
      expect(await calls()).toHaveLength(2);
      expect(
        (await api('/api/v1/agents/mcp-tools?scope=own')).data.map(
          (item: { installationHandle: string }) => item.installationHandle
        )
      ).toEqual([other.id]);
      await api(`/api/v1/workflows/candidates/plugin-resolutions?${query}`, { selections }, 409);
      // The same installed package becomes executable again, but its new acquisition
      // must not silently replace the source revision fixed by this workflow.
      await api(`/api/v1/standard-plugins/installations/${installed.id}/enable`, {
        expectedControlVersion: disabled.controlVersion
      });
      const current = (await api('/api/v1/agents/mcp-tools?scope=own')).data;
      expect(current).toHaveLength(2);
      expect(
        current.find(
          (item: { installationHandle: string }) => item.installationHandle === installed.id
        ).projectionDigest
      ).not.toBe(plugin.projectionDigest);
      const stale = await submit('stale-provider');
      const rejected = await until(
        () => observe(stale.id),
        (row) => row.execution.status === 'failed'
      );
      expect(rejected.execution.failureCode).toMatch(/^plugin_operation_revoked:/);
      expect(await calls()).toHaveLength(2);
    } catch (error) {
      failures.push(error);
    } finally {
      for (const close of cleanup.reverse())
        try {
          await close();
        } catch (error) {
          failures.push(error);
        }
    }
    if (failures.length)
      throw new AggregateError(failures, 'Local workflow plugin verification or cleanup failed');
  },
  120000
);
