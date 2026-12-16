import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { decimalToPicos, formatPicos, reportedCosts } from '@keeco/usage/money';
import { isMonitorRead, summarizeMeasurements } from '@keeco/monitor';
import { reconcileAttempts } from './harness-efficiency-usage.mjs';

// Compare admitted intents in one run. No arguments or fingerprints leave this closure.
export function classifyRunTools() {
  const seen = new Set();
  return (intent) => {
    if (intent.notDispatched) return { dispatched: false, read: false, repeatedRead: false };
    if (!intent.sideEffect) return {};
    if (
      intent.sideEffect !== 'none' ||
      !isMonitorRead(intent.activity, intent.executionPin?.capability)
    )
      return { dispatched: true, read: false, repeatedRead: false };
    const pin = intent.executionPin;
    if (!pin?.capability || !intent.arguments) return { dispatched: true, read: true };
    const key = JSON.stringify(
      [pin.capability, pin.operation, intent.schemaDigest, intent.arguments],
      (_, value) =>
        value && typeof value === 'object' && !Array.isArray(value)
          ? Object.fromEntries(
              Object.keys(value)
                .sort()
                .map((key) => [key, value[key]])
            )
          : value
    );
    const repeatedRead = seen.has(key);
    seen.add(key);
    return { dispatched: true, read: true, repeatedRead };
  };
}

const measured = (n) => (Number.isSafeInteger(n) && n >= 0 ? n : null);
const attemptId = (call) => call.requestId ?? call.attemptId;
const statuses = new Set(['succeeded', 'failed', 'canceled', 'timeout']);

function reportedCost(entries) {
  if (!entries.length) return null;
  const costs = reportedCosts(
    entries.map(([currency, costDecimal]) => ({ currency, costDecimal }))
  );
  return Object.fromEntries(costs.map(({ currency, costDecimal }) => [currency, costDecimal]));
}

function checkUsage(result, calls, usage, protocol, attemptsById) {
  if (!calls || !usage) return null;
  const { ok, attempts, matched, unknownUsage, unpriced, costs } = reconcileAttempts(
    calls,
    usage,
    protocol
  );
  const recorded = result.reconciliation;
  const consistent =
    calls.every((call) => attemptsById.get(attemptId(call)).length === 1) &&
    (!recorded ||
      (recorded.ok === true &&
        recorded.attempts === attempts &&
        recorded.matched === matched &&
        recorded.unknownUsage === unknownUsage &&
        recorded.unpriced === unpriced &&
        isDeepStrictEqual(recorded.costs, costs)));
  return {
    ok: ok && consistent,
    attempts,
    matched,
    unknownUsage,
    unpriced,
    costs: consistent ? costs : null
  };
}

function sampleMetrics(result, protocol, attemptsById) {
  const calls = Array.isArray(result.providerCalls) ? result.providerCalls : null;
  const tools = Array.isArray(result.tools) ? result.tools : null;
  const reports = calls?.map((call) => measured(call.usage?.total)).filter(Number.isFinite);
  const complete = calls?.length > 0 && reports.length === calls.length;
  const count = (field) =>
    tools?.every((tool) => typeof tool[field] === 'boolean')
      ? tools.filter((tool) => tool[field]).length
      : null;
  const readCalls = count('read');
  const usage = Array.isArray(result.usage) ? result.usage : null;
  const priced = usage?.filter(
    (row) =>
      typeof row?.costDecimal === 'string' &&
      /^-?\d{1,26}(?:\.\d{1,12})?$/.test(row.costDecimal) &&
      typeof row.currency === 'string' &&
      /^[A-Z]{3}$/.test(row.currency)
  );
  const times = tools?.filter((t) => t.read && t.ok).map((t) => measured(t.resultElapsedMs));
  const last = result.turns?.at(-1)?.status;
  return {
    id: result.id,
    sample: measured(result.sample),
    status: result.failure ? 'error' : statuses.has(last) ? last : 'unknown',
    passed: typeof result.passed === 'boolean' ? result.passed : null,
    reconciliation: checkUsage(result, calls, usage, protocol, attemptsById),
    reportedCostByCurrency: reportedCost(
      priced?.map((row) => [row.currency, row.costDecimal]) ?? []
    ),
    metrics: {
      elapsedMs: measured(result.elapsedMs),
      firstVisibleAnswerMs: measured(result.firstVisibleAnswerMs),
      firstReadReceiptMs:
        readCalls && times?.length && times.every(Number.isFinite) ? Math.min(...times) : null,
      modelCalls: calls?.length ?? null,
      modelWallMs: measured(result.efficiency?.modelWallMs),
      usageReports: reports?.length ?? null,
      usageEvents: usage?.length ?? null,
      pricedUsageEvents: priced?.length ?? null,
      tokens: complete ? reports.reduce((sum, n) => sum + n, 0) : null,
      inputTokens: complete ? measured(result.efficiency?.inputTokens) : null,
      outputTokens: complete ? measured(result.efficiency?.outputTokens) : null,
      toolAttempts: tools?.length ?? null,
      toolCalls: count('dispatched'),
      failedToolAttempts: tools?.filter((tool) => tool.failure).length ?? null,
      discoveryAttempts: measured(result.efficiency?.discoveryCalls),
      readCalls,
      repeatedReads: count('repeatedRead')
    }
  };
}

function billingSummary(samples, graded, passed) {
  const checks = samples.map((row) => row.reconciliation).filter(Boolean);
  const sum = (key) => checks.reduce((n, check) => n + check[key], 0);
  const checked = checks.length;
  const failed = checks.filter((check) => !check.ok).length;
  const ok = checked > 0 && checked === samples.length && !failed;
  const attempts = sum('attempts');
  const unknownUsage = sum('unknownUsage');
  const unpriced = sum('unpriced');
  let costPerSuccess = null;
  if (ok && !unpriced && passed && graded === samples.length) {
    // Failed tasks contribute to the numerator. Round once at ledger precision.
    const costs = reportedCost(checks.flatMap((check) => Object.entries(check.costs)));
    if (costs && Object.keys(costs).length === 1) {
      const [[currency, total]] = Object.entries(costs);
      const divisor = BigInt(passed);
      const costDecimal = formatPicos((decimalToPicos(total) + divisor / 2n) / divisor);
      costPerSuccess = { currency, costDecimal };
    }
  }
  return {
    reconciliation: {
      ok,
      checked,
      failed,
      attempts,
      matched: sum('matched'),
      unknownUsage,
      unpriced
    },
    unknownUsageRate: checked === samples.length && attempts ? unknownUsage / attempts : null,
    costPerSuccess
  };
}

function aggregate(samples) {
  const statuses = Object.groupBy(samples, (row) => row.status);
  const graded = samples.filter((row) => row.passed !== null).length;
  const passed = samples.filter((row) => row.passed).length;
  const classified = samples
    .map((row) => row.metrics)
    .filter((m) => m.readCalls !== null && m.repeatedReads !== null);
  const reads = classified.reduce((sum, row) => sum + row.readCalls, 0);
  return {
    n: samples.length,
    statuses: Object.fromEntries(Object.entries(statuses).map(([key, rows]) => [key, rows.length])),
    graded,
    passed,
    ...billingSummary(samples, graded, passed),
    repeatedReadRate: reads
      ? classified.reduce((sum, row) => sum + row.repeatedReads, 0) / reads
      : null,
    reportedCostByCurrency: reportedCost(
      samples.flatMap((row) => Object.entries(row.reportedCostByCurrency ?? {}))
    ),
    metrics: summarizeMeasurements(
      samples.map((row) => row.metrics),
      { totals: true }
    )
  };
}

export function summarizeHarnessReport(report) {
  if (
    !Array.isArray(report?.results) ||
    !report.results.every((r) => typeof r?.id === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(r.id))
  )
    throw new Error('Invalid harness efficiency report');
  // A physical attempt can have only one owner, even across different scenarios.
  const attemptsById = Map.groupBy(
    report.results.flatMap((r) => (Array.isArray(r.providerCalls) ? r.providerCalls : [])),
    attemptId
  );
  const samples = report.results.map((result) =>
    sampleMetrics(result, report.protocol, attemptsById)
  );
  const scenarios = Object.groupBy(samples, (sample) => sample.id);
  const overall = aggregate(samples);
  if (report.unassigned?.attempts || report.unassigned?.receipts) {
    overall.reconciliation.ok = false;
    overall.reconciliation.unassigned = report.unassigned;
    overall.costPerSuccess = null;
    overall.unknownUsageRate = null;
  }
  return {
    samples,
    overall,
    byScenario: Object.fromEntries(
      Object.entries(scenarios).map(([id, rows]) => [id, aggregate(rows)])
    )
  };
}

if (import.meta.main) {
  if (!process.argv[2]) {
    console.error('Pass one or more harness-efficiency-real JSON reports.');
    process.exitCode = 1;
  }
  for (const [index, path] of process.argv.slice(2).entries()) {
    try {
      const report = JSON.parse(await readFile(path, 'utf8'));
      console.log(JSON.stringify(summarizeHarnessReport(report)));
    } catch {
      console.error(`Cannot read harness efficiency report #${index + 1}.`);
      process.exitCode = 1;
    }
  }
}
