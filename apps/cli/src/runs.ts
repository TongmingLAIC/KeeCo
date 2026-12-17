import type {
  CallRecord,
  CheckpointRecord,
  EventsPage,
  RunRecord,
  RunScope,
  RunStore
} from '@keeco/agent-runtime';
import { isDriverState } from '@keeco/agent-runtime';
import type { RunStatus } from '@keeco/contracts';

/**
 * Ledger observation commands (`runs list|show|events`). They read the
 * authoritative store directly — no running gateway needed — which is exactly
 * the triage story after a crash or restart: the ledger is the truth. Pure
 * formatters are exported so tests can pin the output shape.
 */

const STATUSES: readonly RunStatus[] = [
  'pending',
  'running',
  'canceling',
  'succeeded',
  'failed',
  'canceled'
];

const USAGE =
  'Usage: runs list [--limit N] [--status pending|running|canceling|succeeded|failed|canceled]\n' +
  '       runs show <runId>\n' +
  '       runs events <runId> [--after N] [--limit N]';

function clip(text: string | null | undefined, width: number): string {
  const flat = (text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > width ? `${flat.slice(0, Math.max(1, width - 1))}…` : flat;
}

/** One newest-first list line: status, creation time, id, prompt preview. */
export function formatRunRow(run: RunRecord): string {
  return `${run.status.padEnd(10)} ${run.createdAt.toISOString()} ${run.id}  ${clip(
    run.input.prompt,
    48
  )}`;
}

/** Full run detail: lifecycle, budget, driver transcript, calls, checkpoints. */
export function formatRunDetail(
  run: RunRecord,
  calls: CallRecord[],
  checkpoints: CheckpointRecord[]
): string {
  const lines: string[] = [];
  lines.push(`run ${run.id}  [${run.status}]`);
  lines.push(`  created ${run.createdAt.toISOString()}   updated ${run.updatedAt.toISOString()}`);
  lines.push(
    `  authority ${run.authority}   generation ${run.leaseGeneration}   driver v${run.driverVersion}`
  );
  const barrier = run.barrier.active ? `active (${clip(run.barrier.reason, 60)})` : 'inactive';
  lines.push(`  barrier ${barrier}`);
  lines.push(
    `  usage calls ${run.usage.callsCreated} / attempts ${run.usage.attemptsCreated}` +
      ` (budget maxCalls ${run.budget.maxCalls ?? 'unlimited'}, deadline ${run.budget.runDeadlineMs === null ? 'unlimited' : `${Math.round(run.budget.runDeadlineMs / 1000)}s`})`
  );
  lines.push(`  prompt: ${clip(run.input.prompt, 160)}`);
  if (run.input.tools.length) lines.push(`  tools: ${run.input.tools.join(', ')}`);
  if (run.failure) lines.push(`  failure: ${run.failure.code}: ${clip(run.failure.message, 160)}`);
  else if (run.output != null) lines.push(`  output: ${clip(run.output, 400)}`);
  if (isDriverState(run.driverState)) {
    const state = run.driverState;
    lines.push(`  driver: phase ${state.phase}   iteration ${state.iteration}`);
    if (state.transcript.length) {
      lines.push('  transcript:');
      state.transcript.forEach((entry, index) => {
        const who =
          entry.role === 'tool'
            ? `tool ${clip(entry.toolName ?? '', 18)} ${clip(entry.toolCallId ?? '', 14)}`
            : entry.role;
        lines.push(`    [${index}] ${who.padEnd(42)} ${clip(entry.content, 72)}`);
      });
    }
  }
  lines.push(`  calls (${calls.length}):`);
  if (calls.length)
    for (const call of calls) {
      const error = call.error ? `  ! ${clip(call.error.message, 60)}` : '';
      lines.push(
        `    ${call.kind.padEnd(5)} ${call.capabilityId.padEnd(24)} ${call.status.padEnd(10)} attempts ${call.attemptCount}${error}`
      );
    }
  else lines.push('    (none)');
  lines.push(`  checkpoints (${checkpoints.length}):`);
  if (checkpoints.length)
    for (const checkpoint of checkpoints)
      lines.push(`    ${checkpoint.id}  g${checkpoint.generation}  ${checkpoint.reason}`);
  else lines.push('    (none)');
  return lines.join('\n');
}

/** Event log lines with seq/type/payload plus gap and head bookkeeping. */
export function formatEvents(page: EventsPage): string {
  const lines = page.events.map((event) => {
    const payload = clip(JSON.stringify(event.payload), 80);
    return `${String(event.eventSeq).padStart(5)}  ${event.occurredAt.toISOString()}  ${event.type.padEnd(20)} ${payload}`;
  });
  if (page.gap)
    lines.push(`! event log gap detected after seq ${page.cursor}; refetch from a snapshot`);
  lines.push(`(${page.events.length} events, head seq ${page.head})`);
  return lines.join('\n');
}

function parseOptions(rest: string[]): { options: Map<string, string>; positional: string[] } {
  const options = new Map<string, string>();
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (arg.startsWith('--')) {
      const value = rest[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} requires a value`);
      options.set(arg, value);
      i += 1;
    } else positional.push(arg);
  }
  return { options, positional };
}

function numberOption(
  options: Map<string, string>,
  flag: string,
  fallback: number,
  min: number,
  max: number
): number {
  const raw = options.get(flag);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max)
    throw new Error(`${flag} expects an integer between ${min} and ${max}`);
  return value;
}

/** Dispatches `runs` subcommands against any RunStore implementation. */
export async function runsCommand(argv: string[], store: RunStore, scope: RunScope): Promise<void> {
  const [subcommand, ...rest] = argv;
  if (subcommand !== 'list' && subcommand !== 'show' && subcommand !== 'events')
    throw new Error(USAGE);
  const { options, positional } = parseOptions(rest);
  if (subcommand === 'list') {
    const limit = numberOption(options, '--limit', 20, 1, 200);
    const status = STATUSES.find((value) => value === options.get('--status'));
    if (options.has('--status') && !status) throw new Error(USAGE);
    const rows = await store.listRuns(scope, {
      limit,
      newestFirst: true,
      ...(status ? { status } : {})
    });
    for (const run of rows) console.log(formatRunRow(run));
    console.log(`(${rows.length} runs, newest first${status ? `, status ${status}` : ''})`);
    return;
  }
  const runId = positional[0];
  if (!runId) throw new Error(USAGE);
  const run = await store.getRun(runId);
  if (!run) throw new Error(`Run ${runId} not found`);
  if (subcommand === 'show') {
    const calls = await store.listCalls(runId);
    const checkpoints = await store.listCheckpoints(runId, 50);
    console.log(formatRunDetail(run, calls, checkpoints));
    return;
  }
  const after = numberOption(options, '--after', 0, 0, Number.MAX_SAFE_INTEGER);
  const limit = numberOption(options, '--limit', 100, 1, 500);
  console.log(formatEvents(await store.listEvents(runId, after, limit)));
}
