import { posix } from 'node:path';
import ts from 'typescript';

interface DefinitionProject {
  config?: string;
  resolve(specifier: string, from: string): string | undefined;
}

// Use the bundled compiler's include/exclude semantics on just the caller. TypeScript
// exports this matcher at runtime but omits its type from the public declarations.
const { getRegularExpressionForWildcard } = ts as typeof ts & {
  getRegularExpressionForWildcard(
    specs: readonly string[] | undefined,
    base: string,
    usage: 'files' | 'exclude'
  ): string | undefined;
};

// A parent of the virtual workspace must not be clamped back to the workspace root.
const root = '/<workspace>/';

export function definitionProjects(
  path: string,
  files: readonly string[],
  read: (path: string) => string | undefined
): { projects: DefinitionProject[]; limited?: string } {
  const target = root + path;
  const listed = new Set(files);
  const local = (file: string) => {
    if (!file.startsWith(root)) return;
    const name = file.slice(root.length);
    if (listed.has(name)) return name;
  };
  // The compiler converts exceptions while reading extended configs into diagnostics.
  // Never interpret an interrupted host read as a missing configuration.
  let interrupted: { cause: unknown } | undefined;
  const host: ts.ParseConfigHost = {
    useCaseSensitiveFileNames: true,
    getCurrentDirectory: () => root,
    fileExists: (file) => local(file) !== undefined,
    readFile(file) {
      const name = local(file);
      if (name === undefined) return;
      try {
        return read(name);
      } catch (cause) {
        interrupted = { cause };
        throw cause;
      }
    },
    readDirectory(base, extensions, excludes, includes) {
      if (!extensions.some((ext) => target.endsWith(ext))) return [];
      const include = getRegularExpressionForWildcard(includes, base, 'files');
      if (!include || !new RegExp(include).test(target)) return [];
      const exclude = getRegularExpressionForWildcard(excludes, base, 'exclude');
      return exclude && new RegExp(exclude).test(target) ? [] : [target];
    }
  };
  function project(options: ts.CompilerOptions, config?: string): DefinitionProject {
    return {
      ...(config ? { config } : {}),
      resolve(specifier, from) {
        if (!listed.has(from) || /^(?:\/|[\w+.-]+:)/.test(specifier) || specifier.includes('\\'))
          return;
        const relative = /^\.{1,2}(?:\/|$)/.test(specifier);
        if (relative && /^\.\.(?:\/|$)/.test(posix.join(posix.dirname(from), specifier))) return;
        if (!relative && !options.paths && !options.baseUrl) return;
        const { resolvedModule } = ts.resolveModuleName(specifier, root + from, options, host);
        if (interrupted) throw interrupted.cause;
        return resolvedModule && local(resolvedModule.resolvedFileName);
      }
    };
  }

  const configs = files.filter((file) => /(?:^|\/)[tj]sconfig(?:\.[^/]+)?\.json$/.test(file));
  const extended = new Map<string, ts.ExtendedConfigCacheEntry>();
  const explicit: DefinitionProject[] = [];
  const implicit: DefinitionProject[] = [];
  let limited: string | undefined;
  for (const ancestor of [true, false]) {
    for (const config of configs) {
      const base = posix.dirname(root + config);
      if (target.startsWith(base + '/') !== ancestor) continue;
      const source = read(config);
      const json = source !== undefined && ts.parseConfigFileTextToJson(root + config, source);
      if (!json || json.error || !json.config) {
        if (ancestor) limited = '调用文件所在目录的编译配置无法读取或解析。';
        continue;
      }
      const parsed = ts.parseJsonConfigFileContent(
        json.config,
        host,
        base,
        {},
        root + config,
        undefined,
        undefined,
        extended
      );
      if (interrupted) throw interrupted.cause;
      if (!parsed.fileNames.includes(target)) continue;
      if (parsed.errors.length) {
        limited = '匹配的编译配置无效或依赖的配置不可用。';
        continue;
      }
      const matches = parsed.raw.files || parsed.raw.include ? explicit : implicit;
      matches.push(project(parsed.options, config));
    }
    if (explicit.length) break;
  }
  const projects = explicit.length
    ? explicit
    : implicit.filter((p) => !extended.has(root + p.config));
  if (!projects.length)
    projects.push(project({ moduleResolution: ts.ModuleResolutionKind.Bundler }));
  return { projects, ...(limited ? { limited } : {}) };
}
