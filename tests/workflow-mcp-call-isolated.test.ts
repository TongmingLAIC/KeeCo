import { fileDigestMcp } from './helpers/file-digest-mcp.js';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import { openSqliteStandardPluginStore, StandardPluginService } from '@keeco/plugin-platform';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import {
  MCP_SCHEMA,
  PLUGIN_SCHEMA,
  parseAgentPluginPackage,
  toStandardPackageSupply
} from '@keeco/imports';
import {
  InstalledMcpOwner,
  openSqliteInstalledMcpStore,
  openSqliteMcpIntentStore,
  createMcpPluginExecutorResolver
} from '@keeco/protocol-mcp';
import { createPluginTarget, type RunRecord, type InvocationContext } from '@keeco/agent-runtime';
import { parseGraphValue, type GraphNodeRequest } from '@keeco/agent-runtime/graph';
import { NativeGraphExecutionPort, type WorkflowExecutionRecord } from '@keeco/execution-plane';
import { StandardMcpSession } from '../apps/api/src/standard-mcp-session.js';

// Actual installed MCP owner + target + SQLite ledgers + SDK HTTP server. The tool
// hashes fresh bytes on disk. Only graph pin metadata is supplied directly;
// this is not a full host/admission/browser test and makes no model calls.
it('sends workflow MCP arguments through the installed executor and keeps revocation effective', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-workflow-mcp-'));
  const cleanup: Array<() => Promise<unknown>> = [() => rm(root, { recursive: true, force: true })];
  const failures: unknown[] = [];
  try {
    const bytes = randomBytes(1031);
    await writeFile(join(root, 'material.bin'), bytes);
    const peer = await fileDigestMcp(root);
    cleanup.push(peer.close);
    const { url, received } = peer;
    const db = await SqliteDatabase.open(join(root, 'test.sqlite'));
    cleanup.push(() => db.close());
    const installed = await openSqliteInstalledMcpStore(db);
    const intents = await openSqliteMcpIntentStore(db);
    const actor = {
      tenantId: newEntityId(),
      subjectId: newEntityId(),
      subjectKind: 'user' as const
    };
    const principal = { ...actor, workspaceId: newEntityId(), source: 'http-session' as const };
    const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore());
    const standardStore = await openSqliteStandardPluginStore(db, async (tenantId) => ({
      kind: 'enterprise',
      id: tenantId
    }));
    const owners: ConstructorParameters<typeof StandardPluginService>[1]['owners'] = {};
    const service = new StandardPluginService(standardStore, {
      artifacts,
      authority: {
        authorize: async (who) =>
          who.tenantId === actor.tenantId && who.subjectId === actor.subjectId
      },
      owners
    });
    const owner = new InstalledMcpOwner({
      store: installed,
      intents,
      artifacts,
      secrets: new SecretsBox({ masterKey: generateMasterKey() }),
      platform: {
        inspect: (...args) => service.inspect(...args),
        authorizeComponent: (...args) => service.authorizeComponent(...args)
      },
      policy: {
        activationPrincipal: async () => principal,
        authorize: async ({ principal: who }) =>
          who.tenantId === actor.tenantId &&
          who.subjectId === actor.subjectId &&
          who.workspaceId === principal.workspaceId
      }
    });
    cleanup.push(() => owner.close());
    owners['mcp-server'] = owner;
    const parsed = parseAgentPluginPackage({
      market: 'agent-plugins',
      files: [
        {
          path: 'plugin.json',
          content: Buffer.from(
            JSON.stringify({
              $schema: PLUGIN_SCHEMA,
              name: 'workflow-file-digest',
              version: '1.0.0'
            })
          )
        },
        {
          path: 'mcp.json',
          content: Buffer.from(
            JSON.stringify({
              $schema: MCP_SCHEMA,
              mcpServers: { files: { type: 'streamable-http', url } }
            })
          )
        }
      ]
    });
    if (!parsed.ok) throw new Error(parsed.error);
    const revision = await service.importPackage(
      actor,
      toStandardPackageSupply(parsed.pkg),
      'import-files',
      null
    );
    const installation = await service.install(actor, {
      packageId: revision.packageId,
      idempotencyKey: 'install-files',
      scopeKind: 'user',
      scopeId: actor.subjectId
    });
    await owner.approve({
      principal,
      installationId: installation.id,
      componentId: 'mcp:files',
      packageDigest: revision.digest,
      expectedRevision: null,
      url,
      addresses: ['127.0.0.1'],
      allowPrivateNetwork: true,
      tools: ['file_digest'],
      headers: {}
    });
    const active = await service.enable(actor, installation.id, installation.controlVersion);
    const target = createPluginTarget([], 'workflow-mcp', [createMcpPluginExecutorResolver(owner)]);
    const session = new StandardMcpSession(
      service,
      owner,
      installed,
      target,
      principal.workspaceId
    );
    const executionPrincipal = {
      tenantId: actor.tenantId,
      workspaceId: principal.workspaceId,
      subject: { kind: 'user' as const, id: actor.subjectId },
      source: 'http-session' as const,
      delegatedBy: null
    };
    const [selected] = await session.compose(executionPrincipal, {
      installationId: active.id,
      controlVersion: active.controlVersion,
      versionPolicy: 'pinned',
      operations: ['mcp:files#file_digest']
    });
    expect(selected?.plugin?.provider).toBeDefined();
    const tool = {
      ...selected!,
      plugin: { ...selected!.plugin!, resolutionDigest: 'isolated-graph-resolution' }
    };
    const runId = newEntityId();
    const graph = new NativeGraphExecutionPort({
      agentPins: null,
      interactions: { poll: async () => null },
      artifacts: {
        execution: async () =>
          ({
            tenantId: actor.tenantId,
            workflowId: newEntityId(),
            runtimeAuthority: 'debug',
            runtimeRevisionId: newEntityId()
          }) as WorkflowExecutionRecord,
        sealedSpec: async () => null,
        pluginDigest: async () => tool.plugin.resolutionDigest,
        agentPluginDigest: async () => undefined,
        agentDebugPluginDigest: async () => undefined
      }
    });
    graph.load = async () => ({
      plan: {
        definition: {
          pluginBindings: [{ id: 'files', pluginDependencyId: 'files-dep' }],
          dependencyRequirements: [
            { id: 'files-dep', revisionDigest: tool.plugin.provider!.definitionRevisionDigest }
          ]
        }
      } as never,
      input: parseGraphValue('{}')
    });
    const args = { name: 'material.bin', operation: 'sha256' };
    const request = {
      node: {
        id: 'digest',
        kind: 'PluginCall',
        config: { pluginCall: { pluginBindingId: 'files', operation: 'file_digest' } }
      },
      input: parseGraphValue(JSON.stringify(args))
    } as GraphNodeRequest;
    const run = {
      id: runId,
      tenantId: actor.tenantId,
      idempotencyKey: `workflow:${newEntityId()}`,
      binding: { tools: [tool] }
    } as unknown as RunRecord;
    const prepared = await graph.prepare(request, run);
    expect(prepared.input).toEqual({ operation: 'file_digest', arguments: args });
    const command = (input: unknown) => {
      const callId = newEntityId(),
        attemptId = newEntityId();
      const invocation: InvocationContext = {
        runId,
        callId,
        attemptId,
        generation: 1,
        bindingDigest: `sha256:${'a'.repeat(64)}`,
        principal,
        modelIdentifier: null,
        modelCatalogId: null,
        modelSemanticDigest: null,
        agentReleaseId: null,
        tool
      };
      return {
        callId,
        attemptId,
        leaseGeneration: 1,
        capabilityId: tool.capability,
        capabilityVersion: tool.capabilityVersion,
        idempotencyKey: `${callId}:${attemptId}`,
        deadlineMs: 5000,
        authorization: {
          tenantId: actor.tenantId,
          workspaceId: principal.workspaceId,
          subject: actor.subjectId,
          grants: []
        },
        target: { id: 'workflow-mcp', kind: 'local-trusted' as const },
        input: { ...(input as Record<string, unknown>), invocation }
      };
    };
    // The former flat envelope is rejected before contacting the tool.
    expect((await target.execute(command({ ...args, operation: 'file_digest' }))).outcome).not.toBe(
      'succeeded'
    );
    expect(received).toEqual([]);
    const receipt = await target.execute(command(prepared.input));
    expect(receipt.outcome).toBe('succeeded');
    expect(receipt.output).toMatchObject({ state: 'succeeded', sendAttempts: 1, replay: false });
    expect(JSON.stringify(receipt.output)).toContain(
      createHash('sha256').update(bytes).digest('hex')
    );
    expect(received).toEqual([args]);
    await service.disable(actor, active.id, active.controlVersion);
    expect((await target.execute(command(prepared.input))).outcome).not.toBe('succeeded');
    expect(received).toEqual([args]);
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
    throw new AggregateError(failures, 'Workflow MCP verification or cleanup failed');
}, 30000);
