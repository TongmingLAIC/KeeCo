import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { parse } from 'yaml';
import { changedScope, classifyPaths } from './system-scope.mjs';
import { packBuild, restoreBuild } from './build-artifact.mjs';
import { releaseBuildStorage } from './release-build-storage.mjs';
import { digest, relativeFile, root, writeJson } from './common.mjs';
import { summarizeResults, validateResult } from './run-tests.mjs';
import {
  discover,
  discoverBatch,
  suiteDefinitions,
  suiteEnvironment,
  validatePlan,
  validateScopePlan
} from './test-plan.mjs';
import { backendMatrix, clientBackendFiles, scopePolicy, scopes } from './impact.mjs';
import { requiredJobs, verifyJobs, verifyReports } from './verify.mjs';
import {
  criticalBackendFiles,
  criticalClientFiles,
  permissionMatrixMinimums,
  nativeRecoveryMinimums,
  officePermissionMinimums,
  projectWorkspaceMinimums,
  validateCriticalPlan,
  validateCriticalResult
} from './critical-tests.mjs';

const context = { sha: 'a'.repeat(40), runId: '123' };

function evidence() {
  const plan = {
    version: 1,
    ...context,
    groups: { backend: ['tests/a.test.ts', 'tests/b.test.ts'] },
    suites: {
      first: { group: 'backend', files: ['tests/a.test.ts'] },
      second: { group: 'backend', files: ['tests/b.test.ts'] }
    }
  };
  const reports = Object.entries(plan.suites).map(([suite, spec]) => ({
    version: 1,
    ...context,
    planDigest: 'digest',
    suite,
    attempt: 1,
    exitCode: 0,
    result: {
      success: true,
      passed: 1,
      failed: 0,
      skipped: 0,
      todo: 0,
      files: spec.files.map((path) => ({ path, status: 'passed' }))
    }
  }));
  return { plan, reports };
}

test('every required job rejects missing, failed, cancelled and skipped results', () => {
  const jobs = Object.fromEntries(requiredJobs.map((name) => [name, { result: 'success' }]));
  jobs.scope = { result: 'success', outputs: { scope: 'system' } };
  jobs['plugin-boundary'] = { result: 'skipped' };
  jobs['external-content-scanner-macos'] = { result: 'skipped' };
  jobs['desktop-windows'] = { result: 'skipped' };
  verifyJobs(jobs, false);
  for (const name of requiredJobs) {
    const invalidResults =
      name === 'plugin-boundary'
        ? [undefined, 'failure', 'cancelled', 'success']
        : [undefined, 'failure', 'cancelled', 'skipped'];
    for (const result of invalidResults)
      assert.throws(() => verifyJobs({ ...jobs, [name]: { result } }, false), /Required job/);
  }
  assert.throws(() => verifyJobs(jobs, true), /macOS/);
  jobs['external-content-scanner-macos'].result = 'success';
  verifyJobs(jobs, true);
  assert.throws(() => verifyJobs(jobs, true, true), /Windows/);
  jobs['desktop-windows'].result = 'success';
  verifyJobs(jobs, true, true);
  assert.throws(() => verifyJobs(jobs, true), /Windows/);
});

test('historical plugin-only and mixed PRs select the intended system scope', () => {
  const office = 'packages/plugins/src/builtin/office/client/';
  // #181 changed exactly these two files. #172 and #170 also changed shared inputs.
  const ppt = [office + 'OfficePptEditor.tsx', office + 'OfficePptEditor.test.tsx'];
  assert.equal(classifyPaths(ppt), 'plugins');
  assert.equal(classifyPaths([...ppt, 'release-manifest.json']), 'system');
  assert.equal(classifyPaths(['release-manifest.json']), 'system');
  for (const system of [
    'src/client/shared/api/types/office.ts',
    'src/client/shared/locales/interface-en-US.json',
    'apps/api/src/sessions.ts',
    'packages/plugins/src/composition/index.ts',
    'packages/plugins/src/builtin/permissions/index.ts',
    'packages/plugins/src/builtin/sessions/service/src/project-git-operation.ts',
    'packages/plugins/src/modules/enterprise-link/flow/index.ts',
    'packages/plugins/src/builtin/credentials/service/src/index.ts',
    'packages/agent-platform/src/index.ts',
    'packages/plugin-platform/src/index.ts',
    'packages/plugins/src/builtin/office/kernel/package.json',
    'package-lock.json',
    '.github/workflows/verify.yml',
    'scripts/ci/plugin-test-owners.json',
    'tests/api-authz.test.ts'
  ])
    assert.equal(classifyPaths([...ppt, system]), 'system', system);
  assert.equal(classifyPaths([]), 'system');
  assert.equal(
    classifyPaths(['packages/plugins/src/modules/office/client/OfficePptEditor.tsx']),
    'plugins'
  );
});

test('changed scope accounts for both sides of a rename and unavailable push history', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'keeco-ci-scope-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init');
  git('config', 'user.name', 'CI fixture');
  git('config', 'user.email', 'ci@example.test');
  writeFileSync(join(cwd, 'host.ts'), 'host');
  git('add', '.');
  git('commit', '-m', 'host');
  const base = git('rev-parse', 'HEAD');
  const plugin = 'packages/plugins/src/builtin/demo';
  mkdirSync(join(cwd, plugin), { recursive: true });
  git('mv', 'host.ts', plugin + '/demo.ts');
  git('commit', '-m', 'move');
  assert.equal(
    changedScope('pull_request', { pull_request: { base: { sha: base } } }, cwd),
    'system'
  );
  const moved = git('rev-parse', 'HEAD');
  writeFileSync(join(cwd, plugin, 'demo.ts'), 'updated');
  git('add', '.');
  git('commit', '-m', 'plugin');
  for (const [event, payload] of [
    ['pull_request', { pull_request: { base: { sha: moved } } }],
    ['push', { before: moved }],
    ['merge_group', { merge_group: { base_sha: moved } }]
  ])
    assert.equal(changedScope(event, payload, cwd), 'plugins');
  assert.equal(changedScope('push', { before: 'f'.repeat(40) }, cwd), 'system');
  assert.equal(changedScope('workflow_dispatch', {}, cwd), 'system');
});

test('impact selection narrows content and UI changes but shared and unknown changes stay full', () => {
  const page = 'src/client/app/pages/Home.tsx';
  const plugin = 'packages/plugins/src/modules/office/client/Editor.tsx';
  for (const doc of ['README.md', 'CONTRIBUTING.md', 'docs/plans/example.md']) {
    assert.equal(classifyPaths([doc]), 'docs', doc);
    assert.equal(classifyPaths([doc, 'release-manifest.json']), 'system');
    assert.equal(classifyPaths([doc, plugin]), 'docs');
    assert.equal(classifyPaths([doc, page]), 'client-docs');
  }
  for (const ui of [
    page,
    'src/client/admin/App.tsx',
    'src/client/app/layout.css',
    'src/client/app/pages/Home.test.tsx'
  ])
    assert.equal(classifyPaths([ui]), 'client', ui);
  for (const shared of [
    'src/client/shared/api/client.ts',
    'src/client/shared/auth/rbac.ts',
    'src/client/shared/theme.ts',
    'src/client/components/basic/Controls.tsx',
    'src/client/vite.config.ts',
    'src/client/app/package.json',
    'src/client/admin/pages/PermissionRules.tsx',
    'src/client/app/auth/Login.tsx',
    'src/client/app/session/vitest.config.ts',
    'packages/contracts/src/session.ts',
    'packages/identity/src/index.ts',
    'apps/api/src/app.ts',
    'migrations/next.sql',
    'migrations-sqlite/next.sql',
    'tests/helpers/files-native-model.ts',
    'tests/example.test.ts',
    '.github/workflows/verify.yml',
    'scripts/ci/impact.mjs',
    'package-lock.json',
    'docs/runtime/fixture.json',
    'src/client/app/../../server.ts',
    'unknown.file'
  ])
    assert.equal(classifyPaths([page, shared]), 'system', shared);
  assert.equal(classifyPaths([page, plugin]), 'system');
});

test('every impact scope strictly requires selected jobs and rejects unplanned success or skips', () => {
  for (const scope of scopes) {
    const policy = scopePolicy(scope);
    assert.deepEqual(Object.keys(policy).sort(), [...requiredJobs].sort());
    for (const [macos, windows] of [
      [false, false],
      [true, false],
      [false, true],
      [true, true]
    ]) {
      const jobs = Object.fromEntries(
        requiredJobs.map((name) => [name, { result: policy[name] ? 'success' : 'skipped' }])
      );
      jobs.scope = { result: 'success', outputs: { scope } };
      jobs['external-content-scanner-macos'] = {
        result: macos && scope === 'system' ? 'success' : 'skipped'
      };
      jobs['desktop-windows'] = {
        result: windows && scope === 'system' ? 'success' : 'skipped'
      };
      assert.equal(verifyJobs(jobs, macos, windows), scope);
      for (const name of [...requiredJobs, 'external-content-scanner-macos', 'desktop-windows'])
        for (const result of [
          'failure',
          'cancelled',
          undefined,
          jobs[name].result === 'success' ? 'skipped' : 'success'
        ])
          assert.throws(() => verifyJobs({ ...jobs, [name]: { result } }, macos, windows));
    }
  }
  assert.deepEqual(backendMatrix('docs'), []);
  assert.equal(backendMatrix('system').length, 10);
  assert.equal(backendMatrix('client').length, 4);
  for (const scope of ['system', 'client']) {
    const workers = backendMatrix(scope).map(({ worker }) => worker);
    assert.deepEqual(
      workers,
      Array.from({ length: workers.length }, (_, index) => index + 1)
    );
  }
  assert.equal(scopePolicy('docs')['client-builds'], false);
  assert.equal(scopePolicy('client')['client-builds'], true);
  assert.equal(scopePolicy('client-docs')['client-builds'], true);
});

test('scope CLI emits the complete job and matrix contract without installing dependencies', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'keeco-ci-scope-cli-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: directory,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    }).trim();
  git('init');
  git('config', 'user.name', 'CI fixture');
  git('config', 'user.email', 'ci@example.test');
  writeFileSync(join(directory, 'README.md'), '# Initial\n');
  git('add', '.');
  git('commit', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  for (const [files, expected] of [
    [['README.md'], 'docs'],
    [['src/client/app/Home.tsx'], 'client'],
    [['README.md', 'src/client/app/Home.tsx'], 'client-docs'],
    [['packages/plugins/src/modules/demo/client/Home.tsx'], 'plugins'],
    [['packages/contracts/src/session.ts'], 'system']
  ]) {
    git('checkout', '--detach', base);
    for (const file of files) {
      const path = join(directory, file);
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, 'updated\n');
      git('add', file);
    }
    git('commit', '-m', expected);
    const event = join(directory, 'event.json');
    const output = join(directory, 'outputs');
    const summary = join(directory, 'summary');
    writeJson(event, { before: base });
    writeFileSync(output, '');
    writeFileSync(summary, '');
    execFileSync(process.execPath, [join(root, 'scripts/ci/system-scope.mjs')], {
      cwd: directory,
      env: {
        ...process.env,
        GITHUB_EVENT_NAME: 'push',
        GITHUB_EVENT_PATH: event,
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary
      },
      stdio: 'pipe'
    });
    const outputs = Object.fromEntries(
      readFileSync(output, 'utf8')
        .trim()
        .split('\n')
        .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
    );
    assert.equal(outputs.scope, expected);
    assert.deepEqual(JSON.parse(outputs['backend-matrix']), { include: backendMatrix(expected) });
    for (const [name, enabled] of Object.entries(scopePolicy(expected)))
      assert.equal(outputs[name], String(enabled));
    const summaryText = readFileSync(summary, 'utf8');
    assert.ok(summaryText.includes(`CI impact scope: **${expected}**.`));
    if (expected === 'plugins') {
      assert.match(
        summaryText,
        /Required jobs: prepare, source-checks, plugin-tests, plugin-boundary\./
      );
      assert.doesNotMatch(summaryText, /client-tests|backend-tests|deployment-image/);
    }
  }
});

test('client impact retains source readers, browser builders and transitive test helpers', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'keeco-ci-client-impact-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const files = {
    'tests/direct.test.ts': "readFile('src/client/app/Page.tsx');",
    'tests/alias.test.ts': "import { a } from '@keeco/shared/a';",
    'tests/helpers/browser.ts': "import { build } from 'vite'; import './cycle.js';",
    'tests/helpers/cycle.ts': "export * from './browser.js';",
    'tests/helpers/transitive.ts': "export * from './browser.js';",
    'tests/browser.test.ts': "import './helpers/transitive.js';",
    'tests/worker.test.ts': "new Worker(new URL('./helpers/browser.js', import.meta.url));",
    'scripts/build-fixture.mjs': "import { build } from 'vite';",
    'tests/script.test.ts': "execFile('node', ['scripts/build-fixture.mjs']);",
    'tests/joined.test.ts': "readFile(join('src', 'client', 'app', 'Page.tsx'));",
    'tests/unrelated.test.ts': "import './helpers/unrelated.js';",
    'tests/helpers/unrelated.ts': 'export const answer = 42;'
  };
  for (const [file, source] of Object.entries(files)) {
    const path = join(directory, file);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, source);
  }
  assert.deepEqual(clientBackendFiles(directory), [
    'tests/alias.test.ts',
    'tests/browser.test.ts',
    'tests/direct.test.ts',
    'tests/joined.test.ts',
    'tests/script.test.ts',
    'tests/worker.test.ts'
  ]);
});

test('documentation plans cannot disguise missing code suites or schedule unverified tests', () => {
  const plan = { version: 1, scope: 'docs', groups: {}, suites: {} };
  validateScopePlan(plan);
  assert.throws(() => validateScopePlan({ ...plan, scope: 'client' }), /Incomplete test plan/);
  assert.throws(() => validateScopePlan({ ...plan, scope: 'system' }), /Incomplete test plan/);
  assert.throws(
    () => validateScopePlan({ ...plan, suites: { hidden: { files: ['tests/a.test.ts'] } } }),
    /Incomplete test plan/
  );
  assert.throws(
    () => validatePlan({ ...plan, groups: { hidden: ['tests/a.test.ts'] } }),
    /docs must not schedule/
  );
});

test('plugin-client changes still run the guards that scan plugin client source', () => {
  const pluginClient = 'packages/plugins/src/modules/office/client/OfficeShapeGallery.tsx';
  assert.equal(classifyPaths([pluginClient]), 'plugins');
  const policy = scopePolicy('plugins');
  assert.equal(policy.prepare, true, 'source-checks needs the prepared build');
  assert.equal(policy['source-checks'], true, 'the client guards live in source-checks');
});

test('plugin-only verification runs source checks, boundary checks and plugin tests but skips unrelated heavy jobs', () => {
  const jobs = Object.fromEntries(
    [...requiredJobs, 'external-content-scanner-macos', 'desktop-windows'].map((name) => [
      name,
      { result: 'skipped' }
    ])
  );
  jobs.scope = { result: 'success', outputs: { scope: 'plugins' } };
  jobs.prepare = { result: 'success' };
  jobs['source-checks'] = { result: 'success' };
  jobs['plugin-tests'] = { result: 'success' };
  jobs['plugin-boundary'] = { result: 'success' };
  assert.equal(verifyJobs(jobs, true, true), 'plugins');
  for (const scope of [
    undefined,
    { result: 'skipped' },
    { result: 'success', outputs: { scope: 'unknown' } }
  ])
    assert.throws(() => verifyJobs({ ...jobs, scope }, false));
  for (const result of ['failure', 'cancelled', 'success', undefined])
    assert.throws(() => verifyJobs({ ...jobs, 'backend-tests': { result } }, false));
  assert.throws(() =>
    verifyJobs({ ...jobs, scope: { result: 'success', outputs: { scope: 'system' } } }, false)
  );
});

test('shallow pushes fetch the exact missing base and retain system fallback on fetch failure', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'keeco-ci-shallow-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = join(directory, 'source');
  const checkout = join(directory, 'checkout');
  mkdirSync(source);
  const git = (cwd, ...args) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(source, 'init');
  git(source, 'config', 'user.name', 'CI fixture');
  git(source, 'config', 'user.email', 'ci@example.test');
  const plugin = 'packages/plugins/src/modules/demo';
  mkdirSync(join(source, plugin), { recursive: true });
  writeFileSync(join(source, plugin, 'index.ts'), 'first');
  git(source, 'add', '.');
  git(source, 'commit', '-m', 'base');
  const base = git(source, 'rev-parse', 'HEAD');
  for (const version of ['second', 'third']) {
    writeFileSync(join(source, plugin, 'index.ts'), version);
    git(source, 'commit', '-am', version);
  }
  git(directory, 'clone', '--depth=1', pathToFileURL(source).href, checkout);
  const head = git(checkout, 'rev-parse', 'HEAD');
  assert.throws(() => git(checkout, 'cat-file', '-e', `${base}^{commit}`));
  assert.equal(changedScope('push', { before: base }, checkout), 'system');
  assert.equal(
    changedScope('push', { before: base }, checkout, { fetchMissingBase: true }),
    'plugins'
  );
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), head, 'Fetching must not change the checkout');
  git(checkout, 'remote', 'remove', 'origin');
  assert.equal(
    changedScope('push', { before: base }, checkout, { fetchMissingBase: true }),
    'plugins',
    'An available base must not require network access'
  );
  assert.equal(
    changedScope('push', { before: 'f'.repeat(40) }, checkout, { fetchMissingBase: true }),
    'system'
  );
  assert.equal(
    changedScope('workflow_dispatch', {}, checkout, { fetchMissingBase: true }),
    'system'
  );
});

test('a complete report set passes and a missing shard fails', () => {
  const { plan, reports } = evidence();
  assert.equal(verifyReports(plan, 'digest', reports, context, 1).length, 2);
  assert.throws(
    () => verifyReports(plan, 'digest', reports.slice(1), context, 1),
    /Missing test report/
  );
});

test('shards must cover the unsharded discovery exactly once', () => {
  const { plan } = evidence();
  plan.suites.second.files = ['tests/a.test.ts'];
  assert.throws(() => validatePlan(plan), /duplicate files/);
  delete plan.suites.second;
  assert.throws(() => validatePlan(plan), /coverage mismatch/);
});

test('dedicated jobs cannot duplicate backend files and macOS must match the Linux scanner', () => {
  const { plan } = evidence();
  plan.groups.sqlite = ['tests/a.test.ts'];
  plan.suites.sqlite = { group: 'sqlite', files: plan.groups.sqlite };
  assert.throws(() => validatePlan(plan), /assigned to multiple jobs/);
  delete plan.groups.sqlite;
  delete plan.suites.sqlite;
  plan.groups['scanner-linux'] = ['tests/scanner.test.ts'];
  plan.suites.scanner = { group: 'scanner-linux', files: plan.groups['scanner-linux'] };
  plan.groups['scanner-macos'] = ['tests/scanner.test.ts'];
  plan.suites.macos = { group: 'scanner-macos', files: plan.groups['scanner-macos'] };
  validatePlan(plan);
  plan.groups['scanner-macos'] = ['tests/other.test.ts'];
  plan.suites.macos.files = plan.groups['scanner-macos'];
  assert.throws(() => validatePlan(plan), /macOS scanner parity/);
});

test('the Windows lane repeats every SQLite contract and only files a Linux job owns', () => {
  const { plan } = evidence();
  plan.groups.sqlite = ['tests/sqlite.test.ts'];
  plan.suites.sqlite = { group: 'sqlite', files: plan.groups.sqlite };
  const windows = ['tests/sqlite.test.ts', 'tests/a.test.ts'];
  plan.groups['desktop-windows'] = windows;
  plan.suites.windows = { group: 'desktop-windows', files: windows };
  validatePlan(plan);
  plan.groups['desktop-windows'] = plan.suites.windows.files = ['tests/a.test.ts'];
  assert.throws(() => validatePlan(plan), /Windows SQLite parity/);
  plan.groups['desktop-windows'] = plan.suites.windows.files = [
    'tests/sqlite.test.ts',
    'tests/windows-only.test.ts'
  ];
  assert.throws(() => validatePlan(plan), /Windows test without a Linux owner/);
});

test('backend CI excludes dedicated files while their owning jobs and local discovery retain them', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'keeco-ci-owners-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const definitions = suiteDefinitions(root);
  const dedicated = [
    ...definitions.sqlite.args,
    ...definitions['scanner-linux'].args.filter((arg) => !arg.startsWith('--'))
  ].sort();
  assert.deepEqual(definitions['backend-unit'].excludeFiles, dedicated);
  assert.deepEqual(definitions['backend-serial'].excludeFiles, dedicated);
  assert.equal(suiteEnvironment(definitions.sqlite).KEECO_CI_DEDICATED_TEST_EXCLUDES, undefined);
  assert.equal(
    suiteEnvironment(definitions['scanner-linux']).KEECO_CI_DEDICATED_TEST_EXCLUDES,
    undefined
  );
  assert.equal(
    suiteEnvironment(definitions['backend-unit'], false).KEECO_CI_DEDICATED_TEST_EXCLUDES,
    undefined
  );
  const suite = {
    ...definitions['backend-unit'],
    args: ['--project=unit', 'tests/setup-contract.test.ts', 'tests/boundaries.test.ts']
  };
  assert.deepEqual(discover(root, suite, join(directory, 'backend.json')), [
    'tests/boundaries.test.ts'
  ]);
  assert.deepEqual(discover(root, suite, join(directory, 'local.json'), false), [
    'tests/boundaries.test.ts',
    'tests/setup-contract.test.ts'
  ]);
  assert.deepEqual(
    discover(
      root,
      { cwd: '.', args: ['tests/setup-contract.test.ts'] },
      join(directory, 'dedicated.json')
    ),
    ['tests/setup-contract.test.ts']
  );
});

test('wrong commits, runs, plans, and future attempts cannot produce a green result', () => {
  for (const change of [
    { sha: 'b'.repeat(40) },
    { runId: '124' },
    { planDigest: 'other' },
    { attempt: 2 },
    { suite: 'unknown' }
  ]) {
    const { plan, reports } = evidence();
    Object.assign(reports[0], change);
    assert.throws(() => verifyReports(plan, 'digest', reports, context, 1));
  }
});

test('failed-job reruns reuse successful sibling reports and require the latest attempt to pass', () => {
  const { plan, reports } = evidence();
  const retry = { ...reports[0], attempt: 2 };
  reports[0] = { ...reports[0], exitCode: 1 };
  assert.equal(verifyReports(plan, 'digest', [...reports, retry], context, 2).length, 2);
  assert.throws(
    () => verifyReports(plan, 'digest', [...reports, { ...retry, exitCode: 1 }], context, 2),
    /exit successfully/
  );
  assert.throws(
    () => verifyReports(plan, 'digest', [retry, ...reports, reports[0]], context, 2),
    /Duplicate report/
  );
});

test('missing files, zero executed assertions and crashed processes fail verification', () => {
  const { plan, reports } = evidence();
  const report = reports[0];
  const suite = plan.suites.first;
  for (const result of [
    undefined,
    { ...report.result, passed: 0 },
    { ...report.result, success: false },
    { ...report.result, failed: 1 },
    { ...report.result, files: [] },
    { ...report.result, files: [{ path: suite.files[0], status: 'failed' }] }
  ]) {
    assert.throws(() => validateResult({ ...report, result }, suite));
  }
  assert.throws(() => validateResult({ ...report, exitCode: null }, suite));
});

test('Vitest reports retain skipped test names and normalize checkout paths', () => {
  const result = summarizeResults(
    {
      success: true,
      numPassedTests: 1,
      numFailedTests: 0,
      numPendingTests: 1,
      numTodoTests: 0,
      testResults: [
        {
          name: join(root, 'tests/example.test.ts'),
          startTime: 10,
          endTime: 30,
          status: 'passed',
          assertionResults: [
            { status: 'passed', fullName: 'runs' },
            { status: 'pending', fullName: 'needs external service' }
          ]
        }
      ]
    },
    root
  );
  assert.equal(result.files[0].path, 'tests/example.test.ts');
  assert.equal(result.files[0].durationMs, 20);
  assert.equal(result.files[0].passed, 1);
  assert.deepEqual(result.files[0].skipped, ['needs external service']);
});

test('critical contracts cannot disappear from discovery or move to a different job', () => {
  const plan = {
    suites: {
      backend: { group: 'backend-unit', files: [...criticalBackendFiles] },
      client: { group: 'client', files: [...criticalClientFiles] }
    }
  };
  validateCriticalPlan(plan);
  plan.suites.backend.files.pop();
  assert.throws(() => validateCriticalPlan(plan), /Critical test missing/);
  plan.suites.backend.files = [...criticalBackendFiles, criticalBackendFiles[0]];
  assert.throws(() => validateCriticalPlan(plan), /duplicated/);
  plan.suites.backend.files = [...criticalBackendFiles];
  plan.suites.backend.group = 'scanner-linux';
  assert.throws(() => validateCriticalPlan(plan), /Critical test missing/);
});

test('a green shard with silently skipped critical assertions is rejected', () => {
  const path = criticalBackendFiles[0];
  const suite = { group: 'backend-unit', files: [path] };
  const file = { path, status: 'passed', passed: 1, skipped: [] };
  const report = {
    exitCode: 0,
    result: { success: true, passed: 20, failed: 0, files: [file] }
  };
  validateResult(report, suite);
  file.passed = 0;
  assert.throws(() => validateResult(report, suite), /Critical test did not execute/);
  file.passed = 1;
  file.skipped = ['requires PostgreSQL'];
  assert.throws(() => validateResult(report, suite), /Critical assertion skipped/);
  for (const group of ['sqlite', 'scanner-linux', 'scanner-macos']) {
    assert.throws(() => validateResult(report, { ...suite, group }), /Critical assertion skipped/);
  }
});

test('Linux sandbox skips are limited to the exact Seatbelt cases and never include fail-closed coverage', () => {
  const path = 'tests/sandbox-execution.test.ts';
  const suite = { group: 'backend-serial', files: [path] };
  const file = {
    path,
    passed: 9,
    skipped: [
      'untrusted cancel kills the isolated tree and reports containment',
      'executes the sealed tool in the real sandbox lane with no host fallback',
      "seals the lane's registered tools when the submission carries none (session debug surface)",
      'holds the sealed lane tool for approval before any sandbox execution (T8)'
    ]
  };
  const report = { result: { files: [file] } };
  validateCriticalResult(report, suite);
  file.passed = 8;
  assert.throws(() => validateCriticalResult(report, suite), /Critical cases missing/);
  file.passed = 9;
  file.skipped.push(
    'refuses a sandbox-pinned graph before any model or tool execution without OS isolation'
  );
  assert.throws(() => validateCriticalResult(report, suite), /Critical assertion skipped/);
});

test('AppWeave Linux lifecycle and refusal cannot be skipped with the Seatbelt positive case', () => {
  const path = 'tests/appweave-installation.test.ts';
  const suite = { group: 'backend-serial', files: [path] };
  const file = {
    path,
    passed: 1,
    skipped: [
      'exposes one selectable desktop Bundle, fences stopped sessions and retains intent across restart'
    ]
  };
  const report = { result: { files: [file] } };
  validateCriticalResult(report, suite);
  file.skipped.push(
    'retains installed lifecycle state and refuses generated code without supported OS isolation'
  );
  assert.throws(() => validateCriticalResult(report, suite), /Critical assertion skipped/);
});

test('permission matrix partitions reject lost cases even when every reported case passes', () => {
  for (const [path, minimum] of Object.entries(permissionMatrixMinimums)) {
    const suite = { group: 'backend-serial', files: [path] };
    const file = { path, status: 'passed', passed: minimum, skipped: [] };
    const report = { result: { files: [file] } };
    validateCriticalResult(report, suite);
    file.passed--;
    assert.throws(() => validateCriticalResult(report, suite), /Critical cases missing/);
  }
});

test('every process-recovery partition must execute all its cases without skips', () => {
  assert.equal(
    Object.values(nativeRecoveryMinimums).reduce((sum, count) => sum + count, 0),
    92
  );
  for (const [path, minimum] of Object.entries(nativeRecoveryMinimums)) {
    const suite = { group: 'backend-unit', files: [path] };
    const file = { path, status: 'passed', passed: minimum, skipped: [] };
    const report = { result: { files: [file] } };
    validateCriticalResult(report, suite);
    file.passed--;
    assert.throws(() => validateCriticalResult(report, suite), /Critical cases missing/);
    file.passed = minimum;
    file.skipped.push('a recovery boundary');
    assert.throws(() => validateCriticalResult(report, suite), /Critical assertion skipped/);
  }
});

test('Office and Docker workspace partitions remain mandatory without lost or skipped cases', () => {
  assert.equal(
    Object.values(officePermissionMinimums).reduce((sum, count) => sum + count, 0),
    34
  );
  assert.equal(Object.keys(projectWorkspaceMinimums).length, 3);
  for (const [path, minimum] of Object.entries({
    ...officePermissionMinimums,
    ...projectWorkspaceMinimums
  })) {
    assert(criticalBackendFiles.includes(path), `Partition missing from system gate: ${path}`);
    const suite = { group: 'backend-serial', files: [path] };
    const file = { path, status: 'passed', passed: minimum, skipped: [] };
    const report = { result: { files: [file] } };
    validateCriticalResult(report, suite);
    file.passed--;
    assert.throws(() => validateCriticalResult(report, suite), /Critical (test|cases)/);
    file.passed = minimum;
    file.skipped.push('an authorization or recovery boundary');
    assert.throws(() => validateCriticalResult(report, suite), /Critical assertion skipped/);
  }
});

test('only the named macOS browser assertion may be skipped in Linux browser acceptance', () => {
  const path = 'tests/interaction/browser-provider.test.ts';
  const suite = { group: 'backend-unit', files: [path] };
  const file = {
    path,
    passed: 20,
    skipped: [
      'WP05 Playwright provider (real browser) uses the pinned full headless browser on macOS so background password fields do not claim system keyboard input'
    ]
  };
  const report = { result: { files: [file] } };
  validateCriticalResult(report, suite);
  file.skipped.push('WP05 Playwright provider (real browser) opens a real browser');
  assert.throws(() => validateCriticalResult(report, suite), /Critical assertion skipped/);
});

test('coding real-model verifier requires all 14 cases with no skips', () => {
  const path = 'tests/coding-real-model-acceptance.test.ts';
  const suite = { group: 'backend-serial', files: [path] };
  const file = { path, passed: 14, skipped: [] };
  const report = { result: { files: [file] } };
  validateCriticalResult(report, suite);
  file.passed = 13;
  assert.throws(() => validateCriticalResult(report, suite), /Critical cases missing/);
  file.passed = 14;
  file.skipped.push('checks correct outcomes without counting fixtures as real models');
  assert.throws(() => validateCriticalResult(report, suite), /Critical assertion skipped/);
});

function buildFixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'keeco-ci-artifact-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'dist'));
  writeFileSync(join(directory, 'dist/index.js'), 'export const answer = 42;');
  writeFileSync(join(directory, 'package-lock.json'), '{}');
  const destination = join(directory, 'receipt');
  const checksum = packBuild(directory, destination, ['dist'], context);
  return { directory, destination, checksum };
}

test('build artifacts restore exact contents and remove stale generated files', (t) => {
  const { directory, destination, checksum } = buildFixture(t);
  writeFileSync(join(directory, 'dist/index.js'), 'stale');
  writeFileSync(join(directory, 'dist/removed.js'), 'stale');
  restoreBuild(directory, destination, checksum, context, ['dist']);
  assert.equal(readFileSync(join(directory, 'dist/index.js'), 'utf8'), 'export const answer = 42;');
  assert.throws(() => readFileSync(join(directory, 'dist/removed.js')), /ENOENT/);
});

test('checkout paths reject the checkout itself and every parent traversal', () => {
  for (const path of ['.', '..', '../outside', 'dist/../..', join(root, '..')]) {
    assert.throws(() => relativeFile(root, path), /outside checkout/);
  }
  assert.equal(relativeFile(root, join(root, 'packages/example/dist')), 'packages/example/dist');
});

test('all output roots are validated before any generated directory is removed', (t) => {
  const { directory, destination } = buildFixture(t);
  const path = join(destination, 'manifest.json');
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  manifest.outputs.push('../outside');
  writeJson(path, manifest);
  assert.throws(
    () =>
      restoreBuild(directory, destination, digest(readFileSync(path)), context, manifest.outputs),
    /outside checkout/
  );
  assert.equal(readFileSync(join(directory, 'dist/index.js'), 'utf8'), 'export const answer = 42;');
});

test('wrong build identity, toolchain, manifest or archive fails before touching outputs', (t) => {
  const { directory, destination, checksum } = buildFixture(t);
  assert.throws(
    () => restoreBuild(directory, destination, checksum, { ...context, sha: 'b' }, ['dist']),
    /Commit mismatch/
  );
  assert.throws(() => restoreBuild(directory, destination, 'wrong', context, ['dist']), /checksum/);
  writeFileSync(join(directory, 'package-lock.json'), '{"changed":true}');
  assert.throws(
    () => restoreBuild(directory, destination, checksum, context, ['dist']),
    /toolchain/
  );
  writeFileSync(join(directory, 'package-lock.json'), '{}');
  writeFileSync(join(destination, 'build.tar.gz'), 'damaged');
  assert.throws(
    () => restoreBuild(directory, destination, checksum, context, ['dist']),
    /archive checksum/
  );
  assert.equal(readFileSync(join(directory, 'dist/index.js'), 'utf8'), 'export const answer = 42;');
});

test('packing rejects symbolic links that could expose files outside generated outputs', (t) => {
  const { directory, destination } = buildFixture(t);
  symlinkSync('../package-lock.json', join(directory, 'dist/link'));
  assert.throws(() => packBuild(directory, destination, ['dist'], context), /symbolic link/);
});

test('build storage release deletes this run artifacts and tolerates API failures', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push([url, options.method, options.headers.authorization]);
    return { ok: calls.length === 1, status: calls.length === 1 ? 204 : 403 };
  };
  const env = {
    BUILD_ARTIFACT_ID: '11',
    PLAN_ARTIFACT_ID: '22',
    GITHUB_REPOSITORY: 'TongmingLAIC/KeeCo',
    GH_TOKEN: 'token'
  };
  assert.equal(await releaseBuildStorage(env, fetchImpl), 2);
  assert.deepEqual(calls, [
    [
      'https://api.github.com/repos/TongmingLAIC/KeeCo/actions/artifacts/11',
      'DELETE',
      'Bearer token'
    ],
    [
      'https://api.github.com/repos/TongmingLAIC/KeeCo/actions/artifacts/22',
      'DELETE',
      'Bearer token'
    ]
  ]);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], /403/);
  calls.length = 0;
  assert.equal(await releaseBuildStorage({ ...env, PLAN_ARTIFACT_ID: '' }, fetchImpl), 1);
  assert.equal(calls.length, 1);
  warn.mock.resetCalls();
  const rejected = async () => {
    throw new Error('network down');
  };
  assert.equal(await releaseBuildStorage(env, rejected), 2);
  assert.equal(warn.mock.callCount(), 2);
  assert.match(warn.mock.calls[0].arguments[0], /network down/);
});

test('workflow matrices and final needs cover the registered suites', () => {
  const workflow = parse(readFileSync(join(root, '.github/workflows/verify.yml'), 'utf8'));
  const jobs = workflow.jobs;
  assert(Object.hasOwn(workflow.on, 'merge_group'));
  assert.equal(jobs.verify.if, '${{ always() }}');
  const routed = ['prepare', 'source-checks', 'client-tests', 'client-builds'];
  for (const name of ['scope', 'verify', ...requiredJobs]) {
    const expected =
      name === 'plugin-boundary'
        ? ['self-hosted', 'linux', 'x64', 'keeco-prod', 'isolated-docker']
        : routed.includes(name)
          ? "${{ needs.scope.outputs.build-runner || 'ubuntu-latest' }}"
          : name === 'backend-tests'
            ? "${{ needs.scope.outputs.backend-runner || 'ubuntu-latest' }}"
            : 'ubuntu-latest';
    if (Array.isArray(expected)) assert.deepEqual(jobs[name]['runs-on'], expected, name);
    else assert.equal(jobs[name]['runs-on'], expected, name);
  }
  const cancellation = parse(
    readFileSync(join(root, '.github/workflows/cancel-merged-pr-checks.yml'), 'utf8')
  );
  assert.deepEqual(cancellation.jobs.merged['runs-on'], jobs.verify['runs-on']);
  const firstGateStep = jobs.verify.steps[0];
  assert.equal(firstGateStep.name, 'Reject failed or cancelled prerequisites before checkout');
  assert.equal(
    firstGateStep.if,
    "${{ always() && (contains(needs.*.result, 'failure') || contains(needs.*.result, 'cancelled')) }}"
  );
  assert.match(firstGateStep.run, /exit 1/);
  assert.equal(jobs.prepare.needs, 'scope');
  assert.equal(jobs.prepare.if, "needs.scope.outputs.prepare == 'true'");
  for (const name of requiredJobs) {
    assert.equal(jobs.scope.outputs[name], `\${{ steps.classify.outputs.${name} }}`);
    assert.equal(jobs[name].if, `needs.scope.outputs.${name} == 'true'`);
  }
  assert.equal(
    jobs.scope.outputs['backend-matrix'],
    '${{ steps.classify.outputs.backend-matrix }}'
  );
  const discovery = jobs.prepare.steps.find((step) => step.run === 'node scripts/ci/test-plan.mjs');
  assert.equal(discovery.env.CI_SCOPE, '${{ needs.scope.outputs.scope }}');
  const documents = jobs['source-checks'].steps.find(
    (step) => step.run === 'node scripts/ci/system-source.mjs documents'
  );
  assert.equal(documents.if, "needs.scope.outputs.scope == 'docs'");
  for (const phase of ['lint', 'typecheck', 'format'])
    assert.equal(
      jobs['source-checks'].steps.find(
        (step) => step.run === `node scripts/ci/system-source.mjs ${phase}`
      ).if,
      "needs.scope.outputs.scope != 'docs'"
    );
  for (const [name, job] of Object.entries(jobs)) {
    assert.equal(
      (job.steps ?? []).some(
        (step) => typeof step.run === 'string' && step.run.includes('--verify-source')
      ),
      false,
      `${name} must not verify a checkout receipt; the image build generates it`
    );
  }
  assert.equal(jobs.scope['timeout-minutes'], 10);
  assert.equal(
    jobs['backend-tests']['timeout-minutes'],
    "${{ needs.scope.outputs.backend-runner == 'keeco-hygon-backend' && 180 || 90 }}"
  );
  const projectRuntimeBuild = jobs['backend-tests'].steps.find(
    (step) => step.name === 'Build sandbox image for project workspace tests'
  );
  assert(projectRuntimeBuild);
  assert.equal(
    projectRuntimeBuild.env?.CI_DEBIAN_MIRROR,
    "${{ needs.scope.outputs.backend-runner == 'keeco-hygon-backend' && vars.CI_DEBIAN_MIRROR || '' }}"
  );
  assert.match(projectRuntimeBuild.run, /\$\{mirror%\/\}/);
  for (const [name, job] of Object.entries(jobs)) {
    if (name === 'backend-tests') continue;
    assert(job['timeout-minutes'] > 0, `${name} must end at a timeout instead of holding a runner`);
  }
  assert.equal(workflow.concurrency['cancel-in-progress'], "${{ github.event_name != 'push' }}");
  assert.equal(jobs.scope['continue-on-error'], undefined);
  for (const step of jobs.verify.steps.filter(
    (step) => step.uses === 'actions/download-artifact@v4'
  ))
    assert.equal(
      step.if,
      step.with.pattern
        ? "needs.scope.outputs.client-tests == 'true' || needs.scope.outputs.plugin-tests == 'true'"
        : "needs.scope.outputs.prepare == 'true'"
    );
  assert.deepEqual(jobs.verify.permissions, { contents: 'read', actions: 'write' });
  const cleanup = jobs.verify.steps.at(-1);
  assert.equal(cleanup.run, 'node scripts/ci/release-build-storage.mjs');
  assert.equal(cleanup.if, "needs.scope.outputs.prepare == 'true'");
  assert.equal(cleanup.env.BUILD_ARTIFACT_ID, '${{ needs.prepare.outputs.build-id }}');
  assert.equal(cleanup.env.PLAN_ARTIFACT_ID, '${{ needs.prepare.outputs.plan-id }}');
  for (const id of ['build-upload', 'plan-upload'])
    assert(
      Number(jobs.prepare.steps.find((step) => step.id === id).with['retention-days']) <= 2,
      `${id} retention must stay short; the green gate also deletes the artifact`
    );
  assert.deepEqual(jobs['deployment-image'].needs, ['scope', 'prepare']);
  const sandboxPreparation = jobs['backend-tests'].steps.find(
    (step) => step.name === 'Prepare native Linux workspace sandbox'
  );
  assert(sandboxPreparation);
  assert.match(sandboxPreparation.run, /apt-get install .*bubblewrap/);
  assert.match(
    sandboxPreparation.run,
    /bwrap --unshare-all --die-with-parent --ro-bind \/ \/ -- \/bin\/true/
  );
  assert(
    jobs['backend-tests'].steps.indexOf(sandboxPreparation) <
      jobs['backend-tests'].steps.findIndex(
        (step) => step.name === 'Run backend queue with an isolated database'
      )
  );
  const downloadPlan = jobs['backend-tests'].steps.find(
    (step) => step.uses === 'actions/download-artifact@v4' && step.with?.path === '.local/ci/plan'
  );
  const backendTools = jobs['backend-tests'].steps.find((step) => step.id === 'tools');
  const chromeSandbox = jobs['backend-tests'].steps.find(
    (step) => step.name === 'Restore the packaged sandbox for standalone Chromium'
  );
  assert(downloadPlan, 'backend-tests must download the frozen test plan before selecting tools');
  assert(backendTools, 'backend-tests must define id: tools before the Chrome sandbox step');
  assert.equal(jobs['backend-tests'].env?.KEECO_TEST_CHROMIUM_NO_SANDBOX, '0');
  const chromeInstall = jobs['backend-tests'].steps.find(
    (step) => step.name === 'Prepare Chromium for browser integration tests'
  );
  assert(chromeInstall);
  assert.doesNotMatch(chromeInstall.run, /--no-sandbox/);
  assert.match(chromeInstall.run, /sudo -n true/);
  assert.match(chromeInstall.run, /playwright install --with-deps chromium/);
  assert.match(chromeInstall.run, /playwright install chromium/);
  assert(chromeSandbox);
  assert.equal(chromeSandbox.if, "steps.tools.outputs.attach == 'true'");
  assert.doesNotMatch(chromeSandbox.run, /--no-sandbox/);
  assert.match(chromeSandbox.run, /attach-probe-native/);
  assert.match(chromeSandbox.run, /attach-probe-native\.err/);
  assert.match(chromeSandbox.run, /cat "\$probe_err" >&2/);
  assert.match(chromeSandbox.run, /md5sum --check --strict -/);
  assert(
    chromeSandbox.run.indexOf('timeout -k 5s 30s "$chrome"') <
      chromeSandbox.run.indexOf('/opt/google/chrome/chrome-sandbox'),
    'must probe native Chromium userns sandbox before falling back to the packaged SUID helper'
  );
  assert(
    chromeSandbox.run.indexOf('md5sum --check --strict -') <
      chromeSandbox.run.indexOf('sudo chmod 4755 "$helper"'),
    'must verify chrome-sandbox checksum before setting the SUID bit'
  );
  assert(
    jobs['backend-tests'].steps.indexOf(downloadPlan) <
      jobs['backend-tests'].steps.indexOf(backendTools)
  );
  assert(
    jobs['backend-tests'].steps.indexOf(backendTools) <
      jobs['backend-tests'].steps.indexOf(chromeSandbox)
  );
  const toolProbeDir = mkdtempSync(join(tmpdir(), 'keeco-ci-tools-'));
  try {
    mkdirSync(join(toolProbeDir, '.local/ci/plan'), { recursive: true });
    for (const [groups, expected] of [
      [{ 'backend-unit': ['tests/interaction/attach.test.ts'], 'backend-serial': [] }, 'true'],
      [
        { 'backend-unit': [], 'backend-serial': ['tests/interaction/attach-invalidation.test.ts'] },
        'true'
      ],
      [{ 'backend-unit': ['tests/a.test.ts'], 'backend-serial': ['tests/b.test.ts'] }, 'false'],
      [{ 'backend-unit': ['tests/a.test.ts'] }, 'false'],
      [{}, 'false']
    ]) {
      writeJson(join(toolProbeDir, '.local/ci/plan/plan.json'), { groups });
      const output = join(toolProbeDir, 'github-output');
      writeFileSync(output, '');
      execFileSync('sh', ['-ec', backendTools.run], {
        cwd: toolProbeDir,
        env: { ...process.env, GITHUB_OUTPUT: output },
        stdio: 'pipe'
      });
      assert.equal(readFileSync(output, 'utf8').trim(), `attach=${expected}`);
    }
  } finally {
    rmSync(toolProbeDir, { recursive: true, force: true });
  }
  const setupUv = jobs['backend-tests'].steps.find(
    (step) => typeof step.uses === 'string' && step.uses.startsWith('astral-sh/setup-uv@')
  );
  assert(setupUv);
  assert.equal(setupUv.with?.['enable-cache'], false);
  const kleinToolchain = jobs['backend-tests'].steps.find(
    (step) => step.run === 'node scripts/ci/klein-toolchain.mjs'
  );
  assert(kleinToolchain);
  assert.equal(kleinToolchain.if, undefined);
  const suites = suiteDefinitions(root, true, 'system', true);
  assert(!Object.hasOwn(suiteDefinitions(root, true), 'desktop-windows'));
  assert(!Object.hasOwn(suiteDefinitions(root, true, 'client', true), 'desktop-windows'));
  assert.equal(
    jobs['backend-tests'].strategy.matrix,
    '${{ fromJSON(needs.scope.outputs.backend-matrix) }}'
  );
  assert.equal(jobs['backend-tests'].strategy['max-parallel'], backendMatrix('system').length);
  assert(
    jobs['client-builds'].steps.some((step) => step.run === 'npm run bundle -w @keeco/client')
  );
  const backend = backendMatrix('system').map(
    ({ project, shard }) => `backend-${project}-${shard.split('/')[0]}`
  );
  const client = jobs['client-tests'].strategy.matrix.shard.map(
    (shard) => `client-${shard.split('/')[0]}`
  );
  const nonMatrixSuites = Object.keys(suites).filter(
    (name) => !name.startsWith('backend-') && !name.startsWith('client-')
  );
  assert.equal(backend.length, backendMatrix('system').length);
  assert.deepEqual(client.sort(), ['client-1', 'client-2']);
  assert.deepEqual(nonMatrixSuites.sort(), [
    'desktop-windows',
    'plugin-unit',
    'scanner-linux',
    'scanner-macos',
    'sqlite'
  ]);
  assert.deepEqual(
    [...jobs.verify.needs].sort(),
    ['scope', ...requiredJobs, 'external-content-scanner-macos', 'desktop-windows'].sort()
  );
  for (const name of [
    'backend-tests',
    'plugin-tests',
    'client-tests',
    'client-builds',
    'local-sqlite',
    'source-checks',
    'external-content-scanner'
  ]) {
    assert.deepEqual(
      jobs[name].needs,
      name === 'backend-tests' ? ['scope', 'prepare', 'source-checks'] : ['scope', 'prepare']
    );
    assert.equal(jobs[name].if, `needs.scope.outputs.${name} == 'true'`);
    assert.equal(
      jobs[name].steps.find((step) => step.uses === 'actions/setup-node@v4').with['node-version'],
      '${{ needs.prepare.outputs.node-version }}'
    );
    assert(
      jobs[name].steps.some((step) => step.run === 'node scripts/ci/build-artifact.mjs restore')
    );
    assert(
      !jobs[name].steps.some((step) =>
        /npm (test|run build:server|run build:test)/.test(step.run || '')
      )
    );
  }
  assert.equal(jobs.prepare.outputs['node-version'], '${{ steps.node.outputs.node-version }}');
  assert.equal(jobs.prepare.steps.find((step) => step.id === 'node').uses, 'actions/setup-node@v4');
  for (const job of Object.values(jobs)) {
    const upload = job.steps.find((step) => step.name === 'Save test evidence');
    if (upload) assert.equal(upload.with['if-no-files-found'], 'error');
  }
  assert(jobs.prepare.steps.some((step) => step.run === 'npm run build:test'));
  assert(
    jobs['external-content-scanner-macos'].steps.some((step) => step.run === 'npm run build:test')
  );
  const windows = jobs['desktop-windows'];
  assert.equal(
    windows.if,
    "needs.scope.outputs.scope == 'system' && vars.ENABLE_WINDOWS_DESKTOP == 'true'"
  );
  assert(windows['runs-on'].startsWith('windows-'));
  assert(windows.steps.some((step) => step.run === 'npm run build:test'));
  assert(
    windows.steps.some((step) => step.run === 'node scripts/ci/run-tests.mjs desktop-windows')
  );
  for (const step of [
    discovery,
    jobs.verify.steps.find((step) => step.run === 'node scripts/ci/verify.mjs')
  ])
    assert.equal(step.env.ENABLE_WINDOWS_DESKTOP, '${{ vars.ENABLE_WINDOWS_DESKTOP }}');
  for (const file of suites['desktop-windows'].args)
    assert(existsSync(join(root, file)), `Missing Windows lane test: ${file}`);
  assert.deepEqual(
    suites.sqlite.args,
    suites['desktop-windows'].args.slice(0, suites.sqlite.args.length)
  );
});

test('discovery applies the real Vitest sequencer without executing test modules', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'keeco-ci-discovery-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const suite = {
    cwd: '.',
    args: ['--project=unit', 'tests/boundaries.test.ts', 'tests/boundaries-api-coverage.test.ts']
  };
  const all = discover(root, suite, join(directory, 'all.json'));
  const first = discover(
    root,
    { ...suite, args: [...suite.args, '--shard=1/2'] },
    join(directory, 'first.json')
  );
  const second = discover(
    root,
    { ...suite, args: [...suite.args, '--shard=2/2'] },
    join(directory, 'second.json')
  );
  assert.equal(first.length, 1);
  assert.equal(second.length, 1);
  assert.deepEqual([...first, ...second].sort(), all);
});

test('batched discovery matches independently configured Vitest shards and rejects mixed projects', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'keeco-ci-batch-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const filters = ['tests/boundaries.test.ts', 'tests/boundaries-api-coverage.test.ts'];
  const suite = { cwd: '.', args: ['--project=unit', ...filters] };
  const results = discoverBatch(
    root,
    {
      second: { ...suite, args: [...suite.args, '--shard=2/2'] },
      all: suite,
      first: { ...suite, args: [...suite.args, '--shard=1/2'] },
      repeated: { ...suite, args: [...suite.args, '--shard=2/2'] }
    },
    join(directory, 'batch.json')
  );
  const { createVitest } = await import('vitest/node');
  for (const [name, shard] of [
    ['first', '1/2'],
    ['second', '2/2']
  ]) {
    const vitest = await createVitest('test', { root, watch: false, project: ['unit'], shard });
    try {
      const specs = await vitest.globTestSpecifications(filters);
      const sequencer = new vitest.config.sequence.sequencer(vitest);
      const selected = await sequencer.shard(specs);
      assert.deepEqual(
        results[name],
        selected.map((spec) => relativeFile(root, spec.moduleId)).sort()
      );
    } finally {
      await vitest.close();
    }
  }
  assert.deepEqual(results.second, results.repeated);
  assert.deepEqual([...results.first, ...results.second].sort(), results.all);
  assert.throws(
    () =>
      discoverBatch(
        root,
        { unit: suite, serial: { ...suite, args: ['--project=serial'] } },
        join(directory, 'invalid.json')
      ),
    /same working directory, project and filters/
  );
});
