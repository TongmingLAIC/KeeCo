import { posix } from 'node:path';
import {
  LineCounter,
  isMap,
  isNode,
  isScalar,
  isSeq,
  parseAllDocuments,
  stringify,
  type Document
} from 'yaml';
import { parsePluginPackageMetadata, releasePluginDeclaration } from '@keeco/contracts';
import { assembleManifestPackage } from '@keeco/imports/manifest-assembly';
import { importManifestPackage } from '@keeco/imports';
import { parseAgentSkill } from '@keeco/imports/agent-skill';
import { readCases, type OperationCase } from './cases.js';
import { packDependencies, type DependencyPackage } from './dependencies.js';
import { textOf, type ProjectFile, type ProjectProblem } from './problems.js';
import { isObject, readSchema, validateSchema, type JsonSchema } from './schema.js';
import { checkPluginSource } from './source.js';
import { compileModule, compiledPath, isTypeScript, ModuleSyntaxError } from './typescript.js';

export interface OperationContract {
  id: string;
  title: string;
  description: string;
  effect: 'none' | 'idempotent' | 'external-unknown';
  input: JsonSchema;
  output: JsonSchema;
  line?: number;
}
export interface ProjectModule {
  id: string;
  /** What the module resolver of the package is asked for. */
  name: string;
  config: unknown;
}
export interface CapabilityProject {
  name: string;
  title: string;
  description: string;
  version: string;
  packageName: string;
  operations: OperationContract[];
  skills: { name: string; description: string; path: string }[];
  /** Origins the code may reach once the owner agrees. */
  network: string[];
  cases: OperationCase[];
  modules: ProjectModule[];
  /** The package the host installs. */
  files: ProjectFile[];
  supply: ReturnType<typeof importManifestPackage>['supply'];
  /** From a path in the package to the file the author wrote. */
  sources: ReadonlyMap<string, string>;
}
export interface CompiledProject {
  /** Null when the project cannot run at all. */
  project: CapabilityProject | null;
  problems: ProjectProblem[];
}

/** What an isolated release may ask of its host. */
export const isolatedCapabilities = ['tools'] as const;
const hostPackages: readonly string[] = [];

const encoded = (text: string) => new TextEncoder().encode(text);
const messageOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

const skillMessage = (message: string, directory: string) =>
  message.startsWith('技能名称')
    ? `SKILL.md 的 name 需要与文件夹同名（${directory}），使用小写字母、数字和短横线。`
    : message.startsWith('技能描述无效')
      ? 'SKILL.md 缺少 description，或超过 1024 个字。助手靠它判断什么时候使用这个技能。'
      : message.startsWith('SKILL.md 需要 YAML frontmatter')
        ? 'SKILL.md 开头需要一段用 --- 包住的 name 和 description。'
        : message;

const reasons: [RegExp, string][] = [
  [/^False boolean schema\.$/, '不认识的字段'],
  [/^String does not match pattern\.$/, '格式不正确'],
  [/^String is too short/, '内容太短'],
  [/^String is too long/, '内容太长'],
  [/^Instance does not have required property "(.+)"\.$/, '缺少 $1'],
  [/^Instance type "(.+)" is invalid\. Expected "(.+)"\.$/, '类型是 $1，需要 $2'],
  [/^Instance does not match any of/, '不是允许的取值']
];
/** Reads `document 1#/spec/x — reason` and `Plugin/name.spec.x — reason`, as the parser reports them. */
function manifestIssue(text: string, operations: readonly string[]) {
  const [, location = '', reason = text] = /^(.*?) — ([\s\S]*)$/.exec(text) ?? [];
  const pointer = /^document \d+#\/(.*)$/.exec(location)?.[1];
  const dotted = /\.((?:metadata|spec)(?:\.|$).*)$/.exec(location)?.[1] ?? '';
  // An operation id contains dots of its own.
  const operation = operations.find((id) => `${dotted}.`.startsWith(`spec.operations.${id}.`));
  const keys =
    pointer !== undefined
      ? pointer.split('/').map((key) => key.replace(/~1/g, '/').replace(/~0/g, '~'))
      : operation
        ? [
            'spec',
            'operations',
            operation,
            ...dotted.slice(`spec.operations.${operation}.`.length).split('.')
          ].filter(Boolean)
        : dotted.split(/[.[\]]+/).filter(Boolean);
  const [pattern, copy] = reasons.find(([known]) => known.test(reason)) ?? [];
  const shown = pattern ? reason.replace(new RegExp(`${pattern.source}.*`), copy!) : reason;
  return { keys, message: keys.length ? `${keys.join('.')}：${shown}` : text };
}

/** Where a manifest path sits in the author's file; the nearest field that exists answers. */
function lineOf(document: Document | undefined, lines: LineCounter, keys: readonly string[]) {
  let node: unknown = document?.contents;
  let start = isNode(node) ? node.range?.[0] : undefined;
  for (const key of keys) {
    let next: unknown;
    if (isMap(node)) {
      const pair = node.items.find(
        ({ key: name }) => isScalar(name) && String(name.value).replace(/\?$/, '') === key
      );
      if (!pair) break;
      if (isNode(pair.key)) start = pair.key.range?.[0];
      next = pair.value;
    } else if (isSeq(node)) {
      next = node.items[Number(key)];
      if (isNode(next)) start = next.range?.[0];
    } else break;
    node = next;
  }
  return start === undefined ? undefined : lines.linePos(start).line;
}

export function networkOrigin(value: unknown): string {
  const url = typeof value === 'string' && URL.canParse(value) ? new URL(value) : null;
  const local = url?.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
  if (
    !url ||
    (url.protocol !== 'https:' && !local) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw new Error('请填写网站来源，例如 https://example.com，不含账号、路径或参数。');
  return url.origin;
}

/** The files of a project that never reach the package. */
const authorOnly = (path: string) =>
  /^tests\//.test(path) ||
  path.split('/').some((part) => part.startsWith('.')) ||
  /(?:^|\/)(?:package-lock\.json|tsconfig(?:\.\w+)?\.json)$/.test(path) ||
  /\.d\.[mc]?ts$/.test(path);

/**
 * Reads a project folder. The author writes `keeco.yaml`, code and skills; everything that follows
 * from them is derived here, and what the author wrote themselves is kept.
 */
export function compileProject(
  files: readonly ProjectFile[],
  dependencies: readonly DependencyPackage[] = []
): CompiledProject {
  const problems: ProjectProblem[] = [];
  const byPath = new Map(files.map((file) => [file.path, file]));
  const fail = (problem: Omit<ProjectProblem, 'severity'>): CompiledProject => ({
    project: null,
    problems: [...problems, { severity: 'error', ...problem }]
  });
  const manifestFile = byPath.get('keeco.yaml');
  if (!manifestFile)
    return fail({
      code: 'manifest_missing',
      subject: 'keeco.yaml',
      message: '项目根目录缺少 keeco.yaml。'
    });

  const lines = new LineCounter();
  const documents = parseAllDocuments(textOf(manifestFile), { lineCounter: lines }) as Document[];
  for (const document of documents)
    for (const error of document.errors)
      return fail({
        code: 'manifest_syntax',
        subject: 'keeco.yaml',
        message: error.message.split('\n')[0]!,
        path: 'keeco.yaml',
        line: error.linePos?.[0].line ?? 1
      });
  const resources = documents.map((document) => document.toJS() as unknown);
  const rootIndex = resources.findIndex((entry) => isObject(entry) && entry['kind'] === 'Plugin');
  const root = resources[rootIndex];
  if (!isObject(root))
    return fail({
      code: 'manifest_invalid',
      subject: 'keeco.yaml',
      message: 'keeco.yaml 需要一份 kind: Plugin 的声明。',
      path: 'keeco.yaml',
      line: 1
    });
  const document = documents[rootIndex];
  const at = (...keys: string[]) => {
    const line = lineOf(document, lines, keys);
    return { path: 'keeco.yaml', ...(line === undefined ? {} : { line }) };
  };
  root['apiVersion'] ??= 'keeco.dev/v1alpha1';
  const metadata = isObject(root['metadata']) ? root['metadata'] : {};
  const spec = isObject(root['spec'])
    ? root['spec']
    : (root['spec'] = {} as Record<string, unknown>);
  const name = metadata['name'];
  if (typeof name !== 'string' || !name)
    return fail({
      code: 'manifest_invalid',
      subject: 'metadata.name',
      message: '请在 metadata.name 填写项目名称，使用小写英文、数字和短横线。',
      ...at('metadata')
    });
  const version = String((metadata['version'] ??= '0.1.0'));

  let network: string[] = [];
  try {
    if (spec['network'] !== undefined && !Array.isArray(spec['network']))
      throw new Error('spec.network 需要填写网站来源列表。');
    network = [
      ...new Set((Array.isArray(spec['network']) ? spec['network'] : []).map(networkOrigin))
    ];
  } catch (cause) {
    problems.push({
      severity: 'error',
      code: 'network_invalid',
      subject: 'spec.network',
      message: messageOf(cause),
      ...at('spec', 'network')
    });
  }
  if (network.length) spec['network'] = network;
  else delete spec['network'];

  const written = new Map<string, Uint8Array>();
  const sources = new Map<string, string>();
  for (const file of files) {
    if (authorOnly(file.path) || file.path === 'keeco.yaml') continue;
    const path = compiledPath(file.path);
    if (sources.has(path))
      return fail({
        code: 'source_conflict',
        subject: path,
        path: file.path,
        message: `${file.path} 和 ${sources.get(path)} 会生成同一个文件，请只保留一份。`
      });
    sources.set(path, file.path);
    if (!isTypeScript(file.path) && !/\.[mc]?js$/.test(path)) {
      written.set(path, file.content);
      continue;
    }
    try {
      written.set(
        path,
        encoded(compileModule(file.path, textOf(file), (candidate) => byPath.has(candidate)))
      );
    } catch (cause) {
      if (!(cause instanceof ModuleSyntaxError)) throw cause;
      problems.push({
        severity: 'error',
        code: 'syntax',
        subject: file.path,
        message: cause.message,
        path: file.path,
        line: cause.line,
        column: cause.column
      });
    }
  }

  const main = ['index.js', 'index.mjs'].find((path) => written.has(path));
  if (!written.has('package.json') && main)
    written.set(
      'package.json',
      encoded(`${JSON.stringify({ name, version, type: 'module', main }, null, 2)}\n`)
    );
  let packageName = name;
  let packageVersion = version;
  let externalPatches = false;
  if (written.has('package.json'))
    try {
      const manifest = JSON.parse(new TextDecoder().decode(written.get('package.json'))) as {
        name?: unknown;
        version?: unknown;
      };
      if (typeof manifest.name === 'string') packageName = manifest.name;
      externalPatches = !!parsePluginPackageMetadata(manifest).runtime?.bundle?.patch?.length;
      if (typeof manifest.version === 'string') packageVersion = manifest.version;
      else
        written.set(
          'package.json',
          encoded(`${JSON.stringify({ ...manifest, version }, null, 2)}\n`)
        );
    } catch (cause) {
      return fail({
        code: 'package_invalid',
        subject: 'package.json',
        message: messageOf(cause),
        path: 'package.json',
        line: 1
      });
    }
  const operations = isObject(spec['operations']) ? spec['operations'] : {};
  if (
    !externalPatches &&
    !spec['patches'] &&
    written.has('package.json') &&
    (main || Object.keys(operations).length)
  )
    spec['patches'] = { insert: [{ id: name, name: packageName }] };
  const inserted = isObject(spec['patches']) ? spec['patches']['insert'] : undefined;
  const entry =
    Array.isArray(inserted) && inserted.length === 1 && isObject(inserted[0])
      ? inserted[0]['id']
      : undefined;
  for (const [id, operation] of Object.entries(operations)) {
    if (!isObject(operation)) continue;
    operation['kind'] ??= 'tool';
    operation['version'] ??= '1.0.0';
    operation['title'] ??= id;
    operation['effect'] ??= 'none';
    if (entry !== undefined) operation['entry'] ??= entry;
    if (typeof operation['description'] !== 'string')
      problems.push({
        severity: 'error',
        code: 'description_missing',
        subject: id,
        message: `操作 ${id} 缺少说明。助手靠 description 判断什么时候使用它。`,
        ...at('spec', 'operations', id)
      });
    operation['description'] ??= String(operation['title']);
    for (const side of ['input', 'output'] as const)
      try {
        const schema = readSchema(operation[side] ?? {}, side);
        if (typeof schema['$ref'] === 'string') continue;
        const path = `contract/${id.replace(/[^\w.-]/g, '-')}.${side}.json`;
        written.set(path, encoded(`${JSON.stringify(schema, null, 2)}\n`));
        operation[side] = { $ref: path };
      } catch (cause) {
        return fail({
          code: 'schema_invalid',
          subject: id,
          message: `操作 ${id} 的 ${messageOf(cause)}`,
          ...at('spec', 'operations', id, side)
        });
      }
  }

  // A skill names and describes itself; the manifest only has to know that it is there.
  const contains = isObject(spec['contains']) ? spec['contains'] : {};
  const declaredSkills = new Set(
    resources.flatMap((entry) =>
      isObject(entry) && entry['kind'] === 'Skill' && isObject(entry['spec'])
        ? [String(entry['spec']['path'])]
        : []
    )
  );
  const skills: CapabilityProject['skills'] = [];
  const found: string[] = [];
  for (const path of written.keys()) {
    const directory = /^skills\/([^/]+)\/SKILL\.md$/.exec(path)?.[1];
    if (!directory) continue;
    try {
      const skill = parseAgentSkill(written.get(path)!, directory, path);
      const description = String(skill.metadata['description']);
      skills.push({ name: skill.name, description, path });
      for (const link of new TextDecoder().decode(written.get(path)).matchAll(/\]\(([^)\s#]+)/g)) {
        const raw = link[1]!;
        if (/^[a-z][\w+.-]*:/i.test(raw) || raw.startsWith('/')) continue;
        let decoded = raw;
        try {
          decoded = decodeURIComponent(raw);
        } catch {
          // Fall back to the raw relative path so unescaped `%` characters do not fail skill compilation.
        }
        const target = posix.join(posix.dirname(path), decoded);
        if (written.has(target)) continue;
        problems.push({
          severity: 'warning',
          code: 'skill_link_missing',
          subject: raw,
          message: `技能引用的文件不存在：${raw}`,
          path
        });
      }
      if (declaredSkills.has(path)) continue;
      found.push(directory);
      resources.push({
        apiVersion: 'keeco.dev/v1alpha1',
        kind: 'Skill',
        metadata: { name: directory, title: skill.name, description },
        spec: { path }
      });
    } catch (cause) {
      problems.push({
        severity: 'error',
        code: 'skill_invalid',
        subject: directory,
        message: skillMessage(messageOf(cause), directory),
        path,
        line: 1
      });
    }
  }
  if (found.length) {
    const members = contains['skills'];
    contains['skills'] = [
      ...(Array.isArray(members)
        ? members.map(String)
        : Object.keys(isObject(members) ? members : {})),
      ...found
    ];
    spec['contains'] = contains;
  }

  const { cases, problems: caseProblems } = readCases(files, new Set(Object.keys(operations)));
  problems.push(...caseProblems);
  if (problems.some((problem) => problem.severity === 'error' && problem.code !== 'case_invalid'))
    return { project: null, problems };

  written.set(
    'keeco.yaml',
    encoded(resources.map((entry) => stringify(entry, { lineWidth: 0 })).join('---\n'))
  );
  const own = [...written].map(([path, content]) => ({ path, content }));
  const packaged = written.has('package.json')
    ? packDependencies({ name: packageName, version: packageVersion, files: own }, dependencies)
    : own;
  let supply: CapabilityProject['supply'];
  let modules: ProjectModule[];
  try {
    supply = importManifestPackage(packaged).supply;
    modules = assembleManifestPackage(packaged).entries.flatMap((row) =>
      row.id ? [{ id: row.id, name: row.name, config: row.config }] : []
    );
  } catch (cause) {
    const { keys, message } = manifestIssue(messageOf(cause), Object.keys(operations));
    return fail({
      code: 'manifest_invalid',
      subject: keys.join('.') || 'keeco.yaml',
      message,
      ...at(...keys)
    });
  }
  problems.push(
    ...checkPluginSource(supply, {
      packages: hostPackages,
      capabilities: isolatedCapabilities
    }).map((problem) => {
      const path = problem.path && (sources.get(problem.path) ?? problem.path);
      return {
        ...problem,
        ...(path ? { path } : {}),
        ...(problem.code === 'tool_unbound' ? at('spec', 'operations', problem.subject) : {})
      };
    })
  );
  const declaration = releasePluginDeclaration(supply);
  return {
    project: {
      name,
      title: String(metadata['title'] ?? name),
      description: String(metadata['description'] ?? ''),
      version,
      packageName,
      operations: (declaration?.capabilities ?? []).flatMap((capability) => {
        if (capability.kind !== 'tool') return [];
        for (const side of ['input', 'output'] as const) {
          try {
            validateSchema(capability[side] as JsonSchema);
          } catch (cause) {
            problems.push({
              severity: 'error',
              code: 'schema_invalid',
              subject: capability.id,
              message: `${capability.id} 的 ${side} 声明无效，${messageOf(cause)}`,
              ...at('spec', 'operations', capability.id, side)
            });
          }
        }
        const { line } = at('spec', 'operations', capability.id);
        return [
          {
            id: capability.id,
            title: capability.title,
            description: capability.description,
            effect: capability.effect,
            input: capability.input as JsonSchema,
            output: capability.output as JsonSchema,
            ...(line === undefined ? {} : { line })
          }
        ];
      }),
      skills,
      network,
      cases,
      modules,
      files: packaged,
      supply,
      sources
    },
    problems
  };
}
