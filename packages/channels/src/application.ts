import { z } from 'zod';
import { ChannelError } from './types.js';
import type { ChannelCredentialsView } from './credentials.js';
import type { ChannelCapabilities } from './content.js';
import type { ChannelEventHeaders } from './registry.js';

/** Application-owned protocol and configuration. Registration grants no access. */
export interface MessagingApplicationDefinition {
  readonly id: string;
  readonly title: string;
  readonly packageName: string;
  readonly entryId: string;
  /** Existing catalog/configuration links remain resolvable after promotion to an application. */
  readonly catalogKeys: readonly string[];
  /** A multi-capability application can remain usable without messaging configuration. */
  readonly requiredForAvailability: boolean;
  readonly identity: 'binding-code' | 'enterprise' | 'enterprise-client';
  readonly configuration: {
    readonly fields: Readonly<Record<string, z.ZodType>>;
    readonly required: readonly string[];
    readonly defaults?: Readonly<Record<string, unknown>>;
    readonly validate?: (
      values: Record<string, unknown>,
      invalid: (message: string) => Error
    ) => void;
  };
  readonly webhook: {
    readonly signatureHeader?: string;
    readonly timestampHeader?: string;
    readonly nonceHeader?: string;
    readonly rejectDuplicateSignature?: boolean;
  };
  readonly capabilities: ChannelCapabilities;
  readonly configured: (view: ChannelCredentialsView) => boolean;
}

/** Raw transport facts are interpreted using the registered application's protocol. */
export function applicationEventHeaders(
  headers: ChannelEventHeaders,
  protocol: MessagingApplicationDefinition['webhook']
): ChannelEventHeaders {
  if (!headers.headers) return headers;
  const name = protocol.signatureHeader?.toLowerCase();
  if (name && protocol.rejectDuplicateSignature) {
    const names = headers.rawHeaders?.filter((_, index) => index % 2 === 0) ?? [];
    if (names.filter((value) => value.toLowerCase() === name).length > 1)
      throw new ChannelError('channel_event_unauthorized', 'Ambiguous callback signature.');
  }
  const value = (key: string | undefined) => {
    const field = key ? headers.headers?.[key.toLowerCase()] : undefined;
    return typeof field === 'string' ? field : '';
  };
  return {
    ...headers,
    signature: value(protocol.signatureHeader),
    timestamp: value(protocol.timestampHeader),
    nonce: value(protocol.nonceHeader)
  };
}

export function messagingConfigurationVersion(payload: unknown) {
  const value = (payload as Record<string, unknown> | undefined)?.['configurationVersion'];
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 1;
}

export function messagingConfigurationView(
  application: MessagingApplicationDefinition,
  payload: unknown,
  writable: boolean
) {
  const record = { ...application.configuration.defaults, ...configurationRecord(payload) };
  const schema = z.toJSONSchema(z.strictObject(application.configuration.fields).partial(), {
    io: 'input'
  });
  const properties = schema.properties as Record<string, { writeOnly?: boolean }>;
  const fields = Object.keys(properties);
  const values = Object.fromEntries(
    fields.filter((field) => !properties[field]?.writeOnly).map((field) => [field, record[field]])
  );
  return {
    scope: 'tenant',
    title: application.title + '应用配置',
    writable,
    configured: payload !== undefined,
    schema,
    values,
    effectiveValues: values,
    configuredFields:
      payload === undefined
        ? []
        : fields.filter(
            (field) => record[field] != null && record[field] !== '' && record[field] !== 0
          ),
    secretFieldsSet: fields.filter(
      (field) => properties[field]?.writeOnly && Boolean(record[field])
    ),
    controlVersion: messagingConfigurationVersion(payload),
    applyOutcome: 'applied'
  };
}

export function mergeMessagingConfiguration(
  application: MessagingApplicationDefinition,
  current: unknown,
  values: Record<string, unknown>,
  invalid: (message: string) => Error
) {
  const configuration = application.configuration;
  const fields = Object.keys(configuration.fields);
  const parsed = z
    .strictObject(configuration.fields)
    .partial()
    .safeParse(Object.fromEntries(Object.entries(values).filter(([, value]) => value !== null)));
  if (!parsed.success || Object.keys(values).some((field) => !fields.includes(field)))
    throw invalid('请检查应用配置的字段、类型和取值范围。');
  const next: Record<string, unknown> = {
    ...configuration.defaults,
    ...configurationRecord(current)
  };
  for (const [field, value] of Object.entries(values))
    next[field] = value === null ? (configuration.defaults?.[field] ?? '') : value;
  if (
    configuration.required.some(
      (field) => typeof next[field] !== 'string' || !(next[field] as string).trim()
    )
  )
    throw invalid('请填写应用标识及必需的应用凭据。');
  configuration.validate?.(next, invalid);
  return { ...next, configurationVersion: messagingConfigurationVersion(current) + 1 };
}

export const applicationTextField = (title: string, description: string, secret = false) =>
  z
    .string()
    .max(8192)
    .meta({ title, description, ...(secret ? { writeOnly: true } : {}) });

function configurationRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
