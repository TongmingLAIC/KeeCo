import { readFileSync } from 'node:fs';
import { modelFacingToolSchema } from '@keeco/agent-runtime/portable';
import { parsePluginPackageMetadata } from '@keeco/contracts';
import { readBundleDeclaration } from '@keeco/harness/bundle-patch';
import { collectPluginTools } from '../lib/plugin-tools.mjs';
import { repositoryProtocols } from '@keeco/plugins/composition/repository-protocols';
import { createRepositoryReadConnector } from '@keeco/repository-hosting';
import { z } from 'zod';

const catalog = await collectPluginTools('catalog');

export function toolCatalog() {
  const tools = new Map();
  const add = (source, name, description, parameters) => {
    if (tools.has(name)) throw Error('Duplicate operation in experiment catalog: ' + name);
    tools.set(name, { source, name, description, parameters: structuredClone(parameters) });
  };

  for (const tool of catalog.flatMap((part) => part.tools ?? []))
    add('builtin', tool.id, tool.description, z.toJSONSchema(tool.schema, { io: 'input' }));

  for (const { manifest: url } of catalog) {
    if (!url) continue;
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
    ...catalog.flatMap((part) => part.connectors ?? [])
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
