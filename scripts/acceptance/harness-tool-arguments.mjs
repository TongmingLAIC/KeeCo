import { isDeepStrictEqual } from 'node:util';
import { Validator } from '@cfworker/json-schema';

export function validArguments(parameters, value) {
  try {
    if (
      typeof parameters !== 'boolean' &&
      (!parameters || typeof parameters !== 'object' || Array.isArray(parameters))
    )
      return false;
    if (!isDeepStrictEqual(value, JSON.parse(JSON.stringify(value)))) return false;
    const validator = new Validator(structuredClone(parameters), '2020-12', false);
    return validator.validate(value).valid;
  } catch {
    return false;
  }
}

function sampleString(schema, ordinal) {
  const length = Math.min(schema.maxLength ?? Infinity, Math.max(7, schema.minLength ?? 0));
  if (length > 4096) return undefined;
  const text = ('item' + ordinal).padEnd(length, 'x').slice(0, length);
  if (!schema.pattern && !schema.format) return text;
  return [
    text,
    '0192bb5c-947f-7000-8000-' + String(ordinal).padStart(12, '0'),
    '2026-01-01T00:00:00Z',
    '2026-01-01',
    'https://example.com/',
    'user@example.com',
    '1',
    ordinal.toString(16).padStart(64, 'a')
  ].find((candidate) => validArguments(schema, candidate));
}

function candidate(root, optional, variant) {
  let visited = 0;
  function sample(schema, depth) {
    if (depth > 12 || ++visited > 512 || schema === false) return undefined;
    const child = (part) => sample(part, depth + 1);
    if (schema.$ref?.startsWith('#/')) {
      const keys = schema.$ref.slice(2).split('/');
      const path = keys.map((key) => key.replaceAll('~1', '/').replaceAll('~0', '~'));
      const target = path.reduce((s, key) => s[key], root);
      return child(target);
    }
    if (Object.hasOwn(schema, 'const')) return schema.const;
    if (schema.enum?.length) return schema.enum[variant % schema.enum.length];
    if (!variant && Object.hasOwn(schema, 'default')) return schema.default;
    const choices = schema.oneOf ?? schema.anyOf;
    if (choices?.length) return child(choices[variant % choices.length]);
    const type = Array.isArray(schema.type)
      ? (schema.type.find((t) => t !== 'null') ?? 'null')
      : schema.type;
    if (type === 'object' || (!type && (schema.properties || !depth))) {
      const properties = schema.properties ?? {};
      const required = new Set(schema.required);
      const extra = Object.keys(properties).filter((key) => !required.has(key));
      const count = Math.max(optional, (schema.minProperties ?? 0) - required.size);
      const entries = [];
      for (const key of [...required, ...extra.slice(0, count)]) {
        const part = Object.hasOwn(properties, key) ? properties[key] : schema.additionalProperties;
        const value = child(part ?? true);
        if (value !== undefined) entries.push([key, value]);
      }
      return Object.fromEntries(entries);
    }
    if (type === 'array') {
      const length = Math.max(schema.minItems ?? 0, schema.maxItems === 0 ? 0 : 1);
      if (length > 16) return undefined;
      return Array.from({ length }, (_, i) =>
        child(schema.prefixItems?.[i] ?? schema.items ?? true)
      );
    }
    if (type === 'number' || type === 'integer') {
      const lower = schema.minimum ?? (schema.exclusiveMinimum ?? 0) + 1;
      const upper = schema.maximum ?? (schema.exclusiveMaximum ?? Infinity) - 1;
      const base = variant ? lower : lower + visited;
      if (type === 'integer') return Math.min(Math.floor(upper), Math.ceil(base));
      return Math.min(base, upper);
    }
    if (type === 'null') return null;
    if (type === 'boolean') return false;
    // Repeated example values would conceal arguments swapped between fields.
    return sampleString(schema, visited);
  }
  return sample(root, 0);
}

export function exampleArguments(parameters) {
  for (const variant of [0, 1, 2]) {
    for (const optional of [2, 1, 0]) {
      try {
        const value = candidate(parameters, optional, variant);
        if (validArguments(parameters, value)) return structuredClone(value);
      } catch {
        // An unsupported optional branch may be absent in the next candidate.
      }
    }
  }
  return undefined;
}
