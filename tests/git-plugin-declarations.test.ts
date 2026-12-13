import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import type { RepositorySubmissions } from '@keeco/repository-hosting';
import {
  createRepositoryHostingConnector,
  createRepositoryReadConnector
} from '@keeco/repository-hosting';
import { adaptLegacyConnector, type ConnectorDefinition } from '@keeco/connections';
import { parseManifest } from '@keeco/imports/manifest';
import { readHostBundle } from '@keeco/plugins/composition';
import { repositoryProtocol } from '@keeco/plugins/composition/repository-protocols';
import { standardPluginCatalogEntry } from '../apps/api/src/standard-plugin-catalog-entry.js';
import { projectContextTools } from '../packages/plugins/src/modules/projects/tools.js';
import { gitTools, gitResourcePermission } from '@keeco/plugins/git';
import { builtinCapabilityOwner } from '@keeco/plugins/catalog';
import { isWebApplicationTool } from '../packages/execution-plane/src/web-application-call.js';

const providers = ['github', 'gitee'] as const;
type Provider = (typeof providers)[number];
type Declaration = {
  kind: string;
  connector: string;
  operation: string;
  title: string;
  version: string;
  effect: string;
  input?: { $ref?: string };
  permissions: Record<string, { resourceType: string; action: string }>;
};
const source = (path: string) =>
  readFileSync(new URL(`../packages/plugins/src/modules/${path}`, import.meta.url), 'utf8');

// Declarations are inspected only: no account, network request, clone or project is used.
const never = async (): Promise<never> => {
  throw new Error('Declaration inspection must not execute an operation');
};

function declaredOperations(provider: Provider) {
  const { root, resources } = parseManifest(source(`${provider}/keeco.yaml`));
  return Object.entries(resources.get(root)!.spec.operations ?? {}) as [string, Declaration][];
}

/** Both connectors of a provider, with every trusted host port present. */
function registeredOperations(provider: Provider) {
  const adapter = createRepositoryHostingConnector(repositoryProtocol(provider), {
    cloneJobs: { list: never, get: never, cancel: never, reviewRecovery: never, recover: never },
    push: {
      review: never,
      push: never,
      list: never,
      verify: never,
      fetch: never,
      integrate: never,
      integrateReview: never,
      compare: never,
      patch: never
    },
    submissions: {} as RepositorySubmissions,
    transport: { post: never, get: never },
    clone: never,
    cloneProject: never
  });
  const definitions: ConnectorDefinition[] = [
    adaptLegacyConnector(adapter, { provider }),
    createRepositoryReadConnector(repositoryProtocol(provider))
  ];
  return new Map(
    definitions.flatMap((definition) =>
      definition.operations.map(
        (operation) => [`${definition.id}:${operation.id}`, operation] as const
      )
    )
  );
}

for (const provider of providers) {
  it(`${provider} names the input schema of every connector operation after that operation`, () => {
    const schemas = Object.keys(JSON.parse(source(`${provider}/schemas/operations.json`)).$defs);
    for (const [id, operation] of declaredOperations(provider)) {
      expect(schemas, id).toContain(`${provider}.${operation.operation}`);
      expect(operation.input?.$ref, id).toBe(
        `schemas/operations.json#/$defs/${provider}.${operation.operation}`
      );
    }
  });

  it(`${provider} declares what its connectors register`, () => {
    const registered = registeredOperations(provider);
    const declared = declaredOperations(provider);
    expect([...registered.keys()].sort()).toEqual(
      declared.map(([, operation]) => `${operation.connector}:${operation.operation}`).sort()
    );
    for (const [id, operation] of declared) {
      const actual = registered.get(`${operation.connector}:${operation.operation}`)!;
      expect(
        {
          title: actual.title,
          version: actual.version,
          effect: actual.effect,
          resourceType: actual.resourceType,
          action: operation.operation
        },
        id
      ).toEqual({
        title: operation.title,
        version: operation.version,
        effect: operation.effect,
        resourceType: Object.values(operation.permissions)[0]!.resourceType,
        action: Object.values(operation.permissions)[0]!.action
      });
    }
  });

  it(`${provider} states when each action can be used, in both languages`, async () => {
    const bundle = await readHostBundle(provider);
    const entry = standardPluginCatalogEntry(bundle.supply, [bundle]);
    expect(entry.publicActions).toHaveLength(26);
    for (const action of entry.publicActions ?? []) {
      // The catalog reads a translated action as one object, so the usage text must
      // travel with each translated title and not only with the default text.
      expect(action.requirements, action.id).toMatch(/\S/);
      expect(action.translations?.['zh-CN']?.requirements, action.id).toMatch(/\S/);
      expect(action.translations?.en?.requirements, action.id).toMatch(/[A-Za-z]/);
    }
  });
}

it('github, gitee and projects each ship their guide in Chinese and English', async () => {
  for (const name of ['github', 'gitee', 'projects'] as const) {
    const bundle = await readHostBundle(name);
    const { documentationFiles } = standardPluginCatalogEntry(bundle.supply, [bundle]);
    expect(
      documentationFiles?.map((file) => `${file.language}:${file.path}`),
      name
    ).toEqual(['zh:docs/overview.md', 'en:en/docs/overview.md']);
  }
});

it('projects records on its session tools the activity its manifest declares', async () => {
  const bundle = await readHostBundle('projects');
  const { root, resources } = parseManifest(
    Buffer.from(bundle.supply.files.find((file) => file.path === 'keeco.yaml')!.content).toString()
  );
  const declared = resources.get(root)!.spec.operations ?? {};
  for (const tool of projectContextTools(() => null)) {
    expect(declared[tool.id]?.kind, tool.id).toBe('session');
    expect(tool.activity, tool.id).toBe('resourceRead');
    expect(tool.activity, tool.id).toBe(declared[tool.id]?.activity);
  }
  for (const tool of gitTools(() => null)) {
    expect(builtinCapabilityOwner(tool.id)).toBe('git');
    expect(declared[tool.id]).toBeUndefined();
    expect(gitResourcePermission(tool.id)).toBe(
      tool.sideEffect === 'none' ? 'projects.files.read' : 'projects.git'
    );
    expect(isWebApplicationTool(tool.id)).toBe(tool.sideEffect === 'none');
  }
});
