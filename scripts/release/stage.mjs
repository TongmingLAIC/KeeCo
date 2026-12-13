#!/usr/bin/env node
/**
 * Release staging assembler (A05, EC-08 / G6 slice 1).
 *
 * `electron-builder.yml` expects two staging inputs the repository cannot
 * invent on its own:
 *
 *   staging/node      the official Node 24 runtime for the target platform
 *   staging/backend   the production backend closure (`npm ci --omit=dev`,
 *                     `dist/`, `migrations/`, prebuilt native modules)
 *
 * This assembler does NOT download anything, does NOT run npm, and NEVER
 * writes into an installation directory. It takes two source trees plus an
 * explicit, digest-pinned file list (the "plan") and produces the staging
 * tree only if every file matches that list exactly:
 *
 * - symlinks and private-key material are refused;
 * - a file present in a source tree but absent from the plan is a refusal
 *   (otherwise a staging tree could smuggle unreviewed content);
 * - a planned file that is missing, renamed or modified is a refusal;
 * - every `.node` binary must carry the target architecture in its own header
 *   (Mach-O / ELF / PE), because an ABI mismatch is not visible in a digest;
 * - after copying, each staged file is re-hashed and compared again.
 *
 * What this cannot do, honestly: it does not produce the plan. The plan is the
 * release engineer's statement of the exact runtime tarball and production
 * closure; pinning it (`npm ci` output + runtime tarball digest) requires the
 * network and stays with the real staging step. Apple/Windows code
 * signing, notarization and the update host remain external — see
 * `apps/desktop/host-support.json` and `verify-package.mjs`.
 *
 * CLI:
 *   node scripts/release/stage.mjs --plan <plan.json> --output <staging-dir>
 */

import { createHash } from 'node:crypto';
import { copyFile, lstat, mkdir, readdir, readFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

const SHA256 = /^[0-9a-f]{64}$/u;
const FORBIDDEN_NAME = /^\.env|\.(pem|key|p12|pfx)$/u;
const TARGET_ARCHES = new Set(['arm64', 'x64']);

export class ReleaseStageError extends Error {
  constructor(code, detail) {
    super(`${code}: ${detail}`);
    this.name = 'ReleaseStageError';
    this.code = code;
  }
}

/**
 * Assembles `output` from the plan. Returns a summary without absolute paths so
 * a caller can log it verbatim.
 *
 * @param {{
 *   plan: {
 *     platform: string,
 *     arch: string,
 *     runtime: { root: string, files: Array<{path: string, sha256: string, bytes: number}> },
 *     backend: { root: string, files: Array<{path: string, sha256: string, bytes: number}> }
 *   },
 *   output: string
 * }} input
 */
export async function stageRelease({ plan, output }) {
  const normalized = normalizePlan(plan);
  if (typeof output !== 'string' || output.length === 0) {
    throw new ReleaseStageError('release_stage_output_invalid', 'an output directory is required');
  }
  await requireEmptyDirectory(output);

  const staged = [];
  for (const part of [
    { name: 'node', source: normalized.runtime },
    { name: 'backend', source: normalized.backend }
  ]) {
    await requireExactSourceTree(part.source.root, part.source.files);
    const target = join(output, part.name);
    await mkdir(target, { recursive: true, mode: 0o755 });
    for (const file of part.source.files) {
      const from = join(part.source.root, ...file.path.split('/'));
      const to = join(target, ...file.path.split('/'));
      if (file.path.endsWith('.node')) {
        verifyNativeArchitecture(
          await readFile(from),
          normalized.platform,
          normalized.arch,
          file.path
        );
      }
      await mkdir(dirname(to), { recursive: true });
      await copyFile(from, to);
      const copied = await readFile(to);
      const digest = createHash('sha256').update(copied).digest('hex');
      if (digest !== file.sha256 || copied.byteLength !== file.bytes) {
        throw new ReleaseStageError(
          'release_stage_copy_mismatch',
          `${part.name}/${file.path} changed while staging`
        );
      }
      staged.push({ part: part.name, path: file.path, bytes: file.bytes });
    }
  }

  return {
    ok: true,
    platform: normalized.platform,
    arch: normalized.arch,
    runtimeFiles: staged.filter((entry) => entry.part === 'node').length,
    backendFiles: staged.filter((entry) => entry.part === 'backend').length,
    bytes: staged.reduce((total, entry) => total + entry.bytes, 0)
  };
}

function normalizePlan(plan) {
  if (plan === null || typeof plan !== 'object' || Array.isArray(plan)) {
    throw new ReleaseStageError('release_plan_invalid', 'the plan must be an object');
  }
  if (typeof plan.platform !== 'string' || !['darwin', 'win32', 'linux'].includes(plan.platform)) {
    throw new ReleaseStageError('release_plan_invalid', 'platform must be darwin, win32 or linux');
  }
  if (typeof plan.arch !== 'string' || !TARGET_ARCHES.has(plan.arch)) {
    throw new ReleaseStageError('release_plan_invalid', 'arch must be arm64 or x64');
  }
  return {
    platform: plan.platform,
    arch: plan.arch,
    runtime: normalizeSource(plan.runtime, 'runtime'),
    backend: normalizeSource(plan.backend, 'backend')
  };
}

function normalizeSource(source, label) {
  if (source === null || typeof source !== 'object' || Array.isArray(source)) {
    throw new ReleaseStageError('release_plan_invalid', `${label} is not an object`);
  }
  if (typeof source.root !== 'string' || source.root.length === 0) {
    throw new ReleaseStageError('release_plan_invalid', `${label}.root is required`);
  }
  if (!Array.isArray(source.files) || source.files.length === 0) {
    throw new ReleaseStageError('release_plan_invalid', `${label}.files must be a non-empty array`);
  }
  const files = [];
  const seen = new Set();
  let previous = null;
  for (const entry of source.files) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new ReleaseStageError('release_plan_invalid', `${label} has a non-object entry`);
    }
    const { path, sha256, bytes } = entry;
    if (
      typeof path !== 'string' ||
      path.length === 0 ||
      path.startsWith('/') ||
      path.includes('\\') ||
      path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
    ) {
      throw new ReleaseStageError(
        'release_plan_invalid',
        `${label} path is not a flat relative POSIX path: ${String(path)}`
      );
    }
    if (typeof sha256 !== 'string' || !SHA256.test(sha256)) {
      throw new ReleaseStageError('release_plan_invalid', `${label}/${path} has no valid sha256`);
    }
    if (!Number.isSafeInteger(bytes) || bytes < 0) {
      throw new ReleaseStageError(
        'release_plan_invalid',
        `${label}/${path} has no valid byte count`
      );
    }
    if (FORBIDDEN_NAME.test(basename(path))) {
      throw new ReleaseStageError('release_private_material_refused', `${label}/${path}`);
    }
    if (seen.has(path)) {
      throw new ReleaseStageError('release_plan_invalid', `${label}/${path} appears twice`);
    }
    seen.add(path);
    if (previous !== null && (previous < path ? -1 : previous > path ? 1 : 0) >= 0) {
      throw new ReleaseStageError('release_plan_invalid', `${label} files are not sorted by path`);
    }
    previous = path;
    files.push({ path, sha256, bytes });
  }
  return { root: resolve(source.root), files };
}

async function requireEmptyDirectory(output) {
  const existing = await readdir(output).catch(() => null);
  if (existing === null) return;
  if (existing.length > 0) {
    throw new ReleaseStageError(
      'release_stage_output_not_empty',
      'the staging directory already holds files'
    );
  }
}

/**
 * The plan is the whole truth about the source tree, in both directions: a
 * listed file must exist and match, and an unlisted file must not exist. This
 * is what makes the staging tree reproducible instead of "whatever was in the
 * working copy".
 */
async function requireExactSourceTree(root, files) {
  const present = await collect(root, '');
  const presentSet = new Set(present);
  const planned = new Map(files.map((file) => [file.path, file]));
  for (const path of present) {
    if (!planned.has(path)) {
      throw new ReleaseStageError('release_stage_closure_mismatch', `unplanned file: ${path}`);
    }
  }
  if (present.length !== planned.size) {
    const missing = files.map((file) => file.path).filter((path) => !presentSet.has(path));
    throw new ReleaseStageError(
      'release_stage_closure_mismatch',
      `planned file missing: ${missing[0] ?? 'unknown'}`
    );
  }
  for (const file of files) {
    const bytes = await readFile(join(root, ...file.path.split('/')));
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (digest !== file.sha256 || bytes.byteLength !== file.bytes) {
      throw new ReleaseStageError('release_stage_content_mismatch', file.path);
    }
  }
}

async function collect(root, relative) {
  const directory = relative === '' ? root : join(root, ...relative.split('/'));
  const entries = await readdir(directory, { withFileTypes: true }).catch((error) => {
    throw new ReleaseStageError(
      'release_stage_source_unreadable',
      error instanceof Error ? error.message : String(error)
    );
  });
  const found = [];
  for (const entry of entries) {
    const path = relative === '' ? entry.name : `${relative}/${entry.name}`;
    const info = await lstat(join(root, ...path.split('/')));
    if (info.isSymbolicLink()) {
      throw new ReleaseStageError('release_stage_symlink_refused', path);
    }
    if (FORBIDDEN_NAME.test(entry.name)) {
      throw new ReleaseStageError('release_private_material_refused', path);
    }
    if (info.isDirectory()) {
      found.push(...(await collect(root, path)));
      continue;
    }
    if (!info.isFile()) {
      throw new ReleaseStageError('release_stage_entry_unsupported', path);
    }
    found.push(path);
  }
  return found.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

/**
 * Reads the architecture out of the binary's own header. A digest proves the
 * bytes did not change; only the header proves the bytes are for the target
 * CPU. Unknown formats are refused rather than trusted.
 */
export function nativeArchitecture(bytes) {
  // Universal Mach-O: prove every declared slice from its own thin header.
  // Reject truncated/overlapping tables and CPU declarations that disagree.
  if (bytes.length >= 8 && bytes.readUInt32BE(0) === 0xcafebabe) {
    const invalid = { format: 'mach-o', arch: null };
    const count = bytes.readUInt32BE(4);
    const tableEnd = 8 + count * 20;
    if (!count || count > 8 || tableEnd > bytes.length) return invalid;
    const architectures = [];
    const ranges = [];
    for (let index = 0; index < count; index++) {
      const entry = 8 + index * 20;
      const cpu = bytes.readUInt32BE(entry);
      const offset = bytes.readUInt32BE(entry + 8);
      const size = bytes.readUInt32BE(entry + 12);
      const alignment = bytes.readUInt32BE(entry + 16);
      if (
        offset < tableEnd ||
        size < 32 ||
        offset + size > bytes.length ||
        alignment > 31 ||
        offset % 2 ** alignment !== 0 ||
        ranges.some(([start, end]) => offset < end && offset + size > start) ||
        bytes.readUInt32LE(offset) !== 0xfeedfacf ||
        bytes.readUInt32LE(offset + 4) !== cpu ||
        bytes.readUInt32LE(offset + 8) !== bytes.readUInt32BE(entry + 4)
      )
        return invalid;
      const arch = cpu === 0x0100000c ? 'arm64' : cpu === 0x01000007 ? 'x64' : null;
      if (!arch || architectures.includes(arch)) return invalid;
      architectures.push(arch);
      ranges.push([offset, offset + size]);
    }
    return { format: 'mach-o', arch: 'universal', architectures };
  }
  if (bytes.length >= 8 && bytes.readUInt32LE(0) === 0xfeedfacf) {
    const cpu = bytes.readUInt32LE(4);
    if (cpu === 0x0100000c) return { format: 'mach-o', arch: 'arm64' };
    if (cpu === 0x01000007) return { format: 'mach-o', arch: 'x64' };
    return { format: 'mach-o', arch: null };
  }
  if (
    bytes.length >= 20 &&
    bytes[0] === 0x7f &&
    bytes[1] === 0x45 &&
    bytes[2] === 0x4c &&
    bytes[3] === 0x46
  ) {
    // ELFCLASS64 + little-endian only: every KeeCo target is one of those.
    if (bytes[4] !== 2 || bytes[5] !== 1) return { format: 'elf', arch: null };
    const machine = bytes.readUInt16LE(18);
    if (machine === 0xb7) return { format: 'elf', arch: 'arm64' };
    if (machine === 0x3e) return { format: 'elf', arch: 'x64' };
    return { format: 'elf', arch: null };
  }
  if (bytes.length >= 64 && bytes[0] === 0x4d && bytes[1] === 0x5a) {
    const peOffset = bytes.readUInt32LE(0x3c);
    if (peOffset + 6 <= bytes.length) {
      const signature = bytes.subarray(peOffset, peOffset + 4);
      if (
        signature[0] === 0x50 &&
        signature[1] === 0x45 &&
        signature[2] === 0 &&
        signature[3] === 0
      ) {
        const machine = bytes.readUInt16LE(peOffset + 4);
        if (machine === 0xaa64) return { format: 'pe', arch: 'arm64' };
        if (machine === 0x8664) return { format: 'pe', arch: 'x64' };
        return { format: 'pe', arch: null };
      }
    }
    return { format: 'pe', arch: null };
  }
  return { format: 'unknown', arch: null };
}

function verifyNativeArchitecture(bytes, platform, arch, path) {
  const detected = nativeArchitecture(bytes);
  if (detected.arch === null) {
    throw new ReleaseStageError(
      'release_stage_native_arch_unverified',
      `${path} is ${detected.format}; its target architecture could not be proven`
    );
  }
  if (detected.arch !== arch && !detected.architectures?.includes(arch)) {
    throw new ReleaseStageError(
      'release_stage_native_arch_mismatch',
      `${path} is ${detected.arch}, target is ${arch}`
    );
  }
  const expectedFormats = { darwin: 'mach-o', win32: 'pe', linux: 'elf' };
  if (expectedFormats[platform] !== detected.format) {
    throw new ReleaseStageError(
      'release_stage_native_format_mismatch',
      `${path} is ${detected.format}, target platform ${platform} needs ${expectedFormats[platform]}`
    );
  }
}

if (process.argv[1]?.endsWith('stage.mjs') === true) {
  const args = parseArgs(process.argv.slice(2));
  if (args.plan === null || args.output === null) {
    console.error('usage: stage.mjs --plan <plan.json> --output <staging-dir>');
    process.exit(2);
  }
  const text = await readFile(args.plan, 'utf8').catch(() => null);
  if (text === null) {
    console.error(`cannot read plan: ${args.plan}`);
    process.exit(2);
  }
  let plan;
  try {
    plan = JSON.parse(text);
  } catch {
    console.error('plan is not JSON');
    process.exit(2);
  }
  try {
    const summary = await stageRelease({ plan, output: args.output });
    console.log(JSON.stringify(summary));
    process.exit(0);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

function parseArgs(argv) {
  const parsed = { plan: null, output: null };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag.startsWith('--')) {
      const name = flag.slice(2);
      if (!(name in parsed)) {
        console.error(`unknown flag ${flag}`);
        process.exit(2);
      }
      parsed[name] = argv[index + 1] ?? null;
      index += 1;
    }
  }
  return parsed;
}
