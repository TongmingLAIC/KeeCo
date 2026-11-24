import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile
} from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { decisionTools } from './decision-tools.mjs';
import { bundleLayout } from './bundle-layout.mjs';
import { packageFiles } from './compile-plugin.mjs';
import { lock } from '../engine/toolchain.mjs';

const sha = (value) => createHash('sha256').update(value).digest('hex');
export const upstreamModule = (root, file) => import(pathToFileURL(join(root, file)).href);

async function documentAt(source, directory, name) {
  const root = await realpath(source);
  if (isAbsolute(directory) || directory.split(/[\\/]/).includes('..'))
    throw Error('Expected project-relative workflowDirectory');
  const path = resolve(root, directory, name);
  if (!path.startsWith(root + sep) || (await realpath(path)) !== path)
    throw Error('Workflow document must stay inside the authorized project');
  const info = await stat(path);
  if (!info.isFile() || info.size > 4_000_000) throw Error('Invalid workflow document: ' + name);
  return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
}

async function adapt(adaptation, host, workflow, catalog, evidence, attempt) {
  const context = JSON.stringify({
    run_id: attempt.id,
    resume_revision: 0,
    context_revision: 0,
    available_tools: ['propose_bindings', 'needs_evidence', 'unsupported'],
    plan: workflow,
    catalog,
    evidence
  });
  if (Buffer.byteLength(context) > 95000)
    throw Error('Narrow the workflow evidence before model adaptation');
  const response = await host.call('model.chat', {
    messages: [
      {
        role: 'system',
        content: [
          adaptation.graphInstructions,
          adaptation.widgetInstructions,
          adaptation.formStateInstructions,
          'Use exactly one native decision tool and its declared argument schema. Pass run_id, resume_revision, context_revision and the decision fields directly as named tool arguments. For read nodes bind only page.path. For each identity pointer return a JSON Pointer string such as /username, never a selector object. Omit unneeded optional properties. For a navigation to a readback detail page, replace the observed record identifier with the corresponding {nodeArgument} when the graph supplies it.'
        ].join('\n')
      },
      { role: 'user', content: context }
    ],
    max_tokens: 8192,
    tools: decisionTools(workflow, attempt.id)
  });
  const calls = response.tool_calls ?? [];
  let decision;
  if (calls.length) {
    if (
      calls.length !== 1 ||
      !['propose_bindings', 'needs_evidence', 'unsupported'].includes(calls[0].function.name)
    )
      throw Error('Expected one MCPWorkflow adaptation decision');
    const { run_id, resume_revision, context_revision, ...payload } = JSON.parse(
      calls[0].function.arguments
    );
    decision = {
      run_id,
      resume_revision,
      context_revision,
      tool: calls[0].function.name,
      arguments_json: JSON.stringify(payload)
    };
  } else {
    decision = JSON.parse(
      (response.content ?? '').trim().replace(/^`{3}(?:json)?\s*|\s*`{3}$/gi, '')
    );
  }
  await mkdir(attempt.directory, { recursive: true, mode: 0o700 });
  await writeFile(
    join(attempt.directory, 'decision.json'),
    JSON.stringify(decision, null, 2) + '\n',
    { flag: 'wx', mode: 0o600 }
  );
  if (
    decision.run_id !== attempt.id ||
    decision.resume_revision !== 0 ||
    decision.context_revision !== 0
  )
    throw Error('MCPWorkflow adaptation decision belongs to a different revision');
  const payload = JSON.parse(decision.arguments_json);
  if (['needs_evidence', 'unsupported'].includes(decision.tool))
    return { status: decision.tool, details: payload, adaptationId: attempt.id };
  if (decision.tool !== 'propose_bindings') throw Error('Invalid MCPWorkflow adaptation decision');
  return { proposal: payload };
}

// Inline documents and a project workflowDirectory feed every stage the same way. Evidence
// without a plan hash is bound to the loaded graph, as upstream does for its saved files.
export async function loadWorkflowInputs({ source, args }) {
  const load = (name) => documentAt(source, args.workflowDirectory ?? '.', name);
  const inline =
    args.workflow !== undefined || args.catalog !== undefined || args.evidence !== undefined;
  if (
    (inline && !(args.workflow && args.catalog && args.evidence)) ||
    (inline && args.workflowDirectory !== undefined)
  )
    throw Error(
      'Provide workflow, catalog and evidence together, or a project-relative workflowDirectory'
    );
  const workflow = inline ? args.workflow : await load('workflow.json');
  const catalog = inline ? args.catalog : await load('catalog.json');
  const evidence = inline ? { ...args.evidence } : await load('evidence/evidence.json');
  for (const [name, value] of Object.entries({ workflow, catalog, evidence }))
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw Error('Workflow document is not an object: ' + name);
  const planSha256 = sha(JSON.stringify(workflow));
  if (evidence.plan_sha256 === undefined) evidence.plan_sha256 = planSha256;
  let proposal = args.proposal;
  if (!proposal && !inline) {
    try {
      proposal = await load('evidence/proposal.json');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return { workflow, catalog, evidence, proposal, planSha256 };
}

// The source, page and network lookups of upstream validateGraphProposal, repeated without
// throwing so an author sees every gap in one report. The upstream validator stays the authority.
function evidenceGaps(proposal, order, catalog, evidence) {
  const gaps = [];
  const items = new Map(
    (Array.isArray(evidence.items) ? evidence.items : []).map((item) => [item?.id, item])
  );
  const requests = new Map(catalog.tools.map((tool) => [tool.name, tool.request]));
  const refs = (key) => {
    const ids = proposal.evidence_refs?.[key];
    return Array.isArray(ids) && ids.length ? ids.map((id) => items.get(id)).filter(Boolean) : null;
  };
  const network = (list, tool, node) => {
    const request = requests.get(tool);
    if (
      list &&
      request &&
      !list.some(
        (item) =>
          item.kind === 'network' &&
          item.tool === tool &&
          item.method === request.method &&
          item.path_template === request.path &&
          item.response_shape
      )
    )
      gaps.push({ node, kind: 'network', tool, method: request.method, path: request.path });
  };
  const bindings = proposal.bindings;
  const identity = refs('identity');
  if (!identity) gaps.push({ node: 'identity', kind: 'references' });
  else network(identity, bindings?.identity?.tool, 'identity');
  for (const node of order) {
    const list = refs(node.id);
    if (!list) {
      gaps.push({ node: node.id, kind: 'references' });
      continue;
    }
    if (
      !list.some(
        (item) => item.kind === 'source' && typeof item.text === 'string' && item.text.trim()
      )
    )
      gaps.push({ node: node.id, kind: 'source' });
    const path = bindings?.nodes?.[node.id]?.page?.path;
    if (typeof path === 'string') {
      const pattern = new RegExp(
        '^' +
          path
            .split(/(\{[\w-]+\})/)
            .map((part) =>
              /^\{[\w-]+\}$/.test(part) ? '[^/?#]+' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
            )
            .join('') +
          '$'
      );
      if (
        !list.some(
          (item) => item.kind === 'page' && item.node_id === node.id && pattern.test(item.path)
        )
      )
        gaps.push({ node: node.id, kind: 'page', path });
    }
    network(list, node.type === 'read' ? node.tool : node.verify.tool, node.id);
  }
  return gaps;
}

const stageError = (stage, error) => {
  const [code, ...detail] = String(error?.message ?? error).split(': ');
  return { stage, code, ...(detail.length ? { detail: detail.join(': ') } : {}) };
};
const graphNodes = (order) => order.map(({ id, type, tool }) => ({ id, type, tool }));

// Read-only. Upstream validators stop at the first failure, so each stage runs on its own and
// every catalog entry is checked against the runtime's request contract, not only the first.
export async function validateWorkflow({ source, root, args }) {
  const { workflow, catalog, evidence, proposal, planSha256 } = await loadWorkflowInputs({
    source,
    args
  });
  const errors = [];
  let order = [];
  let validateGraph;
  let validateBindings;
  let validateRequest;
  try {
    ({ validateGraph, validateBindings, validateRequest } = await upstreamModule(
      root,
      'runtime/contract.mjs'
    ));
    for (const [index, tool] of (Array.isArray(catalog.tools) ? catalog.tools : []).entries()) {
      // Whether a tool fits a node is the graph stage's decision.
      if (!tool || typeof tool.request !== 'object') continue;
      try {
        validateRequest(tool.request);
      } catch (error) {
        errors.push({ ...stageError('catalog', error), tool: tool.name ?? index });
      }
    }
  } catch (error) {
    errors.push(stageError('toolchain', error));
  }
  if (!errors.length)
    try {
      order = validateGraph(workflow, catalog);
    } catch (error) {
      errors.push(stageError('graph', error));
    }
  if (evidence.schema !== 'mcp.graph-evidence/2')
    errors.push({
      stage: 'evidence',
      code: 'EVIDENCE_VERSION',
      detail: 'evidence.schema must be mcp.graph-evidence/2'
    });
  else if (evidence.plan_sha256 !== planSha256)
    errors.push({
      stage: 'evidence',
      code: 'EVIDENCE_PLAN_CHANGED',
      detail: 'remove evidence.plan_sha256 or set it to ' + planSha256
    });
  if (errors.length) return { status: 'invalid', planSha256, errors };
  if (!proposal)
    return { status: 'awaiting_proposal', planSha256, nodes: graphNodes(order), errors };
  const adaptation = await upstreamModule(root, lock.adaptation);
  try {
    validateBindings(workflow, catalog, proposal.bindings);
  } catch (error) {
    errors.push(stageError('bindings', error));
  }
  if (!errors.length)
    try {
      adaptation.validateGraphProposal(proposal, workflow, catalog, evidence);
    } catch (error) {
      errors.push(stageError('evidence', error));
    }
  const missing = evidenceGaps(proposal, order, catalog, evidence);
  return {
    status: errors.length || missing.length ? 'invalid' : 'valid',
    workflowId: workflow.id,
    planSha256,
    nodes: graphNodes(order),
    errors,
    missing
  };
}

export async function compileWorkflow({
  source,
  profile,
  root,
  output,
  args,
  attempt,
  host,
  assertCurrent
}) {
  const { buildCompilerRuntime } = await upstreamModule(root, lock.compiler);
  const adaptation = await upstreamModule(root, lock.adaptation);
  const {
    workflow,
    catalog,
    evidence,
    proposal: supplied,
    planSha256
  } = await loadWorkflowInputs({ source, args });
  let proposal = supplied;
  if (!proposal) {
    const { validateGraph } = await upstreamModule(root, 'runtime/contract.mjs');
    validateGraph(workflow, catalog);
    if (evidence.schema !== 'mcp.graph-evidence/2' || evidence.plan_sha256 !== planSha256)
      throw Error(
        'MCPWorkflow evidence does not match the task graph' +
          (evidence.plan_sha256 !== planSha256
            ? ': remove evidence.plan_sha256 or set it to ' + planSha256
            : '')
      );
    const decision = await adapt(adaptation, host, workflow, catalog, evidence, attempt);
    if (!decision.proposal) return decision;
    proposal = decision.proposal;
  }
  const bindings = adaptation.validateGraphProposal(proposal, workflow, catalog, evidence);
  await assertCurrent();
  await mkdir(dirname(output), { recursive: true });
  const stage = await mkdtemp(join(dirname(output), '.workflow-'));
  try {
    const json = (path, value) => writeFile(path, JSON.stringify(value, null, 2) + '\n');
    for (const [name, value] of Object.entries({ workflow, catalog, bindings }))
      await json(join(stage, name + '.json'), value);
    const pkg = join(stage, 'plugin');
    await mkdir(pkg);
    const report = await buildCompilerRuntime({
      workflow: join(stage, 'workflow.json'),
      catalog: join(stage, 'catalog.json'),
      bindings: join(stage, 'bindings.json'),
      out: join(pkg, 'contracts')
    });
    if (report.compiler_sha256 !== lock.compilerSha256)
      throw Error('MCPWorkflow compiler digest changed');
    const layout = bundleLayout(profile, workflow);
    for (const [file, value] of Object.entries(layout)) await json(join(pkg, file), value);
    await mkdir(join(pkg, 'runtime'));
    for (const [file, digest] of Object.entries(lock.runtimeFiles)) {
      const bytes = await readFile(join(root, 'runtime', file));
      if (sha(bytes) !== digest) throw Error('MCPWorkflow Runtime file changed: ' + file);
      await writeFile(join(pkg, 'runtime', file), bytes);
    }
    await mkdir(join(pkg, 'skills/use-compiled-plugin'), { recursive: true });
    await copyFile(
      new URL('./engine/SKILL.md', import.meta.url),
      join(pkg, 'skills/use-compiled-plugin/SKILL.md')
    );
    await copyFile(
      new URL('./engine/driver.mjs', import.meta.url),
      join(pkg, 'runtime/driver.mjs')
    );
    await copyFile(new URL('./engine/plugin.mjs', import.meta.url), join(pkg, 'index.mjs'));
    await json(join(pkg, 'provenance.json'), {
      schema: 'keeco.mcpworkflow/2',
      commit: lock.commit,
      profile,
      bundleRevision: report.bundle_revision
    });
    const parsed = await host.call('plugins.validate', { files: await packageFiles(pkg) });
    await assertCurrent();
    await rename(pkg, output);
    return {
      ...parsed,
      workflowId: workflow.id,
      bundleRevision: report.bundle_revision,
      nodes: report.nodes,
      validation: report.validation,
      // Saved as evidence/proposal.json it replays this build without another model call.
      proposal: { bindings: proposal.bindings, evidence_refs: proposal.evidence_refs }
    };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
