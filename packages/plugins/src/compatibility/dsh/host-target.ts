import { createHash } from 'node:crypto';
import ts from 'typescript';
import { posix } from 'node:path';
import { applyEntryPatches, type PatchOptions } from '@keeco/cordis-plugin-include/portable';
import { parseManifest } from '@keeco/imports/manifest';
import { satisfies, valid, validRange } from 'semver';
import {
  parsePluginPackageMetadata,
  pluginPackageNameSchema,
  pluginPackagePathSchema,
  type PluginCompatibilityFinding,
  type PluginTargetHost
} from '@keeco/contracts';
import { registeredTool, portableDeclaration, assignToolOwners } from './tool-contract.js';
import { parseBundlePatch, readBundleDeclaration } from '@keeco/harness/bundle-patch';

export const DSH_ADAPTER_VERSION = 'keeco-dsh-host/2';
export const DSH_CONTRACT_VERSION = '0.2.2-rc.3';
/** This is an import contract table, never an upstream runtime dependency. */
const contracts = [
  {
    dsh: '@deepseek-ai/cordis',
    keeco: '@keeco/cordis',
    dshVersion: '4.1.0',
    exports: ['Context', 'Service']
  },
  {
    dsh: '@deepseek-ai/dsh-tools',
    keeco: '@keeco/harness/runtime/tools',
    dshVersion: DSH_CONTRACT_VERSION,
    exports: ['defineTool']
  }
] as const;

export interface HostTargetInput {
  readonly files: readonly { path: string; content: Uint8Array }[];
  readonly target: PluginTargetHost;
  /** Adapted bytes get a different coordinate from the source release. */
  readonly name: string;
  readonly version: string;
}
export interface HostTargetResult {
  readonly files: readonly { path: string; content: Uint8Array }[];
  readonly findings: readonly PluginCompatibilityFinding[];
  readonly sourceDigest: string;
  readonly targetDigest: string | null;
  readonly adapterVersion: string;
}
export function pluginTargetDigest(
  files: readonly { path: string; content: Uint8Array }[]
): string {
  return `sha256:${createHash('sha256')
    .update(
      JSON.stringify(
        [...files]
          .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
          .map((file) => [file.path, createHash('sha256').update(file.content).digest('hex')])
      )
    )
    .digest('hex')}`;
}

export function dshTargetPath(input: HostTargetInput) {
  const yaml = input.target === 'dsh' && input.files.find((f) => f.path === 'keeco.yaml');
  if (!yaml) return undefined;
  const parsed = parseManifest(new TextDecoder('utf-8', { fatal: true }).decode(yaml.content));
  return parsed.resources.get(parsed.root)?.spec.targets?.dsh?.path;
}

/** Build a separate target without evaluating source code or installing either host kernel.
 * Only the contracts below are portable. An unrecognized host dependency is a porting task. */
export function buildHostPluginTarget(input: HostTargetInput): HostTargetResult {
  pluginPackageNameSchema.parse(input.name);
  if (!/^\d/.test(input.version) || valid(input.version) === null)
    throw new Error('目标需要精确的 SemVer 版本。');
  const source = new Map<string, Uint8Array>();
  for (const file of input.files) {
    if (pluginPackagePathSchema.parse(file.path) !== file.path || source.has(file.path))
      throw new Error('目标输入包含重复或未规范化的路径。');
    if (file.path === 'node_modules' || file.path.startsWith('node_modules/'))
      throw new Error('目标输入不能包含内嵌依赖。');
    source.set(file.path, Uint8Array.from(file.content));
  }
  const manifestBytes = source.get('package.json');
  if (!manifestBytes) throw new Error('目标输入缺少 package.json。');
  const manifest = JSON.parse(
    new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes)
  ) as Record<string, unknown>;
  const metadata = parsePluginPackageMetadata(manifest);
  if (!metadata.name || !metadata.version || !metadata.runtime?.bundle)
    throw new Error('目标输入需要带名称和版本的 Bundle。');
  if (metadata.format === input.target) throw Error('源 Bundle 的目标已是 ' + input.target);
  const sourceName = metadata.packageKey ?? metadata.name;
  if (metadata.name === input.name || sourceName === input.name)
    throw new Error('适配目标必须使用不同的包坐标。');
  const path = dshTargetPath(input);
  if (path) {
    const prefix = path + '/';
    const files = input.files
      .filter((f) => f.path.startsWith(prefix))
      .map((f) => ({ ...f, path: f.path.slice(prefix.length) }));
    if (!files.some((f) => f.path === 'package.json') || files.some((f) => f.path === 'keeco.yaml'))
      throw Error('预期在 ' + path + ' 下存在自包含的已编译目标包。');
    const nested = buildHostPluginTarget({ ...input, files });
    const sourceDigest = pluginTargetDigest(input.files);
    if (!nested.targetDigest) return { ...nested, sourceDigest };
    const targetFiles = nested.files.map((f) => {
      if (f.path !== 'package.json') return f;
      const pkg = JSON.parse(new TextDecoder().decode(f.content));
      pkg.keecoTarget.source = {
        name: metadata.packageKey,
        version: metadata.version,
        digest: sourceDigest
      };
      pkg.keecoTarget.path = path;
      return { path: f.path, content: Buffer.from(JSON.stringify(pkg, null, 2) + '\n') };
    });
    return {
      ...nested,
      files: targetFiles,
      sourceDigest,
      targetDigest: pluginTargetDigest(targetFiles)
    };
  }
  const findings: PluginCompatibilityFinding[] = [];
  const refuse = (path: string, code: string, message: string) =>
    findings.push({ path, code, message, severity: 'error' });
  const engines = manifest['engines'] as Record<string, unknown> | undefined;
  if (
    engines?.['dsh'] !== undefined &&
    (typeof engines['dsh'] !== 'string' ||
      !validRange(engines['dsh']) ||
      !satisfies(DSH_CONTRACT_VERSION, engines['dsh'], { includePrerelease: true }))
  )
    refuse(
      'package.json/engines/dsh',
      'host-version-incompatible',
      'The declared DSH version range does not include the tested adapter contract'
    );
  let declared: ReturnType<typeof readBundleDeclaration>;
  try {
    declared = readBundleDeclaration(metadata, (path) => source.get(path));
  } catch (error) {
    refuse('package.json', 'patch-needs-port', String(error));
  }
  const output = new Map(source);
  output.delete('keeco.yaml');
  const registrations: { path: string; tool: ReturnType<typeof registeredTool> }[] = [];
  const localImports = new Map<string, Set<string>>();
  const patchesForOwners: PatchOptions[] = [];
  const requiredServices = new Map<string, string>();
  const providedServices = new Set(['tools']);
  const usedPeers = new Map<string, string>();
  const targetPrefix = input.target === 'keeco' ? '@deepseek-ai/' : '@keeco/';
  const mapSpecifier = (specifier: string, path: string, imports?: readonly string[]) => {
    if (specifier === sourceName || specifier.startsWith(`${sourceName}/`))
      return input.name + specifier.slice(sourceName.length);
    const contract = contracts.find(
      (item) => item[input.target === 'keeco' ? 'dsh' : 'keeco'] === specifier
    );
    if (contract) {
      if (
        !imports ||
        imports.some((name) => !(contract.exports as readonly string[]).includes(name))
      )
        refuse(
          path,
          'host-api-unsupported',
          `Unsupported import from ${specifier}; supported exports: ${contract.exports.join(', ')}`
        );
      const destination = contract[input.target];
      const peer =
        input.target === 'keeco' && destination.startsWith('@keeco/harness/')
          ? '@keeco/harness'
          : destination;
      usedPeers.set(peer, input.target === 'keeco' ? '0.1.0' : contract.dshVersion);
      return destination;
    }
    if (specifier.startsWith(targetPrefix))
      refuse(path, 'host-service-needs-port', `No tested host contract for ${specifier}`);
    return specifier;
  };
  if (metadata.runtime.bundle.platforms?.length)
    refuse(
      'package.json',
      'host-platform-needs-port',
      'DSH operating systems and KeeCo host platforms require an explicit target mapping'
    );
  if (metadata.runtime.bundle.browserPages || metadata.runtime.bundle.browserReads)
    refuse(
      'package.json',
      'host-service-needs-port',
      'Browser resource contracts require an explicit host target'
    );
  if (metadata.runtime.client)
    refuse(
      'package.json',
      'client-target-required',
      'This artifact requires the Client adapter in addition to its Host target'
    );
  if (metadata.runtime.profile)
    refuse(
      'package.json',
      'profile-target-required',
      'Export selected Bundle targets before exporting their Profile'
    );

  for (const [path, bytes] of source) {
    if (!/\.(?:[cm]?js|[cm]?ts)$/.test(path) || path.endsWith('.d.ts')) continue;
    const code = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const file = ts.createSourceFile(
      path,
      code,
      ts.ScriptTarget.Latest,
      true,
      /\.[cm]?ts$/.test(path) ? ts.ScriptKind.TS : ts.ScriptKind.JS
    );
    const edits: { start: number; end: number; text: string }[] = [];
    const replace = (node: ts.StringLiteralLike, names?: readonly string[]) => {
      if (node.text.startsWith('./') || node.text.startsWith('../')) {
        const imports = localImports.get(path) ?? new Set<string>();
        imports.add(posix.normalize(posix.join(posix.dirname(path), node.text)));
        localImports.set(path, imports);
      }
      const mapped = mapSpecifier(node.text, path, names);
      if (mapped !== node.text)
        edits.push({ start: node.getStart(file), end: node.end, text: JSON.stringify(mapped) });
    };
    const walk = (node: ts.Node): void => {
      // An ESM package can require a host service without importing its implementation.
      const variable =
        ts.isVariableDeclaration(node) &&
        ts.isVariableStatement(node.parent.parent) &&
        node.parent.parent.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      const property =
        ts.isPropertyAssignment(node) &&
        node.parent.properties.some(
          (p) => p.name && ts.isIdentifier(p.name) && p.name.text === 'apply'
        );
      const staticField =
        ts.isPropertyDeclaration(node) &&
        node.modifiers?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword);
      if ((variable || property || staticField) && ts.isIdentifier(node.name) && node.initializer) {
        if (node.name.text === 'inject') {
          const value = node.initializer;
          const names = ts.isArrayLiteralExpression(value)
            ? value.elements.map((element) =>
                ts.isStringLiteralLike(element) ? element.text : undefined
              )
            : ts.isObjectLiteralExpression(value)
              ? value.properties.map((p) =>
                  p.name && (ts.isStringLiteralLike(p.name) || ts.isIdentifier(p.name))
                    ? p.name.text
                    : undefined
                )
              : [undefined];
          for (const name of names) {
            if (name) requiredServices.set(name, path);
            else
              refuse(
                path,
                'host-service-needs-port',
                'Dynamic Cordis inject requires an explicit target binding'
              );
          }
        }
        if (staticField && node.name.text === 'provide' && ts.isStringLiteralLike(node.initializer))
          providedServices.add(node.initializer.text);
      }
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'provide' &&
        node.arguments[0] &&
        ts.isStringLiteralLike(node.arguments[0])
      )
        providedServices.add(node.arguments[0].text);
      if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
        if (!node.importClause?.isTypeOnly) {
          const clause = node.importClause;
          const names =
            clause?.namedBindings && ts.isNamedImports(clause.namedBindings)
              ? clause.namedBindings.elements
                  .filter((item) => !item.isTypeOnly)
                  .map((item) => (item.propertyName ?? item.name).text)
              : undefined;
          replace(node.moduleSpecifier, clause?.name ? ['default', ...(names ?? [])] : names);
          if (['module', 'node:module', 'vm', 'node:vm'].includes(node.moduleSpecifier.text))
            refuse(
              path,
              'dynamic-host-resolution',
              'Host target cannot introduce an independent module resolver or evaluator'
            );
        }
      } else if (
        ts.isExportDeclaration(node) &&
        node.moduleSpecifier &&
        ts.isStringLiteralLike(node.moduleSpecifier) &&
        !node.isTypeOnly
      ) {
        replace(
          node.moduleSpecifier,
          node.exportClause && ts.isNamedExports(node.exportClause)
            ? node.exportClause.elements.map((item) => (item.propertyName ?? item.name).text)
            : undefined
        );
      } else if (ts.isCallExpression(node)) {
        const method = node.expression;
        const bound =
          ts.isPropertyAccessExpression(method) &&
          method.name.text === 'bind' &&
          ts.isPropertyAccessExpression(method.expression) &&
          method.expression.name.text === 'tools';
        if (bound && input.target === 'dsh') {
          const [id, handler] = node.arguments;
          const operation =
            id &&
            ts.isStringLiteralLike(id) &&
            declared?.capabilities.find((t) => t.id === id.text);
          if (
            !operation ||
            operation.kind !== 'tool' ||
            operation.permissions.length ||
            node.arguments.length !== 2 ||
            !handler
          )
            refuse(
              path,
              'tool-contract-needs-port',
              'Tool binding requires a literal id and a portable declared contract'
            );
          else {
            registrations.push({ path, tool: operation });
            const properties = Object.entries({
              name: operation.id,
              description: operation.description,
              parameters: operation.input,
              sideEffect: operation.effect
            }).map(([key, value]) => key + ':' + JSON.stringify(value));
            const render =
              "render: (_args,value) => [{type:'text',text:typeof value === 'string' ? value : JSON.stringify(value)}]";
            edits.push(
              { start: method.name.getStart(file), end: method.name.end, text: 'register' },
              {
                start: id.getStart(file),
                end: handler.getStart(file),
                text:
                  '{' +
                  properties.join(',') +
                  ',output:{schema:' +
                  JSON.stringify(operation.output) +
                  ',' +
                  render +
                  '},execute:('
              },
              { start: handler.end, end: handler.end, text: ').bind(undefined)}' }
            );
          }
        }

        if (
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === 'register' &&
          ts.isPropertyAccessExpression(node.expression.expression) &&
          node.expression.expression.name.text === 'tools' &&
          node.arguments.length === 1
        ) {
          try {
            registrations.push({ path, tool: registeredTool(node, file, metadata.version!) });
          } catch (error) {
            refuse(path, 'tool-contract-needs-port', String(error));
          }
        }
        if (
          ts.isPropertyAccessExpression(node.expression) &&
          ts.isPropertyAccessExpression(node.expression.expression) &&
          node.expression.expression.name.text === 'tools' &&
          node.expression.name.text !== 'register' &&
          !(bound && input.target === 'dsh')
        )
          refuse(
            path,
            'tool-service-method-unsupported',
            'Only tool registration is covered by Host contract 1'
          );
        if (
          node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) &&
            ['require', 'eval', 'Function'].includes(node.expression.text))
        ) {
          // Static ESM imports have a reviewable closed contract. Dynamic host
          // lookup and CJS require need an explicit additional adapter.
          refuse(
            path,
            'dynamic-host-resolution',
            'Use static ESM imports for this target contract'
          );
        }
        if (
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === 'register' &&
          ts.isPropertyAccessExpression(node.expression.expression) &&
          node.expression.expression.name.text === 'tools' &&
          node.arguments.length !== 1
        )
          refuse(
            path,
            'tool-registration-options',
            'Conditional DSH tool registration is not covered by Host contract 1'
          );
      } else if (
        ts.isNewExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'Function'
      ) {
        refuse(
          path,
          'dynamic-host-resolution',
          'Generated module code is not covered by this target contract'
        );
      }
      ts.forEachChild(node, walk);
    };
    walk(file);
    let transformed = code;
    for (const edit of edits.sort((a, b) => b.start - a.start))
      transformed = transformed.slice(0, edit.start) + edit.text + transformed.slice(edit.end);
    // Strip TypeScript declarations without evaluating plugins or their build scripts.
    if (/\.[cm]?ts$/.test(path)) {
      refuse(
        path,
        'build-required',
        'Publish JavaScript before target adaptation; source build approval is separate'
      );
      continue;
    }
    output.set(path, Buffer.from(transformed));
  }

  for (const [service, path] of requiredServices)
    if (!providedServices.has(service))
      refuse(
        path,
        'host-service-needs-port',
        'No target binding for required Cordis service: ' + service
      );

  for (const path of metadata.runtime.bundle.patch) {
    const bytes = source.get(path);
    if (!bytes) {
      refuse(path, 'missing-patch', 'Declared Bundle patch is missing');
      continue;
    }
    try {
      const { patches } = parseBundlePatch(new TextDecoder().decode(bytes), path, false);
      const visit = (value: unknown) => {
        if (!value || typeof value !== 'object') return;
        if (Array.isArray(value)) {
          value.forEach(visit);
          return;
        }
        const row = value as Record<string, unknown>;
        if (typeof row.name === 'string') row.name = mapSpecifier(row.name, path);
        if (Array.isArray(row.insert)) visit(row.insert);
        if (row.group === true && Array.isArray(row.config)) visit(row.config);
      };
      patchesForOwners.push(...structuredClone(patches));
      visit(patches);
      const rows = patches;
      output.set(path, Buffer.from(JSON.stringify(rows, null, 2) + '\n'));
    } catch (error) {
      refuse(
        path,
        'patch-needs-port',
        error instanceof Error ? error.message : 'Invalid Bundle patch'
      );
    }
  }

  let contract;
  try {
    const paths = metadata.runtime.bundle.patch;
    const first = paths[0];
    if (!first || !output.has(first)) throw Error('Bundle requires a patch');
    const provenance = manifest.keecoTarget as Record<string, unknown> | undefined;
    const entries = applyEntryPatches([], patchesForOwners, () => {});
    const tools = assignToolOwners(registrations, entries, manifest, metadata.name, localImports);
    contract = portableDeclaration(
      declared ?? (input.target === 'keeco' ? provenance?.portableDeclaration : undefined),
      tools,
      sourceName,
      manifest.description
    );
    const rows = JSON.parse(new TextDecoder().decode(output.get(first)));
    output.set(first, Buffer.from(JSON.stringify([{ keeco: contract }, ...rows], null, 2) + '\n'));
    contract = readBundleDeclaration(metadata, (path) => output.get(path));
    if (input.target === 'dsh')
      output.set(first, Buffer.from(JSON.stringify(rows, null, 2) + '\n'));
  } catch (error) {
    refuse(
      'package.json',
      'tool-contract-needs-port',
      error instanceof Error ? error.message : String(error)
    );
  }

  // Host packages are peers supplied by the selected host, never bundled implementations.
  const dependencies: Record<string, unknown> = {};
  const optionalDependencies: Record<string, unknown> = {};
  const peers: Record<string, unknown> = {};
  for (const [field, destination] of [
    ['dependencies', dependencies],
    ['peerDependencies', peers],
    ['optionalDependencies', optionalDependencies]
  ] as const) {
    const values = manifest[field];
    if (values === undefined) continue;
    if (!values || typeof values !== 'object' || Array.isArray(values))
      throw new Error(`字段 ${field} 无效。`);
    for (const [name, range] of Object.entries(values)) {
      const contract = contracts.find(
        (item) =>
          item[input.target === 'keeco' ? 'dsh' : 'keeco'] === name ||
          (input.target === 'dsh' && name === '@keeco/harness' && item.keeco.startsWith(`${name}/`))
      );
      if (contract) {
        const testedVersion = input.target === 'keeco' ? contract.dshVersion : '0.1.0';
        if (
          typeof range !== 'string' ||
          !validRange(range) ||
          !satisfies(testedVersion, range, { includePrerelease: true })
        )
          refuse(
            `package.json/${field}/${name}`,
            'host-version-incompatible',
            `The declared range does not include tested ${name}@${testedVersion}`
          );
        const destination = contract[input.target];
        usedPeers.set(
          input.target === 'keeco' && destination.startsWith('@keeco/harness/')
            ? '@keeco/harness'
            : destination,
          input.target === 'keeco' ? '0.1.0' : contract.dshVersion
        );
        continue;
      }
      if (name.startsWith(targetPrefix))
        refuse(
          `package.json/${field}/${name}`,
          'host-dependency-needs-port',
          `No target dependency contract for ${name}`
        );
      else destination[name] = range;
    }
  }
  Object.assign(peers, Object.fromEntries(usedPeers));
  const target: Record<string, unknown> = {
    ...manifest,
    name: input.name,
    version: input.version,
    dependencies,
    optionalDependencies,
    peerDependencies: peers
  };
  delete target['scripts'];
  delete target['devDependencies'];
  delete target['peerDependenciesMeta'];
  delete target['dsh'];
  delete target['keeco'];
  if (engines || input.target === 'dsh') {
    const targetEngines = { ...engines };
    if (input.target === 'keeco') delete targetEngines['dsh'];
    else targetEngines['dsh'] = DSH_CONTRACT_VERSION;
    target['engines'] = targetEngines;
  }
  const { entry, ...bundle } = metadata.runtime.bundle;
  if (entry) {
    const exports = manifest.exports as Record<string, unknown>;
    target.exports = Object.fromEntries(
      Object.entries(exports)
        .filter(([key]) => key === entry || key.startsWith(entry + '/'))
        .map(([key, value]) => ['.' + key.slice(entry.length), value])
    );
  }
  if (input.target === 'keeco') target['keeco'] = { runtime: { ...metadata.runtime, bundle } };
  else target['dsh'] = { bundle };
  const sourceDigest = pluginTargetDigest(input.files);
  target['keecoTarget'] = {
    adapterVersion: DSH_ADAPTER_VERSION,
    contractVersion: DSH_CONTRACT_VERSION,
    source: { name: metadata.name, version: metadata.version, digest: sourceDigest },
    ...(input.target === 'dsh' ? { portableDeclaration: contract } : {}),
    target: input.target
  };
  output.set('package.json', Buffer.from(JSON.stringify(target, null, 2) + '\n'));
  const files = [...output].map(([path, content]) => ({ path, content }));
  return {
    files: findings.length ? [] : files,
    findings,
    sourceDigest,
    targetDigest: findings.length ? null : pluginTargetDigest(files),
    adapterVersion: DSH_ADAPTER_VERSION
  };
}
