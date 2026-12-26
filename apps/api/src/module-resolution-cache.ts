import { existsSync, readFileSync } from 'node:fs';
import { registerHooks, type ModuleHooks, type ResolveFnOutput } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainThread } from 'node:worker_threads';

interface DirectoryScope {
  readonly nodeModules: string | null;
  readonly packageRoot: string | null;
}

const INSTALLED = Symbol.for('keeco.moduleResolutionCache');
const BARE_SPECIFIER = /^(?!\.|\/|\\|node:|file:|data:|#)/;

function packageNameOf(specifier: string): string | null {
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    return parts.length >= 2 ? parts[0] + '/' + parts[1] : null;
  }
  const slash = specifier.indexOf('/');
  return slash < 0 ? specifier : specifier.slice(0, slash);
}

/**
 * Caches successful bare-specifier resolutions for a process.
 *
 * Node resolves every import specifier from scratch. The same package is
 * imported from hundreds of files across one install, repeating package.json
 * reads and filesystem probes (about a third of the local backend's cold
 * import). A parent directory's resolution base only changes with its nearest
 * `node_modules` root, plus the importing package's own name for package
 * self-reference, so those two properties key a safe cache. Relative, builtin
 * and `#` imports are left untouched. Worker threads resolve their own small
 * graphs and are skipped.
 */
export function installModuleResolutionCache(): ModuleHooks | null {
  const target = globalThis as { [INSTALLED]?: boolean };
  if (target[INSTALLED] === true || !isMainThread) return null;
  target[INSTALLED] = true;

  const directoryScopes = new Map<string, DirectoryScope>();
  const packageNames = new Map<string, string | null>();
  const resolutions = new Map<string, ResolveFnOutput>();

  const scopeOfDirectory = (directory: string): DirectoryScope => {
    const cached = directoryScopes.get(directory);
    if (cached !== undefined) return cached;
    let nodeModules: string | null = null;
    let packageRoot: string | null = null;
    let current = directory;
    for (;;) {
      const ancestor = directoryScopes.get(current);
      if (ancestor !== undefined) {
        nodeModules ??= ancestor.nodeModules;
        packageRoot ??= ancestor.packageRoot;
        break;
      }
      if (nodeModules === null && existsSync(join(current, 'node_modules'))) nodeModules = current;
      if (packageRoot === null && existsSync(join(current, 'package.json'))) packageRoot = current;
      if (nodeModules !== null && packageRoot !== null) break;
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
    const scope = { nodeModules, packageRoot };
    directoryScopes.set(directory, scope);
    return scope;
  };

  const packageNameOfRoot = (root: string): string | null => {
    const cached = packageNames.get(root);
    if (cached !== undefined) return cached;
    let name: string | null = null;
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
      if (
        parsed &&
        typeof parsed === 'object' &&
        'name' in parsed &&
        typeof parsed.name === 'string'
      )
        name = parsed.name;
    } catch {
      // An unreadable package manifest gives no self-reference name; resolution itself still runs normally.
    }
    packageNames.set(root, name);
    return name;
  };

  const scopeKey = (parentURL: string, specifier: string): string | null => {
    let path: string;
    try {
      path = fileURLToPath(parentURL);
    } catch {
      return null;
    }
    const { nodeModules, packageRoot } = scopeOfDirectory(dirname(path));
    if (packageRoot !== null) {
      const self = packageNameOfRoot(packageRoot);
      if (self !== null && packageNameOf(specifier) === self) return 'package\0' + packageRoot;
    }
    return nodeModules === null ? null : 'node_modules\0' + nodeModules;
  };

  try {
    return registerHooks({
      resolve(specifier, context, nextResolve) {
        if (!BARE_SPECIFIER.test(specifier) || context.parentURL === undefined)
          return nextResolve(specifier, context);
        const base = scopeKey(context.parentURL, specifier);
        if (base === null) return nextResolve(specifier, context);
        const attributes =
          context.importAttributes && Object.keys(context.importAttributes).length > 0
            ? JSON.stringify(context.importAttributes)
            : '';
        const key =
          base + '\0' + context.conditions.join('\0') + '\0' + attributes + '\0' + specifier;
        const cached = resolutions.get(key);
        if (cached !== undefined) return { ...cached, shortCircuit: true };
        const resolved = nextResolve(specifier, context);
        resolutions.set(key, resolved);
        return resolved;
      }
    });
  } catch {
    // Resolution works without the cache; a preload that cannot register hooks must not block startup.
    return null;
  }
}
