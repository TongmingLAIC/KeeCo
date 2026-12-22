import { z } from 'zod';
import translations from './labels.json' with { type: 'json' };
import type { CatalogOperation } from './operations.generated.js';

type Schema = Record<string, unknown>;
const labels: Record<string, Record<string, string>> = translations;
const invalid = (): never => {
  throw new Error('Invalid Feishu API catalog');
};

// Bound work before parsing recursive field definitions or building the sibling-route index.
function checkSize(input: unknown[]) {
  if (!Array.isArray(input) || !input.length || input.length > 128) invalid();
  let nodes = 120_000,
    chars = 2_500_000;
  function visit(value: unknown, depth: number) {
    if (--nodes < 0 || depth > 24) invalid();
    if (typeof value === 'string') {
      chars -= value.length;
      if (chars < 0 || value.length > 8192) invalid();
    } else if (value && typeof value === 'object') {
      if (Array.isArray(value)) {
        if (value.length > 256) invalid();
      } else if (
        Object.getPrototypeOf(value) !== Object.prototype &&
        Object.getPrototypeOf(value) !== null
      )
        invalid();
      const keys = Object.keys(value);
      if (keys.length > 256) invalid();
      for (const key of keys) {
        if (key.length > 96 || key === 'prototype' || Object.hasOwn(Object.prototype, key))
          invalid();
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !('value' in descriptor)) return invalid();
        visit(descriptor.value, depth + 1);
      }
    } else if (value !== null && typeof value !== 'boolean' && !Number.isFinite(value)) invalid();
  }
  visit(input, 0);
}

const id = z
  .string()
  .max(96)
  .regex(/^[a-zA-Z][a-zA-Z0-9_-]*(?:\.[a-zA-Z0-9_-]+)*$/);
const fieldName = z
  .string()
  .max(64)
  .regex(/^[a-zA-Z][a-zA-Z0-9_]*$/);
const primitive = z.union([
  z
    .string()
    .max(128)
    .regex(/^[\p{L}\p{N}_+ .-]*$/u),
  z.number(),
  z.boolean()
]);
const bound = z.union([
  z
    .string()
    .max(24)
    .regex(/^-?\d+(?:\.\d+)?$/),
  z.number()
]);
const field = z.strictObject({
  type: z.enum(['string', 'integer', 'number', 'boolean', 'object', 'array', 'file', 'list']),
  required: z.boolean().optional(),
  location: z.enum(['path', 'query']).optional(),
  description: z.string().max(4096).optional(),
  enum: z.array(primitive).max(64).optional(),
  min: bound.optional(),
  max: bound.optional(),
  get properties(): z.ZodOptional<z.ZodRecord<typeof fieldName, typeof field>> {
    return z.record(fieldName, field).optional();
  },
  example: z.unknown().optional(),
  default: z.unknown().optional(),
  enumName: z.string().optional(),
  options: z.unknown().optional(),
  annotations: z.unknown().optional(),
  ref: z.string().max(128).optional()
});
type Field = z.output<typeof field>;
const fields = z.record(fieldName, field);
const grants = z
  .array(
    z
      .string()
      .max(128)
      .regex(/^[a-z][\w.-]*(?::[\w.-]+)+$/)
  )
  .max(32);
const definition = z.strictObject({
  id,
  path: z.string().min(1).max(500),
  httpMethod: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
  description: z.string().max(4096).optional(),
  risk: z.enum(['read', 'write', 'high-risk-write']),
  danger: z.boolean().optional(),
  scopes: grants.optional(),
  requiredScopes: grants.optional(),
  accessTokens: z.array(z.enum(['user', 'tenant', 'agent'])).max(3),
  parameters: fields.optional(),
  requestBody: fields.optional(),
  docUrl: z.string().optional(),
  parameterOrder: z.unknown().optional(),
  responseBody: z.unknown().optional()
});
type Method = z.output<typeof definition>;
const serviceSchema = z.strictObject({
  name: z
    .string()
    .max(40)
    .regex(/^[a-z][a-z0-9_-]*$/),
  title: z.string().max(80).optional(),
  version: z
    .string()
    .regex(/^v[1-9]\d?$/)
    .optional(),
  description: z.string().optional(),
  servicePath: z.string().max(96),
  resources: z.record(id, z.strictObject({ methods: z.record(id, definition) }))
});
type Service = z.output<typeof serviceSchema>;
const serviceAliases: Record<string, string> = {
  contact: 'profile',
  mindnotes: 'mindnote',
  slides: 'slides_ai'
};
const additionalGrants: Record<string, string[]> = {
  drive: ['base', 'bitable', 'contact', 'docs', 'docx', 'sheets', 'space', 'wiki'],
  sheets: ['drive']
};
const privileged =
  /(?:^|[_-])(?:auth(?:en|entication|orization|z)?|oauth\d*|(?:access|refresh)?tokens?|login|passport|credentials?|secrets?|sessions?|application|admin|identity|security|tenant|kms|sso|proxy|redirect|webhooks?|callback|gateway)(?:[_-]|$)/i;
const mutating =
  /^(?:batch_)?(?:send|forward|delete|create|patch|update|remove|approve|recall|transfer|reject|trash|revoke|write|grant)$/i;
const safeRoute = /^(?:[a-zA-Z0-9_-]{1,64}|\{[a-zA-Z][a-zA-Z0-9_]{0,63}\})$/;
const queryPost = new Set([
  'batch_query',
  'batch_get',
  'query',
  'search',
  'search_event',
  'list',
  'find',
  'read_status'
]);
const specialReads = new Map([
  ['/open-apis/calendar/v4/calendars/primary', 'primary'],
  ['/open-apis/calendar/v4/calendars/{calendar_id}/events/{event_id}/share_info', 'share_info'],
  ['/open-apis/slides_ai/v1/xml_presentations/{xml_presentation_id}/slide_images', 'list']
]);
function validateRoute(service: Service, key: string, m: Method) {
  const domain = serviceAliases[service.name] ?? service.name;
  const [, , prefix, version] = service.servicePath.split('/');
  if (
    privileged.test(service.name) ||
    /^(?:apps?|applications|bots?|accounts?)$/.test(service.name) ||
    !/^\/open-apis\/[a-z0-9_-]+(?:\/v[1-9]\d?)?$/.test(service.servicePath) ||
    prefix !== domain ||
    (version && service.version && version !== service.version)
  )
    invalid();
  const segments = m.path.split('/');
  const path = service.servicePath + '/' + m.path;
  if (
    segments.length > 16 ||
    !segments.every((p) => safeRoute.test(p)) ||
    !segments[version ? 0 : 1] ||
    segments[version ? 0 : 1]?.startsWith('{') ||
    (!version && !/^v[1-9]\d?$/.test(segments[0]!)) ||
    m.id.split('.').at(-1) !== key
  )
    invalid();
  for (const segment of segments) {
    if (segment.startsWith('{')) continue;
    if (
      privileged.test(segment) &&
      !(path === '/open-apis/drive/v1/permissions/{token}/members/auth' && m.httpMethod === 'GET')
    )
      invalid();
  }
  const grants = [...(m.scopes ?? []), ...(m.requiredScopes ?? [])];
  if (
    grants.some(
      (g) =>
        ![domain, service.name, ...(additionalGrants[service.name] ?? [])].includes(
          g.split(':')[0]!
        ) ||
        /[.:](?:app_secret|client_secret|(?:app_|tenant_|user_)?access_token|refresh_token)(?:[.:]|$)/i.test(
          g
        )
    )
  )
    invalid();
  const params = m.parameters ?? {};
  const paths = Object.keys(params).filter((p) => params[p]?.location === 'path');
  const variables = segments.filter((p) => p.startsWith('{')).map((p) => p.slice(1, -1));
  if (
    variables.length !== paths.length ||
    !paths.every((p) => variables.includes(p)) ||
    Object.values(params).some((p) => !p.location || (p.location === 'path' && p.type !== 'string'))
  )
    invalid();
  const tail = segments.at(-1);
  // A misleading lookup name must not turn an arbitrary POST path into a read.
  if (
    m.httpMethod === 'POST' &&
    ['query', 'search', 'batch_get'].includes(key) &&
    tail !== key &&
    path !== '/open-apis/approval/v4/approvals/search_launchable'
  )
    invalid();
  if (
    m.risk !== 'high-risk-write' &&
    segments.some((part) => mutating.test(part) && part !== key) &&
    !(
      path === '/open-apis/mail/v1/user_mailboxes/{user_mailbox_id}/messages/{message_id}/recall' &&
      m.httpMethod === 'GET' &&
      key === 'get_recall_detail'
    )
  )
    invalid();
  if (m.risk === 'read') {
    if (m.httpMethod === 'POST') {
      if ((key !== tail || !queryPost.has(key)) && specialReads.get(path) !== key) invalid();
    } else if (m.httpMethod !== 'GET' || mutating.test(key)) invalid();
  }
  return path;
}

type Reserved = Map<string, Set<string>>;
function clean(value: string, limit: number) {
  return value
    .replace(/(?:(?:[a-z][\w.+-]*:)?\/\/|javascript:|data:|mailto:|www\.)\S*/gi, '')
    .replace(/[\p{C}<>]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);
}
function title(service: string, resource: string, key: string, description: string) {
  const noun = labels[service]?.[resource];
  const verb = labels.actions?.[key];
  const specific = labels[service]?.[resource + '.' + key];
  const name =
    specific ||
    (verb && noun ? verb.replace('$', noun) : clean(description, 64).split(/[.。；\n]/)[0]);
  return name || resource + '.' + key;
}
const denied = new Set([
  'constructor',
  'prototype',
  'access_token',
  'app_access_token',
  'user_access_token',
  'tenant_access_token',
  'refresh_token',
  'app_secret',
  'authorization',
  'client_secret',
  'headers',
  'uuid',
  'client_token',
  'idempotency_key',
  'raw'
]);

// Sibling literal routes (including several absent from the shards) can override a resource ID.
function reservedNames(routes: string[][]): Reserved {
  const reserved = new Map<string, Set<string>>([
    ['chat_id', new Set(['search'])],
    ['message_id', new Set(['get_by_card'])],
    ['meeting_id', new Set(['list_by_no'])]
  ]);

  const siblings = new Map<string, Set<string>>();
  const dynamic: [string, string][] = [];
  for (const route of routes) {
    for (const [i, part] of route.entries()) {
      const signature = route.with(i, '*').join('/');
      if (part.startsWith('{')) dynamic.push([part.slice(1, -1), signature]);
      else {
        const literals = siblings.get(signature) ?? new Set();
        literals.add(part);
        siblings.set(signature, literals);
      }
    }
  }
  for (const [key, signature] of dynamic) {
    const group = reserved.get(key) ?? new Set();
    for (const value of siblings.get(signature) ?? []) group.add(value);
    if (group.size > 64) invalid();
    reserved.set(key, group);
  }
  return reserved;
}

function segmentPattern(name: string, reserved: Reserved) {
  const excluded = ['\\.{1,2}', ...(reserved.get(name) ?? [])];
  return '^(?!(?:' + excluded.join('|') + ')$)[a-zA-Z0-9_@.+=-]+$';
}
function object(properties: Record<string, Schema>, required: string[]) {
  return {
    type: 'object',
    properties,
    ...(required.length ? { required } : {}),
    additionalProperties: false
  };
}

function fieldsSchema(
  fields: Record<string, Field>,
  location: Field['location'],
  reserved: Reserved
): ReturnType<typeof object> | null {
  const properties: Record<string, Schema> = {};
  const required: string[] = [];
  for (const [name, field] of Object.entries(fields)) {
    if (field.location !== location) {
      if (!location || !field.location) invalid();
      continue;
    }
    if (
      /(?:(?:access|auth|refresh|session|api|bearer)Token|authorization|bearer|headers?|appSecret|clientSecret|apiKey|cookies?|credentials?)$/i.test(
        name.replaceAll('_', '')
      )
    )
      invalid();
    if (
      /(?:url|uri|href|password|secret|redirect|endpoint|callback|webhook|host|proxy)$/i.test(
        name
      ) &&
      field.type !== 'boolean'
    ) {
      if (field.required || location === 'path') return null;
      continue;
    }
    const schema = denied.has(name) ? null : fieldSchema(name, field, reserved);
    // Some shards contain truncated nested refs. Never widen them to arbitrary objects.
    if (!schema) {
      if (field.required || location === 'path') return null;
      continue;
    }
    properties[name] = schema;
    if (field.required || location === 'path') required.push(name);
  }
  return object(properties, required);
}

function fieldSchema(name: string, field: Field, reserved: Reserved): Schema | null {
  const { type, location, properties } = field;
  if (location && !['string', 'integer', 'boolean', 'number'].includes(type)) return null;
  let schema: Schema = { type };
  if (type === 'object' || type === 'array') {
    let node: Schema;
    if (properties) {
      const nested = fieldsSchema(properties, undefined, reserved);
      if (!nested || !Object.keys(nested.properties).length) return null;
      node = nested;
      // A discriminator without any of its payload variants cannot describe a valid element.
      const keys = Object.keys(nested.properties);
      if (keys.length === 1 && /(^|_)type$/.test(keys[0]!) && Object.keys(properties).length > 1)
        return null;
    } else if (type === 'array') {
      if (name === 'slide_numbers') node = { type: 'integer', minimum: 1 };
      else if (
        /(_ids|_list|_hosts)$/.test(name) ||
        [
          'value',
          'labels',
          'from',
          'to',
          'cc',
          'bcc',
          'folder',
          'label',
          'expected',
          'multi_select_value',
          'update_fields'
        ].includes(name)
      )
        node = { type: 'string', minLength: 1 };
      else return null;
    } else return null;
    schema = type === 'array' ? { type, items: node } : node;
  } else if (type === 'integer' || type === 'number') {
    for (const [key, target] of [
      ['min', 'minimum'],
      ['max', 'maximum']
    ] as const) {
      if (field[key] != null && field[key] !== '' && Number.isFinite(Number(field[key])))
        schema[target] = Number(field[key]);
    }
  } else if (type === 'string') {
    if (location === 'path')
      Object.assign(schema, {
        pattern: segmentPattern(name, reserved),
        minLength: 1,
        maxLength: 1024
      });
    else {
      if (field.required) schema.minLength = 1;
      if (Number.isSafeInteger(Number(field.max)) && Number(field.max) > 0)
        schema.maxLength = Number(field.max);
    }
  } else if (type !== 'boolean') return null;
  if (field.enum?.length) {
    const options = field.enum.map((o) => (type === 'integer' ? Number(o) : o));
    if (options.some((o) => (type === 'integer' ? !Number.isSafeInteger(o) : typeof o !== type)))
      return null;
    schema.enum = [...new Set(options)];
  }
  if (name === 'user_mailbox_id' || name === 'user_id_type') {
    const value = name === 'user_mailbox_id' ? 'me' : 'open_id';
    if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return null;
    schema.const = value;
    schema.description =
      name === 'user_mailbox_id'
        ? '仅访问当前授权用户的邮箱，固定填 me。'
        : '用户 ID 类型固定为 open_id。';
  } else {
    const description = String(field.description || name)
      .replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/g, '$1')
      .replace(/https?:\/\/\S+/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .split(/;-/)[0]!;
    schema.description = clean(description, 140) || name;
  }
  return schema;
}

function compile(
  service: Service,
  resource: string,
  key: string,
  method: Method,
  path: string,
  reserved: Reserved
): CatalogOperation | undefined {
  const {
    id,
    httpMethod,
    risk,
    scopes,
    requiredScopes = [],
    parameters = {},
    requestBody = {}
  } = method;
  if (!method.accessTokens.includes('user') || !scopes?.length) return;
  const name = id.startsWith(service.name + '.') ? id : service.name + '.' + id;
  if (
    name.length > 120 ||
    /(?:^|\.)(?:upload|download)(?:_|$)/.test(id) ||
    Object.values(requestBody).some((f) => f.type === 'file')
  )
    return;
  const properties: Record<string, Schema> = {};
  const required: string[] = [];
  for (const [group, items, location] of [
    ['path', parameters, 'path'],
    ['params', parameters, 'query'],
    ['data', requestBody, undefined]
  ] as const) {
    const node = fieldsSchema(items, location, reserved);
    if (!node) return;
    if (!Object.keys(node.properties).length) continue;
    properties[group] = node;
    if (node.required) required.push(group);
  }
  if (Object.keys(requestBody).length && (!properties.data || httpMethod === 'GET')) return;
  return {
    name,
    service: service.name,
    title: title(service.name, resource, key, method.description ?? id),
    method: httpMethod,
    path,
    risk,
    scopes: scopes.map((s) => [...new Set([s, ...requiredScopes])]),
    inputSchema: object(properties, required)
  };
}

export function compileCatalog(input: unknown[]): {
  operations: CatalogOperation[];
  services: Record<string, string>;
} {
  checkSize(input);
  const names = new Set<string>();
  const entries: {
    service: Service;
    resource: string;
    key: string;
    method: Method;
    path: string;
  }[] = [];
  for (const row of input) {
    const result = serviceSchema.safeParse(row);
    if (!result.success) return invalid();
    const service = result.data;
    if (names.has(service.name) || !Object.keys(service.resources).length) invalid();
    names.add(service.name);
    for (const [resource, { methods }] of Object.entries(service.resources)) {
      if (!Object.keys(methods).length) invalid();
      for (const [key, method] of Object.entries(methods)) {
        if (entries.length >= 1200) invalid();
        const path = validateRoute(service, key, method);
        entries.push({ service, resource, key, method, path });
      }
    }
  }
  const reserved = reservedNames(entries.map((e) => e.path.split('/')));
  const services: Record<string, string> = {};
  const operations: CatalogOperation[] = [];
  for (const { service, resource, key, method, path } of entries) {
    const op = compile(service, resource, key, method, path, reserved);
    if (!op) continue;
    const label = (service.title ?? service.name).replace(/\s*API$/i, '').trim();
    if (!/^[\p{L}\p{N} _-]{1,40}$/u.test(label)) invalid();
    services[service.name] = label;
    operations.push(op);
  }
  if (!operations.length || new Set(operations.map((o) => o.name)).size !== operations.length)
    invalid();
  operations.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { operations, services };
}
