import { homedir } from 'node:os';
import type { PersonalDesktopService } from '../../../composition/slots/personal.desktop.js';
import { createUserTerminalPlugin, UserTerminalError } from '../index.js';
import { registerUserTerminalRoutes } from '../host/routes.js';

export default {
  order: 10,
  value: {
    port: 'terminal',
    create(host) {
      return createUserTerminalPlugin({
        db: host.db,
        plugin: host.gate,
        ...(host.homeDirectory ? { homeDirectory: host.homeDirectory } : {}),
        available: host.gate.available,
        authorize: async (actor, target) => {
          const check = async () => {
            const current = await host.resolveActor();
            if (
              !current ||
              current.ownerId !== actor.ownerId ||
              current.userId !== actor.userId ||
              current.tenantId !== actor.tenantId
            )
              throw new Error('terminal_account_denied');
            if (target.sessionId) {
              const session = await host.session(actor, target.sessionId);
              if (!session || session.ownerId !== actor.userId || session.lifecycle !== 'open')
                throw new UserTerminalError(
                  'terminal_session_denied',
                  '当前会话不可访问或已归档，无法打开终端。',
                  403
                );
            }
            if (target.projectId) {
              const project = await host.project(actor, target.projectId);
              if (project.lifecycle !== 'active')
                throw new UserTerminalError(
                  'terminal_project_archived',
                  '请先恢复项目，再打开终端。',
                  403
                );
            }
          };
          await check();
          // Imported/unbound projects are still valid contexts for a personal shell.
          // Only an explicit host folder binding grants a project startup directory.
          const bound =
            target.projectId && (await host.project(actor, target.projectId)).localFolder;
          let folder: Awaited<ReturnType<typeof host.folder>>;
          if (bound) {
            try {
              folder = await host.folder(actor, target.projectId!);
            } catch {
              throw new UserTerminalError(
                'terminal_directory_unavailable',
                '项目关联的本地文件夹不可访问，请在项目中检查文件夹关联。',
                403
              );
            }
            if (!folder)
              throw new UserTerminalError(
                'terminal_directory_unavailable',
                '当前宿主无法访问项目文件夹。',
                503
              );
          }
          return {
            ...target,
            directory: folder?.path ?? host.homeDirectory ?? homedir(),
            validate: async () => {
              await check();
              await folder?.validate();
            }
          };
        }
      });
    },
    routes(app, context, actor) {
      registerUserTerminalRoutes(app, () => context.get('userTerminals'), actor);
    }
  } satisfies PersonalDesktopService
};
