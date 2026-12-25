import { z } from 'zod';
import { pluginCapabilityRequirementsSchema } from './plugin-requirements.js';
import type { LocaleTagLists } from './asset-localization.js';
import { sha256Hex } from './sha256.js';
import { dataClassSchema } from './authorization.js';
import { sessionActivityActionSchema } from './session-activity.js';
import {
  type OperationManifest,
  type ProviderManifest,
  AUTH_METHOD_IDS,
  CONNECTOR_CAPABILITY_PREFIX,
  clientTypeSchema,
  parseConnectorCapability,
  providerAppTypeSchema
} from './connector-registry.js';

const text = z.string().trim().min(1).max(8192);
const id = z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,127}$/);
const version = z
  .string()
  .regex(
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
  );
const jsonSchema = z.record(z.string(), z.json());
const https = z.url({ protocol: /^https$/, abort: true }).refine((value) => {
  const url = new URL(value);
  return !url.username && !url.password && !url.hash;
});
const origin = https.refine((value) => new URL(value).origin === value);
const pointer = z.string().regex(/^(?:\/(?:[^~/]|~[01])+)+$/);
export function pluginInputPath(pointer: string): string[] {
  return pointer
    .slice(1)
    .split('/')
    .map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'));
}
const request = z.strictObject({
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
  origin,
  body: z.strictObject({ input: pointer }).optional(),
  path: z
    .string()
    .regex(/^\/(?:[a-zA-Z0-9._~-]+\/)*\{target\.id\}(?:\/[a-zA-Z0-9._~-]+)*$/)
    .refine((path) => !path.split('/').some((segment) => segment === '.' || segment === '..'))
});
const basicPermission = z.strictObject({
  resourceType: text,
  action: text,
  connection: text.optional(),
  identities: z.array(text).min(1).optional(),
  scopeAlternatives: z.array(z.array(text).min(1)).min(1).optional()
});
const permission = basicPermission.extend({
  target: z.strictObject({ input: pointer }).optional(),
  request: request.optional()
});
export type PluginCapabilityPermission = z.infer<typeof permission>;
export const declaredProviderSchema = z
  .strictObject({
    id,
    title: text,
    appTypes: z.array(providerAppTypeSchema).min(1),
    clientTypes: z.array(clientTypeSchema).min(1),
    authMethods: z.array(z.enum(AUTH_METHOD_IDS)).min(1),
    applicationRequired: z.boolean().optional(),
    secret: z.literal(true).optional(),
    secretInput: z
      .strictObject({
        fields: z
          .array(z.strictObject({ name: id, label: text, secret: z.boolean() }))
          .min(1)
          .max(32)
      })
      .optional(),
    scopes: z.record(text, z.strictObject({ title: text, dataClasses: z.array(dataClassSchema) })),
    authorizationScopes: z.array(text).optional(),
    authorizationScopesByMethod: z.record(z.string(), z.array(text)).optional(),
    endpoints: z.strictObject({
      authorize: https.optional(),
      token: https.optional(),
      deviceCode: https.optional(),
      revoke: https.optional(),
      origins: z.array(origin)
    }),
    accountInfo: z
      .strictObject({ url: https, subject: pointer, label: pointer.optional() })
      .optional()
  })
  .superRefine((c, ctx) => {
    const issue = (message: string) => ctx.addIssue({ code: 'custom', message });
    if (new Set(c.authMethods).size !== c.authMethods.length)
      issue('Duplicate authentication method: ' + c.id);
    for (const [method, scopes] of Object.entries(c.authorizationScopesByMethod ?? {})) {
      if (!c.authMethods.some((id) => id === method))
        issue('Unknown authentication method: ' + method);
      if (scopes.some((s) => !Object.hasOwn(c.scopes, s)))
        issue('Unknown authorization scope: ' + c.id);
    }
    if (c.authorizationScopes?.some((s) => !Object.hasOwn(c.scopes, s)))
      issue('Unknown authorization scope: ' + c.id);
    for (const url of [
      c.endpoints.authorize,
      c.endpoints.deviceCode,
      c.endpoints.revoke,
      c.endpoints.token,
      c.accountInfo?.url
    ])
      if (url && !c.endpoints.origins.includes(new URL(url).origin))
        issue('Undeclared authentication origin: ' + c.id);
  });
export type DeclaredProvider = z.infer<typeof declaredProviderSchema>;
const connection = z.union([
  declaredProviderSchema,
  z.strictObject({
    id,
    providerRef: z
      .string()
      .regex(/^(?:@[a-z0-9._~-]+\/)?[a-z0-9._~-]+#[a-zA-Z0-9._-]+@\d+\.\d+\.\d+$/)
  })
]);
export type PluginConnectionDeclaration = z.infer<typeof connection>;
const operation = z.strictObject({
  kind: z.literal('tool'),
  id,
  version,
  title: text.max(256),
  description: text,
  activity: sessionActivityActionSchema.optional(),
  input: jsonSchema,
  output: jsonSchema,
  effect: z.enum(['none', 'idempotent', 'external-unknown']),
  permissions: z.array(basicPermission).max(256)
});
const common = {
  displayName: text.max(256),
  summary: text.max(4096),
  purpose: z.enum(['integrations', 'content', 'tasks', 'agents', 'platform', 'other'])
};
const catalogSection = z.enum(['linkee', 'builtin', 'apps', 'other']);
export type PluginCatalogSection = z.infer<typeof catalogSection>;
const tagLabel = text.max(80);
const catalogTag = z.strictObject({ 'zh-CN': tagLabel, en: tagLabel });
export type PluginCatalogTag = z.infer<typeof catalogTag>;
export type PluginCatalogTags = PluginCatalogTag[] | LocaleTagLists;
export const pluginCatalogTagPairs = z.array(catalogTag).max(32);
const actionCopy = z.strictObject({
  title: text.max(256),
  description: text,
  requirements: text.max(1024).optional()
});
// A public action is anchored to a real capability. Its other implementations
// can have different credentials or resource boundaries and keep their own grants.
const publicAction = z.strictObject({
  id,
  requirements: text.max(1024).optional(),
  implementations: z.array(id).min(1).max(4096).optional(),
  translations: z.record(z.string().min(1).max(35), actionCopy).optional()
});
/** A member supplied and rendered by this Bundle's approved native client. */
export const pluginClientMemberSchema = z.strictObject({
  id,
  kind: z.enum(['agent', 'workflow']),
  title: text.max(256),
  description: text.max(4096)
});
export type PluginClientMember = z.infer<typeof pluginClientMemberSchema>;
const clientMemberGroup = z
  .array(pluginClientMemberSchema.omit({ kind: true }))
  .max(256)
  .nullable()
  .transform((members) => members ?? []);
const memberNames = z
  .array(z.string().min(1).max(256))
  .max(256)
  .refine((names) => new Set(names).size === names.length, 'Duplicate member name in group')
  .nullable()
  .transform((names) => names ?? []);
const current = z.strictObject({
  ...common,
  specVersion: z.literal('1.1'),
  requires: pluginCapabilityRequirementsSchema.optional(),
  platforms: z
    .array(z.enum(['ios', 'android', 'windows', 'macos', 'linux', 'web']))
    .min(1)
    .refine((values) => new Set(values).size === values.length, 'Duplicate platform')
    .optional(),
  section: catalogSection.optional(),
  tags: pluginCatalogTagPairs.optional(),
  agents: clientMemberGroup.optional(),
  workflows: clientMemberGroup.optional(),
  skills: memberNames.optional(),
  mcps: memberNames.optional(),
  /** Previous 1.1 releases stored a flat list of client views. */
  clientMembers: z.array(pluginClientMemberSchema).min(1).max(256).optional(),
  publicActions: z.array(publicAction).max(4096).optional(),
  capabilityGroups: z
    .array(
      z.strictObject({
        id,
        title: text.max(256),
        summary: text.max(1024),
        translations: z
          .record(
            z.string().min(1).max(35),
            z.strictObject({ title: text.max(256), summary: text.max(1024) })
          )
          .optional(),
        capabilities: z.array(id).min(1).max(4096)
      })
    )
    .max(256)
    .optional(),
  permissions: z
    .array(
      z.strictObject({
        id,
        resourceType: id,
        title: text,
        description: text,
        group: text,
        effect: z.enum(['none', 'idempotent', 'external-unknown']),
        hosts: z
          .array(z.enum(['desktop', 'web', 'mobile']))
          .min(1)
          .optional()
      })
    )
    .max(4096)
    .optional(),
  developer: text.max(256).optional(),
  source: text.max(256).optional(),
  translations: z
    .record(
      z.string().max(35),
      z.strictObject({
        displayName: text.max(256),
        summary: text.max(4096),
        developer: text.max(256).optional(),
        source: text.max(256).optional()
      })
    )
    .optional(),
  connections: z.array(connection).max(128).optional(),
  capabilities: z
    .array(
      z.union([
        operation.extend({ entry: id.optional(), permissions: z.array(permission).max(256) }),
        z.strictObject({
          kind: z.enum(['application', 'session', 'connector', 'service']),
          id,
          entry: id,
          version,
          title: text.max(256),
          description: text,
          activity: sessionActivityActionSchema.optional(),
          input: jsonSchema.optional(),
          output: jsonSchema.optional(),
          effect: z.enum(['none', 'idempotent', 'external-unknown']).optional(),
          dataClasses: z.array(dataClassSchema).optional(),
          job: z.literal(true).optional(),
          permissions: z.array(permission).max(256),
          service: id.optional(),
          connector: id.optional(),
          operation: text.optional(),
          availability: z.literal('host').optional()
        })
      ])
    )
    .max(4096)
});
export function pluginClientMembers(decl: z.infer<typeof current>): PluginClientMember[] {
  return (
    decl.clientMembers ?? [
      ...(decl.agents ?? []).map((member) => ({ ...member, kind: 'agent' as const })),
      ...(decl.workflows ?? []).map((member) => ({ ...member, kind: 'workflow' as const }))
    ]
  );
}

export const pluginDeclarationSchema = z
  .discriminatedUnion('specVersion', [
    z.strictObject({
      ...common,
      specVersion: z.literal('1.0'),
      capabilities: z.array(operation).max(1024)
    }),
    current
  ])
  .superRefine((decl, ctx) => {
    const issue = (message: string) => ctx.addIssue({ code: 'custom', message });
    if (new Set(decl.capabilities.map((c) => c.id)).size !== decl.capabilities.length)
      issue('Duplicate capability id');
    if (decl.specVersion !== '1.1') return;
    if (decl.clientMembers && (decl.agents || decl.workflows))
      issue('Use either grouped agents/workflows or legacy clientMembers');
    const members = pluginClientMembers(decl);
    if (members.length > 256) issue('At most 256 client members are supported');
    if (new Set(members.map((member) => member.id)).size !== members.length)
      issue('Duplicate client member id');
    const groupIds = new Set<string>();
    const operationIds = new Set(decl.capabilities.map((c) => c.id));
    const grouped = new Set<string>();
    const publicIds = new Set(decl.publicActions?.map((action) => action.id));
    const bindings = new Set<string>();
    const contracts = new Map(decl.capabilities.map((c) => [c.id, c]));
    for (const action of decl.publicActions ?? []) {
      const primary = contracts.get(action.id);
      for (const binding of [action.id, ...(action.implementations ?? [])]) {
        const implementation = contracts.get(binding);
        if (!implementation) issue('Unknown public action binding: ' + binding);
        if (bindings.has(binding)) issue('Repeated public action binding: ' + binding);
        bindings.add(binding);
        if (
          binding !== action.id &&
          (!primary?.effect || primary.effect !== implementation?.effect)
        )
          issue('Public action implementations need the same declared effect: ' + binding);
      }
    }
    for (const group of decl.capabilityGroups ?? []) {
      if (groupIds.has(group.id)) issue('Duplicate capability group: ' + group.id);
      groupIds.add(group.id);
      for (const operation of group.capabilities) {
        if (!operationIds.has(operation)) issue('Unknown grouped capability: ' + operation);
        if (decl.publicActions && !publicIds.has(operation))
          issue('Capability group must reference a public action: ' + operation);
        if (grouped.has(operation)) issue('Repeated grouped capability: ' + operation);
        grouped.add(operation);
      }
    }
    if (new Set(decl.permissions?.map((p) => p.id)).size !== (decl.permissions?.length ?? 0))
      issue('Duplicate public permission id');
    const connections = new Map(decl.connections?.map((c) => [c.id, c]));
    if (connections.size !== (decl.connections?.length ?? 0)) issue('Duplicate connection id');
    const legacyAliases = new Set(
      decl.capabilities.flatMap((cap) => {
        const legacy = cap.kind === 'connector' && pluginAccountOperation(cap);
        return legacy ? [legacy.alias] : [];
      })
    );
    for (const cap of decl.capabilities) {
      if (
        (cap.kind === 'service' || cap.kind === 'application') &&
        cap.availability !== 'host' &&
        (!cap.service || !cap.operation)
      )
        issue('Required service operation needs a Cordis service and method: ' + cap.id);
      if (
        cap.kind === 'connector' &&
        (!cap.connector ||
          !cap.operation ||
          !cap.input ||
          !cap.effect ||
          cap.permissions.length !== 1 ||
          !cap.permissions[0]?.connection)
      )
        issue('Incomplete connector contract: ' + cap.id);
      if (cap.kind !== 'tool' && (cap.dataClasses || cap.job)) {
        const account = pluginAccountOperation(cap);
        if (
          cap.kind !== 'session' ||
          !account ||
          new Set(cap.dataClasses).size !== cap.dataClasses?.length
        )
          issue('Invalid account operation: ' + cap.id);
        else if (operationIds.has(account.alias) || legacyAliases.has(account.alias))
          issue('Duplicate account operation alias: ' + account.alias);
      }
      for (const p of cap.permissions) {
        if (p.request?.body && (p.request.method === 'GET' || p.request.method === 'DELETE'))
          issue('Request method cannot carry a declared body: ' + cap.id);
        if (p.request?.body) {
          let bodySchema = cap.input;
          for (const part of pluginInputPath(p.request.body.input)) {
            const props = bodySchema?.properties;
            bodySchema =
              props &&
              typeof props === 'object' &&
              !Array.isArray(props) &&
              Object.hasOwn(props, part)
                ? (props[part] as typeof bodySchema)
                : undefined;
          }
          if (!bodySchema) issue('Request body requires a declared input: ' + cap.id);
        }
        if (p.request && cap.effect === 'none' && p.request.method !== 'GET')
          issue('A read-only operation cannot issue a write request: ' + cap.id);
        const conn = p.connection ? connections.get(p.connection) : undefined;
        if (p.connection && !conn) issue('Unknown connection: ' + p.connection);
        if ((p.identities || p.scopeAlternatives || p.request) && !conn)
          issue('Permission requires a connection: ' + cap.id);
        if (p.identities?.some((i) => i !== 'user' && i !== 'app'))
          issue('Unknown credential identity: ' + cap.id);
        if (
          conn &&
          'scopes' in conn &&
          p.scopeAlternatives?.flat().some((scope) => !Object.hasOwn(conn.scopes, scope))
        )
          issue('Unknown scope: ' + cap.id);
        if (
          p.request &&
          (!p.target ||
            (conn && 'endpoints' in conn && !conn.endpoints.origins.includes(p.request.origin)))
        )
          issue('Invalid permission request target: ' + cap.id);
        if (p.target) {
          let schema = cap.input;
          for (const part of pluginInputPath(p.target.input)) {
            const props = schema?.properties;
            schema =
              props &&
              typeof props === 'object' &&
              !Array.isArray(props) &&
              Object.hasOwn(props, part)
                ? (props[part] as typeof schema)
                : undefined;
          }
          if (schema?.type !== 'string')
            issue('Permission target requires a declared string input: ' + cap.id);
        }
      }
    }
  });
/** JSON object property order has no meaning in a sealed contract. */
export function canonicalPluginContract(value: unknown): string {
  return JSON.stringify(value, (_key, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]])
        )
      : item
  );
}
export type PluginDeclaration = z.infer<typeof pluginDeclarationSchema>;

/** The former dispatch ID remains an alias, never a second permission or public action. */
export function pluginAccountOperation(
  capability: PluginDeclaration['capabilities'][number] | undefined
) {
  if (!capability || capability.kind === 'tool') return;
  const permission = capability.permissions[0];
  if (
    capability.permissions.length !== 1 ||
    !permission?.connection ||
    !capability.input ||
    !capability.effect
  )
    return;
  const target =
    capability.kind === 'connector' && capability.connector && capability.operation
      ? { connectorId: capability.connector, operationId: capability.operation }
      : capability.kind === 'session' &&
          capability.dataClasses &&
          !capability.service &&
          !capability.connector &&
          !capability.operation
        ? parseConnectorCapability(CONNECTOR_CAPABILITY_PREFIX + capability.id)
        : undefined;
  if (!target) return;
  return {
    id: capability.id,
    provider: permission.connection,
    capability,
    permission,
    ...target,
    alias: CONNECTOR_CAPABILITY_PREFIX + target.connectorId + '.' + target.operationId,
    job: capability.job === true,
    dataClasses: capability.dataClasses
  };
}

export function pluginAccountPermission(
  declaration: PluginDeclaration | undefined,
  provider: string | undefined,
  permission: string
) {
  if (declaration?.specVersion !== '1.1') return;
  let match: ReturnType<typeof pluginAccountOperation>;
  for (const cap of declaration.capabilities) {
    if (
      cap.kind !== 'connector' &&
      cap.id !== permission &&
      CONNECTOR_CAPABILITY_PREFIX + cap.id !== permission
    )
      continue;
    const operation = pluginAccountOperation(cap);
    if (!operation || (operation.id !== permission && operation.alias !== permission)) continue;
    if (match || (provider !== undefined && operation.provider !== provider)) return;
    match = operation;
  }
  return match;
}

export function accountOperationManifests(
  declaration: PluginDeclaration,
  provider: string,
  group = provider,
  timeoutMs = 30_000
): OperationManifest[] {
  const operations: OperationManifest[] = [];
  for (const cap of declaration.capabilities) {
    const account = pluginAccountOperation(cap);
    if (account?.provider !== provider || account.connectorId !== group) continue;
    const { capability, permission, operationId, dataClasses } = account;
    if (!dataClasses || !capability.input || !capability.effect)
      throw Error('Incomplete account operation: ' + capability.id);
    const identities = permission.identities?.map((identity) => {
      if (identity !== 'app' && identity !== 'user')
        throw Error('Unknown credential identity: ' + capability.id);
      return identity;
    });
    const scopes = permission.scopeAlternatives;
    operations.push({
      id: operationId,
      title: capability.title,
      description: capability.description,
      activity: capability.activity ?? 'tool',
      version: capability.version,
      effect: capability.effect,
      requiredScopes: [],
      ...(scopes ? { requiredScopeAlternatives: scopes } : {}),
      ...(identities ? { credentialIdentities: identities } : {}),
      dataClasses,
      resourceType: permission.resourceType,
      inputSchema: capability.input,
      ...(capability.output ? { outputSchema: capability.output } : {}),
      timeoutMs
    });
  }
  if (!operations.length) throw Error('Undeclared account operations: ' + group);
  return operations;
}

export function pluginDirectoryMetadata(
  declaration: PluginDeclaration | undefined,
  tagLists?: LocaleTagLists
) {
  if (declaration?.specVersion !== '1.1') return {};
  const localizedTags = tagLists ?? declaration.tags;
  return {
    ...(declaration.section ? { section: declaration.section } : {}),
    ...(localizedTags ? { localizedTags } : {})
  };
}
export function pluginPublicActions(
  capabilities: PluginDeclaration['capabilities'],
  published?: z.infer<typeof publicAction>[]
) {
  const byId = new Map(capabilities.map((cap) => [cap.id, cap]));
  const actions: z.infer<typeof publicAction>[] =
    published ?? capabilities.filter((cap) => cap.kind === 'tool').map(({ id }) => ({ id }));
  return actions.map((action) => {
    const { title, description } = byId.get(action.id)!;
    return { ...action, title, description };
  });
}

/** Only the authenticated host chooses the subject, installation and effective grant. */
export const pluginPermissionChoiceSchema = z.strictObject({
  connectionId: z.string().uuid().optional(),
  resourceId: z.string().trim().min(1).max(512).optional()
});
export type PluginPermissionChoice = z.infer<typeof pluginPermissionChoiceSchema>;
export const pluginAccessChangeSchema = z.strictObject({
  digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  capability: id,
  choices: z.array(pluginPermissionChoiceSchema).max(256),
  allowed: z.boolean(),
  expiresAt: z.iso.datetime().optional()
});
export type PluginAccessChange = z.infer<typeof pluginAccessChangeSchema>;
export function pluginPointerValue(value: unknown, pointer: string): unknown {
  for (const key of pluginInputPath(pointer)) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

/** Owned by the Cordis Loader. A child registration inherits its entry through its fiber. */
export const bundleToolContract = Symbol('bundle tool contract');
export const releaseModule = Symbol('release module');

export function isReleaseModule(fiber: object): boolean {
  const entry = pluginEntryOf(fiber);
  const loader = entry?.loader as
    { [releaseModule]?(entry: { id: string; name: string }): boolean } | undefined;
  return !!entry && loader?.[releaseModule]?.(entry.options) === true;
}

export function pluginEntryOf(fiber: object) {
  return (fiber as { entry?: { options: { id: string; name: string }; loader: object } }).entry;
}
export function pluginContractOf(fiber: object) {
  const entry = pluginEntryOf(fiber);
  const loader = entry?.loader as
    | { [bundleToolContract]?(entry: { id: string; name: string }): PluginDeclaration | undefined }
    | undefined;
  return (entry && loader?.[bundleToolContract]?.(entry.options)) || undefined;
}

export function providerManifestOf(source: DeclaredProvider): ProviderManifest {
  const {
    id,
    title,
    appTypes,
    clientTypes,
    authMethods,
    scopes,
    endpoints,
    secretInput,
    applicationRequired,
    authorizationScopes,
    authorizationScopesByMethod
  } = structuredClone(source);
  return {
    id,
    title,
    appTypes,
    clientTypes,
    authMethods,
    scopes,
    endpoints: {
      origins: endpoints.origins,
      ...(endpoints.authorize ? { authorize: endpoints.authorize } : {}),
      ...(endpoints.token ? { token: endpoints.token } : {}),
      ...(endpoints.revoke ? { revoke: endpoints.revoke } : {}),
      ...(endpoints.deviceCode ? { deviceCode: endpoints.deviceCode } : {})
    },
    ...(secretInput ? { secretInput } : {}),
    ...(applicationRequired === undefined ? {} : { applicationRequired }),
    ...(authorizationScopes ? { authorizationScopes } : {}),
    ...(authorizationScopesByMethod ? { authorizationScopesByMethod } : {})
  };
}

/** Installed third-party accounts are isolated by both installation and provider contract. */
export function installedPluginProviderId(
  installationId: string,
  provider: DeclaredProvider
): string {
  return 'bundle-' + sha256Hex(canonicalPluginContract([installationId, provider])).slice(0, 48);
}
export function pluginPermissionConnectorId(
  installationId: string,
  digest: string,
  capability: string,
  index: number
) {
  return (
    'access-' + sha256Hex(JSON.stringify([installationId, digest, capability, index])).slice(0, 48)
  );
}
