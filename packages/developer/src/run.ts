import { z } from 'zod';
import { mismatchOf, type OperationCase } from './cases.js';
import { liveNetwork, recordedNetwork, type Exchange } from './network.js';
import type { Place, ProjectFile } from './problems.js';
import { textOf } from './problems.js';
import { isolatedCapabilities, type CapabilityProject, type OperationContract } from './project.js';
import { CapabilityRunner, NetworkRefusal, RunnerError, type RunnerCall } from './runner.js';
import type { LogLevel, RunnerFailure } from './runner-protocol.js';

export interface RunIssue {
  /** The field, as the author wrote it. */
  field: string;
  message: string;
}
export interface OperationRunError extends Partial<Place> {
  stage: 'input' | 'start' | 'operation' | 'output' | 'timeout' | 'canceled' | 'isolation';
  message: string;
  /** The author's line the error came from. */
  excerpt?: string;
  issues?: RunIssue[];
  /** An origin that is declared and waits for the owner's consent. */
  origin?: string;
}
export interface OperationRun {
  operation: string;
  input: unknown;
  ok: boolean;
  output?: unknown;
  error?: OperationRunError;
  logs: { level: LogLevel; text: string }[];
  http: Exchange[];
  durationMs: number;
}
export interface RunOptions {
  /** Whether the owner lets the project reach an origin it declares. */
  allowed(origin: string): boolean;
  authorize?: () => Promise<void>;
  /** The project as the author wrote it, for the line an error came from. */
  files: readonly ProjectFile[];
  signal?: AbortSignal;
  timeoutMs?: number;
  unconfined?: boolean;
}

const chinese = { error: z.locales.zhCN().localeError };
const issuesOf = (error: z.ZodError): RunIssue[] =>
  error.issues.map((issue) => ({
    field: issue.path.join('.'),
    message:
      issue.code === 'unrecognized_keys' ? `多出的字段：${issue.keys.join('、')}` : issue.message
  }));
const describe = (issues: RunIssue[]) =>
  issues.map(({ field, message }) => (field ? `${field}：${message}` : message)).join('；');

/** The first frame that lies in the author's own files. */
export function placeOf(
  failure: RunnerFailure | undefined,
  runner: Pick<CapabilityRunner, 'packageRoot'>,
  project: Pick<CapabilityProject, 'sources'>,
  files: readonly ProjectFile[]
): (Place & { excerpt?: string }) | undefined {
  for (let error = failure; error; error = error.cause)
    for (const line of error.stack.split('\n')) {
      const at = line.indexOf(`${runner.packageRoot}/`);
      if (at < 0) continue;
      const frame = /^([^?:]+)(?:\?[^:]*)?:(\d+)(?::(\d+))?/.exec(
        line.slice(at + runner.packageRoot.length + 1)
      );
      const path = frame && project.sources.get(frame[1]!);
      if (!path) continue;
      const file = files.find((entry) => entry.path === path);
      const excerpt = file && textOf(file).split('\n')[Number(frame[2]) - 1]?.trim();
      return {
        path,
        line: Number(frame[2]),
        ...(frame[3] ? { column: Number(frame[3]) } : {}),
        ...(excerpt ? { excerpt } : {})
      };
    }
  return undefined;
}

export const startRunner = (
  project: Pick<CapabilityProject, 'packageName' | 'files' | 'modules'>,
  unconfined?: boolean,
  signal?: AbortSignal
) =>
  CapabilityRunner.start({
    ...(signal ? { signal } : {}),
    packageName: project.packageName,
    files: project.files,
    modules: project.modules,
    capabilities: isolatedCapabilities,
    ...(unconfined ? { unconfined } : {})
  });

/** Checks a call against its contract on both sides and says what went wrong where. */
export async function callOperation(
  runner: CapabilityRunner,
  project: Pick<CapabilityProject, 'sources'>,
  contract: OperationContract,
  options: Pick<RunOptions, 'files' | 'signal' | 'timeoutMs'> & {
    input: unknown;
    call?: Record<string, unknown>;
    network: (record: (exchange: Exchange) => void) => RunnerCall['network'];
  }
): Promise<OperationRun> {
  const started = Date.now();
  const run: OperationRun = {
    operation: contract.id,
    input: options.input,
    ok: false,
    logs: [],
    http: [],
    durationMs: 0
  };
  const failed = (error: OperationRunError): OperationRun => ({
    ...run,
    error,
    durationMs: Date.now() - started
  });
  const input = z.fromJSONSchema(contract.input as never).safeParse(options.input, chinese);
  if (!input.success) {
    const issues = issuesOf(input.error);
    return failed({ stage: 'input', message: `输入不符合声明：${describe(issues)}`, issues });
  }
  let refused: NetworkRefusal | undefined;
  const network = options.network((exchange) => run.http.push(exchange));
  let value: unknown;
  try {
    value = await runner.call({
      operation: contract.id,
      input: input.data,
      ...(options.call ? { call: options.call } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
      network: async (request, signal) => {
        try {
          return await network(request, signal);
        } catch (cause) {
          if (cause instanceof NetworkRefusal) refused ??= cause;
          throw cause;
        }
      },
      log(level, text) {
        if (run.logs.length < 500) run.logs.push({ level, text });
      }
    });
  } catch (cause) {
    const error = cause instanceof RunnerError ? cause : new RunnerError('failed', String(cause));
    const stage = { failed: 'operation', crashed: 'operation' } as const;
    return failed({
      stage:
        error.code in stage ? stage[error.code as keyof typeof stage] : (error.code as 'start'),
      message: error.message,
      ...placeOf(error.failure, runner, project, options.files),
      ...(refused?.code === 'network_not_allowed' ? { origin: refused.origin! } : {})
    });
  }
  const output = z.fromJSONSchema(contract.output as never).safeParse(value, chinese);
  if (!output.success) {
    const issues = issuesOf(output.error);
    return failed({
      stage: 'output',
      message: `返回的内容不符合声明：${describe(issues)}`,
      issues,
      ...(contract.line ? { path: 'keeco.yaml', line: contract.line } : {})
    });
  }
  return { ...run, ok: true, output: output.data, durationMs: Date.now() - started };
}

async function withRunner(
  project: CapabilityProject,
  operation: string,
  input: unknown,
  options: Pick<RunOptions, 'files' | 'unconfined' | 'signal'>,
  use: (runner: CapabilityRunner, contract: OperationContract) => Promise<OperationRun>
): Promise<OperationRun> {
  const none = { operation, input, ok: false, logs: [], http: [], durationMs: 0 };
  const contract = project.operations.find(({ id }) => id === operation);
  if (!contract)
    return { ...none, error: { stage: 'input', message: `没有名为 ${operation} 的操作。` } };
  let runner: CapabilityRunner;
  try {
    runner = await startRunner(project, options.unconfined, options.signal);
  } catch (cause) {
    const error = cause instanceof RunnerError ? cause : new RunnerError('start', String(cause));
    return {
      ...none,
      error: {
        stage: error.code === 'isolation' || error.code === 'canceled' ? error.code : 'start',
        message: error.message,
        ...(error.packageRoot
          ? placeOf(error.failure, { packageRoot: error.packageRoot }, project, options.files)
          : {})
      }
    };
  }
  try {
    const run = await use(runner, contract);
    return { ...run, logs: [...runner.startOutput, ...run.logs] };
  } finally {
    await runner.close();
  }
}

/** Runs one operation of the newest files in a process that ends with it. */
export const runOperation = (
  project: CapabilityProject,
  operation: string,
  input: unknown,
  options: RunOptions
) =>
  withRunner(project, operation, input, options, (runner, contract) =>
    callOperation(runner, project, contract, {
      ...options,
      input,
      network: (record) =>
        liveNetwork(
          {
            effect: contract.effect,
            declared: project.network,
            allowed: options.allowed,
            authorize: options.authorize
          },
          record
        )
    })
  );

export interface CaseResult {
  name: string;
  path: string;
  line: number;
  ok: boolean;
  /** Why the case did not pass. */
  reason?: string;
  run: OperationRun;
}

/** Runs a case against what it recorded. Nothing leaves the computer. */
export async function runCase(
  project: CapabilityProject,
  entry: OperationCase,
  options: Omit<RunOptions, 'allowed'>
): Promise<CaseResult> {
  const read = (path: string) => options.files.find((file) => file.path === path)?.content;
  const run = await withRunner(project, entry.operation, entry.input, options, (runner, contract) =>
    callOperation(runner, project, contract, {
      ...options,
      input: entry.input,
      network: (record) =>
        recordedNetwork(
          { effect: contract.effect, declared: project.network },
          entry.http,
          read,
          record
        )
    })
  );
  const reason =
    entry.error === undefined
      ? run.error
        ? run.error.message
        : mismatchOf(entry.expect, run.output)
      : !run.error
        ? `期望报错“${entry.error}”，但运行成功了。`
        : (run.error.stage === 'operation' || run.error.stage === 'input') &&
            run.error.message.includes(entry.error)
          ? null
          : `期望报错“${entry.error}”，实际是“${run.error.message}”`;
  const { name, path, line } = entry;
  return { name, path, line, ok: reason === null, ...(reason === null ? {} : { reason }), run };
}

export async function runCases(
  project: CapabilityProject,
  cases: readonly OperationCase[],
  options: Omit<RunOptions, 'allowed'>
): Promise<CaseResult[]> {
  const results: CaseResult[] = [];
  const next = cases.entries();
  const worker = async () => {
    for (const [index, entry] of next) {
      options.signal?.throwIfAborted();
      results[index] = await runCase(project, entry, options);
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  return results;
}
