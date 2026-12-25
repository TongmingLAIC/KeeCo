import type { StandardActor, StandardResourceContext } from '@keeco/plugin-platform';
import type { SqliteDatabase, SqliteStatement } from '@keeco/storage';
import type { DiscoveredMcpService } from '@keeco/contracts';
import type { MemoryServerStatus } from '../../../libraries/memory-status.js';
import { isShippedLinkeeMemDigest } from './offer.js';

import type {
  MemoryTargetRecord as Target,
  ExistingMemoryClient as ExistingClient,
  MemoryListenerScan as Scan
} from '../../../composition/slots/memory.host.js';
const component = 'mcp:linkeemem';

export function isLocalLinkeeMem(server: DiscoveredMcpService) {
  const url = URL.parse(server.url);
  return (
    !!url &&
    server.name.toLowerCase() === 'linkeemem' &&
    ['http:', 'https:'].includes(url.protocol) &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    /^(127(?:\.\d+){3}|\[::1\])$/.test(url.hostname)
  );
}
export function preferredLocalLinkeeMem(listeners: readonly DiscoveredMcpService[]) {
  const candidates = listeners.filter(isLocalLinkeeMem);
  // The scan is URL-sorted, with the shipped port preferred on first selection.
  return candidates.find((s) => s.url === 'http://127.0.0.1:8765/mcp') ?? candidates[0];
}
export async function detectLocalLinkeeMem(scan: Scan) {
  const result = await scan();
  const server = preferredLocalLinkeeMem(result.listeners);
  if (!server && result.scanFailed) throw new Error('linkeemem_discovery_unavailable');
  return server;
}
/** The installed client keeps one endpoint across restarts, including when its server is offline. */
export async function openLocalLinkeeMem(db: SqliteDatabase) {
  await db.migrate('linkeemem-client-target', 1, [
    {
      sql: 'CREATE TABLE linkeemem_client_target(installation TEXT PRIMARY KEY, tenant TEXT NOT NULL, subject TEXT NOT NULL, url TEXT NOT NULL)'
    }
  ]);
  await db.migrate('linkeemem-client-authorization', 1, [
    {
      sql: 'ALTER TABLE linkeemem_client_target ADD COLUMN requires_auth INTEGER NOT NULL DEFAULT 0'
    }
  ]);
  await db.migrate('linkeemem-client-installation', 1, [
    { sql: 'ALTER TABLE linkeemem_client_target ADD COLUMN client_installation TEXT' }
  ]);
  await db.migrate('linkeemem-client-local-server', 1, [
    {
      sql: 'ALTER TABLE linkeemem_client_target ADD COLUMN serve_local INTEGER NOT NULL DEFAULT 0'
    }
  ]);
  await db.migrate('linkeemem-local-server', 1, [
    {
      sql: `CREATE TABLE linkeemem_local_server(
        owner_id TEXT PRIMARY KEY REFERENCES host_owners(owner_id),
        enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
        revision INTEGER NOT NULL CHECK(revision>=0)
      )`
    }
  ]);
  const serverControl = {
    async read(ownerId: string) {
      const [row] = (
        await db.query('SELECT enabled,revision FROM linkeemem_local_server WHERE owner_id=?', [
          ownerId
        ])
      ).rows;
      return row
        ? { enabled: Number(row.enabled) === 1, revision: Number(row.revision) }
        : undefined;
    },
    async initialize(ownerId: string, enabled: boolean) {
      await db.query(
        'INSERT INTO linkeemem_local_server(owner_id,enabled,revision) VALUES(?,?,?) ON CONFLICT(owner_id) DO NOTHING',
        [ownerId, Number(enabled), enabled ? 0 : 1]
      );
    },
    async set(ownerId: string, enabled: boolean) {
      await db.query(
        `INSERT INTO linkeemem_local_server(owner_id,enabled,revision) VALUES(?,?,?)
        ON CONFLICT(owner_id) DO UPDATE SET enabled=excluded.enabled,
        revision=linkeemem_local_server.revision +
          CASE WHEN excluded.enabled=0 THEN linkeemem_local_server.enabled ELSE 0 END`,
        [ownerId, Number(enabled), enabled ? 0 : 1]
      );
    },
    sharingGuard(ownerId: string, revision: number): SqliteStatement {
      // Legacy grants have revision zero until the owner stops the server for the first time.
      return {
        sql: `SELECT 1 WHERE COALESCE((SELECT CASE WHEN enabled=1 THEN revision ELSE -1 END
          FROM linkeemem_local_server WHERE owner_id=?),0)=?`,
        params: [ownerId, revision],
        expectRows: 1,
        beforeCommit: true,
        repeatableRead: true
      };
    }
  };
  let current: Target | undefined;
  const owned = (actor: StandardActor, target: Target) =>
    actor.subjectKind === 'user' &&
    actor.tenantId === target.tenant &&
    actor.subjectId === target.subject;

  async function restore(
    actor: StandardActor,
    installation: string,
    existingClient: ExistingClient
  ) {
    const saved = (
      await db.query(
        'SELECT installation,tenant,subject,url,requires_auth,client_installation,serve_local FROM linkeemem_client_target WHERE installation=?',
        [installation]
      )
    ).rows[0] as Target | undefined;
    if (saved && !owned(actor, saved)) throw new Error('linkeemem_target_not_owned');
    if (saved) {
      if (!saved.client_installation) {
        saved.client_installation = await existingClient(actor, installation, saved.url);
        await db.query(
          'UPDATE linkeemem_client_target SET client_installation=? WHERE installation=?',
          [saved.client_installation, installation]
        );
      }
      current = saved;
      return saved;
    }
    current = undefined;
  }

  return {
    serverControl,
    restore,
    selected(actor: StandardActor) {
      return current && owned(actor, current) ? current : undefined;
    },
    async select(
      actor: StandardActor,
      installation: string,
      scan: Scan,
      existingClient: ExistingClient,
      expectedUrl?: string
    ) {
      const saved = await restore(actor, installation, existingClient);
      if (saved) {
        if (expectedUrl && saved.url !== expectedUrl) throw new Error('linkeemem_endpoint_changed');
        return saved;
      }
      current = undefined;
      if (!expectedUrl) return;
      const server = await detectLocalLinkeeMem(scan);
      if (server?.url !== expectedUrl) throw new Error('linkeemem_endpoint_changed');
      const target = {
        installation,
        client_installation: await existingClient(actor, installation, server.url),
        tenant: actor.tenantId,
        subject: actor.subjectId,
        serve_local: 0,
        requires_auth: server.requiresAuthorization ? 1 : 0,
        url: server.url
      };
      await db.query(
        'INSERT INTO linkeemem_client_target(installation, tenant, subject, url, requires_auth, client_installation) VALUES(?,?,?,?,?,?)',
        [
          installation,
          target.tenant,
          target.subject,
          target.url,
          target.requires_auth,
          target.client_installation
        ]
      );
      current = target;
      return target;
    },
    resolve(context: StandardResourceContext) {
      if (context.component.id !== component) return undefined;
      const core = isShippedLinkeeMemDigest(context.revisionDigest);
      if (!current || current.client_installation !== context.installationId) {
        return core ? null : undefined;
      }
      if (!owned(context.actor, current)) return null;
      return { url: current.url, serverName: 'linkeemem' };
    },
    clientStatus(
      target: Target,
      connected: boolean,
      issue?: 'connection' | 'authorization'
    ): MemoryServerStatus {
      return {
        state: connected ? 'connected' : 'client',
        endpoint: target.url,
        ...(issue === 'connection' ? { reason: 'connection' as const } : {}),
        ...(target.requires_auth || issue === 'authorization'
          ? { requiresAuthorization: true }
          : {}),
        installationId: target.client_installation ?? target.installation
      };
    }
  };
}
