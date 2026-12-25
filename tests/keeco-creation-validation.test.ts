import { expect, it } from 'vitest';
import { creatorAgentSpec } from '@keeco/agent-creator';
import { newEntityId } from '@keeco/ids';
import {
  inspectCreationCandidate,
  nativeCreationFiles
} from '../apps/api/src/keeco-creation-candidate.js';
import { keecoCreationPublisher } from '../apps/api/src/keeco-creation-publisher.js';

const publisher = keecoCreationPublisher({} as Parameters<typeof keecoCreationPublisher>[0]);

function candidate(pinned: boolean, packaged: boolean) {
  const files = nativeCreationFiles({
    kind: 'Agent',
    id: 'fixture',
    key: 'review-agent',
    name: 'Review agent',
    version: '1.0.0',
    definition: creatorAgentSpec({
      key: 'review-agent',
      content: {
        name: 'Review agent',
        description: '',
        instruction: 'Answer the question.',
        existingSkillIds: [],
        pluginSelections: [],
        sandbox: false
      },
      resources: {
        ...(pinned
          ? {
              model: {
                id: newEntityId(),
                catalogId: newEntityId(),
                revisionDigest: 'sha256:' + 'a'.repeat(64)
              }
            }
          : {}),
        skills: [],
        plugins: []
      },
      newSkills: []
    })
  });
  if (packaged)
    files[0]!.text =
      'apiVersion: keeco.dev/v1alpha1\nkind: Plugin\nmetadata:\n  name: review-package\n  version: 1.0.0\nspec:\n  contains:\n    agents: [review-agent]\n---\n' +
      files[0]!.text.replace('  version: 1.0.0\n', '');
  return inspectCreationCandidate(packaged ? 'Plugin' : 'Agent', files);
}

it.each([false, true])('rejects an unresolved model before review (packaged: %s)', (packaged) => {
  expect(() => publisher.validate(candidate(false, packaged))).toThrow(/model-unselected/);
});

it.each([false, true])('accepts a statically valid pinned graph (packaged: %s)', (packaged) => {
  expect(() => publisher.validate(candidate(true, packaged))).not.toThrow();
});

it('uses compilable workflow and importable plugin examples as generation context', async () => {
  const { creationWorkflowExample, creationPluginExample } =
    await import('../apps/api/src/keeco-creation-templates.js');
  const workflow = inspectCreationCandidate(
    'Workflow',
    nativeCreationFiles({
      kind: 'Workflow',
      id: 'fixture',
      key: 'text-workflow',
      name: '文本整理',
      version: '1.0.0',
      definition: creationWorkflowExample()
    })
  );
  expect(() => publisher.validate(workflow)).not.toThrow();
  const plugin = inspectCreationCandidate('Plugin', creationPluginExample());
  expect(() => publisher.validate(plugin)).not.toThrow();
  expect(plugin.operations).toEqual(['text.trim']);
  expect(plugin.permissions).toEqual([]);
});

it('uses the Cordis output dialect when checking a candidate tool operation', async () => {
  const { creationPluginExample } = await import('../apps/api/src/keeco-creation-templates.js');
  const plugin = (section: 'input' | 'output') =>
    inspectCreationCandidate(
      'Plugin',
      creationPluginExample().map((file) =>
        file.path === 'keeco.yaml'
          ? {
              ...file,
              text: file.text.replace(
                `      ${section}:\n        type: object\n        properties:\n          text:\n            type: string\n`,
                `      ${section}:\n        type: object\n        properties:\n          text:\n            type: string\n            minLength: 1\n`
              )
            }
          : file
      )
    );
  expect(() => publisher.validate(plugin('input'))).not.toThrow();
  expect(() => publisher.validate(plugin('output'))).toThrow(
    /text\.trim 的 output：.*properties\.text\.minLength/
  );
});

it.each([false, true])(
  'rejects workflow data references that cannot execute before review (packaged: %s)',
  async (packaged) => {
    const { creationWorkflowExample } = await import('../apps/api/src/keeco-creation-templates.js');
    const spec = creationWorkflowExample();
    const text = spec.graph.nodes.find((node) => node.kind === 'Text')!;
    if (text.kind !== 'Text') throw Error('missing text node');
    text.config.text.input = { kind: 'ref', ref: { reference: 'missing.value' } };
    const files = nativeCreationFiles({
      kind: 'Workflow',
      id: 'fixture',
      key: 'broken',
      name: '文本整理',
      version: '1.0.0',
      definition: spec
    });
    if (packaged)
      files[0]!.text =
        'apiVersion: keeco.dev/v1alpha1\nkind: Plugin\nmetadata:\n  name: workflow-package\n  version: 1.0.0\nspec:\n  contains:\n    workflows: [broken]\n---\n' +
        files[0]!.text.replace('  version: 1.0.0\n', '');
    expect(() =>
      publisher.validate(inspectCreationCandidate(packaged ? 'Plugin' : 'Workflow', files))
    ).toThrow(/missing/);
  }
);

it('assembles model-authored instructions with the host pin without accepting model identity overrides', async () => {
  const { materializeCreationAgent } = await import('../apps/api/src/keeco-creation-generation.js');
  const pin = {
    id: newEntityId(),
    catalogId: newEntityId(),
    revisionDigest: 'sha256:' + 'b'.repeat(64)
  };
  const agent = {
    key: 'support-triage',
    name: '售后归类',
    description: '归类用户提供的工单文本。',
    instruction: '只输出 JSON。信息不足时 category 为其他。'
  };
  const files = materializeCreationAgent(JSON.stringify({ agent }), pin);
  expect(() => publisher.validate(inspectCreationCandidate('Agent', files))).not.toThrow();
  const spec = JSON.parse(files.find((file) => file.path.endsWith('.json'))!.text);
  expect(JSON.stringify(spec)).toContain(pin.revisionDigest);
  expect(JSON.stringify(spec)).toContain(pin.id);
  expect(
    spec.graph.nodes.find((node: { kind: string }) => node.kind === 'AgentStep').config.agentStep
      .instructions
  ).toBe(agent.instruction);
  expect(spec.pluginBindings).toEqual([]);
  expect(() =>
    materializeCreationAgent(JSON.stringify({ agent: { ...agent, modelId: 'invented' } }), pin)
  ).toThrow();
});

it('mounts the plugin example against its sealed manifest and executes the declared operation', async () => {
  const { creationPluginExample } = await import('../apps/api/src/keeco-creation-templates.js');
  const { Context } = await import('@keeco/cordis');
  const { ToolRuntime } = await import('@keeco/harness/runtime/tools');
  const { SystemPrompt } = await import('@keeco/harness/runtime/context');
  const { openComposition } = await import('@keeco/plugins/composition');
  const { generationTools } = await import('@keeco/harness');
  const { releasePluginDeclaration } = await import('@keeco/contracts');
  const candidate = inspectCreationCandidate('Plugin', creationPluginExample());
  const { entries } = candidate.assembly;
  const ctx = new Context();
  const authority = { tenantId: newEntityId(), subjectId: newEntityId(), runId: newEntityId() };
  const scope = { tenantId: authority.tenantId, userId: authority.subjectId };
  const composition = openComposition(ctx, entries, [{ entries, supply: candidate.supply }], {
    tools: generationTools(async (runId) => ({
      kind: 'agent-run',
      runId,
      delegationId: runId,
      scope,
      initiator: {
        kind: 'local-owner',
        ownerId: scope.userId,
        deviceId: 'device',
        scope,
        proof: { kind: 'loopback', channel: 'trusted-host', verifiedAt: new Date(0).toISOString() }
      }
    }))
  });
  try {
    await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false });
    await ctx.plugin(ToolRuntime);
    // Trusted shipped example, executed in an ephemeral Cordis composition, never installed.
    const code = candidate.files.find((file) => file.path === 'index.js')!.text;
    const plugin = (
      await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))
    ).default;
    await composition.mount({ name: 'text-tools', plugin });
    composition.verifyCapabilities(
      entries.map((entry) => entry.id),
      releasePluginDeclaration(candidate.supply)!
    );
    ctx.provide('approval', {
      check: async () => ({ kind: 'allow' as const }),
      request: async () => {
        throw Error('Unexpected approval');
      }
    });
    const result = await ctx.tools.execute({
      name: 'text.trim',
      arguments: { text: '  完成  ' },
      callId: newEntityId() as never,
      signal: AbortSignal.timeout(5000),
      authority
    });
    expect(result.isError).not.toBe(true);
    expect(result.content).toEqual([{ type: 'text', text: '{"text":"完成"}' }]);
    const invalid = await ctx.tools.execute({
      name: 'text.trim',
      arguments: { text: 123 },
      callId: newEntityId() as never,
      signal: AbortSignal.timeout(5000),
      authority
    });
    expect(invalid.isError).toBe(true);
  } finally {
    await composition.dispose();
    await ctx.fiber.dispose();
  }
});
