import { createHash, randomUUID } from 'node:crypto';
import { sessionPreviewFrameSchema, type SessionPreviewFrame } from '@keeco/contracts';
import type { RedisConnection } from '@keeco/redis';
import { SessionPreviewHub } from '@keeco/session';

/** Share only transient previews. Durable events and access checks remain in PostgreSQL. */
export class SharedSessionPreviewHub extends SessionPreviewHub {
  private send: ((frame: SessionPreviewFrame) => void) | undefined;

  override publish(frame: SessionPreviewFrame): void {
    super.publish(frame);
    this.send?.(frame);
  }

  async connect(
    connection: RedisConnection,
    database: { connectionString: string; schema: string },
    onError: () => void
  ): Promise<{ close(): Promise<void> }> {
    // Hostnames differ between the Docker network and the private LAN.
    const namespace = createHash('sha256')
      .update(JSON.stringify([new URL(database.connectionString).pathname, database.schema]))
      .digest('hex');
    const channel = `keeco:session-preview:${namespace}`;
    const origin = randomUUID();
    const subscriber = connection.client.duplicate({ disableOfflineQueue: true });
    subscriber.on('error', onError);
    try {
      await subscriber.connect();
      await subscriber.subscribe(channel, (message) => {
        try {
          const envelope: unknown = JSON.parse(message);
          if (typeof envelope !== 'object' || envelope === null || !('origin' in envelope)) return;
          if (envelope.origin === origin || !('frame' in envelope)) return;
          const parsed = sessionPreviewFrameSchema.safeParse(envelope.frame);
          if (parsed.success) super.publish(parsed.data); // Never relay received frames again.
        } catch {
          // Malformed transient traffic cannot break the durable stream.
        }
      });
    } catch (error) {
      subscriber.destroy();
      throw error;
    }
    this.send = (frame) => {
      if (!connection.isReady()) return; // Do not replay old previews after reconnection.
      void connection.client.publish(channel, JSON.stringify({ origin, frame })).catch(onError);
    };
    let closed = false;
    return {
      close: async () => {
        if (closed) return;
        closed = true;
        this.send = undefined;
        // Pub/sub has no pending writes to drain, even during a network outage.
        subscriber.destroy();
      }
    };
  }
}
