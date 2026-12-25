import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { SqlIdentityStore } from '@keeco/identity';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { AgentContextService, agentContextConfigSchema } from '@keeco/agent-context';
import type { AgentReferenceRequest } from '@keeco/agent-runtime';
import type { MemoryScopeView } from '@keeco/contracts';
import { parseResourceMemoryMaterials } from '@keeco/memory';
import { PgCoreMemoryProvider, registerReferenceComposer } from '@keeco/execution-plane';
import { agentMemoryContributor, memoryWriteContributor } from '@keeco/plugins/memory';
import { renderContextSections, type SystemPrompt } from '@keeco/harness/runtime/context';
import { PgSessionAdmission, pgSessionStore } from '@keeco/session';
import { buildApp } from '../apps/api/src/app.js';
import { preparedGeneration } from './fixtures/dsh-run-path/helpers.js';
import { logPgFailures } from './helpers/log-pg-failures.js';

// The host reports a database failure by code only; name the statement behind it.
logPgFailures();

it.skipIf(!existsSync('.local/test-database.yaml'))(
  'five scope Markdown reaches ordinary and native prompts on every round',
  async () => {
    const config = await loadConfig('.local/test-database.yaml');
    const schema = 'memory_follow_' + randomBytes(8).toString('hex');
    const directory = mkdtempSync(resolve(tmpdir(), 'keeco-memory-follow-'));
    if (!config.database) throw new Error('Independent TEST database required');
    const database = boundedTestDatabase(config.database, schema);
    const pool = createPool(database, () => {}, 'keeco-local');
    let api: Awaited<ReturnType<typeof buildApp>> | undefined;
    let host: Awaited<ReturnType<typeof preparedGeneration>>['host'] | undefined;
    const provider = new PgCoreMemoryProvider(pool);
    const composer = new AgentContextService(new Context(), agentContextConfigSchema.parse({}));
    composer.addContributor(agentMemoryContributor(provider));
    composer.addContributor(memoryWriteContributor(provider));
    try {
      await migrateTestSchema(pool, schema);
      api = await buildApp(
        configSchema.parse({
          database,
          artifacts: { directory },
          identity: { cookieName: 'keeco_' + schema },
          secrets: { masterKey: randomBytes(32).toString('base64') },
          logging: { level: 'error' }
        })
      );
      const registered = await api.app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email: 'memory-follow@example.test', password: 'Memory-follow-isolated-123' }
      });
      expect(registered.statusCode).toBe(201);
      const raw = registered.headers['set-cookie'];
      const cookie = (Array.isArray(raw) ? raw[0]! : String(raw)).split(';')[0]!;
      const request = async (method: 'GET' | 'POST', url: string, payload?: object) => {
        const result = await api!.app.inject({
          method,
          url,
          headers: { cookie },
          ...(payload ? { payload } : {})
        });
        expect(result.statusCode, result.body).toBeLessThan(300);
        return result.json();
      };
      const owner = (
        await pool.query<{ id: string; tenant_id: string }>(
          'SELECT id,tenant_id FROM identity_users WHERE email=$1',
          ['memory-follow@example.test']
        )
      ).rows[0]!;
      const platformUserId = newEntityId();
      await new SqlIdentityStore(postgresEngine(pool, { detached: true })).createUser({
        id: platformUserId,
        tenantId: '',
        email: 'platform@example.test',
        displayName: 'Platform',
        roles: ['system_admin'],
        passwordHash: 'unusable:test-platform'
      });
      await pool.query(
        `UPDATE identity_account_memberships SET account_id=(SELECT account_id FROM identity_account_memberships WHERE user_id=$2) WHERE user_id=$1`,
        [platformUserId, owner.id]
      );
      await request('POST', '/api/v1/team-spaces', { name: '隔离测试团队' });
      const team = (
        await pool.query<{ id: string; tenant_id: string }>(
          `SELECT u.id,u.tenant_id FROM identity_users u JOIN identity_tenants t ON t.id=u.tenant_id WHERE t.kind='team' AND u.email=$1`,
          ['memory-follow@example.test']
        )
      ).rows[0]!;
      expect(team).toBeDefined();
      const personalAgent = newEntityId(),
        teamAgent = newEntityId(),
        otherAgent = newEntityId();
      for (const [id, user] of [
        [personalAgent, owner],
        [teamAgent, team],
        [otherAgent, owner]
      ] as const)
        await pool.query(
          'INSERT INTO agents(id,tenant_id,name,created_by,updated_by) VALUES($1,$2,to_jsonb($3::text),$4,$4)',
          [id, user.tenant_id, '隔离助手', user.id]
        );
      const project = (
        await request('POST', '/api/v1/projects', {
          name: '隔离项目',
          description: '',
          commandKey: 'project'
        })
      ).project;
      const draft = await request('POST', '/api/v1/session-drafts', {});
      const projectSession = (
        await request('POST', '/api/v1/session-inputs', {
          submissionToken: draft.submissionToken,
          projectId: project.id,
          kind: 'context',
          text: '隔离上下文'
        })
      ).sessionId;
      const sessions = pgSessionStore(pool);
      const createSession = async (user: typeof owner) => {
        const sessionId = newEntityId();
        await sessions.createSession({
          sessionId,
          tenantId: user.tenant_id,
          workspaceId: 'default',
          ownerType: 'human',
          ownerId: user.id,
          title: '隔离会话',
          now: new Date()
        });
        return sessionId;
      };
      const normal = await createSession(owner),
        reserved = await createSession(owner),
        teamSession = await createSession(team);
      await pool.query(
        `INSERT INTO session_aliases (tenant_id, source_kind, source_id, session_id, created_at)
         VALUES ($1, 'personal-companion', $2, $3, now())`,
        [owner.tenant_id, owner.id, reserved]
      );
      const scopes = (await request('GET', '/api/v1/memory/scopes')).scopes as MemoryScopeView[];
      const docs = scopes.filter(
        (scope) =>
          scope.kind !== 'agent' || [personalAgent, teamAgent, otherAgent].includes(scope.id)
      );
      expect(new Set(docs.map((scope) => scope.kind)).size).toBe(5);
      let serial = 0;
      const write = (scope: MemoryScopeView, text: string, enabled = true) =>
        request('POST', '/api/v1/memory/document', {
          scope: { kind: scope.kind, id: scope.id },
          commandId: 'write-' + ++serial,
          memory: { text },
          enabled
        });
      const destinations = [
        {
          name: 'reserved',
          sessionId: reserved,
          user: owner,
          agentId: null,
          expected: ['global', 'personal']
        },
        {
          name: 'ordinary',
          sessionId: normal,
          user: owner,
          agentId: personalAgent,
          expected: ['agent', 'global', 'personal']
        },
        {
          name: 'project',
          sessionId: projectSession,
          user: owner,
          agentId: personalAgent,
          expected: ['agent', 'global', 'personal', 'project']
        },
        {
          name: 'team',
          sessionId: teamSession,
          user: team,
          agentId: teamAgent,
          expected: ['agent', 'global', 'personal', 'team']
        }
      ];
      const accountSession = (
        await pool.query<{ id: string; account_id: string }>(
          `SELECT s.id,s.account_id FROM identity_account_sessions s JOIN identity_accounts a ON a.id=s.account_id WHERE a.owner_user_id=$1 AND s.revoked_at IS NULL`,
          [owner.id]
        )
      ).rows[0]!;
      const requests: AgentReferenceRequest[] = [];
      for (const destination of destinations) {
        const runId = newEntityId();
        const principal = {
          tenantId: destination.user.tenant_id,
          workspaceId: 'default',
          subject: { kind: 'user' as const, id: destination.user.id },
          source: 'http-session' as const,
          accountAuthentication: {
            kind: 'account-session' as const,
            accountId: accountSession.account_id,
            sessionId: accountSession.id
          },
          delegatedBy: null
        };
        const inputs = new PgSessionAdmission(pool);
        const draft = await inputs.createDraft(
          principal.tenantId,
          destination.user.id,
          60000,
          new Date()
        );
        const admission = await inputs.accept({
          tenantId: principal.tenantId,
          workspaceId: principal.workspaceId,
          actor: { type: 'human', id: destination.user.id },
          submissionToken: draft.submissionToken,
          sessionId: destination.sessionId,
          payloadDigest: runId,
          kind: 'context',
          content: { text: 'Read the authorized memory scopes' },
          now: new Date()
        });
        if (admission.outcome !== 'accepted')
          throw Error('Missing session admission: ' + admission.outcome);
        await pool.query(
          `INSERT INTO agent_runs(id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,status,input,binding,budget,usage,lease_generation,barrier,driver_state,created_at,updated_at,run_role,execution_kind,session_id,session_stop_epoch)
        VALUES($1,$2,'default','test',$1,$1,'running',$3,$4,'{}','{}',0,'{}','{}',now(),now(),'root','legacy',$5,(SELECT stop_epoch FROM sessions WHERE id=$5))`,
          [
            runId,
            destination.user.tenant_id,
            {
              principal,
              context: null,
              sessionContext: {
                sessionId: destination.sessionId,
                sourceInputSeq: admission.inputSeq
              }
            },
            {
              principal,
              tools: [],
              agent: destination.agentId ? { agentId: destination.agentId } : null
            },
            destination.sessionId
          ]
        );
        requests.push({
          runId,
          sessionId: destination.sessionId,
          principal,
          scope: { tenantId: principal.tenantId, workspaceId: 'default' }
        });
      }
      const prepared = await preparedGeneration('memory-following');
      host = prepared.host;
      let activeRequest = requests[0]!;
      registerReferenceComposer(prepared.generation.internalContext(), composer, {
        required: true,
        requestFor: async () => activeRequest
      });
      const prompt = prepared.generation.internalContext().get('systemPrompt') as SystemPrompt;
      const parse = (text: string) =>
        text
          .split('\n\n')
          .filter(Boolean)
          .map((part) => JSON.parse(part))
          .find((part) => part.kind === 'reference' && part.source === 'keeco.core-memory');
      const rounds = ['first', 'edited', 'disabled', 'cleared', 'restored'] as const;
      for (const round of rounds) {
        for (const scope of docs)
          await write(
            scope,
            round === 'cleared' ? '' : `${scope.kind}:${scope.id}:${round}`,
            round !== 'disabled'
          );
        for (const [index, destination] of destinations.entries()) {
          activeRequest = requests[index]!;
          const ordinary = await composer.assemble({
            ...activeRequest,
            iteration: rounds.indexOf(round),
            transcript: [{ role: 'user', content: '继续' }]
          });
          const native = renderContextSections(await prompt.assemble())
            .filter((part) => part.name === 'keeco-context:references')
            .map((part) => part.text)
            .join('\n\n');
          const ordinaryMemory = ordinary.transcript
            .filter((part) => part.role === 'user' && typeof part.content === 'string')
            .map((part) => {
              try {
                return parse(part.content as string);
              } catch {
                return undefined;
              }
            })
            .find(Boolean);
          const nativeMemory = parse(native);
          expect(nativeMemory).toEqual(ordinaryMemory);
          const materials = ordinaryMemory
            ? parseResourceMemoryMaterials(JSON.parse(ordinaryMemory.content)).materials
            : [];
          expect(materials.map((item) => item.source.resourceType).sort()).toEqual(
            round === 'disabled' || round === 'cleared' ? [] : destination.expected
          );
          for (const material of materials) {
            expect(material.text).toContain(':' + round);
            if (material.source.resourceType === 'agent')
              expect(material.text).toContain(destination.agentId);
          }
          expect(JSON.stringify(ordinary.transcript)).toContain('keeco.memory-write-policy');
          expect(native).toContain('keeco.memory-write-policy');
          expect(JSON.stringify(ordinary.transcript)).not.toContain('keeco.personal-companion.v1');
        }
      }
      // Ordinary and native paths also receive write policy before the first write.
      const destinationOf = (index: number) => ({
        runId: requests[index]!.runId,
        sessionId: requests[index]!.sessionId!,
        tenantId: destinations[index]!.user.tenant_id,
        userId: destinations[index]!.user.id
      });
      for (const [index, destination] of destinations.entries()) {
        const policy = await provider.writePolicy(destinationOf(index));
        expect(policy.scopes.map((scope) => scope.kind).sort()).toEqual(destination.expected);
        for (const scope of policy.scopes) {
          expect(scope.enabled).toBe(true);
          const text = `# ${scope.kind}\n\n保留已有约定。\n新确认的约定。`;
          await provider.command(
            destinationOf(index),
            {
              scope: scope.kind,
              scopeId: scope.id,
              intent: 'preference',
              text,
              forget: false
            },
            `scope-command-${index}-${scope.kind}`
          );
          expect(
            (await provider.readMaterials(destinationOf(index))).materials.find(
              (item) => item.source.resourceType === scope.kind
            )?.text
          ).toBe(text);
        }
      }
      const ordinaryDestination = destinationOf(1);
      const personalScope = docs.find((scope) => scope.kind === 'personal')!;
      const autoText = '保留已有约定。\n回答先给结论。';
      const input = {
        scope: 'personal' as const,
        intent: 'preference' as const,
        text: autoText,
        forget: false
      };
      const receipt = await provider.command(ordinaryDestination, input, 'ordinary-auto');
      expect((await provider.command(ordinaryDestination, input, 'ordinary-auto')).replayed).toBe(
        true
      );
      expect(
        (
          await provider.core.document(
            { user: { id: owner.id, tenantId: owner.tenant_id } },
            personalScope
          )
        ).memory.text
      ).toBe(autoText);
      expect(
        (
          await provider.core.history(
            { user: { id: owner.id, tenantId: owner.tenant_id } },
            personalScope
          )
        ).some((item) => item.commandId === 'ordinary-auto')
      ).toBe(true);
      expect(receipt.id).toBeTruthy();
      await write(personalScope, autoText, false);
      await expect(provider.command(ordinaryDestination, input, 'disabled-auto')).rejects.toThrow(
        'memory_document_disabled'
      );
      await expect(
        provider.command(ordinaryDestination, { ...input, intent: 'explicit' }, 'disabled-edit')
      ).rejects.toThrow('memory_document_disabled');
      await write(personalScope, autoText);
      await expect(
        provider.command(destinationOf(3), input, 'team-personal')
      ).resolves.toMatchObject({ replayed: false });
      // The account proof is essential: an organization-only credential cannot
      // read or write the independent account's personal document.
      await pool.query(
        `UPDATE agent_runs SET input=jsonb_set(input,'{principal}',(input->'principal')-'accountAuthentication'),binding=jsonb_set(binding,'{principal}',(binding->'principal')-'accountAuthentication') WHERE id=$1`,
        [requests[3]!.runId]
      );
      await expect(
        provider.command(destinationOf(3), input, 'member-only-personal')
      ).rejects.toThrow('memory_write_destination_denied');
      await pool.query(
        `UPDATE agent_runs SET input=jsonb_set(input,'{principal,accountAuthentication}',$2::jsonb),binding=jsonb_set(binding,'{principal,accountAuthentication}',$2::jsonb) WHERE id=$1`,
        [requests[3]!.runId, JSON.stringify(requests[3]!.principal!.accountAuthentication)]
      );
      await expect(
        provider.command({ ...ordinaryDestination, delegated: true }, input, 'delegated')
      ).rejects.toThrow('memory_write_destination_denied');
      await expect(
        provider.command({ ...ordinaryDestination, sessionId: reserved }, input, 'wrong-session')
      ).rejects.toThrow('memory_write_destination_denied');
      await expect(
        provider.command(
          ordinaryDestination,
          {
            scope: 'project',
            scopeId: project.id,
            intent: 'explicit',
            text: '非当前项目',
            forget: false
          },
          'unattached-project'
        )
      ).rejects.toThrow('memory_write_destination_denied');
      await expect(
        provider.command(
          ordinaryDestination,
          {
            scope: 'agent',
            scopeId: otherAgent,
            intent: 'explicit',
            text: '非当前智能体',
            forget: false
          },
          'unbound-agent'
        )
      ).rejects.toThrow('memory_write_destination_denied');
      await expect(
        provider.command(ordinaryDestination, { ...input, forget: true }, 'auto-forget')
      ).rejects.toThrow('explicit_forget_required');
      // Shared/multi-party sessions do not gain account-wide personal writes.
      await pool.query(
        `INSERT INTO session_memberships(id,session_id,tenant_id,principal_type,principal_id,role,status) VALUES($1,$2,$3,'agent',$4,'editor','active')`,
        [newEntityId(), normal, owner.tenant_id, personalAgent]
      );
      expect(
        (await provider.writePolicy(ordinaryDestination)).scopes.some(
          (scope) => scope.kind === 'personal'
        )
      ).toBe(false);
      await pool.query(
        `DELETE FROM session_memberships WHERE session_id=$1 AND principal_type='agent'`,
        [normal]
      );
      // A read failure must not produce a native prompt with silently omitted memory.
      await pool.query("UPDATE identity_users SET status='disabled' WHERE id=$1", [team.id]);
      activeRequest = requests[3]!;
      await expect(
        composer.assemble({ ...activeRequest, iteration: 6, transcript: [] })
      ).rejects.toThrow();
      await expect(prompt.assemble()).rejects.toThrow(
        'required context contributor references failed'
      );
    } finally {
      await host?.close();
      composer.release();
      provider.close();
      await provider.drain();
      await api?.app.close();
      await dropTestSchema(pool, schema);
      await pool.end();
      rmSync(directory, { recursive: true, force: true });
    }
  },
  60000
);
