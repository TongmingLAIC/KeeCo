import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Notification, NotificationService } from '@keeco/notification-service';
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

export interface NotificationDelivery
  extends NotificationSink, Pick<NotificationService, 'list' | 'markRead'> {
  create(message: Parameters<NotificationSink['create']>[0]): Promise<Notification>;
  routes(
    app: FastifyInstance,
    host: {
      resolveActor(request: FastifyRequest): { tenantId: string; userId: string } | null;
      hasPushAccountSession?(request: FastifyRequest): boolean;
    }
  ): void;
}

export type NotificationDeliveryProvider = (engine: StorageEngine) => NotificationDelivery;
