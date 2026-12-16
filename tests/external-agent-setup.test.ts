import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { SecretsBox } from '@keeco/secrets';
import { openSqliteAccountIdentityStore } from '@keeco/identity';
import { afterEach, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage/local';
import {
  DesktopExternalAgentDiscovery,
  DesktopExternalAgentSetup,
  officialLoginUrl
} from '@keeco/plugins/external-agents';
import type { CapabilityPermissions } from '@keeco/execution-plane';
import { registerExternalAgentRoutes } from '../apps/api/src/external-agents.js';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function world(modelListFails = false, legacy = false) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-agent-setup-')));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const executable = join(root, 'fixture.mjs');
  await writeFile(
    executable,
    `#!${process.execPath}
import {createInterface} from 'node:readline';
import {existsSync,writeFileSync,rmSync} from 'node:fs';
const marker = process.env.HOME + '/logged-in';
if (process.argv.includes('app-server')) {
 const send = value => process.stdout.write(JSON.stringify(value)+'\\n');
 createInterface({input:process.stdin}).on('line', line => {
  const m = JSON.parse(line);
  if (!m.id) return;
  if (m.method === 'account/read' && existsSync(${JSON.stringify(join(root, 'hold-check'))})) {
   writeFileSync(${JSON.stringify(join(root, 'checking-pid'))}, String(process.pid)); return;
  }
  if (${modelListFails} && m.method === 'model/list') {
   send({id:m.id,error:{code:-32603,message:'fixture catalog unavailable'}}); return;
  }
  let result = {};
  if (m.method === 'account/read') result={account: existsSync(marker)?{type:'chatgpt'}:null};
  if (m.method === 'model/list') result={data:[{model:'fixture-model',displayName:'Fixture model'}]};
  if (m.method === 'account/login/start') {
   result={loginId:'external-login',authUrl:'https://auth.openai.com/oauth/authorize?state=fixture'};
   setTimeout(()=>{writeFileSync(marker,'yes');send({method:'account/login/completed',params:{success:true}})},150);
  }
  if (m.method === 'account/logout') rmSync(marker,{force:true});
  send({id:m.id,result});
 });
} else {
 if (process.argv.includes('login')) { process.stdout.write('https://claude.ai/oauth/authorize?state=fixture\\n'); setTimeout(()=>{writeFileSync(marker,'yes');process.exit(0)},150); }
 else if (process.argv.includes('logout')) { rmSync(marker,{force:true}); }
 else { process.stdout.write(JSON.stringify({loggedIn:existsSync(marker),configDirectory:process.env.CLAUDE_CONFIG_DIR})); }
}
`,
    { mode: 0o700 }
  );
  const db = await SqliteDatabase.open(join(root, 'test.sqlite'));
  cleanup.push(() => db.close());
  const box = new SecretsBox({ masterKey: randomBytes(32).toString('base64') });
  let legacyAccount: string | undefined;
  let legacyCiphertext: string | undefined;
  if (legacy) {
    const accounts = await openSqliteAccountIdentityStore(db, {
      sessionTtlMs: 60000,
      rememberMeTtlMs: 60000
    });
    legacyAccount = (await accounts.localDefault({ ip: null, userAgent: null })).login.principal
      .authentication.accountId;
    await db.migrate('external-agent-settings', 1, [
      {
        sql: `CREATE TABLE external_agent_settings (
        account_id TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
        PRIMARY KEY (account_id, provider))`
      }
    ]);
    await db.migrate('external-agent-settings', 2, [
      {
        sql: "ALTER TABLE external_agent_settings ADD COLUMN auth_mode TEXT NOT NULL DEFAULT 'oauth'"
      },
      { sql: "ALTER TABLE external_agent_settings ADD COLUMN base_url TEXT NOT NULL DEFAULT ''" },
      { sql: 'ALTER TABLE external_agent_settings ADD COLUMN sealed_key TEXT' }
    ]);
    await db.migrate('external-agent-settings', 3, [
      {
        sql: "UPDATE external_agent_settings SET auth_mode='local' WHERE provider IN ('codex','claude-code') AND auth_mode='oauth'"
      }
    ]);
    await db.migrate('external-agent-settings', 4, [{ sql: 'SELECT 1' }]);
    await db.migrate('external-agent-settings', 5, [{ sql: 'SELECT 1' }]);
    legacyCiphertext = box.encrypt('legacy-isolated-key', Buffer.from(`${legacyAccount}:codex`));
    await db.query('INSERT INTO external_agent_settings VALUES(?,?,?,?,?,?)', [
      legacyAccount,
      'codex',
      'legacy-model',
      'api-key',
      'https://model.example.test',
      legacyCiphertext
    ]);
  }
  const owner = await ensureTestLocalOwner(db);
  const config = {
    executable,
    home: join(root, 'profiles'),
    workspaceRoot: join(root, 'work'),
    writable: false,
    timeoutMs: 10_000
  };
  const discovery = new DesktopExternalAgentDiscovery(
    {
      codex: config,
      workbuddy: null,
      zcode: null,
      'deepseek-harness': null,
      openclaw: null,
      'hermes-agent': null,
      claudeCode: { ...config, home: join(root, 'claude') },
      opencode: { ...config, home: join(root, 'opencode'), egressHosts: [] }
    },
    root,
    ''
  );

  const setup = new DesktopExternalAgentSetup(db, discovery, '/usr/bin:/bin', {
    seal: async (value, aad) => box.encrypt(value, aad),
    unseal: async (value, aad) => box.decrypt(value, aad)
  });
  await setup.initialize();
  cleanup.push(() => setup.close());
  return {
    root,
    db,
    discovery,
    setup,
    account: owner.ownerId,
    box,
    legacyAccount,
    legacyCiphertext
  };
}

it('drains an in-flight account probe and its child process before closing the host', async () => {
  const { setup, account, root } = await world();
  await writeFile(join(root, 'hold-check'), '');
  const check = setup.check(account, 'codex');
  const settled = check.then(
    () => 'completed',
    (error: Error) => error.message
  );
  const pid = await vi.waitFor(
    async () => {
      const value = Number(await readFile(join(root, 'checking-pid'), 'utf8'));
      expect(value).toBeGreaterThan(0);
      return value;
    },
    { timeout: 10_000 }
  );
  await setup.close();
  expect(await settled).toBe('external_agent_setup_closed');
  expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
  await expect(setup.check(account, 'codex')).rejects.toThrow('external_agent_setup_closed');
});

it('keeps a verified Codex login when the advisory model catalog is unavailable', async () => {
  const { setup, account } = await world(true);
  await setup.saveConnection(account, 'codex', { authMode: 'oauth', model: '' });
  await setup.start(account, 'codex');
  await expect.poll(async () => (await setup.view(account, 'codex')).login.state).toBe('completed');
  const status = await setup.check(account, 'codex');
  expect(status.authentication).toBe('signed-in');
  expect(status.models).toEqual([]);
});

it.each(['codex', 'claude-code'] as const)(
  'owns official %s login, status, model and logout per account',
  async (provider) => {
    const { setup, account } = await world();
    const other = newEntityId();
    await setup.saveConnection(account, provider, { authMode: 'oauth', model: '' });
    expect((await setup.check(account, provider)).authentication).toBe('signed-out');
    expect((await setup.start(account, provider)).login.state).toBe('pending');
    await expect
      .poll(async () => (await setup.view(account, provider)).login.state)
      .toBe('completed');
    expect((await setup.check(account, provider)).authentication).toBe('signed-in');
    await expect(setup.check(other, provider)).rejects.toThrow('owner_required');
    await setup.save(account, provider, 'fixture-model');
    expect((await setup.configuration(account, provider)).model).toBe('fixture-model');
    await expect(setup.configuration(other, provider)).rejects.toThrow('owner_required');
    expect((await setup.logout(account, provider)).authentication).toBe('signed-out');
  }
);

it.each(['codex', 'claude-code'] as const)(
  'resolves %s native authentication from the OS account when the desktop contains HOME',
  async (provider) => {
    const { setup, account, root } = await world();
    const nativeHome = userInfo().homedir;
    vi.stubEnv('HOME', root);
    vi.stubEnv('USERPROFILE', root);
    const config = await setup.configuration(account, provider);
    expect(config.home).toBe(join(nativeHome, provider === 'codex' ? '.codex' : '.claude'));
    // Only the fixture is launched. It inspects directory arguments, never
    // reads the user's native authentication files or writes a login.
    await writeFile(
      config.executable,
      `#!${process.execPath}
import { createInterface } from 'node:readline';
const nativeHome = ${JSON.stringify(nativeHome)};
const valid = process.env.HOME === nativeHome;
if (process.argv.includes('app-server')) {
 createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line); if (!m.id) return;
  const result = m.method === 'account/read'
   ? { account: valid && process.env.CODEX_HOME === ${JSON.stringify(join(nativeHome, '.codex'))} ? {type:'chatgpt'} : null }
   : m.method === 'model/list' ? {data:[]} : {};
  process.stdout.write(JSON.stringify({id:m.id,result})+'\\n');
 });
} else {
 process.stdout.write(JSON.stringify({loggedIn:valid && process.env.CLAUDE_CONFIG_DIR === ${JSON.stringify(join(nativeHome, '.claude'))}}));
}
`,
      { mode: 0o700 }
    );
    expect((await setup.check(account, provider)).authentication).toBe('signed-in');
  }
);

it('persists only non-secret model settings and rejects injected paths or command fragments', async () => {
  const { setup, account, db, discovery } = await world();
  await expect(setup.configuration('../escape', 'codex')).rejects.toThrow('invalid_owner');
  await expect(setup.save(account, 'codex', 'model --exec secret')).rejects.toThrow(
    'invalid_model'
  );
  await setup.save(account, 'codex', 'model-v1');
  const restarted = new DesktopExternalAgentSetup(db, discovery, '');
  await restarted.initialize();
  expect((await restarted.configuration(account, 'codex')).model).toBe('model-v1');
  expect((await restarted.view(account, 'codex')).authentication).toBe('not-checked');
});

it('accepts only HTTPS official authorization links', () => {
  for (const value of [
    'javascript:alert(1)',
    'https://auth.openai.com.evil.test/oauth',
    'https://u:p@auth.openai.com/oauth',
    'https://auth.openai.com:999/oauth',
    'https://auth.openai.com/not-auth'
  ])
    expect(() => officialLoginUrl('codex', value)).toThrow();
  expect(officialLoginUrl('codex', 'https://auth.openai.com/oauth/authorize')).toContain(
    '/oauth/authorize'
  );
  expect(officialLoginUrl('claude-code', 'https://claude.com/cai/oauth/authorize')).toContain(
    '/cai/oauth/authorize'
  );
  expect(() =>
    officialLoginUrl('claude-code', 'https://auth.openai.com/oauth/authorize')
  ).toThrow();
});

it('encrypts API keys with account/provider binding and refuses key reuse for a changed endpoint', async () => {
  const { setup, account, db } = await world();
  const key = 'test-key-never-return-or-store-plaintext';
  const saved = await setup.saveConnection(account, 'codex', {
    authMode: 'api-key',
    model: 'service-model',
    baseUrl: 'https://service.example/v1',
    apiKey: key
  });
  expect(saved).toMatchObject({ authMode: 'api-key', hasApiKey: true });
  expect(JSON.stringify(saved)).not.toContain(key);
  const rows = (await db.query('SELECT * FROM external_agent_settings', [])).rows;
  expect(JSON.stringify(rows)).not.toContain(key);
  expect((await setup.configuration(account, 'codex')).apiCredentials).toEqual({
    apiKey: key,
    baseUrl: 'https://service.example/v1'
  });
  await expect(
    setup.saveConnection(account, 'codex', {
      authMode: 'api-key',
      model: 'service-model',
      baseUrl: 'https://other.example/v1'
    })
  ).rejects.toThrow('key_required');
  await setup.saveConnection(account, 'codex', {
    authMode: 'api-key',
    model: 'service-model-2',
    baseUrl: 'https://service.example/v1'
  });
  expect((await setup.configuration(account, 'codex')).model).toBe('service-model-2');
  await setup.logout(account, 'codex');
  await expect(setup.configuration(account, 'codex')).rejects.toThrow('key_required');
});

it('configures OpenCode with encrypted per-account credentials and exact provider origin, without OAuth', async () => {
  const { setup, account, db } = await world();
  expect(await setup.check(account, 'opencode')).toMatchObject({
    authMode: 'local',
    authentication: 'not-checked'
  });
  await expect(setup.start(account, 'opencode')).rejects.toThrow('unsupported');
  await expect(
    setup.saveConnection(account, 'opencode', { authMode: 'oauth', model: '' })
  ).rejects.toThrow('unsupported');
  const saved = await setup.saveConnection(account, 'opencode', {
    authMode: 'api-key',
    model: 'org/model',
    baseUrl: 'https://model.example/v1',
    apiKey: 'isolated-test-key'
  });
  expect(saved).toMatchObject({
    authentication: 'configured',
    model: 'org/model',
    hasApiKey: true
  });
  expect(await setup.configuration(account, 'opencode')).toMatchObject({
    model: 'org/model',
    egressHosts: ['https://model.example'],
    apiCredentials: { apiKey: 'isolated-test-key', baseUrl: 'https://model.example/v1' }
  });
  await expect(setup.view(newEntityId(), 'opencode')).rejects.toThrow('owner_required');
  expect(
    JSON.stringify((await db.query('SELECT * FROM external_agent_settings', [])).rows)
  ).not.toContain('isolated-test-key');
  expect(JSON.stringify(saved)).not.toContain('isolated-test-key');
  await setup.logout(account, 'opencode');
  await expect(setup.configuration(account, 'opencode')).rejects.toThrow('key_required');
});

it('requires authenticated same-origin setup requests and never exposes profile paths', async () => {
  const { setup, account, discovery } = await world();
  const app = Fastify();
  cleanup.push(() => app.close());
  app.addHook('onRequest', async (request) => {
    if (request.headers.authorization === 'Bearer test')
      request.localActor = {
        ownerId: account,
        userId: account,
        tenantId: newEntityId()
      } as NonNullable<typeof request.localActor>;
  });
  registerExternalAgentRoutes(
    app,
    discovery,
    {
      contextsFor: async () => ({ identity: { contexts: [] }, capabilities: new Map() }),
      definitionsFor: () => []
    } as unknown as CapabilityPermissions,
    setup
  );
  const check = vi.spyOn(setup, 'check');
  const installations = await app.inject({
    url: '/api/v1/external-agents?view=installation',
    headers: { authorization: 'Bearer test' }
  });
  expect(installations.statusCode).toBe(200);
  expect(installations.json().agents).toContainEqual(
    expect.objectContaining({
      provider: 'codex',
      installed: true,
      available: false,
      authentication: 'not-checked'
    })
  );
  expect(check).not.toHaveBeenCalled();
  const inventory = await app.inject({
    url: '/api/v1/external-agents',
    headers: { authorization: 'Bearer test' }
  });
  expect(inventory.statusCode, inventory.body).toBe(200);
  expect(check).not.toHaveBeenCalled();
  expect(
    inventory
      .json()
      .agents.every(
        (agent: { modelContentPolicy: { dlp: string } }) =>
          agent.modelContentPolicy.dlp === 'not-covered'
      )
  ).toBe(true);
  const url = '/api/v1/external-agents/codex/setup/model';
  expect(
    (
      await app.inject({
        method: 'POST',
        url,
        headers: { origin: 'http://localhost:80' },
        payload: { model: 'x' }
      })
    ).statusCode
  ).toBe(401);
  expect(
    (
      await app.inject({
        method: 'POST',
        url,
        headers: { authorization: 'Bearer test', origin: 'https://untrusted.test' },
        payload: { model: 'x' }
      })
    ).statusCode
  ).toBe(403);
  const result = await app.inject({
    method: 'POST',
    url,
    headers: { authorization: 'Bearer test', origin: 'http://localhost:80' },
    payload: { model: 'x' }
  });
  expect(result.statusCode).toBe(200);
  expect(result.json()).toMatchObject({ model: 'x', authentication: 'signed-out' });
  expect(result.body).not.toContain('profiles');
  expect(
    (
      await app.inject({
        method: 'POST',
        url,
        headers: { authorization: 'Bearer test', origin: 'http://localhost:80' },
        payload: { model: 'x', executable: '/bin/sh' }
      })
    ).statusCode
  ).toBe(400);
});

it.each(['codex', 'claude-code'] as const)(
  'defaults %s to native configuration and never logs out the original account',
  async (provider) => {
    const { setup, account } = await world();
    const config = await setup.configuration(account, provider);
    expect(config.nativeConfiguration).toBe(true);
    expect(config.apiCredentials).toBeUndefined();
    expect((await setup.view(account, provider)).authMode).toBe('local');
    await expect(setup.logout(account, provider)).rejects.toThrow(
      'native_login_managed_by_runtime'
    );
  }
);

it.each(['deepseek-harness', 'openclaw', 'hermes-agent'] as const)(
  'keeps %s model selection in KeeCo and clears it when returning to native configuration',
  async (provider) => {
    const { setup, account, discovery, db } = await world();
    const native = await discovery.configuration('codex');
    vi.spyOn(discovery, 'configuration').mockResolvedValue(native);
    const model = newEntityId();
    await setup.saveConnection(account, provider, { authMode: 'keeco', model });
    expect(await setup.configuration(account, provider)).toMatchObject({
      nativeConfiguration: true,
      modelSource: 'keeco',
      model
    });
    expect(await setup.view(account, provider)).toMatchObject({
      authMode: 'keeco',
      model,
      hasApiKey: false
    });
    const row = (
      await db.query(
        'SELECT sealed_key,base_url FROM external_agent_settings WHERE owner_id=? AND provider=?',
        [account, provider]
      )
    ).rows[0];
    expect(row).toMatchObject({ sealed_key: null, base_url: '' });
    await expect(
      setup.saveConnection(account, provider, { authMode: 'keeco', model, apiKey: 'must-not-copy' })
    ).rejects.toThrow('model_source_invalid');
    await setup.saveConnection(account, provider, { authMode: 'local', model });
    expect(await setup.configuration(account, provider)).toMatchObject({
      nativeConfiguration: true,
      modelSource: 'local'
    });
    expect(await setup.view(account, provider)).toMatchObject({
      authMode: 'local',
      model: '',
      hasApiKey: false
    });
  }
);

it('migrates legacy credential AAD and profile references, then seals replacement keys to the owner', async () => {
  const { setup, account, db, root, box, legacyAccount, legacyCiphertext } = await world(
    false,
    true
  );
  expect(legacyAccount).toBeDefined();
  expect(legacyAccount).not.toBe(account);
  expect(await setup.configuration(account, 'codex')).toMatchObject({
    model: 'legacy-model',
    home: join(root, 'profiles', 'accounts', legacyAccount!),
    profileDirectoryKey: legacyAccount,
    apiCredentials: { apiKey: 'legacy-isolated-key', baseUrl: 'https://model.example.test' }
  });
  expect(
    (
      await db.query(
        'SELECT owner_id,legacy_owner_ref,sealed_key_owner_ref,sealed_key FROM external_agent_settings'
      )
    ).rows[0]
  ).toEqual({
    owner_id: account,
    legacy_owner_ref: legacyAccount,
    sealed_key_owner_ref: legacyAccount,
    sealed_key: legacyCiphertext
  });
  await setup.initialize();
  await setup.saveConnection(account, 'codex', {
    authMode: 'api-key',
    model: 'changed-model',
    baseUrl: 'https://model.example.test'
  });
  expect((await setup.configuration(account, 'codex')).apiCredentials?.apiKey).toBe(
    'legacy-isolated-key'
  );
  await setup.saveConnection(account, 'codex', {
    authMode: 'api-key',
    model: 'changed-model',
    baseUrl: 'https://model.example.test',
    apiKey: 'replacement-isolated-key'
  });
  const row = (
    await db.query('SELECT sealed_key_owner_ref,sealed_key FROM external_agent_settings')
  ).rows[0]!;
  expect(row.sealed_key_owner_ref).toBe(account);
  expect(box.decrypt(String(row.sealed_key), Buffer.from(`${account}:codex`))).toBe(
    'replacement-isolated-key'
  );
  expect(() =>
    box.decrypt(String(row.sealed_key), Buffer.from(`${legacyAccount}:codex`))
  ).toThrow();
  expect(await setup.configuration(account, 'codex')).toMatchObject({
    profileDirectoryKey: legacyAccount
  });
  await db.query('UPDATE external_agent_settings SET sealed_key_owner_ref=?', [newEntityId()]);
  await expect(setup.configuration(account, 'codex')).rejects.toThrow('owner_reference_invalid');
});
