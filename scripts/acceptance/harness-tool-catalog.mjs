import { readFileSync } from 'node:fs';
import { modelFacingToolSchema } from '@keeco/agent-runtime/portable';
import { parsePluginPackageMetadata } from '@keeco/contracts';
import { readBundleDeclaration } from '@keeco/harness/bundle-patch';
import { createFeishuDomainReaders } from '@keeco/plugins/builtin/connectors/feishu';
import { repositoryProtocols } from '@keeco/plugins/composition/repository-protocols';
import { gitTools } from '@keeco/plugins/git';
import { projectContextTools, projectManagementTools } from '@keeco/plugins/projects';
import { sessionManagementTools } from '@keeco/plugins/session-management';
import { createRepositoryReadConnector } from '@keeco/repository-hosting';
import { z } from 'zod';

export function toolCatalog() {
  const tools = new Map();
  const add = (source, name, description, parameters) => {
    if (tools.has(name)) throw Error('Duplicate operation in experiment catalog: ' + name);
    tools.set(name, { source, name, description, parameters: structuredClone(parameters) });
  };

  for (const tool of [
    ...gitTools(() => null),
    ...projectContextTools(() => null),
    ...projectManagementTools(() => undefined),
    ...sessionManagementTools(() => undefined)
  ])
    add('builtin', tool.id, tool.description, z.toJSONSchema(tool.schema, { io: 'input' }));

  for (const module of ['appweave', 'data', 'klein', 'knowledge-subscription']) {
    const url = new URL(import.meta.resolve(`@keeco/plugins/${module}/package.json`));
    const declaration = readBundleDeclaration(
      parsePluginPackageMetadata(JSON.parse(readFileSync(url, 'utf8'))),
      (path) => readFileSync(new URL(path, url))
    );
    for (const operation of declaration.capabilities)
      if (operation.kind === 'session' && operation.input)
        add('session', operation.id, operation.description ?? operation.title, operation.input);
  }

  for (const connector of [
    ...repositoryProtocols.map(createRepositoryReadConnector),
    ...createFeishuDomainReaders({ identity: 'user', dataClasses: ['personal-read'] })
  ]) {
    for (const operation of connector.operations) {
      const name = `connector.${connector.id}.${operation.id}`;
      const parameters = modelFacingToolSchema(operation.inputSchema, {
        capability: name,
        operations: [operation.id]
      });
      add('connector', name, operation.description ?? operation.title, parameters);
    }
  }
  return [...tools.keys()].sort().map((name) => tools.get(name));
}
