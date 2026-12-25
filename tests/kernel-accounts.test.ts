import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { InMemoryRunStore, invocationOf } from '@keeco/agent-runtime';
import { Context } from '@keeco/cordis';
import { pluginDeclarationSchema } from '@keeco/contracts';
import { credentialKey, InMemoryCredentialStore } from '@keeco/credentials';
import {
  connectionSubject,
  connectorToolCapabilities,
  createConnectionsPlugin,
  EgressService,
  openSqliteConnectionCoreStore,
  personalHostFacts
} from '@keeco/connections';
import { ConnectorToolTarget, createConnectorRunAuthority } from '@keeco/execution-plane';
import { AuthorizationPortService, DELEGATION_RESOURCE_TYPE } from '@keeco/identity';
import { newEntityId } from '@keeco/ids';
import {
  definePlugin,
  type Call,
  type Connections,
  type JobCall,
  type Jobs
} from '@keeco/kernel-api';
import { openComposition, type ReleaseContract } from '@keeco/plugin-platform/composition';
import { SqliteDatabase } from '@keeco/storage';
import { openKernelHost } from './helpers/kernel-host.js';
import { capability, dispatched, principal } from './helpers/run-connection-binding.js';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const packageKey = '@keeco/plugins/account-fixture';
const entries = [{ id: 'accounts', name: packageKey }];
const provider = 'notes';
const origin = 'https://notes.invalid';
const read = 'fixture.read';
const write = 'fixture.publish';
const hostFacts = personalHostFacts('desktop', { confidentialAppStorage: true });
const declaration = pluginDeclarationSchema.parse({
  specVersion: '1.1',
  displayName: 'Notes',
  summary: 'Notes',
  purpose: 'integrations',
  connections: [
    {
      id: provider,
      title: 'Notes',
      appTypes: ['personal'],
      clientTypes: ['public'],
      authMethods: ['device-code'],
      endpoints: { origins: [origin] },
      scopes: { notes: { title: 'Notes', dataClasses: ['personal-read', 'external-write'] } }
    }
  ],
  capabilities: [read, write].map((id) => ({
    kind: 'session',
    entry: 'accounts',
    id,
    version: '1.0.0',
    title: id,
    description: id,
    input: { type: 'object' },
    effect: id === read ? 'none' : 'external-unknown',
    dataClasses: [id === read ? 'personal-read' : 'external-write'],
    ...(id === write ? { job: true } : {}),
    permissions: [
      {
        resourceType: 'fixture.notes',
        action: id,
        connection: provider,
        scopeAlternatives: [['notes']]
      }
    ]
  }))
});
const release: ReleaseContract = {
  entries,
  supply: {
    originalManifest: {},
    components: [{ kind: 'bundle-host', descriptor: { declaration } }]
  } as unknown as ReleaseContract['supply']
};

async function fixture(agent = false) {
  const root = await mkdtemp(join(tmpdir(), 'keeco-kernel-accounts-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'test.sqlite'));
  cleanups.push(() => db.close());
  const owner = {
    ownerId: newEntityId(),
    deviceId: newEntityId(),
    tenantId: principal.tenantId,
    userId: principal.subject.id
  };
  const host = await openKernelHost(db, {
    owner,
    shipped: { packageKey },
    offers: ['connections', 'jobs', 'tools']
  });
  cleanups.push(host.close);
  const core = await openSqliteConnectionCoreStore(db);
  const ctx = new Context();
  cleanups.push(() => ctx.fiber.dispose());
  const credentials = new InMemoryCredentialStore();
  const authorization = new AuthorizationPortService(ctx, {
    hostAuthority: agent ? 'account' : 'device'
  });
  await ctx.plugin(
    createConnectionsPlugin({
      store: credentials,
      coreStore: core,
      egress: new EgressService(ctx),
      hostFacts,
      authorization,
      evaluatorPort: authorization
    })
  );
  const composition = openComposition(ctx, entries, [release], host.kernel.ports);
  cleanups.push(() => composition.dispose());
  let api!: Connections;
  let jobs!: Jobs;
  const work = { run: async (_call: JobCall) => {} };
  const plugin = definePlugin({
    name: 'account-fixture',
    inject: ['connections', 'jobs', 'tools'],
    apply(ports) {
      api = ports.connections;
      jobs = ports.jobs;
      api.provider(provider, {});
      ports.tools.bind(read, async (_, call) => {
        const handle = await api.open(call, { permission: read });
        await core.insertConnection({ ...own, connectionId: newEntityId() });
        expect(await api.accounts(call, provider)).toEqual([handle.account]);
        const text = await (await handle.fetch(origin)).text();
        handle.close();
        await expect(handle.fetch(origin)).rejects.toMatchObject({ code: 'withdrawn' });
        return { origin: call.origin, text };
      });
      for (const permission of [read, write])
        jobs.define(permission, (call) => work.run(call), { permission });
    }
  });
  await composition.mount({ name: packageKey, plugin });
  composition.verifyCapabilities(['accounts'], declaration);
  const connectionId = newEntityId();
  const own = await core.insertConnection({
    connectionId,
    tenantId: owner.tenantId,
    userId: owner.userId,
    providerId: provider,
    providerAppId: null,
    externalAccountId: null,
    authMethod: 'device-code',
    grantedScopes: ['notes'],
    enabledOperations: [],
    status: 'active',
    credentialRevision: 1,
    expiresAt: null,
    displayLabel: 'Owner'
  });
  const other = await core.insertConnection({
    ...own,
    connectionId: newEntityId(),
    userId: newEntityId()
  });
  await credentials.modifyRecord(owner.tenantId, credentialKey('connection', connectionId), () => ({
    token: 'fixture-token'
  }));
  const send = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok'));
  const run = <T>(permission: string, action: (call: Call) => Promise<T>) =>
    host.kernel.run(packageKey, { ...host.source, permission }, action);
  const schedule = async (job: string, key: string, handler: typeof work.run) => {
    work.run = handler;
    await run(job, async (call) => {
      const { account } = await api.open(call, { permission: job });
      await jobs.schedule(call, { job, key, account, when: { at: new Date(0).toISOString() } });
    });
    await host.kernel.jobs.runDue();
  };
  return {
    api,
    run,
    send,
    connectionId,
    own,
    other,
    core,
    host,
    jobs,
    work,
    schedule,
    db,
    authorization,
    connections: ctx.connections
  };
}

it('opens only the declared account for a live call and rechecks grants before sending', async () => {
  const { api, run, send, connectionId, other, core } = await fixture();
  await expect(run(write, (call) => api.open(call, { permission: read }))).rejects.toMatchObject({
    code: 'denied'
  });
  const { call, handle } = await run('connector.' + read, async (call) => {
    const accounts = await api.accounts(call, provider);
    expect(accounts).toHaveLength(1);
    const [account] = accounts;
    expect(account).toEqual({
      connectionId,
      subject: expect.any(String),
      identity: 'user',
      label: 'Owner',
      usable: true
    });
    await expect(api.accounts(call, 'other')).rejects.toMatchObject({ code: 'denied' });
    await expect(api.accounts({ ...call }, provider)).rejects.toMatchObject({ code: 'withdrawn' });
    await expect(api.open(call, { permission: write })).rejects.toMatchObject({ code: 'denied' });
    await expect(
      api.open(call, {
        permission: read,
        account: { connectionId: other.connectionId, subject: connectionSubject(other) }
      })
    ).rejects.toMatchObject({ code: 'withdrawn' });
    await expect(
      api.open(call, { permission: read, account: { connectionId, subject: 'different' } })
    ).rejects.toMatchObject({ code: 'withdrawn' });
    const handle = await api.open(call, { permission: read });
    expect(handle.account).toEqual(account);
    expect(handle.scopes).toEqual(['notes']);
    await expect(handle.fetch(origin, { method: 'POST' })).rejects.toMatchObject({
      code: 'withdrawn'
    });
    expect(await (await handle.fetch(origin)).text()).toBe('ok');
    expect((send.mock.calls[0]![0] as Request).headers.get('authorization')).toBe(
      'Bearer fixture-token'
    );
    await core.updateConnection(connectionId, { status: 'revoked' });
    await expect(handle.fetch(origin)).rejects.toMatchObject({ code: 'withdrawn' });
    return { call, handle };
  });
  await expect(api.accounts(call, provider)).rejects.toMatchObject({ code: 'withdrawn' });
  await expect(api.open(call, { permission: read })).rejects.toMatchObject({ code: 'withdrawn' });
  await expect(handle.fetch(origin)).rejects.toMatchObject({ code: 'withdrawn' });
  expect(send).toHaveBeenCalledTimes(1);
});

it('dispatches only a bound account tool under the run’s delegated authority and pins its account', async () => {
  const { connections, authorization, connectionId, send } = await fixture(true);
  expect(connectorToolCapabilities(connections.registry, hostFacts).map((item) => item.id)).toEqual(
    [capability]
  );
  const store = new InMemoryRunStore();
  const claim = await dispatched(store);
  const lane = connections.invocation!;
  const authority = createConnectorRunAuthority({
    store,
    hostAuthority: 'account',
    proofActive: async (accepted) =>
      accepted.accountAuthentication?.kind === 'account-session' &&
      principal.accountAuthentication?.kind === 'account-session' &&
      accepted.accountAuthentication.accountId === principal.accountAuthentication.accountId &&
      accepted.accountAuthentication.sessionId === principal.accountAuthentication.sessionId,
    operationOf: (group, operation) => lane.operationOf(group, operation)
  });
  const unregister = authorization.evaluator(DELEGATION_RESOURCE_TYPE, authority.evaluator);
  const target = new ConnectorToolTarget({
    store,
    connections: () => connections.service,
    connectionInvocation: () => lane,
    connectionPrincipalOf: (facts) => authority.principalOf(facts.runId)
  });
  try {
    const receipt = await target.execute({
      ...claim.command,
      input: { ...claim.command.input, invocation: invocationOf(claim, claim.attempt) }
    });
    expect(receipt).toMatchObject({
      outcome: 'succeeded',
      output: { origin: 'agent', text: 'ok' }
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(
      await store.getRunConnectionPin(claim.run.id, 'fixture', lane.connectionScopeOf('fixture')!)
    ).toMatchObject({
      selection: { kind: 'local', connectionId },
      subject: expect.any(String)
    });
  } finally {
    unregister();
    await target.close();
  }
});

it('withdraws the open handle when the user cancels a job before its request', async () => {
  const { api, run, send, host, jobs, schedule } = await fixture();
  const account = await run(read, async (call) => (await api.accounts(call, provider))[0]!);
  let refused = false;
  await schedule(write, 'cancel', async (job) => {
    const handle = await api.open(job, { permission: write, account });
    await run(write, (call) => jobs.cancel(call, job.key));
    await expect(handle.fetch(origin, { method: 'POST' })).rejects.toMatchObject({
      code: 'withdrawn'
    });
    refused = true;
  });
  expect(host.state.failures).toEqual([]);
  expect(refused).toBe(true);
  expect(send).not.toHaveBeenCalled();
});

it('keeps a job on the approved operation and account, including when the worker renews it', async () => {
  const { api, jobs, run, core, host, work, own, db } = await fixture();
  await core.insertConnection({ ...own, connectionId: newEntityId(), displayLabel: 'Second' });
  const [account, second] = await run(write, async (call) => {
    const accounts = await api.accounts(call, provider);
    return [
      accounts.find((a) => a.connectionId === own.connectionId)!,
      accounts.find((a) => a.connectionId !== own.connectionId)!
    ] as const;
  });
  const plan = { job: write, key: 'renew', account, when: { at: new Date(0).toISOString() } };
  await run(read, async (call) => {
    await api.open(call, { permission: read, account });
    await expect(jobs.schedule(call, { ...plan, job: read })).rejects.toMatchObject({
      code: 'denied'
    });
    await expect(jobs.schedule(call, plan)).rejects.toMatchObject({ code: 'denied' });
  });
  await run(write, async (call) => {
    await expect(jobs.schedule(call, plan)).rejects.toMatchObject({ code: 'denied' });
    await api.open(call, { permission: write, account });
    await expect(jobs.schedule(call, { ...plan, account: second })).rejects.toMatchObject({
      code: 'denied'
    });
    await jobs.schedule(call, plan);
  });
  const renew = { ...plan, when: { at: '2099-01-01T00:00:00.000Z' } };
  work.run = async (call) => {
    expect(await api.accounts(call, provider)).toEqual([account]);
    await expect(api.open(call, { permission: write, account: second })).rejects.toMatchObject({
      code: 'withdrawn'
    });
    await expect(jobs.schedule(call, { ...renew, account: second })).rejects.toMatchObject({
      code: 'denied'
    });
    await expect(jobs.schedule(call, { ...renew, key: 'clone' })).rejects.toMatchObject({
      code: 'denied'
    });
    await jobs.schedule(call, renew);
    await expect(jobs.schedule(call, renew)).rejects.toMatchObject({ code: 'withdrawn' });
  };
  await host.kernel.jobs.runDue();
  expect(host.state.failures).toEqual([]);
  expect((await db.query('SELECT due_at FROM kernel_plugin_jobs')).rows).toEqual([
    { due_at: renew.when.at }
  ]);
});

it('requires the original subject and does not replay an unacknowledged write', async () => {
  const { api, run, send, host, schedule, db } = await fixture();
  const account = await run(read, async (call) => (await api.accounts(call, provider))[0]!);
  send.mockRejectedValueOnce(new Error('lost response'));
  await schedule(write, 'publish', async (call) => {
    await expect(api.open(call, { permission: write })).rejects.toMatchObject({
      code: 'connection_required'
    });
    await expect(
      api.open(call, { permission: write, account: { ...account, subject: 'changed' } })
    ).rejects.toMatchObject({ code: 'withdrawn' });
    const handle = await api.open(call, { permission: write, account });
    expect(
      (await db.query('SELECT due_at FROM kernel_plugin_jobs WHERE plan_key=?', [call.key])).rows
    ).toEqual([{ due_at: null }]);
    handle.markEffectStarted();
    await expect(handle.fetch(origin, { method: 'POST' })).rejects.toMatchObject({
      code: 'outcome_unknown'
    });
  });
  expect(host.state.failures).toMatchObject([{ code: 'outcome_unknown' }]);
  await host.kernel.jobs.runDue();
  expect(send).toHaveBeenCalledTimes(1);
  expect((await db.query('SELECT due_at,attempt FROM kernel_plugin_jobs')).rows).toEqual([
    { due_at: null, attempt: 1 }
  ]);
});
