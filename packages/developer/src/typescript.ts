import { stripTypeScriptTypes } from 'node:module';
import { posix } from 'node:path';
import { parse, type AnyNode } from 'acorn';

const typescript = /\.(m|c)?ts$/;
export const isTypeScript = (path: string) => typescript.test(path) && !/\.d\.[mc]?ts$/.test(path);
export const compiledPath = (path: string) =>
  isTypeScript(path) ? path.replace(typescript, '.$1js') : path;

export class ModuleSyntaxError extends Error {
  constructor(
    message: string,
    readonly line: number,
    readonly column: number
  ) {
    super(message);
  }
}
function stripTypes(source: string) {
  try {
    return stripTypeScriptTypes(source);
  } catch {
    try {
      // Named, the source has its line and a caret under the column at the top of the stack.
      return stripTypeScriptTypes(source, { sourceUrl: 'module.ts' });
    } catch (cause) {
      const { message, stack = '' } = cause as Error;
      const [first = '', ...rest] = stack.split('\n');
      const caret = rest.find((line) => /^\s*\^+\s*$/.test(line)) ?? '^';
      const unsupported = /^TypeScript (.+) is not supported/.exec(message)?.[1];
      throw new ModuleSyntaxError(
        unsupported
          ? `不支持 TypeScript 的 ${unsupported}，请换成去掉类型后仍能运行的写法。`
          : `语法错误：${message}`,
        Number(/^module\.ts:(\d+)$/.exec(first)?.[1] ?? 1),
        caret.indexOf('^') + 1
      );
    }
  }
}

/** Drops the types and keeps every line and column where the author wrote it. */
export function compileModule(path: string, source: string, exists: (path: string) => boolean) {
  const code = isTypeScript(path) ? stripTypes(source) : source;
  let program;
  try {
    program = parse(code, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });
  } catch {
    return code;
  }
  const target = (specifier: string) => {
    if (!/^\.\.?\//.test(specifier)) return specifier;
    const absolute = posix.join(posix.dirname(path), specifier);
    if (exists(absolute)) return compiledPath(specifier);
    for (const extension of ['.ts', '.js', '/index.ts', '/index.js'])
      if (exists(absolute + extension)) return compiledPath(specifier + extension);
    return specifier;
  };
  const edits: { start: number; end: number; text: string }[] = [];
  for (const node of program.body as AnyNode[]) {
    if (
      node.type !== 'ImportDeclaration' &&
      node.type !== 'ExportAllDeclaration' &&
      node.type !== 'ExportNamedDeclaration'
    )
      continue;
    const from = node.source;
    if (typeof from?.value !== 'string') continue;
    const next = target(from.value);
    if (next !== from.value)
      edits.push({ start: from.start, end: from.end, text: JSON.stringify(next) });
  }
  return edits.reduceRight(
    (text, edit) => text.slice(0, edit.start) + edit.text + text.slice(edit.end),
    code
  );
}
