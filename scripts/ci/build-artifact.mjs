import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { appendFileSync } from 'node:fs';
import {
  assertIdentity,
  ciDirectory,
  digest,
  identity,
  relativeFile,
  root,
  writeJson
} from './common.mjs';

function toolchain(directory) {
  return {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    lock: digest(readFileSync(join(directory, 'package-lock.json')))
  };
}

export function inventory(directory, outputs) {
  const files = {};
  function visit(path) {
    const entry = lstatSync(join(directory, path));
    assert(!entry.isSymbolicLink(), `Build output contains a symbolic link: ${path}`);
    if (entry.isDirectory()) {
      for (const name of readdirSync(join(directory, path)).sort()) visit(`${path}/${name}`);
    } else {
      assert(entry.isFile(), `Unsupported build output: ${path}`);
      files[path] = digest(readFileSync(join(directory, path)));
    }
  }
  for (const output of outputs) visit(output);
  assert(Object.keys(files).length > 0, 'Empty build artifact');
  return files;
}

// Follow the actual TypeScript build graph, including nested plugin workspaces.
export async function buildOutputs(directory, extraOutputs = []) {
  const { default: ts } = await import('typescript');
  const outputs = new Set(['apps/mobile/dist-trusted', ...extraOutputs]);
  const visited = new Set();
  function visit(configFile) {
    if (visited.has(configFile)) return;
    visited.add(configFile);
    const config = ts.readConfigFile(configFile, ts.sys.readFile);
    assert(!config.error, `Cannot read ${configFile}`);
    const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, dirname(configFile));
    if (parsed.options.outDir) outputs.add(relativeFile(directory, parsed.options.outDir));
    for (const reference of parsed.projectReferences || []) {
      visit(ts.resolveProjectReferencePath(reference));
    }
  }
  visit(join(directory, 'tsconfig.json'));
  return [...outputs]
    .sort()
    .filter((path, _, all) => !all.some((parent) => path.startsWith(`${parent}/`)));
}

// GNU tar reads a colon in the archive path (a Windows drive letter) as a remote
// host; --force-local keeps it local and only exists in GNU tar.
function tarFlags() {
  if (execFileSync('tar', ['--version'], { encoding: 'utf8' }).includes('GNU tar')) {
    return ['--force-local'];
  }
  return [];
}

export function packBuild(directory, destination, outputs, context) {
  for (const output of outputs) assert.equal(relativeFile(directory, output), output);
  const files = inventory(directory, outputs);
  mkdirSync(destination, { recursive: true });
  const archive = join(destination, 'build.tar.gz');
  execFileSync('tar', [...tarFlags(), '-czf', archive, '-C', directory, ...outputs], {
    // BSD tar otherwise emits extra AppleDouble files for macOS extended attributes.
    env: { ...process.env, COPYFILE_DISABLE: '1' }
  });
  const manifest = {
    version: 1,
    ...context,
    toolchain: toolchain(directory),
    outputs,
    files,
    archive: digest(readFileSync(archive))
  };
  writeJson(join(destination, 'manifest.json'), manifest);
  return digest(readFileSync(join(destination, 'manifest.json')));
}

export function restoreBuild(directory, source, expectedDigest, context, expectedOutputs) {
  // Validate every root before deleting any output, including on a partial bad plan.
  for (const output of expectedOutputs) assert.equal(relativeFile(directory, output), output);
  const manifestBytes = readFileSync(join(source, 'manifest.json'));
  assert.equal(digest(manifestBytes), expectedDigest, 'Build manifest checksum mismatch');
  const manifest = JSON.parse(manifestBytes);
  assert.equal(manifest.version, 1);
  assertIdentity(manifest, context);
  assert.deepEqual(manifest.toolchain, toolchain(directory), 'Build toolchain mismatch');
  assert.deepEqual(manifest.outputs, expectedOutputs, 'Build output roots changed');
  const archive = join(source, 'build.tar.gz');
  assert.equal(digest(readFileSync(archive)), manifest.archive, 'Build archive checksum mismatch');
  // Clean only declared generated directories so stale files cannot survive a restore.
  for (const output of expectedOutputs) {
    rmSync(join(directory, output), { recursive: true, force: true });
  }
  execFileSync('tar', [...tarFlags(), '-xzf', archive, '-C', directory]);
  assert.deepEqual(inventory(directory, expectedOutputs), manifest.files, 'Build files changed');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const directory = join(ciDirectory, 'build');
  const mode = process.argv[2];
  assert(['pack', 'restore'].includes(mode), 'Expected pack or restore');
  // The newer plugin builder also emits a standalone release tree. Older commits
  // embed the assets in their TypeScript output. Only this known extra root is allowed.
  const extras = ['dist/plugins'].filter((path) =>
    mode === 'pack'
      ? existsSync(join(root, path))
      : JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8')).outputs.includes(path)
  );
  const outputs = await buildOutputs(root, extras);
  const context = identity();
  if (process.argv[2] === 'pack') {
    const manifestDigest = packBuild(root, directory, outputs, context);
    if (process.env.GITHUB_OUTPUT)
      appendFileSync(process.env.GITHUB_OUTPUT, `manifest-digest=${manifestDigest}\n`);
  } else if (process.argv[2] === 'restore') {
    assert(process.env.CI_BUILD_MANIFEST_DIGEST, 'Missing build manifest checksum');
    restoreBuild(root, directory, process.env.CI_BUILD_MANIFEST_DIGEST, context, outputs);
  } else {
    throw new Error('Expected pack or restore');
  }
}
