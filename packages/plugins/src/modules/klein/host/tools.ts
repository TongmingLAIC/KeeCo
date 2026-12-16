import { z } from 'zod';
import { sessionPluginSelectionKey, type SessionPluginSelection } from '@keeco/contracts';
import type { ProducerToolContext } from '../../../composition/producer-contracts.js';

const operations = {
  'klein.inspect': { title: '检查项目源码', capabilities: ['projects.source'] },
  'klein.draft': { title: '生成任务图草稿', capabilities: ['projects.source'] },
  'klein.compile': {
    title: '编译项目',
    capabilities: ['projects.source', 'ids.allocate', 'plugins.validate', 'model.chat']
  },
  'klein.observe': {
    title: '观察工作流页面',
    capabilities: []
  },
  'klein.validate': { title: '校验工作流', capabilities: ['projects.source'] },
  'klein.rehearse': { title: '演练编译产物', capabilities: [] },
  'klein.install': {
    title: '安装编译产物',
    capabilities: ['projects.source', 'plugins.validate', 'plugins.install']
  }
};
const tab = new Set<string>(['klein.observe', 'klein.rehearse']);
const reading = new Set(['klein.inspect', 'klein.draft', 'klein.observe', 'klein.validate']);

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
      resources: tab.has(name) ? 'browser' : 'host',
      useUniqueBrowser: tab.has(name),
      readOnlyBrowser: () => name !== 'klein.rehearse',
      capabilities: operations[name].capabilities
    }))
  );
}

/** The static analysis goes first: with Klein selected for a session, it browses project files
 * only after klein.draft or a discovering klein.inspect has succeeded in it. Klein that is only
 * available on demand does not hold back the workspace of every other task. */
export const kleinAnalysisTools = ['klein.draft', 'klein.inspect'] as const;
export const kleinAnalysisInstruction =
  '先用 klein.draft 或 klein.inspect（discover=true）成功分析当前项目，再读取分析指出的源码位置。';
export function kleinAnalysisPending(
  binding:
    | {
        readonly tools: readonly {
          readonly capability: string;
          readonly sessionPlugin?: SessionPluginSelection;
        }[];
        readonly pluginComposition?: readonly {
          readonly onDemand?: true;
          readonly selection: SessionPluginSelection;
        }[];
      }
    | null
    | undefined,
  calls: readonly { tool: string; arguments: Record<string, unknown> }[]
) {
  const draft = binding?.tools.find((tool) => tool.capability === 'klein.draft');
  if (!draft) return false;
  const key = draft.sessionPlugin && sessionPluginSelectionKey(draft.sessionPlugin);
  const onDemand = binding!.pluginComposition?.some(
    (entry) => entry.onDemand && sessionPluginSelectionKey(entry.selection) === key
  );
  return (
    !onDemand &&
    !calls.some((call) => call.tool === 'klein.draft' || call.arguments.discover === true)
  );
}
