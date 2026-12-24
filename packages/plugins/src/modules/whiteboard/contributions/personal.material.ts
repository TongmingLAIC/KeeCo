import { applyWhiteboardSchema } from '@keeco/local-schema';
import { sqliteEngine } from '@keeco/storage/driver';
import type { PersonalMaterial } from '../../../composition/slots/personal.material.js';
import { createWhiteboardPlugin, createWhiteboardStore, whiteboardTools } from '../index.js';
import { localWhiteboardAuthority } from '../host/authority.js';
import { localWhiteboardMaterial } from '../host/material.js';
import { mountWhiteboards } from '../host/routes.js';

export default {
  order: 80,
  value: {
    domain: 'whiteboard',
    async install(host) {
      const { db, context } = host;
      const application = localWhiteboardAuthority({
        plugin: () => host.admission,
        owner: host.owner,
        policy: host.policy,
        fence: async () => {
          await db.query('SELECT 1');
        }
      });
      await applyWhiteboardSchema(db);
      await host.mount({
        name: '@keeco/plugins/whiteboard',
        plugin: createWhiteboardPlugin(createWhiteboardStore(sqliteEngine(db)), {
          application: (actor, permission, action) =>
            db.withReadConsumerGuard(() => application(actor, permission, action)),
          session: async (actor, write, action) => {
            const owner = await host.owner();
            if (!owner || owner.ownerId !== actor.ownerId || !actor.sessionId)
              throw new Error('whiteboard_session_required');
            return db.withCommitGuard(
              host.sessionGuards(owner, actor.sessionId, write),
              async () => {
                await db.query('SELECT 1');
                const result = await action();
                await db.query('SELECT 1');
                return result;
              }
            );
          },
          snapshot: async (actor, board, action) => {
            const owner = await host.owner();
            if (!owner || owner.ownerId !== actor.ownerId)
              throw new Error('whiteboard_owner_changed');
            const guards: import('@keeco/storage').SqliteStatement[] = [
              {
                sql: 'SELECT 1 FROM whiteboards WHERE id=? AND owner_id=? AND version=?',
                params: [board.id, actor.ownerId, board.version],
                expectRows: 1
              }
            ];
            if (actor.source === 'agent') {
              if (!actor.sessionId || !actor.scopeId) throw new Error('whiteboard_scope_required');
              guards.push(...host.sessionGuards(owner, actor.sessionId, false), {
                sql: "SELECT 1 FROM whiteboards b,json_each(b.body,'$.scopes') s WHERE b.id=? AND json_extract(s.value,'$.id')=? AND json_extract(s.value,'$.sessionId')=? AND json_extract(s.value,'$.expiresAt')>strftime('%Y-%m-%dT%H:%M:%fZ','now')",
                params: [board.id, actor.scopeId, actor.sessionId],
                expectRows: 1
              });
            }
            return db.withCommitGuard(guards, async () => {
              const value = await action();
              await db.query('SELECT 1');
              return value;
            });
          }
        })
      });
      const material = localWhiteboardMaterial({
        ...host,
        service: () => {
          const service = context.get('whiteboard');
          if (!service) throw host.unavailable('白板插件');
          return service;
        },
        application
      });
      mountWhiteboards(
        host.app,
        async (request) => {
          const current = context.get('whiteboard');
          if (current) return current;
          return (await host.activate(request)) ? context.get('whiteboard') : undefined;
        },
        host.account,
        host.authorizeSession,
        (request, id, input) =>
          host.withFileImport(request, (actor) => material.publish(actor, id, input)),
        host.unavailable
      );
      return material.guard;
    },
    tools(context, authorize) {
      return whiteboardTools(
        () => context.get('whiteboard'),
        (run, capability, input, _callId, native) => authorize(run, capability, input, native)
      );
    }
  } satisfies PersonalMaterial
};
