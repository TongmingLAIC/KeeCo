import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import { configSchema, resolveMailProductApps } from '@keeco/config';
import {
  connectorToolCapabilities,
  createAuthMethodPlugin,
  createConnectionsPlugin,
  createOAuthPkceAuthMethod,
  createSecretInputAuthMethod,
  personalHostFacts,
  type AttemptHandle,
  EgressService,
  openSqliteConnectionCoreStore,
  type ConnectionCoreStore
} from '@keeco/connections';
import { credentialKey, InMemoryCredentialStore } from '@keeco/credentials';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { KernelHost } from '@keeco/plugin-platform/kernel';
import { AuthorizationPortService, DELEGATION_RESOURCE_TYPE } from '@keeco/identity';
import { openComposition, personalLocalProfile, shippedDeclaration } from '@keeco/plugins';
import { createMailPlugin } from '@keeco/plugins/mail';

const entry = 'keeco-connector-mail';
const auth = '@keeco/connections/auth-secret-input';
const pkce = '@keeco/connections/auth-oauth-pkce';
const hostFacts = personalHostFacts('desktop', { confidentialAppStorage: true });
const localOrigin = 'http://127.0.0.1:9900';

async function mountMail(
  options: Parameters<typeof createMailPlugin>[0] = {},
  coreStore?: ConnectionCoreStore
) {
  const ctx = new Context();
  const port = new AuthorizationPortService(ctx, { hostAuthority: 'account' });
  const kernel = new KernelHost(['connections', 'tools']);
  const composition = openComposition(ctx, personalLocalProfile, undefined, kernel.ports);
  const store = new InMemoryCredentialStore();
  onTestFinished(async () => {
    await composition.dispose();
    await ctx.fiber.dispose();
  });
  await composition.mountAll([
    {
      name: '@keeco/plugins/connections',
      plugin: createConnectionsPlugin({
        store,
        ...(coreStore ? { coreStore, egress: new EgressService(ctx) } : {}),
        hostFacts,
        evaluatorPort: port,
        authorization: port
      })
    },
    { name: auth, plugin: createAuthMethodPlugin(auth, createSecretInputAuthMethod()) },
    { name: pkce, plugin: createAuthMethodPlugin(pkce, createOAuthPkceAuthMethod()) },
    { name: '@keeco/plugins/mail', plugin: createMailPlugin({ localOrigin, ...options }) }
  ]);
  const baseline = port.evaluatorTypes();
  await composition.setEnabled(entry, true);
  return { composition, connections: ctx.connections, port, baseline, store };
}

it('exposes only inbox reads and draft creation while the desktop mail plugin is active', async () => {
  const { composition, connections, port, baseline } = await mountMail();
  composition.verifyCapabilities([entry], shippedDeclaration('mail'));
  const { registry } = connections;
  const tools = () => connectorToolCapabilities(registry, hostFacts);
  expect(connections.providerCatalog()).toMatchObject([
    {
      providerId: 'mail',
      available: true,
      authMethods: [{ id: 'secret-input', available: true }],
      manifest: {
        applicationRequired: false,
        secretInput: {
          fields: [
            { name: 'email', secret: false },
            { name: 'host', secret: false },
            { name: 'password', secret: true }
          ]
        }
      }
    },
    {
      providerId: 'google-mail',
      personalAppClientTypes: ['confidential', 'public'],
      authMethods: [{ id: 'oauth-pkce', available: false }],
      manifest: { authMethods: ['oauth-pkce'] }
    },
    {
      providerId: 'microsoft-mail',
      personalAppClientTypes: ['public'],
      authMethods: [{ id: 'oauth-pkce', available: false }],
      manifest: { authMethods: ['oauth-pkce'] }
    }
  ]);
  const providers = ['mail', 'google-mail', 'microsoft-mail'];
  const activeTypes = new Set([
    ...baseline,
    ...providers.flatMap((id) => [id + '.inbox', id + '.drafts'])
  ]);
  expect(new Set(port.evaluatorTypes())).toEqual(activeTypes);
  const exposed = Object.fromEntries(tools().map((tool) => [tool.id, tool.sideEffect]));
  expect(Object.keys(exposed)).toHaveLength(9);
  for (const id of providers) {
    expect(exposed['connector.' + id + '.list-inbox']).toBe('none');
    expect(exposed['connector.' + id + '.read-message']).toBe('none');
    expect(exposed['connector.' + id + '.create-draft']).toBe('external-unknown');
    const connector = registry.connectorOf(id)!;
    expect(!!connector.needsSecret).toBe(id === 'mail');
    expect(Object.fromEntries(connector.operations.map((op) => [op.id, op.resourceType]))).toEqual({
      'list-inbox': id + '.inbox',
      'read-message': id + '.inbox',
      'create-draft': id + '.drafts'
    });
  }
  const signals = providers.map((id) => registry.connectorSignal(id));
  await composition.setEnabled(entry, false);
  for (const signal of signals) expect(signal?.aborted).toBe(true);
  for (const id of providers) expect(registry.providerOf(id)).toBeNull();
  expect(tools()).toEqual([]);
  expect(port.evaluatorTypes()).toEqual(baseline);
  await composition.setEnabled(entry, true);
  expect(new Set(port.evaluatorTypes())).toEqual(activeTypes);
  expect(tools()).toHaveLength(9);
});

const productApps = resolveMailProductApps({
  google: { clientId: 'local-fixture.apps.googleusercontent.com' },
  outlook: { clientId: '11111111-2222-4333-8444-555555555555' }
});

it('accepts only public mail registrations and requires a trusted desktop callback', async () => {
  const schema = configSchema.shape.mailConnections;
  expect(schema.parse(productApps)).toEqual(productApps);
  for (const extra of [{ clientSecret: 'invalid' }, { redirectUri: 'https://example.org' }])
    expect(schema.safeParse({ google: { ...productApps.google, ...extra } }).success).toBe(false);
  const { connections } = await mountMail({ productApps, localOrigin: 'http://example.org' });
  expect(connections.registry.providerOf('google-mail')?.productApp).toBeUndefined();
  expect(connections.registry.providerOf('microsoft-mail')?.productApp).toBeUndefined();
});

it.each([
  ['google-mail', 'personal'],
  ['microsoft-mail', 'personal'],
  ['google-mail', 'product'],
  ['microsoft-mail', 'product']
] as const)(
  'binds %s %s to local PKCE, offline consent and the declared mailbox scopes',
  async (id, appType) => {
    const { connections } = await mountMail({ productApps });
    const provider = connections.registry.providerOf(id)!;
    const method = connections.registry.authMethodOf('oauth-pkce')!;
    const google = id === 'google-mail';
    const redirect = localOrigin + '/api/v1/connections/oauth/callback';
    const secrets = new Map<string, unknown>();
    const confidential = google && appType === 'personal';
    if (confidential) secrets.set('client_secret', 'fixture-key');
    expect(connections.providerCatalog().find((p) => p.providerId === id)?.authMethods).toEqual([
      { id: 'oauth-pkce', available: true }
    ]);
    const requestedScopes = Object.keys(provider.scopes);
    const scopes = google
      ? requestedScopes
      : ['https://graph.microsoft.com/User.Read', 'https://graph.microsoft.com/Mail.ReadWrite'];
    const exchange = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        access_token: 'token',
        refresh_token: 'refresh',
        expires_in: 3600,
        scope: scopes.join(' ')
      })
    );
    const attempt: AttemptHandle = {
      id: 'attempt',
      provider,
      requestedScopes,
      signal: new AbortController().signal,
      app: {
        appId: 'app',
        providerId: id,
        appType,
        clientType: confidential ? 'confidential' : 'public',
        clientId: appType === 'personal' ? 'client' : provider.productApp!.clientId,
        tenantId: appType === 'personal' ? 'owner' : null,
        redirectUris: appType === 'personal' ? [redirect] : [...provider.productApp!.redirectUris!],
        status: 'active'
      },
      fetch: Object.assign(exchange, { boundOrigins: provider.endpoints.origins }),
      putSecret: async (k, v) => {
        secrets.set(k, v);
      },
      getSecret: async (k) => secrets.get(k)
    };
    await expect(
      method.begin({ ...attempt, requestedScopes: [...requestedScopes, 'Mail.Send'] })
    ).rejects.toMatchObject({ code: 'mail_scope_invalid' });
    await expect(
      method.begin({
        ...attempt,
        app: { ...attempt.app!, redirectUris: ['https://example.org/callback'] }
      })
    ).rejects.toMatchObject({ code: 'mail_callback_invalid' });
    const step = await method.begin(attempt);
    if (step.kind !== 'open-url') throw new Error('Expected authorization URL');
    const url = new URL(step.url);
    expect(url.hostname).toBe(google ? 'accounts.google.com' : 'login.microsoftonline.com');
    const params = url.searchParams;
    expect(params.get('client_id')).toBe(
      appType === 'personal' ? 'client' : productApps[google ? 'google' : 'outlook']!.clientId
    );
    expect(params.get('redirect_uri')).toBe(redirect);
    expect(params.get('code_challenge_method')).toBe('S256');
    expect(params.get('scope')?.split(' ')).toEqual(requestedScopes);
    expect(params.get('prompt')).toContain('select_account');
    if (google) expect(params.get('access_type')).toBe('offline');
    else expect(requestedScopes).toContain('offline_access');
    const callback = (state: string) =>
      method.continue!(attempt, { kind: 'callback', query: { state, code: 'code' } });
    await expect(callback('wrong')).rejects.toMatchObject({ code: 'state_mismatch' });
    expect(exchange).not.toHaveBeenCalled();
    const done = await callback(params.get('state')!);
    expect(done).toMatchObject({
      kind: 'completed',
      grantedScopes: google ? requestedScopes : ['User.Read', 'Mail.ReadWrite']
    });
    const [endpoint, init] = exchange.mock.calls[0]!;
    expect(endpoint).toBe(provider.endpoints.token);
    const form = new URLSearchParams(String(init?.body));
    expect(form.get('code_verifier')).toEqual(secrets.get('verifier'));
    expect(form.get('client_secret')).toBe(confidential ? 'fixture-key' : null);
  }
);

it('requires the selected mailbox and permission to read the original when drafting a reply', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-mail-'));
  const db = await SqliteDatabase.open(join(root, 'test.sqlite'));
  onTestFinished(async () => {
    await db.close();
    await rm(root, { recursive: true, force: true });
  });
  const core = await openSqliteConnectionCoreStore(db);
  const { connections, port, store } = await mountMail({}, core);
  const email = 'owner@example.org';
  const host = 'imap.example.org';
  const login = { email, host, password: 'fixture' };
  const sameAccount = connections.registry.providerOf('mail')!.hooks.sameSecretAccount!;
  expect(sameAccount(login, { ...login, password: 'updated' })).toBe(true);
  expect(sameAccount(login, { ...login, host: 'other.example.org' })).toBe(false);
  expect(sameAccount(login, { ...login, email: 'other@example.org' })).toBe(false);
  const scope = { tenantId: newEntityId(), userId: newEntityId() };
  const connectionId = newEntityId();
  await core.insertConnection({
    ...scope,
    connectionId,
    providerId: 'mail',
    providerAppId: null,
    externalAccountId: null,
    authMethod: 'secret-input',
    grantedScopes: [],
    enabledOperations: ['create-draft'],
    status: 'active',
    credentialRevision: 1,
    expiresAt: null,
    displayLabel: 'Owner'
  });
  await store.modifyRecord(scope.tenantId, credentialKey('connection', connectionId), () => login);
  const revoke = port.evaluator(DELEGATION_RESOURCE_TYPE, {
    authority: 'account',
    async evaluate() {
      return {
        effect: 'allow',
        decisionId: newEntityId(),
        policyVersion: 'fixture',
        expiresAt: null,
        obligations: []
      };
    }
  });
  const markEffectStarted = vi.fn();
  const runId = newEntityId();
  const draft = { email, to: ['recipient@example.org'], subject: 'Re: Update', text: 'Thanks' };
  const reply = (mailbox: string) =>
    connections.invocation!.invoke({
      scope,
      connectionId,
      connectorId: 'mail',
      operationId: 'create-draft',
      principal: {
        kind: 'agent-run',
        scope,
        runId,
        delegationId: newEntityId(),
        initiator: {
          kind: 'account',
          accountId: newEntityId(),
          scope,
          proof: { kind: 'session', sessionId: newEntityId() }
        }
      },
      input: { ...draft, replyTo: { mailbox, uidValidity: '2', uid: 1 } },
      call: {
        runId,
        callId: newEntityId(),
        operationVersion: '1.0.0',
        idempotencyKey: newEntityId()
      },
      markEffectStarted
    });
  await expect(reply('other@example.org (imap.example.org)')).rejects.toThrow(
    '所选邮箱与邮件不匹配'
  );
  await expect(reply('owner@example.org (imap.example.org)')).rejects.toThrow(
    '回复草稿需要读取原邮件'
  );
  revoke();
  await expect(reply('owner@example.org (imap.example.org)')).rejects.toMatchObject({
    code: 'authorization_offline'
  });
  expect(markEffectStarted).not.toHaveBeenCalled();
});
