import ts from 'typescript';
import {
  parsePluginPackageMetadata,
  pluginPackagePathSchema,
  type PluginCompatibilityFinding
} from '@keeco/contracts';
import {
  buildHostPluginTarget,
  dshTargetPath,
  pluginTargetDigest,
  type HostTargetInput,
  type HostTargetResult
} from './host-target.js';

export const DSH_CLIENT_ADAPTER_VERSION = 'keeco-dsh-client/1';
export { pluginTargetDigest };
const suppliedModules = new Set(['@deepseek-ai/dsh-client-ui-conversation']);

/** DSH's factory envelope is retained; its services are supplied by KeeCo's scoped Client adapter. */
export function buildPluginTarget(input: HostTargetInput): HostTargetResult {
  const manifestFile = input.files.find((file) => file.path === 'package.json');
  if (!manifestFile) throw new Error('缺少 package.json。');
  const manifest = JSON.parse(new TextDecoder().decode(manifestFile.content));
  const metadata = parsePluginPackageMetadata(manifest);
  const client = metadata.runtime?.client;
  if (!client || dshTargetPath(input)) return buildHostPluginTarget(input);
  const sourceDigest = pluginTargetDigest(input.files);
  const findings: PluginCompatibilityFinding[] = [];
  const refuse = (path: string, code: string, message: string) =>
    findings.push({ path, code, message, severity: 'error' });
  if (client.platform !== 'web')
    refuse('package.json', 'client-platform-unsupported', 'Client adapter 1 supports web');
  if (metadata.format === 'keeco' && manifest.keecoTarget?.clientFormat !== 'dsh-client-v1')
    refuse(
      'package.json',
      'client-contract-needs-port',
      'Native UI service contracts need an explicit DSH export adapter'
    );
  const entry = pluginPackagePathSchema.parse(manifest.exports?.['./client']);
  const clientFiles = input.files.filter(
    (file) =>
      /\.[cm]?js$/.test(file.path) &&
      (file.path === entry || file.path.startsWith(entry.replace(/\.[cm]?js$/, '.')))
  );
  if (!clientFiles.some((file) => file.path === entry))
    refuse(entry, 'missing-client-entry', 'Declared Client export is absent');
  const dependencies = (client.inject ?? []).filter((name) => !suppliedModules.has(name));
  for (const name of [...dependencies, ...(client.external ?? [])])
    if (name.startsWith('@deepseek-ai/') || name.startsWith('@keeco/'))
      refuse(
        'package.json',
        'client-dependency-needs-port',
        `No tested Client module contract for ${name}`
      );
  const rewritten = clientFiles.map((file) => {
    const code = new TextDecoder('utf-8', { fatal: true }).decode(file.content);
    const ast = ts.createSourceFile(
      file.path,
      code,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.JS
    );
    const edits: { start: number; end: number; text: string }[] = [];
    const visit = (node: ts.Node) => {
      if (
        ts.isPropertyAssignment(node) &&
        node.name.getText(ast) === 'id' &&
        ts.isStringLiteralLike(node.initializer) &&
        node.initializer.text === metadata.name
      )
        edits.push({
          start: node.initializer.getStart(ast),
          end: node.initializer.end,
          text: JSON.stringify(input.name)
        });
      if (
        ts.isImportDeclaration(node) ||
        ts.isExportDeclaration(node) ||
        (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword)
      )
        refuse(
          file.path,
          'client-build-required',
          'Client entry must use the declared factory envelope'
        );
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'require'
      ) {
        const name = node.arguments[0];
        if (
          node.arguments.length !== 1 ||
          !name ||
          !ts.isStringLiteralLike(name) ||
          !(
            name.text.startsWith('./') ||
            ['react', 'react/jsx-runtime', ...(client.external ?? [])].includes(name.text)
          )
        )
          refuse(
            file.path,
            'client-module-unsupported',
            'Client require must name a supported declared module'
          );
      }
      ts.forEachChild(node, visit);
    };
    visit(ast);
    let transformed = code;
    for (const edit of edits.sort((a, b) => b.start - a.start))
      transformed = transformed.slice(0, edit.start) + edit.text + transformed.slice(edit.end);
    return { path: file.path, content: Buffer.from(transformed) };
  });
  const hostManifest = structuredClone(manifest);
  if (hostManifest.dsh) delete hostManifest.dsh.client;
  if (hostManifest.keeco?.runtime) delete hostManifest.keeco.runtime.client;
  const host = buildHostPluginTarget({
    ...input,
    files: input.files
      .filter((file) => !clientFiles.includes(file))
      .map((file) =>
        file.path === 'package.json'
          ? { path: file.path, content: Buffer.from(JSON.stringify(hostManifest)) }
          : file
      )
  });
  findings.push(...host.findings);
  if (findings.length) return { ...host, files: [], findings, sourceDigest, targetDigest: null };
  const targetFile = host.files.find((file) => file.path === 'package.json')!;
  const target = JSON.parse(Buffer.from(targetFile.content).toString());
  const targetClient = {
    ...client,
    inject:
      input.target === 'keeco' ? dependencies : [...new Set([...dependencies, ...suppliedModules])]
  };
  if (input.target === 'keeco') target.keeco.runtime.client = targetClient;
  else target.dsh.client = targetClient;
  target.keecoTarget = {
    ...target.keecoTarget,
    clientFormat: 'dsh-client-v1',
    clientAdapterVersion: DSH_CLIENT_ADAPTER_VERSION,
    source: { name: metadata.name, version: metadata.version, digest: sourceDigest }
  };
  const files = [
    ...host.files.filter((file) => file.path !== 'package.json'),
    ...rewritten,
    { path: 'package.json', content: Buffer.from(JSON.stringify(target, null, 2) + '\n') }
  ];
  return { ...host, files, findings, sourceDigest, targetDigest: pluginTargetDigest(files) };
}
