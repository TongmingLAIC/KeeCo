import { isDeepStrictEqual } from 'node:util';
import { queryInputSchema, type DataInvocation, type VersionRef } from './contracts.js';
import {
  analysisPlanSchema,
  analysisReviewSchema,
  type AnalysisPlan
} from './analysis-contracts.js';
import { UnifiedDataStore, textDigest, sourceTextDigest, type Representation } from './store.js';
import { decimalCents, formatCents } from './csv.js';
import { DataModelResponseError } from './ports.js';

type Origin = { source: string; row: number; column: string };
type Row = { values: Record<string, string>; origins: Record<string, Origin[]> };
type Table = { columns: string[]; rows: Row[] };
type Evidence = { id: string; name: string; version: VersionRef; locator: string; quote: string };
class QueryIssue extends Error {}
const fail = (code: string): never => {
  throw new QueryIssue(code);
};
const column = (table: Table, name: string) => {
  if (!table.columns.includes(name)) fail(`unknown_column:${name}`);
};
const decimal = (value: string) => {
  // No locale/currency guessing, scientific notation, rounding or floating point.
  try {
    return decimalCents(value.trim());
  } catch {
    return fail(`invalid_decimal:${value.slice(0, 80)}`);
  }
};
const originKey = (o: Origin) => JSON.stringify([o.source, o.row, o.column]);

/** Deterministic relational operators; model output never becomes SQL or executable code. */
export function executeAnalysisPlan(plan: AnalysisPlan, sources: Map<string, Representation>) {
  const tables = new Map<string, Table>();
  const used = new Set<string>();
  const counts: { id: string; operation: string; inputRows: number; outputRows: number }[] = [];
  for (const [id, r] of sources)
    if (r.kind !== 'document')
      tables.set(id, {
        columns: r.columns,
        rows: r.rows.map((values, row) => ({
          values,
          origins: Object.fromEntries(r.columns.map((c) => [c, [{ source: id, row, column: c }]]))
        }))
      });
  const get = (id: string) => {
    const table = tables.get(id);
    if (!table)
      return fail(
        `unknown_table:${id}${sources.get(id)?.kind === 'document' ? ': 文档应使用 findings，而非表步骤或表输出；仅针对文档回答时请使用 steps=[] 和 outputs=[]' : ''}`
      );
    if (sources.has(id)) used.add(id);
    return table;
  };
  for (const step of plan.steps) {
    if (
      tables.has(step.id) ||
      sources.has(step.id) ||
      ['__proto__', 'constructor', 'prototype'].includes(step.id)
    )
      fail('duplicate_step');
    let result: Table, inputRows: number;
    if (step.operation === 'filter') {
      const input = get(step.input);
      inputRows = input.rows.length;
      for (const c of step.conditions) column(input, c.column);
      result = {
        columns: input.columns,
        rows: input.rows.filter((row) =>
          step.conditions.every((c) => {
            const value = row.values[c.column]!;
            const values = Array.isArray(c.value) ? c.value : [c.value];
            if (c.operator === 'in') return values.includes(value);
            if (c.operator === 'not_in') return !values.includes(value);
            if (values.length !== 1) return fail('invalid_filter_value');
            const expected = values[0]!;
            if (c.operator === 'eq') return value === expected;
            if (c.operator === 'ne') return value !== expected;
            if (c.operator === 'contains') return value.includes(expected);
            const a = decimal(value),
              b = decimal(expected);
            return c.operator === 'gt'
              ? a > b
              : c.operator === 'gte'
                ? a >= b
                : c.operator === 'lt'
                  ? a < b
                  : a <= b;
          })
        )
      };
    } else if (step.operation === 'join') {
      const left = get(step.left),
        right = get(step.right);
      inputRows = left.rows.length;
      column(left, step.leftKey);
      column(right, step.rightKey);
      const columns = [...left.columns, ...right.columns.map((c) => step.rightPrefix + c)];
      if (new Set(columns).size !== columns.length) fail('join_column_collision');
      const index = new Map<string, Row[]>();
      for (const row of right.rows) {
        const key = row.values[step.rightKey]!;
        const matches = index.get(key) ?? [];
        matches.push(row);
        index.set(key, matches);
      }
      result = {
        columns,
        rows: left.rows.map((row) => {
          const key = row.values[step.leftKey]!;
          const matches = index.get(key);
          if (!key || !matches?.length) return fail(`missing_join:${key}`);
          if (matches.length !== 1) return fail(`ambiguous_join:${key}`);
          const match = matches[0]!;
          return {
            values: {
              ...row.values,
              ...Object.fromEntries(
                right.columns.map((c) => [step.rightPrefix + c, match.values[c]!])
              )
            },
            origins: {
              ...row.origins,
              ...Object.fromEntries(
                right.columns.map((c) => [step.rightPrefix + c, match.origins[c]!])
              )
            }
          };
        })
      };
    } else if (step.operation === 'aggregate') {
      const input = get(step.input);
      inputRows = input.rows.length;
      for (const c of step.groupBy) column(input, c);
      for (const m of step.metrics) {
        if (m.operation === 'sum' && !m.column) fail('sum_column_required');
        if (m.column) column(input, m.column);
      }
      if (step.metrics.some((m) => m.operation === 'sum'))
        for (const c of input.columns) {
          if (
            /(?:currency|币种|货币|单位|\bunit\b)/i.test(c) &&
            !step.groupBy.includes(c) &&
            new Set(input.rows.map((r) => r.values[c])).size > 1
          )
            fail(`mixed_units_require_grouping:${c}`);
        }
      const columns = [...step.groupBy, ...step.metrics.map((m) => m.name)];
      if (new Set(columns).size !== columns.length) fail('aggregate_column_collision');
      const groups = new Map<string, Row[]>();
      for (const row of input.rows) {
        const key = JSON.stringify(step.groupBy.map((c) => row.values[c]));
        const members = groups.get(key) ?? [];
        members.push(row);
        groups.set(key, members);
      }
      if (!input.rows.length && !step.groupBy.length) groups.set('[]', []);
      result = {
        columns,
        rows: [...groups.values()].map((members) => {
          const values: Record<string, string> = Object.fromEntries(
            step.groupBy.map((c) => [c, members[0]?.values[c] ?? ''])
          );
          const origins: Record<string, Origin[]> = Object.fromEntries(
            step.groupBy.map((c) => [c, members.flatMap((r) => r.origins[c] ?? [])])
          );
          for (const m of step.metrics) {
            const contributors = members.flatMap((r) =>
              m.column ? (r.origins[m.column] ?? []) : Object.values(r.origins).flat()
            );
            if (m.operation === 'sum') {
              const seen = new Set<string>();
              for (const row of members) {
                const identity = JSON.stringify(
                  (row.origins[m.column!] ?? []).map(originKey).sort()
                );
                if (seen.has(identity)) fail('duplicate_sum_contribution');
                seen.add(identity);
              }
              values[m.name] = formatCents(
                members.reduce((sum, r) => sum + decimal(r.values[m.column!]!), 0n)
              );
            } else values[m.name] = String(members.length);
            origins[m.name] = contributors;
          }
          return { values, origins };
        })
      };
    } else {
      const input = get(step.input);
      inputRows = input.rows.length;
      for (const c of step.columns) column(input, c);
      if (step.orderBy) column(input, step.orderBy);
      const rows = [...input.rows];
      if (step.orderBy) {
        const key = step.orderBy;
        const numeric = rows.every((r) => /^-?\d+(?:\.\d{1,2})?$/.test(r.values[key]!.trim()));
        rows.sort((a, b) => {
          const x = a.values[key]!,
            y = b.values[key]!;
          const comparison = numeric
            ? decimal(x) < decimal(y)
              ? -1
              : decimal(x) > decimal(y)
                ? 1
                : 0
            : x.localeCompare(y);
          return step.descending ? -comparison : comparison;
        });
      }
      result = {
        columns: step.columns,
        rows: rows.slice(0, step.limit).map((row) => ({
          values: Object.fromEntries(step.columns.map((c) => [c, row.values[c]!])),
          origins: Object.fromEntries(step.columns.map((c) => [c, row.origins[c]!]))
        }))
      };
    }
    if (result.rows.length > 20000) fail('query_row_limit');
    tables.set(step.id, result);
    counts.push({
      id: step.id,
      operation: step.operation,
      inputRows,
      outputRows: result.rows.length
    });
  }
  return { outputs: plan.outputs.map((id) => ({ id, table: get(id) })), used, counts };
}

function documentWindow(text: string, question: string) {
  const size = 24000;
  if (text.length <= size) return { text, complete: true };
  const terms = [
    ...new Set(question.toLowerCase().match(/[a-z0-9]{3,}|[\p{Script=Han}]{2,}/gu) ?? [])
  ];
  const chunks = Array.from({ length: Math.ceil(text.length / 3000) }, (_, i) => ({
    offset: i * 3000,
    text: text.slice(i * 3000, i * 3000 + 3500)
  }));
  const score = (s: string) =>
    terms.reduce((sum, t) => sum + (s.toLowerCase().includes(t) ? 1 : 0), 0);
  const selected = chunks
    .sort((a, b) => score(b.text) - score(a.text) || a.offset - b.offset)
    .slice(0, 6)
    .sort((a, b) => a.offset - b.offset);
  return {
    text: selected.map((c) => `[text offset ${c.offset}]\n${c.text}`).join('\n\n'),
    complete: false
  };
}

/** Only whitespace may differ. Returned quotes/offsets always reference the unchanged source. */
export function locateQuote(text: string, quote: string) {
  if (!quote.trim()) return null;
  const exact = text.indexOf(quote);
  if (exact >= 0) return { offset: exact, quote: text.slice(exact, exact + quote.length) };
  const wanted = quote.replace(/\s+/gu, ' ').trim();
  let normalized = '';
  const starts: number[] = [],
    ends: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const whitespace = /\s/u.test(text[i]!);
    if (whitespace && normalized.endsWith(' ')) {
      ends[ends.length - 1] = i + 1;
      continue;
    }
    normalized += whitespace ? ' ' : text[i]!;
    starts.push(i);
    ends.push(i + 1);
  }
  const index = normalized.indexOf(wanted);
  if (index < 0) return null;
  const offset = starts[index]!;
  return { offset, quote: text.slice(offset, ends[index + wanted.length - 1]!) };
}

/** Natural query path used by chat. Every field reference and quote is checked before publication. */
export async function analyzeData(
  store: Pick<UnifiedDataStore, 'list' | 'resources' | 'authority' | 'models'>,
  inv: DataInvocation,
  raw: unknown
) {
  const { question } = queryInputSchema.parse(raw);
  const sources = new Map<string, Representation>();
  const evidence: Evidence[] = [];
  const coverage: { source: string; name: string; complete: boolean }[] = [];
  const issues: string[] = [];
  const empty = (reason: string) => ({
    status: 'insufficient',
    findings: [],
    outputs: [],
    sources: [],
    coverage,
    issues: [...issues, reason]
  });
  const catalog: unknown[] = [];
  const readCatalog = async () => {
    let remaining = 90000;
    for (const r of await store.list(inv)) {
      inv.signal.throwIfAborted();
      const text = await store.resources.read(inv, r.source);
      if (textDigest(text) !== sourceTextDigest(r.source)) return false;
      const id = `s${sources.size + 1}`;
      const window = documentWindow(text, question);
      const item = {
        id,
        name: r.name ?? r.source.resource,
        kind: r.kind,
        ...(r.kind === 'document'
          ? { text: window.text, complete: window.complete }
          : {
              columns: r.columns,
              rowCount: r.rows.length,
              preview: r.rows.slice(0, 12),
              ...(r.table
                ? {
                    rowCitations: r.rows.slice(0, 12).map((row, recordIndex) => ({
                      recordIndex,
                      quote: JSON.stringify(row),
                      locator: r.table!.rowLocators[recordIndex]
                    }))
                  }
                : {}),
              citationText: r.table ? undefined : r.text.slice(0, 12000),
              citationTextComplete: r.text.length <= 12000
            })
      };
      const size = JSON.stringify(item).length;
      if (size > remaining) {
        coverage.push({ source: r.id, name: r.name ?? r.id, complete: false });
        issues.push(`catalog_limit: ${r.name ?? r.id} was not read by the planner`);
        continue;
      }
      remaining -= size;
      sources.set(id, r);
      catalog.push(item);
      coverage.push({
        source: id,
        name: r.name ?? id,
        complete: r.kind === 'document' ? window.complete : !r.graphTruncated
      });
    }
    return true;
  };
  const loaded = store.authority.withRead
    ? await store.authority.withRead(inv, readCatalog)
    : await readCatalog();
  if (!loaded) return empty('source_changed');
  if (!sources.size) return empty('no_sources: upload files and ingest them first');
  if (!store.models.analyze || !store.models.verify)
    throw new Error('data_analysis_model_unavailable');
  let repair: { issue: string; previousPlan: unknown } | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    evidence.length = 0;
    let previousPlan: unknown = null;
    try {
      previousPlan = await store.models.analyze(inv, {
        question,
        catalog,
        ...(repair ? { repair } : {})
      });
      const planned = analysisPlanSchema.safeParse(previousPlan);
      if (!planned.success)
        throw new QueryIssue(
          'invalid_plan: ' +
            planned.error.issues
              .slice(0, 5)
              .map((i) => `${i.path.join('.')}: ${i.message}`)
              .join('; ')
        );
      const plan = planned.data;
      const used = new Set<string>();
      const addEvidence = (source: string, quote: string, locator: string) => {
        const r = sources.get(source);
        if (!r) return fail('unknown_citation_source');
        used.add(source);
        const existing = evidence.find(
          (e) =>
            isDeepStrictEqual(e.version, r.source) && e.locator === locator && e.quote === quote
        );
        if (existing) return existing.id;
        const id = `E${evidence.length + 1}`;
        evidence.push({ id, name: r.name ?? source, version: r.source, locator, quote });
        return id;
      };
      const cite = (c: { source: string; quote: string; recordIndex?: number | undefined }) => {
        const r = sources.get(c.source);
        if (!r) return fail('unknown_citation_source');
        if (c.recordIndex !== undefined) {
          const row = r.rows[c.recordIndex];
          if (r.kind === 'document' || !row || c.quote !== JSON.stringify(row))
            return fail(
              `unverified_row_quote:${c.source}:recordIndex=${c.recordIndex}; recordIndex 从 0 开始，必须指向存在的表/图行。若提供该行的 rowCitations 引文请原样复制，否则请对目录预览行做 JSON 序列化，不得改变键、顺序或值。不要用 CSV 文本作为 JSON 行引文。输出行已自带来源证据，可省略不必要的行发现。`
            );
          if (r.graphEvidence) return fail('derived_graph_requires_original_quote');
          return addEvidence(
            c.source,
            c.quote,
            r.table?.rowLocators[c.recordIndex] ?? `csv:record:${c.recordIndex + 2}`
          );
        }
        const match = locateQuote(r.text, c.quote);
        if (!match)
          return fail(
            `unverified_quote:${c.source}:${JSON.stringify(c.quote.slice(0, 180))}; 请复制更短的连续原文引文，不要改写`
          );
        return addEvidence(c.source, match.quote, `text:${match.offset}`);
      };
      const findings = plan.findings.map((f) => ({
        statement: f.statement,
        evidence: f.citations.map(cite)
      }));
      const rules = plan.ruleCitations.map(cite);
      const executed = executeAnalysisPlan(plan, sources);
      for (const id of executed.used) used.add(id);
      let evidenceTruncated = false;
      const outputs = executed.outputs.map(({ id, table }) => ({
        id,
        columns: table.columns,
        totalRows: table.rows.length,
        truncated: table.rows.length > 100,
        rows: table.rows.slice(0, 100).map((row) => ({
          values: row.values,
          evidence: [
            ...new Set(
              Object.values(row.origins)
                .flat()
                .map((o) => {
                  const r = sources.get(o.source)!;
                  if (evidence.length >= 500) {
                    evidenceTruncated = true;
                    return null;
                  }
                  const assertion = r.graphEvidence?.[o.row];
                  return addEvidence(
                    o.source,
                    assertion?.quote ?? JSON.stringify(r.rows[o.row]),
                    assertion
                      ? `text:${assertion.offset}`
                      : (r.table?.rowLocators[o.row] ?? `csv:record:${o.row + 2}`)
                  );
                })
                .filter((v): v is string => v !== null)
            )
          ]
        }))
      }));
      if (!findings.length && !outputs.length) return empty('no_supported_answer');
      // Independent semantic check: exact quote presence alone does not establish entailment.
      const review = analysisReviewSchema.safeParse(
        await store.models.verify(inv, {
          question,
          catalog,
          plan,
          outputs,
          findings,
          sources: evidence
        })
      );
      if (!review.success) return empty('invalid_semantic_review');
      if (!review.data.supported)
        return empty(`semantic_review_failed: ${review.data.issues.join('; ')}`);
      const revalidateSources = async () => {
        for (const id of used) {
          const r = sources.get(id)!;
          if (textDigest(await store.resources.read(inv, r.source)) !== sourceTextDigest(r.source))
            return false;
        }
        await store.authority.authorize(inv, 'query');
        inv.signal.throwIfAborted();
        return true;
      };
      const sourcesCurrent = store.authority.withRead
        ? await store.authority.withRead(inv, revalidateSources)
        : await revalidateSources();
      if (!sourcesCurrent) return empty('source_changed');
      issues.push(...plan.limitations, ...review.data.issues);
      if (evidenceTruncated) issues.push('evidence_display_limit');
      const partial =
        issues.length > 0 ||
        coverage.some((c) => used.has(c.source) && !c.complete) ||
        outputs.some((o) => o.truncated);
      return {
        status: partial ? 'partial' : 'supported',
        findings,
        outputs,
        sources: evidence.map((entry) => ({
          ...entry,
          reference: `${entry.name} [${entry.locator}]`
        })),
        ruleEvidence: rules,
        coverage,
        issues,
        calculation: executed.counts,
        answerPolicy: {
          delivery:
            'Reply directly with a self-contained final answer including requested details, totals and source evidence. If finalizing with agent.finish, summary must contain the complete answer and exact source reference strings; never replace the answer with a completion claim or reference to earlier progress messages.',
          units:
            'Only use units explicitly supported by the returned source evidence. If missing, label values as 原表数值，单位未注明. Never infer currency or scale from conventions or magnitude, even with a disclaimer.',
          locations:
            'Copy source reference strings verbatim when citing locations. text locators are character offsets, not pages. csv:record:N counts logical records including the header. Never derive locations from Rank, row data, or preview positions. A quote must stay attached to its own source reference; use separate citations for separate excerpts, not one locator for a combined quotation.',
          scope:
            'Preserve every limitation and partial status; do not add unsupported facts or claim model-reviewed semantics are a deterministic proof.'
        },
        verification: {
          quotes: 'exact',
          arithmetic: 'deterministic-decimal',
          semantics: 'model-reviewed',
          originals: 'rechecked'
        }
      };
    } catch (error) {
      if (error instanceof QueryIssue || error instanceof DataModelResponseError) {
        if (attempt === 0) {
          repair = { issue: error.message, previousPlan };
          continue;
        }
        return empty(error.message);
      }
      throw error;
    }
  }
  return empty('analysis_attempts_exhausted');
}
