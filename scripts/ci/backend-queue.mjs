import { createHash } from 'node:crypto';
import { backendMatrix } from './impact.mjs';

// Interleave the two projects by remaining fraction. Files in a batch share a Vitest project.
export function backendBatches(groups, workers) {
  const queues = ['unit', 'serial'].map((project) => {
    const files = (groups[`backend-${project}`] ?? [])
      .map((file) => ({ file, key: createHash('sha256').update(file).digest('hex') }))
      .sort((a, b) => a.key.localeCompare(b.key))
      .map(({ file }) => file);
    return { project, files, offset: 0, number: 0 };
  });
  const batches = [];
  while (true) {
    const pending = queues.filter((q) => q.offset < q.files.length);
    if (!pending.length) return batches;
    const q = pending.reduce((a, b) =>
      a.offset / a.files.length <= b.offset / b.files.length ? a : b
    );
    const size = Math.min(50, Math.ceil((q.files.length - q.offset) / (2 * workers)));
    const files = q.files.slice(q.offset, q.offset + size);
    batches.push({ name: `backend-${q.project}-batch-${++q.number}`, project: q.project, files });
    q.offset += files.length;
  }
}

export function queuedSuites(definitions, groups, scope) {
  const result = Object.fromEntries(
    Object.entries(definitions).filter(([, s]) => !s.group.startsWith('backend-'))
  );
  for (const { name, project, files } of backendBatches(groups, backendMatrix(scope).length)) {
    const template = definitions[`backend-${project}`];
    result[name] = {
      ...template,
      args: [...template.args.filter((arg) => arg.startsWith('--')), ...files],
      files
    };
  }
  return result;
}
