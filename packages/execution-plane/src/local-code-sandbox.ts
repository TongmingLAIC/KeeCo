import type { Context, Plugin } from '@keeco/cordis';
import { createNativeCodeSandbox } from './native-code-sandbox.js';
export { createNativeCodeSandbox } from './native-code-sandbox.js';
import { spawn } from 'node:child_process';
import {
  type CodeSandboxPort,
  type CodeCommandResult
} from '@keeco/plugins/composition/libraries/workspace/sandbox';
import { cleanupProjectSandboxes, DEFAULT_PROJECT_IMAGE } from './project-sandbox.js';
import { buildCommandEnv, OutputCollector, validateCommandArgv } from './project-workspace.js';
import { createLocalSnapshotSandbox } from './local-snapshot-sandbox.js';
import {
  createLocalSandboxReadiness,
  type LocalSandboxReadinessOwner
} from './local-sandbox-readiness.js';
import {
  validateSandboxDependencies,
  npmDependencyPolicy,
  type NpmDependencySnapshot
} from './project-npm-dependencies.js';

/** Uses the existing container boundary; never runs model commands on the host. */
export function createLocalCodeSandbox(
  image = DEFAULT_PROJECT_IMAGE,
  preparedDependencies?: NpmDependencySnapshot
): CodeSandboxPort & { readiness: LocalSandboxReadinessOwner } {
  const readiness = createLocalSandboxReadiness(image);
  return {
    readiness,
    backend: 'docker',
    recover: cleanupProjectSandboxes,
    async run(input) {
      const dependencies = input.dependencies ?? preparedDependencies;
      input.signal.throwIfAborted();
      const command = validateCommandArgv(input.command);
      if (!command.ok) throw new Error(command.reason);
      if (dependencies)
        await validateSandboxDependencies(input.directory, dependencies, input.signal);
      const ready = await readiness.refresh(true);
      input.signal.throwIfAborted();
      if (!ready.ready) throw new Error(`project_sandbox_unavailable: ${ready.message}`);
      const imageId = ready.imageId;
      const sandbox = await createLocalSnapshotSandbox({
        directory: input.directory,
        cwd: input.cwd,
        argv: command.argv,
        env: {
          ...buildCommandEnv('/tmp', '/tmp'),
          KEECO_EXPECTED_SOURCE_DIGEST: input.expectedSourceDigest
        },
        image: imageId,
        timeoutMs: input.timeoutMs,
        signal: input.signal,
        ...(dependencies ? { dependencies } : {})
      });
      const started = Date.now();
      const stdout = new OutputCollector(48_000, 16_000),
        stderr = new OutputCollector(48_000, 16_000);
      try {
        input.signal.throwIfAborted();
        let transfer: Promise<void> | undefined;
        let transferError: unknown;
        const transferController = new AbortController();
        const result = await new Promise<CodeCommandResult>((resolve) => {
          const child = spawn(sandbox.argv[0]!, sandbox.argv.slice(1), {
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true
          });
          let canceled = false,
            timedOut = false,
            settled = false;
          const stop = () => {
            transferController.abort();
            void sandbox
              .dispose()
              .catch(() => {})
              .finally(() => child.kill('SIGKILL'));
          };
          const abort = () => {
            canceled = true;
            stop();
          };
          const timer = setTimeout(() => {
            timedOut = true;
            stop();
          }, input.timeoutMs);
          const finish = (exitCode: number | null, signal: string | null) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            input.signal.removeEventListener('abort', abort);
            resolve({
              exitCode: canceled || timedOut ? null : exitCode,
              signal,
              canceled,
              timedOut,
              durationMs: Date.now() - started,
              image: imageId,
              ...(exitCode === 0 && !canceled && !timedOut && input.expectedSourceDigest
                ? { verifiedSourceDigest: input.expectedSourceDigest }
                : {}),
              ...(dependencies
                ? {
                    dependencySnapshot: {
                      manager: 'npm' as const,
                      root: dependencies.root,
                      digest: dependencies.digest,
                      policy: npmDependencyPolicy
                    }
                  }
                : {}),
              stdout: stdout.finish(),
              stderr: stderr.finish()
            });
          };
          child.stdout.on('data', (data: Buffer) => stdout.push(data));
          child.stderr.on('data', (data: Buffer) => stderr.push(data));
          child.on('error', (error) => {
            stderr.push(Buffer.from(error.message));
            finish(null, null);
          });
          child.on('close', finish);
          transfer = sandbox
            .transfer(child.stdin, AbortSignal.any([input.signal, transferController.signal]))
            .catch((error) => {
              transferError = error;
              stop();
            });
          input.signal.addEventListener('abort', abort, { once: true });
          if (input.signal.aborted) abort();
        });
        await transfer;
        if (transferError && !result.canceled && !result.timedOut) throw transferError;
        return result;
      } finally {
        // No snapshot cleanup or next command until the container is gone.
        await sandbox.dispose();
      }
    }
  };
}

export function usesNativeWorkspaceSandbox(
  image?: string,
  mode: 'auto' | 'native' | 'docker' = 'auto'
) {
  return (
    mode === 'native' ||
    (mode === 'auto' &&
      (!image || image === DEFAULT_PROJECT_IMAGE) &&
      ['darwin', 'linux'].includes(process.platform))
  );
}

/** Personal host provider. Disposal cancels commands through the selected provider. */
export function createLocalCodeSandboxPlugin(
  image?: string,
  mode: 'auto' | 'native' | 'docker' = 'auto'
): Plugin.Object {
  return {
    name: 'keeco-local-snapshot-sandbox',
    provide: ['codingSandbox'],
    apply(ctx: Context) {
      const provider = usesNativeWorkspaceSandbox(image, mode)
        ? createNativeCodeSandbox()
        : createLocalCodeSandbox(image);
      const lifetime = new AbortController();
      ctx.provide('codingSandbox', {
        ...provider,
        recover: (directory, previous = provider.backend) =>
          previous === 'docker' ? cleanupProjectSandboxes(directory) : Promise.resolve(),
        run: (input) =>
          provider.run({ ...input, signal: AbortSignal.any([input.signal, lifetime.signal]) })
      });
      ctx.effect(() => () => {
        lifetime.abort();
        provider.readiness.close();
      });
    }
  };
}
