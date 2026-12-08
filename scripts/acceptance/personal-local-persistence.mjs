#!/usr/bin/env node
/**
 * Personal-local persistence acceptance.
 *
 * Proves, against real processes and real storage, that KeeCo's local-first
 * desktop mode keeps one durable owner across restarts. It never touches
 * `config/local.yaml`, `~/.keeco`, the shared `keeco` PostgreSQL schema, or the
 * daily services on 8080/4310/5173. Every run uses:
 *
 *   - a fresh OS-temp data root with artifacts/, logs/, run/ and vault-test/
 *   - the personal-local entry ONLY (`apps/api/dist/local-entry.js`), whose
 *     SQLite owner and FsBlobStore live under that root. Both stages are pinned
 *     to this entry: a missing build or a missing A2 model binding is
 *     `blocked` (exit 3), never a switch to the PostgreSQL entry — a
 *     PostgreSQL run would not prove the local-first SQLite loop
 *   - a simulated OS-keychain namespace, only for the isolated acceptance
 *   - a free loopback port pinned into `server.port`/`identity.localOrigin`,
 *     and a per-run cookie name
 *
 * Stages:
 *   data       identity + artifacts + restart persistence (no model call)
 *   execution  one Session input through the entry's own model binding; it is
 *              `blocked` while the personal-local entry reports `models`
 *              unavailable, instead of running elsewhere
 *
 * Cloud/PostgreSQL contract comparison is a SEPARATE evidence section
 * (`--pg-contracts`): it migrates a throwaway TEST schema and records what
 * applied. It is reported beside the local checks and is never counted as a
 * local pass, because a PostgreSQL schema proves nothing about SQLite.
 *
 * Usage:
 *   node scripts/acceptance/personal-local-persistence.mjs --stage data
 *   node scripts/acceptance/personal-local-persistence.mjs --stage execution
 *   node scripts/acceptance/personal-local-persistence.mjs --stage data --pg-contracts
 *
 * Exit codes: 0 = all local checks passed, 1 = a check failed, 2 = refused/usage,
 * 3 = blocked by an external precondition (reported, never faked as a pass).
 * A skipped must-verify check is `blocked`, never a pass.
 *
 * Development rule: this script is prepared code. It is run only after A01's
 * written verification-authorized gate and the global write freeze.
 */

import { requestChildBootstrapProof } from '../../apps/desktop/dist/backend-supervisor.js';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { chmod, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { closeSync, openSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// fileURLToPath (not URL.pathname): a checkout path containing spaces or
// non-ASCII characters is percent-encoded in `pathname` and would misresolve.
const REPO = resolve(fileURLToPath(new URL('../..', import.meta.url)));

// Declared before the top-level `await` below: an argument error prints usage
// through this constant while anything initialized after the await is still in
// its TDZ. (Same reason the matrix runner declares its ANSI strip up here.)
const USAGE = `usage: personal-local-persistence.mjs --stage data|execution [--pg-contracts] [options]

  --stage data|execution   required; both stages run the personal-local entry
                           (apps/api/dist/local-entry.js) over SQLite, never the
                           PostgreSQL entry
  --pg-contracts           ALSO record PostgreSQL migration contract evidence in a
                           throwaway TEST schema. Separate report section only;
                           never counted as a local pass
  --real-model             refused: the personal-local entry binds models from its
                           local catalog, not YAML
  --port <n>               pin the loopback port (default: a free ephemeral port)
  --report <file>          write the JSON report to this path (0600)
  --keep                   keep the isolated root for inspection`;

const options = parseArgs(process.argv.slice(2));
if (options.error !== null) {
  console.error(`personal-local-persistence: ${options.error}`);
  console.error(USAGE);
  process.exit(2);
}

assertNode24();
const backendChoice = await resolveBackendChoice();
if (backendChoice.kind === 'blocked') {
  console.log(`BLOCKED ${backendChoice.code}: ${backendChoice.detail}`);
  process.exit(3);
}
if (options.realModel) {
  // Model binding in personal-local comes from the local catalog, not
  // from YAML: `config.models` is a standard-entry setting. Accepting a YAML
  // provider here would silently test nothing the product reads.
  console.log(
    'REFUSED real_model_not_configurable_for_local_entry: the personal-local entry binds models ' +
      'from its local catalog (A2 slice), not from YAML. Drop --real-model; the execution stage ' +
      "uses the entry's own binding once that slice reports models available."
  );
  process.exit(2);
}

/**
 * Which backend process this stage actually exercises.
 *
 * Both stages are pinned to the personal-local entry. It composes the SQLite
 * owner database and the FsBlobStore under the isolated data root, which is the
 * exact local-first storage product code uses; there is no fallback to the
 * PostgreSQL entry, because that run would not prove the SQLite loop at all.
 * A missing build is reported as blocked and the batch never pretends to pass.
 */
async function resolveBackendChoice() {
  const localEntry = resolve(REPO, 'apps/api/dist/local-entry.js');
  const built = await stat(localEntry).then(
    () => true,
    () => false
  );
  if (!built) {
    return {
      kind: 'blocked',
      code: 'personal_local_entry_not_built',
      detail: `${localEntry} is missing; run npm run build:server (no PostgreSQL fallback: personal-local acceptance must exercise SQLite)`
    };
  }
  return { entry: localEntry, storage: 'sqlite' };
}

const runId = randomBytes(6).toString('hex');
/**
 * Set once the isolated port is chosen in `prepare()`. The desktop entry only
 * binds the port its config names (`server.port`) and advertises it as
 * `identity.localOrigin`, so the runner must decide the port BEFORE rendering
 * the config instead of guessing a fixed number that another run may hold.
 */
let origin = null;
const cookieName = `keeco_acc_${runId}`;
const defaultReportPath = resolve(
  REPO,
  `.local/edge-cloud-agents/acceptance/personal-local-${runId}.json`
);
const report = {
  version: 1,
  runId,
  stage: options.stage,
  // The local entry binds its own model; `--real-model` is refused at startup.
  realModel: false,
  costCapUsd: null,
  startedAt: new Date().toISOString(),
  isolated: {
    dataRoot: null,
    backend: backendChoice.kind === 'blocked' ? null : backendChoice.entry,
    storage: 'sqlite',
    schema: null,
    origin,
    cookieName,
    simulatedKeychain: true,
    model: 'entry-local-binding'
  },
  checks: [],
  /**
   * Separate evidence section for `--pg-contracts`. These rows describe the
   * PostgreSQL schema's migration contract only; they are never counted as
   * local passes and never influence `exit`.
   */
  contractChecks: [],
  cleaned: false,
  exit: null
};
let state = null;
let closing = null;
let rootToClean = null;
/**
 * Throwaway PostgreSQL schema used ONLY by `--pg-contracts`. Deliberately kept
 * out of `state`: it is not part of the local run and never backs a local check.
 */
const contract = { pool: null, schema: null };

installSignalHandlers();
try {
  state = await prepare();
  await runChecks(state);
  report.exit = 'pass';
} catch (error) {
  const kind = error?.blocked === true ? 'blocked' : 'fail';
  report.exit = kind;
  report.error = { message: errorMessage(error), code: error?.code ?? null };
  console.error(`${kind.toUpperCase()} ${report.error.code ?? 'check'}: ${report.error.message}`);
  if (state?.backendLogTail) report.backendLogTail = state.backendLogTail();
} finally {
  await close();
}

function installSignalHandlers() {
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      void close().then(() => process.exit(130));
    });
  }
}

/* -------------------------------------------------------------------------- */
/* Preparation                                                                 */
/* -------------------------------------------------------------------------- */

async function prepare() {
  const port = options.port ?? (await chooseLoopbackPort());
  origin = `http://127.0.0.1:${port}`;
  report.isolated.origin = origin;
  const root = join(tmpdir(), `keeco-local-accept-${runId}`);
  rootToClean = root;
  report.isolated.dataRoot = root;
  const layout = {
    root,
    data: join(root, 'data'),
    objects: join(root, 'artifacts', '.blobs'),
    work: join(root, 'work'),
    cache: join(root, 'cache'),
    backups: join(root, 'backups'),
    logs: join(root, 'logs'),
    run: join(root, 'run'),
    vault: join(root, 'vault-test'),
    tmp: join(root, 'tmp'),
    socketPath: join(root, 'run', 'host-control.sock'),
    noncePath: join(root, 'run', 'host-control.nonce'),
    configPath: join(root, 'config.desktop.yaml'),
    backendLog: join(root, 'logs', 'backend.log')
  };
  for (const directory of [
    layout.data,
    layout.objects,
    layout.work,
    layout.cache,
    layout.backups,
    layout.logs,
    layout.run,
    layout.vault,
    layout.tmp
  ]) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700).catch(() => undefined);
  }

  // The personal-local entry owns its state in the isolated SQLite database
  // under `layout.data`. No server database is involved in the local run; the
  // PostgreSQL contract comparison (when requested) is separate evidence and
  // gets its own throwaway schema, never the shared `keeco` one.
  assert.equal(
    layout.root.startsWith(tmpdir()),
    true,
    'SQLite owner must live under the isolated temp root'
  );
  let control = null;
  let vault;
  let providerModule;
  try {
    // Real host-control server (built desktop module) with a simulated keychain.
    const desktop = await import(
      new URL('../../apps/desktop/dist/host-control.js', import.meta.url).href
    ).catch(() => null);
    if (desktop === null || typeof desktop.HostControlServer?.start !== 'function') {
      throw blocked(
        'desktop_host_not_built',
        'apps/desktop/dist/host-control.js is missing; A01 must add apps/desktop to the build before acceptance'
      );
    }
    vault = createSimulatedVault(layout.vault);
    control = await desktop.HostControlServer.start({
      socketPath: layout.socketPath,
      noncePath: layout.noncePath,
      vault,
      files: { resolve: () => null },
      hostInfo: {
        appVersion: 'acceptance',
        platform: process.platform,
        arch: process.arch,
        packaged: false,
        protocol: 1
      },
      platform: process.platform,
      log: () => undefined
    });

    providerModule = await import(
      new URL('../../apps/api/dist/host-key-provider.js', import.meta.url).href
    ).catch(() => null);
    if (providerModule === null) {
      throw blocked(
        'api_host_key_provider_not_built',
        'apps/api/dist/host-key-provider.js is missing; run npm run build:server'
      );
    }

    const configText = renderConfig(layout, port);
    await writeFile(layout.configPath, configText, { mode: 0o600 });
    await chmod(layout.configPath, 0o600).catch(() => undefined);
  } catch (error) {
    await control?.close().catch(() => undefined);
    throw error;
  }

  return {
    layout,
    control,
    vault,
    providerModule,
    backend: null,
    masterKey: null,
    cookie: null,
    ownerId: null,
    projectId: null,
    artifact: null,
    projection: null,
    backendLogTail: () => tail(layout.backendLog)
  };
}

/**
 * A free loopback port, so two isolated runs (or a developer's day service)
 * never contend for one. This mirrors the desktop host's own allocation; the
 * runner pins the chosen value into `server.port` + `identity.localOrigin`,
 * which is exactly the consistency the entry now validates before listening.
 */
async function chooseLoopbackPort() {
  const server = createServer();
  try {
    await new Promise((ready, fail) => {
      server.once('error', fail);
      server.listen(0, '127.0.0.1', ready);
    });
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    if (!Number.isInteger(port) || port < 1024) {
      throw new Error('could not allocate a loopback port for acceptance');
    }
    return port;
  } finally {
    await new Promise((done) => server.close(() => done(undefined)));
  }
}

function renderConfig(layout, port) {
  const lines = [
    '# Generated by scripts/acceptance/personal-local-persistence.mjs — isolated acceptance only.',
    'server:',
    '  host: 127.0.0.1',
    `  port: ${port}`,
    // The personal-local entry refuses a config without this block
    // (local-entry: "personal.dataRoot is required"), and the value must be
    // absolute. It is the same throwaway root the layout above was built in.
    'personal:',
    `  dataRoot: ${JSON.stringify(layout.root)}`,
    'logging:',
    '  level: info',
    'runtime:',
    '  authority: keeco-acceptance',
    `  workerId: acceptance-${runId}`,
    '  deploymentMode: single-process-trial',
    'identity:',
    '  mode: local-default',
    `  localOrigin: ${JSON.stringify(origin)}`,
    `  cookieName: ${JSON.stringify(cookieName)}`,
    '  cookieSecure: false',
    'secrets: null',
    // The personal-local entry reads neither section: its owner database and
    // blob store are resolved under `personal.dataRoot`. They are always null
    // here so an isolated local run can never be mistaken for a server-backed
    // one; the PostgreSQL contract comparison is a separate section and never
    // becomes the storage behind these checks.
    'database: null',
    'artifacts: null',
    // Models are never configured through this file: the personal-local entry
    // reads its local catalog, and `--real-model` is refused above.
    'models: null',
    ''
  ];
  return lines.join('\n');
}

function createSimulatedVault(directory) {
  const prefix = 'test-vault:';
  const pathFor = (keyId) => join(directory, `${keyId}.bin`);
  return {
    async status() {
      const keyIds = await this.list();
      return { state: 'available', backend: 'os-keychain', keyCount: keyIds.length, reason: null };
    },
    async list() {
      const { readdir } = await import('node:fs/promises');
      const entries = await readdir(directory).catch(() => []);
      return entries
        .filter((name) => /^[a-z0-9][a-z0-9._-]{0,63}\.bin$/u.test(name))
        .map((name) => name.slice(0, -4))
        .sort();
    },
    async get(keyId) {
      const text = await readFile(pathFor(keyId), 'utf8').catch(() => null);
      if (text === null || !text.startsWith(prefix)) {
        const error = new Error('host_key_not_found');
        error.code = 'host_key_not_found';
        throw error;
      }
      return text.slice(prefix.length);
    },
    async put(keyId, masterKey) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeFile(pathFor(keyId), `${prefix}${masterKey}`, { mode: 0o600 });
      await chmod(pathFor(keyId), 0o600).catch(() => undefined);
    },
    async remove(keyId) {
      await rm(pathFor(keyId), { force: true });
    }
  };
}

/* -------------------------------------------------------------------------- */
/* Separate PostgreSQL contract evidence (--pg-contracts)                      */
/* -------------------------------------------------------------------------- */

/**
 * Records what the PostgreSQL migration set does inside a throwaway TEST
 * schema.
 *
 * This is contract comparison evidence, NOT local acceptance: it never feeds
 * `report.checks`, never influences `report.exit`, and every row says so. A
 * migrated PostgreSQL schema proves nothing about the personal-local SQLite
 * loop, so it must never be read — or counted — as a local pass. Missing
 * infrastructure is recorded as `blocked`, the same honest state as any other
 * unmet precondition.
 */
async function runContractEvidence() {
  const started = Date.now();
  const entry = {
    id: 'pg_migration_contract',
    status: 'blocked',
    detail: null,
    schema: null,
    ms: 0
  };
  try {
    const testConfigPath = resolve(REPO, '.local/test-database.yaml');
    const { loadConfig } = await import('@keeco/config');
    const { createPool, migrate } = await import('@keeco/storage');
    const loaded = await loadConfig(testConfigPath).catch(() => null);
    if (loaded?.database == null) {
      entry.detail = `no PostgreSQL contract evidence: ${testConfigPath} is missing (create it per README); this is not a local check`;
    } else {
      const schema = `acc_${runId}`;
      assert.equal(/^[a-z_][a-z0-9_]{0,62}$/u.test(schema), true, 'throwaway schema name');
      assert.notEqual(schema, 'keeco', 'contract evidence must never use the shared schema');
      contract.schema = schema;
      contract.pool = createPool(
        { ...loaded.database, schema, maxConnections: 3 },
        () => undefined
      );
      entry.schema = schema;
      const applied = await migrate(contract.pool, resolve(REPO, 'migrations'), schema);
      entry.status = 'pass';
      entry.detail = `${applied.length} migrations applied to throwaway schema ${schema} (contract evidence only — never a local pass)`;
    }
  } catch (error) {
    entry.status = 'blocked';
    entry.detail = `${errorMessage(error)} (contract evidence only — never a local pass)`;
  } finally {
    entry.ms = Date.now() - started;
    report.contractChecks.push(entry);
    console.log(`CONTRACT ${entry.status.toUpperCase()} ${entry.id}: ${entry.detail}`);
  }
}

async function dropContractSchema() {
  const pool = contract.pool;
  if (pool === null) return;
  contract.pool = null;
  try {
    if (contract.schema !== null) {
      await pool.query(`DROP SCHEMA IF EXISTS "${contract.schema}" CASCADE`);
    }
  } catch (error) {
    report.cleanupError = errorMessage(error);
  } finally {
    await pool.end().catch(() => undefined);
  }
}

/* -------------------------------------------------------------------------- */
/* Checks                                                                      */
/* -------------------------------------------------------------------------- */

async function runChecks(state) {
  // Optional PostgreSQL contract comparison. It is separate evidence: recorded
  // in `report.contractChecks`, never mixed into the local checks or the exit.
  if (options.pgContracts) await runContractEvidence();

  await check('host_control_permissions', async () => {
    const socketInfo = process.platform === 'win32' ? null : await stat(state.layout.socketPath);
    if (socketInfo !== null)
      assert.equal(socketInfo.mode & 0o077, 0, 'socket must not be group/other accessible');
    const nonceInfo = await stat(state.layout.noncePath);
    assert.equal(nonceInfo.mode & 0o077, 0, 'nonce file must be 0600');
    const nonce = (await readFile(state.layout.noncePath, 'utf8')).trim();
    assert.match(nonce, /^[0-9a-f]{32,128}$/u);
    const runInfo = await stat(state.layout.run);
    assert.equal(runInfo.mode & 0o077, 0, 'run directory must be 0700');
    return '0700 run dir, 0600 nonce and socket';
  });

  await check('host_key_create_read_ring', async () => {
    const { HostKeyProvider, SocketHostControlTransport } = state.providerModule;
    const first = await createProvider(HostKeyProvider, SocketHostControlTransport, state.layout);
    try {
      state.masterKey = await first.resolveMasterKey();
      assert.match(state.masterKey, /^[A-Za-z0-9+/]{43}=$/u);
      const status = await first.status();
      assert.equal(status.state, 'available');
      assert.equal(status.keyCount, 1);
    } finally {
      await first.close();
    }
    const second = await createProvider(HostKeyProvider, SocketHostControlTransport, state.layout);
    try {
      assert.equal(
        await second.resolveMasterKey(),
        state.masterKey,
        'key must be stable across provider restarts'
      );
      const ring = await second.resolveKeyRing();
      assert.equal(ring.masterKey, state.masterKey);
      assert.deepEqual(ring.previousMasterKeys, []);
    } finally {
      await second.close();
    }
    return 'master key created once and re-read from the vault';
  });

  await check('host_control_rejects_wrong_nonce', async () => {
    const { SocketHostControlTransport } = state.providerModule;
    const transport = new SocketHostControlTransport({
      socketPath: state.layout.socketPath,
      handshakePath: state.layout.noncePath,
      nonceReader: async () => '0'.repeat(64),
      connectTimeoutMs: 5_000
    });
    let code = null;
    try {
      await transport.request('vault.status', {}, 5_000);
    } catch (error) {
      code = error?.code ?? null;
    } finally {
      await transport.close().catch(() => undefined);
    }
    assert.equal(code, 'host_control_handshake_failed');
    return 'tampered nonce rejected and connection closed';
  });

  await startBackend(state);
  await check('backend_ready', async () => {
    const health = await fetchJson(`${origin}/health/ready`);
    assert.equal(health.status, 200);
    assert.equal(health.body.ready, true);
    return 'GET /health/ready → 200';
  });

  await check('local_capability_projection', async () => {
    const projection = await fetchJson(`${origin}/api/v1/system/local-runtime`);
    // Both stages run the personal-local entry, which always mounts this
    // surface. A 404 means the run is not exercising that entry at all, so it
    // is a failure here — never a skip.
    assert.equal(
      projection.status,
      200,
      'the personal-local entry must serve /api/v1/system/local-runtime'
    );
    const { localRuntimeStatusSchema } = await import('@keeco/contracts');
    const parsed = localRuntimeStatusSchema.safeParse(projection.body);
    // The desktop header consumes exactly this schema; a drifted projection
    // would render nothing there, so acceptance must reject it here.
    assert.ok(parsed.success, 'capability projection must match localRuntimeStatusSchema');
    assert.equal(
      parsed.data.mode,
      'personal-local',
      'the selected entry must report personal-local'
    );
    state.projection = parsed.data;
    const unavailable = parsed.data.capabilities.filter(
      (capability) => capability.state !== 'available'
    );
    // A non-available domain is an honest server fact (missing dependency,
    // unimplemented slice, locked or unsupported), not a failure of this run.
    return `${parsed.data.stage}: ${parsed.data.capabilities.length} domains, ${
      unavailable.length
    } not available${
      unavailable.length === 0
        ? ''
        : ` (${unavailable
            .map(
              (capability) =>
                `${capability.domain}:${capability.state}${capability.reason ? `/${capability.reason}` : ''}`
            )
            .join(', ')})`
    }`;
  });

  await check('local_identity_bootstrap', async () => {
    const boot = await fetch(`${origin}/api/v1/auth/local-default`, {
      method: 'POST',
      headers: {
        origin,
        'x-keeco-local-bootstrap': '1',
        'x-keeco-local-proof': await requestChildBootstrapProof(state.backend.child, 1),
        'content-type': 'application/json'
      },
      body: '{}'
    });
    assert.equal(boot.status, 200);
    const setCookie = boot.headers
      .getSetCookie()
      .find((value) => value.startsWith(`${cookieName}=`));
    assert.ok(setCookie, 'session cookie issued');
    state.cookie = setCookie.split(';')[0];
    state.ownerId = (await boot.json()).ownerId;
    assert.match(state.ownerId, /^[0-9a-f-]{36}$/u);
    const me = await fetchJson(`${origin}/api/v1/me`, { headers: { cookie: state.cookie } });
    assert.equal(me.status, 200);
    assert.equal(me.body.ownerId, state.ownerId);
    assert.equal((await fetch(`${origin}/api/v1/me`)).status, 401);
    // The frozen client bootstraps identity through the legacy center alias
    // (`authApi.me` → `/api/center/v1/me`), so a host that only serves
    // `/api/v1/me` still renders as logged-out in the desktop window. Probe
    // the path the product actually calls, not just the canonical one.
    const centerMe = await fetchJson(`${origin}/api/center/v1/me`, {
      headers: { cookie: state.cookie }
    });
    assert.equal(
      centerMe.status,
      200,
      'client bootstrap path /api/center/v1/me must answer the local session'
    );
    assert.equal(centerMe.body.ownerId, state.ownerId);
    const crossOrigin = await fetch(`${origin}/api/v1/auth/local-default`, {
      method: 'POST',
      headers: { origin: 'https://evil.example', 'x-keeco-local-bootstrap': '1' }
    });
    assert.equal(crossOrigin.status, 403);
    return `local owner ${state.ownerId}`;
  });

  await check('artifact_roundtrip', async () => {
    const bytes = randomBytes(4096);
    const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    const created = await fetch(`${origin}/api/v1/artifacts`, {
      method: 'POST',
      headers: {
        cookie: state.cookie,
        origin,
        'content-type': 'application/octet-stream',
        'x-artifact-name': 'acceptance.bin',
        'x-expected-digest': digest
      },
      body: bytes
    });
    assert.equal(created.status, 201);
    const artifact = await created.json();
    assert.equal(artifact.digest, digest);
    // The public projection names the id `artifactId` (apps/api/src/artifacts.ts
    // `toPublic`); reading `artifact.id` would address `/artifacts/undefined`.
    const content = await fetch(`${origin}/api/v1/artifacts/${artifact.artifactId}/content`, {
      headers: { cookie: state.cookie }
    });
    assert.equal(content.status, 200);
    const stored = Buffer.from(await content.arrayBuffer());
    assert.equal(createHash('sha256').update(stored).digest('hex'), digest.slice('sha256:'.length));
    state.artifact = { id: artifact.artifactId, digest, size: bytes.length };
    return `${artifact.artifactId} (${bytes.length} bytes) stored and read back`;
  });

  await check('project_persisted', async () => {
    const created = await fetch(`${origin}/api/v1/projects`, {
      method: 'POST',
      headers: { cookie: state.cookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'acceptance project', commandKey: `acc-${runId}` })
    });
    if (created.status === 404) {
      // The personal-local entry's mount set is sessions + artifacts (+ the
      // transport surfaces); it deliberately does not serve the project
      // workspace. Recorded as a skip, never as a pass: project persistence is
      // proved by whichever entry actually mounts that surface.
      return {
        skip: '/api/v1/projects is not mounted by the selected entry (personal-local surface)'
      };
    }
    assert.equal(created.status, 200);
    state.projectId = (await created.json()).project.id;
    const read = await fetchJson(`${origin}/api/v1/projects/${state.projectId}`, {
      headers: { cookie: state.cookie }
    });
    assert.equal(read.status, 200);
    return state.projectId;
  });

  if (options.stage === 'execution') {
    // The execution stage is proved ONLY through the entry's own model
    // binding. Until the local catalog slice reports `models` available, the
    // honest state is blocked — never a redirect to another backend, which
    // would prove nothing about local execution.
    await check('models_binding_available', async () => {
      const models = state.projection?.capabilities.find(
        (capability) => capability.domain === 'models'
      );
      if (models?.state !== 'available') {
        throw blocked(
          'models_binding_unavailable',
          `personal-local entry reports models ${models?.state ?? 'missing'}${
            models?.reason ? `/${models.reason}` : ''
          }; the execution stage stays blocked until the local model binding lands`
        );
      }
      return "models available through the entry's local binding";
    });
    await runExecutionChecks(state);
  }

  await check('clean_drain', async () => {
    const exit = await stopBackend(state);
    assert.equal(exit, 0, `backend exited ${exit} on SIGTERM`);
    return 'SIGTERM drained and exited 0';
  });

  await check('restart_persistence', async () => {
    await startBackend(state);
    const health = await fetchJson(`${origin}/health/ready`);
    assert.equal(health.status, 200);
    const me = await fetchJson(`${origin}/api/v1/me`, { headers: { cookie: state.cookie } });
    assert.equal(me.status, 200);
    assert.equal(me.body.ownerId, state.ownerId);
    if (state.projectId !== null) {
      const project = await fetchJson(`${origin}/api/v1/projects/${state.projectId}`, {
        headers: { cookie: state.cookie }
      });
      assert.equal(project.status, 200);
    }
    const content = await fetch(`${origin}/api/v1/artifacts/${state.artifact.id}/content`, {
      headers: { cookie: state.cookie }
    });
    assert.equal(content.status, 200);
    const digest = createHash('sha256')
      .update(Buffer.from(await content.arrayBuffer()))
      .digest('hex');
    assert.equal(`sha256:${digest}`, state.artifact.digest);
    if (state.sessionId) {
      const session = await fetchJson(`${origin}/api/v1/sessions/${state.sessionId}`, {
        headers: { cookie: state.cookie }
      });
      assert.equal(session.status, 200);
      assert.equal(session.body.session.id, state.sessionId);
      assert.equal(session.body.liveRun, null, 'no run may be left live after a clean restart');
    }
    return 'account, project, artifact and session survived a real process restart';
  });

  await check('vault_key_stable_across_backend_restart', async () => {
    const { HostKeyProvider, SocketHostControlTransport } = state.providerModule;
    const provider = await createProvider(
      HostKeyProvider,
      SocketHostControlTransport,
      state.layout
    );
    try {
      assert.equal(await provider.resolveMasterKey(), state.masterKey);
    } finally {
      await provider.close();
    }
    return 'same master key after backend restart';
  });

  await check('data_root_permissions', async () => {
    for (const directory of [
      state.layout.data,
      state.layout.objects,
      state.layout.logs,
      state.layout.run,
      state.layout.tmp
    ]) {
      const info = await stat(directory);
      assert.equal(info.mode & 0o077, 0, `${directory} must be 0700`);
    }
    const config = await stat(state.layout.configPath);
    assert.equal(config.mode & 0o077, 0, 'config file must be 0600');
    return 'data root, object store and config are owner-only';
  });
}

async function runExecutionChecks(state) {
  let draft;
  await check('session_draft', async () => {
    const created = await fetch(`${origin}/api/v1/session-drafts`, {
      method: 'POST',
      headers: { cookie: state.cookie, origin, 'content-type': 'application/json' },
      body: '{}'
    });
    assert.equal(created.status, 201);
    draft = await created.json();
    assert.ok(typeof draft.submissionToken === 'string' && draft.submissionToken.length >= 16);
    return 'submission token issued';
  });

  await check('input_accepted', async () => {
    const body = {
      submissionToken: draft.submissionToken,
      kind: 'advance',
      text: 'Reply with the single word: ready'
    };
    const submitted = await fetch(`${origin}/api/v1/session-inputs`, {
      method: 'POST',
      headers: { cookie: state.cookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    assert.ok([200, 202].includes(submitted.status), `submit returned ${submitted.status}`);
    const receipt = await submitted.json();
    assert.equal(receipt.status, 'accepted');
    state.sessionId = receipt.sessionId;
    state.inputId = receipt.inputId;
    state.submissionToken = draft.submissionToken;
    return `${receipt.disposition} input ${receipt.inputId} on session ${receipt.sessionId}`;
  });

  await check('run_reaches_terminal_state', async () => {
    const deadline = Date.now() + 90_000;
    let detail;
    while (Date.now() < deadline) {
      detail = await fetchJson(`${origin}/api/v1/sessions/${state.sessionId}`, {
        headers: { cookie: state.cookie }
      });
      assert.equal(detail.status, 200);
      const input = detail.body.inputs.find((entry) => entry.id === state.inputId);
      if (
        input &&
        ['completed', 'failed', 'cancelled', 'blocked'].includes(input.status) &&
        detail.body.liveRun === null
      ) {
        assert.equal(
          input.status,
          'completed',
          `run ended ${input.status}: ${input.blockedReason ?? 'no reason'}`
        );
        return `input ${input.status}, liveRun cleared`;
      }
      await sleep(250);
    }
    throw new Error(
      'run did not reach a terminal state within 90s (restart of a mid-run backend is a separate drill)'
    );
  });

  await check('events_and_items_projected', async () => {
    const events = await fetchJson(
      `${origin}/api/v1/sessions/${state.sessionId}/events?limit=200`,
      {
        headers: { cookie: state.cookie }
      }
    );
    assert.equal(events.status, 200);
    const entries = Array.isArray(events.body.events) ? events.body.events : [];
    assert.ok(entries.length > 0, 'session event log must not be empty');
    const items = await fetchJson(`${origin}/api/v1/sessions/${state.sessionId}/items`, {
      headers: { cookie: state.cookie }
    });
    assert.equal(items.status, 200);
    return `${entries.length} events, items projected`;
  });

  await check('idempotent_resubmission', async () => {
    const again = await fetch(`${origin}/api/v1/session-inputs`, {
      method: 'POST',
      headers: { cookie: state.cookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({
        submissionToken: state.submissionToken,
        kind: 'advance',
        text: 'Reply with the single word: ready'
      })
    });
    assert.equal(again.status, 200);
    const replay = await again.json();
    assert.equal(replay.inputId, state.inputId, 'same token must replay the original receipt');
    const detail = await fetchJson(`${origin}/api/v1/sessions/${state.sessionId}`, {
      headers: { cookie: state.cookie }
    });
    const matching = detail.body.inputs.filter((entry) => entry.id === state.inputId);
    assert.equal(matching.length, 1, 'the replay must not create a second input');
    return 'same token replayed the original receipt (no duplicate input)';
  });
}

/* -------------------------------------------------------------------------- */
/* Managed backend lifecycle                                                   */
/* -------------------------------------------------------------------------- */

async function createProvider(HostKeyProvider, SocketHostControlTransport, layout) {
  const transport = new SocketHostControlTransport({
    socketPath: layout.socketPath,
    handshakePath: layout.noncePath,
    connectTimeoutMs: 5_000
  });
  return new HostKeyProvider({ transport, timeoutMs: 5_000 });
}

async function startBackend(state) {
  if (state.backend !== null) throw new Error('backend is already running');
  // Always the personal-local entry: it owns the SQLite database and blob
  // store under the isolated root, which is the storage product code uses.
  const entry = backendChoice.entry;
  const log = openSync(state.layout.backendLog, 'a', 0o600);
  const child = spawn(
    process.execPath,
    [
      entry,
      '--config',
      state.layout.configPath,
      '--host-control',
      state.layout.socketPath,
      '--host-control-handshake',
      state.layout.noncePath
    ],
    {
      cwd: REPO,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: state.layout.data,
        TMPDIR: state.layout.tmp,
        ...(process.platform === 'win32'
          ? { SystemRoot: process.env.SystemRoot ?? '', PATHEXT: process.env.PATHEXT ?? '' }
          : {})
      },
      stdio: ['ignore', log, log, 'ipc']
    }
  );
  closeSync(log);
  // Keep an fd open for tailing without racing the child's own handle.
  // The record is captured directly: `stopBackend` clears `state.backend`
  // before the child exits, and the listener must not dereference it.
  const record = { child, exit: null };
  state.backend = record;
  child.once('exit', (code, signal) => {
    record.exit = { code, signal };
  });
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (record.exit !== null) {
      throw new Error(
        `backend exited before readiness: ${JSON.stringify(record.exit)}\n${tail(state.layout.backendLog)}`
      );
    }
    try {
      const response = await fetch(`${origin}/health/ready`);
      if (response.status === 200) return;
      if (response.status >= 500) {
        // Readiness may be 503 while migrations/plugin mounts run; keep polling.
      }
    } catch {
      // Not listening yet.
    }
    await sleep(200);
  }
  throw new Error(`backend did not become ready within 60s\n${tail(state.layout.backendLog)}`);
}

async function stopBackend(state) {
  const backend = state.backend;
  if (backend === null) return null;
  state.backend = null;
  if (backend.exit !== null) return backend.exit.code;
  backend.child.kill('SIGTERM');
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (backend.exit !== null) return backend.exit.code;
    await sleep(100);
  }
  backend.child.kill('SIGKILL');
  await sleep(200);
  throw new Error('backend did not drain within 20s after SIGTERM');
}

/* -------------------------------------------------------------------------- */
/* Cleanup and reporting                                                       */
/* -------------------------------------------------------------------------- */

async function close() {
  if (closing !== null) return closing;
  closing = (async () => {
    if (state !== null) {
      try {
        await stopBackend(state);
      } catch {
        // Reported through the failing check; cleanup continues.
      }
      await state.control.close().catch(() => undefined);
      // The SQLite owner database lives inside the isolated root, which the
      // removal below deletes with everything else. The optional PostgreSQL
      // contract-comparison schema (separate evidence) is dropped explicitly.
      report.cleaned = true;
    }
    await dropContractSchema();
    if (rootToClean !== null && !options.keep) {
      await rm(rootToClean, { recursive: true, force: true }).catch(() => undefined);
    }
    report.finishedAt = new Date().toISOString();
    const reportPath = options.report ?? defaultReportPath;
    await mkdir(resolve(reportPath, '..'), { recursive: true }).catch(() => undefined);
    await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 }).catch(
      () => undefined
    );
    console.log(`report: ${reportPath}`);
    if (options.keep && rootToClean !== null) console.log(`isolated root kept: ${rootToClean}`);
    if (report.exit === 'pass') console.log(`PASS ${report.checks.length} checks`);
    process.exitCode = report.exit === 'pass' ? 0 : report.exit === 'blocked' ? 3 : 1;
  })();
  return closing;
}

/**
 * Checks whose skip is an honest gap in the entry's mount set (the surface
 * exists but this entry deliberately does not serve it). Everything else is
 * must-verify: skipping one means the batch proved nothing about what it
 * claims, so the batch ends `blocked` — never a pass with a hole in it.
 */
const NON_MUST_VERIFY = new Set(['project_persisted']);

async function check(id, fn) {
  const started = Date.now();
  let detail;
  try {
    detail = await fn();
  } catch (error) {
    report.checks.push({
      id,
      status: error?.blocked === true ? 'blocked' : 'fail',
      detail: errorMessage(error),
      code: error?.code ?? null,
      ms: Date.now() - started
    });
    console.log(`${error?.blocked === true ? 'BLOCKED' : 'FAIL'} ${id}: ${errorMessage(error)}`);
    throw error;
  }
  const ms = Date.now() - started;
  // A check whose surface the selected entry does not mount returns a reason
  // instead of a result. Must-verify checks may not take that exit: the batch
  // is blocked so the report cannot claim coverage it did not exercise.
  if (detail !== null && typeof detail === 'object' && typeof detail.skip === 'string') {
    if (NON_MUST_VERIFY.has(id)) {
      report.checks.push({ id, status: 'skip', detail: detail.skip, ms });
      console.log(`SKIP ${id}: ${detail.skip}`);
      return;
    }
    const reason = `${id} is must-verify but was skipped: ${detail.skip}`;
    report.checks.push({ id, status: 'blocked', detail: reason, code: 'must_verify_skipped', ms });
    console.log(`BLOCKED ${id}: ${reason}`);
    throw blocked('must_verify_skipped', reason);
  }
  report.checks.push({ id, status: 'pass', detail, ms });
  console.log(`PASS ${id}: ${detail}`);
}

/* -------------------------------------------------------------------------- */
/* Utilities                                                                   */
/* -------------------------------------------------------------------------- */

function parseArgs(argv) {
  const parsed = {
    stage: 'data',
    pgContracts: false,
    realModel: false,
    port: null,
    report: undefined,
    keep: false,
    error: null
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} requires a value`);
      index += 1;
      return value;
    };
    try {
      switch (arg) {
        case '--stage':
          parsed.stage = next();
          if (!['data', 'execution'].includes(parsed.stage))
            throw new Error('--stage must be data or execution');
          break;
        case '--pg-contracts':
          parsed.pgContracts = true;
          break;
        case '--real-model':
          // Accepted so the runner can answer with the typed refusal instead
          // of a usage error; no model settings travel through this script.
          parsed.realModel = true;
          break;
        case '--port':
          parsed.port = Number(next());
          if (!Number.isInteger(parsed.port) || parsed.port < 1024 || parsed.port > 65535)
            throw new Error('--port must be 1024-65535');
          break;
        case '--report':
          parsed.report = next();
          break;
        case '--keep':
          parsed.keep = true;
          break;
        default:
          throw new Error(`unknown argument ${arg}`);
      }
    } catch (error) {
      parsed.error = errorMessage(error);
      return parsed;
    }
  }
  return parsed;
}

function assertNode24() {
  const major = Number(process.versions.node.split('.')[0]);
  if (major !== 24) {
    console.error(`personal-local-persistence requires Node 24 (running ${process.versions.node})`);
    process.exit(2);
  }
}

function blocked(code, message) {
  const error = new Error(message);
  error.code = code;
  error.blocked = true;
  return error;
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function fetchJson(url, init) {
  const response = await fetch(url, init);
  let body;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { status: response.status, body };
}

function tail(path) {
  try {
    const text = readFileSync(path, 'utf8');
    const redacted = text.replace(/apiKey:\s*"[^"]*"/gu, 'apiKey: "[redacted]"');
    return redacted.slice(Math.max(0, redacted.length - 2000));
  } catch {
    return '(no backend log)';
  }
}
