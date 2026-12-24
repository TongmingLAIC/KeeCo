import { mountHostRoutes } from '../../../composition/host-routes.js';
import type { AccountResourceRegistration } from '../../../composition/slots/personal.account-resources.js';
import { RouteError } from '@keeco/contracts/host-route';
import {
  accountResourceRoute,
  requestAccountResource,
  type AccountResourceRouteContext
} from '../flow/index.js';

export const register: AccountResourceRegistration = (app, deps) => {
  mountHostRoutes(app, [accountResourceRoute], {
    context(request): AccountResourceRouteContext {
      const owner = async () => deps.actor(request)?.ownerId ?? null;
      if (!deps.actor(request)?.ownerId)
        throw new RouteError(401, 'unauthenticated', '没有有效会话');
      deps.requireActive();
      return { request: (command) => requestAccountResource({ ...deps, owner }, command) };
    },
    invalid: () => new RouteError(400, 'invalid_resource_request', '资源请求格式无效。'),
    failure(error) {
      throw error;
    },
    refusal: (error) => ({ error: { code: error.code, message: error.message } })
  });
};
