import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import {
  assertFiles,
  assertIdentity,
  ciDirectory,
  digest,
  readJson,
  relativeFile,
  root,
  writeJson
} from './common.mjs';
import { suiteEnvironment, validatePlan, vitestCommand } from './test-plan.mjs';
import { validateCriticalResult } from './critical-tests.mjs';

export function summarizeResults(result, directory) {
  return {
    success: result.success,
    passed: result.numPassedTests,
    failed: result.numFailedTests,
    skipped: result.numPendingTests,
    todo: result.numTodoTests,
    files: result.testResults.map((file) => ({
      path: relativeFile(directory, file.name),
      status: file.status,
      passed: file.assertionResults.filter((test) => test.status === 'passed').length,
      durationMs: file.endTime - file.startTime,
      skipped: file.assertionResults
        .filter((test) => ['skipped', 'pending', 'todo', 'disabled'].includes(test.status))
        .map((test) => test.fullName)
    }))
  };
}

export function validateResult(report, suite) {
  assert.equal(report.exitCode, 0, 'Vitest did not exit successfully');
  assert(report.result, 'Missing Vitest report');
  assert.equal(report.result.success, true, 'Vitest reported a failure');
  assert.equal(report.result.failed, 0, 'Failed assertions');
  const skippedBatch =
    /^backend-(unit|serial)-batch-\d+$/.test(report.suite) &&
    report.result.files.every((file) => file.skipped.length > 0);
  assert(report.result.passed > 0 || skippedBatch, 'No assertions executed');
  assertFiles(
    report.result.files.map((file) => file.path),
    suite.files,
    'Executed tests'
  );
  assert(
    report.result.files.every((file) => file.status === 'passed'),
    'Failed test file'
  );
  validateCriticalResult(report, suite);
}

export function runSuite(
  name,
  planPath = join(ciDirectory, 'plan/plan.json'),
  reportRoot = join(ciDirectory, 'reports')
) {
  const plan = readJson(planPath);
  assertIdentity(plan);
  validatePlan(plan);
  const suite = plan.suites[name];
  assert(suite, `Unknown suite: ${name}`);
  const directory = join(reportRoot, name);
  mkdirSync(directory, { recursive: true });
  const output = join(directory, 'vitest.json');
  rmSync(output, { force: true });
  rmSync(join(directory, 'report.json'), { force: true });
  const { cli, cwd } = vitestCommand(root, suite);
  const started = Date.now();
  const child = spawnSync(
    process.execPath,
    [
      cli,
      'run',
      ...suite.args,
      '--reporter=default',
      '--reporter=json',
      `--reporter=${join(root, 'scripts/ci/failure-reporter.mjs')}`,
      `--outputFile.json=${output}`
    ],
    { cwd, env: suiteEnvironment(suite), stdio: 'inherit' }
  );
  const report = {
    version: 1,
    sha: plan.sha,
    runId: plan.runId,
    attempt: Number(process.env.GITHUB_RUN_ATTEMPT || 1),
    planDigest: digest(readFileSync(planPath)),
    suite: name,
    exitCode: child.status,
    signal: child.signal,
    durationMs: Date.now() - started
  };
  // Preserve a failure receipt even if the test process crashed before writing JSON.
  try {
    report.result = summarizeResults(readJson(output), root);
  } catch (error) {
    report.error = error.message;
  }
  writeJson(join(directory, 'report.json'), report);
  validateResult(report, suite);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  runSuite(process.argv[2]);
