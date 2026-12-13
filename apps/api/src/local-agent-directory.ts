import { basename, dirname } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { SqliteDatabase } from '@keeco/storage';
import { assetLocalization, localizedAsset, migrateAssetDocument } from '@keeco/contracts';
import { sha256Hex } from '@keeco/contracts/sha256';
import {
  fingerprintSpec,
  isAgentSpecIdentity,
  parseAgentSpec,
  type AgentAuthoringService
} from '@keeco/plugins/agents';
import { parseDocument } from 'yaml';
import type { LocalActor } from './app-core.js';
import { mountResourceDirectory, resourceFileName } from './local-resource-directory.js';

export function mountLocalAgentDirectory(options: {
  app: FastifyInstance;
  db: SqliteDatabase;
  root: string;
  service: AgentAuthoringService;
  owner(): Promise<LocalActor | null>;
  isManagedAgent?: ((tenantId: string, agentId: string) => Promise<boolean>) | undefined;
}) {
  const { app, db, root, service, owner } = options;
  return mountResourceDirectory(
    app,
    db,
    {
      kind: 'agents',
      root,
      marker: (path) => /(?:^|\.|\/)agent\.(json|ya?ml)$/iu.test(path),
      include: (parts) => !parts.some((part) => ['.git', 'node_modules'].includes(part)),
      async sources(actor) {
        const result = [];
        let beforeId: string | undefined;
        for (;;) {
          const rows = await service.listAgents(actor.tenantId, {
            createdBy: actor.userId,
            order: 'id',
            limit: 100,
            ...(beforeId ? { beforeId } : {})
          });
          for (const agent of rows) {
            if (await options.isManagedAgent?.(actor.tenantId, agent.id)) continue;
            const draft = await service.getDraft(actor.tenantId, agent.id);
            const path = `${resourceFileName(agent.name, agent.id)}/agent.json`;
            result.push({
              id: agent.id,
              version: String(draft.version),
              path,
              files: async () => [
                {
                  path: 'agent.json',
                  content: Buffer.from(JSON.stringify(draft.spec, null, 2) + '\n')
                }
              ]
            });
          }
          if (rows.length < 100) return result;
          beforeId = rows.at(-1)!.id;
        }
      },
      async adopt(actor, path, files, prior) {
        const bytes = files[0]!.content;
        if (bytes.length > 2 * 1024 * 1024) throw new Error('local_agent_file_limit');
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        let definition: unknown;
        if (path.toLowerCase().endsWith('.json')) definition = JSON.parse(text);
        else {
          const yaml = parseDocument(text, { uniqueKeys: true });
          if (yaml.errors.length || yaml.warnings.length)
            throw new Error('local_agent_yaml_invalid');
          definition = yaml.toJS({ maxAliasCount: 32 });
        }
        const spec = parseAgentSpec(migrateAssetDocument(definition));
        if (!isAgentSpecIdentity(spec)) throw new Error('local_agent_identity_invalid');
        const key = `local-agent:${sha256Hex(path)}`;
        const existing = prior
          ? await service.getAgent(actor.tenantId, prior.id)
          : await service.findAgentByCreationKey(actor.tenantId, key);
        if (
          existing &&
          (existing.createdBy !== actor.userId ||
            (await options.isManagedAgent?.(actor.tenantId, existing.id)))
        )
          throw new Error('local_agent_owner_required');
        if ((await owner())?.ownerId !== actor.ownerId) throw new Error('local_owner_changed');
        const label = localizedAsset(spec.metadata, 'zh-CN');
        const localization = assetLocalization(spec.metadata);
        const agent =
          existing ??
          (
            await service.createAgent({
              tenantId: actor.tenantId,
              actor: actor.userId,
              name: localization.name || label.name || basename(dirname(path)) || '本机智能体',
              ...(localization.i18n ? { i18n: localization.i18n } : {}),
              spec,
              idempotencyKey: key
            })
          ).agent;
        let draft = await service.getDraft(actor.tenantId, agent.id);
        if (existing && draft.digest !== fingerprintSpec(spec).digest)
          draft = await service.updateDraft({
            tenantId: actor.tenantId,
            agentId: agent.id,
            actor: actor.userId,
            expectedVersion: draft.version,
            spec
          });
        return { id: agent.id, version: String(draft.version) };
      }
    },
    owner
  );
}
