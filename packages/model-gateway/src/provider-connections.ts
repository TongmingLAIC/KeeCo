import type { LookupAddress } from 'node:dns';
import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import { ProxyAgent } from 'proxy-agent';
import type { ProviderScope } from './provider-scope.js';

interface Connection {
  catalog: ProviderScope['catalog'];
  partition: string;
  origin: string;
  revision: string;
  route: string;
  agent: HttpAgent;
  idle?: NodeJS.Timeout;
}

const maxConnections = 32;
const idleMs = 15_000;

function createAgent(url: URL, proxy: string | null) {
  const options = { keepAlive: true, maxFreeSockets: 1 };
  if (proxy) return new ProxyAgent({ ...options, getProxyForUrl: () => proxy });
  return url.protocol === 'https:' ? new HttpsAgent(options) : new HttpAgent(options);
}

// Lease exclusively through the end of the response. When busy, use a
// one-shot request instead of queuing an already-authorized send.
export class ProviderConnections {
  private readonly entries = new Set<Connection>();
  private closed = false;

  acquire(
    scope: ProviderScope | undefined,
    url: URL,
    proxy: string | null,
    selected: LookupAddress | undefined,
    generation?: number
  ): { agent: HttpAgent | false; release(complete: boolean): void } {
    const entry =
      scope &&
      !this.closed &&
      this.take(
        scope,
        url,
        proxy,
        JSON.stringify([selected?.address, selected?.family, proxy, generation])
      );
    const agent = entry ? entry.agent : proxy ? createAgent(url, proxy) : false;
    return {
      agent,
      release: (complete: boolean) => {
        if (!entry || !complete || !this.entries.has(entry)) {
          if (entry) this.entries.delete(entry);
          if (agent) agent.destroy();
          return;
        }
        entry.idle = setTimeout(() => this.retire(entry), idleMs).unref();
      }
    };
  }

  close() {
    this.closed = true;
    for (const entry of this.entries) this.retire(entry);
  }

  private retire(entry: Connection) {
    this.entries.delete(entry);
    if (entry.idle) {
      clearTimeout(entry.idle);
      entry.agent.destroy();
    }
  }

  private take(
    scope: ProviderScope,
    url: URL,
    proxy: string | null,
    route: string
  ): Connection | undefined {
    const { catalog, partition, revision } = scope;
    const { origin } = url;
    for (const entry of this.entries) {
      if (entry.catalog !== catalog || entry.partition !== partition || entry.origin !== origin)
        continue;
      if (entry.revision !== revision || entry.route !== route) {
        this.retire(entry);
        break;
      }
      if (!entry.idle) return;
      clearTimeout(entry.idle);
      delete entry.idle;
      this.entries.delete(entry);
      this.entries.add(entry);
      return entry;
    }
    if (this.entries.size >= maxConnections) {
      const oldest = [...this.entries].find((entry) => entry.idle);
      if (!oldest) return;
      this.retire(oldest);
    }
    const entry = { catalog, partition, revision, origin, route, agent: createAgent(url, proxy) };
    this.entries.add(entry);
    return entry;
  }
}
