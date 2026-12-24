import type { CollaborationPermissions } from '@keeco/plugins/composition/bindings/collaboration.bridge';
import type { FastifyInstance } from 'fastify';
import { collaborationBridge } from './collaboration-bridge.js';
import { readFeishuChannelResponse } from './feishu-channel-delivery-authority.js';
import { sameOrigin } from './management-credentials.js';
import { registerFeishuTodoSync, type BackgroundTodos, type OwnTodos } from './feishu-todo-sync.js';

type Options = Omit<CollaborationPermissions, 'sameOrigin' | 'sync' | 'response'> & {
  backgroundTodos?: BackgroundTodos;
  todos?: OwnTodos;
};
export function registerFeishuPermissionRoutes(app: FastifyInstance, o: Options) {
  collaborationBridge()?.permissions(app, {
    ...o,
    sameOrigin,
    response: readFeishuChannelResponse,
    sync: (access) => registerFeishuTodoSync(app, { ...o, ...access })
  });
}
