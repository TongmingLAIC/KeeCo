import { isBindingIntact, type ExecutionBinding } from '@keeco/agent-runtime';
import {
  AppStoreError,
  type AppStoreCatalog,
  type AppStoreManagementAdapters
} from '@keeco/plugin-platform/resources';
import {
  appStoreUsageSchema,
  type AppStoreInstallation,
  type AppStoreUsageQuery,
  type AppStoreUsageInvestigation
} from '@keeco/contracts';
import { NATIVE_SKILL_PRODUCER } from '@keeco/skills';
import { permissionDigest } from '@keeco/plugin-permissions';
import type { SqliteDatabase } from '@keeco/storage';
import type { ApplicationCallDeclaration } from '@keeco/execution-plane';

// Read-only identity for investigations of installations predating withdrawal.
const RETIRED_HTTP_SOURCE_KEY = 'http-service';

/** Reads the original execution/declaration ledger. Never invents a usage event,
 * copies content, prepares an installation, or opens a Session. */
export function localResourceInsights(options: {
  db: SqliteDatabase;
  catalog: AppStoreCatalog;
  currentOwner(): Promise<{ ownerId: string; tenantId: string; userId: string } | null>;
  navigation?(
    owner: { ownerId: string; tenantId: string; userId: string },
    sessionId: string
  ): Promise<NonNullable<AppStoreUsageInvestigation['navigation']> | null>;
}): NonNullable<AppStoreManagementAdapters['insights']> {
  const ownerOf = async (installation: AppStoreInstallation) => {
    const owner = await options.currentOwner();
    if (
      !owner ||
      installation.owner.kind !== 'local-owner' ||
      installation.owner.id !== owner.ownerId
    )
      throw new AppStoreError('app_store_forbidden');
    return owner;
  };
  const kindOf = async (installation: AppStoreInstallation) => {
    const item = await options.catalog.getItem(installation.owner, installation.itemId);
    if (
      item?.kind === 'system-app' &&
      (await options.catalog.hasNativeProvenance(installation.owner, item.id))
    )
      return 'builtin';
    if (item?.kind === 'skill' || item?.kind === 'agent') {
      const sourceOwner = await options.catalog.getSourceOwner(item.id);
      if (!sourceOwner) return null;
      for (const version of await options.catalog.listVersions(sourceOwner, item.id)) {
        const source = await options.catalog.getSource(sourceOwner, item.id, version.id);
        if (item.kind === 'agent' && source?.sourceIdentity === 'keeco.native-agent-builder')
          return 'agent';
        if (
          item.kind === 'skill' &&
          (source?.sourceIdentity === NATIVE_SKILL_PRODUCER ||
            source?.sourceIdentity === 'external-upload-v1')
        )
          return 'skill';
      }
    }
    if (item?.kind === 'external-app') {
      for (const version of await options.catalog.listVersions(installation.owner, item.id)) {
        const source = await options.catalog.getSource(installation.owner, item.id, version.id);
        if (
          source?.sourceIdentity === 'keeco.native-descriptions' &&
          source.sourceKey === RETIRED_HTTP_SOURCE_KEY
        )
          return 'http';
        if (source?.sourceIdentity === 'keeco.native-descriptions' && source.sourceKey === 'feishu')
          return 'feishu';
      }
    }
    if (item?.kind === 'os-app') {
      for (const version of await options.catalog.listVersions(installation.owner, item.id)) {
        const source = await options.catalog.getSource(installation.owner, item.id, version.id);
        if (source?.sourceIdentity === 'keeco.os-descriptions' && source.sourceKey === 'calendar')
          return 'os';
      }
    }
    return null;
  };
  const readBinding = (
    value: unknown,
    owner: { ownerId: string; userId: string; tenantId: string }
  ) => {
    const binding = JSON.parse(String(value)) as ExecutionBinding;
    if (
      !isBindingIntact(binding) ||
      binding.principal.localOwnerAuthentication?.ownerId !== owner.ownerId ||
      binding.principal.subject.kind !== 'user' ||
      binding.principal.subject.id !== owner.userId ||
      binding.principal.tenantId !== owner.tenantId
    )
      throw new AppStoreError('app_store_unavailable');
    return binding;
  };
  const investigate = async (
    installation: AppStoreInstallation,
    owner: { ownerId: string; userId: string; tenantId: string },
    binding: ExecutionBinding,
    versionId: string,
    sessionId: unknown,
    destination: string | null
  ): Promise<AppStoreUsageInvestigation> => {
    const version = await options.catalog.getVersion(
      installation.owner,
      installation.itemId,
      versionId
    );
    return {
      initiator: { kind: 'local-owner', ownerId: owner.ownerId },
      agentId: binding.agent?.agentId ?? null,
      versionLabel: version?.label ?? null,
      destination,
      navigation:
        typeof sessionId === 'string' && options.navigation
          ? await options.navigation(owner, sessionId)
          : null
    };
  };
  const boundRuns = async (
    installation: AppStoreInstallation,
    query: AppStoreUsageQuery,
    active = false,
    kind: 'skill' | 'agent' | 'http' | 'feishu' | 'os' = 'skill'
  ) => {
    const connector = kind === 'http';
    const owner = await ownerOf(installation);
    const rows = await options.db.query(
      `SELECT r.id,r.status,r.created_at,r.binding,r.session_id FROM agent_runs r
       WHERE r.tenant_id=? AND json_extract(r.input,'$.principal.subject.id')=?
       AND json_extract(r.input,'$.principal.localOwnerAuthentication.ownerId')=?
       AND r.id>? AND ${
         kind === 'agent'
           ? "json_extract(r.binding,'$.agent.installationId')=? AND json_type(r.binding,'$.agent.storeInstallation')='object'"
           : kind === 'feishu' || kind === 'os'
             ? "EXISTS(SELECT 1 FROM json_each(r.binding,'$.tools') t, json_each(t.value,'$.applicationSources') s WHERE json_extract(s.value,'$.installationId')=?)"
             : `EXISTS(SELECT 1 FROM json_each(r.binding,'${connector ? '$.tools' : '$.skills'}') s
         WHERE json_extract(s.value,'${connector ? '$.connector.storeBinding.installationId' : '$.storeInstallation.installationId'}')=?)`
       }
       ${active ? "AND r.status IN ('pending','running','canceling')" : ''}
       ${query.runId ? 'AND r.id=?' : ''}
       ORDER BY r.id LIMIT ?`,
      [
        owner.tenantId,
        owner.userId,
        owner.ownerId,
        query.after ?? '',
        installation.id,
        ...(query.runId ? [query.runId] : []),
        query.limit + 1
      ]
    );
    return Promise.all(
      rows.rows.map(async (row) => {
        const binding = readBinding(row.binding, owner);
        const connectorTools = binding.tools.filter(
          (tool) => tool.connector?.storeBinding?.installationId === installation.id
        );
        const pin = connector
          ? connectorTools[0]?.connector?.storeBinding
          : kind === 'agent' && binding.agent?.installationId === installation.id
            ? binding.agent.storeInstallation
            : kind === 'feishu' || kind === 'os'
              ? binding.tools
                  .flatMap((tool) => tool.applicationSources ?? [])
                  .find((source) => source.installationId === installation.id)
              : binding.skills.find(
                  (skill) => skill.storeInstallation?.installationId === installation.id
                )?.storeInstallation;
        if (!pin || pin.itemId !== installation.itemId)
          throw new AppStoreError('app_store_unavailable');
        let calls;
        if (connector) {
          const source = await options.catalog.getSource(
            installation.owner,
            installation.itemId,
            pin.versionId
          );
          if (
            source?.sourceIdentity !== 'keeco.native-descriptions' ||
            source.sourceKey !== RETIRED_HTTP_SOURCE_KEY
          )
            throw new AppStoreError('app_store_unavailable');
          if (
            connectorTools.some(
              (tool) =>
                tool.connector?.connectorId !== 'http-request' ||
                permissionDigest(tool.connector.storeBinding) !== permissionDigest(pin)
            )
          )
            throw new AppStoreError('app_store_unavailable');
          const rows = await options.db.query(
            `SELECT call_id,provider_or_tool,dispatch_state,intent,receipt,intent_recorded_at FROM agent_call_correlations
             WHERE run_id=? AND kind='tool' AND provider_or_tool IN (${connectorTools.map(() => '?').join(',')})
             AND call_id>? ORDER BY call_id LIMIT ?`,
            [
              String(row.id),
              ...connectorTools.map((tool) => tool.capability),
              query.callAfter ?? '',
              (query.callLimit ?? 100) + 1
            ]
          );
          const records = rows.rows.slice(0, query.callLimit ?? 100).map((call) => {
            const intent = JSON.parse(String(call.intent)) as {
              executionPin?: { capability?: string };
              arguments?: { url?: string };
            };
            if (intent.executionPin?.capability !== call.provider_or_tool)
              throw new AppStoreError('app_store_unavailable');
            const receipt = call.receipt
              ? (JSON.parse(String(call.receipt)) as { outcome?: string })
              : null;
            let destination: string | null = null;
            if (intent.arguments?.url) {
              try {
                const url = new URL(intent.arguments.url);
                if (url.protocol === 'https:' || url.protocol === 'http:') destination = url.origin;
              } catch {
                /* malformed original URL has no publishable destination */
              }
            }
            return {
              callId: String(call.call_id),
              capability: String(call.provider_or_tool),
              status: String(call.dispatch_state),
              outcome: receipt?.outcome ?? null,
              destination,
              createdAt: String(call.intent_recorded_at)
            };
          });
          const more = rows.rows.length > (query.callLimit ?? 100);
          calls = { records, more, nextCursor: more ? records.at(-1)!.callId : null };
        }
        return {
          id: String(row.id),
          runId: String(row.id),
          evidence: 'run-binding' as const,
          versionId: pin.versionId,
          capability: null,
          callId: null,
          status: String(row.status),
          createdAt: String(row.created_at),
          ...(calls ? { calls } : {}),
          investigation: await investigate(
            installation,
            owner,
            binding,
            pin.versionId,
            row.session_id,
            null
          )
        };
      })
    );
  };
  return {
    async usage(installation, query) {
      const owner = await ownerOf(installation),
        kind = await kindOf(installation);
      if (
        (query.callAfter !== undefined ||
          query.callLimit !== undefined ||
          query.runId !== undefined) &&
        (kind !== 'http' || !query.runId || query.after !== undefined)
      )
        throw new AppStoreError('app_store_invalid');
      if (!kind) return { available: false, records: [], nextCursor: null };
      let records;
      if (
        kind === 'skill' ||
        kind === 'agent' ||
        kind === 'http' ||
        kind === 'feishu' ||
        kind === 'os'
      )
        records = await boundRuns(installation, query, false, kind);
      else {
        const rows = await options.db.query(
          `SELECT d.id,d.run_id,d.call_id,d.capability,d.record_json,d.writer_digest,
           c.writer_fence,c.dispatch_state,c.kind,c.provider_or_tool,r.binding,r.session_id FROM capability_call_declarations d
           JOIN agent_runs r ON r.id=d.run_id AND r.tenant_id=?
           LEFT JOIN agent_call_correlations c ON c.run_id=d.run_id AND c.call_id=d.call_id
           WHERE d.owner_id=? AND json_extract(d.record_json,'$.scope.installationId')=?
           AND json_extract(r.input,'$.principal.localOwnerAuthentication.ownerId')=?
           AND json_extract(r.input,'$.principal.subject.id')=?
           AND d.id>? ORDER BY d.id LIMIT ?`,
          [
            owner.tenantId,
            owner.ownerId,
            installation.id,
            owner.ownerId,
            owner.userId,
            query.after ?? '',
            query.limit + 1
          ]
        );
        records = await Promise.all(
          rows.rows.map(async (row) => {
            const declaration = JSON.parse(String(row.record_json)) as ApplicationCallDeclaration;
            const binding = readBinding(row.binding, owner);
            if (
              declaration.id !== row.id ||
              declaration.ownerId !== owner.ownerId ||
              declaration.runId !== row.run_id ||
              declaration.callId !== row.call_id ||
              declaration.capability !== row.capability ||
              declaration.bindingDigest !== binding.closureDigest ||
              declaration.writerDigest !== row.writer_digest ||
              declaration.scope.ownerId !== owner.ownerId ||
              declaration.scope.installationId !== installation.id ||
              declaration.destination !== declaration.scope.destination ||
              declaration.scopeDigest !==
                permissionDigest({
                  application: declaration.scope,
                  permission: declaration.permissionScope
                })
            )
              throw new AppStoreError('app_store_unavailable');
            const correlated =
              row.kind === 'tool' &&
              row.provider_or_tool === row.capability &&
              typeof row.writer_fence === 'string' &&
              permissionDigest(row.writer_fence) === row.writer_digest;
            return {
              id: String(row.id),
              runId: String(row.run_id),
              evidence: correlated
                ? ('call-ledger' as const)
                : ('application-declaration' as const),
              versionId: declaration.scope.versionId,
              capability: String(row.capability),
              callId: String(row.call_id),
              status: correlated ? String(row.dispatch_state) : 'declared',
              createdAt: declaration.createdAt,
              investigation: await investigate(
                installation,
                owner,
                binding,
                declaration.scope.versionId,
                row.session_id,
                declaration.destination
              )
            };
          })
        );
      }
      const more = records.length > query.limit;
      records = records.slice(0, query.limit);
      const result = appStoreUsageSchema.safeParse({
        available: true,
        records,
        nextCursor: more ? records.at(-1)!.id : null
      });
      if (!result.success) throw new AppStoreError('app_store_unavailable');
      const current = await ownerOf(installation);
      if (current.tenantId !== owner.tenantId || current.userId !== owner.userId)
        throw new AppStoreError('app_store_forbidden');
      return result.data;
    },
    async uninstallImpact(installation) {
      await ownerOf(installation);
      const kind = await kindOf(installation);
      const feishu = kind === 'feishu';
      const available =
        kind === 'skill' || kind === 'agent' || kind === 'http' || feishu || kind === 'os';
      const active =
        kind === 'skill' ||
        kind === 'agent' ||
        kind === 'http' ||
        kind === 'feishu' ||
        kind === 'os'
          ? await boundRuns(installation, { limit: 100 }, true, kind)
          : [];
      return {
        installationId: installation.id,
        controlRevision: installation.controlRevision,
        available,
        effects: available
          ? {
              newUses: 'denied',
              runningUses: 'next-use-revalidated',
              sourceContent: 'retained',
              otherInstallations: 'retained',
              ...(feishu ? { installationData: 'deleted' as const } : {})
            }
          : null,
        activeRunIds: active.slice(0, 100).map((run) => run.runId),
        moreActiveRuns: active.length > 100
      };
    }
  };
}
