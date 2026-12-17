import { expect, it } from 'vitest';
import { matchSetupProvider } from '../packages/contracts/src/omniroute/match-setup-provider.js';
import {
  connectionModelService,
  connectionModelServiceRoute,
  matchModelServiceEndpoint,
  disabledModelServiceEndpoint,
  modelServiceBinding,
  matchModelServiceRoute,
  matchModelServiceSetup,
  ModelServiceConflictError,
  modelServiceDirectory,
  pinModelService,
  readsModelDirectoryOnSelection,
  registeredModelServices,
  requiresManualModelRegistration,
  type ModelEndpointConnection
} from '../packages/contracts/src/omniroute/model-service-setup.js';
import { setupProviders } from '../packages/contracts/src/omniroute/setup-providers.js';
import {
  compileModelService,
  ModelServiceDeclarationError,
  type ModelServiceResource
} from '../packages/model-adapters/src/model-services/compile.js';

it('matches a catalog provider when the entered base omits its version', () => {
  expect(matchSetupProvider('https://api.openai.com')?.id).toBe('openai');
  expect(matchSetupProvider('https://open.bigmodel.cn/api/paas/')?.id).toBe('bigmodel');
  expect(matchSetupProvider('https://ark.cn-beijing.volces.com/api/coding')?.id).toBe(
    'volcengine-coding-plan'
  );
  expect(matchSetupProvider('https://generativelanguage.googleapis.com')?.id).toBe('gemini');
});

it('matches an unversioned catalog provider when the entry adds /v1', () => {
  expect(matchSetupProvider('https://api.deepseek.com/v1')?.id).toBe('deepseek');
});

it('does not treat a different version as the same provider', () => {
  expect(matchSetupProvider('https://generativelanguage.googleapis.com/v1')).toBeUndefined();
  expect(matchSetupProvider('https://open.bigmodel.cn/api/paas/v1')).toBeUndefined();
  expect(matchSetupProvider('https://unknown.example/v1')).toBeUndefined();
});

it('publishes the existing connection presets from registered Model routes in their original order', () => {
  expect(setupProviders().map(({ id }) => id)).toEqual([
    'glm-cn',
    'bigmodel',
    'deepseek',
    'alibaba-cn',
    'volcengine-coding-plan',
    'openai',
    'anthropic',
    'gemini',
    'moonshot',
    'minimax-cn',
    'minimax',
    'stepfun',
    'qianfan',
    'tencent',
    'baichuan',
    'siliconflow',
    'mistral',
    'groq',
    'codestral',
    'xai',
    'nvidia',
    'cerebras',
    'together',
    'novita',
    'volcengine-ark',
    'openrouter',
    'moonshot-cn',
    'siliconflow-cn',
    'cohere',
    'jina-ocr',
    'jina-deepsearch'
  ]);
  for (const preset of setupProviders()) {
    expect(matchModelServiceRoute(preset.baseUrl, preset.protocol)).toMatchObject({
      id: preset.id,
      modelService: preset.modelService,
      operations: { 'model.language.generate': '1.0.0' }
    });
  }
  expect(new Set(setupProviders().map(({ modelService }) => modelService.id)).size).toBe(24);
});

it('identifies explicitly registered normalized addresses and keeps product credentials distinct', () => {
  expect(matchModelServiceEndpoint('https://API.DEEPSEEK.COM:443/v1/')).toMatchObject({
    match: 'alias',
    service: { id: 'Model/keeco/deepseek' },
    endpoint: { id: 'deepseek' }
  });
  for (const url of [
    'https://api.deepseek.com/v2',
    'https://api.deepseek.com.evil.invalid/v1',
    'https://key@api.deepseek.com/v1'
  ])
    expect(matchModelServiceEndpoint(url)).toBeUndefined();
  expect(matchModelServiceEndpoint('https://api.moonshot.cn/v1')).toMatchObject({
    match: 'exact',
    service: { id: 'Model/keeco/moonshot' },
    endpoint: { id: 'mainland', credentials: [{ id: 'cn-api-key' }] }
  });
  expect(matchModelServiceEndpoint('https://api.moonshot.ai/v1')?.endpoint.id).toBe('moonshot');
  const ark = 'https://ark.cn-beijing.volces.com';
  expect(matchModelServiceEndpoint(ark + '/api/coding/v3')?.endpoint.id).toBe('coding');
  expect(matchModelServiceRoute(ark + '/api/coding/v3', 'ark.video')).toBeUndefined();
  expect(matchModelServiceEndpoint(ark + '/api/v3')?.endpoint.id).toBe('standard');
});

it('reads a configuration-only model directory only while configuring the connection', () => {
  const ark = 'https://ark.cn-beijing.volces.com/api/v3';
  expect(readsModelDirectoryOnSelection(ark, 'openai.chat')).toBe(false);
  expect(readsModelDirectoryOnSelection(ark, 'openai.responses')).toBe(false);
  expect(
    readsModelDirectoryOnSelection('https://ark.cn-beijing.volces.com/api/coding/v3', 'openai.chat')
  ).toBe(true);
  expect(readsModelDirectoryOnSelection('https://api.openai.com/v1', 'openai.chat')).toBe(true);
  expect(readsModelDirectoryOnSelection('https://custom.example/v1', 'openai.chat')).toBe(true);
});

it('matches a connection by the address the runtime calls for the protocol', () => {
  expect(matchModelServiceEndpoint('https://api.openai.com')).toMatchObject({
    match: 'alias',
    endpoint: { id: 'openai' }
  });
  expect(
    matchModelServiceRoute('https://generativelanguage.googleapis.com', 'gemini.generate_content')
      ?.modelService.id
  ).toBe('Model/keeco/gemini');
  expect(
    matchModelServiceRoute('https://generativelanguage.googleapis.com', 'openai.chat')
  ).toBeUndefined();
  // The runtime calls /api/v1 here, so the Ark-only route must not apply.
  const ark = 'https://ark.cn-beijing.volces.com/api';
  expect(matchSetupProvider(ark)?.id).toBe('volcengine-ark');
  expect(matchModelServiceEndpoint(ark)).toBeUndefined();
  expect(matchModelServiceRoute(ark, 'ark.video')).toBeUndefined();
});

it('registers media-only routes without changing the language setup defaults', () => {
  expect(
    matchModelServiceRoute('https://ark.cn-beijing.volces.com/api/v3', 'ark.video')
  ).toMatchObject({
    modelService: { id: 'Model/keeco/volcengine-ark', endpoint: 'standard' },
    operations: { 'model.video.generate': '1.0.0' }
  });
  expect(matchModelServiceSetup('https://ark.cn-beijing.volces.com/api/v3')?.protocol).toBe(
    'openai.chat'
  );
  expect(
    matchModelServiceRoute('https://api.dev.runwayml.com/v1', 'runway.video')?.modelService.id
  ).toBe('Model/keeco/runway');
  expect(
    matchModelServiceRoute('https://api.cohere.com/v2', 'cohere.rerank')?.modelService.id
  ).toBe('Model/keeco/cohere');
  expect(matchModelServiceRoute('https://api.jina.ai/v1', 'jina.embeddings')?.modelService.id).toBe(
    'Model/keeco/jina'
  );
});

it('preserves Zhipu preset identities and scopes Model discovery to a particular route', () => {
  const standard = 'https://open.bigmodel.cn/api/paas/v4';
  const coding = 'https://open.bigmodel.cn/api/anthropic/v1';
  expect(matchSetupProvider(standard)).toMatchObject({
    id: 'bigmodel',
    modelService: { id: 'Model/keeco/zhipu' },
    suggestedModel: expect.any(String)
  });
  expect(matchSetupProvider(coding)).toMatchObject({
    id: 'glm-cn',
    modelService: { id: 'Model/keeco/zhipu' },
    suggestedModel: expect.any(String)
  });
  expect(matchModelServiceSetup(coding, 'anthropic.messages')?.modelService.discovery).toEqual({
    mode: 'list',
    protocol: 'openai.models',
    endpoint: 'coding-catalog',
    baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4'
  });
  expect(matchModelServiceSetup(coding, 'openai.chat')).toBeUndefined();
  expect(matchModelServiceSetup('https://sandbox.example/api/anthropic/v1')).toBeUndefined();

  const ark = 'https://ark.cn-beijing.volces.com/api/v3';
  expect(matchSetupProvider(ark)).toMatchObject({
    id: 'volcengine-ark',
    modelService: { id: 'Model/keeco/volcengine-ark' }
  });
  expect(matchModelServiceSetup(ark + '/', 'openai.chat')?.modelService.discovery).toMatchObject({
    mode: 'list',
    protocol: 'ark.language-models'
  });
  const sameArkEndpoint = 'https://ARK.CN-BEIJING.VOLCES.COM:443/api/v3/';
  expect(matchSetupProvider(sameArkEndpoint)?.id).toBe('volcengine-ark');
  expect(requiresManualModelRegistration(sameArkEndpoint, 'openai.chat')).toBe(false);
  expect(requiresManualModelRegistration(ark + '?mode=list', 'openai.chat')).toBe(false);
  expect(requiresManualModelRegistration(ark, 'anthropic.messages')).toBe(false);
  expect(
    requiresManualModelRegistration(
      'https://ark.cn-beijing.volces.com/api/coding/v3',
      'openai.chat'
    )
  ).toBe(false);
});

it('keeps a saved connection on the registration recorded when it was saved', () => {
  const baseUrl = 'https://ark.cn-beijing.volces.com/api/v3';
  const pinned = { baseUrl, modelService: pinModelService(baseUrl) };
  expect(pinned.modelService).toMatchObject({
    id: 'Model/keeco/volcengine-ark',
    endpoint: 'standard'
  });
  expect(connectionModelServiceRoute(pinned, 'ark.video')?.id).toBeDefined();
  expect(modelServiceBinding(pinned)?.state).toBe('registered');

  const moved = { baseUrl, modelService: { ...pinned.modelService!, endpoint: 'coding' } };
  expect(connectionModelService(moved)).toBeUndefined();
  expect(connectionModelServiceRoute(moved, 'ark.video')).toBeUndefined();
  expect(modelServiceBinding(moved)).toMatchObject({ endpoint: 'coding', state: 'changed' });

  const custom = { baseUrl, modelService: null };
  expect(connectionModelService(custom)).toBeUndefined();
  expect(connectionModelServiceRoute(custom, 'ark.video')).toBeUndefined();
  expect(modelServiceBinding(custom)).toBeNull();

  expect(connectionModelService({ baseUrl })?.endpoint.id).toBe('standard');
});

const resource = (
  baseUrl: string,
  version = '1.0.0',
  connection?: ModelEndpointConnection
): ModelServiceResource => ({
  id: 'Model/acme/inference',
  metadata: { name: 'inference', version, title: 'Acme' },
  spec: {
    credentials: { key: { label: 'Acme Key', kind: 'api-key', purpose: 'inference' } },
    endpoints: {
      main: {
        title: 'Acme',
        baseUrl,
        credentialOptions: ['key'],
        ...(connection && { connection })
      }
    },
    services: {
      language: {
        routes: {
          'acme-chat': {
            endpoint: 'main',
            protocol: 'openai.chat',
            operations: { 'model.language.generate': '1.0.0' },
            discovery: { mode: 'manual' },
            setup: { order: 900 }
          }
        }
      }
    }
  }
});

it('registers an installed service only in its scope and moves saved connections only when requests change', () => {
  const tenant = 'tenant-installed-model';
  const baseUrl = 'https://inference.acme.example/v1';
  const installed = compileModelService(resource(baseUrl), 'installed');
  expect(() =>
    modelServiceDirectory.configure(tenant, {
      installed: [compileModelService(resource('https://api.deepseek.com/v1'), 'installed')]
    })
  ).toThrow(ModelServiceConflictError);
  modelServiceDirectory.configure(tenant, { installed: [installed] });
  expect(matchModelServiceEndpoint(baseUrl)).toBeUndefined();
  expect(matchModelServiceEndpoint(baseUrl, tenant)?.service.id).toBe('Model/acme/inference');
  expect(setupProviders(tenant).at(-1)?.id).toBe('acme-chat');

  const connection = { baseUrl, tenantId: tenant, modelService: pinModelService(baseUrl, tenant) };
  expect(modelServiceBinding(connection)?.state).toBe('registered');
  const relabelled = { ...resource(baseUrl, '1.1.0', { modelIdHelp: '填写部署名称。' }) };
  modelServiceDirectory.configure(tenant, {
    installed: [
      compileModelService(
        { ...relabelled, metadata: { ...relabelled.metadata, title: 'Acme Cloud' } },
        'installed'
      )
    ]
  });
  expect(modelServiceBinding(connection)?.state).toBe('registered');
  const rewired = resource(baseUrl, '1.2.0');
  const route = rewired.spec.services['language']!.routes['acme-chat']!;
  modelServiceDirectory.configure(tenant, {
    installed: [
      compileModelService(
        {
          ...rewired,
          spec: {
            ...rewired.spec,
            services: {
              language: {
                routes: { 'acme-chat': { ...route, wire: { outputTokens: 'max_tokens' } } }
              }
            }
          }
        },
        'installed'
      )
    ]
  });
  expect(modelServiceBinding(connection)?.state).toBe('upgraded');
  modelServiceDirectory.configure(tenant, { disabled: ['Model/acme/inference'] });
  expect(modelServiceBinding(connection)?.state).toBe('unavailable');
  expect(connectionModelServiceRoute(connection, 'openai.chat')).toBeUndefined();
  modelServiceDirectory.configure(tenant, { installed: [], disabled: [] });
});

it('publishes the connection content an endpoint declares and refuses pages outside HTTPS', () => {
  const tenant = 'tenant-declared-connection';
  const baseUrl = 'https://inference.acme.example/v1';
  const installed = compileModelService(
    resource(baseUrl, '1.0.0', {
      credentialUrl: 'https://console.acme.example/keys',
      credentialHelp: ' 在控制台创建密钥。 ',
      modelIdHelp: '填写部署名称。',
      i18n: { 'en-US': { modelIdHelp: 'Enter the deployment name.', credentialHelp: ' ' } }
    }),
    'installed'
  );
  modelServiceDirectory.configure(tenant, { installed: [installed] });
  try {
    expect(setupProviders(tenant).find(({ id }) => id === 'acme-chat')?.connection).toEqual({
      credentialUrl: 'https://console.acme.example/keys',
      credentialHelp: '在控制台创建密钥。',
      modelIdHelp: '填写部署名称。',
      i18n: { 'en-US': { modelIdHelp: 'Enter the deployment name.' } }
    });
    expect(setupProviders().find(({ id }) => id === 'volcengine-coding-plan')?.credentials).toEqual(
      [
        {
          id: 'coding-key',
          label: '方舟 Coding Plan API Key',
          labels: { 'en-US': 'Ark Coding Plan API Key' },
          kind: 'api-key',
          purpose: 'inference'
        }
      ]
    );
  } finally {
    modelServiceDirectory.configure(tenant, { installed: [] });
  }
  for (const page of ['http://console.acme.example/keys', 'javascript:alert(1)'])
    expect(() =>
      compileModelService(resource(baseUrl, '1.0.0', { documentationUrl: page }), 'installed')
    ).toThrow(ModelServiceDeclarationError);
});

it('keeps a disabled service address closed to custom connections', () => {
  const tenant = 'tenant-disabled-model';
  const baseUrl = 'https://api.deepseek.com/v1';
  const custom = { baseUrl, tenantId: tenant, modelService: null };
  expect(modelServiceBinding(custom)).toBeNull();
  modelServiceDirectory.configure(tenant, { disabled: ['Model/keeco/deepseek'] });
  expect(pinModelService(baseUrl, tenant)).toBeNull();
  expect(disabledModelServiceEndpoint(baseUrl, tenant)?.service.id).toBe('Model/keeco/deepseek');
  expect(modelServiceBinding(custom)?.state).toBe('unavailable');
  expect(modelServiceBinding({ baseUrl, tenantId: tenant })?.state).toBe('unavailable');
  expect(disabledModelServiceEndpoint(baseUrl)).toBeUndefined();
  expect(
    modelServiceBinding({ baseUrl: 'https://llm.internal.example/v1', tenantId: tenant })
  ).toBeNull();
  modelServiceDirectory.configure(tenant, { disabled: [] });
});

it('lets only the client scope take its host services from the host', () => {
  const host = modelServiceDirectory.builtin();
  expect(() => modelServiceDirectory.configure('tenant-builtin-override', { builtin: [] })).toThrow(
    ModelServiceConflictError
  );
  const [deepseek] = host.filter(({ service }) => service.id === 'Model/keeco/deepseek');
  modelServiceDirectory.configure(undefined, { builtin: [deepseek!] });
  try {
    expect(registeredModelServices().map(({ id }) => id)).toEqual(['Model/keeco/deepseek']);
    expect(matchModelServiceEndpoint('https://api.openai.com/v1')).toBeUndefined();
    expect(
      matchModelServiceEndpoint('https://api.openai.com/v1', 'tenant-unconfigured')
    ).toBeDefined();
  } finally {
    modelServiceDirectory.configure(undefined, { builtin: host });
  }
});
