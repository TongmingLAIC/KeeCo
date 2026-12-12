import { fixtures } from './helpers/graph-driver-fixtures.js';
import { newEntityId } from '@keeco/ids';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import {
  AgentAuthoringService,
  AgentPlatformError,
  InMemoryAgentPlatformStore,
  WorkflowAuthoringService,
  emptyEditorDocument,
  fingerprintSpec,
  parseAgentSpec,
  type AgentPlatformStore,
  type AgentSpec,
  SqlAgentPlatformStore
} from '@keeco/agent-platform';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

/**
 * P12a core: authoring semantics ported from the legacy Go domain — create
 * idempotency fingerprint pairs, draft/editor CAS, zoom floor, draft-tolerant
 * fingerprinting vs strict canonicalization, immutable revision pins, and
 * total tenant isolation. Runs the identical contract against the in-memory
 * and PostgreSQL adapters.
 *
 * T1 adds the unified save contract: workflow binding and avatar identity
 * commit with the draft in one transaction (dual CAS), so a failed save
 * never leaves a half-updated association behind.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const validSpec = (name = 'Support Bot'): AgentSpec =>
  parseAgentSpec({
    apiVersion: 'agent.tlaic.io/v1alpha1',
    kind: 'Agent',
    metadata: { key: 'support-bot', name, tags: ['b', 'a'] },
    instructions: { system: 'You help users.' },
    graph: {
      nodes: [{ id: 'start', kind: 'llm', name: 'Start' }],
      controlEdges: []
    },
    triggerContract: { triggers: [{ id: 't1', kind: 'conversation' }] }
  });

interface Harness {
  service: AgentAuthoringService;
  store: AgentPlatformStore;
}

function contractSuite(label: string, make: () => Promise<Harness>): void {
  describe(`agent platform core (${label})`, () => {
    it('creates the agent + draft + editor trio with a fingerprinted draft', async () => {
      const { service } = await make();
      const { agent, replayed } = await service.createAgent({
        tenantId: 't1',
        name: 'Support Bot',
        actor: 'user-1'
      });
      expect(replayed).toBe(false);
      expect(agent.version).toBe(1);
      const draft = await service.getDraft('t1', agent.id);
      expect(draft.spec.apiVersion).toBe('agent.tlaic.io/v1alpha1');
      expect(draft.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
      const editor = await service.getEditorDocument('t1', agent.id);
      expect(editor.viewVersion).toBe(1);
      expect(editor.document.viewport.zoom).toBe(1);
    });

    it('replays create idempotency by fingerprint and conflicts on divergence', async () => {
      const { service } = await make();
      const first = await service.createAgent({
        tenantId: 't1',
        name: 'Bot',
        actor: 'user-1',
        spec: validSpec('Bot'),
        idempotencyKey: 'create-1'
      });
      const replay = await service.createAgent({
        tenantId: 't1',
        name: 'Bot',
        actor: 'user-1',
        spec: validSpec('Bot'),
        idempotencyKey: 'create-1'
      });
      expect(replay.replayed).toBe(true);
      expect(replay.agent.id).toBe(first.agent.id);
      await expect(
        service.createAgent({
          tenantId: 't1',
          name: 'Bot',
          actor: 'user-1',
          spec: validSpec('Different Bot'),
          idempotencyKey: 'create-1'
        })
      ).rejects.toMatchObject({ code: 'agent_idempotency_conflict' });
      // A key alone without its fingerprint pair is rejected up front.
      await expect(
        service.createAgent({
          tenantId: 't1',
          name: 'Bot',
          actor: 'user-1',
          spec: validSpec(),
          idempotencyKey: 'bad	key'
        })
      ).rejects.toMatchObject({ code: 'agent_invalid' });
    });

    it('keeps legacy workflow binding and the native draft atomic', async () => {
      const { service, store } = await make();
      const workflows = new WorkflowAuthoringService(store);
      const { workflow } = await workflows.createWorkflow({
        tenantId: 't1',
        name: 'Workflow',
        actor: 'user-1'
      });
      const { agent } = await service.createAgent({
        tenantId: 't1',
        name: 'Native',
        actor: 'user-1',
        spec: fixtures.agent
      });
      const original = await service.getDraft('t1', agent.id);
      await workflows.bindWorkflow({
        tenantId: 't1',
        agentId: agent.id,
        workflowId: workflow.id,
        actor: 'user-1'
      });
      const bound = await service.getDraft('t1', agent.id);
      expect(bound.spec).toMatchObject({ workflowId: workflow.id });
      expect(bound.version).toBe(original.version + 1);
      expect(bound.digest).toBe(fingerprintSpec(bound.spec).digest);
      await expect(
        service.updateDraft({
          tenantId: 't1',
          agentId: agent.id,
          expectedVersion: original.version,
          spec: original.spec,
          actor: 'user-1'
        })
      ).rejects.toMatchObject({ code: 'agent_version_conflict' });
      expect((await service.getAgent('t1', agent.id)).boundWorkflowId).toBe(workflow.id);
      await workflows.unbindWorkflow({ tenantId: 't1', agentId: agent.id, actor: 'user-1' });
      const cleared = await service.getDraft('t1', agent.id);
      expect(cleared.spec).not.toHaveProperty('workflowId');
      expect(cleared.version).toBe(bound.version + 1);
      expect((await service.getAgent('t1', agent.id)).boundWorkflowId).toBeNull();
    });

    it('updates drafts under CAS and re-fingerprints the digest', async () => {
      const { service } = await make();
      const { agent } = await service.createAgent({
        tenantId: 't1',
        name: 'Bot',
        actor: 'user-1',
        spec: validSpec()
      });
      const draft = await service.getDraft('t1', agent.id);
      await expect(
        service.updateDraft({
          tenantId: 't1',
          agentId: agent.id,
          expectedVersion: 99,
          spec: validSpec('V2'),
          actor: 'user-1'
        })
      ).rejects.toMatchObject({ code: 'agent_version_conflict' });
      const updated = await service.updateDraft({
        tenantId: 't1',
        agentId: agent.id,
        expectedVersion: draft.version,
        spec: validSpec('V2'),
        actor: 'user-2'
      });
      expect(updated.version).toBe(draft.version + 1);
      expect(updated.updatedBy).toBe('user-2');
      expect(updated.digest).not.toBe(draft.digest);
    });

    it('commits draft + binding + avatar atomically and never half-updates on CAS failure', async () => {
      const { service, store } = await make();
      const workflows = new WorkflowAuthoringService(store);
      const { workflow } = await workflows.createWorkflow({
        tenantId: 'ta',
        name: '报销流程',
        actor: 'user-1'
      });
      const attachmentRef = 'attachment:0192a7c5-8f1e-7abc-9def-0123456789ab';
      const { agent } = await service.createAgent({
        tenantId: 'ta',
        name: 'Bot',
        actor: 'user-1',
        spec: validSpec()
      });
      const draft = await service.getDraft('ta', agent.id);

      // Unified save: spec, binding, and avatar commit in one transaction.
      const saved = await service.updateDraft({
        tenantId: 'ta',
        agentId: agent.id,
        expectedVersion: draft.version,
        spec: validSpec('V2'),
        actor: 'user-2',
        boundWorkflowId: workflow.id,
        avatarRef: attachmentRef
      });
      expect(saved.version).toBe(draft.version + 1);
      expect(saved.digest).not.toBe(draft.digest);
      const bound = await service.getAgent('ta', agent.id);
      expect(bound).toMatchObject({
        boundWorkflowId: workflow.id,
        avatarRef: attachmentRef,
        version: agent.version + 1,
        updatedBy: 'user-2'
      });

      // Spec-only saves leave agent identity and its version untouched.
      const specOnly = await service.updateDraft({
        tenantId: 'ta',
        agentId: agent.id,
        expectedVersion: saved.version,
        spec: validSpec('V3'),
        actor: 'user-1'
      });
      expect((await service.getAgent('ta', agent.id)).version).toBe(bound.version);

      // A concurrent legacy bind that bumped the agent row fails the whole
      // save: the draft CAS alone would pass, but the association must never
      // end up half-updated. Serve the service a stale agent row (version 1)
      // to force the agent CAS against the real row.
      const staleStore: AgentPlatformStore = new Proxy(store, {
        get(target, prop) {
          if (prop === 'getAgent') {
            return async (tenantId: string, id: string) => {
              const row = await target.getAgent(tenantId, id);
              return row && row.id === agent.id ? { ...row, version: 1 } : row;
            };
          }
          const value = Reflect.get(target, prop, target) as unknown;
          return typeof value === 'function'
            ? (value as (...args: unknown[]) => unknown).bind(target)
            : value;
        }
      });
      const staleService = new AgentAuthoringService(staleStore);
      const beforeFailure = await service.getDraft('ta', agent.id);
      await expect(
        staleService.updateDraft({
          tenantId: 'ta',
          agentId: agent.id,
          expectedVersion: beforeFailure.version,
          spec: validSpec('V4'),
          actor: 'user-2',
          avatarRef: '/agent-avatars/other.png'
        })
      ).rejects.toMatchObject({ code: 'agent_version_conflict' });
      expect(await service.getDraft('ta', agent.id)).toMatchObject({
        version: beforeFailure.version,
        digest: beforeFailure.digest
      });
      expect(await service.getAgent('ta', agent.id)).toMatchObject({
        version: bound.version,
        boundWorkflowId: workflow.id,
        avatarRef: attachmentRef
      });

      // Unbind and avatar clear ride the same transaction.
      const unbound = await service.updateDraft({
        tenantId: 'ta',
        agentId: agent.id,
        expectedVersion: specOnly.version,
        spec: validSpec('V5'),
        actor: 'user-2',
        boundWorkflowId: null,
        avatarRef: null
      });
      expect(unbound.version).toBe(specOnly.version + 1);
      expect(await service.getAgent('ta', agent.id)).toMatchObject({
        boundWorkflowId: null,
        avatarRef: null
      });
    });

    it('creates with the binding and avatar in the trio and refuses dangling workflows', async () => {
      const { service, store } = await make();
      const workflows = new WorkflowAuthoringService(store);
      const { workflow } = await workflows.createWorkflow({
        tenantId: 'tb',
        name: '审批流',
        actor: 'user-1'
      });
      const staticRef = '/agent-avatars/office-avatar-01.png';
      const { agent } = await service.createAgent({
        tenantId: 'tb',
        name: 'Bound Bot',
        actor: 'user-1',
        boundWorkflowId: workflow.id,
        avatarRef: staticRef
      });
      expect(agent.boundWorkflowId).toBe(workflow.id);
      expect(agent.avatarRef).toBe(staticRef);
      expect(await service.getAgent('tb', agent.id)).toMatchObject({
        boundWorkflowId: workflow.id,
        avatarRef: staticRef
      });

      // Existence proof up front: a create naming a missing workflow leaves
      // nothing behind — no orphan agent bound to a dangling id.
      await expect(
        service.createAgent({
          tenantId: 'tb',
          name: 'Ghost Bind',
          actor: 'user-1',
          boundWorkflowId: 'wf-missing'
        })
      ).rejects.toMatchObject({ code: 'workflow_not_found' });
      expect((await service.listAgents('tb')).map(({ name }) => name)).toEqual(['Bound Bot']);

      // Rebinding to a missing workflow fails without touching draft or identity.
      const draft = await service.getDraft('tb', agent.id);
      await expect(
        service.updateDraft({
          tenantId: 'tb',
          agentId: agent.id,
          expectedVersion: draft.version,
          spec: validSpec('Rebind'),
          actor: 'user-2',
          boundWorkflowId: 'wf-missing'
        })
      ).rejects.toMatchObject({ code: 'workflow_not_found' });
      expect(await service.getDraft('tb', agent.id)).toMatchObject({
        version: draft.version,
        digest: draft.digest
      });
      expect(await service.getAgent('tb', agent.id)).toMatchObject({
        version: agent.version,
        boundWorkflowId: workflow.id
      });
    });

    it('accepts only rooted static paths and attachment ids as avatar references', async () => {
      const { service } = await make();
      const rejected = [
        'data:image/png;base64,AAAA',
        `attachment:${'x'.repeat(36)}`,
        `/${'a'.repeat(513)}`,
        'agent-avatars/relative.png'
      ];
      for (const avatarRef of rejected) {
        await expect(
          service.createAgent({ tenantId: 'tc', name: 'Bad Avatar', actor: 'user-1', avatarRef })
        ).rejects.toMatchObject({ code: 'agent_invalid' });
      }
      expect(await service.listAgents('tc')).toEqual([]);

      // The update path refuses the same shapes without touching the draft.
      const { agent } = await service.createAgent({
        tenantId: 'tc',
        name: 'Bot',
        actor: 'user-1',
        spec: validSpec()
      });
      const draft = await service.getDraft('tc', agent.id);
      await expect(
        service.updateDraft({
          tenantId: 'tc',
          agentId: agent.id,
          expectedVersion: draft.version,
          spec: validSpec('Bad Avatar'),
          actor: 'user-1',
          avatarRef: 'data:image/png;base64,AAAA'
        })
      ).rejects.toMatchObject({ code: 'agent_invalid' });
      expect(await service.getDraft('tc', agent.id)).toMatchObject({ version: draft.version });
    });

    it('saves incomplete drafts but refuses identity violations', async () => {
      const { service } = await make();
      // Dangling edge: fingerprint path (save) must accept, validation reports.
      const incomplete = parseAgentSpec({
        apiVersion: 'agent.tlaic.io/v1alpha1',
        kind: 'Agent',
        metadata: { key: 'wip', name: 'WIP' },
        graph: { nodes: [], controlEdges: [{ from: 'ghost', to: 'nowhere' }] }
      });
      const { agent } = await service.createAgent({
        tenantId: 't1',
        name: 'WIP',
        actor: 'user-1',
        spec: incomplete
      });
      const issues = await service.validateDraft('t1', agent.id);
      expect(issues.some((i) => i.code === 'edge_from_dangling' && i.severity === 'error')).toBe(
        true
      );
      await expect(
        service.createAgent({
          tenantId: 't1',
          name: 'Bad',
          actor: 'user-1',
          spec: { apiVersion: 'v9', kind: 'Robot', metadata: { key: 'x', name: 'x' } }
        })
      ).rejects.toMatchObject({ code: 'agent_invalid' });
    });

    it('enforces the editor zoom floor and view CAS', async () => {
      const { service } = await make();
      const { agent } = await service.createAgent({
        tenantId: 't1',
        name: 'Bot',
        actor: 'user-1'
      });
      const editor = await service.getEditorDocument('t1', agent.id);
      const document = emptyEditorDocument();
      const tooSmall = {
        ...document,
        viewport: { ...document.viewport, zoom: 0.001 }
      };
      await expect(
        service.updateEditorDocument({
          tenantId: 't1',
          agentId: agent.id,
          expectedViewVersion: 1,
          document: tooSmall,
          actor: 'user-1'
        })
      ).rejects.toMatchObject({ code: 'agent_invalid' });
      const moved = {
        ...document,
        nodeViews: [{ nodeId: 'start', x: 10, y: 20, width: 200, height: 80 }]
      };
      const saved = await service.updateEditorDocument({
        tenantId: 't1',
        agentId: agent.id,
        expectedViewVersion: editor.viewVersion,
        document: moved,
        actor: 'user-1'
      });
      expect(saved.viewVersion).toBe(2);
      expect(saved.viewDigest).not.toBe(editor.viewDigest);
      await expect(
        service.updateEditorDocument({
          tenantId: 't1',
          agentId: agent.id,
          expectedViewVersion: 1,
          document: moved,
          actor: 'user-1'
        })
      ).rejects.toMatchObject({ code: 'agent_version_conflict' });
    });

    it('pins immutable revisions only from valid specs, idempotently', async () => {
      const { service } = await make();
      const invalid = await service.createAgent({
        tenantId: 't1',
        name: 'Broken',
        actor: 'user-1',
        spec: parseAgentSpec({
          apiVersion: 'agent.tlaic.io/v1alpha1',
          kind: 'Agent',
          metadata: { key: '', name: '' },
          graph: { nodes: [], controlEdges: [{ from: 'x', to: 'y' }] }
        })
      });
      await expect(
        service.pinRevision({ tenantId: 't1', agentId: invalid.agent.id, actor: 'user-1' })
      ).rejects.toMatchObject({ code: 'agent_spec_not_valid' });

      const { agent } = await service.createAgent({
        tenantId: 't1',
        name: 'Bot',
        actor: 'user-1',
        spec: validSpec()
      });
      const pinned = await service.pinRevision({ tenantId: 't1', agentId: agent.id, actor: 'u' });
      expect(pinned.revisionDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(pinned.candidateId).toBeNull();
      const again = await service.pinRevision({ tenantId: 't1', agentId: agent.id, actor: 'u' });
      expect(again.id).toBe(pinned.id);

      // Later draft edits never touch the pinned revision's snapshot.
      await service.updateDraft({
        tenantId: 't1',
        agentId: agent.id,
        expectedVersion: 1,
        spec: validSpec('Renamed Bot'),
        actor: 'user-1'
      });
      const reread = await service.getRevision('t1', pinned.id);
      expect(reread.canonicalSpec.metadata.name).toBe('Support Bot');
      expect(reread.createdAt).toEqual(pinned.createdAt);
    });

    it('closes every read to foreign tenants', async () => {
      const { service } = await make();
      const { agent } = await service.createAgent({
        tenantId: 't1',
        name: 'Bot',
        actor: 'user-1'
      });
      await expect(service.getAgent('t2', agent.id)).rejects.toMatchObject({
        code: 'agent_not_found'
      });
      await expect(service.getDraft('t2', agent.id)).rejects.toMatchObject({
        code: 'agent_not_found'
      });
      expect(await service.listAgents('t2')).toEqual([]);
    });

    it('normalization makes digests collection-order independent', async () => {
      const a = validSpec();
      const b = structuredClone(validSpec());
      b.metadata.tags = ['a', 'b'];
      expect(a.metadata.tags).toEqual(['b', 'a']);
      expect(fingerprintSpec(a).digest).toBe(fingerprintSpec(b).digest);
      expect(fingerprintSpec(a).digest.startsWith('sha256:')).toBe(true);
    });
  });
}

contractSuite('memory', () => {
  const store = new InMemoryAgentPlatformStore();
  return Promise.resolve({ service: new AgentAuthoringService(store), store });
});

const databaseConfig = resolve(
  process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
);
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('agent platform core (PostgreSQL)', () => {
  async function makePg(): Promise<Harness> {
    const fileConfig = await loadConfig(databaseConfig);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    const schema = `agent_platform_${newEntityId().replaceAll('-', '')}`;
    const pool = createPool({ ...fileConfig.database, schema }, () => {});
    cleanup.push(async () => {
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
      }
    });
    await migrateTestSchema(pool, schema);
    const store = new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
      personalDataOwner: 'accountId'
    });
    return { service: new AgentAuthoringService(store), store };
  }

  // The full contract runs against PostgreSQL too.
  contractSuite('pg', makePg);

  it('enforces the one-draft-per-agent invariant at the database level', async () => {
    const { service, store } = await makePg();
    const { agent } = await service.createAgent({
      tenantId: 't1',
      name: 'Bot',
      actor: 'user-1'
    });
    const draft = await service.getDraft('t1', agent.id);
    await expect(
      store.createAgent(agent, draft, {
        ...(await service.getEditorDocument('t1', agent.id))
      })
    ).rejects.toThrow();
  });

  // Migration 0223: the avatar_ref CHECK is the database-level backstop
  // behind normalizeAvatarRef — a raw store write cannot smuggle a data URL.
  it('enforces the avatar reference shape at the database level', async () => {
    const { service, store } = await makePg();
    const { agent } = await service.createAgent({
      tenantId: 't1',
      name: 'Bot',
      actor: 'user-1'
    });
    const accepted = {
      ...agent,
      avatarRef: '/agent-avatars/office-avatar-01.png',
      version: agent.version + 1
    };
    await store.saveAgent(accepted, agent.version);
    expect((await store.getAgent('t1', agent.id))?.avatarRef).toBe(
      '/agent-avatars/office-avatar-01.png'
    );
    await expect(
      store.saveAgent(
        { ...accepted, avatarRef: 'data:image/png;base64,AAAA', version: accepted.version + 1 },
        accepted.version
      )
    ).rejects.toThrow();
    // The rejected write left the accepted value untouched.
    expect((await store.getAgent('t1', agent.id))?.avatarRef).toBe(
      '/agent-avatars/office-avatar-01.png'
    );
  });

  it('maps AgentPlatformError codes stably', () => {
    const error = new AgentPlatformError('agent_version_conflict', 'x');
    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe('agent_version_conflict');
  });
});
