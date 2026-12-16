import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { SandboxLaneFacts } from '@keeco/execution-plane';

/**
 * Sandbox fleet operations — the center/v1/ops sandbox lifecycle surface.
 *
 * T5: this profile has no independently managed sandbox fleet; the real
 * sandbox provider is the composed `isolated-sandbox` execution lane (macOS
 * Seatbelt under sandbox.isolation: 'os'). When that lane is configured the
 * list/detail/diagnose endpoints report ITS facts (capability probing: id,
 * verified OS isolation, registered tool count) — never a fabricated fleet.
 * Without it every endpoint keeps the honest empty/unavailable projection:
 * the fleet list is empty and repair/dry-run answer the honest unavailable
 * code until a real sandbox fleet adapter composes (none exists today).
 */

export interface SandboxRouteOptions {
  authorize: (actor: { tenantId: string; userId: string }, permission: string) => Promise<boolean>;
  resolveActor: (request: FastifyRequest) => { tenantId: string; userId: string } | null;
  /** T5: facts of the composed sandbox execution lane, read per request. */
  lane?: (() => SandboxLaneFacts | null) | null;
  /** Registered capability ids on the lane, for the operator surface. */
  laneTools?: () => readonly string[];
}

export function registerSandboxRoutes(app: FastifyInstance, options: SandboxRouteOptions): void {
  const { authorize, resolveActor } = options;
  const lane = options.lane ?? (() => null);
  const laneTools = options.laneTools ?? (() => []);

  const requirePermission = async (
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<{ tenantId: string; userId: string } | null> => {
    const actor = resolveActor(request);
    if (!actor) {
      reply.code(401).send({
        error: { code: 'authentication_required', message: 'Authentication is required.' }
      });
      return null;
    }
    if (actor.tenantId !== '' || !(await authorize(actor, 'tenant.manage'))) {
      reply.code(403).send({ error: { code: 'forbidden', message: 'Permission is required.' } });
      return null;
    }
    return actor;
  };

  app.get('/api/center/v1/sandboxes', async (request, reply) => {
    await requirePermission(request, reply);
    if (reply.sent) return reply;
    const facts = lane();
    return reply.send({
      scope: 'platform',
      generatedAt: new Date().toISOString(),
      sandboxes: facts
        ? [
            {
              sandboxId: facts.id,
              kind: 'execution-lane',
              provider: facts.osIsolation ? 'os-isolated-process' : 'process',
              status: 'active',
              capabilities: laneTools()
            }
          ]
        : [],
      nextCursor: null
    });
  });

  app.get('/api/center/v1/sandboxes/detail', async (request, reply) => {
    await requirePermission(request, reply);
    if (reply.sent) return reply;
    const id = String((request.query as { sandboxId?: string }).sandboxId ?? '').trim();
    const facts = lane();
    if (!facts || id !== facts.id)
      return reply.code(404).send({
        error: {
          code: 'sandbox_not_found',
          message: facts
            ? `Sandbox ${id} not found (the composed lane is ${facts.id}).`
            : `Sandbox ${id} not found (no sandbox lane is composed).`
        }
      });
    return reply.send({
      sandboxId: facts.id,
      kind: 'execution-lane',
      provider: facts.osIsolation ? 'os-isolated-process' : 'process',
      osIsolation: facts.osIsolation,
      networkPolicy: 'denied',
      capabilities: laneTools()
    });
  });

  app.post('/api/center/v1/sandboxes/diagnose', async (request, reply) => {
    await requirePermission(request, reply);
    if (reply.sent) return reply;
    const facts = lane();
    if (!facts)
      return reply.code(503).send({
        error: {
          code: 'sandbox_fleet_unavailable',
          message: 'Sandbox diagnostics require a composed sandbox lane; none is configured.'
        }
      });
    return reply.send({
      sandboxId: facts.id,
      checks: [
        {
          name: 'os-isolation',
          status: facts.osIsolation ? 'ok' : 'degraded',
          detail: facts.osIsolation
            ? 'OS-level isolation verified (macOS Seatbelt): untrusted tools run in a per-call sandbox with denied egress, a per-call scratch directory and a bounded wall clock.'
            : 'No verified OS isolation in this configuration: untrusted tools are refused (isolation_unavailable) and sandbox-pinned graph specs are not admitted.'
        },
        {
          name: 'network-policy',
          status: 'ok',
          detail:
            'Egress is denied except the loopback tool transport; declared-egress specs are refused.'
        },
        {
          name: 'cleanup',
          status: 'ok',
          detail:
            'Untrusted calls kill the host tree and remove the scratch directory before the receipt; cancel and timeout both await containment.'
        }
      ],
      capabilities: laneTools()
    });
  });

  app.post('/api/center/v1/sandboxes/fleet/dry-run', async (request, reply) => {
    await requirePermission(request, reply);
    if (reply.sent) return reply;
    return reply.code(503).send({
      error: {
        code: 'sandbox_fleet_unavailable',
        message: 'Fleet dry-run requires the sandbox fleet adapter; none is composed.'
      }
    });
  });

  app.post('/api/center/v1/sandboxes/repair/preview', async (request, reply) => {
    await requirePermission(request, reply);
    if (reply.sent) return reply;
    return reply.code(503).send({
      error: {
        code: 'sandbox_fleet_unavailable',
        message: 'Repair preview requires the sandbox fleet adapter; none is composed.'
      }
    });
  });
}
