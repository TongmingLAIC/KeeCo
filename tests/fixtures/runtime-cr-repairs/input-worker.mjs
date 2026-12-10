import { createPool, postgresEngine } from '@keeco/storage';
import { HarnessBootstrap, AgentRunOrchestrator } from '@keeco/execution-plane';
import { PgRunLedgerPort, createSessionPersistencePlugin } from '@keeco/plugin-platform';
import { fixtureResolver, invocationFor } from '../dsh-run-path/helpers.ts';
const input = await new Promise((done) => {
  process.once('message', done);
  process.send({ type: 'ready', pid: process.pid });
});
const pool = createPool(input.database, () => {});
const bootstrap = new HarnessBootstrap({ role: 'api', ownerId: `input-worker:${process.pid}` });
const ledger = new PgRunLedgerPort(pool);
const orchestrator = new AgentRunOrchestrator({ bootstrap, ledger });
try {
  const plugin = createSessionPersistencePlugin({
    engine: postgresEngine(pool, { detached: true }),
    ownership: 'mapping-lease'
  });
  const generation = await bootstrap.mount({
    role: 'api',
    ownerId: `input-worker:${process.pid}`,
    publicationId: 'input-publication',
    entries: [{ id: 'pg', name: plugin.name }],
    moduleResolver: fixtureResolver(new Map([[plugin.name, plugin]]))
  });
  bootstrap.registerGovernedRoutes({
    routes: { governed: { name: 'process fixture' } },
    clientFor: () => ({
      id: 'process-fixture',
      async generate(request) {
        process.send({
          type: 'model',
          pid: process.pid,
          prompt: request.transcript.findLast((message) => message.role === 'user')?.content
        });
        return { content: 'process reply', toolCalls: [] };
      }
    }),
    resolveInvocation: async (request) => {
      const ownership = await ledger.resolveRunForSession(request.sessionId ?? '');
      return ownership ? invocationFor(ownership, request.callId) : null;
    }
  });
  const selection = await orchestrator.selectOrCreate({
    ownership: {
      tenantId: 't',
      conversationId: 'conv',
      runId: input.runId,
      runtimeSessionId: 'input-session',
      publicationId: 'input-publication',
      generationId: generation.id,
      createdAt: new Date().toISOString()
    },
    agentOptions: { provider: 'governed', model: 'fixture' },
    resume: input.resume,
    leaseMs: 1000
  });
  if (selection.path !== 'bridge') throw new Error('expected bridge');
  const run = selection.run;
  if (!input.resume) {
    await orchestrator.deliver(input.runId, 'first', 'first input');
    await run.whenIdle();
    // Stop just after the selected durable commit, before adoption can wake the model.
    const boundary = input.persistSplice ? 'acceptRunInput' : 'recordRunInput';
    const commit = ledger[boundary].bind(ledger);
    ledger[boundary] = async (command) => {
      const result = await commit(command);
      if (command.inputId === 'second') {
        process.send({ type: 'queued', pid: process.pid });
        await new Promise(() => {}); // The parent kills this process at the commit boundary.
      }
      return result;
    };
    await orchestrator.deliver(input.runId, 'second', 'second input');
  } else {
    await run.whenIdle();
    process.send({ type: 'recovered', pid: process.pid });
    await orchestrator.dispose();
    await bootstrap.close();
    await pool.end();
    process.disconnect();
  }
} catch (error) {
  process.send({ type: 'failed', message: error.stack, pid: process.pid });
  process.exitCode = 1;
}
