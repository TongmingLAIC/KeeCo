/** Child-only isolated host. Fault gates are test seams, never production configuration. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';

const execute = promisify(execFile);
process.once('disconnect', () => process.exit(1));
let host, headers, phase;
const send = (message) => process.send?.(message);
const freeze = async (stage) => {
  send({ type: 'boundary', stage });
  await new Promise(() => {});
};
async function request(method, url, payload) {
  const result = await host.app.inject({ method, url, ...(payload ? { payload } : {}), headers });
  assert.equal(result.statusCode >= 200 && result.statusCode < 300, true, result.body);
  return result.json();
}
async function initialize(input) {
  phase = input.phase;
  const key = Buffer.from(input.key, 'hex');
  host = await startPersonalLocal(
    configSchema.parse({
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'isolated_clone_crash'
      },
      personal: { dataRoot: join(input.root, 'data') },
      artifacts: { directory: join(input.root, 'attachments') },
      logging: { level: 'silent' }
    }),
    {
      hostKey: {
        id: 'clone-crash-fixture',
        state: async () => 'available',
        current: async () => ({ keyId: 'clone-crash-fixture', key }),
        historical: async () => null,
        close: async () => {},
        chooseProjectDirectory: async () => join(input.root, 'clones')
      },
      repositoryHosting: {
        github: {
          transport: {
            get: async ({ url }) => ({
              status: 200,
              json:
                new URL(url).pathname === '/user'
                  ? { id: 1, login: 'fixture' }
                  : {
                      id: 2,
                      name: 'source',
                      owner: { login: 'fixture' },
                      private: true,
                      default_branch: 'main',
                      description: 'isolated crash recovery'
                    }
            })
          }
        }
      },
      repositoryCloneRunner: {
        run: async (input) => {
          send({ type: 'download-started' });
          await input.validate();
          await execute('git', ['clone', '--', join(inputRoot, 'source'), input.destination], {
            signal: input.signal
          });
          await execute('git', ['remote', 'set-url', 'origin', input.repository.cloneUrl], {
            cwd: input.destination
          });
          await input.validate();
          if (phase === 'unconfirmed') await freeze('unconfirmed');
        }
      }
    }
  );
  const bootstrap = await host.owners.bootstrap({
    ip: '127.0.0.1',
    userAgent: 'isolated-clone-crash'
  });
  headers = {
    host: '127.0.0.1',
    origin: 'http://127.0.0.1',
    cookie: `isolated_clone_crash=${bootstrap.token}`
  };
  if (phase !== 'resume') {
    const database = host.runtime.context.sqliteDatabase;
    const publishes = (statements) =>
      statements.some((statement) =>
        statement.sql.startsWith('UPDATE repository_clones SET record=')
      );
    const transaction = database.transaction.bind(database);
    database.transaction = async (statements) => {
      const publication = publishes(statements);
      if (publication && phase === 'downloaded') await freeze('downloaded');
      const result = await transaction(statements);
      if (publication && phase === 'published') await freeze('published');
      return result;
    };
    const transact = database.transact.bind(database);
    database.transact = async (work) => {
      let publication = false;
      const result = await transact((tx) => {
        const run = tx.run.bind(tx);
        tx.run = async (statements) => {
          if (publishes(statements)) {
            publication = true;
            if (phase === 'downloaded') await freeze('downloaded');
          }
          return run(statements);
        };
        return work(tx);
      });
      if (publication && phase === 'published') await freeze('published');
      return result;
    };
  }
  send({ type: 'ready', pid: process.pid });
}
let inputRoot;
process.on('message', async (message) => {
  try {
    if (message.type === 'initialize') {
      inputRoot = message.root;
      await initialize(message);
    } else if (message.type === 'start') {
      const connected = await request('POST', '/api/v1/connections', {
        connectorId: 'github',
        account: {
          accessToken: 'isolated-crash-token',
          operations: ['repositories', 'repository', 'branches']
        }
      });
      const connectionId = connected.connection.connectionId;
      await request('POST', `/api/v1/connections/${connectionId}/operations`, {
        operations: ['clone']
      });
      const chosen = await request('POST', '/api/v1/projects/local-folder/choose', {});
      const result = await request('POST', '/api/v1/repository-clones', {
        provider: 'github',
        connectionId,
        owner: 'fixture',
        repo: 'source',
        directoryName: 'retained',
        selectionToken: chosen.selection.token,
        commandKey: 'isolated-crash-clone'
      });
      send({ type: 'started', job: result.clone });
    } else if (message.type === 'inspect') {
      const jobs = await request('GET', '/api/v1/repository-clones');
      const projects = await request('GET', '/api/v1/projects');
      const database = host.runtime.context.sqliteDatabase;
      send({
        type: 'inspected',
        ...jobs,
        ...projects,
        integrity: (await database.query('PRAGMA integrity_check')).rows[0].integrity_check,
        receipts: (
          await database.query(
            'SELECT id,download_receipt IS NOT NULL AS confirmed FROM repository_clones'
          )
        ).rows
      });
    } else if (message.type === 'recover') {
      const job = (await request('GET', `/api/v1/repository-clones/${message.id}`)).clone;
      await request('POST', `/api/v1/connections/${job.connectionId}/operations`, {
        operations: ['review-clone-recovery', 'recover-clone']
      });
      const { recovery } = await request(
        'POST',
        `/api/v1/repository-clones/${job.id}/recovery-review`,
        {}
      );
      const result = recovery.revision
        ? await request('POST', `/api/v1/repository-clones/${job.id}/recover`, {
            expectedRevision: recovery.revision,
            confirm: true
          })
        : null;
      const repeated = result
        ? await request('POST', `/api/v1/repository-clones/${job.id}/recover`, {
            expectedRevision: recovery.revision,
            confirm: true
          })
        : null;
      send({ type: 'recovered', recovery, result, repeated });
    } else if (message.type === 'close') {
      await host?.close();
      process.exit(0);
    }
  } catch (error) {
    send({
      type: 'failed',
      message: error instanceof Error ? (error.stack ?? error.message) : 'child failed'
    });
    await host?.close();
    process.exit(1);
  }
});
