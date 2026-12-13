import { repositoryProtocol } from '@keeco/plugins/composition/repository-protocols';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  AgentRunService,
  ExecutionBindingAuthority,
  InMemoryRunStore,
  LocalTrustedTarget,
  type ExecutionPrincipal,
  type ExecutionTarget,
  type ModelClient
} from '@keeco/agent-runtime';
import { ConnectionsService, ConnectorInvokeError } from '@keeco/connections';
import {
  createRepositoryHostingConnector,
  type RepositoryPushHost
} from '@keeco/repository-hosting';
import { InMemoryCredentialStore } from '@keeco/credentials';
import { ConnectorToolTarget, resolveSessionConnectors } from '@keeco/execution-plane';
import type { ExecutionReceipt, RepositoryProvider } from '@keeco/contracts';
import { runApproval } from './helpers/permission-policy.js';

for (const provider of ['github', 'gitee'] as const) {
  it.each([
    'complete',
    'paused',
    'unknown',
    'before-write-error',
    'after-write-error',
    'after-write-stop'
  ] as const)(
    `${provider} integration %s reaches the task ledger with honest effect evidence`,
    async (state) => {
      const principal: ExecutionPrincipal = {
        tenantId: newEntityId(),
        workspaceId: 'default',
        subject: { kind: 'user', id: newEntityId() },
        source: 'http-session',
        delegatedBy: null
      };
      const accountId = newEntityId();
      const exceptional = state.includes('write');
      const uncertain = state === 'unknown' || state.startsWith('after-write');
      const result = {
        state:
          state === 'complete'
            ? ('complete' as const)
            : state === 'paused'
              ? ('paused' as const)
              : ('unknown' as const),
        notice: `integration ${state}`
      };
      const integrate = vi.fn<NonNullable<RepositoryPushHost['integrate']>>(async (input) => {
        if (state === 'before-write-error')
          throw new ConnectorInvokeError('repository_review_changed', 'review changed');
        input.markEffectStarted?.();
        if (state === 'after-write-stop') connections.close();
        if (state.startsWith('after-write')) throw Error('isolated-fixture-token');
        return result;
      });
      const unavailable = async (): Promise<never> => {
        throw Error('Unexpected operation');
      };
      const adapter = createRepositoryHostingConnector(repositoryProtocol(provider), {
        push: {
          review: unavailable,
          push: unavailable,
          list: unavailable,
          verify: unavailable,
          integrateReview: unavailable,
          integrate
        },
        transport: {
          get: async ({ url }) => ({
            status: 200,
            json: new URL(url).pathname.endsWith('/user')
              ? { id: 1, login: 'owner' }
              : {
                  id: 42,
                  owner: { login: 'owner' },
                  name: 'app',
                  private: true,
                  default_branch: 'main'
                }
          })
        }
      });
      const connections = new ConnectionsService({
        resolveAccountId: async () => accountId,
        store: new InMemoryCredentialStore(),
        adapters: [adapter]
      });
      const auth = await connections.connect({
        tenantId: principal.tenantId,
        userId: principal.subject.id,
        connectorId: provider,
        visibility: 'personal',
        account: { accessToken: 'isolated-fixture-token', operations: ['integrate'] }
      });
      const store = new InMemoryRunStore();
      const target = new ConnectorToolTarget({ store, connections: () => connections });
      const receipts: ExecutionReceipt[] = [];
      const traced: ExecutionTarget = {
        id: target.id,
        kind: target.kind,
        trusted: target.trusted,
        canExecute: (id) => target.canExecute(id),
        describeCapability: (id) => target.describeCapability(id),
        execute: async (command, runtime) => {
          const receipt = await target.execute(command, runtime);
          receipts.push(receipt);
          return receipt;
        }
      };
      let generations = 0;
      const model: ModelClient = {
        id: 'repository-receipt-fixture',
        async generate(request) {
          generations++;
          if (request.transcript.some((entry) => entry.role === 'tool'))
            return { content: 'Read the operation receipt before continuing.', toolCalls: [] };
          return {
            content: null,
            toolCalls: [
              {
                id: 'integration-call',
                name: `connector.${provider}.integrate`,
                arguments: JSON.stringify({
                  projectId: newEntityId(),
                  owner: 'owner',
                  repo: 'app',
                  branch: 'main',
                  expectedRepositoryId: '42',
                  localCommit: 'a'.repeat(40),
                  remoteCommit: 'b'.repeat(40),
                  expectedComparisonRevision: 'c'.repeat(64),
                  expectedRevision: 'd'.repeat(64),
                  confirm: true
                })
              }
            ]
          };
        }
      };
      const targets = [new LocalTrustedTarget(model, []), traced];
      const authority = new ExecutionBindingAuthority({
        scope: principal,
        account: { userById: async () => ({ status: 'active' }) },
        agents: null,
        model: {
          defaultIdentifier: async () => 'fixture',
          resolveAuthorized: async () => ({
            modelCatalogId: newEntityId(),
            routeId: newEntityId(),
            providerId: newEntityId(),
            routeProtocol: 'openai.chat',
            upstreamModelId: 'fixture',
            providerBaseUrl: 'https://fixture.invalid/v1'
          })
        },
        services: null,
        skills: null,
        plugins: null,
        targets,
        sessionConnectors: (subject, selections) =>
          resolveSessionConnectors(() => connections, subject, selections)
      });
      const service = new AgentRunService({
        approvalPolicy: runApproval(store),
        store,
        scope: principal,
        authority: 'repository-receipt-test',
        resolver: authority,
        targets
      });
      try {
        const submitted = await service.submit(
          {
            idempotencyKey: `${provider}-${state}`,
            prompt: 'Apply the reviewed integration.',
            budget: { maxCalls: 10, maxAttemptsPerCall: 3, runDeadlineMs: 60_000 },
            approvalMode: 'full_access'
          },
          {
            principal,
            connectors: [
              { connectorId: provider, connectionId: auth.connectionId, operations: ['integrate'] }
            ]
          }
        );
        if (submitted.outcome !== 'created') throw Error(JSON.stringify(submitted));
        await service.dispatchAll();
        const calls = await store.listCalls(submitted.run.id);
        const call = calls.find((item) => item.kind === 'tool');
        expect(call?.status).toBe(
          state === 'complete' ? 'succeeded' : uncertain ? 'unknown' : 'failed'
        );
        expect(receipts).toHaveLength(1);
        expect(receipts[0]).toMatchObject({
          outcome: state === 'complete' ? 'succeeded' : uncertain ? 'external-unknown' : 'failed',
          ...(!exceptional ? { output: { result } } : {}),
          ...(uncertain
            ? {}
            : { effectReport: { sideEffect: 'external-unknown', completed: state === 'complete' } })
        });
        expect(integrate).toHaveBeenCalledTimes(1);
        if (state !== 'complete')
          expect(call?.error).toMatchObject({
            code:
              state === 'before-write-error'
                ? 'repository_review_changed'
                : state.startsWith('after-write')
                  ? 'connector_effect_unknown'
                  : `repository_integration_${state === 'paused' ? 'paused' : 'unconfirmed'}`
          });
        if (uncertain) {
          expect(receipts[0]?.effectReport).toBeUndefined();
          expect((await store.getRun(submitted.run.id))?.status).toBe('failed');
          expect((await store.getRun(submitted.run.id))?.failure?.code).toBe('unknown_side_effect');
          expect(generations).toBe(1);
          // An additional dispatch pass cannot reinterpret uncertainty as permission to retry.
          await service.recover();
          await service.dispatchAll();
          expect(integrate).toHaveBeenCalledTimes(1);
          expect(generations).toBe(1);
        }
        expect(JSON.stringify(receipts)).not.toContain('isolated-fixture-token');
      } finally {
        await service.quiesce();
        await target.close();
        connections.close();
      }
    },
    20_000
  );
}

for (const provider of ['github', 'gitee'] as const satisfies readonly RepositoryProvider[]) {
  for (const operation of ['push', 'create-pull']) {
    it.each(['pending', 'unknown', 'rejected', 'succeeded'])(
      `${provider} ${operation} %s cannot become a retryable failed write`,
      (status) => {
        const adapter = createRepositoryHostingConnector(repositoryProtocol(provider));
        const failure = adapter.resultFailure!(operation, {
          submission: { status, pull: { number: 1 } }
        });
        if (status === 'succeeded') expect(failure).toBeNull();
        else
          expect(failure?.outcome ?? 'failed').toBe(
            status === 'rejected' ? 'failed' : 'external-unknown'
          );
      }
    );
  }
  it(`${provider} treats missing or invalid integration evidence as unconfirmed`, () => {
    const adapter = createRepositoryHostingConnector(repositoryProtocol(provider));
    for (const result of [undefined, null, {}, { state: 'unrecognized' }])
      expect(adapter.resultFailure!('integrate', { result })).toMatchObject({
        code: 'repository_integration_unconfirmed',
        outcome: 'external-unknown'
      });
  });
}
