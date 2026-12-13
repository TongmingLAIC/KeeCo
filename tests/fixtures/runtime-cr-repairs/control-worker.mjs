// Independent process, real lifecycle coordinator + PG commit boundary.
import { createPool, postgresEngine } from '@keeco/storage';
import { LifecycleCoordinator } from '@keeco/harness';
import { SqlControlGate } from '@keeco/plugin-platform';
const once = () => new Promise((resolve) => process.once('message', resolve));
const input = await once();
const pool = createPool(input.database, () => {});
const gate = new SqlControlGate({
  engine: postgresEngine(pool, { detached: true }),
  ownerId: input.owner,
  fence: input.owner,
  actor: input.owner
});
const lifecycle = new LifecycleCoordinator(gate);
try {
  await lifecycle.run(
    {
      installationId: input.installationId,
      kind: 'configure',
      expectedControlVersion: input.version,
      idempotencyKey: input.owner,
      operationId: input.owner
    },
    async (context) => {
      context.acquire('candidate', async () =>
        process.send({ type: 'released', pid: process.pid })
      );
      await context.enter('prepare');
      process.send({ type: 'prepared', pid: process.pid });
      await once();
      const outcome = {
        kind: 'applied',
        operationId: context.operationId,
        effectiveVersion: input.publication,
        effectivePublicationId: input.publication
      };
      await context.commit(outcome, {
        revisionId: input.revisionId,
        desiredState: 'enabled',
        instance: {
          publicationId: input.publication,
          generationId: input.owner,
          role: 'api',
          ownerId: input.owner,
          ownerFence: input.owner,
          scopeDescription: 'tenant:t'
        }
      });
      process.send({ type: 'switched', pid: process.pid });
      return outcome;
    }
  );
  process.send({ type: 'done', pid: process.pid });
} catch (error) {
  process.send({ type: 'failed', code: error.fact?.code ?? error.message, pid: process.pid });
} finally {
  await pool.end();
  process.disconnect();
}
