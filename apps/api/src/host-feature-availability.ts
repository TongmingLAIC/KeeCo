import type { FastifyInstance, HTTPMethods } from 'fastify';

/** Each client-gated host facility and the route that exists exactly when it is mounted. */
const HOST_FEATURES: readonly { feature: string; method: HTTPMethods; url: string }[] = [
  { feature: 'accountLoginMethods', method: 'GET', url: '/api/v1/account/login-methods' },
  { feature: 'agentCatalog', method: 'GET', url: '/api/self/v1/agent-center/agents' },
  { feature: 'asr', method: 'GET', url: '/api/self/v1/asr-preference' },
  { feature: 'communityModelHub', method: 'GET', url: '/api/v1/model-hub' },
  {
    feature: 'enterpriseDeviceApproval',
    method: 'POST',
    url: '/api/v1/device-access/authorization/start'
  },
  { feature: 'externalAgents', method: 'GET', url: '/api/v1/external-agents' },
  { feature: 'knowledge', method: 'POST', url: '/api/v1/knowledge/query' },
  { feature: 'lanSessions', method: 'POST', url: '/api/v1/connectors/devices/lan/sessions-list' },
  { feature: 'localPerformance', method: 'GET', url: '/api/v1/system/local-performance' },
  { feature: 'loginPresence', method: 'POST', url: '/api/v1/account/devices/presence' },
  { feature: 'matterHistory', method: 'GET', url: '/api/self/v1/matters' },
  { feature: 'personalContacts', method: 'GET', url: '/api/v1/personal-contacts' },
  { feature: 'sessionAuthoring', method: 'GET', url: '/api/v1/session-commands' },
  { feature: 'sessionRecommendations', method: 'GET', url: '/api/v1/session-recommendations' },
  { feature: 'whiteboards', method: 'GET', url: '/api/v1/whiteboards/capabilities' },
  { feature: 'workflowCatalog', method: 'POST', url: '/api/v1/workflows' }
];

const placeholders = new WeakMap<FastifyInstance, Set<string>>();

/** Records a route that only answers host_capability_unavailable. */
export function markUnavailableRoute(app: FastifyInstance, method: HTTPMethods, url: string) {
  const marked = placeholders.get(app) ?? new Set<string>();
  marked.add(`${method} ${url}`);
  placeholders.set(app, marked);
}

/** Mounted host facilities, independent of a user's resource permissions. */
export function unavailableHostFeatures(app: FastifyInstance): string[] {
  const marked = placeholders.get(app);
  return HOST_FEATURES.filter(
    ({ method, url }) => !app.hasRoute({ method, url }) || marked?.has(`${method} ${url}`)
  ).map(({ feature }) => feature);
}
