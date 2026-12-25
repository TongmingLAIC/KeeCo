import { reportedCosts } from '@keeco/usage';

const measured = (n) => Number.isSafeInteger(n) && n >= 0;
const count = (n) => (measured(n) ? n : null);
const total = (...parts) => (parts.every(measured) ? parts.reduce((a, b) => a + b, 0) : null);

export function usageFromWire(raw, protocol) {
  const billing = raw.billing_usage;
  if (
    protocol === 'anthropic.messages' &&
    billing?.source === 'oai_chat' &&
    billing.semantic === 'openai'
  )
    return usageFromWire(billing.openai_usage ?? {}, 'openai.chat');
  if (protocol === 'anthropic.messages') {
    const input = count(raw.input_tokens);
    const output = count(raw.output_tokens);
    const cacheRead = count(raw.cache_read_input_tokens);
    const cacheWrite = count(raw.cache_creation_input_tokens);
    // Some compatible services report only cache reads. Keep the missing detail unknown.
    const readOnly = measured(cacheRead) && !Object.hasOwn(raw, 'cache_creation_input_tokens');
    return {
      input,
      output,
      total: total(input, output, cacheRead, readOnly ? 0 : cacheWrite),
      cacheRead,
      ...(readOnly ? {} : { cacheWrite })
    };
  }
  if (protocol === 'gemini.generate_content') {
    const candidates = count(raw.candidatesTokenCount);
    const reasoning = count(raw.thoughtsTokenCount);
    return {
      input: count(raw.promptTokenCount),
      candidates,
      reasoning,
      output: total(candidates, reasoning),
      total: count(raw.totalTokenCount),
      cached: count(raw.cachedContentTokenCount)
    };
  }
  const input = count(raw.prompt_tokens);
  const output = count(raw.completion_tokens);
  return {
    input,
    output,
    total: count(raw.total_tokens) ?? total(input, output),
    cached: count(raw.prompt_tokens_details?.cached_tokens ?? raw.prompt_cache_hit_tokens),
    reasoning: count(raw.completion_tokens_details?.reasoning_tokens)
  };
}

// Anthropic's native input excludes both cache buckets. Its OpenAI billing
// envelope already includes them, as do OpenAI and Gemini prompt totals.
export function inputOf(row) {
  return row && ('cacheRead' in row || 'cacheWrite' in row)
    ? total(row.input, row.cacheRead, 'cacheWrite' in row ? row.cacheWrite : 0)
    : count(row?.input);
}

const attemptId = (call) => call.requestId ?? call.attemptId;
const knownId = (id) => typeof id === 'string' && id.length > 0;
const required = ['promptTokens', 'completionTokens', 'totalTokens'];
const optional = ['cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'];

export function reconcileAttempts(providerCalls, usage, protocol) {
  const issues = {};
  const issue = (name) => {
    issues[name] = (issues[name] ?? 0) + 1;
  };
  const attempts = Map.groupBy(providerCalls, attemptId);
  const rows = Map.groupBy(
    usage.filter((row) => row.errorCode !== 'admission_refused'),
    (row) => row.requestId
  );
  const priced = [];
  const unknownDetails = { cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
  let matched = 0;
  let unknownUsage = 0;
  if (!providerCalls.length) issue('no_attempts');
  for (const [id, records] of rows) {
    if (!knownId(id) || !attempts.has(id)) issue('unmatched_receipt');
    if (records.length > 1) issue('duplicate_receipt');
  }
  for (const [id, calls] of attempts) {
    if (!knownId(id) || calls.length !== 1) {
      issue(!knownId(id) ? 'missing_identity' : 'duplicate_attempt');
      unknownUsage += calls.length;
      continue;
    }
    const records = rows.get(id);
    if (records?.length !== 1) {
      if (!records) issue('missing_receipt');
      unknownUsage++;
      continue;
    }
    const [call] = calls;
    const [row] = records;
    const wire = call.usage;
    const ledger = row.usage;
    const fields = {
      promptTokens: inputOf(wire),
      completionTokens: wire?.output,
      totalTokens: wire?.total,
      cacheReadTokens: wire?.cacheRead ?? wire?.cached,
      cacheWriteTokens: wire?.cacheWrite,
      reasoningTokens: wire?.reasoning
    };
    for (const key of optional) if (!measured(fields[key])) unknownDetails[key]++;
    if (
      row.errorCode === 'usage_unavailable' ||
      required.some((key) => !measured(fields[key]) || !measured(ledger?.[key]))
    ) {
      issue('unknown_usage');
      unknownUsage++;
      continue;
    }
    if (row.protocol && row.protocol !== protocol) issue('protocol_mismatch');
    if (row.status === 'succeeded' && (call.status >= 400 || typeof call.status === 'string'))
      issue('status_mismatch');
    let mismatch = false;
    for (const [key, n] of Object.entries(fields)) {
      if (!measured(n) || ledger[key] === n) continue;
      mismatch = true;
      issue(key);
    }
    if (!mismatch) matched++;
    if (
      typeof row.costDecimal === 'string' &&
      /^\d{1,26}(?:\.\d{1,12})?$/.test(row.costDecimal) &&
      typeof row.currency === 'string' &&
      /^[A-Z]{3}$/.test(row.currency)
    )
      priced.push(row);
  }
  const unpriced = providerCalls.length - priced.length;
  const ok = !Object.keys(issues).length;
  return {
    ok,
    attempts: providerCalls.length,
    matched,
    unknownUsage,
    unknownDetails,
    unpriced,
    costs:
      ok && !unpriced
        ? Object.fromEntries(reportedCosts(priced).map((row) => [row.currency, row.costDecimal]))
        : null,
    issues
  };
}
