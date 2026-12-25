import { globSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import ts from 'typescript';
import { collectCapabilities } from './plugin-capabilities.mjs';

const root = resolve(import.meta.dirname, '..');
const normalize = (path) => relative(root, path).split(sep).join('/');
const providers = collectCapabilities(
  globSync(
    [
      'packages/plugins/src/composition/slots/*.ts',
      'packages/plugins/src/modules/**/contributions/*.ts'
    ],
    {
      cwd: root,
      exclude: ['**/dist/**', '**/node_modules/**']
    }
  ).map((file) => file.split(sep).join('/'))
);

// Erase only optional contributions. Keep the public slot types and all required services intact.
function checkHost(directory) {
  const path = resolve(root, directory, 'tsconfig.json');
  const config = ts.getParsedCommandLineOfConfigFile(
    path,
    { noEmit: true },
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic(diagnostic) {
        throw Error(String(diagnostic.messageText));
      }
    }
  );
  if (!config) throw Error('Cannot load ' + path);
  const host = ts.createCompilerHost(config.options);
  const read = host.readFile;
  host.readFile = (file) => {
    const match =
      /(?:^|\/)packages\/plugins\/(src|dist)\/composition\/bindings\/([\w.-]+?)(?:\.d)?\.ts$/.exec(
        file.replaceAll('\\', '/')
      );
    const provider = match && providers.get('server/' + match[2]);
    if (!provider?.group) return read(file);
    const surface = provider.slot
      ? "export type * from '../slots/" + provider.name + ".js'; export type SlotProviders = [];\n"
      : '';
    return (
      surface +
      (match[1] === 'src'
        ? 'export default [] as never[];'
        : 'declare const entries: never[]; export default entries;')
    );
  };
  const program = ts.createProgram({
    rootNames: config.fileNames,
    options: config.options,
    host,
    projectReferences: config.projectReferences
  });
  const diagnostics = [...config.errors];
  for (const source of program.getSourceFiles()) {
    if (source.isDeclarationFile) continue;
    const file = normalize(source.fileName);
    if (!file.startsWith(directory + '/src/') && !file.startsWith(directory + '/host/')) continue;
    if (file.startsWith('packages/plugins/src/modules/')) continue;
    diagnostics.push(...program.getSemanticDiagnostics(source));
  }
  if (diagnostics.length) {
    process.stderr.write(ts.formatDiagnostics(diagnostics, host));
    process.exitCode = 1;
  }
}
for (const directory of [
  'packages/plugins',
  'packages/execution-plane',
  'apps/api',
  'apps/cli',
  'apps/mobile'
])
  checkHost(directory);
if (!process.exitCode) console.log('Host contracts compile with empty plugin contribution slots.');
