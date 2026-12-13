import { sessionPluginHost } from './helpers/session-plugin-host.js';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SessionTitleGeneration, type SessionTitleSourceFact } from '@keeco/execution-plane';
import {
  DEFAULT_SESSION_TITLE,
  SessionTitles,
  openSqliteSessionStore
} from '@keeco/plugins/sessions';
import {
  createSessionTitleDispatchGuard,
  sessionTitlePublicationOf,
  sessionTitleRenameOf,
  sessionTitleSourceSnapshotStatements
} from '../apps/api/src/session-application-policy.js';

// Each case gets its own session and members on the private host.
let fixture: Awaited<ReturnType<typeof sessionPluginHost>>;
beforeAll(async () => {
  fixture = await sessionPluginHost();
}, 60_000);
afterAll(() => fixture?.close());

async function composition() {
  const { owner, database, permissions, setEnabled } = fixture;
  await setEnabled(true);
  const store = await openSqliteSessionStore(database);
  const now = () => new Date();
  const session = await store.createSession({
    sessionId: newEntityId(),
    tenantId: owner.tenantId,
    workspaceId: 'default',
    ownerType: 'human',
    ownerId: owner.userId,
    title: DEFAULT_SESSION_TITLE,
    now: now()
  });
  // A second active owner so the initiating owner's own membership can be
  // legitimately removed and re-added (the original last-owner fence stays).
  const coOwnerId = newEntityId();
  await store.addMembership({
    sessionId: session.id,
    tenantId: owner.tenantId,
    principalType: 'human',
    principalId: coOwnerId,
    role: 'owner',
    historyGrant: true,
    now: now()
  });
  // Original store authority: remove + re-add is the only history-narrowing
  // path, and every membership mutation bumps sessions.policy_revision.
  const narrowInitiator = async (historyFromInputSeq: number) => {
    const removed = await store.removeMembership(
      { tenantId: owner.tenantId },
      session.id,
      'human',
      owner.userId,
      now()
    );
    expect(removed.outcome).toBe('removed');
    await store.addMembership({
      sessionId: session.id,
      tenantId: owner.tenantId,
      principalType: 'human',
      principalId: owner.userId,
      role: 'owner',
      historyGrant: false,
      historyFromInputSeq,
      now: now()
    });
  };
  const titles = new SessionTitles({ store });
  const evidence = (
    inputs: readonly { inputSeq: number | null; audience: SessionTitleSourceFact['audience'] }[]
  ) => ({
    inputs,
    output: null
  });
  const renameEvents = async () =>
    (await store.listEvents({ tenantId: owner.tenantId }, session.id, { afterSeq: -1 })).events
      .filter((event) => event.type === 'session.renamed')
      .map((event) => event.payload as { title: string; source: string });
  // The product wiring under test: exactly what local-entry constructs.
  const productGuard = (inject?: () => Promise<void>) =>
    createSessionTitleDispatchGuard({
      permissions,
      store,
      readInterval: inject
        ? async <T>(task: () => Promise<T>) =>
            database.withReadConsumerGuard(async () => {
              const result = await task();
              await inject();
              return result;
            })
        : (task) => database.withReadConsumerGuard(task),
      snapshotStatements: sessionTitleSourceSnapshotStatements,
      enlistStatements: (statements, task) => database.withCommitGuard(statements, task)
    });
  return {
    database,
    owner,
    permissions,
    store,
    titles,
    session,
    disable: async () => {
      await setEnabled(false);
    },
    narrowInitiator,
    evidence,
    renameEvents,
    productGuard
  };
}

it('refuses dispatch when member history is narrowed between the source read and the final fence', async () => {
  const h = await composition();
  const guard = h.productGuard(() => h.narrowInitiator(9));
  const denied = await guard.denied({
    tenantId: h.owner.tenantId,
    userId: h.owner.userId,
    sourceSessionId: h.session.id,
    sourceEvidence: h.evidence([{ inputSeq: 2, audience: 'members' }])
  });
  expect(denied).toBe(true);
});

it('refuses dispatch when the Sessions plugin is disabled between the source read and the final fence', async () => {
  const h = await composition();
  const guard = h.productGuard(h.disable);
  const denied = await guard.denied({
    tenantId: h.owner.tenantId,
    userId: h.owner.userId,
    sourceSessionId: h.session.id,
    sourceEvidence: h.evidence([{ inputSeq: 2, audience: 'members' }])
  });
  expect(denied).toBe(true);
});

it('enlists the original source snapshot and allows only authorized derivations', async () => {
  const h = await composition();
  const guard = h.productGuard();
  const input = {
    tenantId: h.owner.tenantId,
    userId: h.owner.userId,
    sourceSessionId: h.session.id
  } as const;
  // The authorized evaluation returns the original-row predicates it
  // enlisted: the session snapshot and the member's boundary row.
  const guards = await guard.authorize({
    ...input,
    sourceEvidence: h.evidence([{ inputSeq: 2, audience: 'members' }])
  });
  expect(guards).toHaveLength(2);
  expect(guards[0]!.sql).toContain('FROM sessions');
  expect(guards[1]!.sql).toContain('FROM session_memberships');
  // Full-history owner: an early input with member audience is derivable.
  expect(
    await guard.denied({
      ...input,
      sourceEvidence: h.evidence([{ inputSeq: 2, audience: 'members' }])
    })
  ).toBe(false);
  // History floor beyond the consumed input: the derivation itself refuses.
  await h.narrowInitiator(9);
  expect(
    await guard.denied({
      ...input,
      sourceEvidence: h.evidence([{ inputSeq: 2, audience: 'members' }])
    })
  ).toBe(true);
  // Missing provenance under a floor fails closed.
  expect(
    await guard.denied({
      ...input,
      sourceEvidence: h.evidence([{ inputSeq: null, audience: 'members' }])
    })
  ).toBe(true);
  // No evidence at all fails closed.
  expect(await guard.denied({ ...input, sourceEvidence: h.evidence([]) })).toBe(true);
  // A members-ranked position may not derive owner-audience content.
  const removed = await h.store.removeMembership(
    { tenantId: h.owner.tenantId },
    h.session.id,
    'human',
    h.owner.userId,
    new Date()
  );
  expect(removed.outcome).toBe('removed');
  await h.store.addMembership({
    sessionId: h.session.id,
    tenantId: h.owner.tenantId,
    principalType: 'human',
    principalId: h.owner.userId,
    role: 'viewer',
    historyGrant: true,
    now: new Date()
  });
  expect(
    await guard.denied({
      ...input,
      sourceEvidence: h.evidence([{ inputSeq: 2, audience: 'owner' }])
    })
  ).toBe(true);
});

// ---- Publication after the model await ---------------------------------------
//
// The deterministic transport below is a protocol double: it proves the
// authorization/commit boundaries, NOT real model behavior (AGENTS 2026-10-28).

function titleJob(h: Awaited<ReturnType<typeof composition>>) {
  const guard = h.productGuard();
  const publication = sessionTitlePublicationOf({
    permissions: h.permissions,
    dispatch: guard,
    enlist: (statements, task) => h.database.withCommitGuard(statements, task)
  });
  const seen: {
    sourceSessionId: string;
    sourceEvidence: {
      readonly inputs: readonly SessionTitleSourceFact[];
      readonly output: SessionTitleSourceFact | null;
    };
  }[] = [];
  const generation = new SessionTitleGeneration({
    titles: sessionTitleRenameOf(h.permissions, h.titles),
    store: h.store,
    admission: {
      listInputs: async () => []
    },
    complete: async (input) => {
      seen.push({
        sourceSessionId: input.sourceSessionId,
        sourceEvidence: input.sourceEvidence
      });
      return '模型生成的标题';
    },
    publication
  });
  const run = () =>
    generation.generate({ tenantId: h.owner.tenantId }, h.session.id, {
      runId: `input:${newEntityId()}`,
      status: 'succeeded',
      runRole: 'root',
      output: null,
      sourceInputSeq: 2,
      principalUserId: h.owner.userId,
      modelIdentifier: 'isolated-title-model',
      inputText: '帮我整理季度复盘计划'
    });
  return { generation, run, seen };
}

it('publishes an authorized title through the original rename', async () => {
  const h = await composition();
  const job = titleJob(h);
  const result = await job.run();
  expect(result?.outcome).toBe('renamed');
  expect((await h.store.getSession({ tenantId: h.owner.tenantId }, h.session.id))!.title).toBe(
    '模型生成的标题'
  );
  expect(await h.renameEvents()).toEqual([
    expect.objectContaining({ title: '模型生成的标题', source: 'auto' })
  ]);
  // The transport received the actual provenance of the consumed content.
  expect(job.seen[0]!.sourceSessionId).toBe(h.session.id);
  expect(job.seen[0]!.sourceEvidence.inputs).toEqual([{ inputSeq: 2, audience: 'members' }]);
});

it('refuses publication when the source history is narrowed during the model wait', async () => {
  const h = await composition();
  const guard = h.productGuard();
  const generation = new SessionTitleGeneration({
    titles: sessionTitleRenameOf(h.permissions, h.titles),
    store: h.store,
    admission: { listInputs: async () => [] },
    complete: async () => {
      await h.narrowInitiator(9);
      return '模型生成的标题';
    },
    publication: sessionTitlePublicationOf({
      permissions: h.permissions,
      dispatch: guard,
      enlist: (statements, task) => h.database.withCommitGuard(statements, task)
    })
  });
  const result = await generation.generate({ tenantId: h.owner.tenantId }, h.session.id, {
    runId: `input:${newEntityId()}`,
    status: 'succeeded',
    runRole: 'root',
    output: null,
    sourceInputSeq: 2,
    principalUserId: h.owner.userId,
    modelIdentifier: 'isolated-title-model',
    inputText: '帮我整理季度复盘计划'
  });
  expect(result).toBeNull();
  expect((await h.store.getSession({ tenantId: h.owner.tenantId }, h.session.id))!.title).toBe(
    DEFAULT_SESSION_TITLE
  );
  expect(await h.renameEvents()).toEqual([]);
});

it('refuses publication when the Sessions plugin is disabled during the model wait', async () => {
  const h = await composition();
  const guard = h.productGuard();
  const generation = new SessionTitleGeneration({
    titles: sessionTitleRenameOf(h.permissions, h.titles),
    store: h.store,
    admission: { listInputs: async () => [] },
    complete: async () => {
      await h.disable();
      return '模型生成的标题';
    },
    publication: sessionTitlePublicationOf({
      permissions: h.permissions,
      dispatch: guard,
      enlist: (statements, task) => h.database.withCommitGuard(statements, task)
    }),
    onError: (sessionId, error) => {
      throw error;
    }
  });
  const result = await generation.generate({ tenantId: h.owner.tenantId }, h.session.id, {
    runId: `input:${newEntityId()}`,
    status: 'succeeded',
    runRole: 'root',
    output: null,
    sourceInputSeq: 2,
    principalUserId: h.owner.userId,
    modelIdentifier: 'isolated-title-model',
    inputText: '帮我整理季度复盘计划'
  });
  expect(result).toBeNull();
  expect((await h.store.getSession({ tenantId: h.owner.tenantId }, h.session.id))!.title).toBe(
    DEFAULT_SESSION_TITLE
  );
  expect(await h.renameEvents()).toEqual([]);
});

it('refuses the final rename when the Sessions plugin is disabled', async () => {
  const h = await composition();
  const rename = sessionTitleRenameOf(h.permissions, h.titles);
  await h.disable();
  const result = await rename.rename(
    { tenantId: h.owner.tenantId },
    { type: 'human', id: h.owner.userId },
    h.session.id,
    { title: '模型生成的标题', source: 'auto', eventId: newEntityId() }
  );
  expect(result).toMatchObject({ outcome: 'refused', code: 'permission_denied' });
  expect((await h.store.getSession({ tenantId: h.owner.tenantId }, h.session.id))!.title).toBe(
    DEFAULT_SESSION_TITLE
  );
  expect(await h.renameEvents()).toEqual([]);
});

it('refuses publication when the source changes between authorization and the rename commit', async () => {
  const h = await composition();
  // Park the original store writer: the membership mutation lands after the
  // publication authorization, before the guarded rename statements run.
  const realRename = h.store.renameSession.bind(h.store);
  let parked = false;
  h.store.renameSession = async (...args: Parameters<typeof realRename>) => {
    if (!parked) {
      parked = true;
      await h.narrowInitiator(9);
    }
    return realRename(...args);
  };
  const job = titleJob(h);
  const result = await job.run();
  expect(result).toBeNull();
  expect((await h.store.getSession({ tenantId: h.owner.tenantId }, h.session.id))!.title).toBe(
    DEFAULT_SESSION_TITLE
  );
  expect(await h.renameEvents()).toEqual([]);
});

it('keeps a human edit made during the model wait', async () => {
  const h = await composition();
  const guard = h.productGuard();
  const generation = new SessionTitleGeneration({
    titles: sessionTitleRenameOf(h.permissions, h.titles),
    store: h.store,
    admission: { listInputs: async () => [] },
    complete: async () => {
      // The owner renames manually while the model reply is outstanding.
      const manual = await h.titles.rename(
        { tenantId: h.owner.tenantId },
        { type: 'human', id: h.owner.userId },
        h.session.id,
        { title: '人工确定的标题', source: 'manual', eventId: 'manual:1' }
      );
      expect(manual.outcome).toBe('renamed');
      return '模型生成的标题';
    },
    publication: sessionTitlePublicationOf({
      permissions: h.permissions,
      dispatch: guard,
      enlist: (statements, task) => h.database.withCommitGuard(statements, task)
    })
  });
  const result = await generation.generate({ tenantId: h.owner.tenantId }, h.session.id, {
    runId: `input:${newEntityId()}`,
    status: 'succeeded',
    runRole: 'root',
    output: null,
    sourceInputSeq: 2,
    principalUserId: h.owner.userId,
    modelIdentifier: 'isolated-title-model',
    inputText: '帮我整理季度复盘计划'
  });
  expect(result).toMatchObject({ outcome: 'kept', reason: 'chosen_by_person' });
  expect((await h.store.getSession({ tenantId: h.owner.tenantId }, h.session.id))!.title).toBe(
    '人工确定的标题'
  );
  expect(await h.renameEvents()).toEqual([
    expect.objectContaining({ title: '人工确定的标题', source: 'manual' })
  ]);
});
