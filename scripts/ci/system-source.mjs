// Select the roots checked by the system CI. TypeScript still follows imports
// from those roots, including any plugin implementation used by the shipped app.
import { execFileSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { relativeFile, root } from './common.mjs';
import { isDocumentationPath, isPluginPath } from './system-scope.mjs';

const require = createRequire(import.meta.url);
const client = join(root, 'src/client');
const sources = execFileSync('git', ['ls-files', '-z'], {
  cwd: root,
  encoding: 'utf8',
  maxBuffer: 32 * 1024 * 1024
})
  .split('\0')
  .filter((file) => file && !isPluginPath(file));
const run = (command, args) => execFileSync(command, args, { cwd: root, stdio: 'inherit' });

async function lint(directory, files) {
  const from = createRequire(join(directory, 'package.json'));
  const { ESLint } = from('eslint');
  const engine = new ESLint({
    cwd: root,
    overrideConfigFile: join(directory, 'eslint.config.js'),
    warnIgnored: false,
    errorOnUnmatchedPattern: false
  });
  const results = await engine.lintFiles(files);
  const formatter = await engine.loadFormatter('stylish');
  const output = await formatter.format(results);
  if (output) console.log(output);
  if (results.some((result) => result.errorCount)) throw new Error('System lint failed');
}

function typecheck(directory, config) {
  const from = createRequire(join(directory, 'package.json'));
  const ts = from('typescript');
  const path = join(directory, config);
  const options = ts.getParsedCommandLineOfConfigFile(
    path,
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (error) => {
        throw new Error(ts.flattenDiagnosticMessageText(error.messageText, '\n'));
      }
    }
  );
  if (!options || options.errors.length) throw new Error(`Cannot resolve ${path}`);
  // Vite discovers contributions through import.meta.glob. TypeScript needs their
  // entry points to see module augmentations used by the host.
  const files = options.fileNames.filter((file) => {
    const path = relativeFile(root, file);
    return (
      file.endsWith('.d.ts') ||
      !isPluginPath(path) ||
      (directory === client && path.includes('/client/contributions/'))
    );
  });
  if (!files.length) throw new Error(`No system sources in ${config}`);
  // The host still resolves plugin exports and checks every call site. Product
  // body diagnostics belong to the plugin owner; Vite must still bundle the app.
  const program = ts.createProgram({
    rootNames: files,
    options: { ...options.options, noEmit: true },
    projectReferences: options.projectReferences
  });
  const diagnostics = ts.getPreEmitDiagnostics(program);
  const system = diagnostics.filter(
    (diagnostic) =>
      !diagnostic.file ||
      !isPluginPath(relative(root, diagnostic.file.fileName).replaceAll('\\', '/'))
  );
  const deferred = diagnostics.length - system.length;
  console.log(`${config}: ${files.length} system roots, ${deferred} plugin diagnostics deferred`);
  if (system.length) {
    console.error(
      ts.formatDiagnosticsWithColorAndContext(system, {
        getCanonicalFileName: (name) => name,
        getCurrentDirectory: () => root,
        getNewLine: () => '\n'
      })
    );
    throw new Error(`System typecheck failed for ${config}`);
  }
}

switch (process.argv[2]) {
  case 'documents': {
    run('npm', ['run', 'check:public-source']);
    run('npm', ['run', 'check:documentation']);
    run(process.execPath, ['scripts/check-boundaries.mjs']);
    run(process.execPath, ['scripts/check-kernel-boundary.mjs']);
    const cli = join(require.resolve('prettier/package.json'), '../bin/prettier.cjs');
    const documents = sources.filter(isDocumentationPath);
    for (let start = 0; start < documents.length; start += 900)
      run(process.execPath, [
        cli,
        '--check',
        '--ignore-unknown',
        '--',
        ...documents.slice(start, start + 900)
      ]);
    break;
  }
  case 'lint': {
    // Publication, documentation and import/ownership boundaries cover the whole deliverable.
    run('npm', ['run', 'check:public-source']);
    run('npm', ['run', 'check:documentation']);
    const code = sources.filter((file) => /\.[cm]?[jt]sx?$/.test(file));
    await lint(
      root,
      code.filter((file) => !file.startsWith('src/client/'))
    );
    run(process.execPath, ['scripts/check-boundaries.mjs']);
    for (const check of [
      'host-routes',
      'mobile-routes',
      'plugin-platforms',
      'platform-branches',
      'host-capabilities',
      'storage-engines',
      'kernel-boundary'
    ])
      run(process.execPath, [`scripts/check-${check}.mjs`]);
    run(process.execPath, ['scripts/check-style-tokens.mjs', '--system']);
    await lint(
      client,
      code.filter((file) => file.startsWith('src/client/'))
    );
    run('npm', ['run', 'test:node', '-w', '@keeco/client']);
    break;
  }
  case 'typecheck':
    for (const phase of ['types-tools', 'types-client']) {
      run(process.execPath, ['--max-old-space-size=8192', fileURLToPath(import.meta.url), phase]);
    }
    break;
  case 'types-tools':
    typecheck(root, 'tsconfig.tools.json');
    break;
  case 'types-client':
    typecheck(client, 'tsconfig.json');
    break;
  case 'format': {
    // Prettier takes files, not directory aliases. Their targets are already in sources.
    const files = sources.filter((file) => !lstatSync(join(root, file)).isSymbolicLink());
    const cli = join(require.resolve('prettier/package.json'), '../bin/prettier.cjs');
    // Keep each argument vector well below the runner's exec limit.
    for (let start = 0; start < files.length; start += 900) {
      run(process.execPath, [
        cli,
        '--check',
        '--ignore-unknown',
        '--',
        ...files.slice(start, start + 900)
      ]);
    }
    break;
  }
  default:
    throw new Error('Expected lint, typecheck, format or documents');
}
