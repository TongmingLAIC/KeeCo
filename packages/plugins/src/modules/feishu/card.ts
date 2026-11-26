import { ChannelError } from '@keeco/channels';
/** Provider validates individual components; the host checks the version,
 * envelope and size, preserving newly released JSON 2.0 components. */
export interface FeishuCardV2 {
  readonly schema: '2.0';
  readonly body: {
    readonly elements: readonly Record<string, unknown>[];
    readonly [key: string]: unknown;
  };
  readonly config?: Readonly<Record<string, unknown>>;
  readonly header?: Readonly<Record<string, unknown>>;
  readonly [key: string]: unknown;
}

export function validateFeishuCardV2(value: unknown): FeishuCardV2 {
  const invalid = () =>
    new ChannelError('channel_outbound_invalid', 'Invalid Feishu JSON 2.0 card.');
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  const card = value as Record<string, unknown>;
  const body = card['body'] as Record<string, unknown> | undefined;
  if (
    card['schema'] !== '2.0' ||
    !body ||
    typeof body !== 'object' ||
    !Array.isArray(body['elements']) ||
    body['elements'].length === 0 ||
    body['elements'].length > 200 ||
    'elements' in card ||
    'i18n_elements' in card
  )
    throw invalid();
  const config = card['config'];
  if (
    config !== undefined &&
    (!config ||
      typeof config !== 'object' ||
      Array.isArray(config) ||
      ('update_multi' in config && config.update_multi !== true))
  )
    throw invalid();
  const stack: unknown[] = [...body['elements']];
  let visited = 0;
  while (stack.length) {
    const item = stack.pop();
    if (++visited > 10_000) throw invalid();
    if (item && typeof item === 'object') {
      if ('tag' in item && (item.tag === 'action' || item.tag === 'div')) throw invalid();
      stack.push(...Object.values(item));
    }
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(card);
  } catch {
    throw invalid();
  }
  if (Buffer.byteLength(serialized) > 28_000) throw invalid();
  return JSON.parse(serialized) as FeishuCardV2;
}
