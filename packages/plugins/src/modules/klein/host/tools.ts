import { z } from 'zod';
import type { ProducerToolContext } from '../../../composition/producer-contracts.js';

const operations = {
  'klein.inspect': { title: '检查项目源码', capabilities: ['projects.source'] },
  'klein.compile': {
    title: '编译项目',
    capabilities: ['projects.source', 'ids.allocate', 'plugins.validate', 'model.chat']
  },
  'klein.observe': {
    title: '观察工作流页面',
    capabilities: []
  },
  'klein.validate': { title: '校验工作流', capabilities: ['projects.source'] },
  'klein.install': {
    title: '安装编译产物',
    capabilities: ['projects.source', 'plugins.validate', 'plugins.install']
  }
};
const reading = new Set(['klein.inspect', 'klein.observe', 'klein.validate']);

export function kleinTools(options: ProducerToolContext) {
  const file = options.bundle.supply.files.find((file) => file.path === 'contracts/catalog.json');
  if (!file) throw Error('klein_tool_catalog_missing');
  const catalog = JSON.parse(new TextDecoder().decode(file.content)) as {
    tools: {
      name: keyof typeof operations;
      description: string;
      inputSchema: Parameters<typeof z.fromJSONSchema>[0];
    }[];
  };
  return options.register(
    'engine/klein-adapter.mjs',
    catalog.tools.map(({ name, description, inputSchema }) => ({
      id: name,
      description,
      schema: z.fromJSONSchema(inputSchema) as z.ZodObject,
      sideEffect: reading.has(name) ? 'none' : 'external-unknown',
      display: { provider: 'Klein', operation: operations[name].title },
      resources: name === 'klein.observe' ? 'browser' : 'host',
      useUniqueBrowser: name === 'klein.observe',
      readOnlyBrowser: () => true,
      capabilities: operations[name].capabilities
    }))
  );
}
