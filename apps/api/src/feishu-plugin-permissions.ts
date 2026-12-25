import type { CollaborationPermissions } from '@keeco/plugins/composition/bindings/collaboration.bridge';
import type { FastifyInstance } from 'fastify';
import { collaborationBridge } from './collaboration-bridge.js';
import { readFeishuChannelResponse } from './feishu-channel-delivery-authority.js';
import { sameOrigin } from './management-credentials.js';

export function registerFeishuPermissionRoutes(
  app: FastifyInstance,
  options: Omit<CollaborationPermissions, 'sameOrigin' | 'response'>
) {
  collaborationBridge()?.permissions(app, {
    ...options,
    sameOrigin,
    response: readFeishuChannelResponse
  });
}
