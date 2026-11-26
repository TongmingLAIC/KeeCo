import type { SessionConfigOption } from '@agentclientprotocol/sdk';

export interface AcpConfigOption {
  id: string;
  name: string;
  currentValue: string;
  options: { value: string; name: string }[];
}
export interface AcpConfigurationEvent {
  id: string;
  sessionKey: string;
  connectionId: string;
  kind: 'observed' | 'requested' | 'confirmed' | 'rejected' | 'unknown';
  source: 'new-session' | 'notification' | 'set-response' | 'local';
  requestId: string | null;
  configId: string | null;
  requestedValue: string | null;
  options: AcpConfigOption[] | null;
  /** True only when the peer's response matches the requested value. */
  matchesRequest: boolean | null;
  reason: string | null;
  createdAt: string;
}
export type AcpConfigurationWrite = Omit<AcpConfigurationEvent, 'id' | 'createdAt'> & { now: Date };

/** Bounded, protocol-only view: exclude extension metadata and unsupported controls. */
export function configurationOptions(
  options: readonly SessionConfigOption[] | null | undefined
): AcpConfigOption[] {
  if (!options) return [];
  if (options.length > 64) throw new Error('acp_config_too_large');
  const clean = (s: unknown): string => {
    if (typeof s !== 'string' || !s || s.length > 512) throw new Error('acp_config_invalid');
    return s;
  };
  const result = options
    .filter((o) => o.type === 'select')
    .map((option) => {
      const options: AcpConfigOption['options'] = [];
      for (const entry of option.options) {
        const values = 'options' in entry ? entry.options : [entry];
        if (options.length + values.length > 256) throw new Error('acp_config_too_large');
        for (const value of values)
          options.push({ value: clean(value.value), name: clean(value.name) });
      }
      if (new Set(options.map((o) => o.value)).size !== options.length)
        throw new Error('acp_config_duplicate');
      return {
        id: clean(option.id),
        name: clean(option.name),
        currentValue: clean(option.currentValue),
        options
      };
    });
  if (new Set(result.map((o) => o.id)).size !== result.length)
    throw new Error('acp_config_duplicate');
  return result;
}
