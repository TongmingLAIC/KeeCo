import { stringify } from 'yaml';
import { textOf, type ProjectFile } from './problems.js';
import type { OperationRun } from './run.js';

const slug = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48) || 'case';

/** Turns a run into a case: the files to write, with its network answers kept beside it. */
export function caseFromRun(
  files: readonly ProjectFile[],
  run: OperationRun,
  name: string
): ProjectFile[] {
  if (run.error && run.error.stage !== 'operation' && run.error.stage !== 'input')
    throw new Error('这次运行没有得到操作的结果，不能存为用例。');
  const path = `tests/${slug(run.operation)}.yaml`;
  const paths = new Set(files.map((file) => file.path));
  const written: ProjectFile[] = [];
  const http = run.http.map((exchange, index) => {
    const text = new TextDecoder();
    const json = /\bjson\b/.test(exchange.type);
    const extension = json ? 'json' : /^text\//.test(exchange.type) ? 'txt' : 'bin';
    let fixture = '';
    for (let copy = 0; !fixture || paths.has(`tests/${fixture}`); copy++)
      fixture = `fixtures/${slug(name)}${index || copy ? `-${index + 1}` : ''}${copy ? `-${copy}` : ''}.${extension}`;
    const shared = {
      ...(exchange.method === 'GET' ? {} : { method: exchange.method }),
      url: exchange.url,
      ...(exchange.status === 200 ? {} : { status: exchange.status })
    };
    if (json && exchange.body.byteLength <= 600)
      try {
        return { ...shared, json: JSON.parse(text.decode(exchange.body)) as unknown };
      } catch {
        // Not the JSON it claims to be: kept byte for byte.
      }
    paths.add(`tests/${fixture}`);
    written.push({ path: `tests/${fixture}`, content: exchange.body });
    return {
      ...shared,
      ...(json || !exchange.type ? {} : { type: exchange.type }),
      file: fixture
    };
  });
  const existing = files.find((file) => file.path === path);
  const before = existing ? textOf(existing).trimEnd() : '';
  const entry = stringify(
    [
      {
        name,
        operation: run.operation,
        input: run.input,
        ...(http.length ? { http } : {}),
        ...(run.error ? { error: run.error.message } : { expect: run.output })
      }
    ],
    { lineWidth: 0 }
  );
  written.push({
    path,
    content: new TextEncoder().encode(before ? `${before}\n\n${entry}` : entry)
  });
  return written;
}
