import { Validator } from '@cfworker/json-schema';
import {
  declaredProviderSchema,
  isPluginReferenceUrl,
  parseResourceIcon,
  pluginAccountOperation,
  pluginCapabilityRequirementsSchema,
  pluginClientRequirementsSchema
} from '@keeco/contracts';
import {
  assertModelOperationSchema,
  isModelAdapterModule,
  isModelAdapterRequestPath,
  validAdapterOptions,
  isModelAdapterPath
} from '@keeco/contracts/model-operation-schema';
import {
  modelRouteParameterProfilesSchema,
  validEffortDiscovery
} from '@keeco/contracts/omniroute/model-parameters';
import { isProviderEndpoint } from '@keeco/contracts/provider-endpoint';
import semver from 'semver';
import { isScalar, parseAllDocuments, visit } from 'yaml';
import schema from './resource.schema.json' with { type: 'json' };

const namePattern = new RegExp(schema.$defs.name.pattern);
export function isManifestResourceName(name) {
  return name.length <= schema.$defs.name.maxLength && namePattern.test(name);
}

const validator = new Validator(schema, '2020-12');
const kinds = {
  plugins: 'Plugin',
  agents: 'Agent',
  skills: 'Skill',
  mcps: 'Mcp',
  workflows: 'Workflow'
};

/** Preserve the established key spelling for the default namespace. */
export function manifestResourceKey(kind, name, namespace = 'default') {
  return namespace === 'default' ? kind + '/' + name : kind + '/' + namespace + '/' + name;
}

export function manifestMemberKey(group, alias, ref, namespace) {
  return manifestResourceKey(kinds[group], ref.name ?? alias, ref.namespace ?? namespace);
}

function fail(location, message) {
  throw new Error(location + ' — ' + message);
}

function checkOrder(map, location) {
  const entries = Object.entries(map ?? {});
  if (entries.length < 2) return;
  const used = new Set();
  for (const [name, entry] of entries) {
    if (!Number.isSafeInteger(entry.order) || used.has(entry.order))
      fail(location + '.' + name, 'expected a unique integer order');
    used.add(entry.order);
  }
}

function checkOrders(spec, location) {
  for (const field of ['permissions', 'publicActions', 'operationGroups'])
    checkOrder(spec[field], location + '.' + field);
  for (const [name, action] of Object.entries(spec.publicActions ?? {}))
    checkOrder(action.implementations, location + '.publicActions.' + name + '.implementations');
  for (const [name, group] of Object.entries(spec.operationGroups ?? {}))
    checkOrder(group.operations, location + '.operationGroups.' + name + '.operations');
  if (!Array.isArray(spec.patches)) {
    checkOrder(spec.patches, location + '.patches');
    for (const [name, patch] of Object.entries(spec.patches ?? {}))
      checkOrder(patch.insert, location + '.patches.' + name + '.insert');
  }
  for (const [op, operation] of Object.entries(spec.operations ?? {})) {
    for (const [name, permission] of Object.entries(operation.permissions))
      checkOrder(
        permission.target?.parts,
        location + '.operations.' + op + '.permissions.' + name + '.target.parts'
      );
  }
}

export function assertPluginRequirementRanges(declaration, client, location = 'Bundle') {
  for (const [name, requirements] of [
    ['requires', declaration?.requires],
    ['client.requires', client?.requires]
  ]) {
    for (const [index, row] of (requirements ?? []).entries()) {
      if (!semver.validRange(row.version))
        fail(location + '.' + name + '[' + index + '].version', 'invalid SemVer range');
    }
  }
}

function checkOperations(spec, location) {
  if (spec.requires || spec.client) {
    for (const [name, value, schema] of [
      ['requires', spec.requires, pluginCapabilityRequirementsSchema],
      ['client.requires', spec.client?.requires, pluginClientRequirementsSchema]
    ]) {
      if (value === undefined) continue;
      const result = schema.safeParse(value);
      if (!result.success) fail(location + '.' + name, result.error.issues[0].message);
    }
    assertPluginRequirementRanges(spec, spec.client, location);
  }
  const operations = spec.operations ?? {};
  const actions = spec.publicActions ?? {};
  const identities = spec.identities ?? {};
  for (const [id, provider] of Object.entries(spec.connections ?? {})) {
    const result = declaredProviderSchema.safeParse({ ...provider, id });
    if (!result.success) fail(location + '.connections.' + id, result.error.issues[0].message);
  }
  for (const [id, operation] of Object.entries(operations)) {
    if (!semver.valid(operation.version))
      fail(location + '.operations.' + id + '.version', 'invalid operation version');
    if (operation.job || operation.dataClasses) {
      const account = pluginAccountOperation({
        id,
        ...operation,
        permissions: Object.values(operation.permissions)
      });
      if (operation.kind !== 'session' || !account || Object.hasOwn(operations, account.alias))
        fail(location + '.operations.' + id, 'invalid account operation or conflicting alias');
    }
    for (const [key, permission] of Object.entries(operation.permissions)) {
      if (permission.connection !== undefined) {
        const connection = spec.connections?.[permission.connection];
        const locationKey = location + '.operations.' + id + '.permissions.' + key;
        if (!Object.hasOwn(spec.connections ?? {}, permission.connection))
          fail(locationKey + '.connection', 'unknown connection ' + permission.connection);
        for (const [alternative, scopes] of Object.entries(permission.scopeAlternatives ?? {})) {
          for (const scope of Object.keys(scopes))
            if (!Object.hasOwn(connection.scopes, scope))
              fail(locationKey + '.scopeAlternatives.' + alternative, 'unknown scope ' + scope);
        }
      }
      if (permission.identity !== undefined && !Object.hasOwn(identities, permission.identity))
        fail(
          location + '.operations.' + id + '.permissions.' + key,
          'unknown identity ' + permission.identity
        );
    }
  }
  for (const [id, action] of Object.entries(actions)) {
    for (const implementation of [id, ...Object.keys(action.implementations ?? {})])
      if (!Object.hasOwn(operations, implementation))
        fail(location + '.publicActions.' + id, 'unknown operation ' + implementation);
  }
  for (const [group, definition] of Object.entries(spec.operationGroups ?? {})) {
    for (const id of Object.keys(definition.operations))
      if (!Object.hasOwn(actions, id))
        fail(location + '.operationGroups.' + group + '.operations', 'unknown public action ' + id);
  }
}

function checkModelService(spec, location) {
  const validVersion = (version) =>
    /^[0-9]/.test(version) && version.trim() === version && semver.valid(version);
  for (const [name, endpoint] of Object.entries(spec.endpoints)) {
    const field = location + '.endpoints.' + name;
    if (!isProviderEndpoint(endpoint.baseUrl))
      fail(field + '.baseUrl', 'expected an endpoint URL without credentials, query or fragment');
    for (const alias of endpoint.aliases ?? [])
      if (!isProviderEndpoint(alias) || new URL(alias).origin !== new URL(endpoint.baseUrl).origin)
        fail(field + '.aliases', 'expected aliases on the declared endpoint origin');
    for (const credential of endpoint.credentialOptions)
      if (!Object.hasOwn(spec.credentials, credential))
        fail(field + '.credentialOptions', 'unknown credential ' + credential);
  }
  const groups = {
    modelQueries: spec.modelQueries ?? {},
    usageQueries: spec.usageQueries ?? {},
    ...(spec.requestUsage && { requestUsage: { query: spec.requestUsage } })
  };
  for (const [group, queries] of Object.entries(groups)) {
    for (const [name, query] of Object.entries(queries)) {
      const field = location + '.' + group + '.' + name;
      if (!Object.hasOwn(spec.endpoints, query.endpoint))
        fail(field + '.endpoint', 'unknown endpoint ' + query.endpoint);
      if (!spec.endpoints[query.endpoint].credentialOptions.includes(query.credential))
        fail(field + '.credential', 'credential is not declared for the query endpoint');
      if (!validVersion(query.version))
        fail(field + '.version', 'expected a SemVer operation version');
    }
  }
  for (const [role, service] of Object.entries(spec.services))
    for (const [name, route] of Object.entries(service.routes)) {
      const field = location + '.services.' + role + '.routes.' + name;
      if (!Object.hasOwn(spec.endpoints, route.endpoint))
        fail(field + '.endpoint', 'unknown endpoint ' + route.endpoint);
      if (route.discovery.endpoint && !Object.hasOwn(spec.endpoints, route.discovery.endpoint))
        fail(field + '.discovery.endpoint', 'unknown endpoint ' + route.discovery.endpoint);
      const extension = role === 'extension';
      if (extension !== (route.protocol === 'model.extension'))
        fail(field + '.protocol', 'model.extension belongs to services.extension');
      if (extension && !route.adapter) fail(field + '.adapter', 'expected an extension adapter');
      const video = route.protocol === 'video.generations';
      const realtime = route.protocol === 'model.realtime';
      const speech = route.protocol === 'dashscope.asr.realtime';
      if (
        realtime !== (role === 'realtime') ||
        (speech && role !== 'audio') ||
        (video && role !== 'video')
      )
        fail(field + '.protocol', 'unexpected transport for this service');
      if ((realtime || speech || video) && (!route.adapter || route.discovery.mode !== 'manual'))
        fail(field + '.adapter', 'expected a transport adapter and manual discovery');
      if (video !== Boolean(route.adapter?.video) || (role === 'video' && route.adapter && !video))
        fail(field + '.adapter.video', 'expected video paths only for video.generations');
      for (const [key, path] of Object.entries(route.adapter?.video ?? {}))
        if (key.endsWith('Path') && !isModelAdapterPath(path))
          fail(field + '.adapter.video.' + key, 'expected a fixed endpoint path');
      if (!extension && route.operationSchemas)
        fail(field + '.operationSchemas', 'only extension routes declare operation schemas');
      if (!validEffortDiscovery(role, route))
        fail(field + '.discoverEffort', 'expected openai.models on the openai.chat endpoint');
      if (route.parameterProfiles !== undefined) {
        const key = field + '.parameterProfiles';
        if (role !== 'language') fail(key, 'only language routes declare parameter profiles');
        const profiles = modelRouteParameterProfilesSchema.safeParse(route.parameterProfiles);
        if (!profiles.success) fail(key, profiles.error.issues[0].message);
      }
      if (route.adapter && !isModelAdapterModule(route.adapter.module))
        fail(field + '.adapter.module', 'expected a package-relative JavaScript file');
      if (
        route.adapter &&
        (!isModelAdapterRequestPath(route.adapter.path) ||
          !validAdapterOptions(route.adapter, route.protocol))
      )
        fail(field + '.adapter.path', 'expected a fixed endpoint path');
      if (
        route.adapter?.directoryPath !== undefined &&
        (!isModelAdapterPath(route.adapter.directoryPath) ||
          role !== 'language' ||
          route.discovery.mode !== 'list' ||
          route.discovery.protocol !== 'openai.models' ||
          (route.discovery.endpoint ?? route.endpoint) !== route.endpoint)
      )
        fail(
          field + '.adapter.directoryPath',
          'expected a fixed openai.models directory on the language endpoint'
        );
      if (route.adapter?.poll?.filePath && !isModelAdapterPath(route.adapter.poll.filePath))
        fail(field + '.adapter.poll.filePath', 'expected a fixed endpoint path');
      if (route.adapter?.poll && !isModelAdapterPath(route.adapter.poll.path))
        fail(field + '.adapter.poll.path', 'expected a fixed endpoint path');
      if (route.adapter?.stream && role !== 'language')
        fail(field + '.adapter.stream', 'only language routes support streaming');
      if (route.adapter?.poll && !['image', 'extension', 'audio'].includes(role))
        fail(field + '.adapter.poll', 'expected a polling-capable route');
      for (const [operation, version] of Object.entries(route.operations)) {
        if (!validVersion(version))
          fail(field + '.operations.' + operation, 'expected a SemVer operation version');
        if (
          extension &&
          (!operation.startsWith('model.') ||
            !Object.hasOwn(route.operationSchemas ?? {}, operation))
        )
          fail(field + '.operationSchemas', 'expected a schema for each model.* operation');
      }
      for (const [operation, description] of Object.entries(route.operationSchemas ?? {})) {
        const key = field + '.operationSchemas.' + operation;
        if (!Object.hasOwn(route.operations, operation)) fail(key, 'unknown operation');
        if (description.path !== undefined && !isModelAdapterRequestPath(description.path))
          fail(key + '.path', 'expected a fixed endpoint path');
        for (const side of ['input', 'output']) {
          try {
            assertModelOperationSchema(description[side]);
          } catch (error) {
            fail(key + '.' + side, error.message);
          }
        }
      }
    }
}

export function readModelAdapterModules(resource, read) {
  const modules = {};
  for (const service of Object.values(resource.spec.services))
    for (const { adapter } of Object.values(service.routes)) {
      if (!adapter || Object.hasOwn(modules, adapter.module)) continue;
      const bytes = read(adapter.module);
      if (bytes.byteLength > 64 * 1024) fail(adapter.module, 'adapter exceeds the 64 KiB limit');
      const source = new globalThis.TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
        bytes
      );
      if (!source.trim() || source.includes('\0'))
        fail(adapter.module, 'expected JavaScript source');
      modules[adapter.module] = source;
    }
  return modules;
}

// The public parser returns the same keyed model for both authoring forms.
function nameMap(value, ordered = false) {
  if (!Array.isArray(value)) return value;
  return Object.fromEntries(
    value.map((name, index) => [name, ordered ? { order: index + 1 } : {}])
  );
}

function normalizeInput(input) {
  if (!input || typeof input !== 'object') return;
  if (input.requiredFields) input.requiredFields = nameMap(input.requiredFields);
  for (const schema of Object.values(input.properties ?? {})) normalizeInput(schema);
  for (const schema of Object.values(input.anyOfVariants ?? {})) normalizeInput(schema);
  normalizeInput(input.items);
  normalizeInput(input.additionalProperties);
}

function normalizeCollections(resource) {
  const spec = (resource.spec ??= {});
  if (spec.patches && (Array.isArray(spec.patches.insert) || typeof spec.patches.id === 'string'))
    spec.patches = [spec.patches];
  for (const group of Object.keys(spec.contains ?? {}))
    spec.contains[group] = nameMap(spec.contains[group]);

  for (const [alias, dependency] of Object.entries(spec.dependencies ?? {})) {
    if (typeof dependency === 'string') spec.dependencies[alias] = { manifest: dependency };
  }
  for (const operation of Object.values(spec.operations ?? {})) {
    operation.permissions ??= {};
    for (const permission of Object.values(operation.permissions)) {
      const alternatives = permission.scopeAlternatives ?? {};
      for (const key of Object.keys(alternatives)) alternatives[key] = nameMap(alternatives[key]);
    }
    normalizeInput(operation.input);
    normalizeInput(operation.output);
  }
  if (spec.publicActions) spec.publicActions = nameMap(spec.publicActions, true);
  for (const action of Object.values(spec.publicActions ?? {}))
    if (action.implementations) action.implementations = nameMap(action.implementations, true);
  for (const group of Object.values(spec.operationGroups ?? {}))
    group.operations = nameMap(group.operations, true);
  return resource;
}

function readResource(doc, i) {
  const location = 'document ' + (i + 1);
  const issue = doc.errors[0] ?? doc.warnings[0];
  if (issue) fail(location, issue.message);
  visit(doc, {
    Pair(_, pair) {
      if (!isScalar(pair.key) || typeof pair.key.value !== 'string')
        fail(location, 'expected a string key');
    }
  });
  // Bound expansion and detach aliases before normalizing fields according to their position.
  let nodes = 0;
  function snapshot(value, depth) {
    if (++nodes > 250_000 || depth > 128 || (typeof value === 'number' && !Number.isFinite(value)))
      fail(location, 'resource must be a finite document within the nesting and size limits');
    if (Array.isArray(value)) return value.map((item) => snapshot(item, depth + 1));
    if (value && typeof value === 'object')
      return Object.fromEntries(
        Object.entries(value).map(([field, child]) => [field, snapshot(child, depth + 1)])
      );
    return value;
  }
  const resource = snapshot(doc.toJS({ maxAliasCount: 100 }), 0);
  const result = validator.validate(resource);
  if (!result.valid) {
    const issue = result.errors.at(-1);
    fail(location + issue.instanceLocation, issue.error);
  }
  const { metadata } = resource;
  if (metadata.references)
    metadata.references = metadata.references.map((entry, index) => {
      const link = typeof entry === 'string' ? { url: entry } : entry;
      if (!isPluginReferenceUrl(link.url))
        fail(
          location + '.metadata.references[' + index + ']',
          'expected an absolute HTTP(S) URL without credentials'
        );
      return link;
    });
  if (resource.spec?.sourceName !== undefined && !['Skill', 'Mcp'].includes(resource.kind))
    fail(location + '.spec.sourceName', 'only Skill and Mcp have external component names');
  if (metadata.icon !== undefined && !parseResourceIcon(metadata.icon))
    fail(
      location + '.metadata.icon',
      'expected a package image path, HTTP(S) image URL, inline SVG or base64 image data URL'
    );
  for (const [index, document] of (metadata.documentation ?? []).entries())
    if (!/\.(?:md|json)$/i.test(document.path))
      fail(
        location + '.metadata.documentation[' + index + '].path',
        'expected a Markdown or JSON document'
      );
  if (metadata.tags && isLocaleTagLists(metadata.tags)) {
    const lists = new Map();
    for (const [key, labels] of Object.entries(metadata.tags)) {
      let locale;
      try {
        [locale] = Intl.getCanonicalLocales(key);
      } catch {
        fail(location + '.metadata.tags.' + key, 'invalid language tag');
      }
      if (lists.has(locale))
        fail(location + '.metadata.tags.' + key, 'duplicate language ' + locale);
      lists.set(locale, labels);
    }
    metadata.tags = Object.fromEntries(lists);
  }
  // Keep the original extension maps available to callers of the alpha format.
  const legacy = {
    purpose: metadata.labels?.['keeco.dev/purpose'],
    section: metadata.labels?.['keeco.dev/section']
  };
  for (const [key, value] of Object.entries(legacy))
    if (value !== undefined) metadata[key] ??= value;
  return normalizeCollections(resource);
}

/** Check manifest structure and local references without loading plugin code or package assets. */
export function parseManifest(source) {
  if (
    typeof source !== 'string' ||
    source.length > 2 * 1024 * 1024 ||
    new globalThis.TextEncoder().encode(source).length > 2 * 1024 * 1024
  )
    fail('keeco.yaml', 'manifest exceeds the 2 MiB limit');
  const documents = parseAllDocuments(source, { schema: 'core', uniqueKeys: true });
  if (documents.length > 4096) fail('keeco.yaml', 'too many resource documents');
  const resources = new Map();
  for (const [i, doc] of documents.entries()) {
    const resource = readResource(doc, i);
    const key = manifestResourceKey(
      resource.kind,
      resource.metadata.name,
      resource.metadata.namespace
    );
    if (resources.has(key)) fail(key, 'duplicate resource');
    resources.set(key, resource);
  }
  const owners = new Map();
  for (const [key, { spec, metadata }] of resources) {
    for (const [group, refs] of Object.entries(spec.contains ?? {})) {
      for (const [name, ref] of Object.entries(refs)) {
        const member = manifestMemberKey(group, name, ref, metadata.namespace);
        const location = key + '.spec.contains.' + group + '.' + name;
        if (!resources.has(member)) fail(location, 'missing ' + member);
        if (owners.has(member)) fail(location, 'already owned by ' + owners.get(member));
        owners.set(member, key);
      }
    }
  }
  const roots = [...resources.keys()].filter((key) => !owners.has(key));
  if (roots.length !== 1)
    fail('spec.contains', 'expected one root resource, found ' + roots.length);
  const root = roots[0];
  for (const [key, { spec }] of resources)
    if (key !== root && (spec.targets || spec.agentPlugins))
      fail(key + '.spec', 'publication settings belong to the root');
  for (const [key, resource] of resources) {
    if (resource.spec.hostEntry && (resource.kind !== 'Skill' || !owners.has(key)))
      fail(key + '.spec.hostEntry', 'only a contained Skill can use a native host entry');
    const version = resource.metadata.version;
    if (resource.kind === 'Model' && version === undefined)
      fail(key + '.metadata.version', 'a model service requires a release version');
    if (
      version !== undefined &&
      (key !== root ||
        !semver.valid(version) ||
        !/^[0-9]/.test(version) ||
        version.trim() !== version)
    )
      fail(key + '.metadata.version', 'declare one SemVer release version on the root resource');
  }
  const dependencies = resources.get(root).spec.dependencies ?? {};
  for (const [name, dep] of Object.entries(dependencies)) {
    const field = root + '.spec.dependencies.' + name;
    if (
      dep.version !== undefined &&
      (!dep.version.trim() || semver.validRange(dep.version) === null)
    )
      fail(field + '.version', 'invalid SemVer range');
    if (dep.manifest) {
      let url;
      try {
        url = new URL(dep.manifest);
      } catch {
        fail(field + '.manifest', 'invalid manifest URL');
      }
      if (
        url.href !== dep.manifest ||
        url.username ||
        url.password ||
        (url.protocol === 'keeco:' && !isManifestResourceName(url.pathname.split('/')[1]))
      )
        fail(field + '.manifest', 'expected a canonical plugin manifest URL');
    }
  }

  // A bare id may select the local resource or a dependency alias exporting the same id.
  // Normalize both author forms before exposing resources to the assembler.
  for (const [key, resource] of resources) {
    const groups = resource.spec.uses;
    if (!groups) continue;
    resource.spec.uses = Object.fromEntries(
      Object.entries(groups).map(([group, refs]) => {
        if (!Array.isArray(refs)) return [group, refs];
        return [
          group,
          Object.fromEntries(
            refs.map((name) => {
              const local = resources.has(
                manifestMemberKey(group, name, {}, resource.metadata.namespace)
              );
              const external = Object.hasOwn(dependencies, name);
              if (local && external)
                fail(
                  key + '.spec.uses.' + group + '.' + name,
                  'ambiguous short reference; select a local or external member explicitly'
                );
              return [name, external ? { dependency: name } : {}];
            })
          )
        ];
      })
    );
  }
  const connected = new Set([root]);
  for (const [key, { spec, metadata }] of resources) {
    const path = new Set();
    let current = key;
    while (!connected.has(current)) {
      if (path.has(current)) fail(current + '.spec.contains', 'ownership cycle');
      path.add(current);
      current = owners.get(current);
    }
    for (const item of path) connected.add(item);
    if (key !== root && spec.dependencies !== undefined)
      fail(key + '.spec.dependencies', 'declare dependencies on the root resource');
    if (key !== root && (spec.requires || spec.client))
      fail(key + '.spec', 'declare runtime requirements on the root resource');
    for (const [group, refs] of Object.entries(spec.uses ?? {})) {
      for (const [alias, ref] of Object.entries(refs)) {
        const location = key + '.spec.uses.' + group + '.' + alias;
        if (ref.dependency !== undefined) {
          if (!Object.hasOwn(dependencies, ref.dependency))
            fail(location, 'unknown dependency ' + ref.dependency);
        } else {
          const target = manifestMemberKey(group, alias, ref, metadata.namespace);
          if (!resources.has(target)) fail(location, 'missing ' + target);
        }
      }
    }
    const tags = resources.get(key).metadata.tags;
    if (tags && !isLocaleTagLists(tags)) checkOrder(tags, key + '.metadata.tags');
    checkOrders(spec, key + '.spec');
    checkOperations(spec, key + '.spec');
    if (resources.get(key).kind === 'Model') checkModelService(spec, key + '.spec');
  }
  return { root, resources, owners };
}

export function checkManifest(source, options) {
  const { root, resources } = parseManifest(source, options);
  return { root, resources: resources.size };
}

/** The schema validates each tag map as a whole before callers inspect its form. */
export function isLocaleTagLists(tags) {
  return Object.values(tags).every(Array.isArray);
}
