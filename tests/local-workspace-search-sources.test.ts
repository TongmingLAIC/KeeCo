import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import type { Principal } from '@keeco/contracts';
import {
  localSearchSources,
  type LocalSearchServices
} from '../apps/api/src/local-workspace-search-sources.js';

const actor = { tenantId: newEntityId(), userId: newEntityId() };
const ownerId = newEntityId();
const owner = { kind: 'local-owner', ownerId } as unknown as Principal;
const at = '2026-12-01T00:00:00.000Z';

function services(seen: string[]): LocalSearchServices {
  return {
    todos: {
      forInvocation: (invocation) => {
        seen.push(`todos:${invocation.principal.kind}`);
        return {
          list: async (id, cursor) =>
            cursor
              ? { todos: [{ id: 't2', title: 'Ship report', completed: false, updatedAt: at }] }
              : {
                  todos: [{ id: 't1', title: 'Buy milk', completed: false, updatedAt: at }],
                  ...(id === ownerId ? { nextCursor: 'next' } : {})
                }
        };
      }
    },
    notifications: {
      forInvocation: () => ({
        list: async () => ({
          data: [{ id: 'n1', title: 'Weekly report ready', body: '', updatedAt: new Date(at) }]
        })
      })
    },
    automation: {
      list: async (subject) => {
        expect(subject).toEqual(actor);
        return [{ id: 'a1', name: 'Morning', prompt: 'Summarize the report', updatedAt: at }];
      }
    },
    memory: {
      listPersonalEntries: async ({ user }) => {
        expect(user).toEqual({ id: actor.userId, tenantId: actor.tenantId });
        return [{ id: 'm1', text: 'Prefers short reports', createdAt: at }];
      }
    },
    knowledge: {
      list: async (_reader, scope) =>
        scope === 'self'
          ? [
              {
                id: 'k1',
                name: 'Reports',
                description: '',
                ownerUserId: actor.userId,
                enabled: true,
                updatedAt: at
              },
              {
                id: 'k2',
                name: 'Disabled report base',
                description: '',
                ownerUserId: actor.userId,
                enabled: false,
                updatedAt: at
              }
            ]
          : [],
      listDocuments: async () => [
        { id: 'd1', name: 'Q4 report.pdf', status: 'ready', updatedAt: at },
        { id: 'd2', name: 'Old report', status: 'deleted', updatedAt: at }
      ]
    }
  };
}

it('searches the personal host services through their own invocation and owner scope', async () => {
  const seen: string[] = [];
  const localActor = {
    ...actor,
    kind: 'local-owner',
    ownerId,
    deviceId: newEntityId(),
    deviceName: 'Test'
  };
  const sources = localSearchSources({
    actor: localActor,
    principal: owner,
    ownerId,
    services: services(seen)
  });
  expect(sources.map((source) => source.category)).toEqual([
    'matters',
    'memory',
    'knowledge',
    'other'
  ]);
  const results = Object.fromEntries(
    await Promise.all(
      sources.map(async (source) => [
        source.category,
        (await source.search('report', 10)).map((row) => [row.kind, row.id, row.scope])
      ])
    )
  );
  expect(results).toEqual({
    matters: [['todo', 't2', undefined]],
    memory: [['memory', 'm1', undefined]],
    knowledge: [
      ['knowledge-base', 'k1', 'self'],
      ['knowledge-document', 'd1', 'self']
    ],
    other: [
      ['automation', 'a1', undefined],
      ['notification', 'n1', undefined]
    ]
  });
  expect(seen).toEqual(['todos:local-owner']);
});

it('offers no invocation-scoped source without a local owner principal', () => {
  const categories = (principal: Principal | null) =>
    localSearchSources({
      actor,
      principal,
      ownerId,
      services: { ...services([]), automation: null, memory: null, knowledge: null }
    }).map((source) => source.category);
  expect(categories(null)).toEqual([]);
  expect(categories({ kind: 'account' } as unknown as Principal)).toEqual([]);
  expect(categories(owner)).toEqual(['matters', 'other']);
});
