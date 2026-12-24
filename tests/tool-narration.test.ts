import { expect, it } from 'vitest';
import { describeToolForModel } from '@keeco/agent-runtime';
import { InMemoryRunStore } from '@keeco/agent-runtime';
import { NativeAgentTools } from '@keeco/execution-plane';
import { defineNativeToolDefinitions } from '../packages/execution-plane/dist/harness/native-tool-bridge.js';
import { projectFileNativeTools } from '@keeco/plugins/workspace-files';
import { searchToolCatalog } from '@keeco/plugins/sessions';
import { automationCreatorTools } from '@keeco/automation/creator';
import { localizedAssetField } from '@keeco/contracts';

it('discovers authorized task lookup tools together with automation deletion', () => {
  const catalog = [...automationCreatorTools, ...projectFileNativeTools(() => null)].map(
    (tool) => ({ id: tool.id, description: tool.description })
  );
  const result = searchToolCatalog(catalog, { query: 'automation delete remove', limit: 5 });
  expect(result.loadedTools).toEqual(
    expect.arrayContaining(['automation.delete', 'automation.get', 'automation.list'])
  );
  const restricted = searchToolCatalog(
    catalog.filter((tool) => tool.id !== 'automation.get'),
    { query: 'automation delete remove', limit: 5 }
  );
  expect(restricted.loadedTools).not.toContain('automation.get');
});

it('discovers project directory tools from Chinese purpose queries without expanding authority', () => {
  const native = new NativeAgentTools({ store: new InMemoryRunStore() });
  const specs = [
    ...native.capabilities.map((id) => native.describeCapability(id)!),
    ...projectFileNativeTools(() => null)
  ].map((tool) => ({
    id: tool.id,
    description: tool.description ?? '',
    schema: { type: 'object' },
    sideEffect: tool.sideEffect ?? ('none' as const)
  }));
  const definitions = defineNativeToolDefinitions({
    specs,
    runFor: async () => {
      throw Error('not dispatched');
    },
    invoke: async () => {
      throw Error('not dispatched');
    }
  });
  const catalog = definitions.map((tool) => ({ id: tool.name, description: tool.description }));
  for (const query of ['列出项目文件列表 目录结构', '浏览项目目录', 'list project files']) {
    expect(searchToolCatalog(catalog, { query, limit: 5 }).loadedTools).toContain(
      'workspace.files.list'
    );
  }
  expect(
    searchToolCatalog(catalog, { query: '列出项目文件列表 目录结构', limit: 5 }).loadedTools[0]
  ).toBe('workspace.files.list');
  expect(searchToolCatalog(catalog, { query: '读取项目文件', limit: 5 }).loadedTools).toContain(
    'workspace.files.read'
  );
  expect(
    searchToolCatalog(
      catalog.filter((tool) => tool.id !== 'workspace.files.list'),
      {
        query: '列出项目文件列表 目录结构',
        limit: 20
      }
    ).loadedTools
  ).not.toContain('workspace.files.list');
  expect(definitions.map((tool) => tool.name)).toEqual(specs.map((tool) => tool.id));
});

it('keeps the execution name and schema while teaching the declared public identity', () => {
  const definition = defineNativeToolDefinitions({
    specs: [
      {
        id: 'opaque_internal_47',
        description: 'Save a draft.',
        display: { provider: 'Research Studio', operation: 'save' },
        schema: { type: 'object', properties: { content: { type: 'string' } } },
        sideEffect: 'idempotent'
      }
    ],
    runFor: async () => {
      throw new Error('not dispatched');
    },
    invoke: async () => {
      throw new Error('not dispatched');
    }
  })[0]!;
  expect(definition.name).toBe('opaque_internal_47');
  expect(definition.description).toContain('Research Studio');
  expect(definition.description).toContain('"operation":"save"');
  expect(definition.description).not.toContain('opaque_internal_47');
  expect(definition.parameters).toMatchObject({ properties: { content: { type: 'string' } } });
  expect(definition.description).toContain('task-finish summaries');
});

it('does not infer presentation labels for undeclared tools or rewrite user text', () => {
  expect(describeToolForModel('Document foo_bar and its exact API signature.')).toBe(
    'Document foo_bar and its exact API signature.'
  );
});

it('lists host job IDs separately from resource IDs without exposing hidden cases', async () => {
  const { optimizationTools } = await import('@keeco/plugins/authoring');
  const host = {
    registry: {
      list: () => [
        { command: 'skill-optimize', kind: 'skill', title: '技能优化', titleEn: 'Skill Optimizer' }
      ]
    },
    catalog: async () => ({ skills: [{ id: 'resource-id', name: 'Research' }], suites: [] }),
    service: {
      list: async () => [
        {
          id: 'host-job-id',
          version: 3,
          kind: 'skill',
          state: 'collecting',
          origin: { requirement: 'Improve citations' },
          baseline: { entityId: 'resource-id', name: 'Research' },
          suite: { holdout: ['SECRET_CASE'] }
        },
        { id: 'other-kind', kind: 'agent' }
      ]
    }
  } as unknown as Parameters<typeof optimizationTools>[0];
  const catalog = optimizationTools(host).find((t) => t.name === 'skill_optimize_catalog')!;
  const output = await catalog.run(
    { tenantId: 'tenant', userId: 'user', sessionId: 'session' },
    {}
  );
  expect(output).toMatchObject({
    jobs: [{ id: 'host-job-id', version: 3, targetId: 'resource-id' }]
  });
  expect(JSON.stringify(output)).not.toMatch(/SECRET_CASE|other-kind/);
});

it('exposes bilingual tool facts to the execution authority and persisted call definitions', () => {
  const tools = new NativeAgentTools({ store: new InMemoryRunStore() });
  const capability = tools.describeCapability('agent.finish');
  expect(localizedAssetField(capability?.display, 'name', 'zh-CN')).toBe('完成任务并交付结果');
  expect(localizedAssetField(capability?.display, 'name', 'en')).toBe('Deliver task results');
  const spec = tools.toolSpecs().find((tool) => tool.id === 'agent.finish')!;
  const [definition] = defineNativeToolDefinitions({
    specs: [spec],
    runFor: async () => {
      throw new Error('not dispatched');
    },
    invoke: async () => {
      throw new Error('not dispatched');
    }
  });
  expect(definition?.display).toEqual(capability?.display);
});
