import { setTimeout as delay } from 'node:timers/promises';
import type { CallRecord, RunRecord } from '@keeco/agent-runtime';
import {
  encodeGraphValue,
  parseGraphValue,
  reduceGraphLoopValues,
  sessionPlanOutput,
  type GraphNodeRequest,
  type GraphPortAdvanceResult,
  type GraphValue
} from '@keeco/agent-runtime/graph';
import {
  sessionPlanCalls,
  sessionPlanReferences,
  sessionPlanTests,
  type SessionPlanArgument,
  type SessionPlanCompute,
  type SessionPlanOperation
} from '@keeco/contracts';
import { validateJsonSchemaValue } from '@keeco/harness/runtime/tools';
import { workspaceReader } from '../session-tool-roles.js';
import { declaredFields } from '../tool-result-preview.js';
import { nativeToolOutput } from './tool-parameters.js';

/** One read follows at most this many pages. */
const MAX_PAGES = 10;
const MAX_ITEMS = 16;
const RETRIES = 2;
/** Failures of the service itself, where the same read can succeed a moment later. */
const TRANSIENT = /(^|_)(rate_limited|timeout|timed_out|unreachable)$/;

type Fields = Record<string, unknown>;
const isRecord = (value: unknown): value is Fields =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const at = (value: unknown, path: string): unknown =>
  path
    .split('.')
    .reduce<unknown>((current, name) => (isRecord(current) ? current[name] : undefined), value);

const instant = /^\d{4}-\d{2}-\d{2}T\S+(Z|[+-]\d{2}:?\d{2})$/;
/** The order of two values of one type. Times that carry an offset are ordered as instants. */
function order(left: unknown, right: unknown): number {
  if (typeof left === 'number' && typeof right === 'number') return left - right;
  if (typeof left !== 'string' || typeof right !== 'string') return NaN;
  if (instant.test(left) && instant.test(right)) return Date.parse(left) - Date.parse(right);
  return left === right ? 0 : left < right ? -1 : 1;
}
const comparisons = {
  is: (actual: unknown, wanted: unknown) => actual === wanted,
  not: (actual: unknown, wanted: unknown) => actual !== wanted,
  gt: (actual: unknown, wanted: unknown) => order(actual, wanted) > 0,
  gte: (actual: unknown, wanted: unknown) => order(actual, wanted) >= 0,
  lt: (actual: unknown, wanted: unknown) => order(actual, wanted) < 0,
  lte: (actual: unknown, wanted: unknown) => order(actual, wanted) <= 0,
  contains: (actual: unknown, wanted: unknown) =>
    typeof actual === 'string' && typeof wanted === 'string' && actual.includes(wanted),
  in: (actual: unknown, wanted: unknown) => (wanted as unknown[]).includes(actual),
  exists: (actual: unknown, wanted: unknown) => (actual != null) === wanted
};

/** Ends the pass: with one more read to make, or because the plan has to stop here. */
class PlanExit extends Error {
  constructor(readonly next: GraphPortAdvanceResult) {
    super(next.kind);
  }
}
const stop = (code: string, message: string): never => {
  throw new PlanExit({
    kind: 'ready',
    outcome: 'failed',
    code: `session_plan_${code}`,
    message: `session_plan_${code}: ${message}`
  });
};

/** The list a read continues through, when its declaration says it is paged. */
function pagedList(operation: SessionPlanOperation): string | undefined {
  const inputs = operation.inputSchema.properties;
  const outputs = operation.outputSchema.properties;
  if (!isRecord(inputs) || !isRecord(outputs) || !inputs.cursor || !outputs.nextCursor) return;
  return Object.keys(outputs).find((name) => at(outputs, `${name}.type`) === 'array');
}

/**
 * The next thing a step of a session plan does, from its durable receipts
 * alone: one more read, a stop, or its checked result. A read that already
 * succeeded is never made again.
 */
export async function nextSessionPlanStep(
  request: GraphNodeRequest,
  run: RunRecord,
  calls: readonly CallRecord[]
): Promise<GraphPortAdvanceResult> {
  try {
    const outputs = await stepResult(request, run, calls);
    return { kind: 'ready', outcome: 'succeeded', port: 'success', outputs };
  } catch (error) {
    if (error instanceof PlanExit) return error.next;
    throw error;
  }
}

async function stepResult(
  request: GraphNodeRequest,
  run: RunRecord,
  calls: readonly CallRecord[]
): Promise<GraphValue> {
  const { proposal, operations } = run.binding!.graph!.fragment!;
  const { call } = sessionPlanCalls(proposal)[Number(request.node.id.slice(2)) - 1]!;
  const operation = operations[call.op]!;
  const pin = run.binding!.tools.find((tool) => tool.capability === call.op)!;
  const inputs = JSON.parse(encodeGraphValue(request.input)) as Fields;
  const references = sessionPlanReferences(call);
  const resolve = (value: SessionPlanArgument, item?: unknown): unknown =>
    'literal' in value
      ? value.literal
      : 'input' in value
        ? proposal.inputs[value.input]
        : 'item' in value
          ? value.item === '$'
            ? item
            : at(item, value.item)
          : inputs['v' + references.indexOf(value.from)];

  const parameters = nativeToolOutput(operation.inputSchema);
  const argumentsFor = (item?: unknown): Fields => {
    const args: Fields = {};
    for (const [name, value] of Object.entries(call.args)) {
      const resolved = resolve(value, item);
      if (resolved !== undefined && resolved !== null) args[name] = resolved;
      else if (parameters.required?.includes(name))
        stop(
          'missing_value',
          `${call.id}.${name} has no value, because ${JSON.stringify(value)} is absent from the result it refers to. ${call.op} was not called.`
        );
    }
    const violations = validateJsonSchemaValue(parameters, args, call.id);
    if (violations.length)
      stop('argument_invalid', `${violations.slice(0, 5).join('; ')}. ${call.op} was not called.`);
    return args;
  };
  const matching = (list: readonly unknown[], where: SessionPlanCompute['where']) => {
    const tests = sessionPlanTests(where).map((entry) => {
      const wanted =
        entry.test === 'exists' || (entry.test === 'in' && Array.isArray(entry.value))
          ? entry.value
          : resolve(entry.value as SessionPlanArgument);
      if (wanted == null)
        stop('missing_value', `${JSON.stringify(entry.value)}, compared in ${call.id}, is absent.`);
      return { ...entry, wanted };
    });
    return list.filter((entry) =>
      tests.every(({ field, test, wanted }) => comparisons[test](at(entry, field), wanted))
    );
  };
  const selected = (): unknown[] => {
    const { from, where, max = MAX_ITEMS } = call.each!;
    const list = inputs['v' + references.indexOf(from)];
    if (!Array.isArray(list)) return stop('missing_value', `${from} has no value.`);
    const names = [...new Set(sessionPlanTests(where).map(({ field }) => field))];
    const entries = matching(list, where);
    if (names.length && !entries.length)
      stop(
        'no_match',
        `None of the ${list.length} entries of ${from} matches. They have: ${sample(list, names)}`
      );
    if (entries.length > max)
      stop(
        'too_many_items',
        `${from} gives ${entries.length} entries and ${call.id} allows ${max}: ${sample(entries, [])}`
      );
    return entries;
  };

  const receipts = new Map(
    calls.map((entry) => [(entry.input.graphRequest as { sequence: number }).sequence, entry])
  );
  let sequence = 0;
  const page = async (args: Fields): Promise<Fields> => {
    for (let failures = 0; ;) {
      const receipt = receipts.get(sequence);
      if (!receipt)
        throw new PlanExit({
          kind: 'call',
          sequence,
          call: {
            kind: 'tool',
            capabilityId: pin.capability,
            capabilityVersion: pin.capabilityVersion,
            sideEffect: 'none',
            deadlineAt: null,
            input: args
          }
        });
      if (receipt.status === 'intended' || receipt.status === 'dispatched')
        throw new PlanExit({ kind: 'waiting' });
      sequence++;
      if (receipt.status === 'succeeded') return receipt.result ?? {};
      const code = receipt.error?.code ?? receipt.status;
      if (!TRANSIENT.test(code) || ++failures > RETRIES)
        throw new PlanExit({
          kind: 'ready',
          outcome: receipt.status === 'unknown' ? 'unknown' : 'failed',
          code,
          message: `${call.id} (${call.op}) failed: ${receipt.error?.message ?? receipt.status}`
        });
      const wait = receipt.updatedAt.getTime() + 1000 * failures - Date.now();
      if (!receipts.has(sequence) && wait > 0) await delay(Math.min(wait, 1000 * failures));
    }
  };

  const schema = nativeToolOutput(operation.outputSchema);
  const checkedPage = async (args: Fields) => {
    const received = await page(args);
    const violations = validateJsonSchemaValue(schema, received, call.id);
    if (violations.length)
      stop('output_invalid', `${call.op} returned: ${violations.slice(0, 5).join('; ')}`);
    return declaredFields(schema, received) as Fields;
  };
  const list = pagedList(operation);
  /** Every page of one read as a single checked result. */
  const read = async (args: Fields): Promise<Fields> => {
    const singlePage = 'cursor' in args;
    const rows: unknown[] = [];
    const seen = new Set<unknown>();
    let total: number | null = null;
    let cursor: unknown;
    let result: Fields;
    for (let pages = 1; ; pages++) {
      result = await checkedPage(cursor === undefined ? args : { ...args, cursor });
      if (result.truncated === true && !(list && result.nextCursor))
        stop('incomplete', `${call.id} returned a truncated list. Narrow the request.`);
      if (call.op === workspaceReader) result = await workspaceText(args, result, checkedPage);
      if (result.nextOffset != null)
        stop('text_requires_pagination', `${call.id} is longer than one page of text.`);
      const coverage = isRecord(result.coverage) ? result.coverage : undefined;
      if (!list) {
        if (!singlePage && coverage?.total != null && coverage.returned !== coverage.total)
          stop(
            'incomplete',
            `${call.id} returned ${coverage.returned} of ${coverage.total} entries. Narrow the request.`
          );
        break;
      }
      const entries = result[list];
      if (!Array.isArray(entries) || (coverage && coverage.returned !== entries.length))
        return stop('incomplete', `${call.id} did not return the reported page of ${list}.`);
      if (singlePage) break;
      if (typeof coverage?.total === 'number') {
        if (total !== null && total !== coverage.total)
          stop('incomplete', `${call.id} changed from ${total} to ${coverage.total} entries.`);
        total = coverage.total;
      }
      rows.push(...entries);
      cursor = result.nextCursor;
      if (total !== null && (cursor ? rows.length >= total : rows.length !== total))
        stop(
          'incomplete',
          `${call.id} read ${rows.length} of ${total} entries with inconsistent paging.`
        );
      if (!cursor) break;
      if (!entries.length || seen.has(cursor))
        stop('incomplete', `${call.id} did not advance through ${list} on page ${pages}.`);
      seen.add(cursor);
      if (pages === MAX_PAGES)
        stop(
          'incomplete',
          `${call.id} read ${rows.length} of ${total ?? 'an unknown number of'} entries. Narrow the request.`
        );
    }
    if (list && !singlePage) {
      result = {
        ...result,
        [list]: rows,
        ...(result.coverage ? { coverage: { total, returned: rows.length } } : {})
      };
      delete result.nextCursor;
    }
    for (const [name, value] of Object.entries(call.expect ?? {})) {
      const expected = resolve(value);
      const actual = at(result, name);
      if (actual !== expected)
        stop(
          'expectation_failed',
          `${call.id}.${name} is ${JSON.stringify(actual ?? null)}, not ${JSON.stringify(expected ?? null)}. Later steps were not run.`
        );
    }
    return result;
  };

  let output: Fields;
  if (call.each) {
    // Every argument is checked before the first read, so a list with a gap reads nothing.
    const invocations = selected().map(argumentsFor);
    const perItem = Object.keys(call.args).filter((name) => 'item' in call.args[name]!);
    const items: Fields[] = [];
    for (const args of invocations)
      items.push({
        ...(perItem.length
          ? { input: Object.fromEntries(perItem.map((name) => [name, args[name]])) }
          : {}),
        output: await read(args)
      });
    output = { items };
  } else output = await read(argumentsFor());

  const result = output;
  const computed = ([name, spec]: [string, SessionPlanCompute]): [string, unknown] => {
    const absent = (path: string, count: number) =>
      stop(
        'missing_value',
        `${call.id}.${name}: ${path} is absent from ${count} of the entries. Exclude them with where {"${path}":{"exists":true}}.`
      );
    let rows: unknown[] = [result];
    for (const part of spec.list.split('.')) {
      rows = rows.map((row) => at(row, part));
      if (rows.some((row) => row == null))
        stop('missing_value', `${call.id}.${name}: ${spec.list} is absent from the result.`);
      rows = rows.flat(Infinity);
    }
    rows = matching(rows, spec.where);
    if (spec.count) return [name, rows.length];
    const column = spec.sum ?? spec.min ?? spec.max;
    if (!column)
      return [
        name,
        spec.fields
          ? rows.map((row) =>
              Object.fromEntries(
                spec.fields!.flatMap((field) => {
                  const value = at(row, field);
                  return value === undefined ? [] : [[field, value]];
                })
              )
            )
          : rows
      ];
    const values = rows.map((row) => at(row, column));
    const missing = values.filter((value) => value == null).length;
    if (missing) absent(column, missing);
    if (spec.sum)
      return [
        name,
        Number(
          encodeGraphValue(
            reduceGraphLoopValues(
              { mode: 'sum', outputName: name, sourceReference: spec.list },
              values.map((value) => parseGraphValue(JSON.stringify(value)))
            )
          )
        )
      ];
    const sign = spec.min ? 1 : -1;
    return [
      name,
      values.length
        ? values.reduce((best, value) => (sign * order(value, best) < 0 ? value : best))
        : null
    ];
  };
  output = { ...output, ...Object.fromEntries(Object.entries(call.compute ?? {}).map(computed)) };

  const held = new Set(request.node.outputs.map(({ name }) => name));
  const fields = Object.keys(sessionPlanOutput(call, operation).properties as Fields);
  return parseGraphValue(
    JSON.stringify(
      Object.fromEntries(
        fields.flatMap((name) =>
          held.has(name.toLowerCase()) ? [[name.toLowerCase(), output[name] ?? null]] : []
        )
      )
    )
  );
}

async function workspaceText(
  args: Fields,
  first: Fields,
  page: (args: Fields) => Promise<Fields>
): Promise<Fields> {
  const path = String(args.path);
  if (first.formatClass !== 'text')
    return stop(
      'text_required',
      `${path} is not a text file. Read it directly for available formats.`
    );
  if (args.lines || (args.offset ?? 0) !== 0)
    return stop(
      'window_unsupported',
      `Read ${path} without a window in this plan, or request specific lines directly.`
    );
  const version = at(first, 'file.version');
  const identity = (value: Fields) =>
    JSON.stringify([
      value.projectId,
      value.folderRevision,
      value.fileId,
      value.file,
      value.instructions,
      value.totalCharacters
    ]);
  const expected = identity(first);
  let text = '';
  let current = first;
  for (let count = 1; ; count++) {
    if (
      at(current, 'file.path') !== path ||
      at(current, 'file.lifecycle') !== 'alive' ||
      (args.expectedVersion !== undefined && args.expectedVersion !== version) ||
      current.formatClass !== 'text' ||
      identity(current) !== expected
    )
      return stop('version_changed', `${path} or its workspace changed. Read it again.`);
    if (current.offset !== text.length || typeof current.text !== 'string')
      return stop('incomplete', `${path} is missing text at offset ${text.length}.`);
    text += current.text;
    if (current.nextOffset === null && text.length === first.totalCharacters) break;
    if (
      !current.text ||
      current.nextOffset !== text.length ||
      typeof first.totalCharacters !== 'number' ||
      text.length >= first.totalCharacters ||
      count === MAX_PAGES
    )
      return stop(
        'incomplete',
        `${path} is incomplete after ${text.length} characters. Continue with a direct read.`
      );
    current = await page({ path, expectedVersion: version, offset: text.length });
  }
  if (first === current) return first;
  const { lineRange: _lines, nextLine: _next, ...result } = first;
  return { ...result, text, nextOffset: null };
}

/** Enough of the entries to choose from: the compared fields, or what identifies each one. */
function sample(entries: readonly unknown[], names: readonly string[]): string {
  const shown = entries
    .slice(0, 10)
    .map((entry) =>
      !isRecord(entry)
        ? entry
        : names.length
          ? Object.fromEntries(names.map((name) => [name, at(entry, name)]))
          : Object.fromEntries(
              Object.entries(entry).filter(([name]) => /^(id|title|name)$|Id$/.test(name))
            )
    );
  return JSON.stringify(shown).slice(0, 800);
}
