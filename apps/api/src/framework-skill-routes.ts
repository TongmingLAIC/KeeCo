import { StandardPluginError } from '@keeco/plugin-platform';
import { IntegrationFailure } from '@keeco/plugins/composition/libraries/skills/snapshots';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { LocalActor } from './app-core.js';
import type { FrameworkSkills } from './framework-skills.js';

export function registerFrameworkSkillRoutes(
  app: FastifyInstance,
  skills: FrameworkSkills | undefined
) {
  const root = '/api/v1/standard-plugins/frameworks';
  if (!skills) {
    for (const path of [root, root + '/links'])
      app.get(path, (request, reply) =>
        request.localActor
          ? []
          : reply.code(401).send({ error: { code: 'authentication_required' } })
      );
    return;
  }
  const route = (
    method: 'GET' | 'POST',
    path: string,
    run: (owner: LocalActor, request: FastifyRequest) => Promise<unknown> | unknown
  ) =>
    app.route({
      method,
      url: root + path,
      handler: async (request, reply) => {
        const owner = request.localActor;
        if (!owner) return reply.code(401).send({ error: { code: 'authentication_required' } });
        try {
          return await run(owner, request);
        } catch (error) {
          if (error instanceof IntegrationFailure)
            return reply
              .code(error.status)
              .send({ error: { code: 'framework_integration_failed', message: error.message } });
          if (error instanceof z.ZodError)
            return reply.code(400).send({ error: { code: 'invalid_request' } });
          if (error instanceof StandardPluginError) {
            const status =
              error.code === 'unauthorized'
                ? 403
                : error.code === 'invalid_package'
                  ? 400
                  : error.code === 'not_found'
                    ? 404
                    : error.code === 'owner_unavailable'
                      ? 503
                      : 409;
            return reply.code(status).send({ error: { code: error.code } });
          }
          throw error;
        }
      }
    });
  const target = z.strictObject({
    framework: z.string().min(1).max(64),
    projectId: z.uuid().optional()
  });
  const source = target.extend({ key: z.string().regex(/^[a-f0-9]{64}$/) });
  route('GET', '', () => skills.targets);
  route('GET', '/links', (owner) => skills.links(owner));
  route('POST', '/links/remove', (owner, req) => {
    const { key } = z.strictObject({ key: z.string().regex(/^[a-f0-9]{64}$/) }).parse(req.body);
    return skills.unlinkRecorded(owner, key);
  });
  route('POST', '/project', (owner, req) => {
    z.strictObject({}).parse(req.body);
    return skills.pick(owner);
  });
  route('POST', '/scan', (owner, req) => {
    const t = target.parse(req.body);
    return skills.scan(owner, t.framework, t.projectId);
  });
  route('POST', '/previous-links', (owner, req) => {
    const t = target.parse(req.body);
    return skills.previousLinks(owner, t.framework, t.projectId);
  });
  route('POST', '/previous-links/remove', (owner, req) => {
    const t = source.parse(req.body);
    return skills.removePrevious(owner, t.framework, t.key, t.projectId);
  });
  route('POST', '/import', (owner, req) => {
    const t = source.parse(req.body);
    return skills.import(owner, t.framework, t.key, t.projectId);
  });
  route('GET', '/origin/:id', async (owner, req) => ({
    origin: await skills.origin(owner, z.strictObject({ id: z.uuid() }).parse(req.params).id)
  }));
  route('POST', '/authored/link', (owner, req) => {
    const t = target
      .extend({
        skillId: z.uuid(),
        revisionId: z.uuid(),
        action: z.enum(['status', 'install', 'remove'])
      })
      .parse(req.body);
    return skills.linkAuthored(owner, t.framework, t.skillId, t.revisionId, t.action, t.projectId);
  });
  route('POST', '/link', (owner, req) => {
    const t = target
      .extend({
        packageId: z.uuid(),
        component: z.string().min(1).max(200),
        action: z.enum(['status', 'install', 'remove'])
      })
      .parse(req.body);
    return skills.link(owner, t.framework, t.packageId, t.component, t.action, t.projectId);
  });
}
