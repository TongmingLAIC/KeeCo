import Fastify from 'fastify';
import { expect, it } from 'vitest';
import {
  markUnavailableRoute,
  unavailableHostFeatures
} from '../apps/api/src/host-feature-availability.js';

it('reports only mounted host facilities, without inferring them from the database or account', async () => {
  const app = Fastify();
  try {
    app.get('/api/v1/external-agents', async () => ({ agents: [] }));
    app.get('/api/v1/whiteboards/capabilities', async () => ({ available: false }));
    app.get('/api/v1/model-hub', async () => ({}));
    app.get('/api/self/v1/asr-preference', async () => ({}));
    markUnavailableRoute(app, 'GET', '/api/self/v1/asr-preference');
    await app.ready();
    const unavailable = unavailableHostFeatures(app);
    expect(unavailable).toContain('asr');
    expect(unavailable).toContain('knowledge');
    expect(unavailable).not.toContain('externalAgents');
    expect(unavailable).not.toContain('whiteboards');
    expect(unavailable).not.toContain('communityModelHub');
  } finally {
    await app.close();
  }
});
