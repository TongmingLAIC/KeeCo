import type { InteractionIdentityDirectory } from './interaction-compose.js';
import { z } from 'zod';
import { sameOrigin } from './management-credentials.js';
import type { FastifyInstance } from 'fastify';
import type { ProviderCapabilities } from '@keeco/interaction-contracts';
import {
  classifyDriver,
  classifyOsAuthorization,
  classifyReachability,
  type KeeCoComputerGrant
} from './interaction-availability.js';

/** The config-pinned driver facts; no secret material, only digests/paths. */
export interface ComputerUseDriverConfig {
  readonly driverBinary: string;
  readonly driverVersion: string;
  readonly driverSha256: string;
  readonly driverSocket?: string | null;
}

/**
 * Structural slice of the computer-use plugin bundle
 * (`@keeco/plugins/computer-use`) the route consumes — describeSnapshot() is
 * the LIVE capability probe; tests inject a stub without composing a plugin.
 */
export interface ComputerUseStatusPlugin {
  describeSnapshot(): Promise<{ at: number; value: ProviderCapabilities }>;
}

export type InteractionComputerUseStatusOptions = (
  | { localDirectory: InteractionIdentityDirectory; authorize?: never }
  | {
      localDirectory?: never;
      authorize: (user: { id: string; tenantId: string }) => Promise<boolean>;
    }
) & {
  /** The parsed computerUse config section; null = not configured. */
  readonly computerUse: ComputerUseDriverConfig | null;
  /** Boot verification failure (already resolved in app.ts); null = verified. */
  readonly driverFailure: string | null;
  /** The composed plugin, or null when the family stayed absent. */
  readonly plugin: ComputerUseStatusPlugin | null;
  /** Human-readable composition blockers beyond the driver (plane absence). */
  readonly composeBlockers: readonly string[];
  /**
   * Account KeeCo grant for computer use. Absent or a thrown read is unknown,
   * never an implied grant.
   */
  readonly setting?: {
    read(accountId: string): Promise<{ enabled: boolean; revision: number }>;
    set(
      accountId: string,
      enabled: boolean,
      revision: number
    ): Promise<{ enabled: boolean; revision: number }>;
  };
  readonly keecoAuthorization?: (accountId: string) => Promise<KeeCoComputerGrant>;
};

export function registerInteractionComputerUseStatusRoute(
  app: FastifyInstance,
  options: InteractionComputerUseStatusOptions
) {
  const resolve = async (request: import('fastify').FastifyRequest) => {
    if (options.localDirectory) {
      const actor = request.localActor;
      if (
        !actor ||
        options.localDirectory.kind !== 'local-owner' ||
        (await options.localDirectory.subjectOfUser(actor.userId)) !== actor.ownerId
      )
        return null;
      const owner = await options.localDirectory.ownerContextOfSubject(actor.ownerId);
      if (owner?.userId !== actor.userId || owner.tenantId !== actor.tenantId) return null;
      return { accountId: actor.ownerId, user: { id: actor.userId, tenantId: actor.tenantId } };
    }
    return request.sessionPrincipal;
  };
  if (options.setting)
    app.post('/api/v1/interactions/computer-use/enabled', async (request, reply) => {
      const principal = await resolve(request);
      if (
        !principal?.accountId ||
        !sameOrigin(request) ||
        (options.authorize &&
          !(await options.authorize({ id: principal.user.id, tenantId: principal.user.tenantId })))
      )
        return reply.code(403).send({ error: { code: 'computer_account_required' } });
      const input = z
        .strictObject({ enabled: z.boolean(), revision: z.number().int().nonnegative() })
        .safeParse(request.body);
      if (!input.success)
        return reply.code(400).send({ error: { code: 'invalid_computer_setting' } });
      try {
        return await options.setting!.set(
          principal.accountId,
          input.data.enabled,
          input.data.revision
        );
      } catch {
        return reply.code(409).send({ error: { code: 'computer_setting_unavailable' } });
      }
    });
  app.get('/api/v1/interactions/computer-use/status', async (request, reply) => {
    const principal = await resolve(request);
    if (!principal?.accountId)
      return reply.code(403).send({
        error: {
          code: 'account_resolution_required',
          message: '会话未能解析到权威账号（accountId）。'
        }
      });
    if (
      options.authorize &&
      !(await options.authorize({ id: principal.user.id, tenantId: principal.user.tenantId }))
    )
      return reply.code(403).send({
        error: {
          code: 'permission_required',
          message: '需要 sandbox.read 权限查看 Computer Use 状态。'
        }
      });

    // LIVE probe: describeSnapshot() runs the driver's read-only check_permissions
    // (the provider caches 5s). A probe failure is an honest field, never a
    // fake capability list — the same posture the provider itself encodes.
    let capabilities: ProviderCapabilities | null = null;
    let probedAt: string | null = null;
    let probeError: string | null = null;
    if (options.plugin) {
      try {
        const snapshot = await options.plugin.describeSnapshot();
        probedAt = new Date(snapshot.at).toISOString();
        capabilities = snapshot.value;
      } catch (error) {
        probeError = error instanceof Error ? error.message : String(error);
      }
    }
    let keecoAuthorization: KeeCoComputerGrant = 'unknown';
    const setting = await options.setting?.read(principal.accountId).catch(() => undefined);
    if (setting) keecoAuthorization = setting.enabled ? 'granted' : 'denied';
    else if (options.keecoAuthorization) {
      try {
        keecoAuthorization = await options.keecoAuthorization(principal.accountId);
      } catch {
        keecoAuthorization = 'unknown';
      }
    }
    return reply.code(200).send({
      ...(setting ? { setting } : {}),
      configured: options.computerUse !== null,
      driver:
        options.computerUse === null
          ? null
          : {
              binaryPath: options.localDirectory ? 'KeeCo' : options.computerUse.driverBinary,
              version: options.computerUse.driverVersion,
              sha256: options.computerUse.driverSha256,
              verified: options.driverFailure === null,
              failure: options.driverFailure
            },
      composed: options.plugin !== null,
      permissionHost:
        options.computerUse?.driverSocket && process.platform === 'darwin'
          ? { name: 'KeeComputerUse', settingsUrl: 'keeco-computer-use://permissions' }
          : null,
      ...(options.plugin === null && options.computerUse !== null
        ? { composeBlockers: [...options.composeBlockers] }
        : {}),
      capabilities,
      probedAt,
      probeError,
      gates: {
        driver: classifyDriver({
          configured: options.computerUse !== null,
          verified: options.computerUse !== null && options.driverFailure === null
        }),
        reachability: classifyReachability({
          probeError,
          capabilities:
            options.driverFailure === null && options.plugin !== null ? capabilities : null
        }),
        keecoAuthorization,
        osAuthorization: classifyOsAuthorization(
          options.driverFailure === null && options.plugin !== null && !probeError
            ? capabilities?.permissionStates
            : null
        )
      }
    });
  });
}
