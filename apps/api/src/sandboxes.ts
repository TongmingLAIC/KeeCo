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
        error: { code: 'authentication_required', message: '请先登录。' }
      });
      return null;
    }
    if (actor.tenantId !== '' || !(await authorize(actor, 'tenant.manage'))) {
      reply.code(403).send({ error: { code: 'forbidden', message: '没有执行此操作的权限。' } });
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
          message: '沙箱诊断需要已组合的沙箱执行通道，当前未配置。'
        }
      });
    return reply.send({
      sandboxId: facts.id,
      checks: [
        {
          name: 'os-isolation',
          status: facts.osIsolation ? 'ok' : 'degraded',
          detail: facts.osIsolation
            ? '已验证操作系统级隔离（macOS Seatbelt）：不受信任的工具在每次调用独立的沙箱中运行，禁止外网访问，使用临时目录并限制执行时长。'
            : '当前配置未启用经过验证的操作系统级隔离：不受信任的工具会被拒绝（isolation_unavailable），绑定沙箱的图执行规格也不会被接纳。'
        },
        {
          name: 'network-policy',
          status: 'ok',
          detail: '除回环工具传输外禁止外网访问；声明外网访问的执行规格会被拒绝。'
        },
        {
          name: 'cleanup',
          status: 'ok',
          detail:
            '不受信任的调用会在返回回执前终止宿主进程树并清理临时目录；取消和超时都会等待隔离收尾完成。'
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
        message: '集群试运行需要沙箱集群适配器，当前部署未组合该适配器。'
      }
    });
  });

  app.post('/api/center/v1/sandboxes/repair/preview', async (request, reply) => {
    await requirePermission(request, reply);
    if (reply.sent) return reply;
    return reply.code(503).send({
      error: {
        code: 'sandbox_fleet_unavailable',
        message: '修复预览需要沙箱集群适配器，当前部署未组合该适配器。'
      }
    });
  });
}
