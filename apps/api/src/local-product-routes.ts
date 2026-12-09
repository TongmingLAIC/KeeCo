import type { FastifyInstance } from 'fastify';
import { defaultProfile } from '@keeco/branding';
import { profileDto } from './branding.js';
import { markUnavailableRoute } from './host-feature-availability.js';

export function registerLocalProductRoutes(
  app: FastifyInstance,
  options: {
    brandingAvailable?: boolean;
    cookieName: string;
    asrAvailable?: boolean;
    agentsAvailable?: boolean;
    creatorAvailable?: boolean;
    optimizationAvailable?: boolean;
  }
) {
  if (!options.brandingAvailable)
    app.get('/api/public/v1/branding', async () => profileDto(defaultProfile(new Date(0))));
  for (const [path, feature] of [
    ['/api/self/v1/agent-center/agents', 'agentCatalog'],
    ['/api/self/v1/asr-preference', 'asr'],
    ['/api/v1/session-commands', 'sessionAuthoring'],
    ['/api/v1/sessions/:sessionId/optimizations', 'sessionAuthoring']
  ] as const) {
    if (feature === 'asr' && options.asrAvailable) continue;
    if (feature === 'agentCatalog' && options.agentsAvailable) continue;
    if (path === '/api/v1/session-commands' && options.creatorAvailable) continue;
    if (path === '/api/v1/sessions/:sessionId/optimizations' && options.optimizationAvailable)
      continue;
    app.get(path, async (_request, reply) =>
      reply.code(501).send({
        error: { code: 'host_capability_unavailable', message: '此宿主尚未装配该能力。', feature }
      })
    );
    markUnavailableRoute(app, 'GET', path);
  }
}
