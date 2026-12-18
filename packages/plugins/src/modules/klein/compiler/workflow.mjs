import { createHash } from 'node:crypto';
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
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
import { frontendRoots, sourceProject } from './source-project.mjs';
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

async function findWorkflowDirectory(source) {
  const root = await realpath(source);
  const fileInfo = async (path) => {
    try {
      return await lstat(path);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    }
  };
  if ((await fileInfo(join(root, 'workflow.json')))?.isFile()) return { directory: '.' };
  const drafts = join(root, 'klein');
  const candidates = [];
  if ((await fileInfo(drafts))?.isDirectory()) {
    for (const entry of await readdir(drafts, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      if ((await fileInfo(join(drafts, entry.name, 'workflow.json')))?.isFile())
        candidates.push('klein/' + entry.name);
    }
  }
  if (candidates.length === 1) return { directory: candidates[0] };
  return {
    status: candidates.length ? 'workflow_selection_required' : 'workflow_not_found',
    candidates: candidates.sort()
  };
}

async function adapt(instructions, host, workflow, catalog, evidence, identityTool, attempt) {
  const context = JSON.stringify({
    run_id: attempt.id,
    resume_revision: 0,
    context_revision: 0,
    available_tools: ['propose_bindings', 'needs_evidence', 'unsupported'],
    identity_tool: identityTool,
    plan: workflow,
    catalog,
    evidence
  });
  const response = await host.call('model.chat', {
    messages: [
      {
        role: 'system',
        content: [
          instructions,
          'A form that dispatches its native submit event still uses native-form when a submit handler intercepts that event and sends an AJAX request. Use ajax-button only when the request starts in a separate click handler without a native form submit event. The Runtime requires native-form and the string codec for every field with an observed widget. Preserve the observed widget and omit the optional submitter for a native form when ordinary form submission suffices.',
          'The request is the next message and the response is one native decision tool call, so request_id, request_sha256, provenance and the response file do not apply. Use exactly one native decision tool and its declared argument schema. Pass run_id, resume_revision, context_revision and the decision fields directly as named tool arguments. For read nodes bind only page.path. For each identity pointer return a JSON Pointer string such as /username, never a selector object. Omit unneeded optional properties. For a navigation to a readback detail page, replace the observed record identifier with the corresponding {nodeArgument} when the graph supplies it.'
        ].join('\n')
      },
      { role: 'user', content: context }
    ],
    max_tokens: 8192,
    tools: decisionTools(workflow, attempt.id, identityTool)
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
  const inline =
    args.workflow !== undefined || args.catalog !== undefined || args.evidence !== undefined;
  if (
    (inline && !(args.workflow && args.catalog && args.evidence)) ||
    (inline && args.workflowDirectory !== undefined)
  )
    throw Error(
      'Provide workflow, catalog and evidence together, or a project-relative workflowDirectory'
    );
  const selected =
    inline || args.workflowDirectory !== undefined
      ? { directory: args.workflowDirectory }
      : await findWorkflowDirectory(source);
  if (selected.status) return selected;
  const load = (name) => documentAt(source, selected.directory, name);
  const workflow = inline ? args.workflow : await load('workflow.json');
  const catalog = inline ? args.catalog : await load('catalog.json');
  const evidence = inline ? { ...args.evidence } : await load('evidence/evidence.json');
  for (const [name, value] of Object.entries({ workflow, catalog, evidence }))
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw Error('Workflow document is not an object: ' + name);
  const planSha256 = sha(JSON.stringify(workflow));
  if (evidence.plan_sha256 === undefined) evidence.plan_sha256 = planSha256;
  let proposal = args.proposal;
  if (!proposal && !inline && args.reuseProposal === true) {
    try {
      proposal = await load('evidence/proposal.json');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  const identityTool =
    args.identityTool ?? evidence.identity_tool ?? proposal?.bindings?.identity?.tool;
  return { workflow, catalog, evidence, proposal, planSha256, identityTool };
}

function networkEvidence(items, tool, request) {
  return items.some(
    (item) =>
      item.kind === 'network' &&
      item.tool === tool &&
      item.method === request.method &&
      item.path_template === request.path &&
      item.response_shape
  );
}

function evidenceBeforeBinding(order, { catalog, evidence, identityTool, proposal }) {
  const missing = [];
  const requests = new Map(catalog.tools.map((tool) => [tool.name, tool.request]));
  const sourceRefs = proposal?.evidence_refs ?? evidence.source_refs;
  const network = (node, tool) => {
    const request = requests.get(tool);
    if (request && !networkEvidence(evidence.items, tool, request))
      missing.push({ node, kind: 'network', tool, method: request.method, path: request.path });
  };
  if (requests.has(identityTool)) network('identity', identityTool);
  else
    missing.push({
      node: 'identity',
      kind: 'identity',
      ...(identityTool ? { tool: identityTool } : {})
    });
  for (const node of order) {
    const sources = sourceRefs?.[node.id];
    if (
      !evidence.items.some(
        (item) =>
          item.kind === 'source' &&
          item.text.trim() &&
          (item.node_id === node.id || (Array.isArray(sources) && sources.includes(item.id)))
      )
    )
      missing.push({ node: node.id, kind: 'source', tool: node.tool });
    const pages = evidence.items.filter(
      (item) =>
        item.kind === 'page' &&
        item.node_id === node.id &&
        typeof item.path === 'string' &&
        item.path.startsWith('/')
    );
    if (!pages.length) missing.push({ node: node.id, kind: 'page' });
    else if (node.type === 'form' && !Object.keys(node.fields ?? {}).length) {
      // An action without fields has no form: its trigger sits in an observed container.
      if (!pages.some((page) => page.containers?.length && page.triggers?.length))
        missing.push({ node: node.id, kind: 'container', paths: pages.map((page) => page.path) });
    } else if (
      node.type === 'form' &&
      !pages.some(
        (page) =>
          Array.isArray(page.forms) &&
          page.forms.some((form) => typeof form?.selector === 'string' && form.selector)
      )
    )
      missing.push({ node: node.id, kind: 'form', paths: pages.map((page) => page.path) });
    network(node.id, node.type === 'read' ? node.tool : node.verify.tool);
  }
  return missing;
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
    if (list && request && !networkEvidence(list, tool, request))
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
    const binding = bindings?.nodes?.[node.id];
    const path = binding?.page?.path;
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
      const page = list.find(
        (item) => item.kind === 'page' && item.node_id === node.id && pattern.test(item.path)
      );
      if (!page) gaps.push({ node: node.id, kind: 'page', path });
      else {
        for (const selector of [].concat(binding.page.open ?? []))
          if (!page.entrances?.includes(selector))
            gaps.push({ node: node.id, kind: 'entrance', path, selector });
        if (binding.driver === 'ajax-button' && !page.triggers?.includes(binding.submitter))
          gaps.push({ node: node.id, kind: 'trigger', path, selector: binding.submitter });
        if (
          node.type === 'form' &&
          !Object.keys(node.fields ?? {}).length &&
          !page.containers?.includes(binding.form)
        )
          gaps.push({ node: node.id, kind: 'container', path, selector: binding.form });
      }
    }
    network(list, node.type === 'read' ? node.tool : node.verify.tool, node.id);
  }
  return gaps;
}

const stageError = (stage, error) => {
  const [code, ...detail] = String(error?.message ?? error).split(': ');
  const diagnostic = { stage, code, ...(detail.length ? { detail: detail.join(': ') } : {}) };
  if (stage === 'graph' && code === 'UNRESOLVED_REFERENCE')
    return {
      ...diagnostic,
      hint:
        '引用仅含 from 和 path。表单核对写入回执时，在同一节点的 verify.arguments 使用 {"from":"receipt","path":"/id"}（路径按实际响应调整）。' +
        '工作流输入用 input，表单字段用 fields。下游节点引用祖先输出时，将 from 设为 depends_on 链中实际的节点 id。'
    };
  return diagnostic;
};
const graphNodes = (order) => order.map(({ id, type, tool }) => ({ id, type, tool }));

// Source evidence must quote the project: each item names a file of the authorized project,
// relative to the project or to one of its frontend directories, and its text is found there.
async function unquotedSources(source, evidence) {
  const root = await realpath(source);
  // A frontend directory and the directories above it are the bases an analysis may have used.
  const bases = new Set(['.']);
  for (const name of await frontendRoots(root))
    for (let parts = name.split('/'); parts.length; parts = parts.slice(0, -1))
      bases.add(parts.join('/'));
  const quoted = async (item) => {
    if (typeof item.path !== 'string' || !item.path || isAbsolute(item.path)) return false;
    if (item.path.split(/[\\/]/).includes('..')) return false;
    const text = item.text.replaceAll('\r\n', '\n');
    for (const base of bases) {
      const path = resolve(root, base, item.path);
      try {
        if (!path.startsWith(root + sep) || (await realpath(path)) !== path) continue;
        const info = await stat(path);
        if (!info.isFile() || info.size > 2_000_000) continue;
        if ((await readFile(path, 'utf8')).replaceAll('\r\n', '\n').includes(text)) return true;
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      }
    }
    return false;
  };
  const failed = [];
  for (const item of evidence.items)
    if (item.kind === 'source' && typeof item.text === 'string' && item.text.trim())
      if (!(await quoted(item))) failed.push(item.id);
  return failed;
}

// Read-only. Upstream validators stop at the first failure, so each stage runs on its own and
// every catalog entry is checked against the runtime's request contract, not only the first.
async function validateInputs(root, { workflow, catalog, evidence, planSha256 }, source) {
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
  else if (
    !Array.isArray(evidence.items) ||
    evidence.items.some((item) => typeof item?.id !== 'string' || !item.id)
  )
    errors.push({ stage: 'evidence', code: 'EVIDENCE_ITEMS_INVALID' });
  else if (new Set(evidence.items.map((item) => item.id)).size !== evidence.items.length)
    errors.push({ stage: 'evidence', code: 'EVIDENCE_DUPLICATE' });
  else
    for (const item of evidence.items)
      if (
        item.kind === 'source' &&
        (typeof item.text !== 'string' || item.sha256 !== sha(item.text.replaceAll('\r\n', '\n')))
      )
        errors.push({ stage: 'evidence', code: 'SOURCE_EVIDENCE_CHANGED', detail: item.id });
  if (source && !errors.some((error) => error.stage === 'evidence'))
    for (const id of await unquotedSources(source, evidence))
      errors.push({
        stage: 'evidence',
        code: 'SOURCE_NOT_IN_PROJECT',
        detail: id + ': path and text must quote a file of this project'
      });
  return { errors, order, validateBindings };
}

export async function validateWorkflow({ source, root, args }) {
  const inputs = await loadWorkflowInputs({ source, args });
  if (inputs.status) return inputs;
  const { workflow, catalog, evidence, proposal, planSha256 } = inputs;
  const { errors, order, validateBindings } = await validateInputs(root, inputs, source);
  if (errors.length) return { status: 'invalid', planSha256, errors };
  if (!proposal)
    return {
      status: 'awaiting_proposal',
      planSha256,
      nodes: graphNodes(order),
      errors,
      missing: evidenceBeforeBinding(order, inputs)
    };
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
  assertCurrent,
  origins
}) {
  const { buildCompilerRuntime } = await upstreamModule(root, lock.compiler);
  const adaptation = await upstreamModule(root, lock.adaptation);
  const inputs = await loadWorkflowInputs({ source, args });
  if (inputs.status) return inputs;
  const { workflow, catalog, evidence, proposal: supplied, identityTool, planSha256 } = inputs;
  const { errors, order } = await validateInputs(root, inputs, source);
  if (errors.length) return { status: 'invalid', stage: 'inputs', planSha256, errors };
  const missing = evidenceBeforeBinding(order, inputs);
  if (missing.length) return { status: 'needs_evidence', stage: 'evidence', planSha256, missing };
  let proposal = supplied;
  if (!proposal) {
    await assertCurrent();
    const decision = await adapt(
      await readFile(join(root, lock.instructions), 'utf8'),
      host,
      workflow,
      catalog,
      evidence,
      identityTool,
      attempt
    );
    if (!decision.proposal) return decision;
    proposal = decision.proposal;
  }
  if (proposal.bindings?.identity?.tool !== identityTool)
    return {
      status: 'invalid',
      stage: 'bindings',
      planSha256,
      errors: [{ stage: 'bindings', code: 'IDENTITY_TOOL_CHANGED' }]
    };
  let bindings;
  try {
    bindings = adaptation.validateGraphProposal(proposal, workflow, catalog, evidence);
  } catch (error) {
    const missing = evidenceGaps(proposal, order, catalog, evidence);
    return {
      status: missing.length ? 'needs_evidence' : 'invalid',
      stage: 'bindings',
      planSha256,
      errors: [stageError('bindings', error)],
      missing
    };
  }
  await assertCurrent();
  const packageProfile = profile ?? (await sourceProject(source, args));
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
    const layout = bundleLayout(packageProfile, workflow);
    for (const [file, value] of Object.entries(layout))
      if (typeof value === 'string') await writeFile(join(pkg, file), value);
      else await json(join(pkg, file), value);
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
      manifest: 'keeco.dev/v1alpha1',
      commit: lock.commit,
      profile: packageProfile,
      bundleRevision: report.bundle_revision,
      ...(origins ? { interfaces: origins(workflow, catalog, identityTool) } : {})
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
      ...(origins ? { interfaces: origins(workflow, catalog, identityTool) } : {}),
      // Saved as evidence/proposal.json it replays this build without another model call.
      proposal: { bindings: proposal.bindings, evidence_refs: proposal.evidence_refs }
    };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
