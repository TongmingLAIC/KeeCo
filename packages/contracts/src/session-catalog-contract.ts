import type { CatalogCapabilityContract } from './session-catalog.js';
import {
  actions,
  terms,
  exceedsLimit,
  changes,
  formats,
  families,
  normalize,
  readOnly,
  offline,
  online,
  cloud,
  local,
  overlap,
  intent
} from './session-catalog-intent.js';

export function hasCatalogContractIntent(query: string) {
  return intent(query).explicit;
}

export const isCatalogFormat = (value: string) => formats.names.has(value.toLowerCase());
const empty: readonly string[] = [];

function analyze(label: string) {
  const text = normalize(label);
  const list = new Set<string>();
  terms(text, (t) => list.add(t));
  return { text, words: list.size ? [...list] : empty };
}
type Field = ReturnType<typeof analyze> & {
  actions?: readonly string[];
  formats?: readonly string[];
};
const blank: Field = { text: '', words: empty, actions: empty, formats: empty };

// A batch may declare the same interface repeatedly. Intern only within one
// evaluation so a change of scope or grants cannot reuse a private field.
function compiler() {
  const fields = new Map<string, Field>();
  const field = (raw: string | undefined): Field => {
    if (!raw) return blank;
    const known = fields.get(raw);
    if (known) return known;
    const value: Field = analyze(raw);
    if (fields.size < 256) fields.set(raw, value);
    return value;
  };
  const labels = (list: readonly string[] | undefined) =>
    field(list?.length === 1 ? list[0] : list?.join(' '));
  const media = (f: Field) => (f.formats ??= [...formats(f.text)]);
  return (c: CatalogCapabilityContract) => {
    const operation = field(c.operation),
      rules = labels(c.constraints),
      input = labels(c.inputs),
      output = labels(c.outputs);
    const op = (operation.actions ??= [...actions(operation.text)]);
    return {
      op,
      mutable: op.some((word) => changes.has(word)),
      readOnly: readOnly.test(rules.text) ? true : c.readOnly,
      predicate: operation.words,
      objects: labels(c.objects).words,
      input: input.words,
      output: output.words,
      parameters: labels(c.parameters).words,
      source: media(input),
      target: media(output),
      rules: rules.text,
      restrictions: rules.words
    };
  };
}
function compileCatalogContracts(
  contracts: readonly CatalogCapabilityContract[],
  compileContract: ReturnType<typeof compiler>
) {
  const items = contracts.map(compileContract);
  let bytes = 80;
  for (const f of items) {
    bytes += 216 + f.rules.length * 2;
    for (const field of [
      f.op,
      f.predicate,
      f.objects,
      f.input,
      f.output,
      f.parameters,
      f.source,
      f.target,
      f.restrictions
    ]) {
      if (field === empty) continue;
      bytes += 56;
      for (const word of field) bytes += 32 + word.length * 2;
    }
  }
  return { items, bytes };
}
function formatScore(wanted: Set<string>, offered: readonly string[]) {
  if (!wanted.size || !offered.length) return 0;
  let exact = true;
  for (const word of wanted) {
    if (offered.includes(word)) continue;
    if (families[word] && offered.includes(families[word]!)) exact = false;
    else if (!offered.some((item) => families[item] === word)) return -1;
  }
  return Number(exact);
}
function policy(limits: ReturnType<typeof intent>['limits'], rules: string) {
  if (!rules) return 0;
  if (exceedsLimit(limits.amounts, rules)) return -1;
  if (
    (limits.offline && online.test(rules)) ||
    ((limits.online || limits.web) &&
      /offline only|network denied|network disabled|仅限?离线|禁止联网/u.test(rules)) ||
    (limits.cloud && /local only|仅限?本地/u.test(rules)) ||
    (limits.local && cloud.test(rules)) ||
    (limits.web && /no web search|web search disabled|禁止联网搜索/u.test(rules)) ||
    (limits.noApproval &&
      /\brequires? (?!no )(?:\w+ ){0,3}(?:approval|confirmation)\b|(?<!no )(?:approval|confirmation) required|(?<!无|不)(?:需|须|等待).{0,12}(?:审核|审批|批准|确认)/u.test(
        rules
      )) ||
    (limits.guest &&
      /(?<!no )(?:login|sign in|authentication) required|requires? (?:login|authentication)|authenticated (?:\w+ )?only|signed in|must log in|(?<!无|不)需.{0,6}登录/u.test(
        rules
      ))
  )
    return -1;
  const context = limits.context && /context\s*length\s*[:=]\s*(\d+)/u.exec(rules);
  const output = limits.output && /max\s*output\s*tokens\s*[:=]\s*(\d+)/u.exec(rules);
  if (
    (context && Number(context[1]) < limits.context) ||
    (output && Number(output[1]) < limits.output)
  )
    return -1;
  if (context || output) return 2;
  return Number(
    !!(
      (limits.web && rules.includes('web search')) ||
      (limits.offline && offline.test(rules)) ||
      (limits.local && local.test(rules))
    )
  );
}

const actionRole = 1,
  objectRole = 2,
  inputRole = 4,
  outputRole = 8,
  attributeRole = 16,
  focusedRole = 32;

export type CompiledContracts = ReturnType<typeof compileCatalogContracts>;

/** Each operation has to account for the requested facets itself. Unknown
 * fields are neutral, never permission or evidence of support. */
export function catalogContractEvaluator(query: string) {
  const q = intent(query);
  const mutable = overlap(q.requested, changes);
  const directional =
    q.requested.has('export') ||
    q.requested.has('download') ||
    q.requested.has('translate') ||
    q.requested.has('generate') ||
    q.requested.has('compose');

  const compile = compiler();
  const evaluate = (
    contracts: readonly CatalogCapabilityContract[],
    compiled?: CompiledContracts
  ) => {
    if (!contracts.length) return 0;
    let best = -1,
      required = 0;
    for (let i = 0; i < contracts.length; i++) {
      const c = compiled?.items[i] ?? compile(contracts[i]!);
      const { op, rules } = c;
      const action = op.some((verb) => q.requested.has(verb));
      const object = q.evidence(c.objects);
      const input = formatScore(q.inputs, c.source),
        output = formatScore(q.outputs, c.target);
      const given = q.evidence(c.input);
      const result = q.evidence(c.output);
      const named = q.evidence(c.predicate);
      // An answer must cover all explicitly identified roles on one operation.
      // A field name can refine a generic verb, but a provider prefix cannot bind a role.
      const source = given > 0 && q.given(c.input) === c.input.length;
      const target = result > 0 && q.result(c.output) === c.output.length;
      const fullResult = result >= 2 && result === c.output.length;
      const attribute =
        c.objects.length > 0 &&
        named > 0 &&
        (q.evidence(c.predicate, true) > 0 ||
          (op.includes('read') && c.predicate.some((word) => /\p{Script=Han}/u.test(word))));
      const specific = action && !q.requested.has('read');
      // A sibling that shares only one generic object term cannot replace
      // the named operation or a more specific object after a policy veto.
      const anchors =
        (specific ? actionRole : 0) |
        (attribute ? attributeRole : 0) |
        (object ? objectRole : 0) |
        (object >= 2 || attribute || specific ? focusedRole : 0) |
        (source || input > 0 ? inputRole : 0) |
        (target || output > 0 || fullResult ? outputRole : 0);
      if ((required | anchors) !== required) {
        required |= anchors;
        best = -1;
      }
      if (anchors !== required) continue;
      if (
        q.target &&
        action &&
        !object &&
        !given &&
        !result &&
        c.objects.some((word) => /^[a-z]+$/u.test(word))
      )
        continue;
      if (input < 0 || output < 0 || op.some((verb) => q.forbidden.has(verb))) continue;
      if (
        (mutable && c.readOnly) ||
        (q.limits.readOnly && (c.readOnly === false || (c.readOnly === undefined && c.mutable)))
      )
        continue;
      if (
        !action &&
        op.length &&
        q.requested.size &&
        (directional ||
          (op.includes('read') && !q.requested.has('check')) ||
          mutable !== c.mutable ||
          q.requested.has('delete') ||
          op.includes('delete'))
      )
        continue;
      const limit = policy(q.limits, rules);
      if (limit < 0) continue;
      const parameter = q.evidence(c.parameters);
      const subject = object || given || result || named || parameter;
      const restriction =
        limit || Number((q.limits.readOnly && c.readOnly) || !!q.evidence(c.restrictions));
      const strength =
        Math.min(2, object) +
        Math.min(2, input || given) +
        Math.min(2, output || result) +
        Number(action || !!named) +
        restriction +
        Number(!object && !!parameter);
      const grounded = subject || input || output || q.limits.context || q.limits.output;
      best = Math.max(best, grounded ? strength : Math.min(1, strength));
    }
    return best;
  };
  return Object.assign(evaluate, {
    compile: (contracts: readonly CatalogCapabilityContract[]) =>
      compileCatalogContracts(contracts, compile)
  });
}

export function catalogContractMatch(
  query: string,
  contracts: readonly CatalogCapabilityContract[]
) {
  const fit = catalogContractEvaluator(query)(contracts);
  return fit < 0 ? 'conflict' : fit > 0 ? 'compatible' : 'unknown';
}
