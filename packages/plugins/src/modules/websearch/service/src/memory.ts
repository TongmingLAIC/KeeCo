import type {
  AuditEvent,
  AuditPort,
  ProviderKind,
  ProviderRecord,
  ProviderStore
} from './types.js';

export class InMemoryProviderStore implements ProviderStore {
  private readonly providers = new Map<ProviderKind, ProviderRecord>([
    ['duckduckgo', { kind: 'duckduckgo', endpoint: 'https://api.duckduckgo.com/', enabled: true }],
    ['bing', { kind: 'bing', endpoint: 'https://cn.bing.com/search', enabled: true }]
  ]);
  setProvider(provider: ProviderRecord): void {
    this.providers.set(provider.kind, structuredClone(provider));
  }
  async provider(kind: ProviderKind): Promise<ProviderRecord | null> {
    return structuredClone(this.providers.get(kind) ?? null);
  }
}
export class InMemoryWebSearchAudit implements AuditPort {
  private readonly records: AuditEvent[] = [];
  get entries(): AuditEvent[] {
    return structuredClone(this.records);
  }
  async record(event: AuditEvent): Promise<void> {
    this.records.push(structuredClone(event));
  }
}
