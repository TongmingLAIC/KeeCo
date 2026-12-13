import { expect, it, vi } from 'vitest';
import { openSqliteAppStoreInstallations } from '@keeco/plugin-platform/resources';
import { newEntityId } from '@keeco/ids';
import { SqliteExternalAppContainers } from '../apps/api/src/plugin-resource-external-containers.js';
import { credentialConsumptionFixture } from './helpers/app-store-credential-consumption.js';
import { testReceipt } from './helpers/app-store-preparation.js';
import type { ApplicationInvocation } from '@keeco/contracts';
import { createAppStoreAgendaCalendars } from '../apps/api/src/installed-agenda-calendar-resources.js';

// Original isolated stores/crypto/credential authority. Preparation receipts below
// are explicit protocol fixtures, not evidence of a ready Feishu host or live API.
async function fixture() {
  const f = await credentialConsumptionFixture();
  try {
    const installations = await openSqliteAppStoreInstallations(f.db);
    const target = {
      kind: 'local-device' as const,
      host: 'desktop' as const,
      hostId: f.local.deviceId
    };
    const open = () =>
      SqliteExternalAppContainers.open(
        f.db,
        installations,
        f.authority,
        f.credentials,
        (_owner, task) => task()
      );
    const containers = await open();
    async function plan(calendarIds: string[], installationId: string | null = null) {
      const plan = await installations.createPlan(
        f.owner,
        {
          itemId: f.item.id,
          versionId: f.item.head.versionId!,
          installationId,
          host: 'desktop',
          versionPolicy: 'fixed',
          configuration: [
            {
              itemId: f.item.id,
              values: { credential: { secretRef: f.use.secretRef }, calendarIds }
            }
          ]
        },
        target
      );
      const committed = await installations.commit(f.owner, plan.id, newEntityId());
      const scope = {
        owner: f.owner,
        target,
        supported: plan.graph.map(({ itemId, versionId }) => ({ itemId, versionId }))
      };
      const operation = (await installations.claimPreparation(
        10000,
        scope,
        committed.installation.id
      ))!;
      const use = () => ({
        owner: f.owner,
        installationId: committed.installation.id,
        revisionId: '',
        scope
      });
      async function ready() {
        expect(
          await installations.completePreparation(
            operation.id,
            operation.attempt,
            testReceipt(operation, { kind: 'cordis', reference: 'calendar-selection-protocol' }),
            scope
          )
        ).toBe(true);
        return {
          ...use(),
          revisionId: (await installations.get(f.owner, committed.installation.id))!
            .effectiveRevisionId!
        };
      }
      return { plan, scope, operation, installation: committed.installation, use, ready };
    }
    return { ...f, installations, containers, open, plan };
  } catch (error) {
    await f.close();
    throw error;
  }
}

it('allocates selected source IDs once inside trusted preparation and keeps them after reopen without claiming readiness', async () => {
  const f = await fixture();
  try {
    const p = await f.plan(['a', 'b']);
    await expect(f.containers.calendarSources(p.use())).rejects.toThrow();
    const first = await f.containers.prepareCalendars(p.operation, p.scope);
    expect(first.map((value) => value.calendarId)).toEqual(['a', 'b']);
    expect(
      first.every((value) =>
        /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value.sourceId)
      )
    ).toBe(true);
    expect(new Set(first.map((value) => value.sourceId)).size).toBe(2);
    expect(first[0]!.data).toMatchObject({
      installationId: p.installation.id,
      owner: f.owner,
      providerAppId: f.app.appId,
      externalAccountId: f.account.id
    });
    expect((await f.installations.get(f.owner, p.installation.id))!.effectiveRevisionId).toBeNull();
    await expect(f.containers.calendarSources(p.use())).rejects.toThrow();
    expect(await f.containers.prepareCalendars(p.operation, p.scope)).toEqual(first);
    const use = await p.ready();
    expect(await (await f.open()).calendarSources(use)).toEqual(first);
    await expect(
      f.containers.calendarSources({ ...use, owner: { ...f.owner, id: newEntityId() } })
    ).rejects.toThrow();
    await f.references.revoke(f.owner, f.use.secretRef);
    await expect(f.containers.calendarSources(use)).rejects.toThrow();
  } finally {
    await f.close();
  }
});

it('selects only the admitted plan, preserves old pins, and retains IDs when a calendar is removed then selected again', async () => {
  const f = await fixture();
  try {
    const a = await f.plan(['a', 'b']);
    const first = await f.containers.prepareCalendars(a.operation, a.scope);
    const oldUse = await a.ready();
    const b = await f.plan(['b', 'c'], a.installation.id);
    const second = await f.containers.prepareCalendars(b.operation, b.scope);
    const newUse = await b.ready();
    expect(second[0]!.sourceId).toBe(first[1]!.sourceId);
    expect(await f.containers.calendarSources(oldUse)).toEqual(first);
    expect(await f.containers.calendarSources(newUse)).toEqual(second);
    const c = await f.plan(['a'], a.installation.id);
    expect((await f.containers.prepareCalendars(c.operation, c.scope))[0]).toEqual(first[0]);
    await c.ready();
    const other = await f.plan(['a']);
    expect(
      (await f.containers.prepareCalendars(other.operation, other.scope))[0]!.sourceId
    ).not.toBe(first[0]!.sourceId);
  } finally {
    await f.close();
  }
});

it.each(['credential', 'host'] as const)(
  'rolls back source allocation when %s is revoked at the credential write boundary',
  async (kind) => {
    const f = await fixture();
    try {
      const p = await f.plan(['a']);
      f.beforeCommit(async () => {
        if (kind === 'credential') await f.references.revoke(f.owner, f.use.secretRef);
        else f.containers.close();
      });
      await expect(f.containers.prepareCalendars(p.operation, p.scope)).rejects.toThrow();
      expect((await f.db.query('SELECT * FROM plugin_resource_calendar_sources')).rows).toEqual([]);
    } finally {
      await f.close();
    }
  }
);

it('does not turn metadata-only container access into data access', async () => {
  const f = await fixture();
  try {
    const p = await f.plan(['a']);
    await f.containers.prepareCalendars(p.operation, p.scope);
    const use = await p.ready();
    let resourceCalls = 0;
    await f.containers.withData(
      use,
      {
        resources: [],
        withResource: async (_resource, task) => {
          resourceCalls++;
          return task();
        }
      },
      async ({ binding, data }) => {
        await expect(data.read(binding, '', 'calendar:any')).rejects.toThrow();
        await expect(
          data.write(binding, '', 'calendar:any', new Uint8Array([1]))
        ).rejects.toThrow();
      }
    );
    expect(resourceCalls).toBe(0);
    expect((await f.db.query('SELECT * FROM plugin_resource_data_records')).rows).toEqual([]);
  } finally {
    await f.close();
  }
});

it('rolls back the whole selected-source batch when credential authority changes in its final SQL transaction', async () => {
  const f = await fixture();
  try {
    const p = await f.plan(['a', 'b']);
    await f.db
      .query(`CREATE TRIGGER revoke_calendar_selection AFTER INSERT ON plugin_resource_calendar_sources
      BEGIN UPDATE plugin_resource_credential_references SET revoked_at='2026-11-02T00:00:00.000Z'; END`);
    await expect(f.containers.prepareCalendars(p.operation, p.scope)).rejects.toThrow();
    expect((await f.db.query('SELECT * FROM plugin_resource_calendar_sources')).rows).toEqual([]);
    expect((await f.references.get(f.owner, f.use.secretRef))!.revokedAt).toBeNull();
    await f.db.query('DROP TRIGGER revoke_calendar_selection');
    const sources = await f.containers.prepareCalendars(p.operation, p.scope);
    await expect(
      f.db.query('UPDATE plugin_resource_calendar_sources SET calendar_id=? WHERE source_id=?', [
        'changed',
        sources[0]!.sourceId
      ])
    ).rejects.toThrow('calendar_source_identity_immutable');
    await expect(f.db.query('DELETE FROM plugin_resource_calendar_sources')).rejects.toThrow(
      'calendar_source_identity_immutable'
    );
  } finally {
    await f.close();
  }
});

it.each([['x'.repeat(1025)], Array.from({ length: 129 }, (_, i) => String(i))])(
  'rejects a selection beyond the agenda source contract before allocating source IDs',
  async (...calendarIds) => {
    const f = await fixture();
    try {
      const p = await f.plan(calendarIds);
      await expect(f.containers.prepareCalendars(p.operation, p.scope)).rejects.toThrow(
        'app_store_configuration_invalid'
      );
      expect((await f.db.query('SELECT * FROM plugin_resource_calendar_sources')).rows).toEqual([]);
    } finally {
      await f.close();
    }
  }
);

it('reads only selected mappings when retained source history exceeds the SQLite result limit', async () => {
  const f = await fixture();
  try {
    const p = await f.plan(['selected']);
    const first = await f.containers.prepareCalendars(p.operation, p.scope);
    const use = await p.ready();
    // Derived immutable history fixture; no old source is adopted or exposed.
    for (let batch = 0; batch < 10; batch++) {
      await f.db.transaction(
        Array.from({ length: 1000 }, (_, i) => ({
          sql: 'INSERT INTO plugin_resource_calendar_sources(source_id,installation_id,calendar_id,created_at) VALUES(?,?,?,?)',
          params: [
            newEntityId(),
            p.installation.id,
            `history-${batch}-${i}`,
            '2026-11-02T00:00:00.000Z'
          ]
        }))
      );
    }
    expect(await f.containers.calendarSources(use)).toEqual(first);
    const empty = await f.plan([], p.installation.id);
    expect(await f.containers.prepareCalendars(empty.operation, empty.scope)).toEqual([]);
    expect(await f.containers.calendarSources(await empty.ready())).toEqual([]);
    expect(await f.containers.calendarSources(use)).toEqual(first);
  } finally {
    await f.close();
  }
});

it('consumes only the exact selected calendar cache and personal-state positions under original source authority', async () => {
  const f = await fixture();
  try {
    const p = await f.plan(['a', 'b']);
    const sources = await f.containers.prepareCalendars(p.operation, p.scope);
    const use = await p.ready();
    const a = sources[0]!,
      b = sources[1]!;
    let grants = 0;
    const authority = {
      withResource: async <T>(_resource: unknown, task: () => Promise<T>) => {
        grants++;
        return task();
      }
    };
    await f.containers.withCalendarSource(use, a, authority, async ({ binding, data }) => {
      await data.write(binding, '', `calendar:${a.sourceId}`, new Uint8Array([1]));
      await data.write(
        binding,
        f.owner.id,
        `calendar-state:local-owner:${a.sourceId}`,
        new Uint8Array([2])
      );
      await expect(data.read(binding, '', `calendar:${b.sourceId}`)).rejects.toThrow();
      await expect(
        data.read(binding, newEntityId(), `calendar-state:local-owner:${a.sourceId}`)
      ).rejects.toThrow();
      await expect(
        data.read(binding, f.owner.id, `calendar-state:account:${a.sourceId}`)
      ).rejects.toThrow();
    });
    expect(grants).toBe(2);
    await expect(
      f.containers.withCalendarSource(use, { ...a, calendarId: 'b' }, authority, async () => {})
    ).rejects.toThrow();
    await expect(
      f.containers.withCalendarSource(
        use,
        { ...a, data: { ...a.data, externalAccountId: newEntityId() } },
        authority,
        async () => {}
      )
    ).rejects.toThrow();
    await expect(
      f.containers.withCalendarSource(
        use,
        { ...a, revisionDigest: 'sha256:' + 'a'.repeat(64) },
        authority,
        async () => {}
      )
    ).rejects.toThrow();
    expect(grants).toBe(2);
  } finally {
    await f.close();
  }
});

it('feeds the original agenda consumer from admitted sources and real encrypted containers without changing a request revision', async () => {
  const f = await fixture();
  try {
    const p = await f.plan(['a']);
    const first = (await f.containers.prepareCalendars(p.operation, p.scope))[0]!;
    let selectedUse = await p.ready();
    const invocation: ApplicationInvocation = { kind: 'human', principal: f.principal };
    await f.db.query('CREATE TABLE isolated_calendar_policy (allowed INTEGER)');
    await f.db.query('INSERT INTO isolated_calendar_policy VALUES(1)');
    let providerReads = 0;
    const options = {
      containers: () => f.containers,
      uses: async () => [selectedUse],
      withSourceAuthority: async <T>(
        _invocation: ApplicationInvocation,
        _source: unknown,
        task: () => Promise<T>
      ) =>
        f.db.withReadConsumerGuard(() =>
          f.db.withCommitGuard(
            [
              {
                sql: 'SELECT allowed FROM isolated_calendar_policy WHERE allowed=1',
                expectRows: 1,
                beforeCommit: true
              }
            ],
            task
          )
        ),
      read: async () => {
        providerReads++;
        return {
          label: 'selected calendar',
          cancelledIds: [],
          events: [
            {
              externalId: 'external-event',
              title: 'private event',
              text: '',
              startsAt: '2026-11-03T02:00:00.000Z',
              endsAt: '2026-11-03T03:00:00.000Z',
              revisionAt: '2026-11-01T00:00:00.000Z',
              status: 'scheduled',
              allDay: false
            }
          ]
        };
      },
      coordinate: <T>(key: string, task: () => Promise<T>) => f.db.coordinate(key, task)
    };
    const bridge = createAppStoreAgendaCalendars(options);
    const range = { from: '2026-11-01T00:00:00.000Z', to: '2026-11-05T00:00:00.000Z' };
    await bridge.externalCalendars.sync(invocation, f.owner.id, first.sourceId, range);
    const snapshot = await bridge.externalCalendars.withSnapshot(
      invocation,
      f.owner.id,
      async (value) => value
    );
    expect(snapshot.events[0]!.title).toBe('private event');
    expect(providerReads).toBe(1);
    expect(
      JSON.stringify((await f.db.query('SELECT * FROM plugin_resource_data_records')).rows)
    ).not.toContain('private event');
    const next = await f.plan(['b'], p.installation.id);
    const second = (await f.containers.prepareCalendars(next.operation, next.scope))[0]!;
    selectedUse = await next.ready();
    // The same invocation holds its original revision, even when configuration
    // changes without changing the version/artifact digest.
    await bridge.withInstalledSource(invocation, f.owner.id, first.sourceId, async () => {});
    await expect(
      bridge.withInstalledSource(invocation, f.owner.id, second.sourceId, async () => {})
    ).rejects.toThrow();
    const fresh: ApplicationInvocation = { kind: 'human', principal: f.principal };
    await bridge.withInstalledSource(fresh, f.owner.id, second.sourceId, async () => {});
    await expect(
      bridge.withInstalledSource(fresh, f.owner.id, first.sourceId, async () => {})
    ).rejects.toThrow();
    await f.db.query('UPDATE isolated_calendar_policy SET allowed=0');
    await expect(
      bridge.externalCalendars.sync(invocation, f.owner.id, first.sourceId, range)
    ).rejects.toThrow();
    expect(providerReads).toBe(1);
    await f.db.query('UPDATE isolated_calendar_policy SET allowed=1');
    const reopened = createAppStoreAgendaCalendars({
      ...options,
      uses: async () => [
        {
          ...selectedUse,
          revisionId: (await f.installations.getRevision(f.owner, selectedUse.revisionId))!.id
        }
      ]
    });
    await expect(
      reopened.withInstalledSource(
        { kind: 'human', principal: f.principal },
        newEntityId(),
        second.sourceId,
        async () => {}
      )
    ).rejects.toThrow();
    await f.references.revoke(f.owner, f.use.secretRef);
    await expect(
      bridge.externalCalendars.withSnapshot(invocation, f.owner.id, async (value) => value)
    ).rejects.toThrow();
  } finally {
    await f.close();
  }
});

it.each(['host-replaced', 'source-mutated'] as const)(
  'refuses %s during the original source authority interval',
  async (kind) => {
    const f = await fixture();
    try {
      const p = await f.plan(['a']);
      const source = (await f.containers.prepareCalendars(p.operation, p.scope))[0]!;
      const use = await p.ready();
      let containers = f.containers;
      const bridge = createAppStoreAgendaCalendars({
        containers: () => containers,
        uses: async () => [use],
        withSourceAuthority: async (_invocation, selected, task) => {
          if (kind === 'source-mutated') selected.calendarId = 'not-authorized';
          return task();
        },
        read: async () => {
          throw new Error('provider must not run');
        },
        coordinate: (key, task) => f.db.coordinate(key, task)
      });
      await expect(
        bridge.withInstalledSource(
          { kind: 'human', principal: f.principal },
          f.owner.id,
          source.sourceId,
          async () => {
            if (kind === 'host-replaced') containers = await f.open();
            return 'must not escape a changed source interval';
          }
        )
      ).rejects.toThrow();
    } finally {
      await f.close();
    }
  }
);

it('revalidates a multi-calendar installation once per enumeration instead of once per calendar', async () => {
  const f = await fixture();
  try {
    const p = await f.plan(['a', 'b', 'c']);
    const source = (await f.containers.prepareCalendars(p.operation, p.scope))[0]!;
    const use = await p.ready();
    const reads = vi.spyOn(f.containers, 'calendarSources');
    const bridge = createAppStoreAgendaCalendars({
      containers: () => f.containers,
      uses: async () => [use],
      withSourceAuthority: async (_invocation, _source, task) => task(),
      read: async () => {
        throw new Error('provider must not run');
      },
      coordinate: (key, task) => f.db.coordinate(key, task)
    });
    await bridge.withInstalledSource(
      { kind: 'human', principal: f.principal },
      f.owner.id,
      source.sourceId,
      async () => {}
    );
    expect(reads).toHaveBeenCalledTimes(3); // initial snapshot, enumeration, exact consumption
    reads.mockRestore();
  } finally {
    await f.close();
  }
});

it.each(['resolve', 'authority', 'reuse', 'guard', 'tail'] as const)(
  'does not reuse another Run source selection when invocation changes during %s',
  async (stage) => {
    const f = await fixture();
    try {
      const p = await f.plan(['a']);
      const source = (await f.containers.prepareCalendars(p.operation, p.scope))[0]!;
      const use = await p.ready();
      const invocation: Extract<ApplicationInvocation, { kind: 'agent' }> = {
        kind: 'agent',
        principal: {
          kind: 'agent-run',
          runId: newEntityId(),
          delegationId: newEntityId(),
          initiator: f.principal,
          scope: f.principal.scope
        },
        context: { callId: 'call:original', capabilityId: 'agenda.events.read' },
        withCommitGuard: async (task) => task()
      };
      const mutate = () => {
        invocation.principal = { ...invocation.principal, runId: newEntityId() };
        invocation.context = { ...invocation.context, callId: 'call:different' };
      };
      let actions = 0;
      const bridge = createAppStoreAgendaCalendars({
        containers: () => f.containers,
        uses: async () => {
          if (stage === 'resolve') mutate();
          return [use];
        },
        withSourceAuthority: async (_invocation, _source, task) => {
          if (stage === 'authority') mutate();
          if (stage === 'guard') invocation.withCommitGuard = async (action) => action();
          return task();
        },
        read: async () => {
          throw new Error('provider must not run');
        },
        coordinate: (key, task) => f.db.coordinate(key, task)
      });
      const action = async () => {
        actions++;
        if (stage === 'tail') mutate();
      };
      if (stage === 'reuse') {
        await bridge.withInstalledSource(invocation, f.owner.id, source.sourceId, action);
        mutate();
      }
      await expect(
        bridge.withInstalledSource(invocation, f.owner.id, source.sourceId, action)
      ).rejects.toThrow();
      expect(actions).toBe(stage === 'reuse' || stage === 'tail' ? 1 : 0);
    } finally {
      await f.close();
    }
  }
);
