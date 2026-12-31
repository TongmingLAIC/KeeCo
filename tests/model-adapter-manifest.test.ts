import { readFileSync } from 'node:fs';
import { importManifestPackage } from '@keeco/imports';
import { sha256Hex } from '@keeco/contracts/sha256';
import { expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  compileModelService,
  modelAdapterSource,
  type ModelServiceResource
} from '@keeco/model-adapters/model-services/compile';
import { executionPreferenceProfile } from './fixtures/model-parameters.js';

const manifest = readFileSync('examples/model-provider/keeco.yaml', 'utf8');
const source = readFileSync('examples/model-provider/adapter.js');
function load(doc = parse(manifest), bytes: Uint8Array | null = source) {
  const { supply } = importManifestPackage([
    { path: 'keeco.yaml', content: Buffer.from(JSON.stringify(doc)) },
    ...(bytes ? [{ path: 'adapter.js', content: bytes }] : [])
  ]);
  const component = supply.components[0]!;
  if (component.kind !== 'model-service') throw new Error('Expected an installed Model');
  const declaration = component.descriptor['declaration'] as ModelServiceResource;
  return { component, declaration };
}

it('seals one shared script into the package and exposes only its digest on both routes', () => {
  const { component, declaration } = load();
  expect(component.assetPaths).toEqual(['keeco.yaml', 'adapter.js']);
  const registration = compileModelService(declaration, 'installed');
  expect(registration.routes).toHaveLength(2);
  for (const route of registration.routes) {
    expect(route.adapter?.digest).toBe('sha256:' + sha256Hex(source.toString()));
    expect(modelAdapterSource(route)).toBe(source.toString());
  }
  expect(JSON.stringify(registration)).not.toContain('globalThis.request');
  const revised = load(undefined, Buffer.from(source.toString() + '\n'));
  expect(compileModelService(revised.declaration, 'installed').service.digest).not.toBe(
    registration.service.digest
  );
  expect(compileModelService(declaration, 'builtin').service.digest).toBe(
    registration.service.digest
  );
});

it('rejects missing or invalid package sources and inline code', () => {
  for (const invalid of [null, Buffer.from([255]), Buffer.from('\0'), Buffer.alloc(65537, 65)])
    expect(() => load(undefined, invalid)).toThrow();
  const doc = parse(manifest);
  doc.spec.services.language.routes['atlas-chat'].adapter.source = 'inline';
  expect(() => load(doc)).toThrow(/source/);
  expect(() => load({ ...parse(manifest), adapterModules: {} })).toThrow(/adapterModules/);
});

it('registers model-specific controls and effort discovery without changing connection pins', () => {
  const doc = parse(manifest);
  const route = doc.spec.services.language.routes['atlas-chat'];
  route.parameterProfiles = [
    { models: ['atlas-chat', 'atlas/v2'], profile: executionPreferenceProfile }
  ];
  route.discoverEffort = true;
  const { declaration } = load(doc);
  const original = compileModelService(load().declaration, 'installed');
  for (const source of ['installed', 'builtin'] as const) {
    const registration = compileModelService(declaration, source);
    expect(registration.routes[0]).toMatchObject({
      parameterProfiles: route.parameterProfiles,
      discoverEffort: true
    });
    expect(registration.service.digest).toBe(original.service.digest);
  }
});

it('restricts Model controls to unambiguous language models and body fields on import and restore', () => {
  const profile = executionPreferenceProfile;
  const group = { models: ['atlas-chat'], profile };
  const control = profile.controls[0]!;
  const header = { ...control, bindings: [{ target: 'header', path: 'X-Model-Tier' }] };
  const partial = {
    ...control,
    bindings: [{ target: 'body', path: 'reasoning_effort', values: { low: 'low' } }]
  };
  const rule = {
    when: 'forced_tool_choice',
    actions: [{ target: 'query', path: 'tier', value: 'x' }]
  };
  for (const [role, id, parameterProfiles] of [
    ['language', 'atlas-chat', []],
    ['language', 'atlas-chat', [group, group]],
    ['language', 'atlas-chat', [{ models: ['atlas-*'], profile }]],
    ['language', 'atlas-chat', [{ models: [], profile }]],
    ['language', 'atlas-chat', [{ ...group, profile: { ...profile, controls: [header] } }]],
    ['language', 'atlas-chat', [{ ...group, profile: { ...profile, controls: [partial] } }]],
    ['language', 'atlas-chat', [{ ...group, profile: { ...profile, compatibilityRules: [rule] } }]],
    ['extension', 'atlas-topic', [group]]
  ] as const) {
    const doc = parse(manifest);
    doc.spec.services[role].routes[id].parameterProfiles = parameterProfiles;
    expect(() => load(doc)).toThrow(/parameterProfiles/);
    const { declaration } = load();
    Object.assign(declaration.spec.services[role]!.routes[id]!, { parameterProfiles });
    expect(() => compileModelService(declaration, 'installed')).toThrow(/parameterProfiles/);
  }

  const doc = parse(manifest);
  const wrongProtocol = { ...control, bindings: [{ target: 'body', path: 'reasoning.effort' }] };
  doc.spec.services.language.routes['atlas-chat'].parameterProfiles = [
    { ...group, profile: { ...profile, controls: [wrongProtocol] } }
  ];
  expect(() => compileModelService(load(doc).declaration, 'installed')).toThrow(/openai.chat/);
});

it('only discovers effort from the chat endpoint’s own OpenAI model directory', () => {
  const doc = parse(manifest);
  const route = doc.spec.services.language.routes['atlas-chat'];
  delete route.adapter.directoryPath;
  doc.spec.endpoints.other = {
    ...doc.spec.endpoints.main,
    baseUrl: 'https://api.atlas.example/v2'
  };
  const { declaration } = load(doc);
  const stored = declaration.spec.services['language']!.routes['atlas-chat']!;
  for (const patch of [
    { protocol: 'openai.responses' },
    { discovery: { mode: 'manual' } },
    { discovery: { mode: 'list', protocol: 'anthropic.models' } },
    { discovery: { mode: 'list', protocol: 'openai.models', endpoint: 'other' } }
  ]) {
    const invalid = { ...route, discoverEffort: true, ...patch };
    doc.spec.services.language.routes['atlas-chat'] = invalid;
    expect(() => load(doc)).toThrow(/discoverEffort/);
    Object.assign(stored, invalid);
    expect(() => compileModelService(declaration, 'installed')).toThrow(/discoverEffort/);
  }
});

it('checks fixed paths and module names again when restoring a declaration', () => {
  for (const bad of [
    { path: '//api.example' },
    { path: '/x/../y' },
    { path: '/x%2fy' },
    { path: '/models/{model}/{model}:predict' },
    { path: '/x/{taskId}' },
    { headers: { Authorization: 'attacker' } },
    { queryCredential: 'apikey' },
    { binary: 'audio' },
    { sockets: { alternative: { path: '//example.invalid' } } },
    {
      poll: {
        path: '/status',
        method: 'GET',
        filePath: '/files/..',
        intervalMs: 1000,
        maxAttempts: 2
      }
    },
    { poll: { path: '/status', query: 'task_id', intervalMs: 1000, maxAttempts: 2 } },
    { path: '/x?next=y' },
    { path: '/x\ny' },
    { module: '../adapter.js' },
    { module: 'node_modules/pkg/index.js' },
    { poll: { path: '/x/..', intervalMs: 1000, maxAttempts: 2 } }
  ]) {
    const doc = parse(manifest);
    Object.assign(doc.spec.services.extension.routes['atlas-topic'].adapter, bad);
    expect(() => load(doc)).toThrow();
    const { declaration } = load();
    Object.assign(declaration.spec.services['extension']!.routes['atlas-topic']!.adapter!, bad);
    expect(() => compileModelService(declaration, 'installed')).toThrow(/adapter/);
  }
});

it('limits operation schemas to extensions and adapter directories to fixed language endpoints', () => {
  const doc = parse(manifest);
  const route = doc.spec.services.language.routes['atlas-chat'];
  const schema = doc.spec.services.extension.routes['atlas-topic'].operationSchemas['model.topic'];
  route.operationSchemas = { 'model.language.generate': schema };
  expect(() => load(doc)).toThrow(/operationSchemas/);
  const { declaration } = load();
  const stored = declaration.spec.services['language']!.routes['atlas-chat']!;
  Object.assign(stored, { operationSchemas: route.operationSchemas });
  expect(() => compileModelService(declaration, 'installed')).toThrow(/schemas/);
  delete route.operationSchemas;

  doc.spec.endpoints.other = {
    ...doc.spec.endpoints.main,
    baseUrl: 'https://api.atlas.example/v2'
  };
  const saved = load(doc).declaration;
  const savedRoute = saved.spec.services['language']!.routes['atlas-chat']!;
  for (const discovery of [
    { mode: 'manual' },
    { mode: 'list', protocol: 'anthropic.models' },
    { mode: 'list', protocol: 'openai.models', endpoint: 'other' }
  ]) {
    route.discovery = discovery;
    Object.assign(savedRoute, { discovery });
    expect(() => load(doc)).toThrow(/directoryPath/);
    expect(() => compileModelService(saved, 'installed')).toThrow(/directory/);
  }
  route.discovery = { mode: 'list', protocol: 'openai.models' };
  route.adapter.directoryPath = '/x/../catalog';
  Object.assign(savedRoute, route);
  expect(() => load(doc)).toThrow(/directoryPath/);
  expect(() => compileModelService(saved, 'installed')).toThrow(/adapter/);
});

it('keeps extension operations versioned and distinct from native contracts', () => {
  const doc = parse(manifest);
  const route = doc.spec.services.extension.routes['atlas-topic'];
  route.adapter.poll = { path: '/status', intervalMs: 500, maxAttempts: 60 };
  route.operations['model.label'] = '2.1.0';
  expect(() => load(doc)).toThrow(/每个模型操作都需要声明结构/);
  route.operationSchemas['model.label'] = {
    ...route.operationSchemas['model.topic'],
    path: '/label'
  };
  const { declaration } = load(doc);
  const extension = compileModelService(declaration, 'installed').routes[1]!;
  expect(extension.operations).toEqual(route.operations);
  expect(extension.adapter?.poll).toEqual(route.adapter.poll);
  expect(extension.operationSchemas?.['model.label']?.path).toBe('/label');
  expect(extension.operationSchemas?.['model.topic']?.path).toBeUndefined();
  route.operations['model.label'] = '^2.0.0';
  expect(() => load(doc)).toThrow(/SemVer/);
  route.operations['model.label'] = '2.1.0';
  route.operations['model.embed'] = '1.0.0';
  route.operationSchemas['model.embed'] = route.operationSchemas['model.topic'];
  expect(() => compileModelService(load(doc).declaration, 'installed')).toThrow(/operation/);
  route.operationSchemas['model.topic'].output.properties.label.pattern = '.*';
  expect(() => load(doc)).toThrow(/output/);
});

it('pins operation paths to the service digest and rejects path escapes on import and restore', () => {
  const doc = parse(manifest);
  const operation =
    doc.spec.services.extension.routes['atlas-topic'].operationSchemas['model.topic'];
  operation.path = '/labels';
  const { declaration } = load(doc);
  expect(compileModelService(declaration, 'installed').service.digest).not.toBe(
    compileModelService(load().declaration, 'installed').service.digest
  );
  const saved =
    declaration.spec.services['extension']!.routes['atlas-topic']!.operationSchemas![
      'model.topic'
    ]!;
  for (const path of ['//vendor.example', '/x/../y', '/%2e%2e', '/x?next=y', '/x#fragment']) {
    operation.path = path;
    Object.assign(saved, { path });
    expect(() => load(doc)).toThrow(/path/);
    expect(() => compileModelService(declaration, 'installed')).toThrow(/path/);
  }
});

it.each([
  ['image', 'openai.images.edits', 'model.image.edit'],
  ['image', 'openai.images.variations', 'model.image.variation'],
  ['audio', 'openai.audio.transcriptions', 'model.audio.transcribe'],
  ['audio', 'openai.audio.translations', 'model.audio.translate'],
  ['audio', 'openai.audio.speech', 'model.audio.synthesize']
])('compiles the %s adapter for %s', (role, protocol, contract) => {
  const doc = parse(manifest);
  doc.spec.services = {
    [role]: {
      routes: {
        media: {
          endpoint: 'main',
          protocol,
          operations: { [contract]: '1.0.0' },
          adapter: { module: 'adapter.js', protocol: 'atlas.media', path: '/convert' },
          discovery: { mode: 'manual' }
        }
      }
    }
  };
  const [route] = compileModelService(load(doc).declaration, 'installed').routes;
  expect(route).toMatchObject({ protocol, adapter: { path: '/convert' } });
});

it.each([
  ['video', 'video.generations', 'model.video.generate'],
  ['realtime', 'model.realtime', 'model.realtime.stream'],
  ['audio', 'dashscope.asr.realtime', 'model.audio.transcribe.realtime']
])(
  'requires a packaged manual route for %s adapters during import and restore',
  (role, protocol, operation) => {
    const doc = parse(manifest);
    const route = doc.spec.services.extension.routes['atlas-topic'];
    delete route.operationSchemas;
    doc.spec.services = { [role]: { routes: { media: route } } };
    route.protocol = protocol;
    route.operations = { [operation]: '1.0.0' };
    if (role === 'video')
      route.adapter.video = {
        statusPath: '/tasks',
        cancelPath: '/cancel',
        contentPath: '/content'
      };
    const { declaration } = load(doc);
    expect(compileModelService(declaration, 'installed').routes[0]?.operations).toEqual(
      route.operations
    );
    const stored = declaration.spec.services[role]!.routes['media']!;
    const bad =
      role === 'video'
        ? { video: { ...route.adapter.video, contentPath: '/files/../other' } }
        : { video: { statusPath: '/tasks' } };
    for (const patch of [
      { adapter: { ...route.adapter, ...bad } },
      { discovery: { mode: 'list', protocol: 'openai.models' } },
      { adapter: undefined }
    ]) {
      const invalid = structuredClone(doc);
      Object.assign(invalid.spec.services[role].routes.media, patch);
      expect(() => load(invalid)).toThrow();
      Object.assign(stored, route, patch);
      expect(() => compileModelService(declaration, 'installed')).toThrow();
    }
    Object.assign(stored, route, { operations: { 'model.language.generate': '1.0.0' } });
    expect(() => compileModelService(declaration, 'installed')).toThrow(/contracts/);
  }
);

it('pins a management credential to its declared codec and a dedicated endpoint', () => {
  const doc = parse(manifest);
  doc.spec.credentials.admin = { label: 'Admin', purpose: 'administration', secret: true };
  doc.spec.endpoints.usage = { baseUrl: 'https://api.openai.com/v1', credentialOptions: ['admin'] };
  doc.spec.usageQueries = {
    organization: {
      endpoint: 'usage',
      credential: 'admin',
      protocol: 'openai.organization.usage',
      version: '1.0.0'
    }
  };
  const { declaration } = load(doc);
  expect(
    compileModelService(declaration, 'installed').service.usageQueries[0]?.credential.purpose
  ).toBe('administration');
  const endpoint = declaration.spec.endpoints['usage']!;
  Object.assign(endpoint, { credentialOptions: ['key'] });
  expect(() => compileModelService(declaration, 'installed')).toThrow(/credential/);
  Object.assign(endpoint, {
    credentialOptions: ['admin'],
    baseUrl: 'https://api.atlas.example/v1'
  });
  expect(() => compileModelService(declaration, 'installed')).toThrow(/credential/);
});
