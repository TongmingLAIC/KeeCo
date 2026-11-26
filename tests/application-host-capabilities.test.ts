import { expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import {
  applicationEventHeaders,
  applicationTextField,
  channelRegistryPlugin,
  createChannelAdapterPlugin,
  mergeMessagingConfiguration,
  messagingConfigurationView,
  type MessagingApplicationDefinition
} from '@keeco/channels';
import { InMemoryCredentialStore, credentialKey } from '@keeco/credentials';
import { ChannelBindingService } from '@keeco/identity';
import {
  createRepositoryHostingConnector,
  type RepositoryHostingProtocol
} from '@keeco/repository-hosting';
import { ConnectionsService } from '@keeco/connections';

const application: MessagingApplicationDefinition = {
  id: 'example-chat',
  title: 'Example Chat',
  packageName: '@example/chat',
  entryId: 'example-chat',
  catalogKeys: ['example-chat'],
  requiredForAvailability: true,
  identity: 'binding-code',
  configuration: {
    fields: {
      workspace: applicationTextField('Workspace', ''),
      apiKey: applicationTextField('API key', '', true)
    },
    required: ['workspace', 'apiKey']
  },
  webhook: { signatureHeader: 'x-example-proof', rejectDuplicateSignature: true },
  capabilities: {
    inbound: ['text'],
    outbound: ['text'],
    genui: 'text-link',
    nativeActions: false,
    nativeCardFormats: [],
    updateCard: false
  },
  configured: () => true
};

it('supports application-defined fields without changing host schemas or exposing secrets', () => {
  const invalid = (message: string) => new Error(message);
  const original = mergeMessagingConfiguration(
    application,
    { retained: 'legacy-state' },
    { workspace: 'one', apiKey: 'private-api-key' },
    invalid
  );
  const updated = mergeMessagingConfiguration(application, original, { workspace: 'two' }, invalid);
  expect(updated).toMatchObject({
    retained: 'legacy-state',
    workspace: 'two',
    apiKey: 'private-api-key',
    configurationVersion: 3
  });
  const view = messagingConfigurationView(application, updated, true);
  expect(view.values).toEqual({ workspace: 'two' });
  expect(view.secretFieldsSet).toEqual(['apiKey']);
  expect(JSON.stringify(view)).not.toContain('private-api-key');
  expect(() =>
    mergeMessagingConfiguration(application, updated, { apiKey: null }, invalid)
  ).toThrow();
  expect(() =>
    mergeMessagingConfiguration(application, updated, { unexpected: 'value' }, invalid)
  ).toThrow();
});

it('removes messaging and binding authority with the application while retaining credentials', async () => {
  const ctx = new Context();
  await ctx.plugin(channelRegistryPlugin);
  const store = new InMemoryCredentialStore();
  const key = credentialKey(application.id, 'default');
  await store.modifyRecord('tenant', key, () => ({ apiKey: 'retained-secret' }));
  const decoder = { decode: vi.fn(async () => ({ ignored: 'test' })) };
  const scope = ctx.plugin(
    createChannelAdapterPlugin({ provider: application.id, application, decoder })
  );
  await scope;
  const registry = ctx.channelRegistry.registry;
  const retained = registry.decoder(application.id)!;
  const bindings = new ChannelBindingService({
    identityPolicy: (id) => registry.application(id)?.identity ?? null,
    codes: { put: vi.fn(), claim: vi.fn() },
    bindings: { findByOpenId: vi.fn(), bind: vi.fn() },
    users: { credentialById: vi.fn() }
  });
  try {
    expect(await bindings.issue({ tenantId: 'tenant', userId: 'owner' }, application.id)).toMatch(
      /^[a-f0-9]{10}$/
    );
    await expect(
      bindings.issue({ tenantId: 'tenant', userId: 'owner' }, 'unregistered')
    ).rejects.toThrow();
    await scope.dispose();
    expect(registry.application(application.id)).toBeNull();
    expect(registry.decoder(application.id)).toBeNull();
    await expect(
      bindings.issue({ tenantId: 'tenant', userId: 'owner' }, application.id)
    ).rejects.toThrow();
    await expect(
      retained.decode('', { signature: '', timestamp: '', nonce: '', query: {} }, Buffer.alloc(0))
    ).rejects.toThrow();
    expect(decoder.decode).not.toHaveBeenCalled();
    expect(await store.readRecord('tenant', key)).toEqual({ apiKey: 'retained-secret' });
  } finally {
    await ctx.fiber.dispose();
  }
});

it('uses the registered callback header and rejects ambiguous proofs', () => {
  const headers = {
    signature: '',
    timestamp: '',
    nonce: '',
    query: {},
    headers: { 'x-example-proof': 'verified-by-application' },
    rawHeaders: ['X-Example-Proof', 'verified-by-application']
  };
  expect(applicationEventHeaders(headers, application.webhook).signature).toBe(
    'verified-by-application'
  );
  expect(() =>
    applicationEventHeaders(
      { ...headers, rawHeaders: [...headers.rawHeaders, 'x-example-proof', 'second'] },
      application.webhook
    )
  ).toThrow();
});

it('registers a third repository application without a host brand branch', async () => {
  const protocol: RepositoryHostingProtocol = {
    id: 'example-git',
    title: 'Example Git',
    origin: 'https://api.example.test',
    prefix: '',
    web: 'https://example.test',
    headers: {},
    readScopes: ['repo:read'],
    ownerField: 'owner',
    tagCommit: 'object',
    linkPagination: false,
    pullPath: 'pulls',
    pagedPullFiles: true,
    pullFileLimit: 100,
    authorization: {
      authorize: 'https://example.test/authorize',
      token: 'https://example.test/token',
      scope: 'repo:read',
      pkce: true,
      summary: 'Read repositories'
    }
  };
  const service = new ConnectionsService({ store: new InMemoryCredentialStore() });
  service.registerAdapter(createRepositoryHostingConnector(protocol));
  expect(service.catalog().find((entry) => entry.connectorId === protocol.id)).toMatchObject({
    title: protocol.title
  });
});
