import assert from 'node:assert/strict';
import { appendFileSync, globSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { assertIdentity, ciDirectory, digest, identity, readJson } from './common.mjs';
import { validatePlan, validateScopePlan } from './test-plan.mjs';
import { validateResult } from './run-tests.mjs';
import { scopePolicy } from './impact.mjs';

export const requiredJobs = [
  'prepare',
  'local-sqlite',
  'source-checks',
  'plugin-tests',
  'plugin-boundary',
  'client-tests',
  'client-builds',
  'backend-tests',
  'deployment-image',
  'external-content-scanner'
];

export function verifyJobs(jobs, macos, windows = false) {
  assert.equal(jobs.scope?.result, 'success', 'Required job scope');
  const scope = jobs.scope.outputs?.scope;
  const policy = scopePolicy(scope);
  for (const name of requiredJobs)
    assert.equal(jobs[name]?.result, policy[name] ? 'success' : 'skipped', `Required job ${name}`);
  for (const [name, enabled, label] of [
    ['external-content-scanner-macos', macos, 'macOS scanner result'],
    ['desktop-windows', windows, 'Windows desktop result']
  ])
    assert.equal(jobs[name]?.result, enabled && scope === 'system' ? 'success' : 'skipped', label);
  return scope;
}

export function verifyReports(plan, planDigest, reports, context, attempt) {
  assertIdentity(plan, context);
  validatePlan(plan);
  const latest = new Map();
  const seen = new Set();
  for (const report of reports) {
    assert.equal(report.version, 1);
    assertIdentity(report, context);
    assert.equal(report.planDigest, planDigest, 'Report belongs to a different test plan');
    assert(Object.hasOwn(plan.suites, report.suite), `Unexpected suite: ${report.suite}`);
    assert(
      Number.isInteger(report.attempt) && report.attempt >= 1 && report.attempt <= attempt,
      'Invalid report attempt'
    );
    const previous = latest.get(report.suite);
    const key = `${report.suite}/${report.attempt}`;
    assert(!seen.has(key), `Duplicate report: ${key}`);
    seen.add(key);
    if (!previous || previous.attempt < report.attempt) latest.set(report.suite, report);
  }
  for (const [name, suite] of Object.entries(plan.suites)) {
    const report = latest.get(name);
    assert(report, `Missing test report: ${name}`);
    validateResult(report, suite);
  }
  for (const group of ['backend-unit', 'backend-serial']) {
    if (!plan.groups[group]) continue;
    assert(
      [...latest.values()].some((r) => plan.suites[r.suite].group === group && r.result.passed > 0),
      `No assertions executed in ${group}`
    );
  }
  return [...latest.values()];
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const macos = process.env.ENABLE_MACOS_SCANNER === 'true';
  const windows = process.env.ENABLE_WINDOWS_DESKTOP === 'true';
  const scope = verifyJobs(JSON.parse(process.env.CI_JOB_RESULTS || '{}'), macos, windows);
  if (scope === 'plugins') {
    const message = 'Plugin-only changes. System verification jobs were intentionally skipped.';
    console.log(message);
    if (process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, message + '\n');
    process.exit(0);
  }
  const planPath = join(ciDirectory, 'plan/plan.json');
  const plan = readJson(planPath);
  assert.equal(plan.scope, scope, 'Plan scope does not match the changed paths');
  validateScopePlan(plan, undefined, macos, windows);
  const reports = (
    scope === 'docs' ? [] : globSync('**/report.json', { cwd: join(ciDirectory, 'reports') })
  ).map((file) => readJson(join(ciDirectory, 'reports', file)));
  const results = verifyReports(
    plan,
    digest(readFileSync(planPath)),
    reports,
    identity(),
    Number(process.env.GITHUB_RUN_ATTEMPT || 1)
  );
  const lines = [
    `${scope} verification. ${plan.deferredPluginTests.length} plugin-owned test files deferred; ${plan.deferredSystemTests?.length || 0} system test files outside this impact scope.`,
    '',
    '| Suite | Passed | Skipped | Todo | Minutes |',
    '| --- | ---: | ---: | ---: | ---: |'
  ];
  for (const report of results)
    lines.push(
      `| ${report.suite} | ${report.result.passed} | ${report.result.skipped} | ${report.result.todo} | ${(report.durationMs / 60000).toFixed(1)} |`
    );
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);
}
