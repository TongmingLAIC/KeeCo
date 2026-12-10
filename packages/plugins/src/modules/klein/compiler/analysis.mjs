// What the static analysis handed to a session for one project. A compile reads it to tell
// which catalog entries the analyzer produced and which ones the author wrote.
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const canonical = (value) =>
  Array.isArray(value)
    ? value.map(canonical)
    : value && typeof value === 'object'
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, canonical(value[key])])
        )
      : value;
const digest = (request) =>
  createHash('sha256')
    .update(JSON.stringify(canonical(request)))
    .digest('hex');
const operation = (request) => request.method + ' ' + request.path;
const file = (directory, projectId) =>
  join(
    directory,
    'analysis',
    createHash('sha256').update(String(projectId)).digest('hex') + '.json'
  );

export async function readAnalysis(directory, projectId) {
  try {
    return JSON.parse(await readFile(file(directory, projectId), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

/** Adds the entries of one analysis result. `basePath` is the deployment prefix a draft puts
 * before every request path. */
export async function recordAnalysis(directory, projectId, analysis, basePath = '') {
  const record = (await readAnalysis(directory, projectId)) ?? { requests: {}, operations: {} };
  const add = (request, origin) => {
    if (!request || typeof request.path !== 'string') return;
    const placed = { ...request, path: basePath + request.path };
    // An entry the analyzer resolved stays compiled even if a draft of it was seen earlier.
    if (record.requests[digest(placed)] !== 'compiled') record.requests[digest(placed)] = origin;
    record.operations[operation(placed)] = true;
  };
  for (const tool of analysis.tools ?? [])
    if (tool.runtime?.compatible) add(tool.runtime.entry.request, 'compiled');
  for (const site of analysis.interfaces ?? [])
    if (site.draft?.compatible) add(site.draft.entry.request, 'drafted');
  const path = file(directory, projectId);
  await mkdir(join(directory, 'analysis'), { recursive: true, mode: 0o700 });
  await writeFile(path + '.next', JSON.stringify(record), { mode: 0o600 });
  await rename(path + '.next', path);
}

/** compiled: the analyzer's entry, unchanged. drafted: built from a call the analyzer kept as
 * source text. amended: the analyzer knows the operation but the author changed its request.
 * authored: the analyzer never reported it. */
export function interfaceOrigins(record, workflow, catalog, identityTool) {
  const used = new Set([
    identityTool,
    ...workflow.nodes.flatMap((node) => [node.tool, node.verify?.tool])
  ]);
  return catalog.tools
    .filter((tool) => used.has(tool.name))
    .map((tool) => ({
      tool: tool.name,
      origin:
        record.requests[digest(tool.request)] ??
        (record.operations[operation(tool.request)] ? 'amended' : 'authored')
    }));
}
