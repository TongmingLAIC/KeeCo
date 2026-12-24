import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { StorageEngine } from '@keeco/storage';

export interface NotificationSink {
  create(message: {
    tenantId: string;
    userId: string;
    sourceKey?: string;
    title: string;
    body: string;
    level: string;
    actionLabel: string;
    actionRoute: string;
  }): Promise<unknown>;
}

export interface NotificationDelivery extends NotificationSink {
  markRead(
    tenantId: string,
    userId: string,
    id: string
  ): Promise<{
    id: string;
    readAt: Date | null;
    updatedAt: Date;
  }>;
  routes(
    app: FastifyInstance,
    host: {
      resolveActor(request: FastifyRequest): { tenantId: string; userId: string } | null;
      withReadPolicy<T>(
        request: FastifyRequest,
        capability: string,
        action: () => Promise<T>
      ): Promise<T>;
      hasPushAccountSession(request: FastifyRequest): boolean;
    }
  ): void;
}

export type NotificationDeliveryProvider = (engine: StorageEngine) => NotificationDelivery;
