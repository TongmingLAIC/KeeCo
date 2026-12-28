import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { webLoginProviders } from './composition/web/request-policy.js';
import type { IdentityService } from '@keeco/identity';

/** Unsupported account providers and mail-based authentication report availability honestly. */
export interface OAuthAuthRouteOptions {
  pool: Pool;
  identity: IdentityService | null;
}

export function registerOAuthAuthRoutes(
  app: FastifyInstance,
  options: OAuthAuthRouteOptions
): void {
  void options;

  // Providers without a scoped account adapter cannot mint application sessions.
  for (const { provider, mode } of webLoginProviders) {
    if (mode !== 'unavailable') continue;
    app.get(`/api/center/v1/auth/${provider}/config`, async () => ({ enabled: false }));
    const unavailable = async (request: FastifyRequest, reply: FastifyReply) =>
      reply.code(503).send({
        error: {
          code: 'account_provider_unavailable',
          message: '该登录方式尚未接入账号认证。',
          requestId: request.id
        }
      });
    app.get(`/api/center/v1/auth/${provider}/authorize`, unavailable);
    app.post(`/api/center/v1/auth/${provider}/callback`, unavailable);
  }

  // ---- email OTP: honest unavailability until SMTP is composed ----
  // ---- email OTP: honest unavailability until SMTP is composed ----
  app.post('/api/center/v1/auth/email-otp/send', async (_request, reply) => {
    return reply.code(503).send({
      error: {
        code: 'email_otp_unavailable',
        message: '邮箱验证码登录需要 SMTP 适配器，当前部署未组合该适配器。',
        requestId: _request.id
      }
    });
  });

  app.post('/api/center/v1/auth/email-otp/verify', async (_request, reply) => {
    return reply.code(503).send({
      error: {
        code: 'email_otp_unavailable',
        message: '邮箱验证码登录需要 SMTP 适配器，当前部署未组合该适配器。',
        requestId: _request.id
      }
    });
  });

  // ---- forgot-password: honest unavailability until SMTP is composed ----
  app.post('/api/center/v1/auth/forgot-password', async (_request, reply) => {
    return reply.code(503).send({
      error: {
        code: 'password_reset_unavailable',
        message: '密码重置需要 SMTP 适配器，当前部署未组合该适配器。',
        requestId: _request.id
      }
    });
  });
}
