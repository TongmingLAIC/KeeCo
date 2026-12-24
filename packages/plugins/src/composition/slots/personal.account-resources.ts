import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccountConnections, OutboundCredentialPort } from '@keeco/identity';

export interface AccountResourceHost {
  requireActive(): void;
  links: AccountConnections;
  credentials: OutboundCredentialPort;
  actor(request: FastifyRequest): { ownerId?: string } | null;
  fetchImpl?: typeof fetch;
}

export type AccountResourceRegistration = (app: FastifyInstance, deps: AccountResourceHost) => void;
