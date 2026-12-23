import { expect, it, vi } from 'vitest';
import { configSchema } from '@keeco/config';
import { buildApp } from '../apps/api/src/app.js';

vi.mock('@keeco/plugins/composition/bindings/web.skills', () => ({ default: [] }));
vi.mock('@keeco/plugins/composition/bindings/web.skill-hub', () => ({ default: [] }));
vi.mock('@keeco/plugins/composition/bindings/web.skill-publication', () => ({ default: [] }));
vi.mock('@keeco/plugins/composition/bindings/web.skill-source', () => ({ default: [] }));
vi.mock('@keeco/plugins/composition/bindings/web.public-network', () => ({ default: [] }));

it('boots the Web host without any skill hub contributions', async () => {
  const { app } = await buildApp(configSchema.parse({ logging: { level: 'silent' } }));
  try {
    expect((await app.inject({ url: '/api/v1/skills/hub/sources' })).statusCode).toBe(404);
  } finally {
    await app.close();
  }
});
