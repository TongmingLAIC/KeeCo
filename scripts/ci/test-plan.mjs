import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { globSync, mkdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { isPluginPath, productTestPaths } from './system-scope.mjs';
import { queuedSuites } from './backend-queue.mjs';
import { validateCriticalPlan } from './critical-tests.mjs';
import { clientBackendFiles, scopePolicy } from './impact.mjs';
import {
  assertFiles,
  ciDirectory,
  identity,
  readJson,
  relativeFile,
  root,
  writeJson
} from './common.mjs';

const sqliteFiles = [
  'tests/setup-contract.test.ts',
  'tests/sqlite-driver-conformance.test.ts',
  'tests/personal-local-device-trust.test.ts',
  'tests/personal-local-operation-surface.test.ts',
  'tests/app-store-skill-root.local.test.ts',
  'tests/plugin-sqlite-migrations.test.ts',
  'tests/session-admission-sqlite.test.ts',
  'tests/capability-grant-authority.sqlite.test.ts',
  'tests/model-catalog-sqlite.test.ts',
  'tests/artifact-guarded-import.sqlite.test.ts',
  'tests/sqlite-automation.test.ts',
  'tests/thermal-performance-indexes.test.ts'
];

// Desktop host contracts without POSIX-only assumptions; the Windows runner repeats them.
const windowsDesktopFiles = [
  'tests/desktop-channel.test.ts',
  'tests/desktop-control.test.ts',
  'tests/desktop-host-control-windows.test.ts',
  'tests/desktop-lifecycle-policy.test.ts',
  'tests/desktop-local-files.test.ts',
  'tests/desktop-local-folder-trust.test.ts',
  'tests/desktop-manual-updates.test.ts',
  'tests/desktop-menu.test.ts',
  'tests/desktop-native-dialog-presenter.test.ts',
  'tests/desktop-renderer-recovery.test.ts',
  'tests/desktop-system-audio.test.ts',
  'tests/desktop-update-provider.test.ts',
  'tests/desktop-updates.test.ts',
  'tests/desktop-vault.test.ts',
  'tests/desktop-version.test.ts',
  'tests/desktop-window-security.test.ts'
];
const windowsFiles = [...sqliteFiles, ...windowsDesktopFiles];

// These groups repeat files that a Linux job already owns.
const repeatedGroups = ['scanner-macos', 'desktop-windows'];

export function isPluginModuleUnitTest(file) {
  return /^packages\/plugins\/src\/modules\/[^/]+\/tests\/.*\.test\.tsx?$/.test(file);
}

export function suiteDefinitions(
  directory = root,
  macos = false,
  scope = 'system',
  windows = false
) {
  const policy = scopePolicy(scope);
  if (!policy['client-tests'] && !policy['plugin-tests']) return {};
  const suites = {};
  if (policy['plugin-tests']) {
    const pluginModuleTests = globSync(
      [
        'packages/plugins/src/modules/*/tests/**/*.test.ts',
        'packages/plugins/src/modules/*/tests/**/*.test.tsx'
      ],
      { cwd: directory }
    ).sort();
    suites['plugin-unit'] = {
      group: 'plugin-unit',
      cwd: '.',
      args: ['--project=unit', '--testTimeout=60000', '--hookTimeout=60000', ...pluginModuleTests],
      pluginOnly: true
    };
  }
  if (!policy['client-tests']) return suites;
  const scannerFiles = globSync(
    ['tests/app-store-external-*.test.ts', 'tests/skill-external-*.test.ts'],
    { cwd: directory }
  ).sort();
  assert(scannerFiles.length > 0, 'Scanner tests missing');
  const dedicatedFiles = [...sqliteFiles, ...scannerFiles].sort();
  const selectedBackend =
    scope === 'system'
      ? []
      : clientBackendFiles(directory).filter(
          (file) => !isPluginPath(file) && !dedicatedFiles.includes(file)
        );
  if (scope !== 'system') assert(selectedBackend.length > 0, 'Client boundary tests missing');
  for (const project of ['unit', 'serial']) {
    suites[`backend-${project}`] = {
      group: `backend-${project}`,
      cwd: '.',
      args: [`--project=${project}`, '--testTimeout=180000', ...selectedBackend],
      excludeFiles: dedicatedFiles
    };
  }
  for (let index = 1; index <= 2; index++) {
    suites[`client-${index}`] = {
      group: 'client',
      cwd: 'src/client',
      args: [`--shard=${index}/2`]
    };
  }
  if (scope === 'system') {
    suites.sqlite = { group: 'sqlite', cwd: '.', args: sqliteFiles };
    suites['scanner-linux'] = {
      group: 'scanner-linux',
      cwd: '.',
      args: ['--maxWorkers=2', ...scannerFiles]
    };
    if (macos) suites['scanner-macos'] = { ...suites['scanner-linux'], group: 'scanner-macos' };
    if (windows)
      suites['desktop-windows'] = { group: 'desktop-windows', cwd: '.', args: windowsFiles };
  }
  return suites;
}

export function vitestCommand(directory, suite) {
  const cwd = resolve(directory, suite.cwd);
  const require = createRequire(join(cwd, 'package.json'));
  return { cwd, cli: join(dirname(require.resolve('vitest/package.json')), 'vitest.mjs') };
}

export function suiteEnvironment(suite, systemOnly = true) {
  const env = { ...process.env };
  delete env.KEECO_CI_DEDICATED_TEST_EXCLUDES;
  delete env.KEECO_CI_HOOK_TIMEOUT;
  delete env.KEECO_CI_PLUGIN_TESTS_ONLY;
  if (suite.group?.startsWith('backend-')) env.KEECO_CI_HOOK_TIMEOUT = '120000';
  if (suite.pluginOnly) {
    delete env.KEECO_CI_PLUGIN_TEST_EXCLUDES;
    env.KEECO_CI_PLUGIN_TESTS_ONLY = '1';
    return env;
  }
  if (systemOnly) {
    const client = suite.cwd === 'src/client';
    const files = productTestPaths.filter((file) =>
      file.startsWith(client ? 'src/client/' : 'tests/')
    );
    env.KEECO_CI_PLUGIN_TEST_EXCLUDES = JSON.stringify(
      client ? files.map((file) => file.slice('src/client/'.length)) : files
    );
    if (!client && suite.excludeFiles?.length)
      env.KEECO_CI_DEDICATED_TEST_EXCLUDES = JSON.stringify(suite.excludeFiles);
  } else {
    delete env.KEECO_CI_PLUGIN_TEST_EXCLUDES;
  }
  return env;
}

export function discover(directory, suite, output, systemOnly = true) {
  return discoverBatch(directory, { suite }, output, systemOnly).suite;
}

function discoveryKey(suite) {
  return JSON.stringify([
    suite.cwd,
    suite.args.filter((arg) => !arg.startsWith('--shard=')),
    suite.excludeFiles ?? [],
    Boolean(suite.pluginOnly)
  ]);
}

export function discoverBatch(directory, suites, output, systemOnly = true) {
  const entries = Object.entries(suites);
  assert(entries.length > 0, 'Empty discovery batch');
  const suite = entries[0][1];
  assert(
    entries.every(([, candidate]) => discoveryKey(candidate) === discoveryKey(suite)),
    'A discovery batch must use the same working directory, project and filters'
  );
  const { cwd } = vitestCommand(directory, suite);
  mkdirSync(resolve(output, '..'), { recursive: true });
  rmSync(output, { force: true });
  execFileSync(
    process.execPath,
    [
      join(root, 'scripts/ci/discover-tests.mjs'),
      JSON.stringify(Object.fromEntries(entries.map(([name, spec]) => [name, spec.args]))),
      output
    ],
    {
      cwd,
      env: suiteEnvironment(suite, systemOnly),
      stdio: 'inherit'
    }
  );
  const results = readJson(output);
  assert.deepEqual(Object.keys(results).sort(), Object.keys(suites).sort(), 'Missing discovery');
  return Object.fromEntries(
    Object.entries(results).map(([name, entries]) => {
      const files = entries.map((entry) => relativeFile(directory, entry.file));
      assert(files.length > 0, `Test discovery returned no files: ${name}`);
      assert.equal(new Set(files).size, files.length, 'Test files assigned to multiple projects');
      return [name, files.sort()];
    })
  );
}

export function validatePlan(plan) {
  assert.equal(plan.version, 1);
  if (plan.scope === 'docs') {
    assert.deepEqual(plan.suites, {}, `${plan.scope} must not schedule test suites`);
    assert.deepEqual(plan.groups, {}, `${plan.scope} must not schedule test groups`);
    return;
  }
  assert(Object.keys(plan.suites).length > 0, 'Empty test plan');
  for (const [group, expected] of Object.entries(plan.groups)) {
    assert(expected.length > 0, `Empty test group: ${group}`);
    const actual = Object.values(plan.suites)
      .filter((suite) => suite.group === group)
      .flatMap((suite) => suite.files);
    assertFiles(actual, expected, group);
  }
  const linuxFiles = Object.entries(plan.groups)
    .filter(([group]) => !repeatedGroups.includes(group))
    .flatMap(([, files]) => files);
  assert.equal(new Set(linuxFiles).size, linuxFiles.length, 'Test file assigned to multiple jobs');
  const deferredPlugin = plan.deferredPluginTests ?? [];
  assert.equal(
    new Set(deferredPlugin).size,
    deferredPlugin.length,
    'Duplicate deferred plugin test'
  );
  // Tests inside plugin packages are owned by that package; external plugin
  // tests must be explicitly listed in plugin-test-owners.json.
  const unclaimed = deferredPlugin.filter((file) => !isPluginPath(file));
  assert.deepEqual(unclaimed, [], `Deferred plugin test has no owner: ${unclaimed[0]}`);
  if (plan.groups['plugin-unit']) {
    const deferredModuleUnit = deferredPlugin.filter(isPluginModuleUnitTest);
    assert.deepEqual(
      deferredModuleUnit,
      [],
      `Backend plugin-module test must be scheduled in plugin-unit: ${deferredModuleUnit[0]}`
    );
  }
  const deferred = plan.deferredSystemTests ?? [];
  assert.equal(new Set(deferred).size, deferred.length, 'Duplicate out-of-scope test');
  assert(!deferred.some((file) => linuxFiles.includes(file)), 'Scheduled test marked out of scope');
  if (plan.scope === 'system')
    assert.deepEqual(deferred, [], 'Full system scope must not defer system tests');
  if (plan.groups['scanner-macos'])
    assertFiles(
      plan.groups['scanner-macos'],
      plan.groups['scanner-linux'] ?? [],
      'macOS scanner parity'
    );
  if (plan.groups['desktop-windows']) {
    const sqlite = plan.groups.sqlite ?? [];
    assertFiles(
      plan.groups['desktop-windows'].filter((file) => sqlite.includes(file)),
      sqlite,
      'Windows SQLite parity'
    );
    assert(
      plan.groups['desktop-windows'].every((file) => linuxFiles.includes(file)),
      'Windows test without a Linux owner'
    );
  }
  const dedicatedFiles = [...(plan.groups.sqlite ?? []), ...(plan.groups['scanner-linux'] ?? [])];
  for (const [name, suite] of Object.entries(plan.suites)) {
    assert(Object.hasOwn(plan.groups, suite.group), `Unknown test group: ${name}`);
    assert(suite.files.length > 0, `Empty test shard: ${name}`);
    if (suite.pluginOnly || suite.group === 'plugin-unit') {
      assert(suite.files.every(isPluginPath), `Non-plugin test in plugin plan: ${name}`);
    } else {
      assert(!suite.files.some(isPluginPath), `Plugin test in system plan: ${name}`);
    }
    if (suite.group.startsWith('backend-') && (!plan.scope || plan.scope === 'system'))
      assertFiles(suite.excludeFiles ?? [], dedicatedFiles, `Dedicated job exclusions: ${name}`);
  }
}

export function validateScopePlan(plan, directory = root, macos = false, windows = false) {
  const definitions = suiteDefinitions(directory, macos, plan.scope, windows);
  const expected = queuedSuites(definitions, plan.groups, plan.scope);
  assert.deepEqual(
    Object.keys(plan.suites).sort(),
    Object.keys(expected).sort(),
    'Incomplete test plan'
  );
  for (const [name, definition] of Object.entries(expected)) {
    const { files, ...actual } = plan.suites[name];
    const { files: plannedFiles, ...selection } = definition;
    assert.deepEqual(actual, selection, `Suite selection changed: ${name}`);
    if (plannedFiles) assert.deepEqual(files, plannedFiles, `Batch membership changed: ${name}`);
  }
  if (plan.scope === 'client' || plan.scope === 'client-docs') {
    const selected = definitions['backend-serial'].args.filter((arg) => !arg.startsWith('--'));
    const actual = Object.values(plan.suites)
      .filter((suite) => suite.group.startsWith('backend-'))
      .flatMap((suite) => suite.files);
    assertFiles(actual, selected, 'All client boundary tests');
  }
  validatePlan(plan);
  validateCriticalPlan(plan);
}

export function createPlan(
  directory,
  destination,
  macos = false,
  scope = 'system',
  windows = false
) {
  assert(scopePolicy(scope).prepare, 'Plugin-only changes do not need a test plan');
  const suites = suiteDefinitions(directory, macos, scope, windows);
  // Discover each project/filter combination once, then ask its configured
  // Vitest sequencer for every shard and retain the full coverage comparison.
  const batches = new Map();
  for (const [name, suite] of Object.entries(suites)) {
    const key = discoveryKey(suite);
    if (!batches.has(key)) batches.set(key, {});
    const batch = batches.get(key);
    batch[name] = suite;
    batch[`${suite.group}.all`] = {
      ...suite,
      args: suite.args.filter((arg) => !arg.startsWith('--shard='))
    };
  }
  const discovery = {};
  for (const batch of batches.values()) {
    Object.assign(
      discovery,
      discoverBatch(directory, batch, join(destination, `${Object.keys(batch)[0]}.discovery.json`))
    );
  }
  const groups = {};
  for (const [name, suite] of Object.entries(suites)) {
    suite.files = discovery[name];
    if (name === 'sqlite') assertFiles(suite.files, sqliteFiles, 'SQLite contracts');
    if (name === 'desktop-windows')
      assertFiles(suite.files, windowsFiles, 'Windows desktop contracts');
    groups[suite.group] = discovery[`${suite.group}.all`];
  }
  // Independently account for full local discovery. Omitted tests must either
  // have a known plugin owner or be outside the selected UI-only impact scope.
  const policy = scopePolicy(scope);
  const deferredPluginTests = [];
  const deferredSystemTests = [];
  const accountingLanes = policy['client-tests']
    ? [
        [
          'backend',
          '.',
          Object.entries(groups)
            .filter(
              ([group]) =>
                group.startsWith('backend-') || group === 'sqlite' || group === 'scanner-linux'
            )
            .flatMap(([, files]) => files)
        ],
        ['client', 'src/client', groups.client]
      ]
    : policy['plugin-tests']
      ? [['backend', '.', []]]
      : [];
  for (const [name, cwd, included] of accountingLanes) {
    const all = discover(
      directory,
      { cwd, args: [] },
      join(destination, `${name}.all.json`),
      false
    );
    const systemFiles = all.filter((file) => !isPluginPath(file));
    if (policy['client-tests']) {
      const selected =
        name === 'backend' && scope !== 'system'
          ? systemFiles.filter((file) => suites['backend-serial'].args.includes(file))
          : systemFiles;
      assertFiles(included, selected, `All ${name} ${scope} tests`);
      deferredSystemTests.push(...systemFiles.filter((file) => !selected.includes(file)));
    }
    const scheduledPlugin = name === 'backend' ? (groups['plugin-unit'] ?? []) : [];
    if (name === 'backend' && policy['plugin-tests']) {
      const expectedPluginUnit = all.filter(isPluginModuleUnitTest);
      assertFiles(scheduledPlugin, expectedPluginUnit, 'All backend plugin-unit tests');
    }
    const scheduledPluginSet = new Set(scheduledPlugin);
    deferredPluginTests.push(
      ...all.filter((file) => isPluginPath(file) && !scheduledPluginSet.has(file))
    );
  }
  const plan = {
    version: 1,
    ...identity(directory),
    scope,
    suites: queuedSuites(suites, groups, scope),
    groups,
    deferredPluginTests: deferredPluginTests.sort(),
    deferredSystemTests: deferredSystemTests.sort()
  };
  validateScopePlan(plan, directory, macos, windows);
  writeJson(join(destination, 'plan.json'), plan);
  return plan;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  createPlan(
    root,
    join(ciDirectory, 'plan'),
    process.env.ENABLE_MACOS_SCANNER === 'true',
    process.env.CI_SCOPE || 'system',
    process.env.ENABLE_WINDOWS_DESKTOP === 'true'
  );
}
