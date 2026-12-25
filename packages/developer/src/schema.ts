import { z } from 'zod';

export type JsonSchema = Record<string, unknown>;

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const types = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
const keywords = [
  '$ref',
  '$schema',
  'properties',
  'anyOf',
  'oneOf',
  'allOf',
  'enum',
  'const',
  'items'
];
const isSchema = (value: Record<string, unknown>) =>
  keywords.some((key) => Object.hasOwn(value, key)) ||
  (typeof value['type'] === 'string' ? types.has(value['type']) : Array.isArray(value['type']));

/** Project-supplied regular expressions must not run on the host event loop. */
export function validateSchema(schema: JsonSchema) {
  const visit = (node: unknown) => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!isObject(node)) return;
    if (typeof node['pattern'] === 'string' || isObject(node['patternProperties']))
      throw new Error('请将正则表达式校验放在隔离的操作实现中。');
    for (const child of Object.values(node)) visit(child);
  };
  visit(schema);
  z.fromJSONSchema(schema as never);
}

/**
 * The fields of a value as an author writes them: `city: string`, `days?: integer`,
 * `places: [{ name: string }]`. A standard JSON Schema is taken as it is.
 */
export function readSchema(value: unknown, at = ''): JsonSchema {
  if (typeof value === 'string') {
    if (!types.has(value)) throw new Error(`${at}：不认识的类型 ${value}`);
    return { type: value };
  }
  if (Array.isArray(value)) {
    if (value.length !== 1) throw new Error(`${at}：列表里只写一项，表示每个元素的类型`);
    return { type: 'array', items: readSchema(value[0], `${at}[]`) };
  }
  if (!isObject(value)) throw new Error(`${at}：需要写明类型`);
  if (isSchema(value)) return value;
  const required: string[] = [];
  const properties = Object.fromEntries(
    Object.entries(value).map(([key, field]) => {
      const name = key.replace(/\?$/, '');
      if (name === key) required.push(name);
      return [name, readSchema(field, at ? `${at}.${name}` : name)];
    })
  );
  return { type: 'object', properties, required, additionalProperties: false };
}
