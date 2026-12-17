#!/usr/bin/env node
/**
 * Desktop artifact verifier (A05).
 *
 * Runs against a staged `resources/` directory (or an installed app bundle) to
 * prove, without launching the UI, that the packaged product contains the real
 * runtime it claims: bundled Node 24, `node:sqlite` with a working backup drill,
 * the backend entrypoint, migrations, the same-origin client, a sealed config
 * template, and a signature/update state that is reported honestly.
 *
 * Usage:
 *   node apps/desktop/scripts/verify-package.mjs --resources <dir> [--app <path>] [--strict]
 *     [--manifest <file> --signature <file> --public-key <pem>]
 *     [--host-support <json>] [--repo-root <dir>]
 *
 * Exit codes: 0 = no failures, 1 = at least one failure (or a blocked check with
 * --strict). `blocked` means an external dependency is missing (certificate,
 * installed build); it is never reported as a pass.
 */

import { spawnSync } from 'node:child_process';
import { access, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createPublicKey } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  desktopCatalogUrl,
  downloadPublisherSchema,
  linuxCatalogUrl,
  macStoreConfigSchema,
  macStoreManifestUrl
} from '../../../packages/contracts/src/download-publisher.ts';
import {
  parseManifest,
  verifyManifestAgainstRoot,
  verifyManifestSignature
} from '../../../scripts/release/manifest.mjs';
import {
  checkHostSupportAgainstChecks,
  hostIdForPlatform,
  validateHostSupport
} from '../../../scripts/release/host-support.mjs';

const args = parseArgs(process.argv.slice(2));
if (args.resources === null) {
  console.error(
    'usage: verify-package.mjs --resources <dir> [--app <path>] [--strict] [--manifest <file> --signature <file> --public-key <pem>] [--host-support <json>] [--repo-root <dir>]'
  );
  process.exit(2);
}

const report = {
  resources: args.resources,
  app: args.app,
  platform: process.platform,
  arch: process.arch,
  checks: [],
  verifiedAt: new Date().toISOString()
};

await checkBundledNode(report, args.resources);
await checkSqlite(report, args.resources);
await checkBackend(report, args.resources);
await checkClient(report, args.resources);
await checkConfigTemplate(report, args.resources);
await checkSignature(report, args.app);
await checkUpdateChannel(report, args.resources);
await checkReleaseManifest(report, args);
await checkHostSupport(report, args);

for (const check of report.checks) {
  console.log(`${check.status.toUpperCase().padEnd(14)} ${check.id}: ${check.detail}`);
}
console.log(JSON.stringify(report, null, 2));

const failed = report.checks.some((check) => check.status === 'fail');
const blocked = report.checks.some((check) => check.status === 'blocked');
process.exit(failed || (args.strict && blocked) ? 1 : 0);

/* -------------------------------------------------------------------------- */

function parseArgs(argv) {
  const parsed = {
    resources: null,
    app: null,
    strict: false,
    manifest: null,
    signature: null,
    'public-key': null,
    'host-support': null,
    'repo-root': null
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--resources') {
      parsed.resources = argv[index + 1] ?? null;
      index += 1;
    } else if (arg === '--app') {
      parsed.app = argv[index + 1] ?? null;
      index += 1;
    } else if (arg === '--strict') {
      parsed.strict = true;
    } else if (arg === '--manifest') {
      parsed.manifest = argv[index + 1] ?? null;
      index += 1;
    } else if (arg === '--signature') {
      parsed.signature = argv[index + 1] ?? null;
      index += 1;
    } else if (arg === '--public-key') {
      parsed['public-key'] = argv[index + 1] ?? null;
      index += 1;
    } else if (arg === '--host-support') {
      parsed['host-support'] = argv[index + 1] ?? null;
      index += 1;
    } else if (arg === '--repo-root') {
      parsed['repo-root'] = argv[index + 1] ?? null;
      index += 1;
    }
  }
  return parsed;
}

function record(report, id, status, detail) {
  report.checks.push({ id, status, detail });
}

async function exists(path) {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function checkBundledNode(report, resources) {
  const binary =
    process.platform === 'win32'
      ? join(resources, 'node', 'node.exe')
      : join(resources, 'node', 'bin', 'node');
  if (!(await exists(binary))) {
    record(report, 'bundled-node', 'fail', `missing official Node runtime at ${binary}`);
    return;
  }
  const result = spawnSync(binary, ['--version'], { encoding: 'utf8', timeout: 15_000 });
  const version = (result.stdout ?? '').trim();
  if (result.status !== 0 || !/^v24\./u.test(version)) {
    record(
      report,
      'bundled-node',
      'fail',
      `bundled runtime is not Node 24: ${version || result.stderr || 'no output'}`
    );
    return;
  }
  record(report, 'bundled-node', 'pass', version);
}

async function checkSqlite(report, resources) {
  const binary =
    process.platform === 'win32'
      ? join(resources, 'node', 'node.exe')
      : join(resources, 'node', 'bin', 'node');
  if (!(await exists(binary))) {
    record(report, 'node-sqlite', 'blocked', 'bundled runtime missing; SQLite drill not run');
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'keeco-verify-'));
  try {
    const script = join(dir, 'drill.cjs');
    await writeFile(
      script,
      `
'use strict';
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const [dir] = process.argv.slice(2);
const db = new DatabaseSync(path.join(dir, 'main.sqlite'));
db.exec('PRAGMA journal_mode = WAL');
db.exec('CREATE TABLE item (id TEXT PRIMARY KEY, value TEXT NOT NULL)');
db.prepare('INSERT INTO item (id, value) VALUES (?, ?)').run('a1', 'hello');
const backup = path.join(dir, 'backup.sqlite');
db.exec("VACUUM INTO '" + backup.replace(/'/g, "''") + "'");
db.close();
const reopened = new DatabaseSync(backup);
const row = reopened.prepare('SELECT value FROM item WHERE id = ?').get('a1');
reopened.close();
if (!row || row.value !== 'hello') {
  console.error('backup drill read mismatch');
  process.exit(1);
}
console.log('sqlite-ok');
`,
      { mode: 0o600 }
    );
    const result = spawnSync(binary, [script, dir], { encoding: 'utf8', timeout: 30_000 });
    if (result.status !== 0 || !result.stdout.includes('sqlite-ok')) {
      record(
        report,
        'node-sqlite',
        'fail',
        `SQLite/backup drill failed: ${result.stderr || result.stdout || 'no output'}`
      );
      return;
    }
    const main = await stat(join(dir, 'main.sqlite'))
      .then((info) => info.size)
      .catch(() => 0);
    record(
      report,
      'node-sqlite',
      'pass',
      `WAL create + VACUUM INTO restore drill passed (${main} bytes)`
    );
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function checkBackend(report, resources) {
  // The host launches the personal-local entry (`dist/local-entry.js`). The
  // PostgreSQL ingress (`index.js`) is not an acceptable substitute: it
  // refuses a personal config and mounts no SQLite owner, so a package that
  // only carries it would pass a smoke test and fail every real launch.
  const distDir = join(resources, 'backend', 'apps', 'api', 'dist');
  const localEntry = join(distDir, 'local-entry.js');
  if (await exists(localEntry)) {
    const withIngress = await exists(join(distDir, 'index.js'));
    record(report, 'backend-entry', 'pass', `local-entry.js${withIngress ? ' (+ index.js)' : ''}`);
  } else {
    record(
      report,
      'backend-entry',
      'fail',
      `missing personal-local entry ${
        (await exists(join(distDir, 'index.js')))
          ? '(only index.js present — it cannot serve a personal config)'
          : `under ${distDir}`
      }`
    );
  }
  const migrationsDir = join(resources, 'backend', 'migrations');
  const migrations = await readdir(migrationsDir).catch(() => []);
  const numbered = migrations.filter((name) => /^\d{4}_[a-z0-9_]+\.sql$/u.test(name));
  if (numbered.length === 0) {
    record(report, 'migrations', 'fail', `no numbered migrations under ${migrationsDir}`);
  } else {
    record(
      report,
      'migrations',
      'pass',
      `${numbered.length} numbered migrations (latest ${numbered.at(-1)})`
    );
  }
  const nodeModules = await exists(join(resources, 'backend', 'node_modules', 'fastify'));
  record(
    report,
    'backend-dependencies',
    nodeModules ? 'pass' : 'fail',
    nodeModules
      ? 'production dependencies staged'
      : 'backend/node_modules/fastify is missing (run the staging step)'
  );
}

async function checkClient(report, resources) {
  for (const page of ['app.html', 'app/changelog.html']) {
    const present = await exists(join(resources, 'dist', 'documentation', page));
    record(report, 'documentation-' + page, present ? 'pass' : 'fail', page);
  }
  const index = join(resources, 'dist', 'client', 'index.html');
  if (!(await exists(index))) {
    record(report, 'client', 'fail', `missing built client at ${index}`);
    return;
  }
  const html = await readFile(index, 'utf8');
  const hasAssets = /<script[^>]+src="\/assets\//u.test(html);
  record(
    report,
    'client',
    hasAssets ? 'pass' : 'fail',
    hasAssets ? 'index.html references built assets' : 'index.html has no built asset references'
  );
}

async function checkConfigTemplate(report, resources) {
  const path = join(resources, 'config.desktop.yaml');
  const text = await readFile(path, 'utf8').catch(() => null);
  if (text === null) {
    record(report, 'config-template', 'fail', 'missing config.desktop.yaml');
    return;
  }
  const problems = [];
  if (!/host:\s*127\.0\.0\.1/u.test(text)) problems.push('loopback host missing');
  if (!/port:\s*\{\{port\}\}/u.test(text)) problems.push('dynamic port placeholder missing');
  if (/masterKey:\s*\S+/u.test(text)) problems.push('a literal masterKey is embedded');
  if (/allowDevFallback:\s*true/u.test(text)) problems.push('dev key fallback is enabled');
  // The product host opts into the A2 Session slice through its generated
  // config (A01 Finding F ruling); without this the packaged backend silently
  // degrades to A1 and every model/session execution capability stays blocked.
  if (!/admissionRuns:\s*true/u.test(text)) problems.push('A2 admission opt-in missing');
  if (problems.length > 0) {
    record(report, 'config-template', 'fail', problems.join('; '));
    return;
  }
  record(
    report,
    'config-template',
    'pass',
    'loopback + dynamic port, A2 admission opt-in, no embedded secret, dev fallback disabled'
  );
}

async function checkSignature(report, appPath) {
  if (appPath === null) {
    record(report, 'signature', 'blocked', 'no --app path provided; signing not verified');
    return;
  }
  if (process.platform === 'darwin') {
    const verify = spawnSync('codesign', ['--verify', '--deep', '--strict', appPath], {
      encoding: 'utf8',
      timeout: 60_000
    });
    const details = spawnSync('codesign', ['-dv', '--verbose=4', appPath], {
      encoding: 'utf8',
      timeout: 60_000
    });
    if (verify.status !== 0) {
      record(
        report,
        'signature',
        'blocked',
        `unsigned or invalid signature: ${(verify.stderr || '').trim() || 'codesign failed'}`
      );
      return;
    }
    const authority = /Authority=([^\n]+)/u.exec(details.stderr ?? '')?.[1] ?? 'unknown authority';
    const notarization = spawnSync('spctl', ['-a', '-vv', appPath], {
      encoding: 'utf8',
      timeout: 60_000
    });
    const notarized = notarization.status === 0;
    record(
      report,
      'signature',
      authority.startsWith('Developer ID Application:') && notarized ? 'pass' : 'blocked',
      `${authority}; notarization=${notarized ? 'accepted' : 'not verified'}`
    );
    return;
  }
  if (process.platform === 'win32') {
    const signtool = spawnSync('signtool', ['verify', '/pa', appPath], {
      encoding: 'utf8',
      timeout: 60_000
    });
    if (signtool.status !== 0) {
      record(
        report,
        'signature',
        'blocked',
        `signtool verify failed: ${(signtool.stderr || signtool.stdout || '').trim() || 'no signtool'}`
      );
      return;
    }
    record(report, 'signature', 'pass', 'signtool verified');
    return;
  }
  record(
    report,
    'signature',
    'not_applicable',
    'Linux signing is distribution-specific; verify with the package signature'
  );
}

async function checkUpdateChannel(report, resources) {
  const feed = join(resources, 'app-update.yml');
  const configPath = join(resources, 'desktop-update.json');
  const manualPath = join(resources, 'desktop-manual-publisher.json');
  const hasSignedConfig = await exists(configPath);
  const storePath = join(resources, 'desktop-store-publisher.json');
  if (await exists(storePath)) {
    try {
      const publisher = macStoreConfigSchema.parse(JSON.parse(await readFile(storePath, 'utf8')));
      if (
        report.platform !== 'darwin' ||
        hasSignedConfig ||
        (await exists(manualPath)) ||
        (await exists(feed))
      )
        throw new Error('Incompatible distribution');
      record(
        report,
        'update-channel',
        'pass',
        'Apple channel configured at ' + macStoreManifestUrl(publisher)
      );
    } catch {
      record(report, 'update-channel', 'fail', 'Invalid Apple publisher configuration');
    }
    record(
      report,
      'update-failure-drill',
      'blocked',
      'requires an installed Apple distribution build'
    );
    return;
  }
  if (!hasSignedConfig || !(await exists(feed))) {
    if (!hasSignedConfig && (await exists(manualPath))) {
      try {
        const publisher = downloadPublisherSchema.parse(
          JSON.parse(await readFile(manualPath, 'utf8'))
        );
        const catalog =
          report.platform === 'linux' ? linuxCatalogUrl(publisher) : desktopCatalogUrl(publisher);
        record(
          report,
          'update-channel',
          'pass',
          `Manual installer catalog configured at ${catalog}`
        );
      } catch {
        record(
          report,
          'update-channel',
          'fail',
          'Invalid manual installer publisher configuration'
        );
      }
    } else {
      record(
        report,
        'update-channel',
        'blocked',
        hasSignedConfig
          ? 'Signed channel requires app-update.yml'
          : 'update_channel_not_configured: no manual publisher or signed update configuration'
      );
    }
    record(
      report,
      'update-failure-drill',
      'blocked',
      'requires an installed build and a signed feed'
    );
    return;
  }
  const text = await readFile(feed, 'utf8').catch(() => '');
  let configured = false;
  try {
    const config = JSON.parse(await readFile(configPath, 'utf8'));
    const url = new URL(config.feedUrl);
    configured =
      /provider:\s*\S+/u.test(text) &&
      /url:\s*\S+/u.test(text) &&
      config.schemaVersion === 1 &&
      ['stable', 'beta'].includes(config.channel) &&
      ['darwin', 'win32'].includes(config.platform) &&
      ['arm64', 'x64'].includes(config.arch) &&
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      createPublicKey(config.publicKey).asymmetricKeyType === 'ed25519';
  } catch {
    /* Malformed or missing public metadata is a failure, never a pass. */
  }
  record(
    report,
    'update-channel',
    configured ? 'pass' : 'fail',
    configured
      ? 'HTTPS update feed and pinned Ed25519 key configured (installed update and signature acceptance still required)'
      : 'update provider, HTTPS channel or pinned release key is invalid'
  );
  record(
    report,
    'update-failure-drill',
    'blocked',
    'requires an installed build; failure must leave the current version runnable'
  );
}

async function checkReleaseManifest(report, args) {
  if (args.manifest === null && args.signature === null && args['public-key'] === null) {
    record(
      report,
      'release-manifest',
      'blocked',
      'release_manifest_not_supplied: no detached signature and no pinned key (chain: scripts/release/*)'
    );
    return;
  }
  if (args.manifest === null || args.signature === null || args['public-key'] === null) {
    record(
      report,
      'release-manifest',
      'fail',
      'manifest, signature and public key must be supplied together'
    );
    return;
  }
  const manifestBytes = await readFile(args.manifest, 'utf8').catch(() => null);
  const signature = await readFile(args.signature, 'utf8').catch(() => null);
  const publicKey = await readFile(args['public-key'], 'utf8').catch(() => null);
  if (manifestBytes === null || signature === null || publicKey === null) {
    record(report, 'release-manifest', 'fail', 'manifest, signature or public key is not readable');
    return;
  }
  const signed = verifyManifestSignature(manifestBytes, signature, publicKey);
  if (!signed.ok) {
    record(report, 'release-manifest', 'fail', `${signed.reason}: ${signed.detail}`);
    return;
  }
  let manifest;
  try {
    manifest = parseManifest(manifestBytes);
  } catch (error) {
    record(
      report,
      'release-manifest',
      'fail',
      error instanceof Error ? error.message : String(error)
    );
    return;
  }
  const content = await verifyManifestAgainstRoot(manifest, args.resources);
  if (!content.ok) {
    record(report, 'release-manifest', 'fail', `${content.reason}: ${content.detail}`);
    return;
  }
  record(
    report,
    'release-manifest',
    'pass',
    `Ed25519 signature valid; ${manifest.files.length} files match ${manifest.packageDigest.slice(0, 12)}…`
  );
}

async function checkHostSupport(report, args) {
  if (args['host-support'] === null) {
    record(
      report,
      'host-support',
      'blocked',
      'host_support_declaration_missing: pass --host-support apps/desktop/host-support.json'
    );
    return;
  }
  const text = await readFile(args['host-support'], 'utf8').catch(() => null);
  if (text === null) {
    record(report, 'host-support', 'fail', `declaration not readable: ${args['host-support']}`);
    return;
  }
  let declaration;
  try {
    declaration = JSON.parse(text);
  } catch {
    record(report, 'host-support', 'fail', 'declaration is not JSON');
    return;
  }
  const repoRoot = args['repo-root'] ?? process.cwd();
  const validated = await validateHostSupport(declaration, {
    evidenceExists: (path) => exists(join(repoRoot, path))
  });
  if (!validated.ok) {
    record(report, 'host-support', 'fail', validated.errors.join('; '));
    return;
  }
  const hostId = hostIdForPlatform(declaration, process.platform);
  if (hostId === null) {
    record(report, 'host-support', 'blocked', `no declared host for platform ${process.platform}`);
    return;
  }
  const cross = checkHostSupportAgainstChecks(declaration, hostId, report.checks);
  if (!cross.ok) {
    record(report, 'host-support', 'fail', cross.detail);
    return;
  }
  record(
    report,
    'host-support',
    'pass',
    `${hostId} declares no verified capability contradicted by this run`
  );
}
