import assert from 'node:assert/strict';
import { on } from 'node:events';
import { mkdirSync, renameSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createVitest, JsonReporter } from 'vitest/node';
import { assertFiles, ciDirectory, readJson, relativeFile, root, writeJson } from './common.mjs';
import FailureReporter from './failure-reporter.mjs';
import { summarizeResults, validateResult } from './run-tests.mjs';

// A reused Vitest instance may include modules from previous calls in the end event.
class BatchReporter extends JsonReporter {
  onTestRunEnd(modules) {
    if (this.files) return super.onTestRunEnd(modules.filter((m) => this.files.has(m.moduleId)));
  }
}

export async function openBatchRunner(
  plan,
  planDigest,
  reports = join(ciDirectory, 'reports'),
  checkout = root
) {
  const output = join(reports, '..', 'batch-vitest.json');
  const reporter = new BatchReporter({ outputFile: output });
  const prevHookTimeout = process.env.KEECO_CI_HOOK_TIMEOUT;
  process.env.KEECO_CI_HOOK_TIMEOUT = prevHookTimeout || '120000';
  let runner;
  try {
    runner = await createVitest('test', {
      root: checkout,
      watch: false,
      maxWorkers: 1,
      testTimeout: 180000,
      hookTimeout: 120000,
      reporters: [new FailureReporter(), reporter]
    });
  } finally {
    if (prevHookTimeout === undefined) delete process.env.KEECO_CI_HOOK_TIMEOUT;
    else process.env.KEECO_CI_HOOK_TIMEOUT = prevHookTimeout;
  }
  try {
    await runner.standalone();
    const specs = new Map(
      (await runner.globTestSpecifications()).map((spec) => [
        `${spec.project.name}:${relativeFile(checkout, spec.moduleId)}`,
        spec
      ])
    );
    return {
      async run(name) {
        const suite = plan.suites[name];
        const project = suite.group.slice('backend-'.length);
        const selected = suite.files.map((path) => {
          const spec = specs.get(`${project}:${path}`);
          assert(spec, `Undiscovered ${project} file: ${path}`);
          return spec;
        });
        const directory = join(reports, name);
        mkdirSync(directory, { recursive: true });
        rmSync(output, { force: true });
        reporter.files = new Set(selected.map((spec) => spec.moduleId));
        const started = Date.now();
        const { unhandledErrors } = await runner.runTestSpecifications(selected);
        const result = summarizeResults(readJson(output), checkout);
        assertFiles(
          result.files.map((file) => file.path),
          suite.files,
          name
        );
        renameSync(output, join(directory, 'vitest.json'));
        for (const error of unhandledErrors) console.error(error);
        const report = {
          version: 1,
          sha: plan.sha,
          runId: plan.runId,
          planDigest,
          suite: name,
          attempt: Number(process.env.GITHUB_RUN_ATTEMPT || 1),
          durationMs: Date.now() - started,
          exitCode: result.success && !unhandledErrors.length ? 0 : 1,
          result
        };
        writeJson(join(directory, 'report.json'), report);
        try {
          validateResult(report, suite);
          return true;
        } catch (error) {
          console.error(`${name}: ${error.message}`);
          return false;
        }
      },
      close: () => runner.close()
    };
  } catch (error) {
    await runner.close();
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { loadQueuePlan } = await import('./claim-backend.mjs');
  const { plan, planDigest } = loadQueuePlan();
  const runner = await openBatchRunner(plan, planDigest);
  try {
    const commands = on(process, 'message', { close: ['disconnect'] });
    process.send('ready');
    // Commands are serial: the parent waits for the receipt before claiming again.
    for await (const [name] of commands) {
      if (name === null) break;
      process.send(await runner.run(name));
    }
  } finally {
    await runner.close();
    if (process.connected) process.disconnect();
  }
}
