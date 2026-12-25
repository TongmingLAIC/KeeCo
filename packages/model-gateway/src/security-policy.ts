import type { Pool } from 'pg';
import { z } from 'zod';
import { utf8ByteLength } from '@keeco/contracts/utf8';
import { applyModelServicePolicy } from './model-service-policy.js';

// Match the edge proxy ceiling, leaving room for long-context JSON and media.
export const DEFAULT_GATEWAY_MAX_BODY_BYTES = 128 * 1024 * 1024;

const rule = z.strictObject({
  name: z.string().min(1).max(200),
  pattern: z.string().min(1).max(1000),
  kind: z.enum(['contains', 'exact'])
});
const policyFields = z.strictObject({
  systemPrompt: z.string().max(65536).default(''),
  allowTools: z.boolean().default(true),
  dlpEnabled: z.boolean().default(false),
  wafEnabled: z.boolean().default(false),
  maxBodyBytes: z
    .number()
    .int()
    .min(0)
    .max(DEFAULT_GATEWAY_MAX_BODY_BYTES)
    .default(DEFAULT_GATEWAY_MAX_BODY_BYTES),
  clientMtlsRequired: z.boolean().default(false),
  dlpRules: z.array(rule).max(100).default([]),
  wafRules: z.array(rule).max(100).default([]),
  /** Model services members of the tenant may not use, by service id. */
  disabledModelServices: z
    .array(z.string().regex(/^Model\/[a-z0-9-]+\/[a-z0-9-]+$/))
    .max(500)
    .default([])
});
export const gatewaySecurityPolicySchema = policyFields.superRefine((policy, context) => {
  if (policy.dlpEnabled && !policy.dlpRules.length)
    context.addIssue({
      code: 'custom',
      path: ['dlpRules'],
      message: 'Enabling DLP requires at least one supported rule'
    });
  if (policy.wafEnabled && !policy.wafRules.length)
    context.addIssue({
      code: 'custom',
      path: ['wafRules'],
      message: 'Enabling WAF requires at least one supported rule'
    });
});
export type GatewaySecurityPolicy = z.infer<typeof gatewaySecurityPolicySchema>;

export class GatewaySecurityPolicyService {
  constructor(private readonly pool: Pool) {}

  async get(tenantId: string): Promise<GatewaySecurityPolicy & { tenantId: string }> {
    const result = await this.pool.query<{ policy: unknown }>(
      'SELECT policy FROM gateway_security_policies WHERE tenant_id = $1',
      [tenantId]
    );
    return { tenantId, ...gatewaySecurityPolicySchema.parse(result.rows[0]?.policy ?? {}) };
  }

  async update(tenantId: string, userId: string, input: unknown) {
    const parsed = policyFields.partial().parse(input);
    const patch = Object.fromEntries(
      Object.entries(parsed).filter(([key]) => Object.hasOwn(input as object, key))
    );
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `gateway-policy:${tenantId}`
      ]);
      const current = await client.query<{ policy: object }>(
        'SELECT policy FROM gateway_security_policies WHERE tenant_id=$1',
        [tenantId]
      );
      const policy = gatewaySecurityPolicySchema.parse({ ...current.rows[0]?.policy, ...patch });
      await client.query(
        `INSERT INTO gateway_security_policies (tenant_id,policy,updated_by) VALUES ($1,$2,$3)
        ON CONFLICT (tenant_id) DO UPDATE SET policy=excluded.policy,updated_by=excluded.updated_by,updated_at=now()`,
        [tenantId, JSON.stringify(policy), userId]
      );
      await client.query('COMMIT');
      applyModelServicePolicy(tenantId, policy);
      return { tenantId, ...policy };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}

export function securityPolicyRefusal(
  policy: GatewaySecurityPolicy,
  input: {
    body: unknown;
    mtls: boolean;
    output?: string;
  }
): string | null {
  let serializedBody: string | undefined;
  if (input.output === undefined) {
    if (policy.clientMtlsRequired && !input.mtls) return 'client_mtls_required';
    serializedBody = JSON.stringify(input.body) ?? '';
    if (utf8ByteLength(serializedBody) > (policy.maxBodyBytes || DEFAULT_GATEWAY_MAX_BODY_BYTES))
      return 'body_too_large';
    if (
      !policy.allowTools &&
      typeof input.body === 'object' &&
      input.body !== null &&
      'tools' in input.body &&
      Array.isArray(input.body.tools) &&
      input.body.tools.length
    )
      return 'tools_forbidden';
  }
  const rules = [
    ...(policy.dlpEnabled ? policy.dlpRules : []),
    ...(policy.wafEnabled && input.output === undefined ? policy.wafRules : [])
  ];
  if (!rules.length) return null;
  const text = input.output ?? serializedBody ?? JSON.stringify(input.body) ?? '';
  return rules.some((item) =>
    item.kind === 'exact' ? text === item.pattern : text.includes(item.pattern)
  )
    ? 'security_rule_denied'
    : null;
}
