import { remoteCallSchema } from '@keeco/browser-use';
import type { OwnedAttachmentPort } from '@keeco/interaction-runtime';
/**
 * Remote node args/results broker (WP10 remote-provider slice) — the HTTP
 * companion to the node WebSocket link. Commands ride the WS wire contract
 * with an args DIGEST only; the payload itself is staged here control-plane
 * side, fetched by the node after its journal admits the operation, and the
 * execution payload (observation, tab list, receipt details…) is PUT back
 * here BEFORE the node settles the effect — so "settled ⇒ result available"
 * holds for every consumer.
 *
 * Auth is per-request: the same credential secret as the WS link, proved by
 * an HMAC over the canonical broker request material (method, path, body
 * digest, timestamp, nonce), verified through PairingAuthority.verifyDelegation.
 * The capabilities push is additionally scope-checked against the paired
 * claims — a node cannot register providers it was never paired for.
 *
 * Not a session (the node credential is not a user login), so like the WS
 * route this mounts outside the session guard. Nothing here settles
 * operations: settlement stays on the journal/receipt path. The raw-body
 * JSON parser is scoped to this plugin so the rest of the API keeps its own
 * parser and limits untouched.
 */

import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  BROKER_AUTH_WINDOW_MS,
  brokerRequestMaterial,
  type BrokerResultSink,
  type BrokerStaging,
  type NodeCapabilitiesCache,
  type NodeProviderReport,
  type PairingAuthority
} from '@keeco/interaction-node';

export const INTERACTION_NODE_BROKER_PREFIX = '/api/v1/interactions/node-broker';

/** Results carry bounded observations; capabilities pushes are small facts. */
const RESULTS_BODY_LIMIT = 9 << 20;
const CAPABILITIES_BODY_LIMIT = 64 << 10;

function sha256HexOf(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

const providerReportShape = (value: unknown): value is NodeProviderReport => {
  if (typeof value !== 'object' || value === null) return false;
  const report = value as Record<string, unknown>;
  return (
    typeof report.providerId === 'string' &&
    report.providerId.length > 0 &&
    typeof report.providerVersion === 'string' &&
    typeof report.available === 'boolean' &&
    (report.availabilityReason === undefined || typeof report.availabilityReason === 'string') &&
    (report.attachRefs === undefined || Array.isArray(report.attachRefs)) &&
    (report.modes === undefined || Array.isArray(report.modes))
  );
};

export interface InteractionNodeBrokerOptions {
  readonly authority: PairingAuthority;
  readonly staging: BrokerStaging;
  readonly results: BrokerResultSink;
  readonly capabilities: NodeCapabilitiesCache;
  readonly now?: () => number;
  readonly attachments?: OwnedAttachmentPort;
  readonly authorizeResourceUse?: (input: {
    subjectId: string;
    resourceId: string;
  }) => Promise<{ allowed: true } | { refused: { code: string } }>;
}

export function registerInteractionNodeBrokerRoute(
  app: FastifyInstance,
  options: InteractionNodeBrokerOptions
): void {
  const now = options.now ?? (() => Date.now());

  app.register(async (scope: FastifyInstance) => {
    // Raw-body capture for the per-request HMAC: the proof covers the exact
    // bytes sent, not a re-serialization of the parsed body. Scoped here so
    // the application-wide JSON parser stays as configured.
    const rawBodies = new WeakMap<object, string>();
    scope.addContentTypeParser(
      'application/json',
      { parseAs: 'string', bodyLimit: RESULTS_BODY_LIMIT },
      (request, body, done) => {
        rawBodies.set(request, body as string);
        try {
          done(null, JSON.parse(body as string));
        } catch {
          done(new Error('malformed json body'), undefined);
        }
      }
    );

    /** Credential proof over the canonical request material; fail closed. */
    const authenticate = (
      request: { method: string; url: string; headers: Record<string, unknown> },
      rawBody: string
    ):
      | { status: 'verified'; nodeId: string; providers: readonly string[] }
      | { status: 'refused' } => {
      const nodeId = String(request.headers['x-keeco-node'] ?? '');
      const timestamp = Number(request.headers['x-keeco-timestamp'] ?? Number.NaN);
      const nonce = String(request.headers['x-keeco-nonce'] ?? '');
      const proof = String(request.headers['x-keeco-proof'] ?? '');
      if (!nodeId || !Number.isFinite(timestamp) || !nonce || !proof) return { status: 'refused' };
      if (Math.abs(now() - timestamp) > BROKER_AUTH_WINDOW_MS) return { status: 'refused' };
      const path = request.url.split('?')[0] ?? request.url;
      const material = brokerRequestMaterial({
        method: request.method,
        path,
        bodySha256: sha256HexOf(rawBody),
        timestampMs: timestamp,
        nonce
      });
      const verified = options.authority.verifyDelegation({
        nodeId,
        material,
        proof,
        now: now()
      });
      if (verified.status !== 'verified') return { status: 'refused' };
      return { status: 'verified', nodeId, providers: verified.claims.providers };
    };

    scope.get(`${INTERACTION_NODE_BROKER_PREFIX}/args/:invocationId`, (request, reply) => {
      const auth = authenticate(request, '');
      if (auth.status === 'refused') {
        reply.code(401).send({ error: 'broker auth refused' });
        return;
      }
      if (
        options.staging.forNode(
          (request.params as { invocationId: string }).invocationId,
          auth.nodeId
        ) === null
      )
        return reply.code(403).send({ error: 'invocation belongs to another node or expired' });
      const digest = (request.query as { digest?: string }).digest ?? '';
      const staged = options.staging.take(
        (request.params as { invocationId: string }).invocationId,
        digest
      );
      if (staged.status === 'miss') {
        reply.code(404).send({ error: 'args not staged' });
        return;
      }
      if (staged.status === 'digest_conflict') {
        reply.code(409).send({ error: 'args digest conflict' });
        return;
      }
      reply.send({ args: staged.args });
    });

    scope.put(
      `${INTERACTION_NODE_BROKER_PREFIX}/results/:invocationId`,
      { bodyLimit: RESULTS_BODY_LIMIT },
      (request, reply) => {
        const raw = rawBodies.get(request) ?? '';
        const auth = authenticate(request, raw);
        if (auth.status === 'refused') {
          reply.code(401).send({ error: 'broker auth refused' });
          return;
        }
        if (
          options.staging.forNode(
            (request.params as { invocationId: string }).invocationId,
            auth.nodeId
          ) === null
        )
          return reply.code(403).send({ error: 'invocation belongs to another node or expired' });
        const body = request.body as { operationId?: unknown; result?: unknown } | undefined;
        if (typeof body !== 'object' || body === null || !('result' in body)) {
          reply.code(400).send({ error: 'result payload required' });
          return;
        }
        const operationId =
          typeof body.operationId === 'string' && body.operationId.length > 0
            ? body.operationId
            : undefined;
        const published = options.results.publish({
          invocationId: (request.params as { invocationId: string }).invocationId,
          ...(operationId !== undefined ? { operationId } : {}),
          result: body.result
        });
        if (published.status === 'conflict') {
          reply.code(409).send({ error: 'result already published with different payload' });
          return;
        }
        reply.code(204).send();
      }
    );

    scope.put(
      `${INTERACTION_NODE_BROKER_PREFIX}/attachments/:invocationId`,
      { bodyLimit: RESULTS_BODY_LIMIT },
      async (request, reply) => {
        const auth = authenticate(request, rawBodies.get(request) ?? '');
        if (auth.status !== 'verified')
          return reply.code(401).send({ error: 'broker auth refused' });
        const call = remoteCallSchema.safeParse(
          options.staging.forNode(
            (request.params as { invocationId: string }).invocationId,
            auth.nodeId
          )
        );
        if (
          !call.success ||
          !('tee' in call.data) ||
          !options.attachments ||
          !options.authorizeResourceUse
        )
          return reply.code(403).send({ error: 'attachment invocation unavailable' });
        const args = call.data;
        const invocationLive = () =>
          Date.parse(args.tee.deadline) > now() &&
          options.staging.forNode(
            (request.params as { invocationId: string }).invocationId,
            auth.nodeId
          ) !== null;
        if (!invocationLive())
          return reply.code(403).send({ error: 'attachment invocation expired' });
        const guard = await options.authorizeResourceUse({
          subjectId: args.tee.subjectId,
          resourceId: args.binding.resourceId
        });
        if ('refused' in guard) return reply.code(403).send({ error: 'resource use revoked' });
        const body = request.body as Record<string, unknown> | null;
        if (!body || typeof body !== 'object')
          return reply.code(400).send({ error: 'invalid transfer request' });
        if (body['op'] === 'open') {
          if (
            args.op !== 'upload' ||
            body['attachmentId'] !== args.input.attachmentId ||
            body['asSubjectId'] !== args.tee.subjectId
          )
            return reply.code(403).send({ error: 'attachment outside invocation scope' });
          const opened = await options.attachments.open({
            attachmentId: args.input.attachmentId,
            asSubjectId: args.tee.subjectId
          });
          if ('refused' in opened) return reply.send(opened);
          const publishGuard = await options.authorizeResourceUse({
            subjectId: args.tee.subjectId,
            resourceId: args.binding.resourceId
          });
          if ('refused' in publishGuard || !invocationLive())
            return reply.code(403).send({ error: 'resource use revoked or invocation expired' });
          if (opened.bytes.length > 6 * 1024 * 1024)
            return reply.code(413).send({ error: 'attachment exceeds 6 MiB' });
          return reply.send({ ...opened, bytes: Buffer.from(opened.bytes).toString('base64') });
        }
        if (
          body['op'] !== 'write' ||
          !['files', 'observe'].includes(args.op) ||
          body['ownerSubjectId'] !== args.tee.subjectId ||
          body['runId'] !== args.tee.runId
        )
          return reply.code(403).send({ error: 'attachment outside invocation scope' });
        if (
          typeof body['bytes'] !== 'string' ||
          typeof body['mimeType'] !== 'string' ||
          body['mimeType'].length > 200
        )
          return reply.code(400).send({ error: 'invalid attachment metadata' });
        const bytes = Buffer.from(body['bytes'], 'base64');
        const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
        if (
          bytes.length > 6 * 1024 * 1024 ||
          bytes.toString('base64') !== body['bytes'] ||
          bytes.length !== body['byteSize'] ||
          digest !== body['digest']
        )
          return reply.code(400).send({ error: 'attachment integrity or size mismatch' });
        const written = await options.attachments.write({
          ownerSubjectId: args.tee.subjectId,
          runId: args.tee.runId,
          mimeType: body['mimeType'],
          byteSize: bytes.length,
          digest,
          bytes
        });
        const publishGuard = await options.authorizeResourceUse({
          subjectId: args.tee.subjectId,
          resourceId: args.binding.resourceId
        });
        if ('refused' in publishGuard || !invocationLive())
          return reply.code(403).send({ error: 'resource use revoked or invocation expired' });
        return reply.send(written);
      }
    );

    scope.put(
      `${INTERACTION_NODE_BROKER_PREFIX}/capabilities`,
      { bodyLimit: CAPABILITIES_BODY_LIMIT },
      (request, reply) => {
        const raw = rawBodies.get(request) ?? '';
        const auth = authenticate(request, raw);
        if (auth.status === 'refused') {
          reply.code(401).send({ error: 'broker auth refused' });
          return;
        }
        const providers = (request.body as { providers?: unknown } | undefined)?.providers;
        if (!Array.isArray(providers) || providers.length === 0 || providers.length > 8) {
          reply.code(400).send({ error: 'providers array (1..8) required' });
          return;
        }
        if (!providers.every((report) => providerReportShape(report))) {
          reply.code(400).send({ error: 'provider report shape invalid' });
          return;
        }
        const published = options.capabilities.publish(
          auth.nodeId,
          { providers: providers as NodeProviderReport[] },
          { kinds: [], providers: auth.providers }
        );
        if (published.status === 'out_of_scope') {
          reply.code(403).send({ error: published.detail });
          return;
        }
        reply.code(204).send();
      }
    );
  });
}
