import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse, parseAllDocuments, stringify } from 'yaml';
import semver from 'semver';
import { parseManifest } from '@keeco/imports/manifest';
import { checkManifest } from './check-keeco-manifest.mjs';

const feishuDir = new URL('../../docs/integration/examples/feishu/', import.meta.url);
const sample = readFileSync(new URL('keeco.yaml', feishuDir), 'utf8');
const readSample = () => parseAllDocuments(sample).map((doc) => doc.toJS());
const encode = (resources) => resources.map((resource) => stringify(resource)).join('---\n');
const skill = {
  apiVersion: 'keeco.dev/v1alpha1',
  kind: 'Skill',
  metadata: { name: 'brief' },
  spec: { path: 'SKILL.md' }
};

test('independent skill and complete Feishu resource tree', () => {
  assert.deepEqual(checkManifest(encode([skill])), { root: 'Skill/brief', resources: 1 });
  assert.deepEqual(checkManifest(sample), { root: 'Plugin/feishu', resources: 7 });
  assert.deepEqual(checkManifest(encode(readSample().reverse())), checkManifest(sample));
});

test('validates the built-in Model services and their local references', () => {
  const directory = new URL('../../packages/plugins/src/modules/model-services/', import.meta.url);
  const readService = (name) => readFileSync(new URL(`${name}/keeco.yaml`, directory), 'utf8');
  const zhipu = readService('zhipu');
  assert.deepEqual(checkManifest(zhipu), { root: 'Model/keeco/zhipu', resources: 1 });
  assert.deepEqual(checkManifest(readService('volcengine-ark')), {
    root: 'Model/keeco/volcengine-ark',
    resources: 1
  });

  function rejects(change, error) {
    const model = parse(zhipu);
    change(model.spec, model.spec.services.language.routes['glm-cn']);
    assert.throws(() => checkManifest(encode([model])), error);
  }
  rejects((_, route) => (route.endpoint = 'missing'), /unknown endpoint missing/);
  rejects((_, route) => (route.discovery.endpoint = 'missing'), /unknown endpoint missing/);
  rejects((_, route) => (route.adapter = 'missing'), /adapter/);
  rejects((spec) => delete spec.endpoints.standard.baseUrl, /baseUrl/);
  rejects(
    (spec) => (spec.endpoints.standard.credentialOptions = ['missing']),
    /unknown credential missing/
  );
  rejects(
    (spec) => (spec.endpoints.standard.baseUrl = 'https://provider.example/v1?key=secret'),
    /endpoint URL without credentials, query or fragment/
  );
  rejects(
    (spec) => (spec.endpoints.standard.aliases = ['https://other.example/v1']),
    /aliases on the declared endpoint origin/
  );
  rejects((_, route) => (route.operations['model.language.generate'] = '^1.0.0'), /SemVer/);

  const openai = parse(readService('openai'));
  openai.spec.usageQueries['organization-language'].credential = 'api-key';
  assert.throws(
    () => checkManifest(encode([openai])),
    /credential is not declared for the query endpoint/
  );
  const ark = parse(readService('volcengine-ark'));
  ark.spec.modelQueries['base-models'].version = '^1.0.0';
  assert.throws(() => checkManifest(encode([ark])), /SemVer operation version/);
});

test('namespaces scope resource identities, ownership and short references', () => {
  const root = {
    apiVersion: skill.apiVersion,
    kind: 'Agent',
    metadata: { namespace: 'red', name: 'editor' },
    spec: {
      contains: { skills: { brief: {}, other: { namespace: 'blue', name: 'brief' } } },
      uses: { skills: ['brief'] }
    }
  };
  const red = { ...skill, metadata: { name: 'brief', namespace: 'red' } };
  const blue = { ...skill, metadata: { name: 'brief', namespace: 'blue' } };
  const { root: key, owners } = parseManifest(encode([blue, root, red]));
  assert.equal(key, 'Agent/red/editor');
  assert.equal(owners.get('Skill/blue/brief'), key);
  assert.equal(owners.get('Skill/red/brief'), key);
  assert.throws(() => parseManifest(encode([root, blue, skill])), /missing Skill\/red\/brief/);
  assert.throws(() => parseManifest(encode([root, red, red])), /duplicate resource/);
  const explicit = { ...skill, metadata: { ...skill.metadata, namespace: 'default' } };
  assert.equal(checkManifest(encode([explicit])).root, 'Skill/brief');
  assert.throws(() => parseManifest(encode([skill, explicit])), /duplicate resource/);
  for (const namespace of ['', '-red', 'red-', 'red.blue', 'Red', 'a'.repeat(64), null])
    assert.throws(
      () => checkManifest(encode([{ ...skill, metadata: { name: 'brief', namespace } }])),
      /namespace/
    );
  const invalidRef = { ...root, spec: { uses: { skills: { brief: { namespace: 'Red' } } } } };
  assert.throws(() => checkManifest(encode([invalidRef])), /uses/);
});

test('validates resource icon references without resolving package files or making requests', () => {
  const manifest = (icon) => encode([{ ...skill, metadata: { ...skill.metadata, icon } }]);
  for (const icon of [
    'assets/mark.svg',
    './image.PNG',
    'https://cdn.example/icon?v=1',
    'http://localhost:8080/icon',
    '<svg xmlns="http://www.w3.org/2000/svg"/>',
    'data:image/png;base64,AAAA'
  ])
    assert.equal(checkManifest(manifest(icon)).root, 'Skill/brief');
  for (const icon of [
    '',
    123,
    {},
    '../outside.svg',
    '/outside.png',
    '//cdn.example/icon.png',
    'file:///private/mark.svg',
    'javascript:example',
    'data:text/html;base64,AAAA',
    'https://user:password@host/icon',
    'readme.md'
  ])
    assert.throws(() => checkManifest(manifest(icon)), /icon/);
});

test('preserves ordered reference labels and accepts only navigable web URLs', () => {
  const read = (references) =>
    parseManifest(
      encode([{ ...skill, metadata: { ...skill.metadata, source: 'Community', references } }])
    ).resources.get('Skill/brief').metadata;
  const repo = { label: 'GitHub', url: 'https://github.com/example/project' };
  const docs = 'http://docs.example/guide?lang=en#install';
  assert.deepEqual(read([repo, docs]), {
    ...skill.metadata,
    source: 'Community',
    references: [repo, { url: docs }]
  });
  for (const entry of [
    '../guide',
    '//example.org',
    'file:///guide',
    'javascript:void(0)',
    'https://user:pass@host/docs',
    'https://example.org:bad',
    { url: docs, label: ' ' },
    { label: 'Guide' }
  ])
    assert.throws(() => read([entry]), /references/);
});

test('LinkeeMem dependencies select the actual version and its two named members', () => {
  const dir = new URL('../../packages/plugins/src/modules/memory/', import.meta.url);
  const published = parseManifest(readFileSync(new URL('keeco.yaml', dir), 'utf8'));
  const root = published.resources.get(published.root);
  const mcp = published.resources.get('Mcp/linkeemem');
  const skill = published.resources.get('Skill/linkeemem');
  const resources = readSample();
  const dep = resources.find((r) => r.metadata.name === 'feishu').spec.dependencies.linkeemem;
  const uses = resources.find((r) => r.kind === 'Agent').spec.uses;
  assert.equal(root.kind, 'Plugin');
  assert.equal(dep.package, root.metadata.name);
  assert.ok(semver.satisfies(root.metadata.version, dep.version));
  assert.ok(uses.mcps.includes('linkeemem'));
  assert.ok(uses.skills.includes('linkeemem'));
  assert.equal(published.owners.get('Mcp/linkeemem'), published.root);
  assert.equal(published.owners.get('Skill/linkeemem'), published.root);
  const servers = JSON.parse(readFileSync(new URL(mcp.spec.path, dir), 'utf8')).mcpServers;
  assert.ok(Object.hasOwn(servers, 'linkeemem'));
  const [, frontmatter] = readFileSync(new URL(skill.spec.path, dir), 'utf8').split('---');
  assert.equal(parse(frontmatter).name, 'linkeemem');
});

test('the published example preserves the Cordis insert and all operation entry bindings', () => {
  const spec = readSample().find((r) => r.metadata.name === 'feishu').spec;
  const [declaration, patch] = parse(readFileSync(new URL('cordis.patch.yaml', feishuDir), 'utf8'));
  const inserted = spec.patches.insert;
  assert.deepEqual(inserted, patch.insert);
  assert.deepEqual(
    Object.keys(spec.operations).sort(),
    declaration.keeco.operations.map((o) => o.id).sort()
  );
  for (const op of Object.values(spec.operations))
    assert.ok(inserted.some((entry) => entry.id === op.entry));
});

test('validates connection scopes, authentication methods and endpoint origins in the shipping Feishu manifest', () => {
  const url = new URL('../../packages/plugins/src/modules/feishu/keeco.yaml', import.meta.url);
  const resources = parseAllDocuments(readFileSync(url, 'utf8')).map((doc) => doc.toJS());
  const plugin = resources.find(({ kind }) => kind === 'Plugin');
  assert.deepEqual(checkManifest(encode(resources)), {
    root: 'Plugin/feishu',
    resources: resources.length
  });
  function rejects(change, error) {
    const { spec } = globalThis.structuredClone(plugin);
    change(spec, spec.connections.feishu);
    assert.throws(
      () =>
        checkManifest(encode(resources.map((row) => (row === plugin ? { ...plugin, spec } : row)))),
      error
    );
  }
  rejects((_, c) => {
    c.endpoints.token = 'https://example.invalid/token';
  }, /authentication origin/i);
  rejects((_, c) => {
    c.authorizationScopesByMethod.cli = ['offline_access'];
  }, /authentication method/i);
  rejects((_, c) => {
    c.authorizationScopes = ['missing'];
  }, /authorization scope/i);
  const calendar = (spec) =>
    spec.operations['feishu-calendar.list-calendars'].permissions['feishu.calendar'];
  rejects((spec) => {
    calendar(spec).connection = 'missing';
  }, /unknown connection missing/i);
  rejects((spec) => {
    calendar(spec).scopeAlternatives = { read: ['missing'] };
  }, /unknown scope missing/i);
  rejects((spec) => {
    delete spec.operations['feishu-mcp.task-v2-task-patch'].dataClasses;
  }, /invalid account operation/i);
  rejects((spec) => {
    spec.operations['connector.feishu-calendar.list-calendars'] = {
      ...spec.operations['messages.sendFeishuMessage']
    };
  }, /conflicting alias/i);
});

test('file-only resources reject contains and members is an unknown field', () => {
  const contains = { skills: ['brief'] };
  const plugin = { apiVersion: skill.apiVersion, kind: 'Plugin', metadata: { name: 'kit' } };
  for (const spec of [{ members: contains }, { contains, members: contains }]) {
    assert.throws(() => parseManifest(encode([{ ...plugin, spec }, skill])), /members/);
  }
  const invalid = { ...skill, spec: { ...skill.spec, contains } };
  assert.throws(() => parseManifest(encode([invalid])), /contains/);
});

test('same name in different kinds is a distinct local reference', () => {
  const root = {
    apiVersion: skill.apiVersion,
    kind: 'Plugin',
    metadata: { name: 'kit' },
    spec: {
      contains: { skills: { brief: {} }, mcps: { brief: {} } },
      uses: { skills: { brief: {} }, mcps: { brief: {} } }
    }
  };
  assert.equal(
    checkManifest(encode([root, skill, { ...skill, kind: 'Mcp', spec: { path: 'mcp.json' } }]))
      .resources,
    3
  );
});

for (const [name, change, expected] of [
  [
    'unknown version',
    (r) => {
      r.apiVersion = 'keeco.dev/v9';
    },
    /apiVersion/
  ],
  [
    'author-supplied status',
    (r) => {
      r.status = {};
    },
    /status/
  ],
  [
    'reserved graph semantics',
    (r) => {
      r.spec.graph = {};
    },
    /graph/
  ],
  [
    'escaping asset path',
    (r) => {
      r.spec.path = '../SKILL.md';
    },
    /path/
  ],
  [
    'sequence',
    (r) => {
      r.spec.uses = [];
    },
    /object|uses/
  ],
  [
    'undeclared provider',
    (r) => {
      r.spec.uses = { mcps: { brief: { dependency: 'missing' } } };
    },
    /unknown dependency/
  ],
  [
    'missing local skill',
    (r) => {
      r.spec.uses = { skills: { absent: {} } };
    },
    /missing Skill\/absent/
  ],
  [
    'invalid range',
    (r) => {
      r.spec.dependencies = { memory: { package: 'linkeemem', version: 'banana' } };
    },
    /SemVer/
  ]
])
  test('rejects ' + name, () => {
    const resource = globalThis.structuredClone(skill);
    change(resource);
    assert.throws(() => checkManifest(encode([resource])), expected);
  });

test('rejects duplicate keys and duplicate resource identities', () => {
  assert.throws(
    () => checkManifest(encode([skill]).replace('name: brief', 'name: brief\n  name: other')),
    /unique/i
  );
  assert.throws(() => checkManifest(encode([skill, skill])), /duplicate resource/);
});

test('rejects ambiguous ownership, cycles and order', () => {
  const resources = readSample();
  const root = resources.find((r) => r.metadata.name === 'feishu');
  const child = resources.find((r) => r.metadata.name === 'meeting-notes');
  child.spec.contains.agents = { 'calendar-assistant': {} };
  assert.throws(() => checkManifest(encode(resources)), /already owned/);
  delete child.spec.contains.agents;
  child.spec.contains.plugins = { 'meeting-notes': {} };
  delete root.spec.contains.plugins;
  assert.throws(() => checkManifest(encode(resources)), /ownership cycle/);
  delete child.spec.contains.plugins;
  root.spec.contains.plugins = { 'meeting-notes': {} };
  const actions = Object.values(root.spec.publicActions);
  actions[1].order = actions[0].order;
  assert.throws(() => checkManifest(encode(resources)), /unique integer order/);
});

test('rejects unknown operation and authorization references in the publishing plugin', () => {
  const resources = readSample();
  const spec = resources.find((r) => r.metadata.name === 'feishu').spec;
  const [id, action] = Object.entries(spec.publicActions).find(([, row]) => row.implementations);
  const operation = spec.operations[id];
  action.implementations.absent = { order: 100 };
  assert.throws(() => checkManifest(encode(resources)), /unknown operation absent/);
  delete action.implementations.absent;
  const permission = Object.values(operation.permissions).find((p) => p.identity);
  permission.identity = 'absent';
  assert.throws(() => checkManifest(encode(resources)), /unknown identity absent/);
});

test('short uses select the same typed member as an explicit reference and reject collisions', () => {
  const manifest = globalThis.structuredClone(skill);
  manifest.spec.dependencies = { linkeemem: { package: 'linkeemem', version: '~0.1.0' } };
  manifest.spec.uses = { skills: ['linkeemem'], mcps: ['linkeemem'] };
  const normalized = (source) =>
    parseManifest(encode([source])).resources.get('Skill/brief').spec.uses;
  assert.deepEqual(normalized(manifest), {
    skills: { linkeemem: { dependency: 'linkeemem' } },
    mcps: { linkeemem: { dependency: 'linkeemem' } }
  });
  manifest.spec.uses.skills = ['linkeemem', 'linkeemem'];
  assert.throws(() => normalized(manifest), /unique|array|items/i);
  manifest.spec.uses.skills = ['brief'];
  manifest.spec.dependencies.brief = { package: 'other-provider', version: '1.0.0' };
  assert.throws(() => normalized(manifest), /ambiguous short reference/);
  manifest.spec.uses.skills = { brief: {}, shared: { name: 'brief', dependency: 'brief' } };
  assert.deepEqual(normalized(manifest).skills, manifest.spec.uses.skills);
});

test('all five kinds keep display metadata in metadata and reject former spec placement', () => {
  const docs = readSample();
  for (const resource of docs)
    Object.assign(resource.metadata, {
      title: '示例',
      description: '展示此资源。',
      icon: 'assets/' + resource.metadata.name + '.svg',
      purpose: 'content',
      section: 'apps',
      i18n: { en: { title: 'Example' } },
      tags: { en: ['Example'] }
    });
  assert.equal(checkManifest(encode(docs)).resources, 7);
  docs[0].spec.translations = { en: { title: 'Example' } };
  assert.throws(() => checkManifest(encode(docs)), /translations/);
  delete docs[0].spec.translations;
  docs[0].spec.tags = { example: { en: 'Example' } };
  assert.throws(() => checkManifest(encode(docs)), /tags/);
});

test('reads title and description with their translations and rejects former presentation keys', () => {
  const metadata = {
    name: 'brief',
    title: '会前简报',
    description: '准备参会材料。',
    i18n: { en: { title: 'Meeting brief', description: 'Prepare meeting materials.' } },
    annotations: { source: 'calendar' },
    labels: { 'keeco.dev/purpose': 'content', 'keeco.dev/section': 'apps', owner: 'events' }
  };
  const read = (overrides = {}) =>
    parseManifest(encode([{ ...skill, metadata: { ...metadata, ...overrides } }])).resources.get(
      'Skill/brief'
    ).metadata;
  assert.deepEqual(read(), { ...metadata, purpose: 'content', section: 'apps' });
  assert.deepEqual(read({ purpose: 'tasks', section: 'other' }), {
    ...metadata,
    purpose: 'tasks',
    section: 'other'
  });
  for (const [field, value] of Object.entries({
    title: ' ',
    description: 42,
    purpose: 'app',
    section: 'content',
    displayName: 'Meeting brief',
    summary: 'Prepare meeting materials.'
  }))
    assert.throws(() => read({ [field]: value }), new RegExp(field));
  for (const key of ['displayName', 'summary'])
    assert.throws(() => read({ i18n: { en: { [key]: 'Old text' } } }), /i18n/);
  for (const key of ['keeco.dev/display-name', 'keeco.dev/summary'])
    assert.throws(() => read({ annotations: { [key]: 'Old text' } }), /annotations/);
});

test('operation groups use description for both default and localized text', () => {
  const docs = readSample();
  const group = docs.find((doc) => doc.kind === 'Plugin' && doc.spec.operationGroups).spec
    .operationGroups.calendar;
  assert.equal(checkManifest(encode(docs)).resources, 7);
  group.summary = group.description;
  assert.throws(() => checkManifest(encode(docs)), /summary/);
  delete group.summary;
  const translation = group.metadata.i18n.en;
  translation.summary = translation.description;
  assert.throws(() => checkManifest(encode(docs)), /operationGroups/);
});

test('checks whole tag lists per language and keeps named legacy tags readable', () => {
  const read = (tags) =>
    parseManifest(encode([{ ...skill, metadata: { ...skill.metadata, tags } }])).resources.get(
      'Skill/brief'
    ).metadata.tags;
  const lists = { en: ['Preparation'], 'zh-CN': ['会前准备', '简报'], ja: [] };
  assert.deepEqual(read(lists), lists);
  assert.deepEqual(read({ 'zh-cn': ['会前准备'] }), { 'zh-CN': ['会前准备'] });
  assert.throws(() => read({ en: ['Brief'], EN: ['Other'] }), /duplicate language/);
  for (const tags of [
    { en: 'Notes' },
    { en: [123] },
    { en: ['  '] },
    { en: ['Notes'], legacy: { en: 'Old' } }
  ])
    assert.throws(() => read(tags));
  const legacy = { notes: { order: 2, en: 'Notes' }, agenda: { order: 1, 'zh-CN': '议程' } };
  assert.deepEqual(read(legacy), legacy);
  assert.throws(() => read({ ...legacy, notes: { en: 'Notes' } }), /order/);
});

test('a native insert requires stable entry ids and rejects mixed patch forms', () => {
  const read = (patches) =>
    checkManifest(
      encode([
        {
          apiVersion: skill.apiVersion,
          kind: 'Plugin',
          metadata: { name: 'kit' },
          spec: { patches }
        }
      ])
    );
  for (const patches of [
    { insert: [{ name: 'notes' }] },
    { insert: [{ id: 'notes' }] },
    { insert: [{ id: 'group', name: 'group', group: true, config: [{ name: 'notes' }] }] },
    { insert: [{ id: 'notes', name: 'notes' }], load: { insert: { notes: { name: 'notes' } } } }
  ])
    assert.throws(() => read(patches));
});

test('defaults apply only to omitted fields and preserve literal Cordis configuration', () => {
  const source = 'apiVersion: keeco.dev/v1alpha1\nkind: Plugin\nmetadata: {name: notes}\n';
  const specOf = (suffix) => parseManifest(source + suffix).resources.get('Plugin/notes').spec;
  assert.deepEqual(specOf(''), specOf('spec: {}'));
  const spec = specOf(`spec:
  operations:
    notes.read: &read
      kind: tool
      entry: notes
      version: 1.0.0
      title: Read
      description: Read notes
  patches:
    load:
      insert:
        notes:
          name: notes
          config:
            request: *read
            language: null
`);
  assert.deepEqual(spec.operations['notes.read'].permissions, {});
  assert.equal(spec.patches.load.insert.notes.config.language, null);
  assert.ok(!Object.hasOwn(spec.patches.load.insert.notes.config.request, 'permissions'));
  for (const kind of ['Agent', 'Workflow', 'Skill', 'Mcp']) {
    assert.throws(() => parseManifest(source.replace('Plugin', kind)), /spec|path/);
  }
});

test('name lists match keyed sets, including nested schemas and ordered operations', () => {
  const root = {
    apiVersion: skill.apiVersion,
    kind: 'Plugin',
    metadata: { name: 'kit' },
    spec: {
      contains: { skills: ['brief'] },
      operations: Object.fromEntries(
        ['primary', 'second', 'third'].map((id) => [
          id,
          {
            kind: 'tool',
            entry: 'tools',
            version: '1.0.0',
            title: id,
            description: id,
            permissions: {
              read: {
                resourceType: 'calendar',
                action: 'read',
                scopeAlternatives: { all: ['calendar', 'events'], alt: ['readonly'] }
              }
            },
            output: {
              type: 'array',
              items: {
                anyOfVariants: { summary: { type: 'object', requiredFields: ['when', 'meeting'] } }
              }
            }
          }
        ])
      ),
      publicActions: { primary: { implementations: ['third', 'second'] } },
      operationGroups: { calendar: { title: 'Calendar', operations: ['primary'] } }
    }
  };
  const parseRoot = () => parseManifest(encode([root, skill])).resources.get('Plugin/kit').spec;
  const expected = parseRoot();
  root.spec.contains.skills = { brief: {} };
  root.spec.publicActions.primary.implementations = { third: { order: 1 }, second: { order: 2 } };
  root.spec.operationGroups.calendar.operations = { primary: { order: 1 } };
  for (const op of Object.values(root.spec.operations)) {
    op.permissions.read.scopeAlternatives = {
      all: { calendar: {}, events: {} },
      alt: { readonly: {} }
    };
    op.output.items.anyOfVariants.summary.requiredFields = { when: {}, meeting: {} };
  }
  assert.deepEqual(parseRoot(), expected);
  root.spec.publicActions = ['third', 'primary'];
  root.spec.operationGroups.calendar.operations = ['primary', 'third'];
  assert.deepEqual(parseRoot().publicActions, { third: { order: 1 }, primary: { order: 2 } });
  root.spec.contains.skills = ['brief', 'brief'];
  assert.throws(parseRoot);
  root.spec.contains.skills = ['missing'];
  assert.throws(parseRoot, /missing Skill/);
  root.spec.contains.skills = ['brief'];
  root.spec.operations.primary.permissions.read.scopeAlternatives.all = [];
  assert.throws(parseRoot);
  root.spec.operations.primary.permissions.read.scopeAlternatives.all = ['calendar'];
  root.spec.operations.primary.permissions = null;
  assert.throws(parseRoot);
  root.spec.operations.primary.permissions = { read: { resourceType: 'calendar' } };
  assert.throws(parseRoot, /action/);
});

test('normalizes manifest dependencies and rejects ambiguous source locations', () => {
  const lookup = (dependency) => {
    const agent = {
      apiVersion: skill.apiVersion,
      kind: 'Agent',
      metadata: { name: 'review' },
      spec: { dependencies: { codex: dependency }, uses: { agents: ['codex'] } }
    };
    return parseManifest(encode([agent])).resources.get('Agent/review').spec;
  };
  for (const manifest of [
    'keeco://plugins/codex/keeco.yaml',
    'https://plugins.example/releases/codex/keeco.yaml'
  ]) {
    assert.deepEqual(lookup(manifest).dependencies.codex, { manifest });
    assert.deepEqual(lookup(manifest).uses.agents.codex, { dependency: 'codex' });
  }
  for (const invalid of [
    '../keeco.yaml',
    'file:///tmp/keeco.yaml',
    'http://example.org/keeco.yaml',
    'https://name:pass@example.org/keeco.yaml',
    'https://plugins.example/a/../keeco.yaml',
    'keeco://plugins/../keeco.yaml',
    'keeco://plugins/codex/keeco.yaml#part'
  ])
    assert.throws(() => lookup(invalid));
  assert.throws(
    () => lookup({ manifest: 'keeco://plugins/codex/keeco.yaml', version: 'latest' }),
    /version/
  );
});
